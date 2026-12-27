import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import sharp from 'sharp';
import { reviewAsset, segmentScene, type SceneSegments } from '../agent/critic';
import { blenderAvailable, runBlender } from '../blender';
import { SETTINGS } from '../config';
import { approxInpaint, cropBox, drawRegions, imageSize, upscaleRegions, writeFileAtomic, type Region } from '../media/image';
import { seedreamAvailable, seedreamGenerate } from '../providers/seedream';
import { getUpscaler } from '../providers/upscale';
import { errorMessage } from '../util';
import { styleframeFile, stylePrompt } from './art';
import { forReview, publicAssetDir, type ExecContext, type TaskResult } from './context';
import { upsertManifest } from './manifest';
import { sceneBrief } from './scenes';
import type { SceneDesign } from './types';

/**
 * 场景美术：场景布局方案 → 白模结构图（Blender）→ 全局场景概念图（Seedream，可按用户意见多轮调整）
 * → 前景/背景分割（视觉模型）→ 前景物体裁剪（必要时超分，交给各资产的概念/建模任务）
 * → 背景去前景补全、超分，细化为天空盒并发布。
 */

export const sceneArtDir = (gameDir: string, sceneId: string) => path.join(gameDir, 'art-src', `scene-${sceneId}`);
export const sceneSkyId = (sceneId: string) => `scene-${sceneId}-sky`;
/** 小于这个尺寸的前景裁剪先超分，再交给概念图 / 图生 3D */
const CROP_MIN_SIDE = 768;

export function sceneFiles(gameDir: string, sceneId: string) {
  const dir = sceneArtDir(gameDir, sceneId);
  return {
    dir,
    concept: path.join(dir, 'concept.png'),
    history: path.join(dir, 'concept.json'),
    graybox: path.join(dir, 'graybox.png'),
    grayboxPlan: path.join(dir, 'graybox-plan.png'),
    grayboxDir: path.join(dir, 'graybox'),
    segments: path.join(dir, 'segments.json'),
    overlay: path.join(dir, 'segments.png'),
    fgDir: path.join(dir, 'fg'),
    background: path.join(dir, 'background.png'),
    backgroundUp: path.join(dir, 'background.up.png'),
    backdrop: path.join(dir, 'backdrop.png'),
    version: (v: number) => path.join(dir, `concept.v${v}.png`),
    crop: (objectId: string) => path.join(dir, 'fg', `${objectId}.png`),
  };
}

export interface ConceptVersion {
  v: number;
  at: string;
  source: 'seedream' | 'graybox';
  feedback?: string;
  score?: number;
  summary?: string;
}
export interface ConceptHistory {
  current: number;
  versions: ConceptVersion[];
}

export function readHistory(gameDir: string, sceneId: string): ConceptHistory {
  const f = sceneFiles(gameDir, sceneId).history;
  return fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, 'utf8')) : { current: 0, versions: [] };
}

export function readSegments(gameDir: string, sceneId: string): (SceneSegments & { at: string }) | null {
  const f = sceneFiles(gameDir, sceneId).segments;
  return fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, 'utf8')) : null;
}

function sceneOf(ctx: ExecContext): SceneDesign {
  const id = String(ctx.task.params?.sceneId ?? '');
  const s = ctx.state.design.scenes?.find((x) => x.id === id);
  if (!s) throw new Error(`场景设计中没有 ${id}`);
  return s;
}

// ---------------------------------------------------------------- 白模结构图

/** 主关卡：按关卡布局在 Blender 中摆出白模，从预览机位渲染，作为概念图的结构参考（布局不变时复用） */
async function ensureGraybox(ctx: ExecContext, scene: SceneDesign): Promise<string | null> {
  const level = ctx.state.design.level;
  if (!scene.main || !level || !blenderAvailable()) return null;
  const f = sceneFiles(ctx.dir, scene.id);
  const hash = createHash('sha1').update(JSON.stringify(level)).digest('hex').slice(0, 12);
  const stamp = path.join(f.grayboxDir, 'hash.txt');
  if (fs.existsSync(f.graybox) && fs.existsSync(stamp) && fs.readFileSync(stamp, 'utf8') === hash) return f.graybox;
  fs.mkdirSync(f.grayboxDir, { recursive: true });
  ctx.log('Blender 白模：按关卡布局摆放几何体并渲染结构参考图');
  const blend = path.join(f.grayboxDir, 'graybox.blend');
  await runBlender('layout', { layout: level, assets: {}, outBlend: blend, outGlb: path.join(f.grayboxDir, 'graybox.glb') }, { timeoutMs: 5 * 60_000, log: ctx.log });
  const r = await runBlender<{ files: string[] }>(
    'render',
    { blend, outDir: f.grayboxDir, bounds: level.bounds, resolution: [1280, 720], panorama: false },
    { timeoutMs: 10 * 60_000, log: ctx.log },
  );
  const view = r.files.find((x) => path.basename(x).startsWith('VP_'));
  const plan = r.files.find((x) => path.basename(x) === 'plan.png');
  if (plan) fs.copyFileSync(plan, f.grayboxPlan);
  if (!view) return null;
  fs.copyFileSync(view, f.graybox);
  fs.writeFileSync(stamp, hash);
  return f.graybox;
}

// ---------------------------------------------------------------- 全局场景概念图

function conceptPrompt(ctx: ExecContext, scene: SceneDesign, refs: { graybox: boolean; styleframe: boolean; previous: boolean }, feedback: string, fix: string) {
  const bible = ctx.state.design.artBible!;
  const plan = ctx.state.design.plan;
  const refNotes = [
    refs.graybox ? '参考图 1 是该场景的白模结构渲染：严格保持它的空间结构、相机角度、透视和物体位置与大小，只在此基础上上色、赋予材质并绘制细节。' : '',
    refs.styleframe ? '风格参考图只用于统一画风与配色，不要复制它的构图和内容。' : '',
    refs.previous ? `最后一张参考图是上一版概念图：在它的基础上按用户调整意见修改，未提及的部分保持不变。用户调整意见：${feedback}` : '',
  ]
    .filter(Boolean)
    .join('\n');
  return stylePrompt(
    bible,
    `游戏《${plan?.title ?? ctx.state.name}》的全局场景概念图（环境概念设计 Environment Concept Art）。之后会把画面拆分成前景物体（逐个建模）与背景，因此：
- 视角与构图：${scene.camera}；
- 所有前景物体都要清晰、完整地出现，轮廓分明，彼此尽量不遮挡；
- 背景层次（天空、远景、地面、墙体/边界）清楚；
- 结构合理、透视正确，物体比例符合给出的真实尺寸；配色和谐统一；
- 画面中不要出现人物、角色、文字、UI。
${sceneBrief(scene)}
${refNotes}`,
    fix,
  );
}

/**
 * 生成或调整全局场景概念图。
 * params：sceneId；feedback（按意见在当前版本上调整）；use（切换到某个历史版本）。
 */
export async function runSceneConcept(ctx: ExecContext): Promise<TaskResult> {
  const scene = sceneOf(ctx);
  const f = sceneFiles(ctx.dir, scene.id);
  fs.mkdirSync(f.dir, { recursive: true });
  const history = readHistory(ctx.dir, scene.id);
  const save = () => fs.writeFileSync(f.history, JSON.stringify(history, null, 2));
  const use = Number(ctx.task.params?.use);
  if (use) {
    if (!fs.existsSync(f.version(use))) throw new Error(`没有第 ${use} 版概念图`);
    fs.copyFileSync(f.version(use), f.concept);
    history.current = use;
    save();
    return { status: 'done', summary: `已切换为第 ${use} 版概念图`, artifacts: [f.concept] };
  }
  const feedback = String(ctx.task.params?.feedback ?? '').trim();
  const notes: string[] = [];

  let graybox: string | null = null;
  try {
    graybox = await ensureGraybox(ctx, scene);
  } catch (e) {
    notes.push(`白模结构图失败：${errorMessage(e).split('\n')[0]}`);
  }

  const nextV = () => (history.versions.at(-1)?.v ?? 0) + 1;
  const bible = ctx.state.design.artBible!;
  const review = async (img: Buffer) => {
    if (!ctx.critic) return null;
    try {
      return await reviewAsset(ctx.critic, {
        kind: 'scene',
        title: `场景「${scene.name}」`,
        description: sceneBrief(scene),
        artBrief: `${bible.styleName}；色板 ${bible.palette.map((c) => c.hex).join(' ')}；光照 ${bible.lighting}`,
        images: [await forReview(img)],
        threshold: SETTINGS.assetCriticThreshold,
      });
    } catch (e) {
      notes.push(`视觉评审失败：${errorMessage(e)}`);
      return null;
    }
  };

  if (!seedreamAvailable()) {
    if (!graybox) {
      return {
        status: 'skipped',
        summary: '未配置 Seedream（ARK_API_KEY）且没有 Blender 白模，无法生成场景概念图；前景资产将按文字描述生成',
        notes,
      };
    }
    const v = nextV();
    fs.copyFileSync(graybox, f.version(v));
    fs.copyFileSync(graybox, f.concept);
    history.versions.push({ v, at: new Date().toISOString(), source: 'graybox', feedback: feedback || undefined, summary: '未配置 Seedream，使用 Blender 白模渲染作为场景图' });
    history.current = v;
    save();
    return {
      status: 'done',
      summary: `未配置 Seedream：使用 Blender 白模渲染作为场景图（v${v}）`,
      notes: [...notes, '配置 ARK_API_KEY 后可在网页「场景设计」中重新生成并按意见调整'],
      artifacts: [f.concept, f.graybox],
    };
  }

  const sf = styleframeFile(ctx);
  const previous = feedback && fs.existsSync(f.concept) ? f.concept : null;
  const references = [graybox, sf, previous].filter((x): x is string => !!x);
  const refs = { graybox: !!graybox, styleframe: !!sf, previous: !!previous };
  // 用户调整时只生成一次（用户就是评审）；自动生成时按评审结果最多重试 assetMaxAttempts 次
  const attempts = feedback ? 1 : SETTINGS.assetMaxAttempts;
  let fix = '';
  let best: { v: number; score: number } | null = null;
  for (let i = 1; i <= attempts; i++) {
    const prompt = conceptPrompt(ctx, scene, refs, feedback, fix);
    const v = nextV();
    fs.writeFileSync(path.join(f.dir, `concept.v${v}.prompt.txt`), prompt);
    ctx.log(`Seedream 生成场景「${scene.name}」概念图 v${v}${feedback ? '（按意见调整）' : `（第 ${i}/${attempts} 次）`}`);
    const img = await seedreamGenerate({ prompt, size: '2560x1440', references: references.length ? references : undefined });
    writeFileAtomic(f.version(v), img);
    const r = await review(img);
    const score = r?.score ?? 7;
    history.versions.push({ v, at: new Date().toISOString(), source: 'seedream', feedback: feedback || undefined, score: r?.score, summary: r ? [r.summary, ...r.issues.slice(0, 3)].join('；') : undefined });
    save();
    ctx.log(`  评审 ${r ? `${r.score}/10：${r.summary}` : '（未启用）'}`);
    notes.push(`v${v} ${r ? `${r.score}/10 ${r.summary}` : ''}`);
    if (!best || score > best.score) best = { v, score };
    if (score >= SETTINGS.assetCriticThreshold) break;
    fix = r?.promptFix ?? '';
  }
  fs.copyFileSync(f.version(best!.v), f.concept);
  history.current = best!.v;
  save();
  return {
    status: 'done',
    summary: `场景概念图 v${best!.v}${ctx.critic ? `（${best!.score}/10）` : ''}${graybox ? '，以白模结构为参考' : ''}`,
    score: ctx.critic ? best!.score : undefined,
    notes,
    artifacts: [f.concept, ...(graybox ? [graybox] : [])],
  };
}

// ---------------------------------------------------------------- 前景 / 背景分割

export async function runSegment(ctx: ExecContext): Promise<TaskResult> {
  const scene = sceneOf(ctx);
  const f = sceneFiles(ctx.dir, scene.id);
  if (!fs.existsSync(f.concept)) return { status: 'skipped', summary: '没有场景概念图，前景资产将按文字描述生成' };
  if (!ctx.critic) return { status: 'skipped', summary: '分割需要视觉模型（CRITIC_MODEL），前景资产将按文字描述生成' };
  ctx.log(`视觉模型分割：${scene.foreground.length} 个前景物体 + 地面/墙面/天空区域`);
  const seg = await segmentScene(
    ctx.critic,
    await sharp(f.concept).resize(1536, 1536, { fit: 'inside' }).png().toBuffer(),
    scene.foreground.map((o) => ({ id: o.id, name: o.name, description: o.description, count: o.count })),
  );
  fs.writeFileSync(f.segments, JSON.stringify({ ...seg, at: new Date().toISOString() }, null, 2));

  const boxes: Region[] = [];
  const labels: string[] = [];
  for (const o of seg.objects) if (o.box) boxes.push(o.box), labels.push(o.id);
  for (const [k, b] of Object.entries(seg.regions)) if (b) boxes.push(b), labels.push(`[${k}]`);
  writeFileAtomic(f.overlay, await drawRegions(f.concept, boxes, labels));

  fs.mkdirSync(f.fgDir, { recursive: true });
  const notes: string[] = [];
  const { width: W, height: H } = await imageSize(f.concept);
  const { provider, upscaler } = getUpscaler();
  for (const o of seg.objects) {
    if (!o.box) continue;
    let crop = await cropBox(f.concept, o.box, 0.1);
    const { width, height } = await imageSize(crop);
    const side = Math.max(width, height);
    if (side < CROP_MIN_SIDE) {
      const factor = Math.min(4, Math.ceil((CROP_MIN_SIDE * 1.4) / side));
      crop = await upscaleRegions(crop, [{ x: 0, y: 0, w: 1, h: 1 }], factor, upscaler);
      notes.push(`${o.id}：裁剪 ${width}×${height} 偏小，超分 ×${factor}（${provider}）`);
    }
    writeFileAtomic(f.crop(o.id), crop);
  }
  const found = seg.objects.filter((o) => o.found);
  const missing = seg.objects.filter((o) => !o.found).map((o) => o.id);
  if (missing.length) notes.push(`概念图中没有找到：${missing.join('、')}（这些资产按文字描述生成）`);
  notes.push(`概念图 ${W}×${H}；背景区域：${Object.keys(seg.regions).join('、') || '无'}`);
  return {
    status: 'done',
    summary: `识别前景 ${found.length}/${seg.objects.length} 个，背景区域 ${Object.keys(seg.regions).length} 个`,
    notes,
    artifacts: [f.overlay, ...found.map((o) => f.crop(o.id))],
  };
}

// ---------------------------------------------------------------- 背景细化

/** 无图像服务时的天空盒近似：取画面上部（天空 / 远景）横向镜像拼接成 2:1，可左右无缝衔接 */
async function skyFromBackground(bg: string, sky?: Region): Promise<Buffer> {
  const { width: W, height: H } = await imageSize(bg);
  const r = sky ?? { x: 0, y: 0, w: 1, h: 0.4 };
  const strip = await sharp(bg)
    .extract({ left: Math.floor(r.x * W), top: Math.floor(r.y * H), width: Math.max(8, Math.round(r.w * W)), height: Math.max(8, Math.round(r.h * H)) })
    .resize(1024, 512, { fit: 'fill' })
    .png()
    .toBuffer();
  const mirrored = await sharp(strip).flop().png().toBuffer();
  const top = await sharp({ create: { width: 2048, height: 512, channels: 3, background: '#000' } })
    .composite([
      { input: strip, left: 0, top: 0 },
      { input: mirrored, left: 1024, top: 0 },
    ])
    .png()
    .toBuffer();
  const { dominant } = await sharp(strip).stats();
  return sharp({ create: { width: 2048, height: 1024, channels: 3, background: { r: dominant.r, g: dominant.g, b: dominant.b } } })
    .composite([{ input: top, left: 0, top: 0 }])
    .blur(0.6)
    .jpeg({ quality: 90 })
    .toBuffer();
}

const SKY_TONES: [RegExp, string, string][] = [
  [/夜|深夜|午夜|night/i, '#0b1026', '#2a3560'],
  [/黄昏|傍晚|日落|夕阳|dusk|sunset/i, '#3a3f6b', '#f2a65a'],
  [/清晨|黎明|日出|早晨|dawn|morning/i, '#7fa9d6', '#f6d9b0'],
  [/午后|下午|afternoon|暖/i, '#6fa6dc', '#f5c58a'],
  [/阴|雨|雾|overcast|rain|fog/i, '#8a94a3', '#c9ced6'],
];

function hexLum(hex: string): number {
  const n = parseInt(hex.replace('#', '').slice(0, 6).padEnd(6, '0'), 16);
  return 0.2126 * (n >> 16) + 0.7152 * ((n >> 8) & 255) + 0.0722 * (n & 255);
}

/** 无图像服务、也没有手绘天空可借用时：按时段与场景色板程序化绘制渐变天空（2:1，左右无缝） */
async function gradientSky(scene: SceneDesign): Promise<Buffer> {
  const text = `${scene.timeOfDay} ${scene.lighting} ${scene.background.sky}`;
  const [, zenith, horizon] = SKY_TONES.find(([re]) => re.test(text)) ?? [null, '#5b9be0', '#e6eef6'];
  const hexes = scene.palette.map((c) => c.match(/#[0-9a-f]{6}/i)?.[0]).filter((x): x is string => !!x).sort((a, b) => hexLum(a) - hexLum(b));
  const ground = hexes[0] ?? '#3d4f66';
  const glow = hexes.at(-1) ?? '#ffffff';
  // 远景：按场景 id 确定性随机的低多边形楼群剪影，块不跨越左右边缘以保证无缝
  let seed = [...scene.id].reduce((a, c) => (a * 31 + c.charCodeAt(0)) >>> 0, 7);
  const rand = () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 2 ** 32);
  const mid = hexes.slice(1, -1);
  const blocks: string[] = [];
  for (const [layer, opacity, maxH] of [
    [0, 0.45, 150],
    [1, 0.8, 90],
  ] as const) {
    for (let x = 0; x < 2048; ) {
      const w = 30 + rand() * 70;
      const hgt = 20 + rand() * maxH;
      const fill = mid.length ? mid[Math.floor(rand() * mid.length)] : ground;
      if (x + w <= 2048) blocks.push(`<rect x="${x.toFixed(0)}" y="${(512 - hgt).toFixed(0)}" width="${w.toFixed(0)}" height="${(hgt + 2).toFixed(0)}" fill="${layer ? ground : fill}" fill-opacity="${opacity}"/>`);
      x += w + rand() * 18;
    }
  }
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="2048" height="1024">
  <defs>
    <linearGradient id="sky" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0" stop-color="${zenith}"/><stop offset="0.42" stop-color="${horizon}"/><stop offset="0.5" stop-color="${glow}"/>
      <stop offset="0.52" stop-color="${ground}" stop-opacity="0.85"/><stop offset="1" stop-color="${ground}"/>
    </linearGradient>
    <radialGradient id="sun" cx="0.5" cy="0.5" r="0.5"><stop offset="0" stop-color="#fff" stop-opacity="0.75"/><stop offset="1" stop-color="#fff" stop-opacity="0"/></radialGradient>
  </defs>
  <rect width="2048" height="1024" fill="url(#sky)"/>
  <ellipse cx="1024" cy="400" rx="260" ry="200" fill="url(#sun)"/>
  ${blocks.join('\n  ')}
</svg>`;
  return sharp(Buffer.from(svg)).jpeg({ quality: 90 }).toBuffer();
}

export async function runBackdrop(ctx: ExecContext): Promise<TaskResult> {
  const scene = sceneOf(ctx);
  const f = sceneFiles(ctx.dir, scene.id);
  if (!fs.existsSync(f.concept)) return { status: 'skipped', summary: '没有场景概念图，背景按美术设定程序化实现' };
  const seg = readSegments(ctx.dir, scene.id);
  const bible = ctx.state.design.artBible!;
  const notes: string[] = [];
  const names = scene.foreground.map((o) => o.name).join('、');

  // 1) 去掉前景、补全背景
  if (seedreamAvailable()) {
    ctx.log('Seedream：移除前景物体并补全背景');
    const img = await seedreamGenerate({
      prompt: stylePrompt(
        bible,
        `参考图是场景「${scene.name}」的概念图。请移除画面中的这些前景物体：${names}。用与周围一致的地面、墙面、远景与天空补全被移除的区域，保持相机视角、透视、光照与配色完全不变，不要添加任何新物体。`,
      ),
      size: '2560x1440',
      references: [f.concept],
    });
    writeFileAtomic(f.background, img);
  } else {
    const boxes = seg?.objects.flatMap((o) => (o.box ? [o.box] : [])) ?? [];
    writeFileAtomic(f.background, boxes.length ? await approxInpaint(f.concept, boxes) : fs.readFileSync(f.concept));
    notes.push(boxes.length ? `未配置 Seedream：用周边颜色近似修补 ${boxes.length} 个前景区域` : '没有分割结果，背景层直接使用概念图');
  }

  // 2) 超分
  const { width } = await imageSize(f.background);
  if (width < 3000) {
    const { provider, upscaler } = getUpscaler();
    ctx.log(`背景超分 ×2（${provider}）`);
    writeFileAtomic(f.backgroundUp, await upscaleRegions(f.background, [{ x: 0, y: 0, w: 1, h: 1 }], 2, upscaler));
    notes.push(`背景超分 ×2（${provider}）`);
  } else fs.copyFileSync(f.background, f.backgroundUp);

  // 3) 细化为天空盒
  let sky: Buffer;
  let provider = 'seedream';
  if (seedreamAvailable()) {
    ctx.log('Seedream：把背景的天空与远景细化为等距柱状天空盒');
    sky = await seedreamGenerate({
      prompt: stylePrompt(
        bible,
        `参考图是场景「${scene.name}」去掉前景后的背景层。请延续它的天空、远景与色调，绘制 360 度等距柱状投影（equirectangular）全景天空：宽高比 2:1，地平线位于画面垂直中线，左右边缘可以无缝衔接，只有天空、云层与远景地平线，没有近景物体。天空：${scene.background.sky}；远景：${scene.background.far}；光照：${scene.lighting}。`,
      ),
      size: '2048x1024',
      references: [f.backgroundUp],
    });
    const { upscaler } = getUpscaler();
    sky = await sharp(await upscaleRegions(sky, [{ x: 0, y: 0, w: 1, h: 1 }], 2, upscaler)).resize(4096, 2048, { fit: 'fill' }).jpeg({ quality: 88 }).toBuffer();
  } else {
    const painted = readHistory(ctx.dir, scene.id).versions.find((v) => v.v === readHistory(ctx.dir, scene.id).current)?.source === 'seedream';
    if (painted && seg?.regions.sky) {
      sky = await skyFromBackground(f.backgroundUp, seg.regions.sky);
      provider = 'derived';
      notes.push('未配置 Seedream：天空盒由概念图的天空区域镜像拼接得到（近似）');
    } else {
      sky = await gradientSky(scene);
      provider = 'procedural';
      notes.push(`未配置 Seedream：按时段（${scene.timeOfDay}）与场景色板程序化绘制渐变天空`);
    }
  }
  writeFileAtomic(f.backdrop, await sharp(sky).png().toBuffer());

  const id = sceneSkyId(scene.id);
  const rel = `assets/${id}/sky.jpg`;
  publicAssetDir(ctx.state, id);
  writeFileAtomic(path.join(ctx.dir, 'public', rel), await sharp(sky).jpeg({ quality: 88 }).toBuffer());
  const size = await imageSize(path.join(ctx.dir, 'public', rel));
  upsertManifest(ctx.dir, {
    id,
    name: `场景「${scene.name}」天空盒`,
    category: 'skybox',
    kind: 'image',
    status: provider === 'seedream' ? 'ready' : 'fallback',
    url: rel,
    stats: size,
    source: {
      provider: provider === 'seedream' ? 'seedream' : provider === 'derived' ? 'scene-concept' : 'procedural',
      license: provider === 'seedream' ? 'AI 生成（Seedream 服务条款）' : provider === 'derived' ? '项目自有（由场景概念图派生）' : '项目自有（程序化生成）',
    },
    description: `场景「${scene.name}」从全局概念图背景层细化的等距柱状天空盒（用作 scene.background / environment）。该场景优先使用它，不要再用其他天空盒。`,
    notes,
  });

  let score: number | undefined;
  if (ctx.critic) {
    try {
      const r = await reviewAsset(ctx.critic, {
        kind: 'image',
        title: `场景「${scene.name}」天空盒`,
        description: `天空：${scene.background.sky}；远景：${scene.background.far}`,
        artBrief: `${bible.styleName}；光照 ${bible.lighting}`,
        images: [await forReview(sky)],
        threshold: SETTINGS.assetCriticThreshold,
      });
      score = r.score;
      notes.push(`天空盒评审 ${r.score}/10：${r.summary}`, ...r.issues.slice(0, 3));
    } catch (e) {
      notes.push(`视觉评审失败：${errorMessage(e)}`);
    }
  }
  return {
    status: 'done',
    summary: `背景层与天空盒完成（${size.width}×${size.height}${provider === 'seedream' ? '' : provider === 'derived' ? '，近似派生' : '，程序化渐变天空'}）`,
    score,
    notes,
    artifacts: [f.background, f.backgroundUp, f.backdrop],
  };
}

/** 背景贴图的参考：从细化后的背景层中裁出地面 / 墙面区域 */
export async function backgroundRegionCrop(gameDir: string, sceneId: string, region: 'ground' | 'wall'): Promise<Buffer | null> {
  const f = sceneFiles(gameDir, sceneId);
  const src = fs.existsSync(f.backgroundUp) ? f.backgroundUp : fs.existsSync(f.concept) ? f.concept : null;
  if (!src) return null;
  const box = readSegments(gameDir, sceneId)?.regions[region] ?? (region === 'ground' ? { x: 0.3, y: 0.78, w: 0.4, h: 0.18 } : { x: 0.05, y: 0.25, w: 0.2, h: 0.3 });
  return cropBox(src, box, 0);
}
