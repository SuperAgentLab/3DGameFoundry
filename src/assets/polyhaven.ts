import fs from 'node:fs';
import path from 'node:path';
import { PATHS } from '../config';
import { upsertManifest } from '../harness/manifest';

/**
 * Poly Haven（polyhaven.com）：全部 CC0 的 HDRI 与 PBR 贴图。
 * 索引缓存在 assets/polyhaven-index.json（`npm run assets -- sync` 更新）；文件按需下载 1k/2k 分辨率。
 */
export interface PolyHavenEntry {
  slug: string;
  kind: 'hdri' | 'texture';
  name: string;
  tags: string[];
  description: string;
  /** 贴图的真实尺寸（米） */
  meters?: number;
}

const API = 'https://api.polyhaven.com';
const UA = { 'User-Agent': 'game-agent/1.0 (asset pipeline)' };
export const POLYHAVEN_INDEX = path.join(PATHS.assets, 'polyhaven-index.json');

/** 常见中文素材词 → Poly Haven 英文标签 */
const ZH: [RegExp, string][] = [
  [/草/, 'grass'], [/苔/, 'moss'], [/石|岩/, 'rock stone'], [/鹅卵石|卵石/, 'cobblestone'], [/砖/, 'brick'], [/瓷砖|地砖/, 'tiles'],
  [/木|地板/, 'wood planks'], [/树皮/, 'bark'], [/沙/, 'sand'], [/泥|土/, 'dirt soil mud'], [/雪/, 'snow'], [/冰/, 'ice'],
  [/金属|钢|铁/, 'metal'], [/磨砂|拉丝/, 'brushed'], [/地面|地台|地坪|地表/, 'floor concrete'], [/仓储|仓库|厂房/, 'warehouse industrial'], [/锈/, 'rust'], [/混凝土|水泥/, 'concrete'], [/沥青|马路|公路|道路/, 'asphalt road'], [/石板|铺路|人行道/, 'paving'],
  [/布|织物/, 'fabric'], [/地毯/, 'carpet'], [/大理石/, 'marble'], [/墙/, 'wall'], [/屋顶|瓦/, 'roof'], [/灰泥|粉刷|抹灰/, 'plaster'],
  [/森林|树林/, 'forest'], [/夜|夜晚|夜景/, 'night'], [/日落|黄昏|傍晚/, 'sunset'], [/日出|清晨|黎明/, 'sunrise'], [/阴天|多云/, 'overcast cloudy'],
  [/城市|街道|都市/, 'urban city street'], [/室内|房间|大厅/, 'indoor'], [/天空|天空盒/, 'sky'], [/沙漠/, 'desert'], [/海|海滩/, 'beach sea'],
  [/山/, 'mountain'], [/田野|草原|郊外/, 'field meadow'], [/工厂|仓库/, 'industrial warehouse'], [/公园/, 'park'], [/湖|河/, 'lake river'],
];

export function translateQuery(q: string): string {
  q = q.replace(/(低|非|无|不)(金属|反光)[度感]?/g, ' ');
  const extra = ZH.filter(([re]) => re.test(q)).map(([, en]) => en);
  return [q, ...extra].join(' ');
}

export function loadPolyHaven(): PolyHavenEntry[] {
  return fs.existsSync(POLYHAVEN_INDEX) ? (JSON.parse(fs.readFileSync(POLYHAVEN_INDEX, 'utf8')) as PolyHavenEntry[]) : [];
}

async function getJson(url: string): Promise<any> {
  const res = await fetch(url, { headers: UA, signal: AbortSignal.timeout(30_000) });
  if (!res.ok) throw new Error(`Poly Haven 请求失败 ${res.status}：${url}`);
  return res.json();
}

/** 拉取 Poly Haven 的 HDRI 与贴图索引 */
export async function syncPolyHaven(): Promise<{ hdris: number; textures: number }> {
  const [hdris, textures] = await Promise.all([getJson(`${API}/assets?t=hdris`), getJson(`${API}/assets?t=textures`)]);
  const out: PolyHavenEntry[] = [];
  for (const [slug, v] of Object.entries<any>(hdris)) {
    const attrs = v.attributes ? Object.values<string>(v.attributes).filter((x) => typeof x === 'string') : [];
    const cats: string[] = Array.isArray(v.categories) ? v.categories : String(v.category ?? '').split('/').filter(Boolean);
    out.push({
      slug,
      kind: 'hdri',
      name: String(v.name ?? slug),
      tags: [...new Set([...(v.tags ?? []), ...cats, ...attrs].map((t: string) => t.toLowerCase()))],
      description: [cats.join(' / '), attrs.join('、')].filter(Boolean).join('；'),
    });
  }
  for (const [slug, v] of Object.entries<any>(textures)) {
    const dims = Array.isArray(v.dimensions) ? v.dimensions : [];
    out.push({
      slug,
      kind: 'texture',
      name: String(v.name ?? slug),
      tags: [...new Set([...(v.tags ?? []), ...(v.categories ?? [])].map((t: string) => t.toLowerCase()))],
      description: (v.categories ?? []).join(' / '),
      meters: dims[0] ? Math.round((dims[0] / 1000) * 100) / 100 : undefined,
    });
  }
  fs.mkdirSync(path.dirname(POLYHAVEN_INDEX), { recursive: true });
  fs.writeFileSync(POLYHAVEN_INDEX, JSON.stringify(out));
  return { hdris: out.filter((e) => e.kind === 'hdri').length, textures: out.filter((e) => e.kind === 'texture').length };
}

/** 资产匹配：先只按名字找（更准），找不到再加上描述 */
export async function matchPolyHaven(name: string, description: string, kind: PolyHavenEntry['kind']): Promise<PolyHavenEntry | undefined> {
  return (await searchPolyHaven(name, kind, 1))[0] ?? (await searchPolyHaven(`${name} ${description}`, kind, 1))[0];
}

/** 按关键词（中英文）搜索；索引不存在时先尝试同步一次 */
export async function searchPolyHaven(query: string, kind: PolyHavenEntry['kind'], limit = 5): Promise<PolyHavenEntry[]> {
  let all = loadPolyHaven();
  if (!all.length) {
    try {
      await syncPolyHaven();
      all = loadPolyHaven();
    } catch {
      return [];
    }
  }
  return rankPolyHaven(all.filter((e) => e.kind === kind), query, limit);
}

export function rankPolyHaven(list: PolyHavenEntry[], query: string, limit: number): PolyHavenEntry[] {
  const tokens = translateQuery(query).toLowerCase().split(/[\s,，、/;；()（）]+/).filter((t) => t.length > 1);
  if (!tokens.length) return [];
  return list
    .map((e) => {
      const name = e.name.toLowerCase();
      let score = 0;
      for (const t of tokens) {
        if (e.tags.includes(t)) score += 4;
        else if (e.tags.some((tag) => tag.includes(t))) score += 1;
        if (name.includes(t)) score += 3;
      }
      return { e, score };
    })
    .filter((s) => s.score >= 4)
    .sort((a, b) => b.score - a.score)
    .slice(0, limit)
    .map((s) => s.e);
}

async function download(url: string, dest: string) {
  if (fs.existsSync(dest) && fs.statSync(dest).size > 0) return;
  const res = await fetch(url, { headers: UA, signal: AbortSignal.timeout(120_000) });
  if (!res.ok) throw new Error(`下载失败 ${res.status}：${url}`);
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.writeFileSync(dest, Buffer.from(await res.arrayBuffer()));
}

/** 下载 HDRI（.hdr），返回文件路径 */
export async function downloadHdri(slug: string, destDir: string, res = '1k'): Promise<string> {
  const files = await getJson(`${API}/files/${slug}`);
  const url = files?.hdri?.[res]?.hdr?.url ?? files?.hdri?.['1k']?.hdr?.url;
  if (!url) throw new Error(`Poly Haven HDRI ${slug} 没有 ${res} 的 .hdr 文件`);
  const dest = path.join(destDir, `${slug}_${res}.hdr`);
  await download(url, dest);
  return dest;
}

/** 下载 PBR 贴图组（颜色、OpenGL 法线、粗糙度），返回文件路径 */
export async function downloadTexture(slug: string, destDir: string, res = '1k'): Promise<{ color: string; normal?: string; roughness?: string }> {
  const files = await getJson(`${API}/files/${slug}`);
  const pick = (key: string) => files?.[key]?.[res]?.jpg?.url ?? files?.[key]?.['1k']?.jpg?.url;
  const color = pick('Diffuse');
  if (!color) throw new Error(`Poly Haven 贴图 ${slug} 缺少颜色贴图`);
  const out: { color: string; normal?: string; roughness?: string } = { color: path.join(destDir, 'color.jpg') };
  await download(color, out.color);
  const normal = pick('nor_gl');
  if (normal) await download(normal, (out.normal = path.join(destDir, 'normal.jpg')));
  const rough = pick('Rough');
  if (rough) await download(rough, (out.roughness = path.join(destDir, 'roughness.jpg')));
  return out;
}

export const polyHavenUrl = (e: PolyHavenEntry) => `https://polyhaven.com/a/${e.slug}`;

/** 资源 id：ph:hdri/<slug> 或 ph:tex/<slug> */
export const polyHavenId = (e: PolyHavenEntry) => `ph:${e.kind === 'hdri' ? 'hdri' : 'tex'}/${e.slug}`;

export function formatPolyHaven(list: PolyHavenEntry[]): string {
  return list
    .map((e) => `- ${polyHavenId(e)}｜${e.name}｜${e.kind === 'hdri' ? 'HDRI 环境贴图' : `PBR 贴图${e.meters ? `（${e.meters} m 见方）` : ''}`}｜CC0\n    ${e.tags.slice(0, 10).join(', ')}`)
    .join('\n');
}

/** 导入到游戏：下载文件并写入资产清单，返回给程序员的用法说明 */
export async function importPolyHaven(gameDir: string, id: string, assetId?: string): Promise<string> {
  const m = /^ph:(hdri|tex)\/([\w-]+)$/.exec(id);
  if (!m) throw new Error(`Poly Haven 资源 id 格式应为 ph:hdri/<slug> 或 ph:tex/<slug>：${id}`);
  const kind = m[1] === 'hdri' ? 'hdri' : 'texture';
  const slug = m[2];
  const e = loadPolyHaven().find((x) => x.slug === slug && x.kind === kind);
  const name = e?.name ?? slug;
  const aid = assetId ?? `${kind === 'hdri' ? 'hdri' : 'tex'}-${slug.replace(/_/g, '-')}`;
  const dir = path.join(gameDir, 'public', 'assets', aid);
  const rel = (f: string) => path.relative(path.join(gameDir, 'public'), f).split(path.sep).join('/');
  const source = { provider: `polyhaven:${slug}`, license: 'CC0（Poly Haven）' };
  if (kind === 'hdri') {
    const file = await downloadHdri(slug, dir);
    upsertManifest(gameDir, {
      id: aid, name, category: 'skybox', kind: 'image', status: 'fallback', url: rel(file), source,
      description: `Poly Haven HDRI：${name}（${e?.description ?? ''}）`,
    });
    return `已导入 HDRI ${name} → 资产 id "${aid}"（public/${rel(file)}，CC0）
用法：关卡 environment.hdri 填 "${aid}" 时 buildLevel 自动加载；或代码中 await engine.loadEnvironmentMap(asset('${aid}')!.url!, { background: true })`;
  }
  const maps = await downloadTexture(slug, dir);
  upsertManifest(gameDir, {
    id: aid, name, category: 'texture', kind: 'texture', status: 'fallback',
    maps: { color: rel(maps.color), normal: maps.normal && rel(maps.normal), roughness: maps.roughness && rel(maps.roughness) },
    repeatMeters: e?.meters ?? 2,
    source,
    description: `Poly Haven PBR 贴图：${name}`,
  });
  return `已导入 PBR 贴图 ${name} → 资产 id "${aid}"（颜色/法线/粗糙度，${e?.meters ?? 2} m 一个平铺，CC0）
用法：await loadPBRMaterial('${aid}', [表面宽, 表面深], 后备颜色)；关卡物体/地面的 assetId 填 "${aid}" 时 buildLevel 自动使用`;
}
