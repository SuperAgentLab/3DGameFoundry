import { CopilotOrchestrator } from '../orchestrator/adapters/copilot';
import type { ChatRequest, ChatResponse, LLM } from './types';

/**
 * 把 GitHub Copilot（@github/copilot-sdk 或本机 copilot CLI）当作对话/视觉评审模型使用。
 * 支持 PLANNER_MODEL=copilot:<model> 与 CRITIC_MODEL=copilot:<model>（含图片附件评审）。
 */
export class CopilotTextLLM implements LLM {
  readonly name: string;
  private readonly model: string;
  private readonly orchestrator = new CopilotOrchestrator();

  constructor(model: string) {
    this.model = model;
    this.name = `copilot:${model}`;
  }

  async chat(req: ChatRequest): Promise<ChatResponse> {
    if (req.tools?.length) {
      throw new Error('copilot provider 不支持通用工具调用；它作为 CODER_MODEL 时由 CopilotOrchestrator 编码会话处理');
    }
    return this.orchestrator.chatText({
      model: { provider: 'copilot', model: this.model },
      system: req.system,
      messages: req.messages,
    });
  }
}
