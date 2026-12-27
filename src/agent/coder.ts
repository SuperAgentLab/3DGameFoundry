import type { ModelRef } from '../config';
import {
  HarnessBuilder,
  type HarnessEvent,
  type HarnessHooks,
  type HarnessSession,
  type McpServerConfig,
  type OrchestratorId,
} from '../orchestrator';
import type { ToolContext } from './tools';

/** 一个里程碑内的编码会话：多次 send 共享上下文（首轮实现 + 若干轮修复）。 */
export type CoderSession = HarnessSession;

export interface CoderSessionOptions extends ToolContext {
  gameName: string;
  milestoneId: string;
  orchestrator?: OrchestratorId;
  skills?: string[];
  mcpServers?: Record<string, McpServerConfig>;
  hooks?: HarnessHooks;
  signal?: AbortSignal;
  onEvent?: (event: HarnessEvent) => void;
  transcriptPath?: string;
}

/** 通过 HarnessBuilder 统一装配编码会话（Builtin / Cursor / Copilot 可无缝切换）。 */
export function createCoderSession(ref: ModelRef, ctx: CoderSessionOptions): CoderSession {
  return HarnessBuilder.forCoding({
    model: ref,
    gameDir: ctx.gameDir,
    gameName: ctx.gameName,
    milestoneId: ctx.milestoneId,
    runChecks: ctx.runChecks,
  })
    .withOrchestrator(ctx.orchestrator)
    .withSkills(ctx.skills)
    .withMcpServers(ctx.mcpServers)
    .withHooks(ctx.hooks)
    .withSignal(ctx.signal)
    .withEventSink(ctx.onEvent)
    .withTranscript(ctx.transcriptPath)
    .buildSession();
}
