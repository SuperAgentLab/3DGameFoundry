import fs from 'node:fs';
import path from 'node:path';
import { PATHS } from '../config';
import type { ChatRequest, ChatResponse, ContentPart, LLM } from './types';

export async function loadCursorSdk() {
  try {
    return await import('@cursor/sdk');
  } catch {
    throw new Error('未安装 @cursor/sdk，请在游戏agent目录运行：npm install @cursor/sdk');
  }
}

export function cursorApiKey(): string {
  const key = process.env.CURSOR_API_KEY?.trim();
  if (!key) throw new Error('使用 cursor provider 需要设置 CURSOR_API_KEY');
  return key;
}

const EXT: Record<string, string> = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp', 'image/gif': 'gif' };
const REVIEW_DIR = '/review';

/**
 * 把 Cursor agent 当作对话模型使用（策划角色与视觉评审）。
 * agent 运行在只读的内存文件系统上：看不到宿主机文件、没有 Shell。
 * 图片写进这个文件系统，由 agent 用 Read 工具读取——Read 对图片返回的是图像本身，模型能直接看图。
 */
export class CursorTextLLM implements LLM {
  readonly name: string;
  private readonly model: string;

  constructor(model: string) {
    this.model = model;
    this.name = `cursor:${model}`;
  }

  async chat(req: ChatRequest): Promise<ChatResponse> {
    if (req.tools?.length) {
      throw new Error('cursor provider 不支持通用工具调用；它作为 CODER_MODEL 时由专门的 Cursor 编码会话处理');
    }
    const files: Record<string, Uint8Array> = {};
    const partText = (p: ContentPart) => {
      if (p.type === 'text') return p.text;
      const file = `${REVIEW_DIR}/image-${Object.keys(files).length + 1}.${EXT[p.mediaType] ?? 'png'}`;
      files[file] = Buffer.from(p.data, 'base64');
      return `[图片 ${file}]`;
    };
    const transcript = req.messages
      .map((m) => {
        if (m.role === 'user') return m.content.map(partText).join('\n');
        if (m.role === 'assistant') return `【你之前的回复】\n${m.text}`;
        return '';
      })
      .join('\n\n');
    const images = Object.keys(files);
    const imageRule = images.length
      ? `\n\n本次需要你看图：先用 Read 工具依次读取 ${images.join('、')}（共 ${images.length} 张，顺序与上文 [图片 …] 标记一致），仔细观察后再回答。除读取这些图片外不要调用其他工具。`
      : '\n\n（只需用文字直接回复，不要调用任何工具。）';
    const prompt = `${req.system}\n\n${transcript}${imageRule}`;

    const scratch = path.join(PATHS.runs, '.cursor-scratch');
    fs.mkdirSync(scratch, { recursive: true });
    const { Agent, readOnlyFs, tempFs } = await loadCursorSdk();
    const run = () =>
      Agent.prompt(prompt, {
        apiKey: cursorApiKey(),
        model: { id: this.model },
        local: { cwd: scratch, fs: readOnlyFs(tempFs(files)), reportedWorkspacePath: REVIEW_DIR },
      });
    let result: Awaited<ReturnType<typeof run>> | undefined;
    for (let attempt = 1; attempt <= 2 && !result; attempt++) {
      try {
        result = await withTimeout(run(), PROMPT_TIMEOUT_MS);
      } catch (e) {
        if (attempt === 2 || !(e instanceof PromptTimeout)) throw e;
        console.warn(`Cursor agent ${PROMPT_TIMEOUT_MS / 60000} 分钟无响应，重试一次`);
      }
    }
    if (result!.status !== 'finished') {
      throw new Error(`Cursor agent 运行失败（${result!.status}）：${result!.error?.message ?? '未知错误'}`);
    }
    return { text: result!.result ?? '', toolCalls: [] };
  }
}

/** 输出过长时 agent 会反复撞到单轮输出上限、不断续写而不结束；超时后放弃 */
const PROMPT_TIMEOUT_MS = Number(process.env.CURSOR_PROMPT_TIMEOUT_MIN ?? 30) * 60_000;

class PromptTimeout extends Error {}

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout;
  return Promise.race([
    p.finally(() => clearTimeout(timer)),
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new PromptTimeout(`Cursor agent 超过 ${ms / 60000} 分钟无响应`)), ms);
    }),
  ]);
}
