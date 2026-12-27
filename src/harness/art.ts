import fs from 'node:fs';
import path from 'node:path';
import sharp from 'sharp';
import { reviewAsset, suggestUpscaleRegions, type AssetReviewKind } from '../agent/critic';
import { fetchAssetFile, searchAssets } from '../assets/library';
import { downloadHdri, downloadTexture, matchPolyHaven, polyHavenUrl } from '../assets/polyhaven';
import { SETTINGS } from '../config';
import { blenderAvailable, runBlender } from '../blender';
import { decompressModel, extractAnimations, formatStats, modelStats, optimizeModel } from '../media/gltf';
import {
  backgroundCheck,
  drawRegions,
  imageSize,
  makeSeamless,
  normalFromHeight,
  onWhiteCanvas,
  proceduralTexture,
  roughnessFromLuma,
  seamScore,
  tilePreview,
  toPowerOfTwo,
  upscaleRegions,
  writeFileAtomic,
  type Region,
} from '../media/image';
import { renderMaterialPreview, renderModelTurntable } from '../media/preview';
import { generate3D, resolveModel3DProvider } from '../providers';
import { download } from '../providers/http';
import { seedreamAvailable, seedreamGenerate } from '../providers/seedream';
import { tripoRetarget, tripoRig } from '../providers/tripo';
import { getUpscaler } from '../providers/upscale';
import { errorMessage } from '../util';
import { artSrcDir, assetOf, forReview, publicAssetDir, type ExecContext, type TaskResult } from './context';
import { proceduralEntry, upsertManifest, type ManifestEntry } from './manifest';
import { backgroundRegionCrop, sceneFiles } from './sceneart';
import { sceneLinkOf } from './scenes';
import type { ArtBible, AssetCategory, AssetSpec, SceneDesign } from './types';

const STYLEFRAME_ID = '_styleframe';
const MAX_SIDE = 4096;
const SEAM_LIMIT = 1.6;

const DEFAULT_POLY: Record<AssetCategory, number> = {
  character: 15000,
  creature: 10000,
  prop: 3000,
  vehicle: 12000,
  environment: 10000,
  texture: 0,
  skybox: 0,
  ui: 0,
};

// ---------------------------------------------------------------- 提示词

export function stylePrompt(bible: ArtBible, body: string, extra = ''): string {
  const palette = bible.palette.map((c) => `${c.name}${c.hex}`).join('、');
  return [
    bible.promptPrefix,
    body,
    `风格：${bible.styleName}，${bible.keywords.join('、')}。`,
    palette ? `色板：${palette}。` : '',
    `材质：${bible.materials}。`,
    extra ? `特别注意：${extra}。` : '',
    bible.negativeRules.length ? `避免：${bible.negativeRules.join('、')}、文字、水印、签名。` : '避免：文字、水印、签名。',
  ]
    .filter(Boolean)
    .join('\n');
}

function conceptBody(a: AssetSpec, bible: ArtBible): string {
  const desc = `${a.name}：${a.description}${a.promptHints ? `。${a.promptHints}` : ''}`;
  if (a.category === 'character' || a.category === 'creature') {
    return `${desc}。
用于图生 3D 建模的角色设定图：单个${a.category === 'character' ? '角色' : '生物'}，全身，${a.category === 'character' ? 'A 字站姿（双臂向下斜伸、与躯干分开，双腿略分开）' : '标准站姿，四肢清晰分离'}，正面平视角度，居中完整入画、四周留白，纯白色背景，柔和均匀的漫射光，无投影，无场景，无道具遮挡身体。${bible.characterRules}`;
  }
  return `${desc}。
用于图生 3D 建模的物体设定图：单个物体，3/4 侧俯视角，居中完整入画、四周留白，纯白色背景，柔和均匀的漫射光，无投影，无地面，无其他物体。${a.category === 'environment' ? bible.environmentRules : bible.shapeLanguage}`;
}

// ---------------------------------------------------------------- 通用：生成 → 自动检查 → 视觉质检 → 带修正重试

interface Candidate {
  image: Buffer;
  score: number;
  issues: string[];
  summary: string;
}

async function generateReviewed(
  ctx: ExecContext,
  o: {
    kind: AssetReviewKind;
    title: string;
    description: string;
    outDir: string;
    baseName: string;
    makePrompt: (fix: string) => string;
    size: string;
    references?: string[];
    /** 生成后的自动检查，返回问题列表（为空即通过） */
    autoCheck?: (img: Buffer) => Promise<string[]>;
    /** 送审前的处理（例如贴图先做无缝化，评审看平铺效果） */
    reviewImages?: (img: Buffer) => Promise<Buffer[]>;
  },
): Promise<{ best: Candidate; attempts: number; notes: string[] }> {
  const bible = ctx.state.design.artBible!;
  const notes: string[] = [];
  let fix = '';
  let best: Candidate | null = null;
  const max = SETTINGS.assetMaxAttempts;
  for (let i = 1; i <= max; i++) {
    const prompt = o.makePrompt(fix);
    fs.writeFileSync(path.join(o.outDir, `${o.baseName}.v${i}.prompt.txt`), prompt);
    ctx.log(`Seedream 生成 ${o.title}（第 ${i}/${max} 次）`);
    const image = await seedreamGenerate({ prompt, size: o.size, references: o.references });
    writeFileAtomic(path.join(o.outDir, `${o.baseName}.v${i}.png`), image);

    const issues = (await o.autoCheck?.(image)) ?? [];
    let score = issues.length ? 4 : 7;
    let summary = issues.length ? '自动检查未通过' : '自动检查通过';
    if (ctx.critic) {
      try {
        const r = await reviewAsset(ctx.critic, {
          kind: o.kind,
          title: o.title,
          description: o.description,
          artBrief: `${bible.styleName}；${bible.keywords.join('、')}；色板 ${bible.palette.map((c) => c.hex).join(' ')}`,
          images: o.reviewImages ? await o.reviewImages(image) : [await forReview(image)],
          threshold: SETTINGS.assetCriticThreshold,
        });
        score = issues.length ? Math.min(r.score, 5) : r.score;
        summary = r.summary;
        issues.push(...r.issues);
        fix = r.promptFix;
      } catch (e) {
        notes.push(`视觉质检失败：${errorMessage(e)}`);
      }
    }
    if (!ctx.critic && issues.length) fix = issues.join('；');
    ctx.log(`  质检 ${score}/10：${summary}${issues.length ? `｜${issues.slice(0, 3).join('；')}` : ''}`);
    notes.push(`v${i} ${score}/10 ${summary}`);
    if (!best || score > best.score) best = { image, score, issues, summary };
    if (score >= SETTINGS.assetCriticThreshold && !issues.length) break;
    if (score >= SETTINGS.assetCriticThreshold && i >= 2) break;
  }
  writeFileAtomic(path.join(o.outDir, `${o.baseName}.png`), best!.image);
  return { best: best!, attempts: max, notes };
}

/** 某资产当前最好的 2D 源图：超分结果优先 */
function currentImage(ctx: ExecContext, a: AssetSpec): string | null {
  const d = path.join(ctx.dir, 'art-src', a.id);
  for (const f of ['upscaled.png', 'concept.png', 'texture.png', 'image.png']) {
    const p = path.join(d, f);
    if (fs.existsSync(p)) return p;
  }
  return null;
}

export function styleframeFile(ctx: ExecContext): string | null {
  const p = path.join(ctx.dir, 'art-src', STYLEFRAME_ID, 'styleframe.png');
  return fs.existsSync(p) ? p : null;
}

const noSeedream = (what: string): TaskResult => ({
  status: 'skipped',
  summary: `未配置 Seedream（ARK_API_KEY），跳过${what}，下游任务将降级`,
});

// ---------------------------------------------------------------- 风格帧

export async function runStyleframe(ctx: ExecContext): Promise<TaskResult> {
  if (!seedreamAvailable()) return noSeedream('风格帧');
  const { gdd, artBible: bible, plan, assets = [] } = ctx.state.design;
  const out = artSrcDir(ctx.state, STYLEFRAME_ID);
  const cast = assets
    .filter((a) => a.priority === 'core' && a.category !== 'texture' && a.category !== 'ui')
    .slice(0, 5)
    .map((a) => `${a.name}（${a.description.slice(0, 60)}）`)
    .join('；');
  const { best, notes } = await generateReviewed(ctx, {
    kind: 'styleframe',
    title: '主视觉风格帧',
    description: `${plan!.title}：${plan!.summary}`,
    outDir: out,
    baseName: 'styleframe',
    size: '2560x1440',
    makePrompt: (fix) =>
      stylePrompt(
        bible!,
        `游戏《${plan!.title}》的主视觉概念图（Key Art / Styleframe），表现游戏中的典型场景与氛围。${plan!.summary}。
画面元素：${cast}。光照：${bible!.lighting}。场景规范：${bible!.environmentRules}。${(gdd ?? '').match(/视听方向[\s\S]{0,300}/)?.[0] ?? ''}`,
        fix,
      ),
  });
  return { status: 'done', summary: `风格帧完成（${best.score}/10）`, score: best.score, notes, artifacts: [path.join(out, 'styleframe.png')] };
}

// ---------------------------------------------------------------- 概念图 / 贴图 / 2D 图

export async function runConcept(ctx: ExecContext): Promise<TaskResult> {
  const a = assetOf(ctx.state, ctx.task.assetId);
  const link = sceneLinkOf(ctx.state.design, a.id);
  if (link?.foreground) {
    const crop = sceneFiles(ctx.dir, link.scene.id).crop(link.foreground.id);
    if (fs.existsSync(crop)) return conceptFromScene(ctx, a, link.scene, crop);
    ctx.log(`场景「${link.scene.name}」中没有 ${a.name} 的分割结果，按文字描述生成`);
  }
  if (!seedreamAvailable()) return noSeedream('概念图（3D 生成将改用文生 3D 或资源库）');
  const bible = ctx.state.design.artBible!;
  const out = artSrcDir(ctx.state, a.id);
  const sf = styleframeFile(ctx);
  const { best, notes } = await generateReviewed(ctx, {
    kind: 'concept',
    title: a.name,
    description: a.description,
    outDir: out,
    baseName: 'concept',
    size: '2048x2048',
    references: sf ? [sf] : undefined,
    makePrompt: (fix) => stylePrompt(bible, conceptBody(a, bible) + (sf ? '\n参考图仅用于统一画风、笔触与配色，不要复制参考图的构图、场景与内容。' : ''), fix),
    autoCheck: async (img) => {
      const bg = await backgroundCheck(img);
      return bg.clean && bg.mean > 200 ? [] : [`背景不干净（四角亮度 ${bg.mean.toFixed(0)}，离散度 ${bg.stddev.toFixed(1)}），需要纯白背景`];
    },
  });
  return { status: 'done', summary: `概念图完成（${best.score}/10）`, score: best.score, notes, artifacts: [path.join(out, 'concept.png')] };
}

/** 前景物体：从场景概念图的裁剪中提取为单体设定图（保持场景中的造型与配色），再交给超分与图生 3D */
async function conceptFromScene(ctx: ExecContext, a: AssetSpec, scene: SceneDesign, crop: string): Promise<TaskResult> {
  const bible = ctx.state.design.artBible!;
  const out = artSrcDir(ctx.state, a.id);
  const ref = path.join(out, 'scene-crop.png');
  fs.copyFileSync(crop, ref);
  if (!seedreamAvailable()) {
    writeFileAtomic(path.join(out, 'concept.png'), await onWhiteCanvas(fs.readFileSync(crop)));
    return {
      status: 'done',
      summary: `未配置 Seedream：直接使用场景「${scene.name}」中的裁剪作为建模参考`,
      notes: ['裁剪带有场景背景，Tripo 会自动抠图；配置 ARK_API_KEY 后可提取为纯白背景的单体设定图'],
      artifacts: [path.join(out, 'concept.png'), ref],
    };
  }
  const { best, notes } = await generateReviewed(ctx, {
    kind: 'concept',
    title: a.name,
    description: a.description,
    outDir: out,
    baseName: 'concept',
    size: '2048x2048',
    references: [ref],
    makePrompt: (fix) =>
      stylePrompt(
        bible,
        `${conceptBody(a, bible)}
参考图是该物体在场景「${scene.name}」概念图中的局部截图：严格保持它的造型、比例、配色与材质特征，补全被遮挡或被裁切的部分，把它从场景中单独提取出来。`,
        fix,
      ),
    autoCheck: async (img) => {
      const bg = await backgroundCheck(img);
      return bg.clean && bg.mean > 200 ? [] : [`背景不干净（四角亮度 ${bg.mean.toFixed(0)}，离散度 ${bg.stddev.toFixed(1)}），需要纯白背景`];
    },
  });
  return {
    status: 'done',
    summary: `从场景「${scene.name}」提取设定图（${best.score}/10）`,
    score: best.score,
    notes,
    artifacts: [path.join(out, 'concept.png'), ref],
  };
}

export async function runTexture(ctx: ExecContext): Promise<TaskResult> {
  const a = assetOf(ctx.state, ctx.task.assetId);
  const bible = ctx.state.design.artBible!;
  const out = artSrcDir(ctx.state, a.id);
  const link = sceneLinkOf(ctx.state.design, a.id);
  const region = link?.texture ? await backgroundRegionCrop(ctx.dir, link.scene.id, link.texture.region) : null;
  const regionFile = path.join(out, 'scene-region.png');
  if (region) writeFileAtomic(regionFile, region);
  if (!seedreamAvailable()) {
    if (!region) return noSeedream('贴图生成（改用程序化噪声贴图）');
    writeFileAtomic(path.join(out, 'texture.png'), await sharp(region).resize(1024, 1024, { fit: 'cover' }).png().toBuffer());
    return {
      status: 'done',
      summary: `未配置 Seedream：从场景「${link!.scene.name}」背景的${link!.texture!.region === 'ground' ? '地面' : '墙面'}区域近似提取`,
      notes: ['带透视的区域裁剪，材质任务会做无缝化；配置 ARK_API_KEY 后可细化为正交平铺贴图'],
      artifacts: [path.join(out, 'texture.png'), regionFile],
    };
  }
  const { best, notes } = await generateReviewed(ctx, {
    references: region ? [regionFile] : undefined,
    kind: 'material',
    title: a.name,
    description: a.description,
    outDir: out,
    baseName: 'texture',
    size: '2048x2048',
    makePrompt: (fix) =>
      stylePrompt(
        bible,
        `${a.name}的无缝平铺材质贴图：${a.description}${a.promptHints ? `。${a.promptHints}` : ''}。
正交俯视，表面纹理均匀铺满整个画面，无透视，无方向性光影，无高光，无单个突出物体，无边框，四边可以无缝衔接。${
          region ? `\n参考图是场景「${link!.scene.name}」背景中的${link!.texture!.region === 'ground' ? '地面' : '墙面'}区域：提取它的材质、颜色与纹理特征，去掉透视与光影。` : ''
        }`,
        fix,
      ),
    reviewImages: async (img) => [await tilePreview(await makeSeamless(await sharp(img).resize(1024, 1024).png().toBuffer()))],
  });
  return { status: 'done', summary: `贴图完成（${best.score}/10）`, score: best.score, notes, artifacts: [path.join(out, 'texture.png')] };
}

export async function runImage(ctx: ExecContext): Promise<TaskResult> {
  if (!seedreamAvailable()) return noSeedream('2D 图生成');
  const a = assetOf(ctx.state, ctx.task.assetId);
  const bible = ctx.state.design.artBible!;
  const out = artSrcDir(ctx.state, a.id);
  const sky = a.category === 'skybox';
  const sf = styleframeFile(ctx);
  const { best, notes } = await generateReviewed(ctx, {
    kind: 'image',
    title: a.name,
    description: a.description,
    outDir: out,
    baseName: 'image',
    size: sky ? '2048x1024' : '2048x2048',
    references: sf ? [sf] : undefined,
    makePrompt: (fix) =>
      stylePrompt(
        bible,
        sky
          ? `${a.name}：${a.description}。360 度等距柱状投影（equirectangular）全景天空，宽高比 2:1，地平线位于画面垂直中线，左右边缘可无缝衔接，只有天空、云层与远景，无近景物体。光照：${bible.lighting}。`
          : `${a.name}：${a.description}。游戏 UI 图形，${bible.uiStyle}，主体居中、轮廓清晰，纯色背景。`,
        fix,
      ),
  });
  return { status: 'done', summary: `${sky ? '天空盒' : 'UI 图'}完成（${best.score}/10）`, score: best.score, notes, artifacts: [path.join(out, 'image.png')] };
}

// ---------------------------------------------------------------- 区域超分

const DEFAULT_REGIONS: Partial<Record<AssetCategory, Region[]>> = {
  character: [{ x: 0.3, y: 0.02, w: 0.4, h: 0.3 }],
  creature: [{ x: 0.2, y: 0.05, w: 0.6, h: 0.45 }],
};

export async function runUpscale(ctx: ExecContext): Promise<TaskResult> {
  const a = assetOf(ctx.state, ctx.task.assetId);
  const src = currentImage(ctx, a);
  if (!src || !a.upscale) return { status: 'skipped', summary: '没有可超分的源图' };
  const out = artSrcDir(ctx.state, a.id);
  const { width, height } = await imageSize(src);
  const factor = Math.max(1, Math.min(a.upscale.factor, MAX_SIDE / Math.max(width, height)));
  if (factor < 1.25) return { status: 'skipped', summary: `源图已是 ${width}×${height}，无需超分` };

  let regions: Region[] | 'full';
  const notes: string[] = [];
  if (a.upscale.regions === 'full') regions = 'full';
  else if (a.upscale.regions === 'auto') {
    regions = DEFAULT_REGIONS[a.category] ?? 'full';
    if (ctx.critic) {
      try {
        const r = await suggestUpscaleRegions(ctx.critic, await forReview(src), `${a.name}：${a.description}`);
        if (r.length) {
          regions = r;
          notes.push(`视觉模型选择区域：${r.map((x) => x.reason ?? `${x.x},${x.y}`).join('、')}`);
        }
      } catch (e) {
        notes.push(`区域选择失败，使用默认区域：${errorMessage(e)}`);
      }
    }
  } else regions = a.upscale.regions;

  const { provider, upscaler } = getUpscaler();
  ctx.log(`超分 ×${factor.toFixed(2)}（${provider}）：${regions === 'full' ? '整图' : `${regions.length} 个区域`}`);
  const full: Region[] = [{ x: 0, y: 0, w: 1, h: 1 }];
  const result = await upscaleRegions(src, regions === 'full' ? full : regions, factor, upscaler);
  writeFileAtomic(path.join(out, 'upscaled.png'), result);
  if (regions !== 'full') writeFileAtomic(path.join(out, 'regions.png'), await drawRegions(src, regions));
  const after = await imageSize(result);
  return {
    status: 'done',
    summary: `超分完成 ${width}×${height} → ${after.width}×${after.height}（${provider}）`,
    notes,
    artifacts: [path.join(out, 'upscaled.png')],
  };
}

// ---------------------------------------------------------------- 3D 模型

interface ModelSource {
  file: string;
  provider: string;
  license: string;
  status: 'ready' | 'fallback';
  taskId?: string;
  prompt?: string;
  animationFiles?: Record<string, string>;
  notes: string[];
}

const FALLBACK_QUERY: Partial<Record<AssetCategory, string>> = {
  character: 'character humanoid 角色',
  creature: 'animal creature 动物',
  vehicle: 'vehicle car 载具',
};

async function fromCatalog(ctx: ExecContext, a: AssetSpec, catalogId: string, status: 'ready' | 'fallback'): Promise<ModelSource> {
  const { entry, file } = await fetchAssetFile(catalogId, artSrcDir(ctx.state, a.id));
  return { file, provider: `catalog:${catalogId}`, license: entry.license, status, notes: [`来自资源库 ${entry.name}`] };
}

async function generateModel(ctx: ExecContext, a: AssetSpec, attempt: number): Promise<ModelSource | null> {
  const provider = resolveModel3DProvider();
  if (!provider) return null;
  const out = artSrcDir(ctx.state, a.id);
  const img = currentImage(ctx, a);
  if (!img && provider === 'hunyuan-local') return null;
  const bible = ctx.state.design.artBible!;
  const prompt = `${bible.promptPrefix} ${a.name}：${a.description}`.slice(0, 900);
  const raw = path.join(out, `raw.v${attempt}.glb`);
  ctx.log(`${provider} ${img ? '图生' : '文生'} 3D（第 ${attempt} 次）`);
  const g = await generate3D({
    provider,
    image: img ? fs.readFileSync(img) : undefined,
    prompt,
    faceLimit: a.polyBudget ?? DEFAULT_POLY[a.category],
    dest: raw,
    onProgress: ctx.log,
  });
  const src: ModelSource = {
    file: raw,
    provider,
    license: `AI 生成（${provider} 服务条款）`,
    status: 'ready',
    taskId: g.taskId,
    prompt: img ? `图生 3D：${path.relative(ctx.dir, img)}` : prompt,
    notes: [],
  };

  // 角色/生物：Tripo 自动绑骨 + 预设动画重定向
  if (a.animations?.length && provider === 'tripo' && g.taskId) {
    try {
      ctx.log('Tripo 自动绑骨');
      const rigId = await tripoRig(g.taskId, ctx.log);
      const pub = publicAssetDir(ctx.state, a.id);
      src.animationFiles = {};
      for (const [i, anim] of a.animations.entries()) {
        try {
          const url = await tripoRetarget(rigId, anim, ctx.log);
          const animRaw = path.join(out, `anim-${anim}.raw.glb`);
          await download(url, animRaw);
          // 第一个动画的结果同时作为带骨骼的主模型
          if (i === 0) src.file = animRaw;
          await extractAnimations(animRaw, path.join(pub, `anim-${anim}.glb`), anim);
          src.animationFiles[anim] = `assets/${a.id}/anim-${anim}.glb`;
        } catch (e) {
          src.notes.push(`动画 ${anim} 失败：${errorMessage(e)}`);
        }
      }
      if (!Object.keys(src.animationFiles).length) src.animationFiles = undefined;
    } catch (e) {
      src.notes.push(`绑骨失败，输出静态模型：${errorMessage(e)}`);
    }
  } else if (a.animations?.length) {
    src.notes.push(`${provider} 不提供自动绑骨，模型为静态；动画需在代码中程序化实现（如上下浮动、挤压拉伸）`);
  }
  return src;
}

interface AssetFixResult {
  skipped?: string;
  triangles: number;
  materialsMerged: number;
  scale: number;
  collider: NonNullable<ManifestEntry['collider']>;
  lods: { file: string; ratio: number; triangles: number }[];
}

/** Blender 资产标准化（合并网格、底部中心原点、缩放到游戏高度、合并材质、LOD、碰撞盒）；骨骼模型与无 Blender 时跳过 */
async function blenderAssetFix(ctx: ExecContext, a: AssetSpec, src: ModelSource, attempt: number): Promise<(AssetFixResult & { file: string }) | null> {
  if (!blenderAvailable() || src.animationFiles) return null;
  const out = artSrcDir(ctx.state, a.id);
  try {
    const plain = path.join(out, `raw.v${attempt}.plain.glb`);
    await decompressModel(src.file, plain);
    if ((await modelStats(plain)).skinned) return null;
    const file = path.join(out, `model.v${attempt}.fixed.glb`);
    const r = await runBlender<AssetFixResult>(
      'asset_fix',
      { src: plain, dest: file, name: a.id, targetHeight: a.targetHeight, lods: MODEL_LODS },
      { timeoutMs: 5 * 60_000, log: ctx.log },
    );
    if (r.skipped) return null;
    ctx.log(`Blender 资产整理：${r.triangles} 面，合并材质 ${r.materialsMerged}，缩放 ×${r.scale}，LOD ${r.lods.map((l) => l.triangles).join('/') || '无'}`);
    return { ...r, file };
  } catch (e) {
    ctx.log(`Blender 资产整理失败，使用原始模型：${errorMessage(e).split('\n')[0]}`);
    return null;
  }
}

const MODEL_LODS = [0.5, 0.2];

export async function runModel(ctx: ExecContext): Promise<TaskResult> {
  const a = assetOf(ctx.state, ctx.task.assetId);
  const out = artSrcDir(ctx.state, a.id);
  const pub = publicAssetDir(ctx.state, a.id);
  const notes: string[] = [];
  const budget = a.polyBudget ?? DEFAULT_POLY[a.category];
  const bible = ctx.state.design.artBible!;

  const canGenerate = a.source === 'generate' && resolveModel3DProvider() !== null;
  const maxAttempts = canGenerate ? Math.min(2, SETTINGS.assetMaxAttempts) : 1;
  let best: {
    score: number;
    src: ModelSource;
    stats: string;
    result: Awaited<ReturnType<typeof optimizeModel>>;
    lods: NonNullable<ManifestEntry['lods']>;
    collider?: ManifestEntry['collider'];
  } | null = null;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    let src: ModelSource | null = null;
    try {
      if (a.source === 'catalog' && a.catalogId) src = await fromCatalog(ctx, a, a.catalogId, 'ready');
      else if (canGenerate) src = await generateModel(ctx, a, attempt);
    } catch (e) {
      notes.push(`生成失败：${errorMessage(e)}`);
      ctx.log(`生成失败：${errorMessage(e)}`);
    }
    if (!src && FALLBACK_QUERY[a.category]) {
      const hit = searchAssets(`${a.name} ${FALLBACK_QUERY[a.category]}`, 1)[0];
      if (hit) {
        notes.push(`降级为资源库模型 ${hit.id}`);
        src = await fromCatalog(ctx, a, hit.id, 'fallback');
      }
    }
    if (!src) break;
    notes.push(...src.notes);

    const fix = await blenderAssetFix(ctx, a, src, attempt);
    const final = path.join(pub, 'model.glb');
    const result = await optimizeModel(fix?.file ?? src.file, final, { maxTriangles: budget, maxTextureSize: a.textureSize ?? 1024 });
    ctx.log(`优化：${result.steps.join('，')}`);
    const lods: NonNullable<ManifestEntry['lods']> = [];
    for (const [i, lod] of (fix?.lods ?? []).entries()) {
      const url = `assets/${a.id}/model.lod${i + 1}.glb`;
      const r = await optimizeModel(lod.file, path.join(ctx.dir, 'public', url), { maxTriangles: Math.ceil(budget * lod.ratio), maxTextureSize: Math.max(256, (a.textureSize ?? 1024) / 2) });
      lods.push({ url, ratio: lod.ratio, triangles: r.after.triangles });
    }
    const turntable = await renderModelTurntable(final, path.join(out, `turntable.v${attempt}.png`));

    let score = 7;
    let fixHint = '';
    const auto: string[] = [];
    if (result.after.triangles > budget * 1.2 && !result.after.skinned) auto.push(`面数 ${result.after.triangles} 超出预算 ${budget}`);
    if (result.after.triangles === 0) auto.push('模型没有三角面');
    if (ctx.critic) {
      try {
        const r = await reviewAsset(ctx.critic, {
          kind: 'model',
          title: a.name,
          description: a.description,
          artBrief: `${bible.styleName}；色板 ${bible.palette.map((c) => c.hex).join(' ')}`,
          images: [fs.readFileSync(turntable)],
          threshold: SETTINGS.assetCriticThreshold,
        });
        score = r.score;
        fixHint = [r.summary, ...r.issues].join('；');
      } catch (e) {
        notes.push(`视觉质检失败：${errorMessage(e)}`);
      }
    }
    if (auto.length) score = Math.min(score, 5);
    ctx.log(`  转台质检 ${score}/10${fixHint ? `：${fixHint.slice(0, 160)}` : ''}${auto.length ? `｜${auto.join('；')}` : ''}`);
    notes.push(`v${attempt} ${score}/10 ${fixHint.slice(0, 200)}`);
    if (!best || score > best.score) {
      best = { score, src, stats: formatStats(result.after), result, lods, collider: fix?.collider };
      fs.copyFileSync(final, path.join(out, 'model.best.glb'));
      fs.copyFileSync(turntable, path.join(out, 'turntable.png'));
      // 场景布置（Blender）用优化后模型的未压缩副本（Blender 不能导入 Meshopt）
      await decompressModel(final, path.join(out, 'model.src.glb')).catch(() => undefined);
    }
    if (score >= SETTINGS.assetCriticThreshold || src.status === 'fallback' || a.source === 'catalog') break;
  }

  if (!best) {
    upsertManifest(ctx.dir, proceduralEntry(a, '没有可用的 3D 生成服务或资源库模型，改为代码程序化实现'));
    return { status: 'skipped', summary: '无可用模型来源，已登记为程序化资产', notes };
  }
  fs.copyFileSync(path.join(out, 'model.best.glb'), path.join(pub, 'model.glb'));
  const after = best.result.after;
  const entry: ManifestEntry = {
    id: a.id,
    name: a.name,
    category: a.category,
    kind: 'model',
    status: best.src.status,
    url: `assets/${a.id}/model.glb`,
    animations: after.animations,
    animationFiles: best.src.animationFiles,
    targetHeight: a.targetHeight,
    lods: best.lods.length ? best.lods : undefined,
    collider: best.collider,
    stats: after,
    source: { provider: best.src.provider, prompt: best.src.prompt, taskId: best.src.taskId, license: best.src.license },
    description: a.description,
    notes: best.src.notes,
  };
  upsertManifest(ctx.dir, entry);
  return {
    status: 'done',
    summary: `${best.src.provider} → ${best.stats}`,
    score: ctx.critic ? best.score : undefined,
    notes,
    artifacts: [path.join(pub, 'model.glb'), path.join(out, 'turntable.png')],
  };
}

// ---------------------------------------------------------------- PBR 材质

function hashSeed(s: string): number {
  let h = 2166136261;
  for (const c of s) h = Math.imul(h ^ c.charCodeAt(0), 16777619);
  return h >>> 0;
}

function shade(hex: string, k: number): string {
  const n = parseInt(hex.replace('#', ''), 16);
  const ch = (v: number) => Math.max(0, Math.min(255, Math.round(v * k)));
  return `#${[(n >> 16) & 255, (n >> 8) & 255, n & 255].map((v) => ch(v).toString(16).padStart(2, '0')).join('')}`;
}

/** 没有生成图时，优先用 Poly Haven 的 CC0 实拍 PBR 贴图（比程序化噪声真实得多） */
async function polyHavenMaterial(ctx: ExecContext, a: AssetSpec, pub: string): Promise<TaskResult | null> {
  try {
    const hit = await matchPolyHaven(a.name, a.description, 'texture');
    if (!hit) return null;
    const res = (a.textureSize ?? 1024) >= 2048 ? '2k' : '1k';
    const maps = await downloadTexture(hit.slug, pub, res);
    const rel = (f?: string) => (f ? `assets/${a.id}/${path.basename(f)}` : undefined);
    upsertManifest(ctx.dir, {
      id: a.id,
      name: a.name,
      category: a.category,
      kind: 'texture',
      status: 'fallback',
      maps: { color: rel(maps.color)!, normal: rel(maps.normal), roughness: rel(maps.roughness) },
      repeatMeters: a.repeatMeters ?? hit.meters ?? 2,
      source: { provider: `polyhaven:${hit.slug}`, license: 'CC0（Poly Haven）' },
      description: a.description,
      notes: [`Poly Haven 实拍贴图 ${hit.name}（${polyHavenUrl(hit)}）`],
    });
    ctx.log(`使用 Poly Haven 贴图 ${hit.name}`);
    return {
      status: 'done',
      summary: `Poly Haven CC0 PBR 贴图 ${hit.name}（${res}，颜色/法线/粗糙度）`,
      notes: [polyHavenUrl(hit)],
      artifacts: Object.values(maps).filter((f): f is string => !!f),
    };
  } catch (e) {
    ctx.log(`Poly Haven 贴图不可用：${errorMessage(e)}`);
    return null;
  }
}

export async function runMaterial(ctx: ExecContext): Promise<TaskResult> {
  const a = assetOf(ctx.state, ctx.task.assetId);
  const bible = ctx.state.design.artBible!;
  const out = artSrcDir(ctx.state, a.id);
  const pub = publicAssetDir(ctx.state, a.id);
  const size = a.textureSize ?? 1024;
  const notes: string[] = [];

  const src = currentImage(ctx, a);
  // 没有 Seedream 时，源图只是从白模场景图里近似裁出的色块，实拍贴图质量更高
  if (!src || !seedreamAvailable()) {
    const ph = await polyHavenMaterial(ctx, a, pub);
    if (ph) return ph;
  }
  let base: Buffer;
  let status: 'ready' | 'fallback' = 'ready';
  let provider = 'seedream';
  if (src) base = fs.readFileSync(src);
  else {
    const palette = bible.palette.length ? bible.palette : [{ hex: '#808080', name: '', usage: '' }];
    const pick = palette[hashSeed(a.id) % palette.length].hex;
    base = await proceduralTexture(hashSeed(a.id), shade(pick, 0.7), shade(pick, 1.15), Math.min(size, 1024));
    status = 'fallback';
    provider = 'procedural-noise';
    notes.push(`程序化噪声贴图（主色 ${pick}）`);
  }

  // 无缝化 → 2 的幂次 → 接缝检测（不过关再加大融合宽度）
  let color = await toPowerOfTwo(base, size);
  let seam = await seamScore(color);
  if (a.tileable !== false) {
    for (const margin of [0.2, 0.3]) {
      if (seam <= SEAM_LIMIT) break;
      color = await makeSeamless(color, margin);
      seam = await seamScore(color);
    }
    notes.push(`接缝分数 ${seam.toFixed(2)}`);
  }
  const files = {
    color: path.join(pub, 'color.jpg'),
    normal: path.join(pub, 'normal.png'),
    roughness: path.join(pub, 'roughness.jpg'),
  };
  writeFileAtomic(files.color, await sharp(color).jpeg({ quality: 90 }).toBuffer());
  writeFileAtomic(files.normal, await normalFromHeight(color));
  writeFileAtomic(files.roughness, await sharp(await roughnessFromLuma(color)).jpeg({ quality: 90 }).toBuffer());

  const preview = await renderMaterialPreview(files, path.join(out, 'material-preview.png'));
  const tiles = await tilePreview(color);
  writeFileAtomic(path.join(out, 'tile-preview.png'), tiles);

  let score = seam <= SEAM_LIMIT ? 7 : 5;
  if (ctx.critic) {
    try {
      const r = await reviewAsset(ctx.critic, {
        kind: 'material',
        title: a.name,
        description: a.description,
        artBrief: `${bible.styleName}；${bible.materials}`,
        images: [fs.readFileSync(preview), await forReview(tiles)],
        threshold: SETTINGS.assetCriticThreshold,
      });
      score = r.score;
      notes.push(`材质质检 ${r.score}/10：${r.summary}`, ...r.issues);
    } catch (e) {
      notes.push(`视觉质检失败：${errorMessage(e)}`);
    }
  }
  const { width } = await imageSize(color);
  upsertManifest(ctx.dir, {
    id: a.id,
    name: a.name,
    category: a.category,
    kind: 'texture',
    status,
    maps: { color: `assets/${a.id}/color.jpg`, normal: `assets/${a.id}/normal.png`, roughness: `assets/${a.id}/roughness.jpg` },
    repeatMeters: a.repeatMeters,
    stats: { width, height: width, seamScore: Math.round(seam * 100) / 100 },
    source: { provider, license: status === 'ready' ? 'AI 生成（Seedream 服务条款）' : '项目自有（程序化生成）' },
    description: a.description,
    notes,
  });
  return {
    status: 'done',
    summary: `${width}px PBR 贴图组（颜色/法线/粗糙度），接缝 ${seam.toFixed(2)}${status === 'fallback' ? '，程序化降级' : ''}`,
    score: ctx.critic ? score : undefined,
    notes,
    artifacts: Object.values(files).concat(preview),
  };
}

// ---------------------------------------------------------------- 2D 发布（天空盒 / UI）

export async function runPublish(ctx: ExecContext): Promise<TaskResult> {
  const a = assetOf(ctx.state, ctx.task.assetId);
  const src = currentImage(ctx, a);
  if (!src && a.category === 'skybox') {
    try {
      const hit = await matchPolyHaven(a.name, a.description, 'hdri');
      if (hit) {
        const file = await downloadHdri(hit.slug, publicAssetDir(ctx.state, a.id));
        const rel = `assets/${a.id}/${path.basename(file)}`;
        upsertManifest(ctx.dir, {
          id: a.id,
          name: a.name,
          category: a.category,
          kind: 'image',
          status: 'fallback',
          url: rel,
          source: { provider: `polyhaven:${hit.slug}`, license: 'CC0（Poly Haven）' },
          description: a.description,
          notes: [`Poly Haven HDRI ${hit.name}（${polyHavenUrl(hit)}），buildLevel 会自动用作环境光照与天空`],
        });
        return { status: 'done', summary: `Poly Haven CC0 HDRI ${hit.name}（环境光照 + 天空）`, notes: [polyHavenUrl(hit)], artifacts: [file] };
      }
    } catch (e) {
      ctx.log(`Poly Haven HDRI 不可用：${errorMessage(e)}`);
    }
  }
  if (!src) {
    upsertManifest(ctx.dir, proceduralEntry(a, a.category === 'skybox' ? '没有生成天空盒，用渐变背景/雾实现' : '没有生成 UI 图，用 CSS/HTML 实现'));
    return { status: 'skipped', summary: '没有源图，已登记为程序化实现' };
  }
  const pub = publicAssetDir(ctx.state, a.id);
  let rel: string;
  if (a.category === 'skybox') {
    rel = `assets/${a.id}/sky.jpg`;
    writeFileAtomic(path.join(ctx.dir, 'public', rel), await sharp(src).resize(2048, 1024, { fit: 'fill' }).jpeg({ quality: 88 }).toBuffer());
  } else {
    rel = `assets/${a.id}/image.png`;
    const max = a.textureSize ?? 1024;
    writeFileAtomic(path.join(ctx.dir, 'public', rel), await sharp(src).resize(max, max, { fit: 'inside' }).png({ compressionLevel: 9 }).toBuffer());
  }
  const { width, height } = await imageSize(path.join(ctx.dir, 'public', rel));
  upsertManifest(ctx.dir, {
    id: a.id,
    name: a.name,
    category: a.category,
    kind: 'image',
    status: 'ready',
    url: rel,
    stats: { width, height },
    source: { provider: 'seedream', license: 'AI 生成（Seedream 服务条款）' },
    description: a.description,
  });
  return { status: 'done', summary: `已发布 ${rel}（${width}×${height}）`, artifacts: [path.join(pub, path.basename(rel))] };
}
