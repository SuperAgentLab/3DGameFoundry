import OpenAI from 'openai';
import { parseToolArgs, type ChatRequest, type ChatResponse, type LLM, type Message, type ToolCall } from './types';

/** OpenAI 官方以及所有 OpenAI 兼容接口（DeepSeek、通义千问、Kimi、智谱、OpenRouter 等）。 */
export class OpenAICompatLLM implements LLM {
  readonly name: string;
  private readonly client: OpenAI;
  private readonly provider: string;
  private readonly model: string;
  private readonly defaultMaxTokens?: number;

  constructor(provider: string, model: string, apiKey: string, baseURL?: string, defaultMaxTokens?: number) {
    this.provider = provider;
    this.model = model;
    this.name = `${provider}:${model}`;
    this.defaultMaxTokens = defaultMaxTokens;
    this.client = new OpenAI({ apiKey, baseURL, maxRetries: 4, timeout: 10 * 60 * 1000 });
  }

  async chat(req: ChatRequest): Promise<ChatResponse> {
    const params: OpenAI.Chat.ChatCompletionCreateParamsNonStreaming = {
      model: this.model,
      messages: [{ role: 'system', content: req.system }, ...toOpenAI(req.messages, this.provider !== 'openai')],
    };
    if (req.tools?.length) {
      params.tools = req.tools.map((t) => ({
        type: 'function' as const,
        function: { name: t.name, description: t.description, parameters: t.parameters },
      }));
    }
    const maxTokens = req.maxTokens ?? this.defaultMaxTokens;
    if (maxTokens) {
      if (this.provider === 'openai') params.max_completion_tokens = maxTokens;
      else params.max_tokens = maxTokens;
    }
    if (req.temperature !== undefined) params.temperature = req.temperature;

    const res = await this.client.chat.completions.create(params);
    const choice = res.choices[0];
    const msg = choice?.message;
    const toolCalls: ToolCall[] = [];
    for (const tc of msg?.tool_calls ?? []) {
      if (tc.type !== 'function') continue;
      toolCalls.push({ id: tc.id, name: tc.function.name, args: parseToolArgs(tc.function.arguments) });
    }
    const reasoning = (msg as { reasoning_content?: string } | undefined)?.reasoning_content;
    return {
      text: msg?.content ?? '',
      toolCalls,
      reasoning: reasoning || undefined,
      truncated: choice?.finish_reason === 'length',
      usage: res.usage ? { input: res.usage.prompt_tokens, output: res.usage.completion_tokens } : undefined,
    };
  }
}

function toOpenAI(messages: Message[], passReasoning: boolean): OpenAI.Chat.ChatCompletionMessageParam[] {
  const out: OpenAI.Chat.ChatCompletionMessageParam[] = [];
  for (const m of messages) {
    if (m.role === 'user') {
      const onlyText = m.content.every((p) => p.type === 'text');
      if (onlyText) {
        // 部分兼容接口（如 DeepSeek）不接受数组形式的 content
        out.push({ role: 'user', content: m.content.map((p) => (p.type === 'text' ? p.text : '')).join('\n\n') });
      } else {
        out.push({
          role: 'user',
          content: m.content.map((p): OpenAI.Chat.ChatCompletionContentPart =>
            p.type === 'text'
              ? { type: 'text', text: p.text }
              : { type: 'image_url', image_url: { url: `data:${p.mediaType};base64,${p.data}` } },
          ),
        });
      }
    } else if (m.role === 'assistant') {
      const msg: OpenAI.Chat.ChatCompletionAssistantMessageParam & { reasoning_content?: string } = {
        role: 'assistant',
        content: m.text || null,
      };
      if (m.toolCalls.length) {
        msg.tool_calls = m.toolCalls.map((c) => ({
          id: c.id,
          type: 'function' as const,
          function: { name: c.name, arguments: JSON.stringify(c.args) },
        }));
      }
      if (passReasoning && m.reasoning) msg.reasoning_content = m.reasoning;
      out.push(msg);
    } else {
      for (const r of m.results) out.push({ role: 'tool', tool_call_id: r.id, content: r.content });
    }
  }
  return out;
}
