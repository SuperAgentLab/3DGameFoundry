import fs from 'node:fs';
import path from 'node:path';
import { reviewAsset } from '../agent/critic';
import { blenderAvailable, runBlender } from '../blender';
import { SETTINGS } from '../config';
import { optimizeModel } from '../media/gltf';
import { errorMessage } from '../util';
import { artSrcDir, forReview, publicAssetDir, type ExecContext, type TaskResult } from './context';
import { readManifest, upsertManifest, type ManifestEntry } from './manifest';
import type { LevelLayout } from './level';

/** 场景产物目录：<game>/art-src/level/ */
const LEVEL_ID = 'level';
const NO_BLENDER = '未找到 Blender（可设置 BLENDER_PATH），游戏内按 level.json 用灰盒构建关卡';
const LEVEL_TRIANGLES = 300_000;

const envNum = (k: string, d: number) => {
  const v = Number(process.env[k]);
  return Number.isFinite(v) && v > 0 ? v : d;
};

function levelOf(ctx: ExecContext): LevelLayout {
  const l = ctx.state.design.level;
  if (!l) throw new Error('缺少关卡布局（design.level），请先运行关卡设计：npm run replan -- <game> level');
  return l;
}

const files = (ctx: ExecContext) => {
  const dir = artSrcDir(ctx.state, LEVEL_ID);
  return {
    dir,
    layoutBlend: path.join(dir, 'level.blend'),
    layoutGlb: path.join(dir, 'level.layout.glb'),
    bakedBlend: path.join(dir, 'level.baked.blend'),
    bakedGlb: path.join(dir, 'level.baked.glb'),
    renders: path.join(dir, 'renders'),
    vr: path.join(dir, 'vr'),
  };
};

/** 清单中可供 Blender 使用的资产：静态模型（未压缩源文件）与 PBR 贴图组（绝对路径） */
function blenderAssets(ctx: ExecContext) {
  const out: Record<string, { model?: string; maps?: Record<string, string>; repeatMeters?: number }> = {};
  for (const e of Object.values(readManifest(ctx.dir).assets)) {
    if (e.id === LEVEL_ID || e.status === 'procedural') continue;
    if (e.kind === 'model') {
      const src = path.join(ctx.dir, 'art-src', e.id, 'model.src.glb');
      if (fs.existsSync(src) && !e.animationFiles) out[e.id] = { model: src };
    } else if (e.kind === 'texture' && e.maps) {
      const abs = (u?: string) => (u ? path.join(ctx.dir, 'public', u) : undefined);
      const maps = Object.fromEntries(
        Object.entries({ color: abs(e.maps.color), normal: abs(e.maps.normal), roughness: abs(e.maps.roughness) }).filter(([, v]) => v && fs.existsSync(v)),
      ) as Record<string, string>;
      if (maps.color) out[e.id] = { maps, repeatMeters: e.repeatMeters };
    }
  }
  return out;
}

async function publishLevel(ctx: ExecContext, src: string, notes: string[]): Promise<ManifestEntry> {
  const rel = `assets/${LEVEL_ID}/level.glb`;
  publicAssetDir(ctx.state, LEVEL_ID);
  const r = await optimizeModel(src, path.join(ctx.dir, 'public', rel), { maxTriangles: LEVEL_TRIANGLES, maxTextureSize: 1024 });
  ctx.log(`优化：${r.steps.join('，')}`);
  const entry: ManifestEntry = {
    id: LEVEL_ID,
    name: `关卡：${ctx.state.design.level?.name ?? ''}`,
    category: 'environment',
    kind: 'model',
    status: 'ready',
    url: rel,
    stats: r.after,
    source: { provider: 'blender', license: '项目自有（由资产清单中的资产组装）' },
    description: '按 src/generated/level.json 在 Blender 中布置的静态关卡（节点 extras 含 levelId / collider / tags）',
    notes,
  };
  upsertManifest(ctx.dir, entry);
  return entry;
}

export async function runLayout(ctx: ExecContext): Promise<TaskResult> {
  const level = levelOf(ctx);
  if (!blenderAvailable()) return { status: 'skipped', summary: NO_BLENDER };
  const f = files(ctx);
  const assets = blenderAssets(ctx);
  ctx.log(`Blender 布置：${level.objects.length} 个物体，可用资产 ${Object.keys(assets).length} 个`);
  const r = await runBlender<{ objects: number; triangles: number; missingAssets: string[]; viewpoints: number }>(
    'layout',
    { layout: level, assets, outBlend: f.layoutBlend, outGlb: f.layoutGlb },
    { timeoutMs: 10 * 60_000, log: ctx.log },
  );
  const notes = r.missingAssets.length ? [`以下资产不可用，已用几何体替代：${r.missingAssets.join('、')}`] : [];
  const entry = await publishLevel(ctx, f.layoutGlb, notes);
  return {
    status: 'done',
    summary: `${r.objects} 个物体，${entry.stats?.triangles ?? r.triangles} 面，${r.viewpoints} 个观察点${notes.length ? `；${notes[0]}` : ''}`,
    notes,
    artifacts: [f.layoutBlend, path.join(ctx.dir, 'public', entry.url!)],
  };
}

export async function runBake(ctx: ExecContext): Promise<TaskResult> {
  if (!blenderAvailable()) return { status: 'skipped', summary: NO_BLENDER };
  const f = files(ctx);
  if (!fs.existsSync(f.layoutBlend)) return { status: 'skipped', summary: '没有布置好的场景（scene.layout 未完成）' };
  const r = await runBlender<{ baked: number; failed: string[]; device: string; seconds: number }>(
    'bake',
    {
      blend: f.layoutBlend,
      outBlend: f.bakedBlend,
      outGlb: f.bakedGlb,
      textureDir: path.join(f.dir, 'ao'),
      samples: envNum('BAKE_SAMPLES', 16),
      resolution: envNum('BAKE_RESOLUTION', 512),
    },
    { timeoutMs: 40 * 60_000, log: ctx.log },
  );
  const notes = [`AO 烘焙 ${r.baked} 个物体（${r.device}，${r.seconds}s）`, ...r.failed.map((x) => `烘焙失败：${x}`)];
  if (!r.baked) return { status: 'failed', summary: '没有物体烘焙成功，游戏使用未烘焙的关卡', notes };
  await publishLevel(ctx, f.bakedGlb, [...(readManifest(ctx.dir).assets[LEVEL_ID]?.notes ?? []).filter((n) => !n.startsWith('AO')), notes[0]]);
  return { status: 'done', summary: notes[0], notes, artifacts: [f.bakedBlend] };
}

const currentBlend = (ctx: ExecContext) => {
  const f = files(ctx);
  return fs.existsSync(f.bakedBlend) ? f.bakedBlend : fs.existsSync(f.layoutBlend) ? f.layoutBlend : null;
};

export async function runRender(ctx: ExecContext): Promise<TaskResult> {
  if (!blenderAvailable()) return { status: 'skipped', summary: NO_BLENDER };
  const blend = currentBlend(ctx);
  if (!blend) return { status: 'skipped', summary: '没有布置好的场景' };
  const level = levelOf(ctx);
  const f = files(ctx);
  const r = await runBlender<{ files: string[] }>(
    'render',
    { blend, outDir: f.renders, bounds: level.bounds, resolution: [1280, 720], samples: envNum('PANORAMA_SAMPLES', 24) },
    { timeoutMs: 30 * 60_000, log: ctx.log },
  );
  const notes = [`渲染 ${r.files.length} 张：${r.files.map((x) => path.basename(x)).join('、')}`];
  let score: number | undefined;
  if (ctx.critic) {
    try {
      const bible = ctx.state.design.artBible!;
      const pick = r.files.filter((x) => !x.endsWith('panorama.png')).slice(0, 3);
      const review = await reviewAsset(ctx.critic, {
        kind: 'level',
        title: level.name,
        description: `关卡布局：${level.bounds.width}×${level.bounds.depth}m，${level.objects.length} 个静态物体。第一张为俯视平面图，其余为预览观察点。`,
        artBrief: `${bible.styleName}；色板 ${bible.palette.map((c) => c.hex).join(' ')}；光照 ${bible.lighting}`,
        images: await Promise.all(pick.map((x) => forReview(x))),
        threshold: SETTINGS.assetCriticThreshold,
      });
      score = review.score;
      notes.push(`场景评审 ${review.score}/10：${review.summary}`, ...review.issues.slice(0, 4));
    } catch (e) {
      notes.push(`场景评审失败：${errorMessage(e)}`);
    }
  }
  return { status: 'done', summary: notes[0], score, notes, artifacts: r.files };
}

interface NukxonResult {
  installed: boolean;
  module: string | null;
  operators: string[];
  sceneProps: string[];
  hotspots: number;
  exported: string | null;
  notes: string[];
}

export async function runVR(ctx: ExecContext): Promise<TaskResult> {
  if (!blenderAvailable()) return { status: 'skipped', summary: NO_BLENDER };
  const blend = currentBlend(ctx);
  if (!blend) return { status: 'skipped', summary: '没有布置好的场景' };
  const level = levelOf(ctx);
  const f = files(ctx);
  const vrPoints = level.viewpoints.filter((v) => v.purpose === 'vr');
  const r = await runBlender<NukxonResult>(
    'nukxon',
    {
      blend,
      outBlend: path.join(f.vr, 'level_vr.blend'),
      outDir: f.vr,
      name: ctx.state.name,
      viewpoints: vrPoints,
      addonZip: process.env.NUKXON_ADDON || undefined,
      autoExport: process.env.NUKXON_AUTO_EXPORT === '1',
    },
    { factory: false, timeoutMs: 30 * 60_000, log: ctx.log },
  );
  const blendRel = path.relative(ctx.dir, path.join(f.vr, 'level_vr.blend'));
  const notes = [
    `热点相机 ${r.hotspots} 个`,
    r.installed ? `Nukxon 插件：${r.module}（算子 ${r.operators.length} 个）` : 'Nukxon 插件未安装（可设置 NUKXON_ADDON 指向插件 zip 自动安装）',
    ...r.notes,
  ];
  if (r.exported) {
    return { status: 'done', summary: `已导出 ${path.basename(r.exported)}`, notes, artifacts: [r.exported] };
  }
  notes.push(`手动导出：用 Blender 打开 ${blendRel}，在 Nukxon 面板中确认热点后点击 Export`);
  return {
    status: 'done',
    summary: `已生成 Nukxon 就绪场景 ${blendRel}${r.installed ? '，需在 Blender 中手动导出' : '（未安装插件）'}`,
    notes,
    artifacts: [path.join(f.vr, 'level_vr.blend')],
  };
}

/** 发布时附带的场景产物：VR 包与预览图 */
export function sceneDeliverables(gameDir: string): { nukxon: string[]; renders: string[] } {
  const dir = path.join(gameDir, 'art-src', LEVEL_ID);
  const list = (d: string, ext: string) => (fs.existsSync(d) ? fs.readdirSync(d).filter((x) => x.endsWith(ext)).map((x) => path.join(d, x)) : []);
  return { nukxon: list(path.join(dir, 'vr'), '.nukxon'), renders: list(path.join(dir, 'renders'), '.png') };
}
