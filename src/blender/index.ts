import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ROOT } from '../config';

export type BlenderScript = 'asset_fix' | 'layout' | 'bake' | 'render' | 'nukxon';

const SCRIPTS_DIR = path.join(ROOT, 'blender', 'scripts');
const CANDIDATES = [
  '/Applications/Blender.app/Contents/MacOS/Blender',
  'C:\\Program Files\\Blender Foundation\\Blender\\blender.exe',
  '/usr/bin/blender',
  '/snap/bin/blender',
];

let cachedPath: string | null | undefined;

/** Blender 可执行文件：BLENDER_PATH 优先，其次常见安装位置与 PATH */
export function blenderPath(): string | null {
  if (cachedPath !== undefined) return cachedPath;
  const env = process.env.BLENDER_PATH?.trim();
  if (env?.toLowerCase() === 'none') return (cachedPath = null);
  const found = [env, ...CANDIDATES].find((p) => p && fs.existsSync(p));
  if (found) return (cachedPath = found);
  try {
    const which = execFileSync(process.platform === 'win32' ? 'where' : 'which', ['blender'], { encoding: 'utf8' }).split('\n')[0].trim();
    return (cachedPath = which || null);
  } catch {
    return (cachedPath = null);
  }
}

export const blenderAvailable = () => blenderPath() !== null;

let cachedVersion: string | null | undefined;
export function blenderVersion(): string | null {
  if (cachedVersion !== undefined) return cachedVersion;
  const bin = blenderPath();
  if (!bin) return (cachedVersion = null);
  try {
    const out = execFileSync(bin, ['--version'], { encoding: 'utf8', timeout: 30_000 });
    return (cachedVersion = out.match(/Blender\s+([\d.]+)/)?.[1] ?? 'unknown');
  } catch {
    return (cachedVersion = null);
  }
}

export interface RunBlenderOptions {
  /** 使用出厂设置启动（不加载用户插件，结果可复现）；Nukxon 需要用户扩展，设为 false */
  factory?: boolean;
  timeoutMs?: number;
  log?: (line: string) => void;
}

/** 无界面运行 blender/scripts 下的脚本：参数与结果都通过 JSON 文件传递 */
export async function runBlender<T>(script: BlenderScript, args: Record<string, unknown>, opts: RunBlenderOptions = {}): Promise<T> {
  const bin = blenderPath();
  if (!bin) throw new Error('未找到 Blender（可设置 BLENDER_PATH）');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `blender-${script}-`));
  const argsFile = path.join(dir, 'args.json');
  const resultFile = path.join(dir, 'result.json');
  fs.writeFileSync(argsFile, JSON.stringify({ ...args, result: resultFile }));
  const cli = [
    '-b',
    ...(opts.factory === false ? [] : ['--factory-startup']),
    '--python-exit-code',
    '1',
    '--python',
    path.join(SCRIPTS_DIR, `${script}.py`),
    '--',
    argsFile,
  ];
  const tail: string[] = [];
  const code = await new Promise<number>((resolve, reject) => {
    const child = spawn(bin, cli, { stdio: ['ignore', 'pipe', 'pipe'] });
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`Blender ${script} 超时（${Math.round((opts.timeoutMs ?? 0) / 1000)}s）`));
    }, opts.timeoutMs ?? 20 * 60_000);
    const onData = (buf: Buffer) => {
      for (const line of buf.toString().split('\n')) {
        if (!line.trim()) continue;
        tail.push(line);
        if (tail.length > 40) tail.shift();
        if (opts.log && /error|warning|traceback|Fra:|Baking|Saved/i.test(line)) opts.log(line.trim().slice(0, 200));
      }
    };
    child.stdout.on('data', onData);
    child.stderr.on('data', onData);
    child.on('error', (e) => {
      clearTimeout(timer);
      reject(e);
    });
    child.on('close', (c) => {
      clearTimeout(timer);
      resolve(c ?? 1);
    });
  });
  try {
    if (code !== 0 || !fs.existsSync(resultFile)) {
      throw new Error(`Blender ${script} 失败（退出码 ${code}）：\n${tail.slice(-15).join('\n')}`);
    }
    return JSON.parse(fs.readFileSync(resultFile, 'utf8')) as T;
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
