import crypto from 'node:crypto';
import { toUploadJpeg } from '../media/image';
import { ProviderError, poll, requestJson } from './http';

/**
 * 腾讯混元 3D：
 * - 云 API（ai3d，TC3-HMAC-SHA256 签名）：SubmitHunyuanTo3DJob / QueryHunyuanTo3DJob（设置 HUNYUAN3D_PRO=1 使用 Pro 版接口）
 * - 自部署开源版（Hunyuan3D-2 的 api_server.py）：POST {HUNYUAN3D_LOCAL_URL}/generate
 */
const HOST = 'ai3d.tencentcloudapi.com';
const SERVICE = 'ai3d';
const VERSION = '2025-05-13';

export const hunyuanCloudAvailable = () =>
  Boolean(process.env.TENCENTCLOUD_SECRET_ID?.trim() && process.env.TENCENTCLOUD_SECRET_KEY?.trim());
export const hunyuanLocalAvailable = () => Boolean(process.env.HUNYUAN3D_LOCAL_URL?.trim());

const sha256 = (s: string) => crypto.createHash('sha256').update(s).digest('hex');
const hmac = (k: Buffer | string, s: string) => crypto.createHmac('sha256', k).update(s).digest();

async function tcCall<T>(action: string, payload: Record<string, unknown>): Promise<T> {
  const secretId = process.env.TENCENTCLOUD_SECRET_ID!.trim();
  const secretKey = process.env.TENCENTCLOUD_SECRET_KEY!.trim();
  const region = process.env.TENCENTCLOUD_REGION || 'ap-guangzhou';
  const ts = Math.floor(Date.now() / 1000);
  const date = new Date(ts * 1000).toISOString().slice(0, 10);
  const body = JSON.stringify(payload);
  const contentType = 'application/json; charset=utf-8';

  const canonical = [
    'POST',
    '/',
    '',
    `content-type:${contentType}\nhost:${HOST}\nx-tc-action:${action.toLowerCase()}\n`,
    'content-type;host;x-tc-action',
    sha256(body),
  ].join('\n');
  const scope = `${date}/${SERVICE}/tc3_request`;
  const toSign = ['TC3-HMAC-SHA256', String(ts), scope, sha256(canonical)].join('\n');
  const kSigning = hmac(hmac(hmac(`TC3${secretKey}`, date), SERVICE), 'tc3_request');
  const signature = crypto.createHmac('sha256', kSigning).update(toSign).digest('hex');

  const res = await requestJson<{ Response: T & { Error?: { Code: string; Message: string } } }>(`https://${HOST}`, {
    method: 'POST',
    headers: {
      Authorization: `TC3-HMAC-SHA256 Credential=${secretId}/${scope}, SignedHeaders=content-type;host;x-tc-action, Signature=${signature}`,
      'Content-Type': contentType,
      Host: HOST,
      'X-TC-Action': action,
      'X-TC-Timestamp': String(ts),
      'X-TC-Version': VERSION,
      'X-TC-Region': region,
    },
    body,
  });
  if (res.Response.Error) throw new ProviderError(`混元3D ${action} 失败：${res.Response.Error.Code} ${res.Response.Error.Message}`);
  return res.Response;
}

export interface HunyuanResult {
  jobId: string;
  modelUrl: string;
  previewUrl?: string;
}

export async function hunyuanCloudGenerate(opts: {
  image?: Buffer;
  prompt: string;
  faceCount?: number;
  onProgress?: (s: string) => void;
}): Promise<HunyuanResult> {
  const pro = process.env.HUNYUAN3D_PRO === '1';
  const payload: Record<string, unknown> = { ResultFormat: 'GLB', EnablePBR: true };
  if (opts.image) payload.ImageBase64 = (await toUploadJpeg(opts.image)).toString('base64');
  else payload.Prompt = opts.prompt.slice(0, 1000);
  if (pro && opts.faceCount) payload.FaceCount = Math.max(40000, Math.min(1500000, opts.faceCount));

  const submit = await tcCall<{ JobId: string }>(pro ? 'SubmitHunyuanTo3DProJob' : 'SubmitHunyuanTo3DJob', payload);
  const query = pro ? 'QueryHunyuanTo3DProJob' : 'QueryHunyuanTo3DJob';
  let lastStatus = '';
  const done = await poll(
    async () => {
      const r = await tcCall<{
        Status: string;
        ErrorMessage?: string;
        ResultFile3Ds?: { Type?: string; Url?: string; PreviewImageUrl?: string }[];
      }>(query, { JobId: submit.JobId });
      if (r.Status === 'DONE') return r;
      if (r.Status === 'FAIL') throw new ProviderError(`混元3D 任务失败：${r.ErrorMessage ?? ''}`);
      if (r.Status !== lastStatus) opts.onProgress?.(`混元3D ${(lastStatus = r.Status)}`);
      return undefined;
    },
    { label: '混元3D 生成', intervalMs: 8000, timeoutMs: 20 * 60_000 },
  );
  const files = done.ResultFile3Ds ?? [];
  const glb = files.find((f) => f.Type?.toUpperCase() === 'GLB') ?? files.find((f) => f.Url?.toLowerCase().includes('.glb'));
  if (!glb?.Url) throw new ProviderError(`混元3D 未返回 GLB 文件：${JSON.stringify(files).slice(0, 300)}`);
  return { jobId: submit.JobId, modelUrl: glb.Url, previewUrl: glb.PreviewImageUrl };
}

/** 自部署的 Hunyuan3D-2 api_server：同步返回 GLB 二进制 */
export async function hunyuanLocalGenerate(opts: { image: Buffer; faceCount?: number }): Promise<Buffer> {
  const url = `${process.env.HUNYUAN3D_LOCAL_URL!.replace(/\/$/, '')}/generate`;
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      image: (await toUploadJpeg(opts.image)).toString('base64'),
      texture: true,
      ...(opts.faceCount ? { face_count: opts.faceCount } : {}),
    }),
    signal: AbortSignal.timeout(30 * 60_000),
  });
  if (!res.ok) throw new ProviderError(`自部署混元3D 返回 HTTP ${res.status}`);
  return Buffer.from(await res.arrayBuffer());
}
