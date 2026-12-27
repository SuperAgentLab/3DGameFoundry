import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const envFile = path.join(ROOT, '.env');
if (fs.existsSync(envFile)) process.loadEnvFile(envFile);

export const PATHS = {
  root: ROOT,
  template: path.join(ROOT, 'templates', 'threejs-base'),
  workspace: path.join(ROOT, 'workspace'),
  runs: path.join(ROOT, 'runs'),
  knowledge: path.join(ROOT, 'knowledge'),
  skills: path.join(ROOT, 'skills'),
  assets: path.join(ROOT, 'assets'),
};

export type Role = 'planner' | 'coder' | 'critic';

export interface ModelRef {
  provider: string;
  model: string;
}

const ROLE_ENV: Record<Role, string> = {
  planner: 'PLANNER_MODEL',
  coder: 'CODER_MODEL',
  critic: 'CRITIC_MODEL',
};

/** 读取角色模型配置（格式 provider:model）；未配置时回退到 DEFAULT_MODEL，值为 none 表示禁用。 */
export function roleModel(role: Role): ModelRef | null {
  const envName = ROLE_ENV[role];
  const raw = (process.env[envName] || process.env.DEFAULT_MODEL || '').trim();
  if (!raw || raw.toLowerCase() === 'none') return null;
  const i = raw.indexOf(':');
  if (i <= 0) {
    throw new Error(`${envName} 格式应为 provider:model（例如 anthropic:claude-sonnet-4-5），当前为 "${raw}"`);
  }
  return { provider: raw.slice(0, i).trim().toLowerCase(), model: raw.slice(i + 1).trim() };
}

export function requireRoleModel(role: Role): ModelRef {
  const ref = roleModel(role);
  if (!ref) {
    throw new Error(`未配置 ${ROLE_ENV[role]}（或 DEFAULT_MODEL）。请复制 .env.example 为 .env 并填写。`);
  }
  return ref;
}

function num(name: string, fallback: number): number {
  const v = Number(process.env[name]);
  return Number.isFinite(v) && v > 0 ? v : fallback;
}

export const SETTINGS = {
  maxFixRounds: num('MAX_FIX_ROUNDS', 4),
  coderMaxSteps: num('CODER_MAX_STEPS', 60),
  criticThreshold: num('CRITIC_THRESHOLD', 6),
  maxOutputTokens: process.env.MAX_OUTPUT_TOKENS ? num('MAX_OUTPUT_TOKENS', 16000) : undefined,
  readyTimeoutMs: num('READY_TIMEOUT_MS', 20000),
  /** 美术任务并发数（图像/3D 生成是远程异步任务，可以并行） */
  artConcurrency: num('ART_CONCURRENCY', 3),
  /** 单个资产生成 + 质检的最多尝试次数 */
  assetMaxAttempts: num('ASSET_MAX_ATTEMPTS', 3),
  assetCriticThreshold: num('ASSET_CRITIC_THRESHOLD', 6),
  /** 画面检查（贴墙/过暗/过曝/几乎无细节）不通过时判定验证失败；设为 0 只报告不拦截 */
  visualGate: process.env.VISUAL_GATE !== '0',
  /** 视觉评审不达标时判定里程碑失败（而不是只记一条备注）；设为 0 恢复旧行为 */
  criticBlocking: process.env.CRITIC_BLOCKING !== '0',
  /** 可显式指定编码执行内核（builtin | cursor | copilot）；不设时按 CODER_MODEL 的 provider 自动选择 */
  coderOrchestrator: process.env.CODER_ORCHESTRATOR?.trim().toLowerCase() || undefined,
  /** 默认启用的声明式技能包（逗号分隔，如 threejs-quality；设为 * 加载全部） */
  defaultSkills: (process.env.AGENT_SKILLS ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean),
};
