import Anthropic from '@anthropic-ai/sdk';
import type { ChatRequest, ChatResponse, LLM, Message, ToolCall } from './types';

export class AnthropicLLM implements LLM {
  readonly name: string;
  private readonly client: Anthropic;
  private readonly model: string;
  private readonly defaultMaxTokens: number;

  constructor(model: string, apiKey: string, baseURL?: string, defaultMaxTokens = 16000) {
    this.model = model;
    this.name = `anthropic:${model}`;
    this.defaultMaxTokens = defaultMaxTokens;
    this.client = new Anthropic({ apiKey, baseURL, maxRetries: 4 });
  }

  async chat(req: ChatRequest): Promise<ChatResponse> {
    const stream = this.client.messages.stream({
      model: this.model,
      max_tokens: req.maxTokens ?? this.defaultMaxTokens,
      system: req.system,
      messages: toAnthropic(req.messages),
      ...(req.tools?.length
        ? {
            tools: req.tools.map((t) => ({
              name: t.name,
              description: t.description,
              input_schema: t.parameters as Anthropic.Tool.InputSchema,
            })),
          }
        : {}),
      ...(req.temperature !== undefined ? { temperature: req.temperature } : {}),
    });
    const res = await stream.finalMessage();

    let text = '';
    const toolCalls: ToolCall[] = [];
    for (const block of res.content) {
      if (block.type === 'text') text += block.text;
      else if (block.type === 'tool_use') {
        toolCalls.push({ id: block.id, name: block.name, args: (block.input ?? {}) as Record<string, unknown> });
      }
    }
    return {
      text,
      toolCalls,
      truncated: res.stop_reason === 'max_tokens',
      usage: { input: res.usage.input_tokens, output: res.usage.output_tokens },
    };
  }
}

function toAnthropic(messages: Message[]): Anthropic.MessageParam[] {
  const out: Anthropic.MessageParam[] = [];
  const pushUser = (content: Anthropic.ContentBlockParam[]) => {
    const prev = out[out.length - 1];
    if (prev && prev.role === 'user' && Array.isArray(prev.content)) prev.content.push(...content);
    else out.push({ role: 'user', content });
  };

  for (const m of messages) {
    if (m.role === 'user') {
      pushUser(
        m.content.map((p): Anthropic.ContentBlockParam =>
          p.type === 'text'
            ? { type: 'text', text: p.text }
            : { type: 'image', source: { type: 'base64', media_type: p.mediaType, data: p.data } },
        ),
      );
    } else if (m.role === 'assistant') {
      const content: Anthropic.ContentBlockParam[] = [];
      if (m.text) content.push({ type: 'text', text: m.text });
      for (const c of m.toolCalls) content.push({ type: 'tool_use', id: c.id, name: c.name, input: c.args });
      if (!content.length) content.push({ type: 'text', text: '(无内容)' });
      out.push({ role: 'assistant', content });
    } else {
      pushUser(m.results.map((r) => ({ type: 'tool_result', tool_use_id: r.id, content: r.content })));
    }
  }
  return out;
}
