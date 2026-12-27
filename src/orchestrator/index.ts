import { BuiltinLoopOrchestrator } from './adapters/builtin';
import { CopilotOrchestrator } from './adapters/copilot';
import { CursorOrchestrator } from './adapters/cursor';
import { registerOrchestrator } from './builder';

// 注册内置三套执行内核（可按需继续扩展新内核）
registerOrchestrator(new BuiltinLoopOrchestrator());
registerOrchestrator(new CursorOrchestrator());
registerOrchestrator(new CopilotOrchestrator());

export { BuiltinLoopOrchestrator } from './adapters/builtin';
export {
  buildCopilotCliArgs,
  copilotAvailability,
  copilotCliPath,
  CopilotOrchestrator,
  copilotToken,
  detectCopilotCli,
  loadCopilotSdk,
  parseCopilotEventObject,
  parseCopilotJsonLine,
} from './adapters/copilot';
export { CursorOrchestrator } from './adapters/cursor';
export {
  getOrchestrator,
  HarnessBuilder,
  listOrchestrators,
  registerOrchestrator,
  resolveOrchestratorId,
  type CodingBuilderInput,
} from './builder';
export { discoverSkills, formatSkillsPrompt, loadSkills } from './skills';
export {
  AbortError,
  isAbortError,
  throwIfAborted,
  type HarnessEvent,
  type HarnessHooks,
  type HarnessSession,
  type HarnessSessionOptions,
  type HarnessTextRequest,
  type HarnessUsage,
  type IOrchestrator,
  type LoadedSkill,
  type McpServerConfig,
  type OrchestratorAvailability,
  type OrchestratorCapabilities,
  type OrchestratorId,
} from './types';
