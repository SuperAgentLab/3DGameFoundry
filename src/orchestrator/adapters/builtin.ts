import { runToolLoop } from '../../agent/loop';
import { coderSystemPrompt } from '../../agent/prompts';
import { createCoderTools } from '../../agent/tools';
import { SETTINGS } from '../../config';
import { createLLM } from '../../llm';
import type { ChatResponse, Message } from '../../llm/types';
import { log } from '../../util';
import { formatSkillsPrompt } from '../skills';
import {
  throwIfAborted,
  type HarnessSession,
  type HarnessSessionOptions,
  type HarnessTextRequest,
  type IOrchestrator,
  type OrchestratorCapabilities,
} from '../types';

const CAPABILITIES: OrchestratorCapabilities = {
  codingSession: true,
  textChat: true,
  vision: true,
  skills: true,
  mcp: false,
  streaming: false,
  abort: true,
};

/**
 * 内置工具循环内核：支持 Anthropic / OpenAI / DeepSeek / Qwen / Kimi / Zhipu / OpenRouter / Compat。
 */
export class BuiltinLoopOrchestrator implements IOrchestrator {
  readonly id = 'builtin';
  readonly label = 'Builtin ToolLoop';
  readonly capabilities = CAPABILITIES;

  isAvailable() {
    return { ok: true, detail: '内置多模型工具循环（支持 Anthropic / OpenAI / 国产兼容接口）' };
  }

  createSession(opts: HarnessSessionOptions): HarnessSession {
    return new BuiltinHarnessSession(opts);
  }

  async chatText(req: HarnessTextRequest): Promise<ChatResponse> {
    throwIfAborted(req.signal);
    const llm = createLLM(req.model);
    const res = await llm.chat({ system: req.system, messages: req.messages });
    throwIfAborted(req.signal);
    if (res.usage) {
      req.onEvent?.({
        type: 'usage',
        usage: { inputTokens: res.usage.input, outputTokens: res.usage.output },
        timestamp: new Date().toISOString(),
      });
    }
    return res;
  }
}

class BuiltinHarnessSession implements HarnessSession {
  readonly orchestrator = 'builtin';
  readonly model: string;
  private readonly messages: Message[] = [];
  private readonly system: string;
  private readonly llm;
  private readonly tools;
  private readonly opts: HarnessSessionOptions;

  constructor(opts: HarnessSessionOptions) {
    this.opts = opts;
    this.model = `${opts.model.provider}:${opts.model.model}`;
    this.system = (opts.systemPrompt ?? coderSystemPrompt('builtin')) + formatSkillsPrompt(opts.skills);
    this.llm = createLLM(opts.model);
    this.tools = createCoderTools(opts);
  }

  async send(message: string): Promise<string> {
    throwIfAborted(this.opts.signal);
    this.messages.push({ role: 'user', content: [{ type: 'text', text: message }] });
    const r = await runToolLoop({
      llm: this.llm,
      system: this.system,
      messages: this.messages,
      tools: this.tools,
      maxSteps: this.opts.maxSteps ?? SETTINGS.coderMaxSteps,
      finishTool: 'finish',
      signal: this.opts.signal,
      hooks: this.opts.hooks,
      orchestrator: this.orchestrator,
      gameDir: this.opts.gameDir,
      onEvent: this.opts.onEvent,
    });
    if (!r.finished) log.warn(`编码代理未正常结束（${r.summary.slice(0, 80)}），继续进入验证`);
    return r.summary;
  }

  async close() {}
}
