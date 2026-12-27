import { coderSystemPrompt } from '../../agent/prompts';
import { PATHS } from '../../config';
import { cursorApiKey, CursorTextLLM, loadCursorSdk } from '../../llm/cursor';
import type { ChatResponse } from '../../llm/types';
import { indent, log, truncate } from '../../util';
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
  streaming: true,
  abort: true,
};

/** Cursor SDK 本地 Agent 适配器 */
export class CursorOrchestrator implements IOrchestrator {
  readonly id = 'cursor';
  readonly label = 'Cursor SDK';
  readonly capabilities = CAPABILITIES;

  async isAvailable() {
    const hasKey = Boolean(process.env.CURSOR_API_KEY?.trim());
    try {
      await loadCursorSdk();
      return hasKey
        ? { ok: true, detail: '@cursor/sdk 已安装，CURSOR_API_KEY 已配置' }
        : { ok: false, detail: '@cursor/sdk 已安装，但缺少 CURSOR_API_KEY' };
    } catch {
      return { ok: false, detail: hasKey ? 'CURSOR_API_KEY 已配置，但未安装 @cursor/sdk' : '未安装 @cursor/sdk 且未设置 CURSOR_API_KEY' };
    }
  }

  createSession(opts: HarnessSessionOptions): HarnessSession {
    return new CursorHarnessSession(opts);
  }

  async chatText(req: HarnessTextRequest): Promise<ChatResponse> {
    throwIfAborted(req.signal);
    const llm = new CursorTextLLM(req.model.model);
    const res = await llm.chat({ system: req.system, messages: req.messages });
    throwIfAborted(req.signal);
    return res;
  }
}

class CursorHarnessSession implements HarnessSession {
  readonly orchestrator = 'cursor';
  readonly model: string;
  private agent: Awaited<ReturnType<typeof import('@cursor/sdk').Agent.create>> | null = null;
  private readonly opts: HarnessSessionOptions;

  constructor(opts: HarnessSessionOptions) {
    this.opts = opts;
    this.model = `cursor:${opts.model.model}`;
  }

  async send(message: string): Promise<string> {
    throwIfAborted(this.opts.signal);
    let text = message;
    if (!this.agent) {
      const { Agent } = await loadCursorSdk();
      this.agent = await Agent.create({
        apiKey: cursorApiKey(),
        model: { id: this.opts.model.model },
        local: { cwd: this.opts.gameDir },
      });
      const cli = `npm --prefix "${PATHS.root}" run --silent agent --`;
      const shellHelp = [
        `- 完整验证：${cli} verify ${this.opts.gameName} --milestone ${this.opts.milestoneId}`,
        `- 搜索模型：${cli} assets search "关键词"`,
        `- 导入模型：${cli} assets import ${this.opts.gameName} <资源id>`,
      ].join('\n');
      const system = (this.opts.systemPrompt ?? coderSystemPrompt('shell', shellHelp)) + formatSkillsPrompt(this.opts.skills);
      text = `${system}\n\n---\n\n${message}`;
    }

    const startedAt = Date.now();
    const run = await this.agent.send(text);
    const onAbort = () => {
      void this.close();
    };
    this.opts.signal?.addEventListener('abort', onAbort, { once: true });
    try {
      log.dim(`  Cursor agent=${this.agent.agentId} run=${run.id}`);
      for await (const event of run.stream()) {
        throwIfAborted(this.opts.signal);
        if (event.type !== 'assistant') continue;
        for (const block of event.message.content) {
          if (block.type === 'text' && block.text.trim()) {
            log.dim(indent(truncate(block.text.trim(), 400)));
            this.opts.onEvent?.({ type: 'assistant_text', text: block.text.trim(), timestamp: new Date().toISOString() });
          } else if (block.type === 'tool_use') {
            log.dim(`  · ${block.name}`);
            this.opts.onEvent?.({ type: 'tool_start', toolName: block.name, timestamp: new Date().toISOString() });
          }
        }
      }
      const result = await run.wait();
      throwIfAborted(this.opts.signal);
      if (result.status !== 'finished') {
        const errMsg = `Cursor agent 运行失败（${result.status}）：${result.error?.message ?? '未知错误'}`;
        this.opts.onEvent?.({ type: 'error', message: errMsg, timestamp: new Date().toISOString() });
        throw new Error(errMsg);
      }
      const summary = result.result ?? '';
      this.opts.onEvent?.({
        type: 'done',
        summary,
        finished: true,
        usage: { durationMs: Date.now() - startedAt },
        timestamp: new Date().toISOString(),
      });
      return summary;
    } finally {
      this.opts.signal?.removeEventListener('abort', onAbort);
    }
  }

  async close() {
    if (this.agent) await this.agent[Symbol.asyncDispose]();
    this.agent = null;
  }
}
