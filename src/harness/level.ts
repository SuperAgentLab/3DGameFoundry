import fs from 'node:fs';
import path from 'node:path';
import { writeFileAtomic } from '../media/image';
import type { AssetSpec } from './types';

/**
 * 关卡布局（src/generated/level.json）：关卡设计师产出、Blender 据此布置场景、游戏代码据此生成标记与碰撞。
 * 坐标为游戏坐标：米，Y 向上，地面为 XZ 平面，原点在场地中心，-Z 为「北/前方」。
 */
export type Vec3 = [number, number, number];

export interface LevelObject {
  id: string;
  /** 资产清单中的静态模型（environment/prop/vehicle）或贴图（texture，贴到几何体上） */
  assetId?: string;
  shape?: 'box' | 'cylinder' | 'sphere' | 'plane';
  /** [宽 x, 高 y, 深 z]（米）；模型按高度等比缩放 */
  size: Vec3;
  /** 底部中心位置 */
  position: Vec3;
  rotationY?: number;
  color?: string;
  /** 灰盒程序化材质（engine/Materials.ts 的 SurfaceKind） */
  surface?: SurfaceKind;
  /** 玩家可见的名字标签（地标、可交互物体） */
  label?: string;
  collider: 'box' | 'cylinder' | 'none';
  tags?: string[];
}

export interface LevelMarker {
  id: string;
  /** 例如 spawn / coin / enemy / pickup / goal / trigger */
  type: string;
  position: Vec3;
  rotationY?: number;
  label?: string;
  icon?: string;
  props?: Record<string, unknown>;
}

/** 命名区域：进入时显示区域名横幅，[中心 x, 中心 z, 宽, 深] */
export interface LevelZone {
  id: string;
  name: string;
  rect: [number, number, number, number];
  color?: string;
}

/** 场景里的实体指示牌（文字贴在牌面，朝向本地 +Z） */
export interface LevelSign {
  id: string;
  text: string;
  sub?: string;
  position: Vec3;
  rotationY?: number;
  style?: 'wall' | 'post' | 'hanging' | 'floor';
  width?: number;
  color?: string;
}

/** 推荐路线（Guide.showRoute 在地面画箭头） */
export interface LevelRoute {
  id: string;
  label?: string;
  points: Vec3[];
}

export interface LevelEnvironment {
  preset?: 'outdoor' | 'indoor' | 'night';
  /** 资产清单中的 HDRI 资产 id */
  hdri?: string;
  envIntensity?: number;
  exposure?: number;
}

export const SURFACE_KINDS = ['concrete', 'plaster', 'tiles', 'planks', 'brick', 'metal', 'carpet', 'grass', 'asphalt', 'fabric', 'stone', 'plastic', 'sand'] as const;
export type SurfaceKind = (typeof SURFACE_KINDS)[number];
/** 需要玩家注意（拾取、交互、抵达）的标记类型：必须带 label，Guide 才能给它挂标签 */
const KEY_MARKER = /^(goal|exit|door|npc|key|switch|lever|chest|shop|quest|pickup|item|terminal|checkpoint|poi|interact)/;

export interface LevelPath {
  id: string;
  points: Vec3[];
  loop: boolean;
}

export interface LevelViewpoint {
  id: string;
  position: Vec3;
  lookAt?: Vec3;
  /** preview：预览渲染与评审；vr：Nukxon VR 漫游热点（人眼高度） */
  purpose: 'preview' | 'vr';
}

export interface LevelLayout {
  version: 1;
  name: string;
  bounds: { width: number; depth: number };
  ground: { assetId?: string; color: string; surface?: SurfaceKind };
  ambient: { sky: string; ground: string; intensity: number };
  sun: { direction: Vec3; color: string; intensity: number };
  fog?: { color: string; near: number; far: number };
  environment?: LevelEnvironment;
  objects: LevelObject[];
  markers: LevelMarker[];
  paths: LevelPath[];
  viewpoints: LevelViewpoint[];
  zones?: LevelZone[];
  signs?: LevelSign[];
  routes?: LevelRoute[];
}

const num = (v: unknown, d: number) => (typeof v === 'number' && Number.isFinite(v) ? v : d);
const vec = (v: unknown, d: Vec3): Vec3 => (Array.isArray(v) && v.length >= 3 ? [num(v[0], d[0]), num(v[1], d[1]), num(v[2], d[2])] : d);
const hex = (v: unknown, d: string) => (typeof v === 'string' && /^#?[0-9a-f]{6}$/i.test(v) ? (v.startsWith('#') ? v : `#${v}`) : d);
const r2 = (v: number) => Math.round(v * 100) / 100;
const rv = (v: Vec3): Vec3 => [r2(v[0]), r2(v[1]), r2(v[2])];
const text = (v: unknown, max: number) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : undefined);
const surface = (v: unknown): SurfaceKind | undefined => (SURFACE_KINDS as readonly string[]).includes(v as string) ? (v as SurfaceKind) : undefined;

function uniqueId(raw: unknown, seen: Set<string>, fallback: string): string {
  let id = String(raw ?? '').replace(/[^\w-]+/g, '-').replace(/^-|-$/g, '') || fallback;
  while (seen.has(id)) id += '_2';
  seen.add(id);
  return id;
}

/** 清洗模型输出：补默认值、数值裁剪、非法资产引用改为几何体 */
export function sanitizeLevel(raw: any, assets: AssetSpec[], name: string): LevelLayout {
  const staticIds = new Set(assets.filter((a) => ['environment', 'prop', 'vehicle', 'texture'].includes(a.category)).map((a) => a.id));
  const textureIds = new Set(assets.filter((a) => a.category === 'texture').map((a) => a.id));
  const width = Math.min(500, Math.max(8, num(raw?.bounds?.width, 40)));
  const depth = Math.min(500, Math.max(8, num(raw?.bounds?.depth, 40)));
  const seen = new Set<string>(['ground']);
  const shapes = new Set(['box', 'cylinder', 'sphere', 'plane']);

  const objects: LevelObject[] = (Array.isArray(raw?.objects) ? raw.objects : []).slice(0, 400).map((o: any, i: number) => {
    const assetId = typeof o?.assetId === 'string' && staticIds.has(o.assetId) ? o.assetId : undefined;
    const size = vec(o?.size, [1, 1, 1]).map((v) => Math.min(200, Math.max(0.05, Math.abs(v)))) as Vec3;
    return {
      id: uniqueId(o?.id, seen, `obj${i + 1}`),
      assetId,
      shape: shapes.has(o?.shape) ? o.shape : assetId && !textureIds.has(assetId) ? undefined : 'box',
      size: rv(size),
      position: rv(vec(o?.position, [0, 0, 0])),
      rotationY: r2(num(o?.rotationY, 0)),
      color: hex(o?.color, '#8a8f99'),
      surface: surface(o?.surface),
      label: text(o?.label, 24),
      collider: o?.collider === 'none' || o?.collider === 'cylinder' ? o.collider : 'box',
      tags: Array.isArray(o?.tags) ? o.tags.map(String).slice(0, 8) : undefined,
    };
  });

  const mseen = new Set<string>();
  const markers: LevelMarker[] = (Array.isArray(raw?.markers) ? raw.markers : []).slice(0, 500).map((m: any, i: number) => ({
    id: uniqueId(m?.id, mseen, `m${i + 1}`),
    type: String(m?.type ?? 'marker').toLowerCase(),
    position: rv(vec(m?.position, [0, 0, 0])),
    rotationY: m?.rotationY !== undefined ? r2(num(m.rotationY, 0)) : undefined,
    label: text(m?.label, 24),
    icon: text(m?.icon, 4),
    props: m?.props && typeof m.props === 'object' ? m.props : undefined,
  }));

  const zseen = new Set<string>();
  const zones: LevelZone[] = (Array.isArray(raw?.zones) ? raw.zones : []).slice(0, 32).flatMap((z: any, i: number) => {
    const name = text(z?.name, 20);
    const r = Array.isArray(z?.rect) && z.rect.length >= 4 ? z.rect.map((v: unknown) => num(v, NaN)) : [];
    if (!name || r.length < 4 || r.some((v: number) => !Number.isFinite(v)) || r[2] <= 0 || r[3] <= 0) return [];
    return [{ id: uniqueId(z?.id, zseen, `zone${i + 1}`), name, rect: [r2(r[0]), r2(r[1]), r2(r[2]), r2(r[3])] as LevelZone['rect'], color: z?.color ? hex(z.color, '#ffffff') : undefined }];
  });

  const sseen = new Set<string>();
  const signStyles = new Set(['wall', 'post', 'hanging', 'floor']);
  const signs: LevelSign[] = (Array.isArray(raw?.signs) ? raw.signs : []).slice(0, 64).flatMap((s: any, i: number) => {
    const t = text(s?.text, 16);
    if (!t) return [];
    return [{
      id: uniqueId(s?.id, sseen, `sign${i + 1}`),
      text: t,
      sub: text(s?.sub, 32),
      position: rv(vec(s?.position, [0, 0, 0])),
      rotationY: r2(num(s?.rotationY, 0)),
      style: signStyles.has(s?.style) ? s.style : 'post',
      width: s?.width !== undefined ? r2(Math.min(8, Math.max(0.4, num(s.width, 1.6)))) : undefined,
      color: s?.color ? hex(s.color, '#2b3a55') : undefined,
    }];
  });

  const rseen = new Set<string>();
  const routes: LevelRoute[] = (Array.isArray(raw?.routes) ? raw.routes : []).slice(0, 8)
    .map((r: any, i: number) => ({
      id: uniqueId(r?.id, rseen, `route${i + 1}`),
      label: text(r?.label, 20),
      points: (Array.isArray(r?.points) ? r.points : []).slice(0, 40).map((pt: unknown) => rv(vec(pt, [0, 0, 0]))),
    }))
    .filter((r: LevelRoute) => r.points.length >= 2);

  const presets = new Set(['outdoor', 'indoor', 'night']);
  const env = raw?.environment;
  const environment: LevelEnvironment | undefined = env && typeof env === 'object'
    ? {
        preset: presets.has(env.preset) ? env.preset : 'outdoor',
        hdri: typeof env.hdri === 'string' && env.hdri ? env.hdri : undefined,
        envIntensity: env.envIntensity !== undefined ? Math.min(3, Math.max(0, num(env.envIntensity, 0.6))) : undefined,
        exposure: env.exposure !== undefined ? Math.min(3, Math.max(0.2, num(env.exposure, 1))) : undefined,
      }
    : undefined;

  const pseen = new Set<string>();
  const paths: LevelPath[] = (Array.isArray(raw?.paths) ? raw.paths : [])
    .map((p: any, i: number) => ({
      id: uniqueId(p?.id, pseen, `path${i + 1}`),
      points: (Array.isArray(p?.points) ? p.points : []).map((pt: unknown) => rv(vec(pt, [0, 0, 0]))),
      loop: p?.loop !== false,
    }))
    .filter((p: LevelPath) => p.points.length >= 2);

  const vseen = new Set<string>();
  let viewpoints: LevelViewpoint[] = (Array.isArray(raw?.viewpoints) ? raw.viewpoints : []).slice(0, 16).map((v: any, i: number) => ({
    id: uniqueId(v?.id, vseen, `vp${i + 1}`),
    position: rv(vec(v?.position, [0, 1.6, 0])),
    lookAt: v?.lookAt ? rv(vec(v.lookAt, [0, 0, 0])) : undefined,
    purpose: v?.purpose === 'vr' ? 'vr' : 'preview',
  }));
  if (!viewpoints.some((v) => v.purpose === 'preview')) {
    viewpoints.unshift({ id: 'overview', position: [width * 0.45, Math.max(width, depth) * 0.45, depth * 0.45], lookAt: [0, 0, 0], purpose: 'preview' });
  }
  if (!viewpoints.some((v) => v.purpose === 'vr')) {
    const spawn = markers.find((m) => m.type === 'spawn')?.position ?? [0, 0, 0];
    viewpoints.push({ id: 'spawn-eye', position: [spawn[0], 1.6, spawn[2]], lookAt: [0, 1.6, 0], purpose: 'vr' });
  }
  viewpoints = viewpoints.slice(0, 16);

  return {
    version: 1,
    name,
    bounds: { width, depth },
    ground: {
      assetId: textureIds.has(raw?.ground?.assetId) ? raw.ground.assetId : undefined,
      color: hex(raw?.ground?.color, '#6b7280'),
      surface: surface(raw?.ground?.surface),
    },
    ambient: { sky: hex(raw?.ambient?.sky, '#a8c4e0'), ground: hex(raw?.ambient?.ground, '#4a4a4a'), intensity: num(raw?.ambient?.intensity, 1) },
    sun: { direction: vec(raw?.sun?.direction, [-0.5, -1, -0.3]), color: hex(raw?.sun?.color, '#ffffff'), intensity: num(raw?.sun?.intensity, 2.5) },
    fog: raw?.fog ? { color: hex(raw.fog.color, '#a8c4e0'), near: num(raw.fog.near, 30), far: num(raw.fog.far, 120) } : undefined,
    environment,
    objects,
    markers,
    paths,
    viewpoints,
    zones,
    signs,
    routes,
  };
}

/** XZ 平面上物体的包围矩形（旋转后取轴对齐包围盒） */
function footprint(o: LevelObject): { minX: number; maxX: number; minZ: number; maxZ: number } {
  const a = ((o.rotationY ?? 0) * Math.PI) / 180;
  const hw = o.size[0] / 2;
  const hd = o.size[2] / 2;
  const ex = Math.abs(Math.cos(a)) * hw + Math.abs(Math.sin(a)) * hd;
  const ez = Math.abs(Math.sin(a)) * hw + Math.abs(Math.cos(a)) * hd;
  return { minX: o.position[0] - ex, maxX: o.position[0] + ex, minZ: o.position[2] - ez, maxZ: o.position[2] + ez };
}

/** 布局校验：越界、标记点/路径被碰撞体挡住、缺少出生点等 */
export function validateLevel(l: LevelLayout): string[] {
  const issues: string[] = [];
  const hw = l.bounds.width / 2;
  const hd = l.bounds.depth / 2;
  const out = (p: Vec3) => Math.abs(p[0]) > hw || Math.abs(p[2]) > hd;
  const solids = l.objects.filter((o) => o.collider !== 'none' && !(o.tags ?? []).includes('wall-boundary'));
  const blocked = (p: Vec3, margin = 0.3) =>
    solids.find((o) => {
      const f = footprint(o);
      return p[0] > f.minX - margin && p[0] < f.maxX + margin && p[2] > f.minZ - margin && p[2] < f.maxZ + margin && p[1] < o.position[1] + o.size[1];
    });
  if (!l.markers.some((m) => m.type === 'spawn')) issues.push('缺少 spawn（玩家出生点）标记');
  for (const o of l.objects) if (out(o.position)) issues.push(`物体 ${o.id} 位于场地边界之外`);
  for (const m of l.markers) {
    if (out(m.position)) issues.push(`标记 ${m.id}（${m.type}）位于场地边界之外`);
    const hit = blocked(m.position);
    if (hit) issues.push(`标记 ${m.id}（${m.type}）与物体 ${hit.id} 重叠，玩家可能无法到达`);
  }
  for (const p of l.paths) {
    for (let i = 0; i < p.points.length - (p.loop ? 0 : 1); i++) {
      const a = p.points[i];
      const b = p.points[(i + 1) % p.points.length];
      for (let t = 0.1; t < 1; t += 0.2) {
        const q: Vec3 = [a[0] + (b[0] - a[0]) * t, a[1], a[2] + (b[2] - a[2]) * t];
        const hit = blocked(q, 0.2);
        if (hit) {
          issues.push(`路径 ${p.id} 第 ${i + 1} 段穿过物体 ${hit.id}`);
          break;
        }
      }
    }
  }

  // 引导与可读性：玩家第一次进入时要能看懂自己在哪、要去哪、什么能交互
  const zones = l.zones ?? [];
  const signs = l.signs ?? [];
  const routes = l.routes ?? [];
  const area = l.bounds.width * l.bounds.depth;
  if (!zones.length && area >= 900) issues.push('引导：没有 zones（命名区域），玩家无法知道自己在哪个区域');
  for (const s of signs) if (out(s.position)) issues.push(`指示牌 ${s.id} 位于场地边界之外`);
  for (const r of routes) {
    const bad = r.points.findIndex(out);
    if (bad >= 0) issues.push(`路线 ${r.id} 第 ${bad + 1} 个点位于场地边界之外`);
    segments: for (let i = 0; i < r.points.length - 1; i++) {
      const a = r.points[i];
      const b = r.points[i + 1];
      for (let t = 0.1; t < 1; t += 0.2) {
        const hit = blocked([a[0] + (b[0] - a[0]) * t, 0, a[2] + (b[2] - a[2]) * t], 0.2);
        if (hit) {
          issues.push(`路线 ${r.id} 第 ${i + 1} 段穿过物体 ${hit.id}`);
          break segments;
        }
      }
    }
  }
  const unlabeled = l.markers.filter((m) => KEY_MARKER.test(m.type) && !m.label).map((m) => `${m.id}（${m.type}）`);
  if (unlabeled.length) issues.push(`引导：关键标记缺少 label：${unlabeled.slice(0, 8).join('、')}${unlabeled.length > 8 ? ` 等 ${unlabeled.length} 个` : ''}`);
  const big = l.objects.filter((o) => o.size[1] >= 6 || o.size[0] * o.size[2] >= 60);
  if (big.length && !l.objects.some((o) => o.label)) issues.push('引导：没有任何带 label 的地标物体（高塔、大门、主建筑等应有名字）');
  const inZone = (p: Vec3, z: LevelZone) => Math.abs(p[0] - z.rect[0]) <= z.rect[2] / 2 && Math.abs(p[2] - z.rect[1]) <= z.rect[3] / 2;
  const noSign = zones.filter((z) => !signs.some((s) => inZone(s.position, z)));
  if (zones.length >= 2 && noSign.length) issues.push(`引导：区域缺少指示牌：${noSign.map((z) => z.name).join('、')}`);
  if (area >= 900 && l.markers.some((m) => /^(goal|exit)/.test(m.type)) && !routes.length) issues.push('引导：有终点/出口但没有 routes（推荐路线）');
  const solidsNoSurface = l.objects.filter((o) => !o.assetId && !o.surface && o.size[0] * o.size[2] >= 4).length;
  if (solidsNoSurface > Math.max(3, l.objects.length / 2)) issues.push(`材质：${solidsNoSurface} 个较大的灰盒物体没有 surface，将按名字推断材质，建议显式填写`);
  return issues;
}

export const levelJsonPath = (gameDir: string) => path.join(gameDir, 'src', 'generated', 'level.json');

export function writeLevelJson(gameDir: string, l: LevelLayout) {
  writeFileAtomic(levelJsonPath(gameDir), JSON.stringify(l, null, 2) + '\n');
}

export function readLevelJson(gameDir: string): LevelLayout | null {
  const p = levelJsonPath(gameDir);
  return fs.existsSync(p) ? (JSON.parse(fs.readFileSync(p, 'utf8')) as LevelLayout) : null;
}

export function levelMarkdown(l: LevelLayout, issues: string[], notes: string): string {
  const count = (arr: { type?: string }[]) =>
    Object.entries(arr.reduce<Record<string, number>>((m, x) => ((m[x.type ?? ''] = (m[x.type ?? ''] ?? 0) + 1), m), {}))
      .map(([k, v]) => `${k}×${v}`)
      .join('、');
  return `# 关卡布局：${l.name}

${notes}

- 场地：${l.bounds.width} × ${l.bounds.depth} m（原点在中心，Y 向上，-Z 为北）
- 静态物体：${l.objects.length} 个（资产 ${l.objects.filter((o) => o.assetId).length}，几何体 ${l.objects.filter((o) => !o.assetId).length}）
- 标记：${count(l.markers) || '无'}
- 路径：${l.paths.map((p) => `${p.id}（${p.points.length} 点${p.loop ? '，循环' : ''}）`).join('、') || '无'}
- 观察点：${l.viewpoints.map((v) => `${v.id}（${v.purpose}）`).join('、')}
- 环境：${l.environment ? `${l.environment.preset ?? 'outdoor'}${l.environment.hdri ? `，HDRI ${l.environment.hdri}` : ''}` : '默认（outdoor）'}

## 引导

- 区域：${(l.zones ?? []).map((z) => `${z.name}（${z.rect[2]}×${z.rect[3]} m @ ${z.rect[0]}, ${z.rect[1]}）`).join('、') || '无'}
- 指示牌：${(l.signs ?? []).map((s) => `「${s.text}」${s.sub ? `（${s.sub}）` : ''}`).join('、') || '无'}
- 路线：${(l.routes ?? []).map((r) => `${r.label ?? r.id}（${r.points.length} 点）`).join('、') || '无'}
- 名字标签：${[...l.objects.filter((o) => o.label).map((o) => o.label), ...l.markers.filter((m) => m.label).map((m) => `${m.icon ?? ''}${m.label}`)].join('、') || '无'}

## 校验

${issues.length ? issues.map((i) => `- ⚠️ ${i}`).join('\n') : '- ✅ 未发现问题'}

数据文件：\`src/generated/level.json\`（游戏代码通过 \`engine/Level.ts\` 读取；Blender 据此布置场景）
`;
}

/** 给技术策划/程序员的简短摘要 */
export function levelSummary(l: LevelLayout): string {
  const types = [...new Set(l.markers.map((m) => m.type))];
  return `场地 ${l.bounds.width}×${l.bounds.depth}m；静态物体 ${l.objects.length} 个；标记类型：${types
    .map((t) => `${t}×${l.markers.filter((m) => m.type === t).length}`)
    .join('、')}；路径：${l.paths.map((p) => p.id).join('、') || '无'}；区域：${(l.zones ?? []).map((z) => z.name).join('、') || '无'}；指示牌 ${(l.signs ?? []).length} 块；路线：${(l.routes ?? []).map((r) => r.id).join('、') || '无'}`;
}
