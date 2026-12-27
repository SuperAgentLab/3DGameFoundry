import sharp from 'sharp';
import { localUpscaler, type Upscaler } from '../media/image';
import { dataUrl, ProviderError, poll, requestJson } from './http';
import { seedreamAvailable, seedreamGenerate } from './seedream';

export type UpscaleProvider = 'seedream' | 'replicate' | 'local';

export function resolveUpscaleProvider(): UpscaleProvider {
  const want = (process.env.UPSCALE_PROVIDER || 'auto').toLowerCase();
  if (want === 'seedream' || want === 'replicate' || want === 'local') return want;
  if (process.env.REPLICATE_API_TOKEN?.trim()) return 'replicate';
  if (seedreamAvailable()) return 'seedream';
  return 'local';
}

/** Seedream 参考图重绘式超分：生成式，细节丰富，但可能轻微改变内容，适合概念图与贴图的局部 */
const seedreamUpscaler: Upscaler = async (crop, factor) => {
  const { width = 512, height = 512 } = await sharp(crop).metadata();
  // Seedream 要求总像素在约 92 万 ~ 1677 万之间
  let w = width * factor;
  let h = height * factor;
  const minPx = 1280 * 720;
  const maxPx = 4096 * 4096;
  const px = w * h;
  const s = px < minPx ? Math.sqrt(minPx / px) : px > maxPx ? Math.sqrt(maxPx / px) : 1;
  w = Math.round((w * s) / 8) * 8;
  h = Math.round((h * s) / 8) * 8;
  const tmp = `${process.env.TMPDIR ?? '/tmp'}/upscale-${Date.now()}-${Math.random().toString(36).slice(2)}.png`;
  await sharp(crop).png().toFile(tmp);
  return seedreamGenerate({
    prompt:
      '对参考图进行高清超分辨率重建：严格保持构图、形状、颜色、光照与内容完全一致，只提升清晰度、锐度和材质细节，去除模糊、噪点与压缩伪影。不要添加或删除任何元素，不要加文字。',
    size: `${w}x${h}`,
    references: [tmp],
  });
};

/** Replicate 上的 Real-ESRGAN 等超分模型（保真度高、不改内容） */
const replicateUpscaler: Upscaler = async (crop, factor) => {
  const token = process.env.REPLICATE_API_TOKEN?.trim();
  if (!token) throw new ProviderError('未设置 REPLICATE_API_TOKEN');
  const modelRef = process.env.REPLICATE_UPSCALE_MODEL || 'nightmareai/real-esrgan';
  const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
  let version = modelRef.includes(':') ? modelRef.split(':')[1] : '';
  if (!version) {
    const m = await requestJson<{ latest_version?: { id: string } }>(`https://api.replicate.com/v1/models/${modelRef}`, { headers });
    version = m.latest_version?.id ?? '';
    if (!version) throw new ProviderError(`无法获取 Replicate 模型 ${modelRef} 的版本`);
  }
  const created = await requestJson<{ id: string; urls: { get: string } }>('https://api.replicate.com/v1/predictions', {
    method: 'POST',
    headers,
    body: JSON.stringify({ version, input: { image: dataUrl(crop), scale: Math.min(4, Math.max(2, Math.round(factor))), face_enhance: false } }),
  });
  const output = await poll(
    async () => {
      const p = await requestJson<{ status: string; output?: string | string[]; error?: string }>(created.urls.get, { headers });
      if (p.status === 'succeeded') return Array.isArray(p.output) ? p.output[0] : p.output;
      if (p.status === 'failed' || p.status === 'canceled') throw new ProviderError(`Replicate 超分失败：${p.error ?? p.status}`);
      return undefined;
    },
    { label: 'Replicate 超分', intervalMs: 2000, timeoutMs: 5 * 60_000 },
  );
  if (!output) throw new ProviderError('Replicate 未返回结果');
  return Buffer.from(await (await fetch(output)).arrayBuffer());
};

export function getUpscaler(provider = resolveUpscaleProvider()): { provider: UpscaleProvider; upscaler: Upscaler } {
  const upscaler = provider === 'seedream' ? seedreamUpscaler : provider === 'replicate' ? replicateUpscaler : localUpscaler;
  return { provider, upscaler };
}
