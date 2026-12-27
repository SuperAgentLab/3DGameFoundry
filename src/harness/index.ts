import fs from 'node:fs';
import path from 'node:path';
import { extendPlan } from '../agent/planner';
import { PATHS, requireRoleModel } from '../config';
import { createLLM } from '../llm';
import { createFromTemplate, gameDir, gitCommit, loadState, saveState, type GameState } from '../project/workspace';
import { seedreamAvailable } from '../providers/seedream';
import { errorMessage, log, timestamp, truncate } from '../util';
import type { ExecContext } from './context';
import { sanitizeScenes, scenesMarkdown } from './scenes';
import { compileProduction, writeProductionDoc } from './compile';
import { manifestSummary } from './manifest';
import { levelMarkdown, sanitizeLevel, validateLevel, writeLevelJson } from './level';
import {
  assetListMarkdown,
  DESIGN_ORDER,
  reloadGddFromDisk,
  runPreproduction,
  sanitizeAssets,
  TECH_LEAD_SYSTEM,
  type DesignTarget,
} from './preproduction';
import { createCritic, dependents, EXECUTORS, printStatus, runProduction, type RunOptions } from './scheduler';
import type { GameInput } from './types';

export { defaultRunOptions, printStatus, type RunOptions } from './scheduler';

function compileAndDocument(state: GameState) {
  state.production = compileProduction(state);
  saveState(state);
  writeProductionDoc(state);
  const counts = state.production.tasks.reduce<Record<string, number>>((m, t) => ((m[t.phase] = (m[t.phase] ?? 0) + 1), m), {});
  log.step('制作计划');
  for (const ph of state.production.phases) if (counts[ph.id]) log.info(`  ${ph.title}：${counts[ph.id]} 个任务`);
  log.info(`  详见 workspace/${state.name}/PRODUCTION.md`);
}

/** 新建游戏：输入可以是一句话创意，也可以是一份完整策划稿 */
export async function createGame(input: GameInput, name: string, opts: RunOptions & { onlyPlan?: boolean }) {
  const dir = createFromTemplate(name);
  log.ok(`已从模板创建项目：${path.relative(PATHS.root, dir)}`);
  const state: GameState = { name, createdAt: new Date().toISOString(), input, design: {}, tasks: {}, requests: [] };
  if (input.kind === 'gdd') {
    fs.mkdirSync(path.join(dir, 'design'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'design', 'SOURCE.md'), input.text);
  }
  saveState(state);
  await runPreproduction(state, { signal: opts.signal });
  compileAndDocument(state);
  gitCommit(dir, 'docs: 预制作（GDD、美术设定、资产清单、技术设计、制作计划）');
  if (opts.onlyPlan) {
    log.info(`\n只生成了策划与制作计划。可以修改 design/ 下的文档后运行 npm run agent -- replan ${name}，然后 npm run resume -- ${name}`);
    return;
  }
  await runProduction(state, opts);
}

export async function resumeGame(name: string, opts: RunOptions) {
  const state = loadState(name);
  await runPreproduction(state, { signal: opts.signal });
  await runProduction(state, opts);
}

/** 迭代：技术策划根据新需求追加代码里程碑，发布 QA 重新执行 */
export async function improveGame(name: string, request: string, opts: RunOptions) {
  const state = loadState(name);
  const plan = state.design.plan;
  if (!plan) throw new Error('该游戏还没有完成预制作，请先运行 resume');
  const ref = requireRoleModel('planner');
  log.step(`技术策划（${ref.provider}:${ref.model}）：根据新需求追加里程碑`);
  const context = `GDD：\n${truncate(state.design.gdd ?? '', 10000)}\n\n当前资产清单：\n${manifestSummary(gameDir(name))}`;
  const ext = await extendPlan(createLLM(ref), TECH_LEAD_SYSTEM, context, plan, request);
  const gddPath = path.join(gameDir(name), 'design', 'GDD.md');
  fs.appendFileSync(gddPath, `\n\n## 迭代：${request}\n\n${ext.notes}\n`);
  state.design.gdd = fs.readFileSync(gddPath, 'utf8');
  plan.milestones.push(...ext.milestones);
  plan.stateContract.push(...ext.stateContract);
  state.requests.push(request);
  if (state.tasks['qa.release']) state.tasks['qa.release'] = { status: 'pending', attempts: 0 };
  for (const m of ext.milestones) log.info(`  + ${m.id}  ${m.title}`);
  compileAndDocument(state);
  await runProduction(state, opts);
}

export type ReplanTarget = 'gdd' | 'art' | 'assets' | 'scenes' | 'level' | 'tech' | 'all';
type ForceTarget = Exclude<ReplanTarget, 'all' | 'gdd'>;

/** 重新策划（例如手改了 design/GDD.md 之后）：重跑指定的预制作角色并重新编译制作计划 */
export async function replanGame(name: string, targets: ReplanTarget[], signal?: AbortSignal) {
  const state = loadState(name);
  if (reloadGddFromDisk(state)) log.info('检测到 design/GDD.md 已修改，使用修改后的版本');
  const force: ForceTarget[] = targets.includes('all')
    ? ['art', 'assets', 'scenes', 'level', 'tech']
    : targets.filter((t): t is ForceTarget => t !== 'all' && t !== 'gdd');
  await runPreproduction(state, { force: [...force], refineGdd: targets.includes('gdd'), signal });
  compileAndDocument(state);
  gitCommit(gameDir(name), `docs: 重新策划（${targets.join(', ')}）`);
  log.info('已完成的任务会保留；需要重做的任务用：npm run agent -- redo <name> <任务id 或前缀*>');
}

const TARGET_TITLE: Record<DesignTarget, string> = { gdd: 'GDD', art: '美术设定集', assets: '资产清单', scenes: '场景设计', level: '关卡布局', tech: '技术设计' };

/** 交互式修改策划：对应角色在当前版本基础上按意见修订；cascade 时下游文档随之重新生成 */
export async function reviseDesign(name: string, target: DesignTarget, feedback: string, cascade = false, signal?: AbortSignal) {
  const state = loadState(name);
  if (!state.design.gdd) throw new Error('还没有 GDD，请先完成预制作');
  const downstream = cascade ? DESIGN_ORDER.slice(DESIGN_ORDER.indexOf(target) + 1) : [];
  await runPreproduction(state, { revise: { target, feedback }, force: downstream.filter((t): t is ForceTarget => t !== 'gdd'), signal });
  (state.revisions ??= []).push({ at: new Date().toISOString(), target, feedback, mode: 'revise', cascade });
  compileAndDocument(state);
  gitCommit(gameDir(name), `docs: 修订${TARGET_TITLE[target]}${downstream.length ? `（并更新 ${downstream.map((t) => TARGET_TITLE[t]).join('、')}）` : ''}：${feedback.slice(0, 60)}`);
}

/** 直接编辑策划文档（不调用模型）：GDD / 技术设计为 Markdown，资产清单 / 场景设计 / 关卡布局为 JSON */
export function saveDesignEdit(name: string, target: 'gdd' | 'assets' | 'scenes' | 'level' | 'tech', content: string): string[] {
  const state = loadState(name);
  const d = state.design;
  const dir = path.join(gameDir(name), 'design');
  fs.mkdirSync(dir, { recursive: true });
  let issues: string[] = [];
  if (target === 'gdd') {
    d.gdd = content.trim();
    fs.writeFileSync(path.join(dir, 'GDD.md'), d.gdd + '\n');
  } else if (target === 'tech') {
    d.techDesign = content.trim();
    fs.writeFileSync(path.join(dir, 'TECH_DESIGN.md'), d.techDesign + '\n');
  } else {
    let raw: any;
    try {
      raw = JSON.parse(content);
    } catch (e) {
      throw new Error(`JSON 格式错误：${(e as Error).message}`);
    }
    if (target === 'assets') {
      const assets = sanitizeAssets(raw.assets ?? raw);
      if (!assets.length) throw new Error('资产清单为空或格式不正确');
      d.assets = assets;
      fs.writeFileSync(path.join(dir, 'ASSET_LIST.md'), assetListMarkdown(assets));
    } else if (target === 'scenes') {
      const r = sanitizeScenes(raw, d.assets ?? []);
      if (!r.scenes.length) throw new Error('场景设计为空或格式不正确');
      d.scenes = r.scenes;
      d.assets = r.assets;
      d.scenesMarkdown = scenesMarkdown(r.scenes, '（在网页界面中手动编辑）', r.changes);
      fs.writeFileSync(path.join(dir, 'SCENES.md'), d.scenesMarkdown);
      fs.writeFileSync(path.join(dir, 'ASSET_LIST.md'), assetListMarkdown(d.assets));
      issues = r.changes;
    } else {
      const level = sanitizeLevel(raw, d.assets ?? [], name);
      issues = validateLevel(level);
      d.level = level;
      fs.writeFileSync(path.join(dir, 'LEVEL.md'), levelMarkdown(level, issues, '（在网页界面中手动编辑）'));
      writeLevelJson(gameDir(name), level);
    }
  }
  (state.revisions ??= []).push({ at: new Date().toISOString(), target, feedback: '手动编辑', mode: 'edit' });
  if (d.plan) compileAndDocument(state);
  else saveState(state);
  gitCommit(gameDir(name), `docs: 手动编辑${TARGET_TITLE[target]}`);
  return issues;
}

/** 重做任务及其所有下游任务。支持前缀通配，例如 art.hero.* */
export function redoTasks(name: string, patterns: string[]) {
  const state = loadState(name);
  if (!state.production) throw new Error('还没有制作计划');
  const tasks = state.production.tasks;
  const globs = patterns.map((p) => new RegExp(`^${p.split('*').map((s) => s.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*')}$`));
  const match = (id: string) => globs.some((g) => g.test(id));
  const seeds = new Set(tasks.filter((t) => match(t.id)).map((t) => t.id));
  if (!seeds.size) throw new Error(`没有匹配的任务。可选：\n${tasks.map((t) => `  ${t.id}`).join('\n')}`);
  const all = dependents(tasks, seeds);
  for (const id of all) state.tasks[id] = { status: 'pending', attempts: 0 };
  saveState(state);
  writeProductionDoc(state);
  log.ok(`已重置 ${all.size} 个任务（含下游）：${[...all].join(', ')}`);
  log.info(`运行 npm run resume -- ${name} 开始执行`);
}

/**
 * 场景概念图交互：生成 / 按意见调整 / 切换历史版本。
 * 只执行 sceneart.<场景>.concept 这一个任务，完成后把分割、前景提取、背景细化等下游任务重置为待执行。
 */
export async function sceneConcept(name: string, sceneId: string, opts: { feedback?: string; use?: number; critic?: boolean; signal?: AbortSignal } = {}) {
  const state = loadState(name);
  const scene = state.design.scenes?.find((s) => s.id === sceneId);
  if (!scene) throw new Error(`没有场景 ${sceneId}（可选：${state.design.scenes?.map((s) => s.id).join('、') || '无，请先完成场景设计'}）`);
  if (opts.feedback && !opts.use && !seedreamAvailable()) throw new Error('按意见调整需要 Seedream 图像生成（在 .env 中配置 ARK_API_KEY）；当前只能用 Blender 白模作为场景图');
  state.production = compileProduction(state);
  const task = state.production.tasks.find((t) => t.id === `sceneart.${sceneId}.concept`)!;
  const dir = gameDir(name);
  const s = state.tasks[task.id];
  s.status = 'running';
  s.attempts++;
  s.startedAt = new Date().toISOString();
  saveState(state);
  log.step(`场景「${scene.name}」概念图${opts.use ? `：切换到 v${opts.use}` : opts.feedback ? `：按意见调整（${opts.feedback.slice(0, 40)}）` : '：生成'}`);
  const ctx: ExecContext = {
    state,
    task: { ...task, params: { ...task.params, feedback: opts.feedback, use: opts.use } },
    dir,
    runDir: path.join(PATHS.runs, name, `${timestamp()}-${task.id}`),
    critic: createCritic(opts.critic !== false),
    log: (m) => log.info(m),
    signal: opts.signal,
  };
  try {
    const r = await EXECUTORS.sceneconcept(ctx);
    Object.assign(s, { status: r.status, summary: r.summary, score: r.score, notes: r.notes, error: undefined, artifacts: r.artifacts?.map((a) => path.relative(dir, a)), finishedAt: new Date().toISOString() });
    log.ok(r.summary);
  } catch (e) {
    Object.assign(s, { status: 'failed', error: errorMessage(e).slice(0, 500), finishedAt: new Date().toISOString() });
    saveState(state);
    throw e;
  }
  const down = dependents(state.production.tasks, new Set([task.id]));
  down.delete(task.id);
  const kindOf = new Map(state.production.tasks.map((t) => [t.id, t.kind]));
  const reset = [...down].filter((id) => state.tasks[id]?.status !== 'pending' && kindOf.get(id) !== 'code' && kindOf.get(id) !== 'qa');
  for (const id of reset) state.tasks[id] = { status: 'pending', attempts: 0 };
  saveState(state);
  writeProductionDoc(state);
  if (reset.length) log.info(`已重置下游任务 ${reset.length} 个：${reset.join(', ')}`);
}

export function showStatus(name: string) {
  printStatus(loadState(name));
}
