import { SETTINGS, type ModelRef } from '../config';
import { copilotAvailability } from '../orchestrator/adapters/copilot';
import { AnthropicLLM } from './anthropic';
import { CopilotTextLLM } from './copilot';
import { CursorTextLLM } from './cursor';
import { OpenAICompatLLM } from './openai';
import type { LLM } from './types';

interface CompatProvider {
  baseURL: string;
  keyEnv: string;
  /** 部分接口的默认输出上限很小，整文件写入会被截断，这里给一个安全的默认值 */
  maxTokens?: number;
}

export const COMPAT_PROVIDERS: Record<string, CompatProvider> = {
  deepseek: { baseURL: 'https://api.deepseek.com', keyEnv: 'DEEPSEEK_API_KEY', maxTokens: 8192 },
  qwen: { baseURL: 'https://dashscope.aliyuncs.com/compatible-mode/v1', keyEnv: 'DASHSCOPE_API_KEY', maxTokens: 8192 },
  kimi: { baseURL: 'https://api.moonshot.cn/v1', keyEnv: 'MOONSHOT_API_KEY', maxTokens: 8192 },
  zhipu: { baseURL: 'https://open.bigmodel.cn/api/paas/v4', keyEnv: 'ZHIPU_API_KEY', maxTokens: 8192 },
  openrouter: { baseURL: 'https://openrouter.ai/api/v1', keyEnv: 'OPENROUTER_API_KEY', maxTokens: 16000 },
};

export const SUPPORTED_PROVIDERS = ['anthropic', 'openai', ...Object.keys(COMPAT_PROVIDERS), 'compat', 'cursor', 'copilot'];

function need(envName: string): string {
  const v = process.env[envName]?.trim();
  if (!v) throw new Error(`缺少环境变量 ${envName}`);
  return v;
}

/** 该 provider 需要的 API Key 环境变量名（用于 doctor 检查；copilot 可使用本机登录态） */
export function providerKeyEnv(provider: string): string | null {
  if (provider === 'anthropic') return 'ANTHROPIC_API_KEY';
  if (provider === 'openai') return 'OPENAI_API_KEY';
  if (provider === 'compat') return 'OPENAI_COMPAT_API_KEY';
  if (provider === 'cursor') return 'CURSOR_API_KEY';
  if (provider === 'copilot') return 'COPILOT_GITHUB_TOKEN';
  return COMPAT_PROVIDERS[provider]?.keyEnv ?? null;
}

/** 统一检查某个 provider 的可用性（兼容 API Key 模式与 Copilot CLI/SDK 登录态） */
export async function checkProviderReady(provider: string): Promise<{ ok: boolean; detail: string }> {
  if (provider === 'copilot') return copilotAvailability();
  const keyEnv = providerKeyEnv(provider);
  if (!keyEnv) return { ok: false, detail: `未知 provider "${provider}"` };
  const hasKey = Boolean(process.env[keyEnv]?.trim());
  return { ok: hasKey, detail: `${keyEnv} ${hasKey ? '已设置' : '缺失'}` };
}

export function createLLM(ref: ModelRef): LLM {
  const override = SETTINGS.maxOutputTokens;
  switch (ref.provider) {
    case 'anthropic':
      return new AnthropicLLM(ref.model, need('ANTHROPIC_API_KEY'), process.env.ANTHROPIC_BASE_URL || undefined, override);
    case 'openai':
      return new OpenAICompatLLM('openai', ref.model, need('OPENAI_API_KEY'), process.env.OPENAI_BASE_URL || undefined, override ?? 16000);
    case 'compat':
      return new OpenAICompatLLM('compat', ref.model, need('OPENAI_COMPAT_API_KEY'), need('OPENAI_COMPAT_BASE_URL'), override);
    case 'cursor':
      return new CursorTextLLM(ref.model);
    case 'copilot':
      return new CopilotTextLLM(ref.model);
    default: {
      const p = COMPAT_PROVIDERS[ref.provider];
      if (!p) throw new Error(`不支持的 provider "${ref.provider}"，可选：${SUPPORTED_PROVIDERS.join(', ')}`);
      return new OpenAICompatLLM(ref.provider, ref.model, need(p.keyEnv), p.baseURL, override ?? p.maxTokens);
    }
  }
}

export type { LLM } from './types';
