import fs from 'node:fs';
import path from 'node:path';
import sharp from 'sharp';
import type { LLM } from '../llm/types';
import type { OrchestratorId } from '../orchestrator/types';
import { gameDir, type GameState } from '../project/workspace';
import type { ArtifactStore } from '../runtime/artifact-store';
import type { EventBus } from '../runtime/event-bus';
import type { AssetSpec, Task } from './types';

export interface ExecContext {
  state: GameState;
  task: Task;
  /** 游戏项目目录 */
  dir: string;
  /** 本次任务的运行记录目录（runs/<game>/...） */
  runDir: string;
  /** 视觉评审模型；未配置时为 null（只做自动化检查） */
  critic: LLM | null;
  log: (msg: string) => void;
  /** 取消信号（来自 GameRuntime / CLI Ctrl+C） */
  signal?: AbortSignal;
  /** 统一事件总线（可选） */
  events?: EventBus;
  /** 统一产物存储（可选） */
  artifacts?: ArtifactStore;
  /** 附加声明式技能名列表（可选） */
  skills?: string[];
  /** 显式覆盖编码执行内核（可选） */
  orchestrator?: OrchestratorId;
}

export interface TaskResult {
  status: 'done' | 'skipped' | 'failed';
  summary: string;
  score?: number;
  notes?: string[];
  artifacts?: string[];
}

export function assetOf(state: GameState, id: string | undefined): AssetSpec {
  const a = state.design.assets?.find((x) => x.id === id);
  if (!a) throw new Error(`资产清单中没有 ${id}`);
  return a;
}

/** 美术中间产物目录：<game>/art-src/<assetId>/（不进入发布包） */
export function artSrcDir(state: GameState, id: string): string {
  const d = path.join(gameDir(state.name), 'art-src', id);
  fs.mkdirSync(d, { recursive: true });
  return d;
}

/** 发布到游戏的资产目录：<game>/public/assets/<assetId>/ */
export function publicAssetDir(state: GameState, id: string): string {
  const d = path.join(gameDir(state.name), 'public', 'assets', id);
  fs.mkdirSync(d, { recursive: true });
  return d;
}

/** 送去视觉评审的图压到长边 1024 */
export async function forReview(input: Buffer | string): Promise<Buffer> {
  return sharp(input).resize(1024, 1024, { fit: 'inside' }).png().toBuffer();
}
