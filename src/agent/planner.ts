import type { LLM } from '../llm/types';
import { extractJson } from '../util';
import type { ExpectOp, Scenario, Step } from '../verify/types';

export interface StateField {
  /** getState() 中的字段路径，如 player.x */
  path: string;
  description: string;
  /** 从哪个里程碑开始必须存在 */
  since: string;
}

export type MilestoneStage = 'prototype' | 'gameplay' | 'integration' | 'polish';

export interface Milestone {
  id: string;
  title: string;
  stage: MilestoneStage;
  goal: string;
  acceptance: string[];
  scenarios: Scenario[];
}

/** 代码侧计划（技术策划产出） */
export interface Plan {
  title: string;
  summary: string;
  genre: string;
  controls: string[];
  stateContract: StateField[];
  milestones: Milestone[];
}

export const SCENARIO_DOC = `
自动化测试场景（在无头浏览器中模拟输入，检查 window.__game.getState()）：
{ "name": "按 W 向前移动", "steps": [ { "type": "key", "key": "KeyW", "ms": 800 } ], "expect": [ { "path": "player.z", "op": "decreased" } ] }

steps 类型：
- {"type":"key","key":"KeyW","ms":800}             按住一个键（KeyboardEvent.code：KeyA…KeyZ、Digit1、Space、ShiftLeft、ArrowUp、Enter、Escape）
- {"type":"keys","keys":["KeyW","ShiftLeft"],"ms":800} 同时按住多个键
- {"type":"press","key":"Space","times":1}         快速点按
- {"type":"wait","ms":1000}
- {"type":"click","x":640,"y":360}                 视口 1280x720
- {"type":"mouseMove","dx":200,"dy":0}
expect.op：exists | truthy | falsy | eq | neq | gt | gte | lt | lte（与 value 比较）
           changed | unchanged | increased | decreased（与执行步骤前的值比较）

可选 "query"：测试参数，以 URL 查询串传给游戏，例如 { "name": "...", "query": "skipMenu=1&timeLimit=6", "steps": [...], "expect": [...] }。

场景设计原则：
- 只依赖 stateContract 中 since 不晚于当前里程碑的字段；
- 用 changed/increased/decreased/gt/lt 等相对判断，不要断言精确坐标；
- 不依赖随机结果：需要触发事件时设计确定性的初始布局（例如第一个收集物就在玩家正前方 3 米），并在 goal 里写清楚；
- 每个场景都会重新加载页面，且之后的里程碑会把之前的场景作为回归测试重跑，所以场景必须在整个开发过程中一直成立：
  - 计划中有开始界面/倒计时时：从 m1 起就约定好测试参数（例如 skipMenu=1 直接进入游玩），不需要测菜单的场景都带上它；测菜单的场景不带参数，第一步按 Enter；
  - 需要短时间内触发的条件（通关、超时、低血量）用测试参数缩短，例如 timeLimit=6、coinsRequired=1，不要指望 6 秒内真实通关；
  - 在第一个里程碑的 goal 中列出所有测试参数及含义（游戏用 URLSearchParams 读取，只影响初始化，不改变规则）；
- 每个场景总时长不超过 6 秒。`;

const VALID_OPS = new Set<ExpectOp>([
  'exists', 'truthy', 'falsy', 'eq', 'neq', 'gt', 'gte', 'lt', 'lte', 'changed', 'unchanged', 'increased', 'decreased',
]);
const VALID_STEPS = new Set(['key', 'keys', 'press', 'wait', 'click', 'mouseMove']);
const VALID_STAGES = new Set<MilestoneStage>(['prototype', 'gameplay', 'integration', 'polish']);

function sanitizeScenarios(raw: unknown): Scenario[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((s) => s && typeof s === 'object')
    .map((s: any, i) => ({
      name: String(s.name ?? `场景${i + 1}`),
      query: typeof s.query === 'string' && s.query.trim() ? s.query.trim().replace(/^\?/, '') : undefined,
      steps: (Array.isArray(s.steps) ? s.steps : []).filter((st: any) => VALID_STEPS.has(st?.type)) as Step[],
      expect: (Array.isArray(s.expect) ? s.expect : []).filter((e: any) => typeof e?.path === 'string' && VALID_OPS.has(e.op)),
    }))
    .filter((s) => s.expect.length > 0);
}

export function sanitizeMilestones(raw: unknown, offset = 0): Milestone[] {
  if (!Array.isArray(raw)) return [];
  return raw.map((m: any, i) => ({
    id: String(m.id ?? `m${offset + i + 1}`).replace(/[^\w-]/g, ''),
    title: String(m.title ?? `里程碑 ${offset + i + 1}`),
    stage: VALID_STAGES.has(m.stage) ? m.stage : 'gameplay',
    goal: String(m.goal ?? ''),
    acceptance: Array.isArray(m.acceptance) ? m.acceptance.map(String) : [],
    scenarios: sanitizeScenarios(m.scenarios),
  }));
}

export function sanitizeContract(raw: unknown, fallbackSince: string): StateField[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((f: any) => typeof f?.path === 'string')
    .map((f: any) => ({ path: f.path, description: String(f.description ?? ''), since: String(f.since ?? fallbackSince) }));
}

export const INTEGRATION_MILESTONE_ID = 'integrate';

/** 保证存在"资产集成"里程碑，并按 原型 → 玩法 → 集成 → 打磨 排序 */
export function normalizeMilestones(milestones: Milestone[]): Milestone[] {
  const order: Record<MilestoneStage, number> = { prototype: 0, gameplay: 1, integration: 2, polish: 3 };
  let list = milestones.filter((m) => m.stage !== 'integration');
  list.push({
    id: INTEGRATION_MILESTONE_ID,
    title: '美术资产集成',
    stage: 'integration',
    goal: '用资产清单（src/generated/assets.json）中已就绪的模型、贴图、天空盒替换灰盒占位体；按 targetHeight 统一尺度，接入动画状态机（待机/移动/跳跃等），地面与墙面使用 PBR 材质并按 repeatMeters 设置平铺；状态为 fallback 或缺失的资产保留程序化实现。',
    acceptance: ['所有就绪资产都在游戏中使用且比例正确', '角色移动时播放对应动画', '不出现洋红色占位方块', '帧率与加载时间没有明显恶化'],
    scenarios: [],
  });
  list = list.map((m, i) => ({ ...m, _i: i })).sort((a, b) => order[a.stage] - order[b.stage] || a._i - b._i).map(({ _i, ...m }) => m);
  return list;
}

export async function extendPlan(
  llm: LLM,
  system: string,
  context: string,
  plan: Plan,
  request: string,
): Promise<{ notes: string; milestones: Milestone[]; stateContract: StateField[] }> {
  const res = await llm.chat({
    system,
    messages: [
      {
        role: 'user',
        content: [
          {
            type: 'text',
            text: `${context}

现有代码计划：
${JSON.stringify({ ...plan, milestones: plan.milestones.map(({ id, title, stage, goal }) => ({ id, title, stage, goal })) }, null, 2)}

新的需求：${request}

请追加 1~3 个新里程碑（id 从 m${plan.milestones.length + 1} 开始顺延，stage 为 gameplay 或 polish），需要时追加 stateContract 字段（since 为引入它的新里程碑 id）。
先用简短 Markdown 说明改动，再输出 \`\`\`json 代码块：{ "milestones": [...], "stateContract": [...只含新增字段...] }
${SCENARIO_DOC}`,
          },
        ],
      },
    ],
  });
  const raw = extractJson<any>(res.text);
  const existing = new Set(plan.milestones.map((m) => m.id));
  const milestones = sanitizeMilestones(raw.milestones, plan.milestones.length).map((m, i) =>
    existing.has(m.id) ? { ...m, id: `m${plan.milestones.length + i + 1}` } : m,
  );
  if (!milestones.length) throw new Error('技术策划没有给出新的里程碑');
  const notesEnd = res.text.search(/```json/);
  return {
    notes: (notesEnd >= 0 ? res.text.slice(0, notesEnd) : '').trim(),
    milestones: milestones.map((m) => (m.stage === 'integration' ? { ...m, stage: 'polish' } : m)),
    stateContract: sanitizeContract(raw.stateContract, milestones[0].id),
  };
}
