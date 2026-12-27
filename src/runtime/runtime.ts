import fs from 'node:fs';
import path from 'node:path';
import { PATHS, SETTINGS } from '../config';
import {
  createGame,
  defaultRunOptions,
  improveGame,
  redoTasks,
  replanGame,
  resumeGame,
  reviseDesign,
  saveDesignEdit,
  sceneConcept,
  type ReplanTarget,
  type RunOptions,
} from '../harness';
import { DESIGN_ORDER, type DesignTarget } from '../harness/preproduction';
import type { GameInput, Lane } from '../harness/types';
import { AbortError, isAbortError, type OrchestratorId } from '../orchestrator';
import { gameDir, type GameState } from '../project/workspace';
import { seedreamAvailable } from '../providers/seedream';
import { errorMessage, runWithLogSink, slugify, timestamp } from '../util';
import { ArtifactStore } from './artifact-store';
import { EventBus, type GameTelemetry, type JobKind, type JobSnapshot } from './event-bus';
import { StateManager } from './state-manager';

export class RuntimeError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = 'RuntimeError';
  }
}

interface ActiveJob {
  kind: JobKind;
  label: string;
  controller: AbortController;
  startedAt: string;
  endedAt?: string;
  exitCode?: number | null;
  stopped?: boolean;
  done: Promise<void>;
}

export interface RuntimeRunParams {
  keepGoing?: boolean;
  critic?: boolean;
  lanes?: Lane[];
  maxRounds?: number;
  skills?: string[];
  orchestrator?: OrchestratorId;
}

export interface RuntimeCreateParams extends RuntimeRunParams {
  text: string;
  mode?: 'idea' | 'gdd';
  name?: string;
  fileName?: string;
  onlyPlan?: boolean;
}

const UPLOADS = path.join(PATHS.runs, '.ui-uploads');

/**
 * GameRuntime：统一本地控制面与运行底座。
 * 在进程内直接驱动 DAG 调度与预制作，并通过 EventBus / StateManager / ArtifactStore / AbortController
 * 向 REST+SSE 与 CLI 提供一致的状态、日志、遥测与取消能力（彻底替代子进程 spawn 与纯轮询）。
 */
export class GameRuntime {
  readonly events: EventBus;
  readonly state: StateManager;
  readonly artifacts: ArtifactStore;
  private readonly jobs = new Map<string, ActiveJob>();

  constructor(events = new EventBus()) {
    this.events = events;
    this.state = new StateManager(this.events);
    this.artifacts = new ArtifactStore(this.events);
  }

  isRunning(name: string): boolean {
    const j = this.jobs.get(name);
    return !!j && !j.endedAt;
  }

  getJob(name: string): JobSnapshot | null {
    const j = this.jobs.get(name);
    if (!j) return null;
    return {
      kind: j.kind,
      label: j.label,
      startedAt: j.startedAt,
      endedAt: j.endedAt,
      exitCode: j.exitCode,
      stopped: j.stopped,
      running: !j.endedAt,
    };
  }

  getLogLines(name: string, limit = 800): string[] {
    return this.events.getLogs(name, limit);
  }

  getTelemetry(name: string): GameTelemetry {
    return this.events.getTelemetry(name);
  }

  uniqueName(seed: string): string {
    const base = slugify(seed) || `game-${timestamp()}`;
    let name = base;
    for (let i = 2; fs.existsSync(gameDir(name)) || this.jobs.has(name); i++) name = `${base}-${i}`;
    return name;
  }

  /** 启动一个进程内托管任务（带 AbortSignal 取消、日志捕获、EventBus 实时推送与 ui-jobs.log 落盘） */
  startJob(name: string, kind: JobKind, label: string, runner: (signal: AbortSignal) => Promise<void>): JobSnapshot {
    if (this.isRunning(name)) {
      throw new RuntimeError(409, `「${name}」已有任务在运行：${this.jobs.get(name)!.label}`);
    }
    const controller = new AbortController();
    const startedAt = new Date().toISOString();
    const logDir = path.join(PATHS.runs, name);
    fs.mkdirSync(logDir, { recursive: true });
    const logFile = fs.createWriteStream(path.join(logDir, 'ui-jobs.log'), { flags: 'a' });
    logFile.write(`\n===== ${startedAt} ${label} =====\n`);

    this.events.clearLogs(name);
    const pushLine = (line: string, level?: string) => {
      logFile.write(line + '\n');
      this.events.appendLog(name, line, level);
    };

    const job: ActiveJob = {
      kind,
      label,
      controller,
      startedAt,
      done: Promise.resolve(),
    };
    this.jobs.set(name, job);
    this.events.emit(name, 'job', this.getJob(name));
    this.events.emit('*', 'games', {});

    job.done = (async () => {
      let exitCode = 0;
      try {
        await runWithLogSink(pushLine, () => runner(controller.signal));
      } catch (e) {
        if (job.stopped || controller.signal.aborted || isAbortError(e)) {
          exitCode = 130;
        } else {
          exitCode = 1;
          pushLine(`✘ ${errorMessage(e)}`, 'err');
        }
      } finally {
        job.endedAt = new Date().toISOString();
        job.exitCode = exitCode;
        pushLine(job.stopped ? '■ 已停止' : exitCode === 0 ? '■ 任务结束' : `■ 任务失败（退出码 ${exitCode}）`);
        logFile.end();
        this.events.emit(name, 'job', this.getJob(name));
        this.events.emit('*', 'games', {});
      }
    })();

    return this.getJob(name)!;
  }

  /** 等待指定游戏的当前任务结束（便于 CLI 或测试等待） */
  async waitJob(name: string): Promise<void> {
    const j = this.jobs.get(name);
    if (j) await j.done;
  }

  stop(name: string): void {
    const j = this.jobs.get(name);
    if (!j || j.endedAt) throw new RuntimeError(409, '没有正在运行的任务');
    j.stopped = true;
    this.events.appendLog(name, '■ 正在停止任务…', 'warn');
    j.controller.abort(new AbortError('任务已被用户停止'));
    this.events.emit(name, 'job', this.getJob(name));
  }

  stopAll(): void {
    for (const [name, j] of this.jobs) {
      if (!j.endedAt) {
        j.stopped = true;
        j.controller.abort(new AbortError('服务正在关闭'));
        this.events.emit(name, 'job', this.getJob(name));
      }
    }
  }

  private buildRunOptions(params: RuntimeRunParams, signal: AbortSignal): RunOptions {
    const opts = defaultRunOptions();
    if (params.keepGoing) opts.keepGoing = true;
    if (params.critic === false) opts.critic = false;
    if (params.lanes?.length) {
      const bad = params.lanes.filter((l) => !['art', 'scene', 'code', 'qa'].includes(l));
      if (bad.length) throw new RuntimeError(400, `未知泳道：${bad.join(', ')}`);
      opts.lanes = params.lanes;
    }
    if (params.maxRounds && params.maxRounds > 0) {
      SETTINGS.maxFixRounds = Math.max(1, Math.floor(params.maxRounds));
    }
    opts.signal = signal;
    opts.events = this.events;
    opts.artifacts = this.artifacts;
    opts.skills = params.skills;
    opts.orchestrator = params.orchestrator;
    return opts;
  }

  private requireGame(name: string): void {
    if (!this.state.exists(name)) throw new RuntimeError(404, `游戏 ${name} 不存在`);
  }

  startCreate(params: RuntimeCreateParams): { name: string; job: JobSnapshot } {
    const text = String(params.text ?? '').trim();
    if (!text) throw new RuntimeError(400, '请输入游戏创意或策划稿');
    const mode = params.mode === 'gdd' ? 'gdd' : 'idea';
    const name = params.name
      ? this.uniqueName(String(params.name))
      : this.uniqueName(mode === 'gdd' ? String(params.fileName ?? 'gdd').replace(/\.\w+$/, '') : text);

    let input: GameInput;
    if (mode === 'gdd') {
      if (text.length < 50) throw new RuntimeError(400, '策划稿内容太少；只有一句话创意时请选择「一句话创意」');
      fs.mkdirSync(UPLOADS, { recursive: true });
      const file = path.join(UPLOADS, `${name}.md`);
      fs.writeFileSync(file, text);
      input = { kind: 'gdd', text, source: file };
    } else {
      input = { kind: 'idea', text };
    }

    const label = mode === 'gdd' ? `新建：策划稿 ${params.fileName ?? ''}` : `新建：${text.slice(0, 40)}`;
    const onlyPlan = params.onlyPlan !== false;
    const job = this.startJob(name, 'create', label, async (signal) => {
      await createGame(input, name, { ...this.buildRunOptions(params, signal), onlyPlan });
    });
    return { name, job };
  }

  startRun(name: string, params: RuntimeRunParams = {}): JobSnapshot {
    this.requireGame(name);
    return this.startJob(name, 'run', '制作', async (signal) => {
      await resumeGame(name, this.buildRunOptions(params, signal));
    });
  }

  startImprove(name: string, request: string, params: RuntimeRunParams = {}): JobSnapshot {
    this.requireGame(name);
    const trimmed = request.trim();
    if (!trimmed) throw new RuntimeError(400, '请描述新的需求');
    return this.startJob(name, 'improve', `迭代：${trimmed.slice(0, 30)}`, async (signal) => {
      await improveGame(name, trimmed, this.buildRunOptions(params, signal));
    });
  }

  startRevise(name: string, target: DesignTarget, feedback: string, cascade = false): JobSnapshot {
    this.requireGame(name);
    if (!DESIGN_ORDER.includes(target)) throw new RuntimeError(400, '未知文档');
    const trimmed = feedback.trim();
    if (!trimmed) throw new RuntimeError(400, '请写下修改意见');
    return this.startJob(name, 'revise', `修订 ${target}：${trimmed.slice(0, 30)}`, async (signal) => {
      await reviseDesign(name, target, trimmed, cascade, signal);
    });
  }

  startReplan(name: string, targets: ReplanTarget[] = ['all']): JobSnapshot {
    this.requireGame(name);
    const list = targets.length ? targets : (['all'] as ReplanTarget[]);
    return this.startJob(name, 'replan', `重新策划：${list.join(', ')}`, async (signal) => {
      await replanGame(name, list, signal);
    });
  }

  startSceneConcept(name: string, sceneId: string, opts: { feedback?: string; use?: number; critic?: boolean } = {}): JobSnapshot {
    this.requireGame(name);
    const st = this.state.load(name);
    if (!st.design.scenes?.some((x) => x.id === sceneId)) throw new RuntimeError(404, `没有场景 ${sceneId}`);
    const feedback = opts.feedback?.trim() || '';
    const use = Number(opts.use) || 0;
    if (feedback && !use && !seedreamAvailable()) {
      throw new RuntimeError(400, '按意见调整需要 Seedream 图像生成（在 .env 中配置 ARK_API_KEY）；当前只能用 Blender 白模作为场景图');
    }
    const label = use ? `场景 ${sceneId}：切换到 v${use}` : feedback ? `场景 ${sceneId}：${feedback.slice(0, 30)}` : `场景 ${sceneId}：生成概念图`;
    return this.startJob(name, 'scene', label, async (signal) => {
      await sceneConcept(name, sceneId, { feedback: feedback && !use ? feedback : undefined, use: use || undefined, critic: opts.critic, signal });
    });
  }

  redo(name: string, patterns: string[]): void {
    this.requireGame(name);
    if (this.isRunning(name)) throw new RuntimeError(409, '有任务在运行，请先停止');
    const clean = patterns.map(String).filter(Boolean);
    if (!clean.length) throw new RuntimeError(400, '请指定要重做的任务');
    redoTasks(name, clean);
  }

  editDesign(name: string, target: 'gdd' | 'assets' | 'scenes' | 'level' | 'tech', content: string): string[] {
    this.requireGame(name);
    if (!['gdd', 'assets', 'scenes', 'level', 'tech'].includes(target)) {
      throw new RuntimeError(400, '该文档不支持直接编辑，请用「按意见修改」');
    }
    if (this.isRunning(name)) throw new RuntimeError(409, '有任务在运行，请先停止后再编辑');
    return saveDesignEdit(name, target, content);
  }

  summaryOf(s: GameState) {
    return {
      name: s.name,
      title: s.design.plan?.title ?? null,
      summary: s.design.plan?.summary ?? null,
      genre: s.design.plan?.genre ?? null,
      createdAt: s.createdAt,
      input: { kind: s.input.kind, text: s.input.kind === 'idea' ? s.input.text : path.basename(s.input.source ?? '策划稿') },
      stage: this.state.stageOf(s),
      progress: this.state.progressOf(s),
      job: this.getJob(s.name),
      external: null as string | null,
      cover: this.artifacts.coverOf(s.name),
    };
  }

  listGameSummaries() {
    const games = this.state.list().map((s) => this.summaryOf(s));
    for (const [name, j] of this.jobs) {
      if (j.kind === 'create' && !j.endedAt && !games.some((g) => g.name === name)) {
        games.push({
          name,
          title: null,
          summary: null,
          genre: null,
          createdAt: j.startedAt,
          input: { kind: 'idea', text: j.label },
          stage: '预制作中',
          progress: { total: 0, finished: 0, counts: {}, percent: 0 },
          job: this.getJob(name),
          external: null,
          cover: null,
        });
      }
    }
    games.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    return games;
  }

  getGameDetail(name: string) {
    if (!this.state.exists(name)) {
      const j = this.getJob(name);
      if (j) return { name, pending: true, job: j };
      throw new RuntimeError(404, `游戏 ${name} 不存在`);
    }
    const state = this.state.load(name);
    const dir = gameDir(name);
    return {
      name,
      state,
      summary: this.summaryOf(state),
      job: this.getJob(name),
      docs: this.artifacts.docsOf(name),
      sceneArt: this.artifacts.sceneArtOf(name, state),
      telemetry: this.getTelemetry(name),
      imageGen: seedreamAvailable(),
      hasDist: fs.existsSync(path.join(dir, 'dist', 'index.html')),
      hasRelease: fs.existsSync(path.join(dir, 'release', 'index.html')),
    };
  }

  dispose(): void {
    this.stopAll();
    this.state.dispose();
  }
}
