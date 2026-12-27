import fs from 'node:fs';
import path from 'node:path';
import { build } from 'vite';
import { PATHS } from '../config';
import { serveStatic } from '../verify/server';
import { launchBrowser } from '../verify/verifier';
import { contactSheet } from './image';

const TEMPLATE = path.join(PATHS.root, 'templates', 'asset-preview');
const DIST = path.join(PATHS.runs, '.asset-preview-dist');

let building: Promise<void> | null = null;

function newestMtime(dir: string): number {
  let t = 0;
  for (const e of fs.readdirSync(dir, { withFileTypes: true, recursive: true })) {
    if (e.isFile()) t = Math.max(t, fs.statSync(path.join(e.parentPath, e.name)).mtimeMs);
  }
  return t;
}

async function ensureBuilt() {
  const stamp = path.join(DIST, '.stamp');
  const want = String(newestMtime(TEMPLATE));
  if (fs.existsSync(stamp) && fs.readFileSync(stamp, 'utf8') === want) return;
  building ??= (async () => {
    await build({
      root: TEMPLATE,
      configFile: false,
      base: '/',
      logLevel: 'silent',
      build: { outDir: DIST, emptyOutDir: true, target: 'es2022', chunkSizeWarningLimit: 5000, reportCompressedSize: false },
    });
    fs.writeFileSync(stamp, want);
  })().finally(() => (building = null));
  await building;
}

const VIEWS: [number, number][] = [
  [30, 20],
  [120, 15],
  [210, 20],
  [300, 35],
];

async function capture(query: string, files: Record<string, string>, views: [number, number][], size: number): Promise<Buffer[]> {
  await ensureBuilt();
  const server = await serveStatic(DIST, files);
  const browser = await launchBrowser();
  try {
    const page = await browser.newPage({ viewport: { width: size, height: size } });
    const errors: string[] = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await page.goto(`${server.url}?${query}`, { waitUntil: 'load' });
    await page.waitForFunction('window.__preview && (window.__preview.ready || window.__preview.error)', undefined, { timeout: 60000 });
    const err = (await page.evaluate('window.__preview.error')) as string | null;
    if (err || errors.length) throw new Error(`预览渲染失败：${err ?? errors.join('; ')}`);
    const shots: Buffer[] = [];
    for (const [az, el] of views) {
      await page.evaluate(`window.__preview.setView(${az}, ${el})`);
      shots.push(await page.screenshot());
    }
    return shots;
  } finally {
    await browser.close().catch(() => {});
    await server.close();
  }
}

/** 模型转台预览：4 个角度拼成一张 2×2 联系表 */
export async function renderModelTurntable(glbFile: string, outFile: string, cell = 512): Promise<string> {
  const shots = await capture('mode=model', { '/model.glb': glbFile }, VIEWS, cell);
  fs.mkdirSync(path.dirname(outFile), { recursive: true });
  fs.writeFileSync(outFile, await contactSheet(shots, 2, cell));
  return outFile;
}

/** 材质球预览：球体 + 平铺地面，检查贴图平铺、法线与粗糙度效果 */
export async function renderMaterialPreview(
  maps: { color: string; normal?: string; roughness?: string },
  outFile: string,
): Promise<string> {
  const files: Record<string, string> = { '/color.png': maps.color };
  if (maps.normal) files['/normal.png'] = maps.normal;
  if (maps.roughness) files['/roughness.png'] = maps.roughness;
  const [shot] = await capture('mode=material', files, [[25, 28]], 768);
  fs.mkdirSync(path.dirname(outFile), { recursive: true });
  fs.writeFileSync(outFile, shot);
  return outFile;
}
