import * as THREE from 'three';
import { RoundedBoxGeometry } from 'three/addons/geometries/RoundedBoxGeometry.js';

/**
 * 程序化 PBR 材质库：没有美术贴图时也能得到有细节的表面（颜色变化 + 法线起伏 + 粗糙度变化），全部离线生成、天然无缝。
 *
 * 用法：
 *   const mat = surfaceMaterial('concrete', { color: '#8a8f99' });
 *   const mesh = new THREE.Mesh(applyWorldUV(new THREE.BoxGeometry(4, 3, 0.3)), mat);
 *   // 或者一步到位（带倒角的盒子）：surfaceBox([4, 3, 0.3], 'plaster', { color: '#d8d2c4' })
 *
 * 约定：几何体的 UV 以「米」为单位（applyWorldUV 负责），贴图按 tileMeters 平铺，所以同一种材质可以在不同尺寸的物体间共享。
 */
export type SurfaceKind =
  | 'concrete'
  | 'plaster'
  | 'tiles'
  | 'planks'
  | 'brick'
  | 'metal'
  | 'carpet'
  | 'grass'
  | 'asphalt'
  | 'fabric'
  | 'stone'
  | 'plastic'
  | 'sand';

export const SURFACE_KINDS: SurfaceKind[] = ['concrete', 'plaster', 'tiles', 'planks', 'brick', 'metal', 'carpet', 'grass', 'asphalt', 'fabric', 'stone', 'plastic', 'sand'];

export interface SurfaceOptions {
  color?: THREE.ColorRepresentation;
  /** 一个贴图周期覆盖的米数（默认按材质类型） */
  tileMeters?: number;
  roughness?: number;
  metalness?: number;
  /** 法线强度倍数 */
  bump?: number;
}

interface KindSpec {
  color: string;
  tile: number;
  roughness: number;
  metalness: number;
  bump: number;
}

const SPECS: Record<SurfaceKind, KindSpec> = {
  concrete: { color: '#9a9a96', tile: 3, roughness: 0.9, metalness: 0, bump: 1.2 },
  plaster: { color: '#d9d4c7', tile: 2, roughness: 0.92, metalness: 0, bump: 0.6 },
  tiles: { color: '#d8d8d2', tile: 2.4, roughness: 0.35, metalness: 0, bump: 1.6 },
  planks: { color: '#a0703c', tile: 2.4, roughness: 0.7, metalness: 0, bump: 1.4 },
  brick: { color: '#9c4a32', tile: 1.6, roughness: 0.88, metalness: 0, bump: 2 },
  metal: { color: '#8c939c', tile: 2, roughness: 0.45, metalness: 0.75, bump: 1 },
  carpet: { color: '#5a6478', tile: 1.5, roughness: 0.97, metalness: 0, bump: 0.8 },
  grass: { color: '#5f8f45', tile: 3, roughness: 0.95, metalness: 0, bump: 1.4 },
  asphalt: { color: '#4a4c50', tile: 3, roughness: 0.92, metalness: 0, bump: 1 },
  fabric: { color: '#7a6f8f', tile: 0.8, roughness: 0.95, metalness: 0, bump: 0.9 },
  stone: { color: '#8d877d', tile: 2.5, roughness: 0.85, metalness: 0, bump: 2.2 },
  plastic: { color: '#e0e0e0', tile: 2, roughness: 0.4, metalness: 0, bump: 0.25 },
  sand: { color: '#d6c08e', tile: 3, roughness: 0.95, metalness: 0, bump: 0.9 },
};

const isE2E = () => Boolean((window as unknown as { __E2E?: boolean }).__E2E);
const SIZE = () => (isE2E() ? 256 : 512);

// ------------------------------------------------------------ 可平铺噪声

function hash(x: number, y: number, seed: number): number {
  let h = (x * 374761393 + y * 668265263 + seed * 2147483647) | 0;
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967295;
}

/** 周期为 period 的值噪声（u、v ∈ [0,1)） */
function valueNoise(u: number, v: number, period: number, seed: number): number {
  const x = u * period;
  const y = v * period;
  const x0 = Math.floor(x);
  const y0 = Math.floor(y);
  const fx = x - x0;
  const fy = y - y0;
  const sx = fx * fx * (3 - 2 * fx);
  const sy = fy * fy * (3 - 2 * fy);
  const w = (i: number) => ((i % period) + period) % period;
  const a = hash(w(x0), w(y0), seed);
  const b = hash(w(x0 + 1), w(y0), seed);
  const c = hash(w(x0), w(y0 + 1), seed);
  const d = hash(w(x0 + 1), w(y0 + 1), seed);
  return a + (b - a) * sx + (c - a) * sy + (a - b - c + d) * sx * sy;
}

function fbm(u: number, v: number, base: number, octaves: number, seed: number): number {
  let sum = 0;
  let amp = 0.5;
  let norm = 0;
  let p = base;
  for (let i = 0; i < octaves; i++) {
    sum += valueNoise(u, v, p, seed + i * 17) * amp;
    norm += amp;
    amp *= 0.5;
    p *= 2;
  }
  return sum / norm;
}

// ------------------------------------------------------------ 各材质的高度/明暗图案

interface Sample {
  /** 高度 0~1 */
  h: number;
  /** 明暗倍数（约 0.6~1.3） */
  shade: number;
  /** 粗糙度偏移（-0.3~0.3） */
  rough: number;
  /** 0~1：混入第二颜色（缝隙、砂浆）的比例 */
  mix?: number;
}

type Pattern = (u: number, v: number) => Sample;

function grid(u: number, v: number, cols: number, rows: number, offsetOdd: number, gap: number) {
  const ry = v * rows;
  const row = Math.floor(ry);
  const rx = u * cols + (row % 2 ? offsetOdd : 0);
  const col = Math.floor(rx);
  const fx = rx - col;
  const fy = ry - row;
  const edge = Math.min(fx, 1 - fx, (fy * cols) / rows, ((1 - fy) * cols) / rows);
  const inGap = edge < gap;
  return { row, col: ((col % cols) + cols) % cols, fx, fy, edge, inGap };
}

const PATTERNS: Record<SurfaceKind, Pattern> = {
  concrete: (u, v) => {
    const n = fbm(u, v, 4, 5, 1);
    const pits = valueNoise(u, v, 64, 9) > 0.93 ? -0.3 : 0;
    return { h: n + pits, shade: 0.82 + n * 0.36, rough: (n - 0.5) * 0.2 };
  },
  plaster: (u, v) => {
    const n = fbm(u, v, 8, 4, 2);
    return { h: n, shade: 0.92 + n * 0.14, rough: (n - 0.5) * 0.1 };
  },
  tiles: (u, v) => {
    const g = grid(u, v, 4, 4, 0, 0.035);
    const tint = hash(g.col, g.row, 3);
    const n = fbm(u, v, 16, 3, 4);
    if (g.inGap) return { h: 0, shade: 0.75, rough: 0.35, mix: 1 };
    return { h: 0.8 + n * 0.05, shade: 0.93 + tint * 0.1 + n * 0.04, rough: -0.05 + tint * 0.05 };
  },
  planks: (u, v) => {
    const g = grid(u, v, 1, 6, 0, 0);
    const len = 3;
    const seg = Math.floor((u + hash(0, g.row, 5) * 0.7) * len);
    const tint = hash(seg, g.row, 6);
    const grain = fbm(u * 0.25 + tint, v * 6, 8, 4, 7);
    const seamY = Math.min(g.fy, 1 - g.fy) < 0.04;
    const seamX = Math.abs(((u + hash(0, g.row, 5) * 0.7) * len) % 1) < 0.012;
    if (seamY || seamX) return { h: 0.05, shade: 0.55, rough: 0.2 };
    const rings = Math.sin(grain * 40) * 0.5 + 0.5;
    return { h: 0.7 + grain * 0.2, shade: 0.78 + tint * 0.3 + rings * 0.08, rough: (grain - 0.5) * 0.2 };
  },
  brick: (u, v) => {
    const g = grid(u, v, 4, 8, 0.5, 0.05);
    const tint = hash(g.col, g.row, 8);
    const n = fbm(u, v, 16, 4, 9);
    if (g.inGap) return { h: 0.1 + n * 0.1, shade: 0.9, rough: 0.1, mix: 1 };
    return { h: 0.75 + n * 0.25, shade: 0.75 + tint * 0.35 + (n - 0.5) * 0.2, rough: (n - 0.5) * 0.2 };
  },
  metal: (u, v) => {
    const brushed = fbm(u * 0.05, v, 64, 3, 10);
    const g = grid(u, v, 2, 2, 0, 0.012);
    const rivet = (() => {
      const dx = Math.min(g.fx, 1 - g.fx);
      const dy = Math.min(g.fy, 1 - g.fy);
      return dx < 0.05 && dy < 0.05 && Math.hypot(dx - 0.03, dy - 0.03) < 0.015 ? 0.4 : 0;
    })();
    if (g.inGap) return { h: 0.1, shade: 0.6, rough: 0.2 };
    return { h: 0.6 + rivet + brushed * 0.05, shade: 0.9 + brushed * 0.15, rough: (brushed - 0.5) * 0.25 };
  },
  carpet: (u, v) => {
    const n = fbm(u, v, 64, 2, 11);
    const m = fbm(u, v, 6, 3, 12);
    return { h: n, shade: 0.85 + n * 0.15 + (m - 0.5) * 0.12, rough: 0 };
  },
  grass: (u, v) => {
    const n = fbm(u, v, 6, 4, 13);
    const blades = valueNoise(u, v, 128, 14);
    return { h: blades * 0.7 + n * 0.3, shade: 0.7 + n * 0.4 + (blades - 0.5) * 0.2, rough: 0, mix: n < 0.35 ? (0.35 - n) * 2 : 0 };
  },
  asphalt: (u, v) => {
    const n = fbm(u, v, 8, 4, 15);
    const speck = valueNoise(u, v, 160, 16);
    return { h: n * 0.5 + speck * 0.5, shade: 0.85 + (speck > 0.8 ? 0.3 : 0) + (n - 0.5) * 0.2, rough: 0 };
  },
  fabric: (u, v) => {
    const k = 48;
    const wx = Math.sin(u * k * Math.PI * 2) * 0.5 + 0.5;
    const wy = Math.sin(v * k * Math.PI * 2) * 0.5 + 0.5;
    const weave = (Math.floor(u * k) + Math.floor(v * k)) % 2 ? wx : wy;
    const n = fbm(u, v, 8, 3, 17);
    return { h: weave, shade: 0.88 + weave * 0.12 + (n - 0.5) * 0.1, rough: 0 };
  },
  stone: (u, v) => {
    // 简易 Voronoi 石块
    const cells = 5;
    let d1 = 9;
    let d2 = 9;
    let id = 0;
    const cx = Math.floor(u * cells);
    const cy = Math.floor(v * cells);
    for (let j = -1; j <= 1; j++) {
      for (let i = -1; i <= 1; i++) {
        const gx = cx + i;
        const gy = cy + j;
        const wx = ((gx % cells) + cells) % cells;
        const wy = ((gy % cells) + cells) % cells;
        const px = (gx + hash(wx, wy, 18)) / cells;
        const py = (gy + hash(wx, wy, 19)) / cells;
        const d = Math.hypot(u - px, v - py);
        if (d < d1) {
          d2 = d1;
          d1 = d;
          id = wx * 31 + wy;
        } else if (d < d2) d2 = d;
      }
    }
    const edge = (d2 - d1) * cells;
    const n = fbm(u, v, 16, 3, 20);
    if (edge < 0.08) return { h: edge * 3, shade: 0.7, rough: 0.1, mix: 1 };
    return { h: 0.6 + Math.min(edge, 0.4) + n * 0.2, shade: 0.8 + hash(id, 0, 21) * 0.3 + (n - 0.5) * 0.15, rough: (n - 0.5) * 0.2 };
  },
  plastic: (u, v) => {
    const n = fbm(u, v, 8, 2, 22);
    return { h: n * 0.2, shade: 0.97 + n * 0.05, rough: 0 };
  },
  sand: (u, v) => {
    const n = fbm(u, v, 4, 5, 23);
    const ripple = Math.sin((v + n * 0.2) * Math.PI * 2 * 10) * 0.5 + 0.5;
    const grain = valueNoise(u, v, 200, 24);
    return { h: ripple * 0.5 + grain * 0.3 + n * 0.2, shade: 0.88 + n * 0.15 + (grain - 0.5) * 0.1, rough: 0 };
  },
};

/** 缝隙/砂浆等第二颜色 */
function secondaryColor(kind: SurfaceKind, base: THREE.Color): THREE.Color {
  if (kind === 'brick' || kind === 'tiles' || kind === 'stone') return new THREE.Color('#bdb6a8').lerp(base, 0.15);
  if (kind === 'grass') return new THREE.Color('#7a6a48');
  return base.clone().multiplyScalar(0.6);
}

// ------------------------------------------------------------ 贴图生成与缓存

interface MapSet {
  color: THREE.CanvasTexture;
  normal: THREE.CanvasTexture;
  roughness: THREE.CanvasTexture;
}

const mapCache = new Map<string, MapSet>();
const materialCache = new Map<string, THREE.MeshStandardMaterial>();

function makeTexture(data: Uint8ClampedArray, size: number, srgb: boolean): THREE.CanvasTexture {
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = size;
  const ctx = canvas.getContext('2d')!;
  ctx.putImageData(new ImageData(data as Uint8ClampedArray<ArrayBuffer>, size, size), 0, 0);
  const tex = new THREE.CanvasTexture(canvas);
  tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
  tex.colorSpace = srgb ? THREE.SRGBColorSpace : THREE.NoColorSpace;
  tex.anisotropy = 8;
  return tex;
}

function generateMaps(kind: SurfaceKind, colorHex: string, baseRough: number): MapSet {
  const size = SIZE();
  const pattern = PATTERNS[kind];
  const base = new THREE.Color(colorHex);
  const second = secondaryColor(kind, base);
  const heights = new Float32Array(size * size);
  const color = new Uint8ClampedArray(size * size * 4);
  const rough = new Uint8ClampedArray(size * size * 4);
  const tmp = new THREE.Color();
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const i = y * size + x;
      const s = pattern(x / size, y / size);
      heights[i] = s.h;
      tmp.copy(base).lerp(second, Math.min(1, s.mix ?? 0)).multiplyScalar(s.shade);
      // 颜色在线性空间计算，写入 sRGB 画布
      tmp.convertLinearToSRGB();
      color[i * 4] = tmp.r * 255;
      color[i * 4 + 1] = tmp.g * 255;
      color[i * 4 + 2] = tmp.b * 255;
      color[i * 4 + 3] = 255;
      const r = THREE.MathUtils.clamp(baseRough + s.rough, 0.04, 1) * 255;
      rough[i * 4] = rough[i * 4 + 1] = rough[i * 4 + 2] = r;
      rough[i * 4 + 3] = 255;
    }
  }
  // 高度 → 法线（Sobel，环绕采样保证无缝）
  const normal = new Uint8ClampedArray(size * size * 4);
  const at = (x: number, y: number) => heights[((y + size) % size) * size + ((x + size) % size)];
  const strength = size / 64;
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const dx = (at(x + 1, y - 1) + 2 * at(x + 1, y) + at(x + 1, y + 1) - at(x - 1, y - 1) - 2 * at(x - 1, y) - at(x - 1, y + 1)) * strength;
      const dy = (at(x - 1, y + 1) + 2 * at(x, y + 1) + at(x + 1, y + 1) - at(x - 1, y - 1) - 2 * at(x, y - 1) - at(x + 1, y - 1)) * strength;
      const len = Math.hypot(dx, dy, 1);
      const i = (y * size + x) * 4;
      normal[i] = (-dx / len) * 127.5 + 127.5;
      normal[i + 1] = (dy / len) * 127.5 + 127.5;
      normal[i + 2] = (1 / len) * 127.5 + 127.5;
      normal[i + 3] = 255;
    }
  }
  return { color: makeTexture(color, size, true), normal: makeTexture(normal, size, false), roughness: makeTexture(rough, size, false) };
}

/**
 * 取一种程序化表面材质（按 类型+颜色+参数 缓存共享）。几何体需要用 applyWorldUV 生成「米」为单位的 UV。
 */
export function surfaceMaterial(kind: SurfaceKind, opts: SurfaceOptions = {}): THREE.MeshStandardMaterial {
  const spec = SPECS[kind] ?? SPECS.concrete;
  const colorHex = `#${new THREE.Color(opts.color ?? spec.color).getHexString()}`;
  const tile = opts.tileMeters ?? spec.tile;
  const roughness = opts.roughness ?? spec.roughness;
  const metalness = opts.metalness ?? spec.metalness;
  const bump = opts.bump ?? spec.bump;
  const key = `${kind}|${colorHex}|${tile}|${roughness}|${metalness}|${bump}`;
  const cached = materialCache.get(key);
  if (cached) return cached;

  const mapKey = `${kind}|${colorHex}|${roughness}`;
  let maps = mapCache.get(mapKey);
  if (!maps) {
    maps = generateMaps(kind, colorHex, roughness);
    mapCache.set(mapKey, maps);
  }
  const repeat = 1 / tile;
  const clone = (t: THREE.CanvasTexture) => {
    const c = t.clone();
    c.repeat.set(repeat, repeat);
    c.needsUpdate = true;
    return c;
  };
  const mat = new THREE.MeshStandardMaterial({
    map: clone(maps.color),
    normalMap: clone(maps.normal),
    normalScale: new THREE.Vector2(bump, bump),
    roughnessMap: clone(maps.roughness),
    roughness: 1,
    metalness,
  });
  mat.name = `surface:${kind}`;
  materialCache.set(key, mat);
  return mat;
}

/**
 * 把几何体的 UV 改为以米为单位的「盒式投影」：按每个顶点法线的主轴选择投影平面。
 * 物体不要再整体缩放（缩放会拉伸贴图）——直接用真实尺寸建几何体。
 */
export function applyWorldUV<T extends THREE.BufferGeometry>(geo: T): T {
  const pos = geo.getAttribute('position');
  if (!geo.getAttribute('normal')) geo.computeVertexNormals();
  const nor = geo.getAttribute('normal');
  const uv = new Float32Array(pos.count * 2);
  for (let i = 0; i < pos.count; i++) {
    const nx = Math.abs(nor.getX(i));
    const ny = Math.abs(nor.getY(i));
    const nz = Math.abs(nor.getZ(i));
    const x = pos.getX(i);
    const y = pos.getY(i);
    const z = pos.getZ(i);
    if (ny >= nx && ny >= nz) {
      uv[i * 2] = x;
      uv[i * 2 + 1] = z;
    } else if (nx >= nz) {
      uv[i * 2] = z * Math.sign(nor.getX(i) || 1);
      uv[i * 2 + 1] = y;
    } else {
      uv[i * 2] = -x * Math.sign(nor.getZ(i) || 1);
      uv[i * 2 + 1] = y;
    }
  }
  geo.setAttribute('uv', new THREE.BufferAttribute(uv, 2));
  return geo;
}

/** 带倒角的盒子（底部中心为原点），倒角能接住高光，比直角盒子真实得多 */
export function surfaceBox(size: [number, number, number], kind: SurfaceKind, opts: SurfaceOptions & { bevel?: number } = {}): THREE.Mesh {
  const [w, h, d] = size;
  const r = Math.min(opts.bevel ?? 0.04, w / 4, h / 4, d / 4);
  const geo = r > 0.005 ? new RoundedBoxGeometry(w, h, d, 2, r) : new THREE.BoxGeometry(w, h, d);
  geo.translate(0, h / 2, 0);
  const mesh = new THREE.Mesh(applyWorldUV(geo), surfaceMaterial(kind, opts));
  mesh.castShadow = true;
  mesh.receiveShadow = true;
  return mesh;
}

const KEYWORDS: [SurfaceKind, RegExp][] = [
  ['grass', /grass|lawn|turf|草|绿地|草坪/i],
  ['asphalt', /asphalt|road|street|parking|沥青|马路|道路|停车/i],
  ['sand', /sand|beach|desert|沙/i],
  ['carpet', /carpet|rug|地毯/i],
  ['tiles', /tile|bathroom|lobby|瓷砖|地砖|大堂|卫生间/i],
  ['planks', /wood|plank|crate|box|desk|table|shelf|floor-wood|木|箱|桌|柜|架/i],
  ['brick', /brick|砖/i],
  ['metal', /metal|steel|iron|pipe|rail|door-metal|robot|machine|container|金属|钢|铁|管|机/i],
  ['fabric', /fabric|sofa|cloth|partition|沙发|布|隔断/i],
  ['stone', /stone|rock|cliff|boulder|cobble|石|岩/i],
  ['plaster', /wall|ceiling|墙|天花/i],
  ['concrete', /concrete|pillar|column|floor|ground|platform|混凝土|柱|地面|平台/i],
];

/** 根据 id/名称/标签推测表面类型（关卡灰盒自动选材质用） */
export function guessSurface(...texts: (string | undefined)[]): SurfaceKind {
  const s = texts.filter(Boolean).join(' ');
  for (const [kind, re] of KEYWORDS) if (re.test(s)) return kind;
  return 'concrete';
}
