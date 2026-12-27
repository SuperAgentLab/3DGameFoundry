import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { importAnyText, indexLibrary, searchAllText } from './assets/library';
import { syncPolyHaven } from './assets/polyhaven';
import { blenderPath, blenderVersion } from './blender';
import { PATHS, roleModel, SETTINGS, type Role } from './config';
import { RELEASE_ID, checkConfig } from './harness/code';
import {
  createGame,
  defaultRunOptions,
  improveGame,
  redoTasks,
  replanGame,
  resumeGame,
  reviseDesign,
  sceneConcept,
  showStatus,
  type ReplanTarget,
  type RunOptions,
} from './harness';
import { DESIGN_ORDER, type DesignTarget } from './harness/preproduction';
import type { GameInput, Lane } from './harness/types';
import { checkProviderReady } from './llm';
import { discoverSkills, listOrchestrators, type OrchestratorId } from './orchestrator';
import { providerSummary } from './providers';
import { gameDir, gameExists, listGames, loadState } from './project/workspace';
import { ArtifactStore, EventBus } from './runtime';
import { color, errorMessage, log, slugify, timestamp } from './util';
import { formatReport, launchBrowser, verifyGame } from './verify/verifier';

const HELP = `
3D 游戏制作 Agent —— 从创意或策划稿到可发布的 Three.js 游戏

制作流程：
  预制作   主策划 GDD → 美术总监 美术设定集 → 技术美术 资产清单 → 关卡设计师 关卡布局 → 技术策划 技术设计与代码里程碑
  编译     设计文档 → 制作任务图（PRODUCTION.md）
  制作     美术线（风格帧 → 概念图 → 区域超分 → Tripo/混元3D → 绑骨动画 → Blender 整理/LOD → 优化 → 质检；贴图 → 无缝化 → PBR）
           场景线（Blender 布置 → AO 烘焙 → 预览/全景渲染 → Nukxon VR 导出）
           与代码线（灰盒原型 → 玩法 → 资产集成 → 打磨）并行；游戏内第一/第三人称同步渲染（单视图/画中画/分屏）
  发布     全量回归 + 预算检查 + 视觉终审 → release/ + QA-REPORT.md + CREDITS.md

用法（在游戏agent目录下）：
  npm run ui                                      打开网页可视化界面（http://localhost:5280，统一 GameRuntime 控制面）
  npm run create -- "一句话游戏创意" [--name 目录名] [选项]
  npm run create -- --gdd 策划稿.md [--name 目录名] [选项]
  npm run resume -- <name> [选项]                 断点续跑（失败/阻塞的任务会重试）
  npm run improve -- <name> "新需求" [选项]        追加代码里程碑并重新发布
  npm run agent -- status <name>                  查看制作进度
  npm run agent -- replan <name> [gdd|art|assets|scenes|level|tech|all]   重新策划（gdd = 策划评审并细化 GDD）
  npm run agent -- revise <name> <gdd|art|assets|scenes|level|tech> "修改意见" [--cascade]   按意见修订策划文档
  npm run agent -- scene-concept <name> <场景id> ["调整意见"] [--use 版本号]   生成 / 调整 / 切换场景概念图
  npm run agent -- redo <name> <任务id|前缀*>...   重做任务及其下游，例如 art.hero.*
  npm run agent -- skills                         列出已安装的声明式技能包（skills/*/SKILL.md）
  npm run verify -- <name> [--milestone m2|release]  只运行验证（不改代码）
  npm run play -- <name>                          启动开发服务器试玩
  npm run list                                    列出所有游戏
  npm run assets -- search <关键词> | import <name> <资源id> | index | sync（更新 Poly Haven CC0 HDRI/贴图索引）
  npm run doctor                                  检查模型、执行内核（Builtin/Cursor/Copilot）、技能、美术服务与浏览器
  npm run selftest                                不调用模型，用模板游戏自检验证流程

选项：
  --max-rounds N            每个代码里程碑最多编码/修复轮数（默认 4）
  --keep-going              代码任务失败后继续执行其他不受影响的任务
  --no-critic               跳过所有视觉评审（资产质检只做自动检查）
  --only-plan               只做预制作与制作计划，不开始制作
  --lanes art,code          只执行指定泳道（art / scene / code / qa）
  --orchestrator <name>     指定编码执行内核（builtin | cursor | copilot）
  --skills <a,b>            加载 skills/ 下的声明式技能（逗号分隔，或 * 加载全部）
`;

interface Parsed {
  positional: string[];
  flags: Record<string, string | boolean>;
}

function parseArgs(argv: string[]): Parsed {
  const positional: string[] = [];
  const flags: Record<string, string | boolean> = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const key = a.slice(2);
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith('--') && ['name', 'max-rounds', 'milestone', 'gdd', 'lanes', 'port', 'use', 'skills', 'orchestrator'].includes(key)) {
        flags[key] = next;
        i++;
      } else flags[key] = true;
    } else positional.push(a);
  }
  return { positional, flags };
}

function runOptions(flags: Parsed['flags'], signal?: AbortSignal): RunOptions {
  const opts = defaultRunOptions();
  if (flags['max-rounds']) SETTINGS.maxFixRounds = Math.max(1, Number(flags['max-rounds']) || SETTINGS.maxFixRounds);
  if (flags['keep-going']) opts.keepGoing = true;
  if (flags['no-critic']) opts.critic = false;
  if (typeof flags.lanes === 'string') {
    const lanes = flags.lanes.split(',').map((s) => s.trim()) as Lane[];
    const bad = lanes.filter((l) => !['art', 'scene', 'code', 'qa'].includes(l));
    if (bad.length) throw new Error(`未知泳道：${bad.join(', ')}（可选 art, scene, code, qa）`);
    opts.lanes = lanes;
  }
  if (typeof flags.skills === 'string') {
    opts.skills = flags.skills
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
  }
  if (typeof flags.orchestrator === 'string') {
    opts.orchestrator = flags.orchestrator.trim().toLowerCase() as OrchestratorId;
  }
  const events = new EventBus();
  opts.events = events;
  opts.artifacts = new ArtifactStore(events);
  opts.signal = signal;
  return opts;
}

function readInput(positional: string[], flags: Parsed['flags']): GameInput {
  if (typeof flags.gdd === 'string') {
    const file = path.resolve(process.cwd(), flags.gdd);
    if (!fs.existsSync(file)) throw new Error(`找不到策划稿：${file}`);
    const text = fs.readFileSync(file, 'utf8').trim();
    if (text.length < 50) throw new Error('策划稿内容太少；只有一句话创意时请直接写在引号里');
    return { kind: 'gdd', text, source: file };
  }
  const text = positional.join(' ').trim();
  if (!text) throw new Error('请提供游戏创意或策划稿，例如：npm run create -- "第三人称收集金币，躲避巡逻的机器人"  或  npm run create -- --gdd ./my-gdd.md');
  return { kind: 'idea', text };
}

function requireGame(name: string | undefined): string {
  if (!name) throw new Error('请提供游戏名');
  if (!gameExists(name)) throw new Error(`游戏 ${name} 不存在。现有：${listGames().map((g) => g.name).join(', ') || '无'}`);
  return name;
}

async function cmdVerify(name: string, milestone?: string) {
  const state = loadState(name);
  const ms = state.design.plan?.milestones ?? [];
  const id = milestone ?? ms.find((m) => state.tasks[`code.${m.id}`]?.status !== 'done')?.id ?? (ms.length ? RELEASE_ID : undefined);
  const cfg = id ? checkConfig(state, id) : { scenarios: [], requiredStatePaths: [] };
  const outDir = path.join(PATHS.runs, name, `${timestamp()}-verify`);
  const report = await verifyGame(gameDir(name), { ...cfg, outDir });
  console.log(formatReport(report));
  console.log(color.gray(`\n截图与报告：${path.relative(process.cwd(), outDir) || outDir}`));
  process.exitCode = report.ok ? 0 : 1;
}

async function cmdPlay(name: string) {
  const { createServer } = await import('vite');
  const server = await createServer({
    root: gameDir(name),
    configFile: false,
    base: './',
    cacheDir: path.join(PATHS.root, 'node_modules', '.vite', name),
    server: { open: true, fs: { allow: [PATHS.root] } },
  });
  await server.listen();
  server.printUrls();
  log.info(color.gray('按 Ctrl+C 退出'));
}

async function cmdDoctor() {
  log.step('Node');
  log.info(`  ${process.version}`);

  log.step('模型配置');
  for (const role of ['planner', 'coder', 'critic'] as Role[]) {
    try {
      const ref = roleModel(role);
      if (!ref) {
        log.warn(`${role}: 未配置${role === 'critic' ? '（将跳过视觉评审）' : ''}`);
        continue;
      }
      const status = await checkProviderReady(ref.provider);
      const line = `${role}: ${ref.provider}:${ref.model}  ${status.detail}`;
      if (status.ok) log.ok(line);
      else log.err(line);
    } catch (e) {
      log.err(`${role}: ${errorMessage(e)}`);
    }
  }
  log.info(`  评审拦截 CRITIC_BLOCKING=${SETTINGS.criticBlocking ? 1 : 0}（阈值 ${SETTINGS.criticThreshold}），画面指标拦截 VISUAL_GATE=${SETTINGS.visualGate ? 1 : 0}`);

  log.step('执行内核（Orchestrators）');
  for (const o of listOrchestrators()) {
    const avail = await o.isAvailable();
    const line = `${o.id} (${o.label})：${avail.detail}`;
    if (avail.ok) log.ok(line);
    else log.warn(line);
  }

  log.step('声明式技能（skills/）');
  const skills = discoverSkills();
  if (!skills.length) log.info(color.gray('  暂无已安装技能（在 skills/<name>/SKILL.md 添加即可生效）'));
  for (const s of skills) log.ok(`${s.name}${s.description ? ` — ${s.description}` : ''}`);

  log.step('美术生产服务');
  for (const [k, v] of Object.entries(providerSummary())) {
    if (/不可用/.test(v)) log.warn(`${k}：${v}`);
    else log.ok(`${k}：${v}`);
  }

  log.step('Blender（场景布置 / 烘焙 / 渲染 / VR）');
  const bin = blenderPath();
  if (!bin) log.warn('未找到 Blender：场景任务会跳过，游戏内用 level.json 灰盒构建（可设置 BLENDER_PATH）');
  else {
    log.ok(`Blender ${blenderVersion() ?? '?'}：${bin}`);
    const addon = process.env.NUKXON_ADDON;
    if (addon && fs.existsSync(addon)) log.ok(`Nukxon 插件包：${addon}（首次运行 scene.vr 时自动安装）`);
    else log.info(color.gray('  Nukxon：未设置 NUKXON_ADDON，若已在 Blender 中安装插件则直接使用；否则只生成 Nukxon 就绪的 .blend'));
  }

  log.step('无头浏览器');
  try {
    const b = await launchBrowser();
    log.ok(`可用（${b.version()}）`);
    await b.close();
  } catch (e) {
    log.err(errorMessage(e));
  }

  log.step('git');
  try {
    log.ok(execFileSync('git', ['--version'], { encoding: 'utf8' }).trim());
  } catch {
    log.warn('未安装 git：无法为每个里程碑保存版本快照');
  }
}

/** 不调用任何模型：用模板示例游戏跑一遍完整验证流程，确认环境可用 */
async function cmdSelftest() {
  const dir = path.join(PATHS.runs, 'selftest-game');
  fs.rmSync(dir, { recursive: true, force: true });
  fs.cpSync(PATHS.template, dir, { recursive: true });
  const outDir = path.join(PATHS.runs, `${timestamp()}-selftest`);
  const report = await verifyGame(dir, {
    outDir,
    requiredStatePaths: ['player.x', 'player.z', 'score', 'view.main', 'view.mode'],
    scenarios: [
      { name: '按 W 向前移动', steps: [{ type: 'key', key: 'KeyW', ms: 800 }], expect: [{ path: 'player.z', op: 'decreased' }] },
      { name: '向右走收集金币', steps: [{ type: 'key', key: 'KeyD', ms: 1500 }], expect: [{ path: 'score', op: 'gte', value: 1 }] },
      {
        name: 'V 切到第一人称，C 切到画中画',
        steps: [{ type: 'press', key: 'KeyV' }, { type: 'press', key: 'KeyC' }, { type: 'key', key: 'KeyD', ms: 600 }],
        expect: [
          { path: 'view.main', op: 'eq', value: 'first' },
          { path: 'view.mode', op: 'eq', value: 'pip' },
        ],
      },
      {
        name: '分屏同步渲染（URL 参数）',
        query: 'view=third,split',
        steps: [{ type: 'key', key: 'KeyW', ms: 600 }],
        expect: [
          { path: 'view.mode', op: 'eq', value: 'split' },
          { path: 'player.z', op: 'decreased' },
        ],
      },
    ],
  });
  console.log(formatReport(report));
  console.log(color.gray(`\n截图：${outDir}`));
  process.exitCode = report.ok ? 0 : 1;
}

async function main() {
  const [cmd, ...rest] = process.argv.slice(2);
  const { positional, flags } = parseArgs(rest);

  const controller = new AbortController();
  const onStop = () => {
    if (!controller.signal.aborted) {
      log.warn('收到中断信号，正在优雅停止当前任务…');
      controller.abort();
    }
  };
  const registerSignals = Boolean(cmd && cmd !== 'ui' && cmd !== 'play');
  if (registerSignals) {
    process.on('SIGINT', onStop);
    process.on('SIGTERM', onStop);
  }

  try {
  switch (cmd) {
    case 'create': {
      const input = readInput(positional, flags);
      const seed = input.kind === 'gdd' ? path.basename(input.source!, path.extname(input.source!)) : input.text;
      const name = typeof flags.name === 'string' ? slugify(flags.name) || flags.name : slugify(seed) || `game-${timestamp()}`;
      await createGame(input, name, { ...runOptions(flags, controller.signal), onlyPlan: Boolean(flags['only-plan']) });
      break;
    }
    case 'status':
      showStatus(requireGame(positional[0]));
      break;
    case 'skills': {
      const skills = discoverSkills();
      if (!skills.length) {
        log.info('暂无已安装的技能包。可在 skills/<name>/SKILL.md 中新增。');
      } else {
        for (const s of skills) {
          log.info(`${color.bold(s.name)}  ${s.description || color.gray('（无描述）')}`);
        }
      }
      break;
    }
    case 'replan': {
      const name = requireGame(positional[0]);
      const targets = (positional.slice(1).length ? positional.slice(1) : ['all']) as ReplanTarget[];
      const bad = targets.filter((t) => !['gdd', 'art', 'assets', 'scenes', 'level', 'tech', 'all'].includes(t));
      if (bad.length) throw new Error(`未知目标：${bad.join(', ')}（可选 art / assets / level / tech / all）`);
      await replanGame(name, targets, controller.signal);
      break;
    }
    case 'revise': {
      const name = requireGame(positional[0]);
      const target = positional[1] as DesignTarget;
      const feedback = positional.slice(2).join(' ').trim();
      if (!DESIGN_ORDER.includes(target)) throw new Error(`未知文档：${target}（可选 ${DESIGN_ORDER.join(' / ')}）`);
      if (!feedback) throw new Error('请写下修改意见');
      await reviseDesign(name, target, feedback, Boolean(flags.cascade), controller.signal);
      break;
    }
    case 'scene-concept': {
      const name = requireGame(positional[0]);
      const sceneId = positional[1];
      if (!sceneId) throw new Error('用法：scene-concept <name> <场景id> ["调整意见"] [--use 版本号]');
      await sceneConcept(name, sceneId, {
        feedback: positional.slice(2).join(' ').trim() || undefined,
        use: Number(flags.use) || undefined,
        critic: !flags['no-critic'],
        signal: controller.signal,
      });
      break;
    }
    case 'ui': {
      const { startUI } = await import('./ui/server');
      await startUI(Number(flags.port) || 5280);
      break;
    }
    case 'redo': {
      const name = requireGame(positional[0]);
      if (positional.length < 2) throw new Error('请给出要重做的任务 id，例如 art.hero.* 或 code.m2');
      redoTasks(name, positional.slice(1));
      break;
    }
    case 'resume':
      await resumeGame(requireGame(positional[0]), runOptions(flags, controller.signal));
      break;
    case 'improve': {
      const name = requireGame(positional[0]);
      const request = positional.slice(1).join(' ').trim();
      if (!request) throw new Error('请描述新的需求');
      await improveGame(name, request, runOptions(flags, controller.signal));
      break;
    }
    case 'verify':
      await cmdVerify(requireGame(positional[0]), typeof flags.milestone === 'string' ? flags.milestone : undefined);
      break;
    case 'play':
      await cmdPlay(requireGame(positional[0]));
      break;
    case 'list': {
      const games = listGames();
      if (!games.length) log.info('还没有游戏。npm run create -- "你的游戏想法"');
      for (const g of games) {
        const ts = Object.values(g.tasks);
        const done = ts.filter((t) => t.status === 'done' || t.status === 'skipped').length;
        const released = g.tasks['qa.release']?.status === 'done' ? color.green(' 已发布') : '';
        log.info(`${color.bold(g.name)}  《${g.design.plan?.title ?? '预制作中'}》  ${done}/${ts.length} 任务${released}  — ${g.input.kind === 'gdd' ? `策划稿 ${path.basename(g.input.source ?? '')}` : g.input.text.slice(0, 60)}`);
      }
      break;
    }
    case 'assets': {
      const [sub, ...args] = positional;
      if (sub === 'search') console.log(await searchAllText(args.join(' '), 10));
      else if (sub === 'import') console.log(await importAnyText(gameDir(requireGame(args[0])), args[1] ?? ''));
      else if (sub === 'index') log.ok(`已索引 ${indexLibrary()} 个本地模型`);
      else if (sub === 'sync') {
        const r = await syncPolyHaven();
        log.ok(`Poly Haven 索引已更新：HDRI ${r.hdris} 个，PBR 贴图 ${r.textures} 个（CC0）`);
      } else throw new Error('用法：assets search <关键词> | assets import <name> <id|ph:tex/…|ph:hdri/…> | assets index | assets sync');
      break;
    }
    case 'doctor':
      await cmdDoctor();
      break;
    case 'selftest':
      await cmdSelftest();
      break;
    default:
      console.log(HELP);
  }
  } finally {
    if (registerSignals) {
      process.off('SIGINT', onStop);
      process.off('SIGTERM', onStop);
    }
  }
}

main().catch((e) => {
  log.err(errorMessage(e));
  process.exitCode = 1;
});
