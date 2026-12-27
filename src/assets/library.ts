import fs from 'node:fs';
import path from 'node:path';
import { PATHS } from '../config';
import { formatPolyHaven, importPolyHaven, searchPolyHaven } from './polyhaven';

export interface AssetEntry {
  id: string;
  name: string;
  source: 'remote' | 'local';
  /** 远程资源下载地址 */
  url?: string;
  /** 本地资源相对 assets/library 的路径 */
  file?: string;
  license: string;
  tags: string[];
  description?: string;
  animations?: string[];
}

export interface ModelInfo {
  fileSizeKB: number;
  meshes: number;
  materials: number;
  animations: string[];
  /** 未计入节点变换的近似包围盒尺寸 [x, y, z] */
  approxSize?: [number, number, number];
  externalUris: string[];
}

const CATALOG_FILE = path.join(PATHS.assets, 'catalog.json');
export const LIBRARY_DIR = path.join(PATHS.assets, 'library');
const LIBRARY_INDEX = path.join(PATHS.assets, 'library-index.json');

export function loadAssets(): AssetEntry[] {
  const out: AssetEntry[] = [];
  if (fs.existsSync(CATALOG_FILE)) {
    const raw = JSON.parse(fs.readFileSync(CATALOG_FILE, 'utf8')) as { assets: Omit<AssetEntry, 'source'>[] };
    out.push(...raw.assets.map((a) => ({ ...a, source: 'remote' as const })));
  }
  if (fs.existsSync(LIBRARY_INDEX)) {
    out.push(...(JSON.parse(fs.readFileSync(LIBRARY_INDEX, 'utf8')) as AssetEntry[]));
  }
  return out;
}

export function searchAssets(query: string, limit = 8): AssetEntry[] {
  const all = loadAssets();
  const tokens = query.toLowerCase().split(/[\s,，、/]+/).filter(Boolean);
  if (!tokens.length) return all.slice(0, limit);
  const scored = all.map((a) => {
    const name = a.name.toLowerCase();
    const id = a.id.toLowerCase();
    const desc = (a.description ?? '').toLowerCase();
    const tags = a.tags.map((t) => t.toLowerCase());
    let score = 0;
    for (const t of tokens) {
      if (tags.includes(t)) score += 4;
      else if (tags.some((tag) => tag.includes(t) || (t.length > 1 && t.includes(tag) && tag.length > 1))) score += 2;
      if (name.includes(t)) score += 3;
      if (id.includes(t)) score += 2;
      if (desc.includes(t)) score += 1;
    }
    return { a, score };
  });
  return scored
    .filter((s) => s.score > 0)
    .sort((x, y) => y.score - x.score)
    .slice(0, limit)
    .map((s) => s.a);
}

export function formatAssets(list: AssetEntry[]): string {
  if (!list.length) return '没有找到匹配的资源。可以换个关键词（中英文均可），或者用程序化几何体实现。';
  return list
    .map((a) => {
      const anim = a.animations?.length ? `\n    动画：${a.animations.join(', ')}` : '';
      return `- ${a.id}｜${a.name}｜${a.source === 'local' ? '本地库' : '远程'}｜许可：${a.license}\n    ${a.description ?? ''}${anim}`;
    })
    .join('\n');
}

/** 给策划用的简短资源清单 */
export function assetSummary(max = 60): string {
  return loadAssets()
    .slice(0, max)
    .map((a) => `${a.id}（${a.name}）`)
    .join('、');
}

function readGltfJson(file: string): Record<string, any> {
  const buf = fs.readFileSync(file);
  if (file.toLowerCase().endsWith('.gltf')) return JSON.parse(buf.toString('utf8'));
  if (buf.toString('ascii', 0, 4) !== 'glTF') throw new Error('不是有效的 GLB 文件');
  const jsonLength = buf.readUInt32LE(12);
  return JSON.parse(buf.toString('utf8', 20, 20 + jsonLength));
}

export function inspectModel(file: string): ModelInfo {
  const json = readGltfJson(file);
  const info: ModelInfo = {
    fileSizeKB: Math.round(fs.statSync(file).size / 1024),
    meshes: json.meshes?.length ?? 0,
    materials: json.materials?.length ?? 0,
    animations: (json.animations ?? []).map((a: { name?: string }, i: number) => a.name || `animation_${i}`),
    externalUris: [],
  };
  const uris = [...(json.buffers ?? []), ...(json.images ?? [])]
    .map((x: { uri?: string }) => x.uri)
    .filter((u: string | undefined): u is string => !!u && !u.startsWith('data:'));
  info.externalUris = uris.map((u) => decodeURIComponent(u));

  const min = [Infinity, Infinity, Infinity];
  const max = [-Infinity, -Infinity, -Infinity];
  for (const mesh of json.meshes ?? []) {
    for (const prim of mesh.primitives ?? []) {
      const acc = json.accessors?.[prim.attributes?.POSITION];
      if (!acc?.min || !acc?.max) continue;
      for (let i = 0; i < 3; i++) {
        min[i] = Math.min(min[i], acc.min[i]);
        max[i] = Math.max(max[i], acc.max[i]);
      }
    }
  }
  // 骨骼模型的顶点坐标受骨骼/节点缩放影响，原始包围盒没有参考意义
  if (Number.isFinite(min[0]) && !json.skins?.length) {
    info.approxSize = [0, 1, 2].map((i) => Math.round((max[i] - min[i]) * 100) / 100) as [number, number, number];
  }
  return info;
}

function copyWithDependencies(src: string, dest: string) {
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.copyFileSync(src, dest);
  for (const uri of inspectModel(src).externalUris) {
    const from = path.resolve(path.dirname(src), uri);
    const to = path.resolve(path.dirname(dest), uri);
    if (!fs.existsSync(from)) continue;
    fs.mkdirSync(path.dirname(to), { recursive: true });
    fs.copyFileSync(from, to);
  }
}

/** 把资源库中的模型取到本地文件（远程下载 / 本地库复制，含外部依赖），返回文件路径 */
export async function fetchAssetFile(id: string, destDir: string): Promise<{ entry: AssetEntry; file: string }> {
  const entry = loadAssets().find((a) => a.id === id);
  if (!entry) throw new Error(`资源 ${id} 不存在`);
  if (entry.source === 'remote') {
    const fileName = decodeURIComponent(new URL(entry.url!).pathname.split('/').pop()!);
    const dest = path.join(destDir, fileName);
    if (!fs.existsSync(dest)) {
      const res = await fetch(entry.url!);
      if (!res.ok) throw new Error(`下载失败 ${res.status}：${entry.url}`);
      fs.mkdirSync(destDir, { recursive: true });
      fs.writeFileSync(dest, Buffer.from(await res.arrayBuffer()));
    }
    return { entry, file: dest };
  }
  const src = path.join(LIBRARY_DIR, entry.file!);
  const dest = path.join(destDir, path.basename(src));
  copyWithDependencies(src, dest);
  return { entry, file: dest };
}

export interface ImportResult {
  entry: AssetEntry;
  /** 游戏代码中使用的相对 URL */
  publicPath: string;
  info: ModelInfo;
}

export async function importAsset(gameDir: string, id: string): Promise<ImportResult> {
  const entry = loadAssets().find((a) => a.id === id);
  if (!entry) throw new Error(`资源 ${id} 不存在，请先用 search_assets 查找正确的 id`);
  const publicDir = path.join(gameDir, 'public');

  let rel: string;
  if (entry.source === 'remote') {
    const fileName = decodeURIComponent(new URL(entry.url!).pathname.split('/').pop()!);
    rel = path.posix.join('assets', entry.id, fileName);
    const dest = path.join(publicDir, rel);
    if (!fs.existsSync(dest)) {
      const res = await fetch(entry.url!);
      if (!res.ok) throw new Error(`下载失败 ${res.status}：${entry.url}`);
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.writeFileSync(dest, Buffer.from(await res.arrayBuffer()));
    }
  } else {
    const src = path.join(LIBRARY_DIR, entry.file!);
    rel = path.posix.join('assets', 'lib', entry.file!.split(path.sep).join('/'));
    copyWithDependencies(src, path.join(publicDir, rel));
  }

  const info = inspectModel(path.join(publicDir, rel));
  return { entry, publicPath: rel, info };
}

export function formatImport(r: ImportResult): string {
  const i = r.info;
  return [
    `已导入 ${r.entry.id} → public/${r.publicPath}`,
    `代码中加载：await loadModel('${r.publicPath}', { targetHeight: 1.8 })（路径不要以 / 开头）`,
    `文件 ${i.fileSizeKB}KB，网格 ${i.meshes}，材质 ${i.materials}`,
    `动画：${i.animations.length ? i.animations.join(', ') : '无'}`,
    i.approxSize ? `近似尺寸（未计节点缩放，仅供参考）：${i.approxSize.join(' × ')}` : '',
    `许可：${r.entry.license}`,
  ]
    .filter(Boolean)
    .join('\n');
}

/** 模型 + Poly Haven（CC0 HDRI 与 PBR 贴图）的综合搜索结果 */
export async function searchAllText(query: string, limit = 8): Promise<string> {
  const models = formatAssets(searchAssets(query, limit));
  const [tex, hdri] = await Promise.all([searchPolyHaven(query, 'texture', Math.min(limit, 5)), searchPolyHaven(query, 'hdri', 3)]);
  const ph = [...tex, ...hdri];
  return ph.length ? `${models}\n\nCC0 贴图与环境（Poly Haven）：\n${formatPolyHaven(ph)}` : models;
}

/** 导入模型或 Poly Haven 资源（ph:hdri/… / ph:tex/…），返回说明文字 */
export async function importAnyText(gameDir: string, id: string): Promise<string> {
  if (id.startsWith('ph:')) return importPolyHaven(gameDir, id);
  return formatImport(await importAsset(gameDir, id));
}

/** 扫描 assets/library 下的 .glb/.gltf（例如解压的 Kenney、Quaternius 资源包），生成本地索引 */
export function indexLibrary(): number {
  const entries: AssetEntry[] = [];
  const licenseCache = new Map<string, string>();

  const packLicense = (pack: string): string => {
    if (licenseCache.has(pack)) return licenseCache.get(pack)!;
    let license = '见资源包内许可证';
    const dir = path.join(LIBRARY_DIR, pack);
    if (fs.existsSync(dir) && fs.statSync(dir).isDirectory()) {
      const f = fs.readdirSync(dir).find((n) => /^licen[sc]e/i.test(n));
      if (f) {
        const text = fs.readFileSync(path.join(dir, f), 'utf8');
        if (/CC0|Creative Commons Zero|public domain/i.test(text)) license = 'CC0';
      }
    }
    licenseCache.set(pack, license);
    return license;
  };

  const walk = (dir: string) => {
    for (const d of fs.readdirSync(dir, { withFileTypes: true })) {
      const abs = path.join(dir, d.name);
      if (d.isDirectory()) walk(abs);
      else if (/\.(glb|gltf)$/i.test(d.name)) {
        const rel = path.relative(LIBRARY_DIR, abs);
        const parts = rel.split(path.sep);
        const base = d.name.replace(/\.(glb|gltf)$/i, '');
        const tags = [...new Set(rel.toLowerCase().replace(/\.(glb|gltf)$/, '').split(/[\\/_\-\s.()]+/).filter((t) => t.length > 1))];
        entries.push({
          id: `lib:${rel.split(path.sep).join('/')}`,
          name: base,
          source: 'local',
          file: rel,
          license: packLicense(parts[0]),
          tags,
          description: `本地资源包 ${parts[0]}`,
        });
      }
    }
  };
  if (fs.existsSync(LIBRARY_DIR)) walk(LIBRARY_DIR);
  fs.writeFileSync(LIBRARY_INDEX, JSON.stringify(entries, null, 2));
  return entries.length;
}
