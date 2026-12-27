import { startRuntimeServer } from '../runtime';

/** 网页可视化界面后端：已迁移至统一的进程内 GameRuntime 控制面（REST + SSE + AbortSignal）。 */
export async function startUI(port: number) {
  await startRuntimeServer(port);
}
