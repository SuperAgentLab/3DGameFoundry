import fs from 'node:fs';
import path from 'node:path';
import { PATHS } from '../config';
import { readHistory, readSegments, sceneFiles } from '../harness/sceneart';
import { gameDir, loadState, type GameState } from '../project/workspace';
import type { ArtifactSummary, EventBus } from './event-bus';

const IMAGE = /\.(png|jpe?g|webp)$/i;
const RUN_DIR = /^\d{8}-\d{6}-(verify|code\.|qa\.)/;

export interface GalleryImage {
  url: string;
  name: string;
  mtime: number;
}

export interface GalleryGroup {
  id: string;
  title: string;
  kind: 'asset' | 'scene' | 'code' | 'preview';
  images: GalleryImage[];
}

function readText(file: string): string | null {
  return fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null;
}

function listImages(dir: string, urlBase: string, recursive = false): GalleryImage[] {
  if (!fs.existsSync(dir)) return [];
  const out: GalleryImage[] = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const abs = path.join(dir, e.name);
    if (e.isDirectory() && recursive) out.push(...listImages(abs, `${urlBase}/${encodeURIComponent(e.name)}`, true));
    else if (e.isFile() && IMAGE.test(e.name)) {
      out.push({ url: `${urlBase}/${encodeURIComponent(e.name)}`, name: e.name, mtime: fs.statSync(abs).mtimeMs });
    }
  }
  return out.sort((a, b) => a.mtime - b.mtime);
}

/**
 * 统一产物存储：集中管理设计文档、美术中间产物、截图画廊、发布包以及任务产出的结构化索引（.agent/artifacts.json）。
 */
export class ArtifactStore {
  constructor(private readonly events?: EventBus) {}

  private indexFile(name: string): string {
    return path.join(gameDir(name), '.agent', 'artifacts.json');
  }

  listIndexed(name: string): ArtifactSummary[] {
    const file = this.indexFile(name);
    if (!fs.existsSync(file)) return [];
    try {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
      return Array.isArray(parsed) ? (parsed as ArtifactSummary[]) : [];
    } catch {
      return [];
    }
  }

  register(name: string, input: { kind: ArtifactSummary['kind']; filePath: string; taskId?: string; label?: string }): ArtifactSummary {
    const dir = gameDir(name);
    const rel = path.isAbsolute(input.filePath) ? path.relative(dir, input.filePath) : input.filePath;
    const normalized = rel.split(path.sep).join('/');
    const abs = path.isAbsolute(input.filePath) ? input.filePath : path.join(dir, input.filePath);
    const size = fs.existsSync(abs) && fs.statSync(abs).isFile() ? fs.statSync(abs).size : undefined;
    const record: ArtifactSummary = {
      id: `${input.taskId ?? input.kind}:${normalized}`,
      kind: input.kind,
      path: normalized,
      taskId: input.taskId,
      label: input.label,
      createdAt: new Date().toISOString(),
      size,
    };

    const existing = this.listIndexed(name).filter((a) => a.id !== record.id);
    existing.push(record);
    const file = this.indexFile(name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(existing, null, 2));
    this.events?.emit(name, 'artifact', record);
    return record;
  }

  docsOf(name: string) {
    const dir = gameDir(name);
    const d = path.join(dir, 'design');
    return {
      gdd: readText(path.join(d, 'GDD.md')),
      source: readText(path.join(d, 'SOURCE.md')),
      art: readText(path.join(d, 'ART_BIBLE.md')),
      assets: readText(path.join(d, 'ASSET_LIST.md')),
      scenes: readText(path.join(d, 'SCENES.md')),
      level: readText(path.join(d, 'LEVEL.md')),
      tech: readText(path.join(d, 'TECH_DESIGN.md')),
      production: readText(path.join(dir, 'PRODUCTION.md')),
      qa: readText(path.join(dir, 'QA-REPORT.md')),
      credits: readText(path.join(dir, 'CREDITS.md')),
    };
  }

  /** 每个场景的美术中间产物：概念图版本、白模参考、分割结果、前景裁剪、背景层与天空盒 */
  sceneArtOf(name: string, state: GameState) {
    const dir = gameDir(name);
    const url = (abs: string) => {
      if (!fs.existsSync(abs)) return null;
      const rel = path.relative(dir, abs).split(path.sep).map(encodeURIComponent).join('/');
      return `/files/${encodeURIComponent(name)}/${rel}?t=${Math.round(fs.statSync(abs).mtimeMs)}`;
    };
    return (state.design.scenes ?? []).map((sc) => {
      const f = sceneFiles(dir, sc.id);
      const history = readHistory(dir, sc.id);
      const seg = readSegments(dir, sc.id);
      return {
        id: sc.id,
        concept: url(f.concept),
        current: history.current,
        versions: history.versions.map((v) => ({ ...v, url: url(f.version(v.v)) })),
        graybox: url(f.graybox),
        grayboxPlan: url(f.grayboxPlan),
        overlay: url(f.overlay),
        segments: seg,
        crops: sc.foreground.map((o) => ({
          id: o.id,
          name: o.name,
          assetId: o.assetId,
          url: url(f.crop(o.id)),
          found: seg?.objects.find((x) => x.id === o.id)?.found ?? null,
        })),
        background: url(f.backgroundUp) ?? url(f.background),
        backdrop: url(f.backdrop),
      };
    });
  }

  galleryOf(name: string): GalleryGroup[] {
    const s = loadState(name);
    const groups: GalleryGroup[] = [];
    const artSrc = path.join(gameDir(name), 'art-src');
    const sceneName = (id: string) => s.design.scenes?.find((x) => `scene-${x.id}` === id)?.name;
    const assetName = (id: string) =>
      id === '_styleframe'
        ? '主视觉风格帧'
        : id === 'level'
          ? '关卡场景'
          : sceneName(id)
            ? `场景「${sceneName(id)}」`
            : (s.design.assets?.find((a) => a.id === id)?.name ?? id);
    if (fs.existsSync(artSrc)) {
      const levelDir = path.join(artSrc, 'level');
      const levelBase = `/files/${encodeURIComponent(name)}/art-src/level`;
      for (const [sub, title] of [
        ['renders', 'Blender 渲染（俯视图 / 预览机位 / 全景）'],
        ['vr', 'VR 漫游'],
        ['ao', 'AO 烘焙贴图'],
      ]) {
        const images = listImages(path.join(levelDir, sub), `${levelBase}/${sub}`, true);
        if (images.length) groups.push({ id: `level/${sub}`, title, kind: 'scene', images });
      }
      for (const id of fs.readdirSync(artSrc).sort()) {
        if (id === 'level') continue;
        const images = listImages(path.join(artSrc, id), `/files/${encodeURIComponent(name)}/art-src/${encodeURIComponent(id)}`, true);
        if (images.length) groups.push({ id, title: assetName(id), kind: sceneName(id) ? 'scene' : 'asset', images });
      }
    }
    const runs = path.join(PATHS.runs, name);
    if (fs.existsSync(runs)) {
      const dirs = fs
        .readdirSync(runs, { withFileTypes: true })
        .filter((e) => e.isDirectory() && RUN_DIR.test(e.name))
        .map((e) => e.name)
        .sort();
      for (const d of dirs.slice(-30)) {
        const images = listImages(path.join(runs, d), `/runfiles/${encodeURIComponent(name)}/${encodeURIComponent(d)}`, true);
        const task = d.replace(/^\d{8}-\d{6}-/, '');
        if (images.length) groups.push({ id: d, title: `${task} · ${d.slice(0, 15)}`, kind: 'code', images });
      }
    }
    return groups;
  }

  coverOf(name: string): string | null {
    const candidates = [
      ['art-src/level/renders', 'VP_'],
      ['art-src/_styleframe', ''],
    ];
    for (const [rel, prefix] of candidates) {
      const dir = path.join(gameDir(name), rel);
      if (!fs.existsSync(dir)) continue;
      const f = fs.readdirSync(dir).find((x) => IMAGE.test(x) && x.startsWith(prefix) && !x.includes('.v'));
      if (f) return `/files/${encodeURIComponent(name)}/${rel}/${encodeURIComponent(f)}`;
    }
    const runs = path.join(PATHS.runs, name);
    if (fs.existsSync(runs)) {
      const last = fs.readdirSync(runs).filter((d) => RUN_DIR.test(d)).sort().pop();
      if (last) {
        const imgs = listImages(path.join(runs, last), `/runfiles/${encodeURIComponent(name)}/${encodeURIComponent(last)}`, true);
        const img = imgs.find((i) => i.name.startsWith('00-')) ?? imgs.pop();
        if (img) return img.url;
      }
    }
    return null;
  }
}
