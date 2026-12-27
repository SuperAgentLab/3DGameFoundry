import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { blenderPath, blenderVersion } from '../blender';
import { PATHS, roleModel, ROOT, SETTINGS, type Role } from '../config';
import type { ReplanTarget } from '../harness';
import type { DesignTarget } from '../harness/preproduction';
import type { Lane } from '../harness/types';
import { discoverSkills, listOrchestrators, type OrchestratorId } from '../orchestrator';
import { gameDir } from '../project/workspace';
import { providerSummary } from '../providers';
import { errorMessage, log } from '../util';
import { GameRuntime, RuntimeError } from './runtime';

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.glb': 'model/gltf-binary',
  '.gltf': 'model/gltf+json',
  '.md': 'text/markdown; charset=utf-8',
  '.wasm': 'application/wasm',
  '.mp3': 'audio/mpeg',
  '.ogg': 'audio/ogg',
  '.wav': 'audio/wav',
};

function sendSse(res: http.ServerResponse, event: string, data: unknown) {
  res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}

function json(res: http.ServerResponse, status: number, data: unknown) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(JSON.stringify(data));
}

async function readBody(req: http.IncomingMessage): Promise<any> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  const text = Buffer.concat(chunks).toString('utf8');
  if (!text) return {};
  try {
    return JSON.parse(text);
  } catch {
    throw new RuntimeError(400, '请求体不是合法的 JSON');
  }
}

function serveFile(res: http.ServerResponse, root: string, rel: string, fallbackIndex = false) {
  let file = path.resolve(root, decodeURIComponent(rel));
  if (!file.startsWith(path.resolve(root))) throw new RuntimeError(403, '禁止访问');
  if (fallbackIndex && (!fs.existsSync(file) || fs.statSync(file).isDirectory())) {
    const idx = path.join(file, 'index.html');
    file = fs.existsSync(idx) ? idx : path.join(root, 'index.html');
  }
  if (!fs.existsSync(file) || !fs.statSync(file).isFile()) throw new RuntimeError(404, '文件不存在');
  res.writeHead(200, { 'content-type': MIME[path.extname(file).toLowerCase()] ?? 'application/octet-stream', 'cache-control': 'no-cache' });
  fs.createReadStream(file).pipe(res);
}

function parseRunParams(b: any) {
  return {
    keepGoing: Boolean(b.keepGoing),
    critic: b.critic !== false,
    lanes: Array.isArray(b.lanes) && b.lanes.length ? (b.lanes.map(String) as Lane[]) : undefined,
    maxRounds: Number(b.maxRounds) > 0 ? Math.floor(Number(b.maxRounds)) : undefined,
    skills: Array.isArray(b.skills) ? b.skills.map(String).filter(Boolean) : undefined,
    orchestrator: typeof b.orchestrator === 'string' && b.orchestrator.trim() ? (b.orchestrator.trim() as OrchestratorId) : undefined,
  };
}

async function runtimeConfig() {
  const orchestrators = await Promise.all(
    listOrchestrators().map(async (o) => ({
      id: o.id,
      label: o.label,
      capabilities: o.capabilities,
      availability: await o.isAvailable(),
    })),
  );
  return {
    models: Object.fromEntries(
      (['planner', 'coder', 'critic'] as Role[]).map((r) => {
        try {
          const ref = roleModel(r);
          return [r, ref ? `${ref.provider}:${ref.model}` : null];
        } catch (e) {
          return [r, `错误：${errorMessage(e)}`];
        }
      }),
    ),
    providers: providerSummary(),
    blender: blenderPath() ? `Blender ${blenderVersion() ?? ''}` : null,
    nukxon: process.env.NUKXON_ADDON ? path.basename(process.env.NUKXON_ADDON) : null,
    orchestrator: SETTINGS.coderOrchestrator ?? 'auto',
    orchestrators,
    skills: discoverSkills().map((s) => ({ name: s.name, description: s.description })),
  };
}

/** 创建仅处理 REST + SSE API 的处理器（可供 UI 服务复用，也便于直接测试） */
export function createRuntimeApiHandler(runtime: GameRuntime) {
  let configPromise: Promise<unknown> | null = null;

  return async function handleApi(req: http.IncomingMessage, res: http.ServerResponse, url: URL): Promise<void> {
    const p = url.pathname;
    const m = (re: RegExp) => p.match(re);
    const method = req.method ?? 'GET';
    let r: RegExpMatchArray | null;

    if (p === '/api/config' && method === 'GET') {
      configPromise ??= runtimeConfig();
      return json(res, 200, await configPromise);
    }

    if (p === '/api/skills' && method === 'GET') {
      return json(
        res,
        200,
        discoverSkills().map((s) => ({
          name: s.name,
          description: s.description,
          references: s.references,
          scripts: s.scripts,
        })),
      );
    }

    if (p === '/api/orchestrators' && method === 'GET') {
      const list = await Promise.all(
        listOrchestrators().map(async (o) => ({
          id: o.id,
          label: o.label,
          capabilities: o.capabilities,
          availability: await o.isAvailable(),
        })),
      );
      return json(res, 200, list);
    }

    if (p === '/api/games' && method === 'GET') {
      return json(res, 200, runtime.listGameSummaries());
    }

    if (p === '/api/games' && method === 'POST') {
      const b = await readBody(req);
      const created = runtime.startCreate({
        text: String(b.text ?? ''),
        mode: b.mode === 'gdd' ? 'gdd' : 'idea',
        name: b.name ? String(b.name) : undefined,
        fileName: b.fileName ? String(b.fileName) : undefined,
        onlyPlan: b.onlyPlan !== false,
        ...parseRunParams(b),
      });
      return json(res, 200, { name: created.name });
    }

    if ((r = m(/^\/api\/games\/([^/]+)\/events$/))) {
      const name = decodeURIComponent(r[1]);
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
      res.write('retry: 2000\n\n');
      sendSse(res, 'hello', { job: runtime.getJob(name), lines: runtime.getLogLines(name, 800), telemetry: runtime.getTelemetry(name) });
      const unsub = runtime.events.subscribe(name, (event, data) => sendSse(res, event, data));
      req.on('close', unsub);
      return;
    }

    if (p === '/api/events') {
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
      res.write('retry: 2000\n\n');
      const unsub = runtime.events.subscribe('*', (event, data) => sendSse(res, event, data));
      req.on('close', unsub);
      return;
    }

    if ((r = m(/^\/api\/games\/([^/]+)$/)) && method === 'GET') {
      const name = decodeURIComponent(r[1]);
      return json(res, 200, runtime.getGameDetail(name));
    }

    if ((r = m(/^\/api\/games\/([^/]+)\/gallery$/)) && method === 'GET') {
      const name = decodeURIComponent(r[1]);
      if (!runtime.state.exists(name)) throw new RuntimeError(404, `游戏 ${name} 不存在`);
      return json(res, 200, runtime.artifacts.galleryOf(name));
    }

    if ((r = m(/^\/api\/games\/([^/]+)\/artifacts$/)) && method === 'GET') {
      const name = decodeURIComponent(r[1]);
      if (!runtime.state.exists(name)) throw new RuntimeError(404, `游戏 ${name} 不存在`);
      return json(res, 200, runtime.artifacts.listIndexed(name));
    }

    if ((r = m(/^\/api\/games\/([^/]+)\/telemetry$/)) && method === 'GET') {
      const name = decodeURIComponent(r[1]);
      if (!runtime.state.exists(name)) throw new RuntimeError(404, `游戏 ${name} 不存在`);
      return json(res, 200, runtime.getTelemetry(name));
    }

    if ((r = m(/^\/api\/games\/([^/]+)\/(\w+)$/)) && method === 'POST') {
      const name = decodeURIComponent(r[1]);
      const action = r[2];
      const b = await readBody(req);
      switch (action) {
        case 'run':
          runtime.startRun(name, parseRunParams(b));
          return json(res, 200, { ok: true });
        case 'stop':
          runtime.stop(name);
          return json(res, 200, { ok: true });
        case 'revise':
          runtime.startRevise(name, b.target as DesignTarget, String(b.feedback ?? ''), Boolean(b.cascade));
          return json(res, 200, { ok: true });
        case 'replan': {
          const targets = (Array.isArray(b.targets) && b.targets.length ? b.targets : ['all']).map(String) as ReplanTarget[];
          runtime.startReplan(name, targets);
          return json(res, 200, { ok: true });
        }
        case 'improve':
          runtime.startImprove(name, String(b.request ?? ''), parseRunParams(b));
          return json(res, 200, { ok: true });
        case 'redo':
          runtime.redo(name, Array.isArray(b.patterns) ? b.patterns.map(String) : []);
          return json(res, 200, { ok: true });
      }
    }

    if ((r = m(/^\/api\/games\/([^/]+)\/scenes\/([\w-]+)\/concept$/)) && method === 'POST') {
      const name = decodeURIComponent(r[1]);
      const sid = r[2];
      const b = await readBody(req);
      runtime.startSceneConcept(name, sid, {
        feedback: b.feedback ? String(b.feedback) : undefined,
        use: Number(b.use) || undefined,
      });
      return json(res, 200, { ok: true });
    }

    if ((r = m(/^\/api\/games\/([^/]+)\/design\/(\w+)$/)) && method === 'PUT') {
      const name = decodeURIComponent(r[1]);
      const target = r[2] as 'gdd' | 'assets' | 'scenes' | 'level' | 'tech';
      const b = await readBody(req);
      const issues = runtime.editDesign(name, target, String(b.content ?? ''));
      return json(res, 200, { ok: true, issues });
    }

    throw new RuntimeError(404, '接口不存在');
  };
}

/** 启动基于 GameRuntime 的本地控制面 HTTP + SSE 服务（含 Web UI） */
export async function startRuntimeServer(port: number, runtime = new GameRuntime()) {
  const { createServer: createVite } = await import('vite');
  const httpServer = http.createServer();
  const vite = await createVite({
    root: path.join(ROOT, 'ui'),
    configFile: false,
    appType: 'spa',
    cacheDir: path.join(ROOT, 'node_modules', '.vite', '_ui'),
    server: { middlewareMode: true, hmr: { server: httpServer } },
    logLevel: 'warn',
  });

  const handleApi = createRuntimeApiHandler(runtime);

  httpServer.on('request', async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://localhost');
    let r: RegExpMatchArray | null;
    try {
      if (url.pathname.startsWith('/api/')) return await handleApi(req, res, url);
      if ((r = url.pathname.match(/^\/files\/([^/]+)\/(.+)$/))) return serveFile(res, gameDir(decodeURIComponent(r[1])), r[2]);
      if ((r = url.pathname.match(/^\/runfiles\/([^/]+)\/(.+)$/))) return serveFile(res, path.join(PATHS.runs, decodeURIComponent(r[1])), r[2]);
      if ((r = url.pathname.match(/^\/play\/([^/]+)\/(.*)$/))) {
        const dir = gameDir(decodeURIComponent(r[1]));
        const dist = fs.existsSync(path.join(dir, 'dist', 'index.html')) ? path.join(dir, 'dist') : path.join(dir, 'release');
        return serveFile(res, dist, r[2] || 'index.html', true);
      }
      vite.middlewares(req, res);
    } catch (e) {
      const status = e instanceof RuntimeError ? e.status : 500;
      if (!res.headersSent) json(res, status, { error: errorMessage(e) });
      else res.end();
    }
  });

  runtime.state.startExternalWatcher();
  await new Promise<void>((resolve, reject) => {
    httpServer.once('error', reject);
    httpServer.listen(port, '127.0.0.1', () => resolve());
  });
  const url = `http://localhost:${port}`;
  log.ok(`可视化界面与统一控制面已启动：${url}`);
  log.info('按 Ctrl+C 退出（正在运行的制作任务会通过 AbortSignal 优雅停止）');
  if (process.platform === 'darwin' && !process.env.UI_NO_OPEN) spawn('open', [url], { stdio: 'ignore', detached: true }).unref();

  const shutdown = () => {
    runtime.dispose();
    httpServer.close();
    setTimeout(() => process.exit(0), 300);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
  return { httpServer, runtime };
}
