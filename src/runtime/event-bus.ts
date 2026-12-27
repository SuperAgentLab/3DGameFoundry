import type { TaskStatus } from '../harness/types';
import type { HarnessEvent, HarnessUsage } from '../orchestrator/types';

export type JobKind = 'create' | 'revise' | 'replan' | 'run' | 'improve' | 'scene';

export interface JobSnapshot {
  kind: JobKind;
  label: string;
  startedAt: string;
  endedAt?: string;
  exitCode?: number | null;
  stopped?: boolean;
  running: boolean;
}

export interface ArtifactSummary {
  id: string;
  kind: 'art' | 'scene' | 'code' | 'doc' | 'release' | 'other';
  path: string;
  taskId?: string;
  label?: string;
  createdAt: string;
  size?: number;
}

export interface GameTelemetry {
  inputTokens: number;
  outputTokens: number;
  toolCalls: number;
  agentRuns: number;
  lastUpdatedAt: string | null;
}

export interface RuntimeEventMap {
  log: { line: string; level?: string };
  job: JobSnapshot | null;
  state: { reason?: string };
  games: Record<string, never>;
  task: { taskId: string; status: TaskStatus; summary?: string; score?: number };
  agent: { taskId?: string; event: HarnessEvent };
  usage: { taskId?: string; usage: HarnessUsage; totals: GameTelemetry };
  artifact: ArtifactSummary;
}

export type RuntimeEventName = keyof RuntimeEventMap;
export type RuntimeEventListener = (event: RuntimeEventName, data: unknown) => void;

const MAX_LOG_LINES = 4000;

/**
 * 统一事件总线：替代子进程 stdout 文本流与纯轮询，把任务生命周期、日志、状态变更、
 * Agent 工具事件、Token 用量与产物注册统一分发给 SSE / CLI / 测试监听者。
 */
export class EventBus {
  private readonly listeners = new Map<string, Set<RuntimeEventListener>>();
  private readonly logBuffers = new Map<string, string[]>();
  private readonly telemetry = new Map<string, GameTelemetry>();

  subscribe(channel: string, listener: RuntimeEventListener): () => void {
    let set = this.listeners.get(channel);
    if (!set) {
      set = new Set();
      this.listeners.set(channel, set);
    }
    set.add(listener);
    return () => {
      set!.delete(listener);
      if (!set!.size) this.listeners.delete(channel);
    };
  }

  emit<K extends RuntimeEventName>(channel: string, event: K, data: RuntimeEventMap[K]): void {
    const set = this.listeners.get(channel);
    if (!set) return;
    for (const listener of set) {
      try {
        listener(event, data);
      } catch {
        /* 单个订阅方异常不影响其他订阅方 */
      }
    }
  }

  appendLog(game: string, line: string, level?: string): void {
    let buf = this.logBuffers.get(game);
    if (!buf) {
      buf = [];
      this.logBuffers.set(game, buf);
    }
    buf.push(line);
    if (buf.length > MAX_LOG_LINES) buf.splice(0, buf.length - MAX_LOG_LINES);
    this.emit(game, 'log', { line, level });
  }

  getLogs(game: string, limit = 800): string[] {
    const buf = this.logBuffers.get(game);
    return buf ? buf.slice(-limit) : [];
  }

  clearLogs(game: string): void {
    this.logBuffers.set(game, []);
  }

  recordAgentEvent(game: string, event: HarnessEvent, taskId?: string): void {
    this.emit(game, 'agent', { taskId, event });
    const t = this.ensureTelemetry(game);
    if (event.type === 'session_start') {
      t.agentRuns += 1;
      t.lastUpdatedAt = event.timestamp;
    } else if (event.type === 'tool_start') {
      t.toolCalls += 1;
      t.lastUpdatedAt = event.timestamp;
    } else if (event.type === 'usage') {
      t.inputTokens += event.usage.inputTokens ?? 0;
      t.outputTokens += event.usage.outputTokens ?? 0;
      t.lastUpdatedAt = event.timestamp;
      this.emit(game, 'usage', { taskId, usage: event.usage, totals: { ...t } });
    }
  }

  getTelemetry(game: string): GameTelemetry {
    return { ...this.ensureTelemetry(game) };
  }

  private ensureTelemetry(game: string): GameTelemetry {
    let t = this.telemetry.get(game);
    if (!t) {
      t = { inputTokens: 0, outputTokens: 0, toolCalls: 0, agentRuns: 0, lastUpdatedAt: null };
      this.telemetry.set(game, t);
    }
    return t;
  }
}
