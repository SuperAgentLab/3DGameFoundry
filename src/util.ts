import { AsyncLocalStorage } from 'node:async_hooks';

const tty = process.stdout.isTTY;
const paint = (code: number) => (s: string) => (tty ? `\x1b[${code}m${s}\x1b[0m` : s);

// eslint-disable-next-line no-control-regex
const ANSI_RE = /\x1b\[[0-9;]*m/g;
export const stripAnsi = (s: string) => s.replace(ANSI_RE, '');

export type LogLevel = 'step' | 'info' | 'dim' | 'ok' | 'warn' | 'err';
export type LogSink = (line: string, level: LogLevel) => void;

const logSinkStorage = new AsyncLocalStorage<LogSink>();

/** 在异步上下文中捕获当前任务的全部 log 输出（进程内运行任务时替代子进程 stdout 管道） */
export function runWithLogSink<T>(sink: LogSink, fn: () => Promise<T>): Promise<T> {
  return logSinkStorage.run(sink, fn);
}

function emitLog(level: LogLevel, raw: string, rendered: string, isErr = false) {
  const sink = logSinkStorage.getStore();
  if (sink) {
    for (const line of stripAnsi(raw).split(/\r?\n/)) sink(line, level);
  }
  if (isErr) console.error(rendered);
  else console.log(rendered);
}

export const color = {
  gray: paint(90),
  red: paint(31),
  green: paint(32),
  yellow: paint(33),
  cyan: paint(36),
  bold: paint(1),
};

export const log = {
  step: (s: string) => emitLog('step', `▶ ${s}`, color.bold(color.cyan(`\n▶ ${s}`))),
  info: (s: string) => emitLog('info', s, s),
  dim: (s: string) => emitLog('dim', s, color.gray(s)),
  ok: (s: string) => emitLog('ok', `✔ ${s}`, color.green(`✔ ${s}`)),
  warn: (s: string) => emitLog('warn', `⚠ ${s}`, color.yellow(`⚠ ${s}`)),
  err: (s: string) => emitLog('err', `✘ ${s}`, color.red(`✘ ${s}`), true),
};

export function truncate(s: string, max: number): string {
  if (s.length <= max) return s;
  const head = Math.floor(max * 0.7);
  const tail = max - head;
  return `${s.slice(0, head)}\n…（省略 ${s.length - max} 字符）…\n${s.slice(-tail)}`;
}

export function indent(s: string, prefix = '    '): string {
  return s
    .split('\n')
    .map((l) => prefix + l)
    .join('\n');
}

export function errorMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

export function timestamp(): string {
  const d = new Date();
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

/** 从模型输出中提取 JSON：优先取最后一个 ```json 代码块，否则取首个 { 到最后一个 }。 */
/** 按行扫描 Markdown 围栏代码块（任意语言标签都能正确配对） */
function fencedBlocks(text: string): { lang: string; body: string }[] {
  const out: { lang: string; body: string }[] = [];
  let open: { fence: string; lang: string; lines: string[] } | null = null;
  for (const line of text.split('\n')) {
    const m = line.match(/^\s*(`{3,}|~{3,})\s*([\w-]*)/);
    if (!open) {
      if (m) open = { fence: m[1], lang: m[2].toLowerCase(), lines: [] };
    } else if (m && m[1][0] === open.fence[0] && m[1].length >= open.fence.length && !m[2]) {
      out.push({ lang: open.lang, body: open.lines.join('\n') });
      open = null;
    } else open.lines.push(line);
  }
  if (open) out.push({ lang: open.lang, body: open.lines.join('\n') });
  return out;
}

/** 去掉 // 注释与尾逗号（模型常照抄示例里的注释） */
function relaxJson(s: string): string {
  let out = '';
  let inStr = false;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (inStr) {
      out += c;
      if (c === '\\') out += s[++i] ?? '';
      else if (c === '"') inStr = false;
    } else if (c === '"') {
      inStr = true;
      out += c;
    } else if (c === '/' && s[i + 1] === '/') {
      while (i < s.length && s[i] !== '\n') i++;
      out += '\n';
    } else out += c;
  }
  return out.replace(/,(\s*[}\]])/g, '$1');
}

/** 从第一个 { 开始做括号配对，截出完整的 JSON 对象 */
function balancedObject(s: string, from: number): string | null {
  let depth = 0;
  let inStr = false;
  for (let i = from; i < s.length; i++) {
    const c = s[i];
    if (inStr) {
      if (c === '\\') i++;
      else if (c === '"') inStr = false;
    } else if (c === '"') inStr = true;
    else if (c === '{') depth++;
    else if (c === '}' && --depth === 0) return s.slice(from, i + 1);
  }
  return null;
}

export function extractJson<T = unknown>(text: string): T {
  const blocks = fencedBlocks(text);
  const candidates = [
    ...blocks.filter((b) => b.lang === 'json').reverse(),
    ...blocks.filter((b) => b.lang !== 'json' && /^\s*[{[]/.test(b.body)).reverse(),
  ].map((b) => b.body);
  const first = text.indexOf('{');
  if (first >= 0) {
    const obj = balancedObject(text, first);
    if (obj) candidates.push(obj);
  }
  for (const c of candidates) {
    for (const v of [c, relaxJson(c)]) {
      try {
        return JSON.parse(v) as T;
      } catch {
        // 尝试下一个候选
      }
    }
  }
  throw new Error(`无法从模型输出中解析 JSON：\n${truncate(text, 800)}`);
}

export function slugify(s: string): string {
  return s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40);
}
