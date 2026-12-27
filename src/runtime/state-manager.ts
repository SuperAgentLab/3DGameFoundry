import fs from 'node:fs';
import path from 'node:path';
import { PATHS } from '../config';
import { gameDir, gameExists, listGames, loadState, onStateSaved, saveState, type GameState } from '../project/workspace';
import type { EventBus } from './event-bus';

/**
 * 统一状态管理器：封装 state.json 读写，并在每次落盘时自动向 EventBus 推送 state / games 事件；
 * 同时支持可选的外部进程变更监听（用于检测单独在终端运行的 CLI 对 state.json 的修改）。
 */
export class StateManager {
  private readonly unsubSave: () => void;
  private watchTimer: NodeJS.Timeout | null = null;
  private readonly mtimes = new Map<string, number>();

  constructor(private readonly events: EventBus) {
    this.unsubSave = onStateSaved((state) => {
      const f = this.stateFile(state.name);
      if (fs.existsSync(f)) this.mtimes.set(state.name, fs.statSync(f).mtimeMs);
      this.events.emit(state.name, 'state', { reason: 'save' });
      this.events.emit('*', 'games', {});
    });
  }

  gameDir(name: string): string {
    return gameDir(name);
  }

  stateFile(name: string): string {
    return path.join(gameDir(name), '.agent', 'state.json');
  }

  exists(name: string): boolean {
    return gameExists(name);
  }

  load(name: string): GameState {
    return loadState(name);
  }

  save(state: GameState): void {
    saveState(state);
  }

  list(): GameState[] {
    return listGames();
  }

  progressOf(s: GameState) {
    const ids = s.production?.tasks.map((t) => t.id) ?? [];
    const counts: Record<string, number> = {};
    for (const id of ids) {
      const st = s.tasks[id]?.status ?? 'pending';
      counts[st] = (counts[st] ?? 0) + 1;
    }
    const finished = (counts.done ?? 0) + (counts.skipped ?? 0);
    return { total: ids.length, finished, counts, percent: ids.length ? Math.round((finished / ids.length) * 100) : 0 };
  }

  stageOf(s: GameState): string {
    const d = s.design;
    if (!d.plan) return '预制作中';
    if (s.tasks['qa.release']?.status === 'done') return '已发布';
    const started = Object.values(s.tasks).some((t) => t.status !== 'pending');
    return started ? '制作中' : '策划待确认';
  }

  /** 启动轻量级外部文件变更兜底监控（针对另开终端跑 CLI 的场景） */
  startExternalWatcher(intervalMs = 2000): void {
    if (this.watchTimer) return;
    this.watchTimer = setInterval(() => {
      if (!fs.existsSync(PATHS.workspace)) return;
      let any = false;
      for (const name of fs.readdirSync(PATHS.workspace)) {
        const f = this.stateFile(name);
        if (!fs.existsSync(f)) continue;
        const t = fs.statSync(f).mtimeMs;
        if (this.mtimes.get(name) !== t) {
          if (this.mtimes.has(name)) this.events.emit(name, 'state', { reason: 'external' });
          this.mtimes.set(name, t);
          any = true;
        }
      }
      if (any) this.events.emit('*', 'games', {});
    }, intervalMs);
    this.watchTimer.unref();
  }

  dispose(): void {
    this.unsubSave();
    if (this.watchTimer) {
      clearInterval(this.watchTimer);
      this.watchTimer = null;
    }
  }
}
