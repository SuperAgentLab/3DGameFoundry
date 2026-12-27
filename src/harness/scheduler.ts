import path from 'node:path';
import { PATHS, roleModel, SETTINGS } from '../config';
import { createLLM } from '../llm';
import type { LLM } from '../llm/types';
import { isAbortError, throwIfAborted, type OrchestratorId } from '../orchestrator/types';
import { gameDir, saveState, type GameState } from '../project/workspace';
import type { ArtifactStore } from '../runtime/artifact-store';
import type { EventBus } from '../runtime/event-bus';
import { color, errorMessage, log, timestamp } from '../util';
import { runConcept, runImage, runMaterial, runModel, runPublish, runStyleframe, runTexture, runUpscale } from './art';
import { runCode } from './code';
import { compileProduction, writeProductionDoc } from './compile';
import type { ExecContext, TaskResult } from './context';
import { proceduralEntry, readManifest, upsertManifest } from './manifest';
import { runQA } from './qa';
import { runBake, runLayout, runRender, runVR } from './scene';
import { runBackdrop, runSceneConcept, runSegment } from './sceneart';
import type { Lane, Task, TaskKind, TaskStatus } from './types';

export interface RunOptions {
  /** 代码任务失败后继续执行其他不受影响的任务 */
  keepGoing: boolean;
  /** 启用视觉评审（资产质检 + 里程碑评审 + 终审） */
  critic: boolean;
  /** 只执行这些泳道 */
  lanes?: Lane[];
  /** 取消信号（UI Stop / Ctrl+C 停止调度与在跑任务） */
  signal?: AbortSignal;
  /** 统一事件总线（实时推送任务与 Agent 事件） */
  events?: EventBus;
  /** 统一产物存储（自动登记任务产出） */
  artifacts?: ArtifactStore;
  /** 附加声明式技能名 */
  skills?: string[];
  /** 显式覆盖编码执行内核 */
  orchestrator?: OrchestratorId;
}

export const defaultRunOptions = (): RunOptions => ({ keepGoing: false, critic: true });

export const EXECUTORS: Record<TaskKind, (ctx: ExecContext) => Promise<TaskResult>> = {
  sceneconcept: runSceneConcept,
  segment: runSegment,
  backdrop: runBackdrop,
  styleframe: runStyleframe,
  concept: runConcept,
  texture: runTexture,
  image: runImage,
  upscale: runUpscale,
  model: runModel,
  material: runMaterial,
  publish: runPublish,
  layout: runLayout,
  bake: runBake,
  render: runRender,
  vr: runVR,
  code: runCode,
  qa: runQA,
};

const SCENE_KINDS: TaskKind[] = ['layout', 'bake', 'render', 'vr'];
export const laneOf = (k: TaskKind): Lane => (k === 'code' ? 'code' : k === 'qa' ? 'qa' : SCENE_KINDS.includes(k) ? 'scene' : 'art');
const TERMINAL: TaskStatus[] = ['done', 'skipped', 'failed', 'blocked'];
const SATISFIED: TaskStatus[] = ['done', 'skipped'];

/** 未配置 CRITIC_MODEL 时跳过评审；配置了但不可用（缺 key、provider 写错）时直接报错，避免悄悄退化成无评审 */
export function createCritic(enabled: boolean): LLM | null {
  if (!enabled) return null;
  let ref;
  try {
    ref = roleModel('critic');
  } catch (e) {
    throw new Error(`CRITIC_MODEL 配置有误：${errorMessage(e)}（不需要视觉评审请加 --no-critic）`);
  }
  if (!ref) {
    log.warn('未配置 CRITIC_MODEL，跳过视觉评审（只做自动化检查）');
    return null;
  }
  try {
    return createLLM(ref);
  } catch (e) {
    throw new Error(`视觉评审模型 ${ref.provider}:${ref.model} 不可用：${errorMessage(e)}（不需要视觉评审请加 --no-critic）`);
  }
}

/** 下游任务（沿硬依赖与软依赖传递） */
export function dependents(tasks: Task[], ids: Set<string>): Set<string> {
  const out = new Set(ids);
  let grew = true;
  while (grew) {
    grew = false;
    for (const t of tasks) {
      if (out.has(t.id)) continue;
      if ([...t.deps, ...(t.softDeps ?? [])].some((d) => out.has(d))) {
        out.add(t.id);
        grew = true;
      }
    }
  }
  return out;
}

/** 执行制作计划：DAG 调度，美术泳道并发、代码与 QA 串行，可随时中断后 resume */
export async function runProduction(state: GameState, opts: RunOptions) {
  state.production = compileProduction(state);
  const tasks = state.production.tasks;
  const known = new Set(tasks.map((t) => t.id));
  for (const id of Object.keys(state.tasks)) if (!known.has(id)) delete state.tasks[id];
  // 上次中断/失败/阻塞的任务重新排队
  for (const t of tasks) {
    const s = state.tasks[t.id];
    if (s.status === 'running' || s.status === 'failed' || s.status === 'blocked') {
      s.status = 'pending';
      s.error = undefined;
    }
  }
  const persist = () => {
    saveState(state);
    writeProductionDoc(state);
  };
  persist();

  const critic = createCritic(opts.critic);
  const dir = gameDir(state.name);
  const limits: Record<Lane, number> = { art: SETTINGS.artConcurrency, scene: 1, code: 1, qa: 1 };
  const busy: Record<Lane, number> = { art: 0, scene: 0, code: 0, qa: 0 };
  const running = new Map<string, Promise<void>>();
  let halted = false;
  const status = (id: string) => state.tasks[id].status;

  const propagateBlocked = () => {
    let changed = true;
    while (changed) {
      changed = false;
      for (const t of tasks) {
        if (status(t.id) !== 'pending') continue;
        const bad = t.deps.find((d) => ['failed', 'blocked'].includes(status(d)));
        if (bad) {
          state.tasks[t.id].status = 'blocked';
          state.tasks[t.id].error = `依赖 ${bad} 未完成`;
          changed = true;
        }
      }
    }
  };

  const ready = (t: Task) =>
    status(t.id) === 'pending' &&
    (!opts.lanes || opts.lanes.includes(laneOf(t.kind))) &&
    t.deps.every((d) => SATISFIED.includes(status(d))) &&
    (t.softDeps ?? []).every((d) => TERMINAL.includes(status(d)) || (opts.lanes && !opts.lanes.includes(laneOf(tasks.find((x) => x.id === d)!.kind))));

  const start = (t: Task) => {
    const lane = laneOf(t.kind);
    busy[lane]++;
    const s = state.tasks[t.id];
    s.status = 'running';
    s.attempts++;
    s.startedAt = new Date().toISOString();
    persist();
    opts.events?.emit(state.name, 'task', { taskId: t.id, status: 'running' });
    const tag = color.cyan(`[${t.id}]`);
    log.step(`${tag} ${t.title}`);
    const ctx: ExecContext = {
      state,
      task: t,
      dir,
      runDir: path.join(PATHS.runs, state.name, `${timestamp()}-${t.id}`),
      critic,
      log: (msg) => log.info(`${tag} ${msg}`),
      signal: opts.signal,
      events: opts.events,
      artifacts: opts.artifacts,
      skills: opts.skills,
      orchestrator: opts.orchestrator,
    };
    const p = (async () => {
      let r: TaskResult;
      let aborted = false;
      try {
        throwIfAborted(opts.signal);
        r = await EXECUTORS[t.kind](ctx);
      } catch (e) {
        if (isAbortError(e) || opts.signal?.aborted) {
          aborted = true;
          halted = true;
          s.status = 'pending';
          s.error = undefined;
          log.warn(`${tag} 已取消，下次 resume 将继续执行`);
          opts.events?.emit(state.name, 'task', { taskId: t.id, status: 'pending', summary: '已取消' });
          busy[lane]--;
          persist();
          return;
        }
        r = { status: 'failed', summary: '执行出错', notes: [errorMessage(e)] };
        s.error = errorMessage(e).slice(0, 500);
      }
      if (aborted) return;
      Object.assign(s, {
        status: r.status,
        summary: r.summary,
        score: r.score,
        notes: r.notes,
        artifacts: r.artifacts?.map((a) => path.relative(dir, a)),
        finishedAt: new Date().toISOString(),
      });
      if (r.artifacts?.length && opts.artifacts) {
        const artKind = lane === 'code' ? 'code' : lane === 'qa' ? 'release' : lane === 'scene' ? 'scene' : 'art';
        for (const a of r.artifacts) {
          opts.artifacts.register(state.name, { kind: artKind, filePath: a, taskId: t.id, label: t.title });
        }
      }
      opts.events?.emit(state.name, 'task', { taskId: t.id, status: r.status, summary: r.summary, score: r.score });
      if (r.status === 'failed') {
        log.err(`${tag} 失败：${s.error ?? r.summary}`);
        // 美术失败不阻塞程序：登记程序化降级，集成阶段由代码实现
        if (laneOf(t.kind) === 'art' && t.assetId && !readManifest(dir).assets[t.assetId]) {
          const a = state.design.assets?.find((x) => x.id === t.assetId);
          if (a) upsertManifest(dir, proceduralEntry(a, `美术任务 ${t.id} 失败：${(s.error ?? r.summary).slice(0, 120)}`));
        }
        // 美术与场景失败都有降级（程序化 / 游戏内灰盒），只有代码与 QA 失败才停止
        if (laneOf(t.kind) !== 'art' && laneOf(t.kind) !== 'scene' && !opts.keepGoing) halted = true;
      } else {
        const mark = r.status === 'done' ? color.green('✔') : color.gray('⏭');
        log.ok(`${tag} ${mark} ${r.summary}${r.score !== undefined ? `（评分 ${r.score}）` : ''}`);
      }
      busy[lane]--;
      propagateBlocked();
      persist();
    })();
    running.set(t.id, p.finally(() => running.delete(t.id)));
  };

  for (;;) {
    if (opts.signal?.aborted) halted = true;
    if (!halted) {
      for (const t of tasks) {
        const lane = laneOf(t.kind);
        if (busy[lane] >= limits[lane] || !ready(t)) continue;
        // 代码与 QA 共用 dist 目录，不能同时跑
        if ((lane === 'code' && busy.qa) || (lane === 'qa' && busy.code)) continue;
        start(t);
      }
    }
    if (!running.size) break;
    await Promise.race(running.values());
  }
  propagateBlocked();
  persist();
  printStatus(state);
  if (opts.signal?.aborted) throwIfAborted(opts.signal);
  if (halted) log.err(`有任务失败，已停止调度。查看 runs/${state.name}/ 与 PRODUCTION.md，修复后运行：npm run resume -- ${state.name}`);
}

const MARK: Record<TaskStatus, string> = {
  pending: color.gray('○'),
  running: color.cyan('◐'),
  done: color.green('✔'),
  skipped: color.gray('⏭'),
  failed: color.red('✘'),
  blocked: color.yellow('⛔'),
};

export function printStatus(state: GameState) {
  const prod = state.production;
  if (!prod) {
    log.info('尚未编译制作计划');
    return;
  }
  log.step(`《${state.design.plan?.title ?? state.name}》制作进度`);
  for (const ph of prod.phases) {
    const ts = prod.tasks.filter((t) => t.phase === ph.id);
    if (!ts.length) continue;
    log.info(color.bold(`  ${ph.title}`));
    for (const t of ts) {
      const s = state.tasks[t.id];
      const extra = [s.score !== undefined ? `评分 ${s.score}` : '', s.status === 'failed' || s.status === 'blocked' ? (s.error ?? s.summary ?? '') : s.summary ?? '']
        .filter(Boolean)
        .join('｜')
        .slice(0, 120);
      log.info(`    ${MARK[s.status]} ${t.id.padEnd(28)} ${t.title}${extra ? color.gray(`  ${extra}`) : ''}`);
    }
  }
  log.info(`\n制作计划：workspace/${state.name}/PRODUCTION.md　试玩：npm run play -- ${state.name}`);
}
