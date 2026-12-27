import fs from 'node:fs';
import path from 'node:path';
import type { ToolContext } from '../agent/tools';
import { PATHS, SETTINGS, type ModelRef } from '../config';
import { log } from '../util';
import { loadSkills } from './skills';
import type {
  HarnessEvent,
  HarnessHooks,
  HarnessSession,
  HarnessSessionOptions,
  IOrchestrator,
  LoadedSkill,
  McpServerConfig,
  OrchestratorId,
} from './types';

const registry = new Map<string, IOrchestrator>();

export function registerOrchestrator(orchestrator: IOrchestrator): void {
  registry.set(orchestrator.id, orchestrator);
}

export function getOrchestrator(id: OrchestratorId): IOrchestrator {
  const found = registry.get(id);
  if (!found) {
    throw new Error(`未注册的执行内核 "${id}"（可选：${[...registry.keys()].join(', ')}）`);
  }
  return found;
}

export function listOrchestrators(): IOrchestrator[] {
  return [...registry.values()];
}

/** 根据模型配置与可选显式覆盖解析执行内核 ID（模型选择与执行引擎解耦） */
export function resolveOrchestratorId(model: ModelRef, override?: OrchestratorId): OrchestratorId {
  if (override) return override;
  if (model.provider === 'cursor') return 'cursor';
  if (model.provider === 'copilot') return 'copilot';
  return SETTINGS.coderOrchestrator ?? 'builtin';
}

export interface CodingBuilderInput extends ToolContext {
  model: ModelRef;
  gameName: string;
  milestoneId: string;
}

/**
 * HarnessBuilder：统一会话装配门面。
 * 负责解析执行内核（Builtin / Cursor / Copilot）、加载声明式 Skills、校验能力矩阵、挂载 Hooks / AbortSignal / 事件回传与 Transcript 落盘。
 */
export class HarnessBuilder {
  private readonly base: CodingBuilderInput;
  private orchestratorId?: OrchestratorId;
  private systemPrompt?: string;
  private skillNames: string[] = [...SETTINGS.defaultSkills];
  private extraSkillRoots: string[] = [];
  private mcpServers?: Record<string, McpServerConfig>;
  private hooks?: HarnessHooks;
  private signal?: AbortSignal;
  private maxSteps?: number;
  private eventSinks: ((event: HarnessEvent) => void)[] = [];
  private transcriptPath?: string;

  private constructor(base: CodingBuilderInput) {
    this.base = base;
    this.extraSkillRoots.push(path.join(base.gameDir, 'skills'));
  }

  static forCoding(input: CodingBuilderInput): HarnessBuilder {
    return new HarnessBuilder(input);
  }

  withOrchestrator(id?: OrchestratorId): this {
    if (id) this.orchestratorId = id;
    return this;
  }

  withSystemPrompt(prompt?: string): this {
    if (prompt) this.systemPrompt = prompt;
    return this;
  }

  withSkills(names?: string[]): this {
    if (names && names.length) {
      for (const n of names) if (!this.skillNames.includes(n)) this.skillNames.push(n);
    }
    return this;
  }

  withSkillRoots(roots: string[]): this {
    this.extraSkillRoots.push(...roots);
    return this;
  }

  withMcpServers(servers?: Record<string, McpServerConfig>): this {
    if (servers && Object.keys(servers).length) this.mcpServers = { ...this.mcpServers, ...servers };
    return this;
  }

  withHooks(hooks?: HarnessHooks): this {
    if (hooks) this.hooks = hooks;
    return this;
  }

  withSignal(signal?: AbortSignal): this {
    if (signal) this.signal = signal;
    return this;
  }

  withMaxSteps(maxSteps?: number): this {
    if (maxSteps && maxSteps > 0) this.maxSteps = maxSteps;
    return this;
  }

  withEventSink(sink?: (event: HarnessEvent) => void): this {
    if (sink) this.eventSinks.push(sink);
    return this;
  }

  withTranscript(filePath?: string): this {
    if (filePath) this.transcriptPath = filePath;
    return this;
  }

  buildSession(): HarnessSession {
    const id = resolveOrchestratorId(this.base.model, this.orchestratorId);
    const orchestrator = getOrchestrator(id);

    if (!orchestrator.capabilities.codingSession) {
      throw new Error(`执行内核 "${id}" 不支持编码会话`);
    }
    if (this.mcpServers && !orchestrator.capabilities.mcp) {
      log.warn(`执行内核 "${id}" 暂不支持透传 MCP 配置，已忽略 ${Object.keys(this.mcpServers).length} 个 MCP 服务`);
    }

    const roots = [PATHS.skills, ...this.extraSkillRoots];
    const skills: LoadedSkill[] = this.skillNames.length ? loadSkills(this.skillNames, roots) : [];
    if (skills.length) {
      log.dim(`  已装配技能（${orchestrator.id}）：${skills.map((s) => s.name).join('、')}`);
    }

    const transcriptPath = this.transcriptPath;
    const onEvent = (event: HarnessEvent) => {
      if (transcriptPath) {
        try {
          fs.mkdirSync(path.dirname(transcriptPath), { recursive: true });
          fs.appendFileSync(transcriptPath, JSON.stringify(event) + '\n');
        } catch {
          /* 记录失败不影响主流程 */
        }
      }
      for (const sink of this.eventSinks) {
        try {
          sink(event);
        } catch {
          /* 单个监听异常不影响执行 */
        }
      }
    };

    const opts: HarnessSessionOptions = {
      ...this.base,
      systemPrompt: this.systemPrompt,
      skills,
      mcpServers: orchestrator.capabilities.mcp ? this.mcpServers : undefined,
      hooks: this.hooks,
      signal: this.signal,
      maxSteps: this.maxSteps,
      onEvent,
    };

    onEvent({
      type: 'session_start',
      orchestrator: orchestrator.id,
      model: `${this.base.model.provider}:${this.base.model.model}`,
      skills: skills.map((s) => s.name),
      timestamp: new Date().toISOString(),
    });

    return orchestrator.createSession(opts);
  }
}
