import type { ToolContext } from '../agent/tools';
import type { ModelRef } from '../config';
import type { ChatResponse, Message } from '../llm/types';

export type OrchestratorId = 'builtin' | 'cursor' | 'copilot' | (string & {});

/** 执行内核能力声明：用于 HarnessBuilder 在装配期做能力校验 */
export interface OrchestratorCapabilities {
  codingSession: boolean;
  textChat: boolean;
  vision: boolean;
  skills: boolean;
  mcp: boolean;
  streaming: boolean;
  abort: boolean;
}

/** 声明式技能包（目录 skills/<name>/SKILL.md） */
export interface LoadedSkill {
  name: string;
  description: string;
  dir: string;
  skillFile: string;
  content: string;
  references: string[];
  scripts: string[];
}

export type McpServerConfig =
  | {
      command: string;
      args?: string[];
      env?: Record<string, string>;
      cwd?: string;
    }
  | {
      url: string;
      headers?: Record<string, string>;
    };

export interface ToolHookContext {
  toolName: string;
  args: Record<string, unknown>;
  orchestrator: string;
  gameDir: string;
}

export interface ToolAfterHookContext extends ToolHookContext {
  output: string;
  ok: boolean;
  durationMs: number;
}

export interface HarnessHooks {
  beforeTool?: (ctx: ToolHookContext) => Promise<void> | void;
  afterTool?: (ctx: ToolAfterHookContext) => Promise<void> | void;
}

export interface HarnessUsage {
  inputTokens?: number;
  outputTokens?: number;
  durationMs?: number;
  steps?: number;
}

export type HarnessEvent =
  | { type: 'session_start'; orchestrator: string; model: string; skills: string[]; timestamp: string }
  | { type: 'assistant_text'; text: string; timestamp: string }
  | { type: 'tool_start'; toolName: string; argsSummary?: string; timestamp: string }
  | { type: 'tool_end'; toolName: string; ok: boolean; durationMs: number; summary?: string; timestamp: string }
  | { type: 'usage'; usage: HarnessUsage; timestamp: string }
  | { type: 'done'; summary: string; finished: boolean; usage?: HarnessUsage; timestamp: string }
  | { type: 'error'; message: string; timestamp: string };

export interface HarnessSessionOptions extends ToolContext {
  model: ModelRef;
  gameName: string;
  milestoneId: string;
  /** 可覆盖默认系统提示词 */
  systemPrompt?: string;
  /** 已加载的声明式技能包 */
  skills: LoadedSkill[];
  /** 可选 MCP 服务配置（由支持 MCP 的内核透传） */
  mcpServers?: Record<string, McpServerConfig>;
  /** 工具执行前后钩子 */
  hooks?: HarnessHooks;
  /** 取消信号（UI Stop / Ctrl+C 穿透到底层会话） */
  signal?: AbortSignal;
  /** 单轮最大步数（builtin 内核使用） */
  maxSteps?: number;
  /** 结构化事件回调（接入 EventBus / transcript） */
  onEvent?: (event: HarnessEvent) => void;
}

/** 一个里程碑内的编码会话：多次 send 共享上下文（首轮实现 + 若干轮修复）。 */
export interface HarnessSession {
  readonly orchestrator: string;
  readonly model: string;
  send(message: string): Promise<string>;
  close(): Promise<void>;
}

export interface HarnessTextRequest {
  model: ModelRef;
  system: string;
  messages: Message[];
  signal?: AbortSignal;
  onEvent?: (event: HarnessEvent) => void;
}

export interface OrchestratorAvailability {
  ok: boolean;
  detail: string;
}

/** 统一跨 SDK 执行门面：Builtin / Cursor / Copilot 等内核实现同一接口 */
export interface IOrchestrator {
  readonly id: OrchestratorId;
  readonly label: string;
  readonly capabilities: OrchestratorCapabilities;
  isAvailable(): Promise<OrchestratorAvailability> | OrchestratorAvailability;
  createSession(opts: HarnessSessionOptions): HarnessSession;
  chatText?(req: HarnessTextRequest): Promise<ChatResponse>;
}

export function throwIfAborted(signal?: AbortSignal, message = '任务已取消'): void {
  if (!signal?.aborted) return;
  const reason = signal.reason;
  if (reason instanceof Error) throw reason;
  throw new AbortError(typeof reason === 'string' && reason ? reason : message);
}

export class AbortError extends Error {
  readonly aborted = true;
  constructor(message = '任务已取消') {
    super(message);
    this.name = 'AbortError';
  }
}

export function isAbortError(e: unknown): boolean {
  if (!e || typeof e !== 'object') return false;
  const err = e as { name?: string; aborted?: boolean };
  return err.name === 'AbortError' || err.aborted === true;
}
