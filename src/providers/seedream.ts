import fs from 'node:fs';
import sharp from 'sharp';
import { dataUrl, ProviderError, requestJson } from './http';

/**
 * 火山引擎方舟 Seedream 图像生成（文生图 / 参考图生图）。
 * 文档：https://www.volcengine.com/docs/82379/1541523
 */
const baseUrl = () => (process.env.ARK_BASE_URL || 'https://ark.cn-beijing.volces.com/api/v3').replace(/\/$/, '');
const model = () => process.env.SEEDREAM_MODEL || 'doubao-seedream-4-0-250828';

export const seedreamAvailable = () => Boolean(process.env.ARK_API_KEY?.trim());

export interface SeedreamOptions {
  prompt: string;
  /** 例如 "2048x2048"、"2560x1440"，或 "2K"/"4K" */
  size?: string;
  /** 参考图（本地文件路径或 http URL），用于保持风格一致或图生图 */
  references?: string[];
}

async function refToUrl(ref: string): Promise<string> {
  if (/^https?:\/\//.test(ref)) return ref;
  // 参考图压到长边 1536 的 JPEG，控制请求体积
  const buf = await sharp(fs.readFileSync(ref)).resize(1536, 1536, { fit: 'inside' }).jpeg({ quality: 90 }).toBuffer();
  return dataUrl(buf, 'image/jpeg');
}

export async function seedreamGenerate(opts: SeedreamOptions): Promise<Buffer> {
  const key = process.env.ARK_API_KEY?.trim();
  if (!key) throw new ProviderError('未设置 ARK_API_KEY，无法调用 Seedream');
  const body: Record<string, unknown> = {
    model: model(),
    prompt: opts.prompt,
    size: opts.size ?? '2048x2048',
    response_format: 'b64_json',
    watermark: false,
    sequential_image_generation: 'disabled',
  };
  if (opts.references?.length) {
    const urls = await Promise.all(opts.references.map(refToUrl));
    body.image = urls.length === 1 ? urls[0] : urls;
  }
  const res = await requestJson<{ data?: { b64_json?: string; url?: string }[]; error?: { message?: string } }>(
    `${baseUrl()}/images/generations`,
    {
      method: 'POST',
      headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      timeoutMs: 300_000,
    },
  );
  const item = res.data?.[0];
  if (item?.b64_json) return Buffer.from(item.b64_json, 'base64');
  if (item?.url) return Buffer.from(await (await fetch(item.url)).arrayBuffer());
  throw new ProviderError(`Seedream 未返回图像：${res.error?.message ?? JSON.stringify(res).slice(0, 300)}`);
}
