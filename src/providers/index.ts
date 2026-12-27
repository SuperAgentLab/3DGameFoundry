import { download } from './http';
import { hunyuanCloudAvailable, hunyuanCloudGenerate, hunyuanLocalAvailable, hunyuanLocalGenerate } from './hunyuan3d';
import { seedreamAvailable } from './seedream';
import { tripoAvailable, tripoGenerate } from './tripo';
import { writeFileAtomic } from '../media/image';
import { resolveUpscaleProvider } from './upscale';

export type Model3DProvider = 'tripo' | 'hunyuan' | 'hunyuan-local';

export function resolveModel3DProvider(): Model3DProvider | null {
  const want = (process.env.MODEL3D_PROVIDER || 'auto').toLowerCase();
  const ok: Record<Model3DProvider, () => boolean> = {
    tripo: tripoAvailable,
    hunyuan: hunyuanCloudAvailable,
    'hunyuan-local': hunyuanLocalAvailable,
  };
  if (want in ok) return ok[want as Model3DProvider]() ? (want as Model3DProvider) : null;
  return (Object.keys(ok) as Model3DProvider[]).find((p) => ok[p]()) ?? null;
}

export interface Generated3D {
  provider: Model3DProvider;
  file: string;
  /** Tripo 建模任务 id（用于后续绑骨与动画） */
  taskId?: string;
  previewUrl?: string;
}

/** 统一的图生 3D 入口：有概念图走图生 3D，没有则走文生 3D（自部署版只支持图生） */
export async function generate3D(opts: {
  provider: Model3DProvider;
  image?: Buffer;
  prompt: string;
  faceLimit: number;
  dest: string;
  onProgress?: (s: string) => void;
}): Promise<Generated3D> {
  const { provider, dest } = opts;
  if (provider === 'tripo') {
    const r = await tripoGenerate({ image: opts.image, prompt: opts.prompt, faceLimit: opts.faceLimit, onProgress: opts.onProgress });
    await download(r.modelUrl, dest);
    return { provider, file: dest, taskId: r.taskId, previewUrl: r.previewUrl };
  }
  if (provider === 'hunyuan') {
    const r = await hunyuanCloudGenerate({ image: opts.image, prompt: opts.prompt, faceCount: opts.faceLimit, onProgress: opts.onProgress });
    await download(r.modelUrl, dest);
    return { provider, file: dest, taskId: r.jobId, previewUrl: r.previewUrl };
  }
  if (!opts.image) throw new Error('自部署混元3D 只支持图生 3D，需要先生成概念图');
  writeFileAtomic(dest, await hunyuanLocalGenerate({ image: opts.image, faceCount: opts.faceLimit }));
  return { provider, file: dest };
}

export function providerSummary(): Record<string, string> {
  return {
    图像生成: seedreamAvailable() ? `Seedream（${process.env.SEEDREAM_MODEL || 'doubao-seedream-4-0-250828'}）` : '不可用（未设置 ARK_API_KEY）→ 贴图用程序化生成',
    '3D 建模': resolveModel3DProvider() ?? '不可用 → 使用免费资源库或程序化几何体',
    超分: resolveUpscaleProvider(),
  };
}
