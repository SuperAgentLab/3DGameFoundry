import fs from 'node:fs';
import path from 'node:path';
import sharp, { type OverlayOptions } from 'sharp';

export interface Region {
  /** 归一化坐标 0~1（相对图像宽高），左上角为原点 */
  x: number;
  y: number;
  w: number;
  h: number;
  reason?: string;
}

interface Raw {
  data: Buffer;
  width: number;
  height: number;
  channels: number;
}

async function toRaw(input: Buffer | string, channels: 3 | 4 = 3): Promise<Raw> {
  let img = sharp(input);
  img = channels === 3 ? img.removeAlpha() : img.ensureAlpha();
  const { data, info } = await img.raw().toBuffer({ resolveWithObject: true });
  return { data, width: info.width, height: info.height, channels: info.channels };
}

function fromRaw(r: Raw) {
  return sharp(r.data, { raw: { width: r.width, height: r.height, channels: r.channels as 3 | 4 } });
}

export function writeFileAtomic(file: string, data: Buffer | string) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, data);
  fs.renameSync(tmp, file);
}

export async function imageSize(input: Buffer | string): Promise<{ width: number; height: number }> {
  const m = await sharp(input).metadata();
  return { width: m.width ?? 0, height: m.height ?? 0 };
}

/**
 * 无缝化：把图像与其"错位半幅"的副本按边缘权重混合。
 * 边缘处取错位副本（天然可平铺），中心取原图，原图自身的接缝因此被消除。
 */
export async function makeSeamless(input: Buffer | string, margin = 0.2): Promise<Buffer> {
  const src = await toRaw(input);
  const { width: W, height: H, channels: C, data } = src;
  const out = Buffer.alloc(data.length);
  const mx = Math.max(1, Math.floor(W * margin));
  const my = Math.max(1, Math.floor(H * margin));
  const smooth = (t: number) => t * t * (3 - 2 * t);
  for (let y = 0; y < H; y++) {
    const wy = smooth(Math.min(1, Math.min(y, H - 1 - y) / my));
    const oy = (y + (H >> 1)) % H;
    for (let x = 0; x < W; x++) {
      const wx = smooth(Math.min(1, Math.min(x, W - 1 - x) / mx));
      const w = Math.min(wx, wy);
      const ox = (x + (W >> 1)) % W;
      const i = (y * W + x) * C;
      const j = (oy * W + ox) * C;
      for (let c = 0; c < C; c++) out[i + c] = Math.round(data[i + c] * w + data[j + c] * (1 - w));
    }
  }
  return fromRaw({ ...src, data: out }).png().toBuffer();
}

/**
 * 接缝分数：首尾行/列的像素差 与 图像内部相邻行/列平均差 的比值。
 * ≈1 表示平铺时看不出接缝；明显大于 1.6 说明有接缝。
 */
export async function seamScore(input: Buffer | string): Promise<number> {
  const { data, width: W, height: H, channels: C } = await toRaw(input);
  const px = (x: number, y: number, c: number) => data[(y * W + x) * C + c];
  const colDiff = (a: number, b: number) => {
    let s = 0;
    for (let y = 0; y < H; y++) for (let c = 0; c < C; c++) s += Math.abs(px(a, y, c) - px(b, y, c));
    return s / (H * C);
  };
  const rowDiff = (a: number, b: number) => {
    let s = 0;
    for (let x = 0; x < W; x++) for (let c = 0; c < C; c++) s += Math.abs(px(x, a, c) - px(x, b, c));
    return s / (W * C);
  };
  const edge = (colDiff(0, W - 1) + rowDiff(0, H - 1)) / 2;
  let interior = 0;
  const samples = 16;
  for (let k = 1; k <= samples; k++) {
    const x = Math.floor((k / (samples + 1)) * (W - 1));
    const y = Math.floor((k / (samples + 1)) * (H - 1));
    interior += (colDiff(x, x + 1) + rowDiff(y, y + 1)) / 2;
  }
  interior /= samples;
  return interior > 0.01 ? edge / interior : edge > 1 ? 99 : 1;
}

/** 亮度均值与标准差（用于判断空白/纯色图） */
export async function imageStats(input: Buffer | string): Promise<{ width: number; height: number; mean: number; stddev: number }> {
  const s = await sharp(input).removeAlpha().stats();
  const mean = s.channels.reduce((n, c) => n + c.mean, 0) / s.channels.length;
  const stddev = s.channels.reduce((n, c) => n + c.stdev, 0) / s.channels.length;
  const { width, height } = await imageSize(input);
  return { width, height, mean, stddev };
}

/** 裁剪为正方形并缩放到 2 的幂次边长（GPU 生成 mipmap 与平铺更友好） */
export async function toPowerOfTwo(input: Buffer | string, size: number): Promise<Buffer> {
  const pot = 2 ** Math.round(Math.log2(Math.max(64, size)));
  return sharp(input).resize(pot, pot, { fit: 'cover', kernel: 'lanczos3' }).png().toBuffer();
}

/** 由亮度近似高度，用 Sobel 算子生成切线空间法线贴图（OpenGL 约定，Y+ 向上） */
export async function normalFromHeight(input: Buffer | string, strength = 2.5): Promise<Buffer> {
  const { data, info } = await sharp(input).greyscale().blur(0.8).raw().toBuffer({ resolveWithObject: true });
  const W = info.width;
  const H = info.height;
  const h = (x: number, y: number) => data[((y + H) % H) * W + ((x + W) % W)] / 255;
  const out = Buffer.alloc(W * H * 3);
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const dx = h(x + 1, y - 1) + 2 * h(x + 1, y) + h(x + 1, y + 1) - h(x - 1, y - 1) - 2 * h(x - 1, y) - h(x - 1, y + 1);
      const dy = h(x - 1, y + 1) + 2 * h(x, y + 1) + h(x + 1, y + 1) - h(x - 1, y - 1) - 2 * h(x, y - 1) - h(x + 1, y - 1);
      let nx = -dx * strength;
      let ny = dy * strength;
      let nz = 1;
      const len = Math.hypot(nx, ny, nz);
      nx /= len;
      ny /= len;
      nz /= len;
      const i = (y * W + x) * 3;
      out[i] = Math.round((nx * 0.5 + 0.5) * 255);
      out[i + 1] = Math.round((ny * 0.5 + 0.5) * 255);
      out[i + 2] = Math.round((nz * 0.5 + 0.5) * 255);
    }
  }
  return sharp(out, { raw: { width: W, height: H, channels: 3 } }).png().toBuffer();
}

/** 由亮度近似粗糙度：亮处偏光滑、暗处（缝隙）偏粗糙，并压缩到 0.35~0.95 的合理区间 */
export async function roughnessFromLuma(input: Buffer | string): Promise<Buffer> {
  return sharp(input).greyscale().negate().normalise().linear(0.6, 0.35 * 255).png().toBuffer();
}

/** 转成适合上传给图生 3D 服务的 JPEG（长边 maxSide） */
export async function toUploadJpeg(input: Buffer | string, maxSide = 1024): Promise<Buffer> {
  return sharp(input).flatten({ background: '#ffffff' }).resize(maxSide, maxSide, { fit: 'inside' }).jpeg({ quality: 92 }).toBuffer();
}

export type Upscaler = (crop: Buffer, factor: number) => Promise<Buffer>;

/** 柔边遮罩：边缘 feather 像素内 alpha 从 0 渐变到 255，避免贴回时出现硬边 */
function featherMask(w: number, h: number, feather: number): Buffer {
  const m = Buffer.alloc(w * h);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const d = Math.min(x, y, w - 1 - x, h - 1 - y);
      m[y * w + x] = Math.round(255 * Math.min(1, d / Math.max(1, feather)));
    }
  }
  return m;
}

/**
 * 区域超分：整图先用 Lanczos 放大 factor 倍作为底图，
 * 再把指定区域交给高质量超分器单独处理，带柔边贴回原位。
 * 区域为整图 {0,0,1,1} 时等价于整图超分。
 */
export async function upscaleRegions(input: Buffer | string, regions: Region[], factor: number, upscaler: Upscaler): Promise<Buffer> {
  const { width: W, height: H } = await imageSize(input);
  const outW = Math.round(W * factor);
  const outH = Math.round(H * factor);
  const base = await sharp(input).resize(outW, outH, { kernel: 'lanczos3' }).png().toBuffer();
  const composites: OverlayOptions[] = [];
  for (const r of regions) {
    const left = Math.max(0, Math.floor(r.x * W));
    const top = Math.max(0, Math.floor(r.y * H));
    const width = Math.min(W - left, Math.max(8, Math.round(r.w * W)));
    const height = Math.min(H - top, Math.max(8, Math.round(r.h * H)));
    const crop = await sharp(input).extract({ left, top, width, height }).png().toBuffer();
    const up = await upscaler(crop, factor);
    const tw = Math.round(width * factor);
    const th = Math.round(height * factor);
    const fitted = await sharp(up).resize(tw, th, { fit: 'fill' }).removeAlpha().raw().toBuffer();
    const isWhole = left === 0 && top === 0 && width === W && height === H;
    const mask = isWhole ? Buffer.alloc(tw * th, 255) : featherMask(tw, th, Math.round(Math.min(tw, th) * 0.06));
    const rgba = Buffer.alloc(tw * th * 4);
    for (let i = 0; i < tw * th; i++) {
      rgba[i * 4] = fitted[i * 3];
      rgba[i * 4 + 1] = fitted[i * 3 + 1];
      rgba[i * 4 + 2] = fitted[i * 3 + 2];
      rgba[i * 4 + 3] = mask[i];
    }
    composites.push({
      input: await sharp(rgba, { raw: { width: tw, height: th, channels: 4 } }).png().toBuffer(),
      left: Math.round(left * factor),
      top: Math.round(top * factor),
    });
  }
  return sharp(base).composite(composites).png().toBuffer();
}

/** 本地超分（无需 API）：Lanczos3 放大 + 锐化，质量有限，作为兜底 */
export const localUpscaler: Upscaler = async (crop, factor) => {
  const { width, height } = await imageSize(crop);
  return sharp(crop)
    .resize(Math.round(width * factor), Math.round(height * factor), { kernel: 'lanczos3' })
    .sharpen({ sigma: 1.1, m1: 0.6, m2: 2.5 })
    .png()
    .toBuffer();
};

/** 四角区域的平均亮度与离散度：图生 3D 要求干净的浅色纯背景 */
export async function backgroundCheck(input: Buffer | string): Promise<{ mean: number; stddev: number; clean: boolean }> {
  const { width: W, height: H } = await imageSize(input);
  const s = Math.max(8, Math.round(Math.min(W, H) * 0.06));
  const corners = [
    [0, 0],
    [W - s, 0],
    [0, H - s],
    [W - s, H - s],
  ];
  let mean = 0;
  let stddev = 0;
  for (const [left, top] of corners) {
    const st = await sharp(input).extract({ left, top, width: s, height: s }).removeAlpha().stats();
    mean += st.channels.reduce((n, c) => n + c.mean, 0) / st.channels.length / 4;
    stddev += st.channels.reduce((n, c) => n + c.stdev, 0) / st.channels.length / 4;
  }
  return { mean, stddev, clean: stddev < 12 };
}

/** 在图上框出区域（超分区域、分割结果），便于追溯 */
export async function drawRegions(input: Buffer | string, regions: Region[], labels?: string[]): Promise<Buffer> {
  const { width: W, height: H } = await imageSize(input);
  const rects = regions
    .map(
      (r, i) =>
        `<rect x="${r.x * W}" y="${r.y * H}" width="${r.w * W}" height="${r.h * H}" fill="none" stroke="#ff2d55" stroke-width="${Math.max(3, W / 300)}"/>` +
        `<text x="${r.x * W + 8}" y="${r.y * H + Math.max(24, W / 40)}" font-size="${Math.max(20, W / 40)}" fill="#ff2d55" font-family="sans-serif">${escapeXml(labels?.[i] ?? String(i + 1))}</text>`,
    )
    .join('');
  const svg = Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}">${rects}</svg>`);
  return sharp(input).composite([{ input: svg }]).png().toBuffer();
}

/**
 * 程序化可平铺贴图（周期性 value noise 的 fBm，在两种色板颜色间插值）。
 * 没有图像生成服务时的降级方案；周期晶格保证天然无缝。
 */
export async function proceduralTexture(seed: number, colorA: string, colorB: string, size = 512): Promise<Buffer> {
  const rand = mulberry32(seed);
  const octaves = [4, 8, 16, 32];
  const lattices = octaves.map((n) => Float32Array.from({ length: n * n }, () => rand()));
  const hex = (h: string) => [1, 3, 5].map((i) => parseInt(h.replace('#', '').padEnd(6, '0').slice(i - 1, i + 1), 16));
  const a = hex(colorA);
  const b = hex(colorB);
  const out = Buffer.alloc(size * size * 3);
  const smooth = (t: number) => t * t * (3 - 2 * t);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      let v = 0;
      let amp = 0.5;
      let norm = 0;
      octaves.forEach((n, k) => {
        const fx = (x / size) * n;
        const fy = (y / size) * n;
        const x0 = Math.floor(fx);
        const y0 = Math.floor(fy);
        const tx = smooth(fx - x0);
        const ty = smooth(fy - y0);
        const L = lattices[k];
        const at = (i: number, j: number) => L[((j % n) + n) % n * n + (((i % n) + n) % n)];
        const top = at(x0, y0) * (1 - tx) + at(x0 + 1, y0) * tx;
        const bot = at(x0, y0 + 1) * (1 - tx) + at(x0 + 1, y0 + 1) * tx;
        v += amp * (top * (1 - ty) + bot * ty);
        norm += amp;
        amp *= 0.5;
      });
      v /= norm;
      const i = (y * size + x) * 3;
      for (let c = 0; c < 3; c++) out[i + c] = Math.round(a[c] * (1 - v) + b[c] * v);
    }
  }
  return sharp(out, { raw: { width: size, height: size, channels: 3 } }).png().toBuffer();
}

function mulberry32(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** 把多张图拼成网格（用于把多角度预览合成一张给评审看） */
export async function contactSheet(images: Buffer[], cols: number, cell: number): Promise<Buffer> {
  const rows = Math.ceil(images.length / cols);
  const tiles = await Promise.all(images.map((b) => sharp(b).resize(cell, cell, { fit: 'contain', background: '#202020' }).png().toBuffer()));
  return sharp({ create: { width: cols * cell, height: rows * cell, channels: 3, background: '#202020' } })
    .composite(tiles.map((input, i) => ({ input, left: (i % cols) * cell, top: Math.floor(i / cols) * cell })))
    .png()
    .toBuffer();
}

/** 平铺 2x2 预览，方便人眼/评审检查接缝 */
export async function tilePreview(input: Buffer | string, cell = 512): Promise<Buffer> {
  const t = await sharp(input).resize(cell, cell).png().toBuffer();
  return contactSheet([t, t, t, t], 2, cell);
}

const escapeXml = (t: string) => t.replace(/[<>&"]/g, (ch) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;' })[ch]!);

/** 按归一化框裁剪，四周外扩 pad（相对框尺寸） */
export async function cropBox(input: Buffer | string, box: Region, pad = 0.1): Promise<Buffer> {
  const { width: W, height: H } = await imageSize(input);
  const px = box.w * pad;
  const py = box.h * pad;
  const left = Math.max(0, Math.floor((box.x - px) * W));
  const top = Math.max(0, Math.floor((box.y - py) * H));
  const right = Math.min(W, Math.ceil((box.x + box.w + px) * W));
  const bottom = Math.min(H, Math.ceil((box.y + box.h + py) * H));
  return sharp(input)
    .extract({ left, top, width: Math.max(8, right - left), height: Math.max(8, bottom - top) })
    .png()
    .toBuffer();
}

/** 把裁剪图居中放到正方形白底画布上（四周留白），作为图生 3D 的输入 */
export async function onWhiteCanvas(input: Buffer, size = 1024, margin = 0.12): Promise<Buffer> {
  const inner = Math.round(size * (1 - margin * 2));
  const fitted = await sharp(input).resize(inner, inner, { fit: 'inside' }).png().toBuffer();
  const { width, height } = await imageSize(fitted);
  return sharp({ create: { width: size, height: size, channels: 3, background: '#ffffff' } })
    .composite([{ input: fitted, left: Math.round((size - width) / 2), top: Math.round((size - height) / 2) }])
    .png()
    .toBuffer();
}

/** 近似修补（无图像编辑服务时）：用大半径模糊后的周边颜色柔边填充各个框 */
export async function approxInpaint(input: Buffer | string, boxes: Region[]): Promise<Buffer> {
  const { width: W, height: H } = await imageSize(input);
  const blurred = await sharp(input).blur(Math.max(12, Math.round(Math.min(W, H) / 30))).png().toBuffer();
  const composites: OverlayOptions[] = [];
  for (const b of boxes) {
    const left = Math.max(0, Math.floor(b.x * W));
    const top = Math.max(0, Math.floor(b.y * H));
    const width = Math.max(8, Math.min(W - left, Math.round(b.w * W)));
    const height = Math.max(8, Math.min(H - top, Math.round(b.h * H)));
    const patch = await sharp(blurred).extract({ left, top, width, height }).removeAlpha().raw().toBuffer();
    const mask = featherMask(width, height, Math.round(Math.min(width, height) * 0.15));
    const rgba = Buffer.alloc(width * height * 4);
    for (let i = 0; i < width * height; i++) {
      rgba[i * 4] = patch[i * 3];
      rgba[i * 4 + 1] = patch[i * 3 + 1];
      rgba[i * 4 + 2] = patch[i * 3 + 2];
      rgba[i * 4 + 3] = mask[i];
    }
    composites.push({ input: await sharp(rgba, { raw: { width, height, channels: 4 } }).png().toBuffer(), left, top });
  }
  return sharp(input).composite(composites).png().toBuffer();
}
