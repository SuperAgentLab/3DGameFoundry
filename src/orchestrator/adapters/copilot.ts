import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { coderSystemPrompt } from '../../agent/prompts';
import { PATHS } from '../../config';
import type { ChatResponse, ContentPart } from '../../llm/types';
import { errorMessage, indent, log, truncate } from '../../util';
import { formatSkillsPrompt } from '../skills';
import {
  AbortError,
  throwIfAborted,
  type HarnessEvent,
  type HarnessSession,
  type HarnessSessionOptions,
  type HarnessTextRequest,
  type IOrchestrator,
  type McpServerConfig,
  type OrchestratorAvailability,
  type OrchestratorCapabilities,
} from '../types';

const CAPABILITIES: OrchestratorCapabilities = {
  codingSession: true,
  textChat: true,
  vision: true,
  skills: true,
  mcp: true,
  streaming: true,
  abort: true,
};

const EXT: Record<string, string> = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp', 'image/gif': 'gif' };
const MAX_ARG_PROMPT = 3500;
const STDIN_PROMPT_MARKER = '请严格按照标准输入（stdin）提供的完整指令与上下文执行并回复。';

/** 最小化声明 @github/copilot-sdk 形状，保证未安装该可选依赖时也能通过严格类型检查 */
interface CopilotSdkModule {
  CopilotClient: new (opts?: Record<string, unknown>) => CopilotSdkClient;
  approveAll?: unknown;
}

interface CopilotSdkSession {
  sessionId?: string;
  on?(handler: (event: Record<string, unknown>) => void): (() => void) | void;
  sendAndWait(req: { prompt: string; attachments?: { type: 'file'; path: string }[] }, timeoutMs?: number): Promise<Record<string, unknown> | null | undefined>;
  abort?(): Promise<void>;
  destroy?(): Promise<void>;
  disconnect?(): Promise<void>;
}

interface CopilotSdkClient {
  start(): Promise<void>;
  stop(): Promise<unknown>;
  createSession(config: Record<string, unknown>): Promise<CopilotSdkSession>;
}

export function copilotToken(): string | undefined {
  return (process.env.COPILOT_GITHUB_TOKEN || process.env.GH_TOKEN || process.env.GITHUB_TOKEN || '').trim() || undefined;
}

export function copilotCliPath(): string {
  return process.env.COPILOT_CLI_PATH?.trim() || 'copilot';
}

export function detectCopilotCli(): { ok: boolean; path?: string; version?: string } {
  const bin = copilotCliPath();
  try {
    const out = execFileSync(bin, ['--version'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 8000 }).trim();
    return { ok: true, path: bin, version: out.split(/\r?\n/)[0] };
  } catch {
    return { ok: false };
  }
}

export async function loadCopilotSdk(): Promise<CopilotSdkModule | null> {
  if (process.env.COPILOT_TRANSPORT?.trim().toLowerCase() === 'cli') return null;
  try {
    const modName = '@github/copilot-sdk';
    return (await import(modName)) as CopilotSdkModule;
  } catch {
    return null;
  }
}

export async function copilotAvailability(): Promise<OrchestratorAvailability> {
  const sdk = await loadCopilotSdk();
  const cli = detectCopilotCli();
  const hasToken = Boolean(copilotToken());
  if (sdk && cli.ok) {
    return { ok: true, detail: `@github/copilot-sdk + ${cli.version ?? cli.path}${hasToken ? '（已配置 Token）' : '（使用本机登录态）'}` };
  }
  if (cli.ok) {
    return { ok: true, detail: `本机 Copilot CLI（${cli.version ?? cli.path}）${hasToken ? '，已配置 Token' : '，使用本机登录态'}` };
  }
  if (sdk) {
    return { ok: true, detail: `@github/copilot-sdk 已安装${hasToken ? '（已配置 Token）' : ''}` };
  }
  return { ok: false, detail: '未检测到 copilot CLI 且未安装 @github/copilot-sdk（请安装 GitHub Copilot CLI 或运行 npm install @github/copilot-sdk）' };
}

export interface CopilotCliBuildOptions {
  cwd: string;
  model?: string;
  prompt: string;
  mode: 'coding' | 'text';
  resumeSessionId?: string;
  addDirs?: string[];
  attachments?: string[];
  mcpServers?: Record<string, McpServerConfig>;
}

/** 构造 copilot CLI 非交互命令参数；超长 prompt 自动改走 stdin，规避 Windows 命令行长度限制 */
export function buildCopilotCliArgs(opts: CopilotCliBuildOptions): { args: string[]; stdinText?: string } {
  const args: string[] = ['-C', opts.cwd, '--output-format', 'json', '--no-ask-user'];
  const model = opts.model?.trim();
  if (model && model.toLowerCase() !== 'auto' && model.toLowerCase() !== 'default') {
    args.push('--model', model);
  }
  if (opts.mode === 'coding') {
    args.push('--allow-all-tools');
    for (const d of opts.addDirs ?? []) args.push('--add-dir', d);
    if (opts.mcpServers && Object.keys(opts.mcpServers).length) {
      args.push('--additional-mcp-config', JSON.stringify({ mcpServers: opts.mcpServers }));
    }
    if (opts.resumeSessionId) args.push(`--resume=${opts.resumeSessionId}`);
  } else {
    args.push('--no-custom-instructions');
    for (const file of opts.attachments ?? []) args.push('--attachment', file);
  }

  const useStdin = opts.prompt.length > MAX_ARG_PROMPT || opts.prompt.includes('\0');
  if (useStdin) {
    args.push('-p', STDIN_PROMPT_MARKER);
    return { args, stdinText: opts.prompt };
  }
  args.push('-p', opts.prompt);
  return { args };
}

export interface ParsedCopilotEvent {
  sessionId?: string;
  assistantText?: string;
  isDelta?: boolean;
  toolStart?: { name: string };
  toolEnd?: { name: string; ok: boolean };
  usage?: { inputTokens?: number; outputTokens?: number };
  error?: string;
}

/** 解析 Copilot CLI (`--output-format json`) 或 SDK 事件对象 */
export function parseCopilotEventObject(obj: Record<string, unknown>): ParsedCopilotEvent {
  const out: ParsedCopilotEvent = {};
  const type = typeof obj.type === 'string' ? obj.type : '';
  const data = (obj.data && typeof obj.data === 'object' ? obj.data : obj) as Record<string, unknown>;

  const sid = data.sessionId ?? data.session_id ?? obj.sessionId ?? obj.session_id;
  if (typeof sid === 'string' && sid) out.sessionId = sid;

  if (type === 'assistant.message_delta') {
    const delta = data.deltaContent ?? data.delta ?? data.text;
    if (typeof delta === 'string' && delta) {
      out.assistantText = delta;
      out.isDelta = true;
    }
  } else if (type === 'assistant.message' || type === 'result') {
    const content = data.content ?? data.text ?? data.result ?? obj.result;
    if (typeof content === 'string' && content) out.assistantText = content;
  } else if (type === 'tool.execution_start') {
    const name = data.toolName ?? data.name;
    if (typeof name === 'string' && name) out.toolStart = { name };
  } else if (type === 'tool.execution_complete') {
    const name = data.toolName ?? data.name;
    if (typeof name === 'string' && name) out.toolEnd = { name, ok: data.success !== false };
  } else if (type === 'assistant.usage' || type === 'session.usage_info') {
    const inputTokens = Number(data.inputTokens ?? data.input_tokens);
    const outputTokens = Number(data.outputTokens ?? data.output_tokens);
    if (Number.isFinite(inputTokens) || Number.isFinite(outputTokens)) {
      out.usage = {
        inputTokens: Number.isFinite(inputTokens) ? inputTokens : undefined,
        outputTokens: Number.isFinite(outputTokens) ? outputTokens : undefined,
      };
    }
  } else if (type === 'session.error' || type === 'error') {
    const msg = data.message ?? data.error ?? obj.message;
    if (typeof msg === 'string' && msg) out.error = msg;
  }
  return out;
}

export function parseCopilotJsonLine(line: string): ParsedCopilotEvent | null {
  const trimmed = line.trim();
  if (!trimmed) return null;
  if (!trimmed.startsWith('{')) return { assistantText: trimmed };
  try {
    const raw = JSON.parse(trimmed) as Record<string, unknown>;
    return parseCopilotEventObject(raw);
  } catch {
    return { assistantText: trimmed };
  }
}

function terminateChild(child: ChildProcess) {
  if (!child.pid || child.killed) return;
  try {
    child.kill('SIGTERM');
  } catch {
    /* ignore */
  }
  if (process.platform === 'win32') {
    try {
      spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true }).unref();
    } catch {
      /* ignore */
    }
  }
}

async function runCopilotCli(opts: CopilotCliBuildOptions & { signal?: AbortSignal; onEvent?: (e: HarnessEvent) => void; verbose?: boolean }): Promise<{ text: string; sessionId?: string }> {
  throwIfAborted(opts.signal);
  const bin = copilotCliPath();
  const { args, stdinText } = buildCopilotCliArgs(opts);
  const timeoutMs = Number(process.env.COPILOT_TIMEOUT_MIN ?? 30) * 60_000;

  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, {
      cwd: opts.cwd,
      env: { ...process.env, FORCE_COLOR: '0', NO_COLOR: '1' },
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });

    let sessionId = opts.resumeSessionId;
    let lastFullMessage = '';
    const deltas: string[] = [];
    const plainLines: string[] = [];
    const stderrLines: string[] = [];
    let sessionError: string | null = null;
    let settled = false;

    const finish = (err: Error | null, result?: { text: string; sessionId?: string }) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      opts.signal?.removeEventListener('abort', onAbort);
      if (err) reject(err);
      else resolve(result!);
    };

    const onAbort = () => {
      terminateChild(child);
      finish(new AbortError('Copilot 任务已取消'));
    };
    opts.signal?.addEventListener('abort', onAbort, { once: true });

    const timer = setTimeout(() => {
      terminateChild(child);
      finish(new Error(`Copilot CLI 超过 ${timeoutMs / 60_000} 分钟无响应`));
    }, timeoutMs);

    const emit = (e: HarnessEvent) => opts.onEvent?.(e);
    const now = () => new Date().toISOString();

    readline.createInterface({ input: child.stdout }).on('line', (line) => {
      const parsed = parseCopilotJsonLine(line);
      if (!parsed) return;
      if (parsed.sessionId) sessionId = parsed.sessionId;
      if (parsed.toolStart) {
        if (opts.verbose) log.dim(`  · ${parsed.toolStart.name}`);
        emit({ type: 'tool_start', toolName: parsed.toolStart.name, timestamp: now() });
      }
      if (parsed.toolEnd) {
        emit({ type: 'tool_end', toolName: parsed.toolEnd.name, ok: parsed.toolEnd.ok, durationMs: 0, timestamp: now() });
      }
      if (parsed.usage) {
        emit({ type: 'usage', usage: parsed.usage, timestamp: now() });
      }
      if (parsed.error) {
        sessionError = parsed.error;
        emit({ type: 'error', message: parsed.error, timestamp: now() });
      }
      if (parsed.assistantText) {
        if (parsed.isDelta) {
          deltas.push(parsed.assistantText);
        } else if (line.trim().startsWith('{')) {
          lastFullMessage = parsed.assistantText;
          if (opts.verbose) log.dim(indent(truncate(parsed.assistantText.trim(), 400)));
          emit({ type: 'assistant_text', text: parsed.assistantText.trim(), timestamp: now() });
        } else {
          plainLines.push(parsed.assistantText);
        }
      }
    });

    readline.createInterface({ input: child.stderr }).on('line', (line) => {
      if (line.trim()) stderrLines.push(line.trim());
    });

    child.on('error', (err) => {
      finish(new Error(`无法启动 Copilot CLI（${bin}）：${errorMessage(err)}。请确认已安装 GitHub Copilot CLI 或设置 COPILOT_CLI_PATH`));
    });

    child.on('close', (code) => {
      if (opts.signal?.aborted) return finish(new AbortError('Copilot 任务已取消'));
      const text = (lastFullMessage || deltas.join('') || plainLines.join('\n')).trim();
      if (code !== 0 || (sessionError && !text)) {
        const detail = sessionError || stderrLines.slice(-6).join('\n') || `退出码 ${code}`;
        return finish(new Error(`Copilot CLI 运行失败：${detail}`));
      }
      finish(null, { text, sessionId });
    });

    if (stdinText !== undefined) child.stdin.write(stdinText);
    child.stdin.end();
  });
}

function buildShellSystem(opts: HarnessSessionOptions): string {
  const cli = `npm --prefix "${PATHS.root}" run --silent agent --`;
  const shellHelp = [
    `- 完整验证：${cli} verify ${opts.gameName} --milestone ${opts.milestoneId}`,
    `- 搜索模型：${cli} assets search "关键词"`,
    `- 导入模型：${cli} assets import ${opts.gameName} <资源id>`,
  ].join('\n');
  return (opts.systemPrompt ?? coderSystemPrompt('shell', shellHelp)) + formatSkillsPrompt(opts.skills);
}

/**
 * GitHub Copilot 执行内核适配器：
 * 优先使用 @github/copilot-sdk；未安装 SDK（或 COPILOT_TRANSPORT=cli）时无缝降级为本机 copilot CLI。
 */
export class CopilotOrchestrator implements IOrchestrator {
  readonly id = 'copilot';
  readonly label = 'GitHub Copilot';
  readonly capabilities = CAPABILITIES;

  isAvailable() {
    return copilotAvailability();
  }

  createSession(opts: HarnessSessionOptions): HarnessSession {
    return new CopilotHarnessSession(opts);
  }

  async chatText(req: HarnessTextRequest): Promise<ChatResponse> {
    throwIfAborted(req.signal);
    const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'game-agent-copilot-'));
    const attachments: string[] = [];
    try {
      const partText = (p: ContentPart) => {
        if (p.type === 'text') return p.text;
        const file = path.join(scratch, `image-${attachments.length + 1}.${EXT[p.mediaType] ?? 'png'}`);
        fs.writeFileSync(file, Buffer.from(p.data, 'base64'));
        attachments.push(file);
        return `[附件图片 ${path.basename(file)}]`;
      };
      const transcript = req.messages
        .map((m) => {
          if (m.role === 'user') return m.content.map(partText).join('\n');
          if (m.role === 'assistant') return `【你之前的回复】\n${m.text}`;
          return '';
        })
        .join('\n\n');
      const rule = attachments.length
        ? `\n\n请仔细观察随本消息附带的 ${attachments.length} 张图片后直接回答。不要修改任何文件，不要调用编辑或终端工具。`
        : '\n\n（只需用文字直接回复，不要调用任何工具。）';
      const prompt = `${req.system}\n\n${transcript}${rule}`;

      const sdk = await loadCopilotSdk();
      if (sdk) {
        const text = await runCopilotSdkOnce(sdk, {
          cwd: scratch,
          model: req.model.model,
          prompt,
          attachments,
          signal: req.signal,
          onEvent: req.onEvent,
        });
        return { text, toolCalls: [] };
      }

      const res = await runCopilotCli({
        cwd: scratch,
        model: req.model.model,
        prompt,
        mode: 'text',
        attachments,
        signal: req.signal,
        onEvent: req.onEvent,
        verbose: false,
      });
      return { text: res.text, toolCalls: [] };
    } finally {
      fs.rmSync(scratch, { recursive: true, force: true });
    }
  }
}

async function runCopilotSdkOnce(
  sdk: CopilotSdkModule,
  opts: { cwd: string; model: string; prompt: string; attachments: string[]; signal?: AbortSignal; onEvent?: (e: HarnessEvent) => void },
): Promise<string> {
  const client = new sdk.CopilotClient({
    cwd: opts.cwd,
    cliPath: process.env.COPILOT_CLI_PATH || undefined,
    githubToken: copilotToken(),
  });
  await client.start();
  let session: CopilotSdkSession | null = null;
  const onAbort = () => {
    void session?.abort?.();
  };
  opts.signal?.addEventListener('abort', onAbort, { once: true });
  try {
    const model = opts.model && opts.model !== 'auto' ? opts.model : undefined;
    session = await client.createSession({
      ...(model ? { model } : {}),
      workingDirectory: opts.cwd,
      ...(sdk.approveAll ? { onPermissionRequest: sdk.approveAll } : {}),
    });
    const text = await sendSdkPrompt(session, opts.prompt, opts.attachments, opts.onEvent, false);
    throwIfAborted(opts.signal);
    return text;
  } finally {
    opts.signal?.removeEventListener('abort', onAbort);
    await closeSdkSession(session);
    await client.stop().catch(() => {});
  }
}

async function sendSdkPrompt(
  session: CopilotSdkSession,
  prompt: string,
  attachments: string[],
  onEvent?: (e: HarnessEvent) => void,
  verbose = true,
): Promise<string> {
  let lastText = '';
  const deltas: string[] = [];
  const now = () => new Date().toISOString();
  const unsub = session.on?.((ev) => {
    const parsed = parseCopilotEventObject(ev);
    if (parsed.toolStart) {
      if (verbose) log.dim(`  · ${parsed.toolStart.name}`);
      onEvent?.({ type: 'tool_start', toolName: parsed.toolStart.name, timestamp: now() });
    }
    if (parsed.toolEnd) {
      onEvent?.({ type: 'tool_end', toolName: parsed.toolEnd.name, ok: parsed.toolEnd.ok, durationMs: 0, timestamp: now() });
    }
    if (parsed.usage) onEvent?.({ type: 'usage', usage: parsed.usage, timestamp: now() });
    if (parsed.assistantText) {
      if (parsed.isDelta) deltas.push(parsed.assistantText);
      else {
        lastText = parsed.assistantText;
        if (verbose) log.dim(indent(truncate(parsed.assistantText.trim(), 400)));
        onEvent?.({ type: 'assistant_text', text: parsed.assistantText.trim(), timestamp: now() });
      }
    }
  });
  try {
    const timeoutMs = Number(process.env.COPILOT_TIMEOUT_MIN ?? 30) * 60_000;
    const response = await session.sendAndWait(
      {
        prompt,
        ...(attachments.length ? { attachments: attachments.map((p) => ({ type: 'file' as const, path: p })) } : {}),
      },
      timeoutMs,
    );
    const data = response?.data && typeof response.data === 'object' ? (response.data as Record<string, unknown>) : response;
    const finalContent = typeof data?.content === 'string' ? data.content : '';
    return (finalContent || lastText || deltas.join('')).trim();
  } finally {
    if (typeof unsub === 'function') unsub();
  }
}

async function closeSdkSession(session: CopilotSdkSession | null) {
  if (!session) return;
  if (session.disconnect) await session.disconnect().catch(() => {});
  else if (session.destroy) await session.destroy().catch(() => {});
}

class CopilotHarnessSession implements HarnessSession {
  readonly orchestrator = 'copilot';
  readonly model: string;
  private readonly opts: HarnessSessionOptions;
  private sdkClient: CopilotSdkClient | null = null;
  private sdkSession: CopilotSdkSession | null = null;
  private cliSessionId?: string;
  private turn = 0;

  constructor(opts: HarnessSessionOptions) {
    this.opts = opts;
    this.model = `copilot:${opts.model.model}`;
  }

  async send(message: string): Promise<string> {
    throwIfAborted(this.opts.signal);
    const startedAt = Date.now();
    const isFirst = this.turn === 0;
    this.turn++;
    const prompt = isFirst ? `${buildShellSystem(this.opts)}\n\n---\n\n${message}` : message;

    const sdk = await loadCopilotSdk();
    if (sdk) {
      if (!this.sdkClient) {
        this.sdkClient = new sdk.CopilotClient({
          cwd: this.opts.gameDir,
          cliPath: process.env.COPILOT_CLI_PATH || undefined,
          githubToken: copilotToken(),
        });
        await this.sdkClient.start();
        const model = this.opts.model.model && this.opts.model.model !== 'auto' ? this.opts.model.model : undefined;
        this.sdkSession = await this.sdkClient.createSession({
          ...(model ? { model } : {}),
          workingDirectory: this.opts.gameDir,
          ...(sdk.approveAll ? { onPermissionRequest: sdk.approveAll } : {}),
          ...(this.opts.mcpServers ? { mcpServers: this.opts.mcpServers } : {}),
        });
        log.dim(`  Copilot SDK session=${this.sdkSession.sessionId ?? 'active'}`);
      }
      const onAbort = () => {
        void this.sdkSession?.abort?.();
      };
      this.opts.signal?.addEventListener('abort', onAbort, { once: true });
      try {
        const text = await sendSdkPrompt(this.sdkSession!, prompt, [], this.opts.onEvent, true);
        throwIfAborted(this.opts.signal);
        this.opts.onEvent?.({
          type: 'done',
          summary: text,
          finished: true,
          usage: { durationMs: Date.now() - startedAt },
          timestamp: new Date().toISOString(),
        });
        return text;
      } finally {
        this.opts.signal?.removeEventListener('abort', onAbort);
      }
    }

    const res = await runCopilotCli({
      cwd: this.opts.gameDir,
      model: this.opts.model.model,
      prompt,
      mode: 'coding',
      resumeSessionId: this.cliSessionId,
      addDirs: [this.opts.gameDir, PATHS.root],
      mcpServers: this.opts.mcpServers,
      signal: this.opts.signal,
      onEvent: this.opts.onEvent,
      verbose: true,
    });
    if (res.sessionId) {
      this.cliSessionId = res.sessionId;
      log.dim(`  Copilot CLI session=${res.sessionId}`);
    }
    this.opts.onEvent?.({
      type: 'done',
      summary: res.text,
      finished: true,
      usage: { durationMs: Date.now() - startedAt },
      timestamp: new Date().toISOString(),
    });
    return res.text;
  }

  async close() {
    await closeSdkSession(this.sdkSession);
    this.sdkSession = null;
    if (this.sdkClient) {
      await this.sdkClient.stop().catch(() => {});
      this.sdkClient = null;
    }
  }
}
