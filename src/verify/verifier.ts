import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { Browser, Page } from 'playwright';
import { build } from 'vite';
import { ROOT, SETTINGS } from '../config';
import { errorMessage, truncate } from '../util';
import { serveStatic } from './server';
import type { Expectation, Scenario, ScenarioResult, Step, VerifyReport } from './types';
import { formatVisual, measureShot, visualIssues, type ShotMetrics } from './visual';

export interface VerifyOptions {
  scenarios: Scenario[];
  /** getState() 中必须存在的字段路径 */
  requiredStatePaths?: string[];
  /** 截图与日志输出目录 */
  outDir: string;
  /** 高画质效果图使用的测试参数（默认取第一个带参数的场景，通常含 skipMenu） */
  beautyQuery?: string;
}

const VIEWPORT = { width: 1280, height: 720 };
const MAX_LOG_ITEMS = 30;

export async function verifyGame(gameDir: string, opts: VerifyOptions): Promise<VerifyReport> {
  const started = Date.now();
  fs.mkdirSync(opts.outDir, { recursive: true });

  const report: VerifyReport = {
    ok: false,
    typecheck: await typecheck(gameDir),
    build: await buildGame(gameDir),
    runtime: {
      ok: false,
      ran: false,
      ready: false,
      blank: false,
      errors: [],
      warnings: [],
      failedRequests: [],
      missingStatePaths: [],
    },
    scenarios: [],
    screenshots: [],
    durationMs: 0,
  };

  if (report.build.ok) {
    await runInBrowser(path.join(gameDir, 'dist'), opts, report);
  }

  report.ok =
    report.typecheck.ok &&
    report.build.ok &&
    report.runtime.ok &&
    report.scenarios.every((s) => s.ok) &&
    (!SETTINGS.visualGate || !report.visual?.issues.length);
  report.durationMs = Date.now() - started;
  fs.writeFileSync(path.join(opts.outDir, 'report.json'), JSON.stringify(report, null, 2));
  return report;
}

function typecheck(gameDir: string): Promise<{ ok: boolean; output: string }> {
  const tsc = path.join(ROOT, 'node_modules', 'typescript', 'bin', 'tsc');
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [tsc, '--noEmit', '-p', path.join(gameDir, 'tsconfig.json'), '--pretty', 'false'], {
      cwd: gameDir,
    });
    let out = '';
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (out += d));
    child.on('error', (e) => resolve({ ok: false, output: `无法运行 tsc：${e.message}` }));
    child.on('close', (code) => {
      const lines = out.trim().split('\n').filter(Boolean);
      const shown = lines.slice(0, 40).join('\n') + (lines.length > 40 ? `\n…共 ${lines.length} 行` : '');
      resolve({ ok: code === 0, output: shown });
    });
  });
}

async function buildGame(gameDir: string): Promise<{ ok: boolean; output: string }> {
  try {
    await build({
      root: gameDir,
      configFile: false,
      base: './',
      logLevel: 'silent',
      build: {
        outDir: 'dist',
        emptyOutDir: true,
        target: 'es2022',
        chunkSizeWarningLimit: 5000,
        reportCompressedSize: false,
      },
    });
    return { ok: true, output: '' };
  } catch (e) {
    return { ok: false, output: truncate(errorMessage(e), 3000) };
  }
}

export async function launchBrowser(): Promise<Browser> {
  const { chromium } = await import('playwright');
  const args = ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'];
  const channel = process.env.BROWSER_CHANNEL;
  const attempts = channel ? [channel] : ['chrome', undefined];
  let lastError: unknown;
  for (const ch of attempts) {
    try {
      return await chromium.launch({ headless: true, args, ...(ch ? { channel: ch } : {}) });
    } catch (e) {
      lastError = e;
    }
  }
  throw new Error(
    `无法启动无头浏览器：${truncate(errorMessage(lastError), 500)}\n请安装 Google Chrome，或在游戏agent目录运行 npm run setup 下载 Chromium。`,
  );
}

function pushUnique(list: string[], item: string) {
  if (list.length < MAX_LOG_ITEMS && !list.includes(item)) list.push(item);
}

// 页面内脚本以字符串传入：tsx/esbuild 会给函数注入 __name 辅助函数，浏览器里不存在
const READY_EXPR = 'window.__game?.ready === true';

const READ_STATE_EXPR = `(() => {
  const g = window.__game;
  return g && typeof g.getState === 'function' ? JSON.parse(JSON.stringify(g.getState())) : null;
})()`;

const FPS_EXPR = `new Promise((resolve) => {
  let frames = 0;
  const t0 = performance.now();
  const tick = () => {
    frames++;
    const dt = performance.now() - t0;
    if (dt < 1500) requestAnimationFrame(tick);
    else resolve(Math.round((frames * 1000) / dt));
  };
  requestAnimationFrame(tick);
})`;

const blankStatsExpr = (b64: string) => `(async () => {
  const img = new Image();
  img.src = 'data:image/png;base64,${b64}';
  await img.decode();
  const canvas = document.createElement('canvas');
  canvas.width = 64;
  canvas.height = 36;
  const ctx = canvas.getContext('2d');
  ctx.drawImage(img, 0, 0, 64, 36);
  const d = ctx.getImageData(0, 0, 64, 36).data;
  let sum = 0, sum2 = 0;
  const colors = new Set();
  const n = d.length / 4;
  for (let i = 0; i < d.length; i += 4) {
    const l = 0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2];
    sum += l;
    sum2 += l * l;
    colors.add(((d[i] >> 4) << 8) | ((d[i + 1] >> 4) << 4) | (d[i + 2] >> 4));
  }
  const mean = sum / n;
  return { stddev: Math.sqrt(Math.max(0, sum2 / n - mean * mean)), colors: colors.size };
})()`;

async function waitReady(page: Page, url: string): Promise<boolean> {
  await page.goto(url, { waitUntil: 'load', timeout: 30000 });
  try {
    await page.waitForFunction(READY_EXPR, undefined, { timeout: SETTINGS.readyTimeoutMs });
    return true;
  } catch {
    return false;
  }
}

async function readState(page: Page): Promise<unknown> {
  return page.evaluate(READ_STATE_EXPR);
}

async function measureFps(page: Page): Promise<number> {
  return (await page.evaluate(FPS_EXPR)) as number;
}

const SHOT_STYLE_ID = '__verify_shot';
const UI_INFO_EXPR = `(() => {
  const vis = (el) => {
    const s = getComputedStyle(el);
    if (s.display === 'none' || s.visibility === 'hidden' || Number(s.opacity) < 0.05) return false;
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0 && r.right > 0 && r.bottom > 0 && r.left < innerWidth && r.top < innerHeight;
  };
  const ov = document.getElementById('overlay');
  const guides = [...document.querySelectorAll('[data-guide]')].filter((el) => vis(el) && (el.textContent || '').trim()).length;
  return { overlay: !!ov && vis(ov), guides };
})()`;
const HIDE_UI_EXPR = `(() => {
  const s = document.createElement('style');
  s.id = '${SHOT_STYLE_ID}';
  s.textContent = 'body > *:not(#app) { visibility: hidden !important; } #app > *:not(canvas) { visibility: hidden !important; }';
  document.head.append(s);
})()`;
const SHOW_UI_EXPR = `document.getElementById('${SHOT_STYLE_ID}')?.remove()`;

/** 截图（含界面，存盘）并测量画面指标（隐藏 HTML 界面后的纯 3D 画面） */
async function shootWithMetrics(page: Page, file: string, name: string, shots: ShotMetrics[]): Promise<Buffer> {
  const png = await page.screenshot({ path: file });
  try {
    const info = (await page.evaluate(UI_INFO_EXPR)) as { overlay: boolean; guides: number };
    await page.evaluate(HIDE_UI_EXPR);
    const scene = await page.screenshot();
    await page.evaluate(SHOW_UI_EXPR);
    shots.push({ name, file, ...(await measureShot(scene)), ...info });
  } catch {
    /* 指标只是辅助信息，失败不影响验证 */
  }
  return png;
}

/** 判断截图是否基本是纯色（黑屏/白屏/只有背景色） */
async function isBlank(page: Page, png: Buffer): Promise<boolean> {
  const stats = (await page.evaluate(blankStatsExpr(png.toString('base64')))) as { stddev: number; colors: number };
  return stats.colors <= 3 || stats.stddev < 2;
}

async function runSteps(page: Page, steps: Step[]) {
  const cx = VIEWPORT.width / 2;
  const cy = VIEWPORT.height / 2;
  for (const s of steps) {
    switch (s.type) {
      case 'key':
        await page.keyboard.down(s.key);
        await page.waitForTimeout(s.ms ?? 500);
        await page.keyboard.up(s.key);
        break;
      case 'keys':
        for (const k of s.keys) await page.keyboard.down(k);
        await page.waitForTimeout(s.ms ?? 500);
        for (const k of s.keys) await page.keyboard.up(k);
        break;
      case 'press':
        for (let i = 0; i < (s.times ?? 1); i++) {
          await page.keyboard.press(s.key, { delay: 60 });
          await page.waitForTimeout(120);
        }
        break;
      case 'wait':
        await page.waitForTimeout(s.ms);
        break;
      case 'click':
        await page.mouse.click(s.x ?? cx, s.y ?? cy);
        break;
      case 'mouseMove':
        await page.mouse.move(cx, cy);
        await page.mouse.move(cx + s.dx, cy + s.dy, { steps: s.steps ?? 10 });
        break;
      default:
        throw new Error(`未知步骤类型：${JSON.stringify(s)}`);
    }
  }
}

function getPath(obj: unknown, p: string): unknown {
  return p.split('.').reduce<unknown>((o, k) => (o == null ? undefined : (o as Record<string, unknown>)[k]), obj);
}

const fmt = (v: unknown) => (v === undefined ? 'undefined' : truncate(JSON.stringify(v), 120));

function checkExpectation(e: Expectation, before: unknown, after: unknown): { ok: boolean; line: string } {
  const a = getPath(after, e.path);
  const b = getPath(before, e.path);
  const num = (v: unknown) => (typeof v === 'number' ? v : Number.NaN);
  let ok: boolean;
  switch (e.op) {
    case 'exists': ok = a !== undefined && a !== null; break;
    case 'truthy': ok = Boolean(a); break;
    case 'falsy': ok = !a; break;
    case 'eq': ok = JSON.stringify(a) === JSON.stringify(e.value); break;
    case 'neq': ok = JSON.stringify(a) !== JSON.stringify(e.value); break;
    case 'gt': ok = num(a) > num(e.value); break;
    case 'gte': ok = num(a) >= num(e.value); break;
    case 'lt': ok = num(a) < num(e.value); break;
    case 'lte': ok = num(a) <= num(e.value); break;
    case 'changed': ok = a !== undefined && JSON.stringify(a) !== JSON.stringify(b); break;
    case 'unchanged': ok = JSON.stringify(a) === JSON.stringify(b); break;
    case 'increased': ok = num(a) > num(b); break;
    case 'decreased': ok = num(a) < num(b); break;
    default: ok = false;
  }
  const needsValue = ['eq', 'neq', 'gt', 'gte', 'lt', 'lte'].includes(e.op);
  const relative = ['changed', 'unchanged', 'increased', 'decreased'].includes(e.op);
  const detail = relative ? `${fmt(b)} → ${fmt(a)}` : `实际 ${fmt(a)}${needsValue ? `，期望 ${e.op} ${fmt(e.value)}` : ''}`;
  return { ok, line: `${ok ? '✔' : '✘'} ${e.path} ${e.op}（${detail}）` };
}

async function runInBrowser(distDir: string, opts: VerifyOptions, report: VerifyReport) {
  const rt = report.runtime;
  const server = await serveStatic(distDir);
  let browser: Browser | null = null;
  try {
    browser = await launchBrowser();
    const context = await browser.newContext({ viewport: VIEWPORT });
    await context.addInitScript('window.__E2E = true');
    const page = await context.newPage();
    const clean = (s: string) => s.split(server.url).join('/');
    page.on('console', (m) => {
      const t = m.type();
      const text = m.text();
      // 资源加载失败由 response/requestfailed 事件统一记录（带 URL）；GPU 驱动性能提示与游戏无关
      if (text.startsWith('Failed to load resource') || text.includes('GL Driver Message')) return;
      if (t === 'error') pushUnique(rt.errors, clean(text));
      else if (t === 'warning') pushUnique(rt.warnings, clean(text));
    });
    page.on('pageerror', (err) => {
      const stack = err.stack ? `\n${err.stack.split('\n').slice(1, 5).join('\n')}` : '';
      pushUnique(rt.errors, clean(`${err.message}${stack}`));
    });
    page.on('requestfailed', (r) => pushUnique(rt.failedRequests, clean(`${r.url()}（${r.failure()?.errorText ?? '失败'}）`)));
    page.on('response', (r) => {
      if (r.status() >= 400 && !r.url().endsWith('favicon.ico')) pushUnique(rt.failedRequests, clean(`${r.status()} ${r.url()}`));
    });

    rt.ran = true;
    rt.ready = await waitReady(page, server.url);
    if (!rt.ready) {
      pushUnique(rt.errors, `游戏在 ${SETTINGS.readyTimeoutMs / 1000} 秒内没有设置 window.__game.ready = true（初始化失败或卡住）`);
    }

    await page.waitForTimeout(1200);
    const shots: ShotMetrics[] = [];
    report.visual = { shots, issues: [] };
    const initialPath = path.join(opts.outDir, '00-initial.png');
    const png = await shootWithMetrics(page, initialPath, '初始画面', shots);
    report.screenshots.push(initialPath);
    rt.blank = await isBlank(page, png);

    if (rt.ready) {
      rt.fps = await measureFps(page);
      try {
        rt.initialState = await readState(page);
      } catch (e) {
        pushUnique(rt.errors, `getState() 抛出异常：${errorMessage(e)}`);
      }
      for (const p of opts.requiredStatePaths ?? []) {
        if (getPath(rt.initialState, p) === undefined) rt.missingStatePaths.push(p);
      }
    }

    rt.ok = rt.ready && !rt.blank && rt.errors.length === 0 && rt.failedRequests.length === 0 && rt.missingStatePaths.length === 0;

    if (rt.ready) {
      for (const [i, sc] of opts.scenarios.entries()) {
        report.scenarios.push(await runScenario(page, server.url, sc, i + 1, opts.outDir, report, shots));
      }
      // 场景执行期间产生的新错误也算失败
      rt.ok = rt.ok && rt.errors.length === 0 && rt.failedRequests.length === 0;
      report.visual.issues = visualIssues(shots);
      report.visual.beauty = await beautyShot(page, server.url, opts);
    }
  } catch (e) {
    pushUnique(rt.errors, `验证器异常：${errorMessage(e)}`);
    rt.ok = false;
  } finally {
    await browser?.close().catch(() => {});
    await server.close();
  }
}

async function runScenario(
  page: Page,
  url: string,
  sc: Scenario,
  index: number,
  outDir: string,
  report: VerifyReport,
  shots: ShotMetrics[],
): Promise<ScenarioResult> {
  const result: ScenarioResult = { name: sc.name, ok: false, details: [] };
  try {
    const query = sc.query?.trim().replace(/^\?/, '');
    if (!(await waitReady(page, query ? `${url}?${query}` : url))) {
      result.details.push('重新加载后游戏未就绪');
      return result;
    }
    await page.waitForTimeout(500);
    const before = await readState(page);
    await runSteps(page, sc.steps ?? []);
    await page.waitForTimeout(300);
    const after = await readState(page);
    const checks = (sc.expect ?? []).map((e) => checkExpectation(e, before, after));
    result.details.push(...checks.map((c) => c.line));
    result.ok = checks.every((c) => c.ok);
    const shot = path.join(outDir, `${String(index).padStart(2, '0')}-${sc.name.replace(/[^\w\u4e00-\u9fa5-]+/g, '_').slice(0, 40)}.png`);
    await shootWithMetrics(page, shot, sc.name, shots);
    result.screenshot = shot;
    report.screenshots.push(shot);
  } catch (e) {
    result.details.push(`场景执行异常：${errorMessage(e)}`);
  }
  return result;
}

/** 以 high 画质（后处理全开）重新打开游戏拍一张效果图，给视觉评审看最终观感 */
async function beautyShot(page: Page, url: string, opts: VerifyOptions): Promise<string | undefined> {
  const base = opts.beautyQuery ?? opts.scenarios.find((s) => s.query)?.query ?? '';
  const kept = base.split('&').filter((p) => p && !/^(quality|view)=/.test(p));
  const query = [...kept, 'quality=high'].join('&');
  try {
    if (!(await waitReady(page, `${url}?${query}`))) return undefined;
    await page.waitForTimeout(2500);
    const file = path.join(opts.outDir, 'beauty.png');
    await page.screenshot({ path: file });
    return file;
  } catch {
    return undefined;
  }
}

/** 生成给模型和人看的文字报告 */
export function formatReport(r: VerifyReport): string {
  const lines: string[] = [];
  lines.push(`验证结果：${r.ok ? '全部通过 ✅' : '未通过 ❌'}（用时 ${(r.durationMs / 1000).toFixed(1)}s）`);
  lines.push(`\n[类型检查] ${r.typecheck.ok ? '通过' : '失败'}`);
  if (!r.typecheck.ok) lines.push(r.typecheck.output);
  lines.push(`\n[构建] ${r.build.ok ? '通过' : '失败'}`);
  if (!r.build.ok) lines.push(r.build.output);

  const rt = r.runtime;
  if (rt.ran) {
    lines.push(`\n[运行] ${rt.ok ? '通过' : '失败'}  ready=${rt.ready}  fps≈${rt.fps ?? '-'}（软件渲染，仅供参考）`);
    if (rt.blank) lines.push('- 画面几乎是纯色（黑屏/白屏或什么都没渲染出来）');
    if (rt.errors.length) lines.push('- 控制台错误：', ...rt.errors.map((e) => `  • ${e}`));
    if (rt.failedRequests.length) lines.push('- 加载失败的资源：', ...rt.failedRequests.map((e) => `  • ${e}`));
    if (rt.missingStatePaths.length) lines.push(`- getState() 缺少约定字段：${rt.missingStatePaths.join(', ')}`);
    if (rt.warnings.length) lines.push('- 控制台警告（不影响通过）：', ...rt.warnings.slice(0, 8).map((e) => `  • ${truncate(e, 200)}`));
    if (rt.initialState !== undefined) lines.push(`- 初始状态：${truncate(JSON.stringify(rt.initialState), 600)}`);
  }

  if (r.scenarios.length) {
    lines.push(`\n[自动化场景] ${r.scenarios.filter((s) => s.ok).length}/${r.scenarios.length} 通过`);
    for (const s of r.scenarios) {
      lines.push(`${s.ok ? '✔' : '✘'} ${s.name}`);
      for (const d of s.details) lines.push(`    ${d}`);
    }
  }

  const v = r.visual;
  if (v?.shots.length) {
    const gate = SETTINGS.visualGate && v.issues.length;
    lines.push(`\n[画面] ${v.issues.length ? (gate ? '失败' : '有问题（VISUAL_GATE=0，不拦截）') : '通过'}`);
    if (v.issues.length) lines.push(...v.issues.map((i) => `- ${i}`), '  修复方向：调整相机距离/高度避免贴墙，给场景加物体与地标，用 engine/Materials.ts 的程序化材质代替纯色，检查灯光与曝光。');
    lines.push(formatVisual(v));
    const maxGuides = Math.max(...v.shots.filter((s) => !s.overlay).map((s) => s.guides), 0);
    if (maxGuides === 0) lines.push('- 所有游玩截图里都没有可见的引导元素（名字标签/目标标记/区域名）：请使用 engine/Guide.ts');
  }
  return lines.join('\n');
}
