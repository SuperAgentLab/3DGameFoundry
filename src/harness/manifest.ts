import fs from 'node:fs';
import path from 'node:path';
import { writeFileAtomic } from '../media/image';
import type { ModelStats } from '../media/gltf';
import type { AssetCategory, AssetSpec } from './types';

/**
 * 资产清单（src/generated/assets.json）：美术管线写入、游戏代码读取（engine/Manifest.ts）。
 * 是美术与程序之间唯一的交接契约。
 */
export interface ManifestEntry {
  id: string;
  name: string;
  category: AssetCategory;
  kind: 'model' | 'texture' | 'image' | 'procedural';
  /** ready：可直接使用；fallback：降级产物（资源库/程序化噪声）；procedural：由代码实现 */
  status: 'ready' | 'fallback' | 'procedural';
  /** 模型或图片的相对 URL（不以 / 开头） */
  url?: string;
  /** PBR 贴图组 */
  maps?: { color: string; normal?: string; roughness?: string };
  /** 额外动画文件：动画名 → glb（仅含动画轨道，绑定到同一骨架） */
  animationFiles?: Record<string, string>;
  /** 模型自带的动画名 */
  animations?: string[];
  targetHeight?: number;
  repeatMeters?: number;
  /** 由 Blender 生成的 LOD（ratio 为相对原模型的面数比例） */
  lods?: { url: string; ratio: number; triangles: number }[];
  /** 碰撞体（模型本地坐标，原点在底部中心） */
  collider?: { type: 'box'; size: [number, number, number]; center: [number, number, number] };
  stats?: Partial<ModelStats> & { width?: number; height?: number; seamScore?: number };
  source: { provider: string; prompt?: string; taskId?: string; license: string };
  description: string;
  notes?: string[];
}

interface ManifestFile {
  version: 1;
  assets: Record<string, ManifestEntry>;
}

export const manifestPath = (gameDir: string) => path.join(gameDir, 'src', 'generated', 'assets.json');

export function readManifest(gameDir: string): ManifestFile {
  const p = manifestPath(gameDir);
  if (!fs.existsSync(p)) return { version: 1, assets: {} };
  return JSON.parse(fs.readFileSync(p, 'utf8')) as ManifestFile;
}

/** 同步读改写，在单线程事件循环里对并发的美术任务是安全的 */
export function upsertManifest(gameDir: string, entry: ManifestEntry) {
  const m = readManifest(gameDir);
  m.assets[entry.id] = entry;
  writeFileAtomic(manifestPath(gameDir), JSON.stringify(m, null, 2) + '\n');
}

export function proceduralEntry(spec: AssetSpec, reason: string): ManifestEntry {
  return {
    id: spec.id,
    name: spec.name,
    category: spec.category,
    kind: 'procedural',
    status: 'procedural',
    targetHeight: spec.targetHeight,
    repeatMeters: spec.repeatMeters,
    description: spec.description,
    source: { provider: 'procedural', license: '项目自有代码' },
    notes: [reason],
  };
}

/** 给程序员看的清单摘要 */
export function manifestSummary(gameDir: string): string {
  const entries = Object.values(readManifest(gameDir).assets);
  if (!entries.length) return '（暂无，资产仍在生产中，先用程序化占位）';
  return entries
    .map((e) => {
      const parts = [`- ${e.id}（${e.name}，${e.category}）[${e.status}]`];
      if (e.url) parts.push(`url=${e.url}`);
      if (e.maps) parts.push(`maps=${JSON.stringify(e.maps)}`);
      if (e.targetHeight) parts.push(`高度=${e.targetHeight}m`);
      if (e.repeatMeters) parts.push(`平铺=${e.repeatMeters}m`);
      if (e.animations?.length) parts.push(`自带动画=${e.animations.join('/')}`);
      if (e.animationFiles) parts.push(`动画文件=${Object.keys(e.animationFiles).join('/')}`);
      if (e.stats?.triangles) parts.push(`${e.stats.triangles} 面`);
      if (e.lods?.length) parts.push(`LOD=${e.lods.map((l) => l.url).join('/')}`);
      if (e.collider) parts.push(`碰撞盒=${e.collider.size.join('×')}m`);
      parts.push(`— ${e.description}`);
      return parts.join('  ');
    })
    .join('\n');
}
