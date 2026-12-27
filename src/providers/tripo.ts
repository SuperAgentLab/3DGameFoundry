import { toUploadJpeg } from '../media/image';
import { ProviderError, poll, requestJson } from './http';

/**
 * Tripo3D OpenAPI：图生 3D / 文生 3D / 自动绑骨 / 动画重定向。
 * 文档：https://platform.tripo3d.ai/docs
 */
const base = () => (process.env.TRIPO_BASE_URL || 'https://api.tripo3d.ai/v2/openapi').replace(/\/$/, '');
const key = () => {
  const k = process.env.TRIPO_API_KEY?.trim();
  if (!k) throw new ProviderError('未设置 TRIPO_API_KEY');
  return k;
};

export const tripoAvailable = () => Boolean(process.env.TRIPO_API_KEY?.trim());

/** Tripo 预设动画（animate_retarget 的 animation 参数为 preset:<name>） */
export const TRIPO_ANIMATIONS = ['idle', 'walk', 'run', 'jump', 'climb', 'dive', 'slash', 'shoot', 'hurt', 'fall', 'turn'];

interface TripoResponse<T> {
  code: number;
  message?: string;
  data: T;
}

interface TripoTask {
  task_id: string;
  status: 'queued' | 'running' | 'success' | 'failed' | 'banned' | 'expired' | 'cancelled' | 'unknown';
  progress?: number;
  output?: Record<string, string | undefined>;
}

async function call<T>(path: string, init: RequestInit): Promise<T> {
  const res = await requestJson<TripoResponse<T>>(`${base()}${path}`, {
    ...init,
    headers: { Authorization: `Bearer ${key()}`, ...(init.headers ?? {}) },
  });
  if (res.code !== 0) throw new ProviderError(`Tripo 错误 ${res.code}：${res.message ?? ''}`);
  return res.data;
}

async function upload(image: Buffer): Promise<string> {
  const form = new FormData();
  form.append('file', new Blob([new Uint8Array(image)], { type: 'image/jpeg' }), 'concept.jpg');
  const data = await call<{ image_token: string }>('/upload', { method: 'POST', body: form });
  return data.image_token;
}

async function createTask(body: Record<string, unknown>): Promise<string> {
  const data = await call<{ task_id: string }>('/task', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  return data.task_id;
}

async function waitTask(taskId: string, label: string, onProgress?: (s: string) => void): Promise<TripoTask> {
  let last = -1;
  return poll(
    async () => {
      const t = await call<TripoTask>(`/task/${taskId}`, { method: 'GET' });
      if (t.status === 'success') return t;
      if (['failed', 'banned', 'expired', 'cancelled', 'unknown'].includes(t.status)) {
        throw new ProviderError(`Tripo ${label} 任务 ${taskId} 状态：${t.status}`);
      }
      if (onProgress && t.progress !== undefined && t.progress !== last) {
        last = t.progress;
        onProgress(`Tripo ${label} ${t.progress}%`);
      }
      return undefined;
    },
    { label: `Tripo ${label}`, intervalMs: 5000, timeoutMs: 20 * 60_000 },
  );
}

function modelUrl(t: TripoTask): string {
  const o = t.output ?? {};
  const url = o.pbr_model ?? o.model ?? o.base_model;
  if (!url) throw new ProviderError(`Tripo 任务 ${t.task_id} 没有返回模型地址`);
  return url;
}

export interface TripoModelResult {
  taskId: string;
  modelUrl: string;
  previewUrl?: string;
}

export interface TripoGenerateOptions {
  /** 概念图（任意格式），优先走图生 3D；为空时走文生 3D */
  image?: Buffer;
  prompt: string;
  faceLimit?: number;
  onProgress?: (s: string) => void;
}

export async function tripoGenerate(opts: TripoGenerateOptions): Promise<TripoModelResult> {
  const common: Record<string, unknown> = { texture: true, pbr: true };
  if (opts.faceLimit) common.face_limit = opts.faceLimit;
  if (process.env.TRIPO_MODEL_VERSION) common.model_version = process.env.TRIPO_MODEL_VERSION;

  let body: Record<string, unknown>;
  if (opts.image) {
    const token = await upload(await toUploadJpeg(opts.image));
    body = { type: 'image_to_model', file: { type: 'jpg', file_token: token }, ...common };
  } else {
    body = { type: 'text_to_model', prompt: opts.prompt.slice(0, 1000), ...common };
  }
  const taskId = await createTask(body);
  const task = await waitTask(taskId, '建模', opts.onProgress);
  return { taskId, modelUrl: modelUrl(task), previewUrl: task.output?.rendered_image };
}

/** 自动绑骨，返回绑骨任务 id */
export async function tripoRig(modelTaskId: string, onProgress?: (s: string) => void): Promise<string> {
  const taskId = await createTask({ type: 'animate_rig', original_model_task_id: modelTaskId, out_format: 'glb' });
  await waitTask(taskId, '绑骨', onProgress);
  return taskId;
}

/** 把预设动画重定向到已绑骨的模型上，返回带该动画的 glb 地址 */
export async function tripoRetarget(rigTaskId: string, animation: string, onProgress?: (s: string) => void): Promise<string> {
  const taskId = await createTask({
    type: 'animate_retarget',
    original_model_task_id: rigTaskId,
    out_format: 'glb',
    animation: `preset:${animation}`,
  });
  return modelUrl(await waitTask(taskId, `动画 ${animation}`, onProgress));
}
