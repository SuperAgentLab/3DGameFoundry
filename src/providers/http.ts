import { writeFileAtomic } from '../media/image';
import { truncate } from '../util';

export class ProviderError extends Error {}

export async function requestJson<T = any>(url: string, init: RequestInit & { timeoutMs?: number } = {}): Promise<T> {
  const { timeoutMs = 120_000, ...rest } = init;
  let lastError: unknown;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const res = await fetch(url, { ...rest, signal: AbortSignal.timeout(timeoutMs) });
      const text = await res.text();
      if (res.status === 429 || res.status >= 500) throw new ProviderError(`HTTP ${res.status}: ${truncate(text, 400)}`);
      if (!res.ok) {
        const err = new ProviderError(`HTTP ${res.status}: ${truncate(text, 600)}`);
        (err as { fatal?: boolean }).fatal = true;
        throw err;
      }
      return (text ? JSON.parse(text) : {}) as T;
    } catch (e) {
      lastError = e;
      if ((e as { fatal?: boolean }).fatal) throw e;
      await sleep(2000 * attempt);
    }
  }
  throw lastError;
}

export async function download(url: string, dest: string): Promise<string> {
  const res = await fetch(url, { signal: AbortSignal.timeout(300_000) });
  if (!res.ok) throw new ProviderError(`下载失败 HTTP ${res.status}：${url}`);
  writeFileAtomic(dest, Buffer.from(await res.arrayBuffer()));
  return dest;
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** 轮询异步任务直到 check 返回非 undefined，或超时 */
export async function poll<T>(
  check: () => Promise<T | undefined>,
  opts: { intervalMs?: number; timeoutMs?: number; label: string; onProgress?: (s: string) => void },
): Promise<T> {
  const deadline = Date.now() + (opts.timeoutMs ?? 15 * 60_000);
  while (Date.now() < deadline) {
    const v = await check();
    if (v !== undefined) return v;
    await sleep(opts.intervalMs ?? 5000);
  }
  throw new ProviderError(`${opts.label} 超时`);
}

export const dataUrl = (buf: Buffer, mime = 'image/png') => `data:${mime};base64,${buf.toString('base64')}`;
