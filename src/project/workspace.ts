import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { PATHS } from '../config';
import type { GameDesign, GameInput, ProductionPlan, TaskState } from '../harness/types';
import { log } from '../util';

export interface GameState {
  name: string;
  createdAt: string;
  input: GameInput;
  design: GameDesign;
  production?: ProductionPlan;
  tasks: Record<string, TaskState>;
  requests: string[];
  /** 策划修改记录（意见修订与手动编辑） */
  revisions?: { at: string; target: string; feedback: string; mode: 'revise' | 'edit'; cascade?: boolean }[];
}

export const gameDir = (name: string) => path.join(PATHS.workspace, name);
const statePath = (name: string) => path.join(gameDir(name), '.agent', 'state.json');

export function gameExists(name: string): boolean {
  return fs.existsSync(statePath(name));
}

export function loadState(name: string): GameState {
  const p = statePath(name);
  if (!fs.existsSync(p)) throw new Error(`游戏 ${name} 不存在（找不到 ${path.relative(PATHS.root, p)}）`);
  const s = JSON.parse(fs.readFileSync(p, 'utf8')) as GameState;
  s.design ??= {};
  s.tasks ??= {};
  return s;
}

type StateSaveListener = (state: GameState) => void;
const stateSaveListeners = new Set<StateSaveListener>();

/** 注册状态保存回调（供 StateManager / EventBus 实时推送状态变更，摆脱纯轮询） */
export function onStateSaved(listener: StateSaveListener): () => void {
  stateSaveListeners.add(listener);
  return () => stateSaveListeners.delete(listener);
}

export function saveState(state: GameState) {
  const p = statePath(state.name);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  const tmp = `${p}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2));
  fs.renameSync(tmp, p);
  for (const listener of stateSaveListeners) {
    try {
      listener(state);
    } catch {
      /* 监听器异常不影响落盘 */
    }
  }
}

export function listGames(): GameState[] {
  if (!fs.existsSync(PATHS.workspace)) return [];
  return fs
    .readdirSync(PATHS.workspace)
    .filter((n) => gameExists(n))
    .map((n) => loadState(n));
}

export function createFromTemplate(name: string): string {
  const dir = gameDir(name);
  if (fs.existsSync(dir)) throw new Error(`目录已存在：${path.relative(PATHS.root, dir)}，请换一个 --name`);
  fs.cpSync(PATHS.template, dir, { recursive: true });
  const pkgPath = path.join(dir, 'package.json');
  const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
  pkg.name = name;
  fs.writeFileSync(pkgPath, JSON.stringify(pkg, null, 2) + '\n');
  gitInit(dir);
  return dir;
}

const IGNORED_DIRS = new Set(['node_modules', '.git', 'dist', '.agent', 'release', 'art-src']);

/** 列出游戏目录文件（相对路径 + 大小），资产二进制目录只显示数量 */
export function fileTree(dir: string, max = 300): string {
  const lines: string[] = [];
  const walk = (d: string) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (lines.length >= max) return;
      if (IGNORED_DIRS.has(e.name) || e.name === '.DS_Store') continue;
      const abs = path.join(d, e.name);
      const rel = path.relative(dir, abs).split(path.sep).join('/');
      if (e.isDirectory()) {
        if (rel.startsWith('public/assets/') && rel.split('/').length === 3) {
          lines.push(`${rel}/  (${fs.readdirSync(abs).length} 个文件)`);
          continue;
        }
        walk(abs);
      } else lines.push(`${rel}  (${fs.statSync(abs).size}B)`);
    }
  };
  walk(dir);
  if (lines.length >= max) lines.push(`…（超过 ${max} 个文件，已截断）`);
  return lines.join('\n');
}

function git(dir: string, args: string[]): string {
  return execFileSync('git', ['-c', 'user.name=game-agent', '-c', 'user.email=game-agent@local', ...args], {
    cwd: dir,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

function gitInit(dir: string) {
  try {
    git(dir, ['init', '-q']);
  } catch {
    log.warn('git 不可用，将无法为每个阶段保存版本快照');
  }
}

/** 每个完成的代码里程碑/QA 提交一次，方便回滚：git -C workspace/<name> log */
export function gitCommit(dir: string, message: string) {
  if (!fs.existsSync(path.join(dir, '.git'))) return;
  try {
    git(dir, ['add', '-A']);
    git(dir, ['commit', '-q', '--allow-empty', '-m', message]);
  } catch (e) {
    log.warn(`git 提交失败：${e instanceof Error ? e.message.split('\n')[0] : e}`);
  }
}
