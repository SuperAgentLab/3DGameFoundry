import fs from 'node:fs';
import path from 'node:path';
import type { ContentPart, LLM } from '../llm/types';
import { extractJson } from '../util';
import type { VerifyReport } from '../verify/types';
import { formatReport } from '../verify/verifier';
import type { Milestone, Plan } from './planner';

export interface Critique {
  score: number;
  pass: boolean;
  summary: string;
  issues: string[];
  /** 分项评分：rendering 渲染、realism 拟真/美术、guidance 引导、ui 界面 */
  scores?: Record<string, number>;
}

const CRITIC_SYSTEM = `你是严格但务实的游戏 QA 兼美术指导。你会看到一个网页 3D 游戏某个开发里程碑的截图、高画质效果图和自动化测试报告（含画面指标）。

请以"第一次打开这个游戏的玩家"的视角评审：不看说明文档，只看画面，能否立刻明白自己是谁、在哪、要做什么、往哪走、怎么操作。
只按"当前里程碑"的范围评审：早期里程碑使用灰盒几何体是正常的，不要因为缺少后续功能扣分；但从第一个可玩里程碑开始，就应当有基本的操作提示和目标指引。

分四项打分（0~10）：
- rendering 渲染：主体是否可见、构图与相机距离/角度是否合理（不贴墙、不被遮挡）、有无穿模/悬空/比例失调、有无全黑/纯色/洋红色模型、光照与阴影是否正常、是否过暗或过曝。
- realism 拟真与美术：是否符合美术方向；表面是否有材质质感（而不是大面积纯色平面）；场景是否有足够的细节与层次（地标、道具、远景），而不是空旷的盒子。
- guidance 引导：当前目标是否在画面上明确（任务面板/目标标记/方向箭头/距离）；关键物体与区域是否有名字标签或指示牌；可交互物体靠近时是否有按键提示；路线是否看得出来。
- ui 界面：HUD 是否清晰可读、层次分明、风格统一；是否遮挡主体；状态反馈（分数、血量、提示）是否明显。

总分 score 不是平均分，按最影响体验的短板给：任何一项 ≤3 时总分不超过 5。
- 0~3：基本没做出来或画面明显坏掉
- 4~5：功能有了但有明显问题（例如玩家不知道该做什么）
- 6~7：达到里程碑要求，有可改进之处
- 8~10：完成度高、观感好、上手无障碍

issues 按优先级排序，每条写清"在哪张截图看到了什么问题 → 建议怎么改"（可引用引擎能力：engine/Materials.ts 程序化材质、engine/Guide.ts 标签/目标标记/路线、engine/UI.ts 任务面板/交互提示/横幅）。

只输出一个 JSON 代码块：
\`\`\`json
{"scores": {"rendering": 7, "realism": 6, "guidance": 5, "ui": 7}, "score": 6, "summary": "一两句总体评价", "issues": ["具体、可执行的改进点"]}
\`\`\``;

export type AssetReviewKind = 'styleframe' | 'concept' | 'model' | 'material' | 'image' | 'level' | 'scene';

const ASSET_CHECKLIST: Record<AssetReviewKind, string> = {
  styleframe: '是否清晰体现美术设定（色板、光照、造型语言）；画面是否有足够的风格信息供后续资产参考；是否有文字/水印。',
  concept:
    '这张图将直接输入图生 3D 模型服务，请重点检查：是否只有一个主体；主体是否完整入画（不裁切）；背景是否为纯色且干净；光照是否均匀无强烈投影；角色是否为 A 字或 T 字等四肢分离的姿势；是否有文字/水印/多视图拼贴；外观是否符合描述与美术设定。',
  model:
    '这是 3D 模型在标准灯箱中的四个角度转台渲染（2×2）。检查：造型是否符合描述；比例与轮廓是否正确；是否有明显破面、漂浮碎片、穿插、背面缺失；贴图是否清晰、颜色是否符合色板；是否有大面积黑色/洋红色（材质丢失）。',
  material:
    '第一张是材质球与平铺地面的渲染，第二张是 2×2 平铺预览。检查：平铺是否看得出接缝或明显重复；是否有透视、阴影或单个突出物体（应为均匀平铺的表面）；颜色是否符合色板；法线起伏是否自然。',
  level:
    '第一张是关卡俯视平面图，其余是预览观察点的透视渲染。检查：空间布局是否清晰可读（主路径、开阔区、地标）；物体是否有悬空、互相穿插、大面积重叠；比例是否合理；光照、色调与氛围是否符合美术设定；画面是否过暗或过曝；是否有缺失材质（洋红/纯黑）。',
  scene:
    '这是一张全局场景概念图，之后会被分割成前景物体（逐个图生 3D）与背景（细化为天空盒与贴图）。检查：空间结构与透视是否合理、比例是否符合描述的真实尺寸；配色是否和谐并符合色板；描述中的前景物体是否都清晰出现、轮廓完整、彼此不严重遮挡（便于分割）；背景层次（天空/远景/地面/墙体）是否清楚；是否有多余的角色、文字、UI 或水印。',
  image: '检查是否符合用途（天空盒需为 2:1 全景、左右可衔接；UI 图形主体清晰、背景干净）与美术设定。',
};

/** 资产质检：返回评分、问题，以及给下一次生成用的提示词修正建议 */
export async function reviewAsset(
  llm: LLM,
  input: { kind: AssetReviewKind; title: string; description: string; artBrief: string; images: Buffer[]; threshold: number },
): Promise<Critique & { promptFix: string }> {
  const content: ContentPart[] = [
    {
      type: 'text',
      text: `资产：${input.title}
描述：${input.description}
美术设定：${input.artBrief}

检查要点：${ASSET_CHECKLIST[input.kind]}

评分 0~10（6 分及以上为可用于游戏）。只输出 JSON 代码块：
\`\`\`json
{"score": 7, "summary": "一句话评价", "issues": ["具体问题"], "promptFix": "如需重新生成，提示词应补充/强调的内容（中文，一两句）"}
\`\`\``,
    },
    ...input.images.map((b): ContentPart => ({ type: 'image', mediaType: 'image/png', data: b.toString('base64') })),
  ];
  const res = await llm.chat({
    system: '你是严格的游戏美术资产评审（Art Reviewer），按照工业流程的资产验收标准打分。',
    messages: [{ role: 'user', content }],
  });
  const raw = extractJson<{ score?: number; summary?: string; issues?: unknown[]; promptFix?: string }>(res.text);
  const score = Math.max(0, Math.min(10, Number(raw.score) || 0));
  return {
    score,
    pass: score >= input.threshold,
    summary: String(raw.summary ?? ''),
    issues: Array.isArray(raw.issues) ? raw.issues.map(String) : [],
    promptFix: String(raw.promptFix ?? ''),
  };
}

/** 让视觉模型标出最值得超分的关键区域（归一化坐标） */
export async function suggestUpscaleRegions(
  llm: LLM,
  image: Buffer,
  description: string,
): Promise<{ x: number; y: number; w: number; h: number; reason?: string }[]> {
  const res = await llm.chat({
    system: '你是游戏美术的图像后期师，负责挑选需要超分辨率增强细节的区域。',
    messages: [
      {
        role: 'user',
        content: [
          {
            type: 'text',
            text: `这是一张游戏资产图（${description}）。请标出 1~3 个最影响观感、最需要提升细节的关键区域（例如角色面部、徽章、武器、文字般的精细图案），区域不要太小（宽高至少 0.12）。
坐标为归一化值（0~1），左上角为原点。只输出 JSON 代码块：
\`\`\`json
{"regions": [{"x": 0.35, "y": 0.05, "w": 0.3, "h": 0.25, "reason": "面部"}]}
\`\`\``,
          },
          { type: 'image', mediaType: 'image/png', data: image.toString('base64') },
        ],
      },
    ],
  });
  const raw = extractJson<{ regions?: any[] }>(res.text);
  const c = (v: unknown) => Math.max(0, Math.min(1, Number(v) || 0));
  return (raw.regions ?? [])
    .map((r) => ({ x: c(r.x), y: c(r.y), w: c(r.w), h: c(r.h), reason: r.reason ? String(r.reason) : undefined }))
    .filter((r) => r.w >= 0.05 && r.h >= 0.05)
    .slice(0, 3);
}

export async function critique(
  llm: LLM,
  input: { plan: Plan; artDirection: string; milestone: Milestone; report: VerifyReport; threshold: number },
): Promise<Critique> {
  const { plan, milestone: m, report } = input;
  const rest = report.screenshots.slice(1);
  const step = Math.max(1, Math.ceil(rest.length / 4));
  const picked = rest.filter((_, i) => i % step === step - 1 || i === rest.length - 1).slice(-4);
  const shots = [report.screenshots[0], ...picked].filter(Boolean);
  const beauty = report.visual?.beauty && fs.existsSync(report.visual.beauty) ? report.visual.beauty : undefined;
  const content: ContentPart[] = [
    {
      type: 'text',
      text: `游戏：${plan.title}（${plan.genre}）
美术方向：${input.artDirection}
当前里程碑：${m.id} ${m.title}
目标：${m.goal}
验收标准：
${m.acceptance.map((a) => `- ${a}`).join('\n')}

自动化报告：
${formatReport(report)}

下面依次是截图（自动化测试为了速度用低画质渲染）：第 1 张为加载完成后的初始画面，接着是执行自动化场景后的画面（${picked.map((s) => path.basename(s, '.png')).join('、')}）${beauty ? '；最后一张是高画质（后处理全开）效果图，代表玩家实际看到的画质，rendering/realism 以它为准' : ''}。`,
    },
  ];
  for (const s of [...shots, ...(beauty ? [beauty] : [])]) {
    content.push({ type: 'image', mediaType: 'image/png', data: fs.readFileSync(s).toString('base64') });
  }
  const res = await llm.chat({ system: CRITIC_SYSTEM, messages: [{ role: 'user', content }] });
  const raw = extractJson<{ score?: number; summary?: string; issues?: unknown[]; scores?: Record<string, unknown> }>(res.text);
  const clamp = (v: unknown) => Math.max(0, Math.min(10, Number(v) || 0));
  const scores = raw.scores && typeof raw.scores === 'object'
    ? Object.fromEntries(Object.entries(raw.scores).map(([k, v]) => [k, clamp(v)]))
    : undefined;
  let score = clamp(raw.score);
  if (scores && Object.values(scores).some((v) => v <= 3)) score = Math.min(score, 5);
  return {
    score,
    pass: score >= input.threshold,
    summary: String(raw.summary ?? ''),
    issues: Array.isArray(raw.issues) ? raw.issues.map(String) : [],
    scores,
  };
}

export function formatScores(c: Critique): string {
  const names: Record<string, string> = { rendering: '渲染', realism: '拟真', guidance: '引导', ui: '界面' };
  return c.scores ? Object.entries(c.scores).map(([k, v]) => `${names[k] ?? k} ${v}`).join(' / ') : '';
}

export interface SceneSegments {
  objects: { id: string; found: boolean; box?: { x: number; y: number; w: number; h: number }; note?: string }[];
  regions: Partial<Record<'ground' | 'wall' | 'sky', { x: number; y: number; w: number; h: number }>>;
}

/** 前景 / 背景分割：视觉模型给每个前景物体标出包围框，并标出地面、墙面、天空的代表区域（归一化坐标） */
export async function segmentScene(
  llm: LLM,
  image: Buffer,
  objects: { id: string; name: string; description: string; count: number }[],
): Promise<SceneSegments> {
  const res = await llm.chat({
    system: '你是游戏美术管线中的图像分割师，负责在场景概念图中精确定位物体。',
    messages: [
      {
        role: 'user',
        content: [
          {
            type: 'text',
            text: `这是一张游戏场景概念图。请为下列每个前景物体给出紧贴其完整轮廓的包围框（同一物体有多个时，框出最完整、最清晰、遮挡最少的那一个）；图中找不到的标 found=false。
再给出 ground（一块只有地面材质、没有物体的区域）、wall（一块只有墙面/边界材质的区域，没有可省略）、sky（天空或远景区域，没有可省略）。
坐标为归一化值（0~1），左上角为原点，x/y 为框的左上角，w/h 为宽高。

前景物体：
${objects.map((o) => `- ${o.id}：${o.name}（数量 ${o.count}）${o.description.slice(0, 80)}`).join('\n')}

只输出 JSON 代码块：
\`\`\`json
{"objects": [{"id": "reception-desk", "found": true, "box": {"x": 0.41, "y": 0.38, "w": 0.22, "h": 0.15}}],
 "regions": {"ground": {"x": 0.1, "y": 0.8, "w": 0.3, "h": 0.15}, "wall": {"x": 0.7, "y": 0.2, "w": 0.15, "h": 0.2}, "sky": {"x": 0.0, "y": 0.0, "w": 1.0, "h": 0.12}}}
\`\`\``,
          },
          { type: 'image', mediaType: 'image/png', data: image.toString('base64') },
        ],
      },
    ],
  });
  const raw = extractJson<{ objects?: any[]; regions?: Record<string, any> }>(res.text);
  const c = (v: unknown) => Math.max(0, Math.min(1, Number(v) || 0));
  const box = (b: any) => {
    if (!b || typeof b !== 'object') return undefined;
    const x = c(b.x);
    const y = c(b.y);
    const r = { x, y, w: Math.min(c(b.w), 1 - x), h: Math.min(c(b.h), 1 - y) };
    return r.w >= 0.02 && r.h >= 0.02 ? r : undefined;
  };
  const ids = new Set(objects.map((o) => o.id));
  const found = new Map((raw.objects ?? []).filter((o) => ids.has(String(o?.id))).map((o) => [String(o.id), o]));
  const regions: SceneSegments['regions'] = {};
  for (const k of ['ground', 'wall', 'sky'] as const) {
    const b = box(raw.regions?.[k]);
    if (b) regions[k] = b;
  }
  return {
    objects: objects.map((o) => {
      const r = found.get(o.id);
      const b = r && r.found !== false ? box(r.box) : undefined;
      return { id: o.id, found: !!b, box: b, note: r?.note ? String(r.note) : undefined };
    }),
    regions,
  };
}
