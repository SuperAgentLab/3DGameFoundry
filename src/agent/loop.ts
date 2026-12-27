import type { LLM, Message, ToolSpec } from '../llm/types';
import { PARSE_ERROR_KEY } from '../llm/types';
import { throwIfAborted, type HarnessEvent, type HarnessHooks, type HarnessUsage } from '../orchestrator/types';
import { errorMessage, indent, log, truncate } from '../util';

export interface Tool {
  spec: ToolSpec;
  run: (args: Record<string, unknown>) => Promise<string>;
}

export interface LoopOptions {
  llm: LLM;
  system: string;
  /** 会被就地追加，便于后续轮次继续同一段对话 */
  messages: Message[];
  tools: Tool[];
  maxSteps: number;
  finishTool: string;
  signal?: AbortSignal;
  hooks?: HarnessHooks;
  orchestrator?: string;
  gameDir?: string;
  onEvent?: (event: HarnessEvent) => void;
}

export interface LoopResult {
  finished: boolean;
  summary: string;
  steps: number;
  usage: HarnessUsage;
}

const MAX_TOOL_OUTPUT = 16000;
const HISTORY_BUDGET_CHARS = 350_000;
const KEEP_RECENT = 14;

export async function runToolLoop(o: LoopOptions): Promise<LoopResult> {
  const byName = new Map(o.tools.map((t) => [t.spec.name, t]));
  const specs = o.tools.map((t) => t.spec);
  let nudges = 0;
  let inputTokens = 0;
  let outputTokens = 0;
  const startedAt = Date.now();
  const emit = (e: HarnessEvent) => o.onEvent?.(e);
  const now = () => new Date().toISOString();

  for (let step = 1; step <= o.maxSteps; step++) {
    throwIfAborted(o.signal);
    compactHistory(o.messages);
    const res = await o.llm.chat({ system: o.system, messages: o.messages, tools: specs });
    throwIfAborted(o.signal);
    if (res.usage) {
      inputTokens += res.usage.input;
      outputTokens += res.usage.output;
      emit({ type: 'usage', usage: { inputTokens: res.usage.input, outputTokens: res.usage.output }, timestamp: now() });
    }
    o.messages.push({ role: 'assistant', text: res.text, toolCalls: res.toolCalls, reasoning: res.reasoning });
    if (res.text.trim()) {
      log.dim(indent(truncate(res.text.trim(), 500)));
      emit({ type: 'assistant_text', text: res.text.trim(), timestamp: now() });
    }

    if (!res.toolCalls.length) {
      if (nudges++ >= 2) {
        const usage: HarnessUsage = { inputTokens, outputTokens, durationMs: Date.now() - startedAt, steps: step };
        emit({ type: 'done', summary: res.text, finished: false, usage, timestamp: now() });
        return { finished: false, summary: res.text, steps: step, usage };
      }
      o.messages.push({
        role: 'user',
        content: [{ type: 'text', text: `请继续使用工具完成任务。全部完成并且 run_checks 通过后，调用 ${o.finishTool}。` }],
      });
      continue;
    }

    const results = [];
    let finishedSummary: string | null = null;
    for (const call of res.toolCalls) {
      throwIfAborted(o.signal);
      const argsSummary = describeArgs(call.args);
      log.dim(`  · ${call.name}(${argsSummary})`);
      emit({ type: 'tool_start', toolName: call.name, argsSummary, timestamp: now() });
      const t0 = Date.now();
      let out: string;
      let ok = true;
      if (PARSE_ERROR_KEY in call.args) {
        ok = false;
        out = res.truncated
          ? '错误：输出超过长度上限，工具参数 JSON 被截断。请把大文件拆成多个小模块，或用 edit_file 分段修改。'
          : `错误：工具参数不是合法 JSON：${String(call.args[PARSE_ERROR_KEY])}`;
      } else {
        const tool = byName.get(call.name);
        if (!tool) {
          ok = false;
          out = `错误：未知工具 ${call.name}`;
        } else {
          try {
            await o.hooks?.beforeTool?.({
              toolName: call.name,
              args: call.args,
              orchestrator: o.orchestrator ?? 'builtin',
              gameDir: o.gameDir ?? '',
            });
            out = await tool.run(call.args);
            ok = !out.startsWith('错误');
          } catch (e) {
            ok = false;
            out = `错误：${errorMessage(e)}`;
          }
        }
      }
      const durationMs = Date.now() - t0;
      await o.hooks?.afterTool?.({
        toolName: call.name,
        args: call.args,
        orchestrator: o.orchestrator ?? 'builtin',
        gameDir: o.gameDir ?? '',
        output: out,
        ok,
        durationMs,
      });
      emit({ type: 'tool_end', toolName: call.name, ok, durationMs, summary: truncate(out, 240), timestamp: now() });
      if (call.name === o.finishTool && ok) finishedSummary = String(call.args.summary ?? '');
      results.push({ id: call.id, name: call.name, content: truncate(out, MAX_TOOL_OUTPUT) });
    }
    o.messages.push({ role: 'tool', results });
    if (finishedSummary !== null) {
      const usage: HarnessUsage = { inputTokens, outputTokens, durationMs: Date.now() - startedAt, steps: step };
      emit({ type: 'done', summary: finishedSummary, finished: true, usage, timestamp: now() });
      return { finished: true, summary: finishedSummary, steps: step, usage };
    }
  }
  const usage: HarnessUsage = { inputTokens, outputTokens, durationMs: Date.now() - startedAt, steps: o.maxSteps };
  const summary = '达到单轮最大步数，已停止';
  emit({ type: 'done', summary, finished: false, usage, timestamp: now() });
  return { finished: false, summary, steps: o.maxSteps, usage };
}

function describeArgs(args: Record<string, unknown>): string {
  if (typeof args.path === 'string') {
    const extra = typeof args.content === 'string' ? `, ${args.content.length} 字符` : '';
    return `${args.path}${extra}`;
  }
  if (typeof args.query === 'string') return args.query;
  if (typeof args.id === 'string') return args.id;
  return '';
}

function messageSize(m: Message): number {
  if (m.role === 'user') return m.content.reduce((n, p) => n + (p.type === 'text' ? p.text.length : 1000), 0);
  if (m.role === 'assistant') return m.text.length + JSON.stringify(m.toolCalls).length;
  return m.results.reduce((n, r) => n + r.content.length, 0);
}

/** 对话过长时，把较早的工具输出和大段写入内容替换成占位文字，保留首条任务说明和最近的消息 */
function compactHistory(messages: Message[]) {
  let total = messages.reduce((n, m) => n + messageSize(m), 0);
  if (total <= HISTORY_BUDGET_CHARS) return;
  for (let i = 1; i < messages.length - KEEP_RECENT && total > HISTORY_BUDGET_CHARS * 0.6; i++) {
    const m = messages[i];
    const before = messageSize(m);
    if (m.role === 'tool') {
      for (const r of m.results) if (r.content.length > 300) r.content = `${r.content.slice(0, 200)}\n…（早期工具输出已省略）`;
    } else if (m.role === 'assistant') {
      for (const c of m.toolCalls) {
        for (const key of ['content', 'new_string', 'old_string']) {
          const v = c.args[key];
          if (typeof v === 'string' && v.length > 300) c.args[key] = `${v.slice(0, 120)}…（已省略）`;
        }
      }
    }
    total -= before - messageSize(m);
  }
}
