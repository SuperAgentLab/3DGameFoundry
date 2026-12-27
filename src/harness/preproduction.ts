import fs from 'node:fs';
import path from 'node:path';
import { assetSummary } from '../assets/library';
import { normalizeMilestones, sanitizeContract, sanitizeMilestones, SCENARIO_DOC, type Plan } from '../agent/planner';
import { PATHS, requireRoleModel } from '../config';
import { createLLM } from '../llm';
import type { LLM } from '../llm/types';
import { throwIfAborted } from '../orchestrator/types';
import { resolveModel3DProvider } from '../providers';
import { seedreamAvailable } from '../providers/seedream';
import { TRIPO_ANIMATIONS } from '../providers/tripo';
import { gameDir, saveState, type GameState } from '../project/workspace';
import { color, extractJson, log, timestamp, truncate } from '../util';
import { levelMarkdown, levelSummary, sanitizeLevel, validateLevel, writeLevelJson, type LevelLayout } from './level';
import { mainScene, sanitizeScenes, sceneBrief, scenesMarkdown } from './scenes';
import type { ArtBible, AssetCategory, AssetSource, AssetSpec, SceneDesign, UiTheme } from './types';

const SCOPE_RULES = `技术栈固定：TypeScript + Three.js + Vite 的单页网页 3D 游戏，离线运行，无后端、无联网对战、无付费服务。
目标是一个 5~15 分钟可完整游玩、有明确目标与胜负条件的作品；宁可小而精，也不要大而全。`;

/** 预制作各角色的原始输出存档目录（runs/<game>/preproduction/），解析失败时便于排查 */
let rawOutputDir: string | null = null;

async function ask(llm: LLM, system: string, user: string): Promise<string> {
  const res = await llm.chat({ system, messages: [{ role: 'user', content: [{ type: 'text', text: user }] }] });
  if (rawOutputDir) {
    const role = (system.match(/一名(?:资深)?(?:游戏)?([^（(]+)/)?.[1] ?? 'role').replace(/[\s/]+/g, '');
    fs.mkdirSync(rawOutputDir, { recursive: true });
    fs.writeFileSync(path.join(rawOutputDir, `${timestamp()}-${role}.md`), res.text);
  }
  return res.text;
}

/** 交互式修改：在当前版本基础上按用户意见改，附加在各角色提示词末尾 */
export function revisionBlock(current: string, feedback: string): string {
  return `

===== 当前版本 =====
${truncate(current, 16000)}

===== 用户修改意见 =====
${feedback}

请在当前版本基础上按用户意见修改：意见涉及的部分认真修改，未提及的内容尽量保持不变（包括 id 与命名，避免下游重做）。仍按上面要求的格式完整输出。`;
}

const withRevision = (prompt: string, revision?: string) => (revision ? prompt + revision : prompt);

function markdownBeforeJson(text: string): string {
  const i = text.search(/```json/);
  return (i >= 0 ? text.slice(0, i) : text).trim();
}

// ---------------------------------------------------------------- 主策划

/** 交给下游角色的 GDD 上下文长度（细化后的 GDD 较长） */
const GDD_CONTEXT = 32000;

const DESIGNER_SYSTEM = `你是一名资深游戏主策划（Lead Game Designer），擅长把创意落成可以直接交给美术、关卡、程序分工执行的游戏设计文档（GDD）。
${SCOPE_RULES}

GDD 必须包含以下章节（Markdown，中文），每章都要具体到可以直接实现：
1. 高概念：一句话卖点；体验目标与情感曲线（玩家在开局/中段/结尾分别感受到什么）；目标玩家画像；参考作品及各自借鉴的具体机制
2. 设计支柱：3 条，每条写明「因此要做 / 因此不做」
3. 世界观与叙事：背景设定、主要角色关系、叙事呈现方式（文本量控制在可实现范围）
4. 核心循环：秒级 / 分钟级 / 整局，各写出「玩家动作 → 系统反馈 → 奖励/代价」
5. 操作方案：完整按键表（按键 | 动作 | 生效条件 | 备注），必须支持纯键盘游玩；镜头操作
6. 玩家角色：属性数值表（移动速度、跳跃高度、生命、体力等，带单位）与能力列表（每项能力的参数、冷却、解锁时机）
7. 敌人 / NPC / 障碍设定卡：每个一张卡——外观、行为状态机（状态与切换条件）、感知范围、数值、出现场景与数量、玩家应对方式
8. 道具与交互物：表格（名称 | 外观 | 效果 | 数值 | 出现位置与数量 | 拾取/交互反馈）
9. 数值与经济：计分规则、货币/成长、关键公式；完整数值表；难度参数表（随时间/关卡变化）
10. 场景与关卡：场景清单（1~4 个），每个场景写出——功能定位、尺寸（米）、分区（每区的位置、用途、玩法）、关键地标与视觉焦点、玩家动线、玩法节拍、主要静态物体（前景）与背景层次（天空/远景/地面/墙体）、氛围/时间/光照/主色调；整局节奏曲线表（按分钟）
11. 任务与内容清单：主线/支线（触发条件 | 目标 | 奖励 | 失败条件）
12. UI/UX：逐个界面（开始、HUD、暂停、对话/提示、胜利、失败、设置）列出元素、屏幕位置、交互与过渡；HUD 元素表
13. 新手引导与场景可读性：前 2 分钟逐步教学设计（每一步教什么、如何提示、何时判定学会）；引导设计表——区域命名与指示牌（位置 | 文字 | 指向）、需要名字标签的物体/NPC/交互物（名称 | 标签文字 | 显示距离）、目标指引链（目标 | 屏幕指引方式：任务面板/目标标记/地面路线 | 完成后切到哪个目标）、交互提示（物体 | 按键 | 提示文字 | 触发距离）、迷路兜底（多久没进展时显示路线）
14. 视听方向：美术风格关键词、色调与光照；音效清单表（事件 | 描述 | 风格）；音乐方向
15. 胜负条件、失败惩罚与重试
16. 难度曲线与平衡：表格化，写明调参旋钮
17. 范围与取舍：MVP 必做 / 可选 / 明确不做
18. 验收指标：可被自动测试或人工试玩验证的体验与技术指标

写作要求：所有数值给出具体数字与单位，不写"适中""若干""较快"这类空泛描述；能用表格的用表格；各章之间的命名、数值、数量必须一致。`;

const GDD_REVIEW_SYSTEM = `你是一名严格的策划评审（Design Reviewer），负责检查 GDD 是否细致到可以直接交给美术、关卡、程序分工执行。
检查：章节是否齐全；数值是否具体（有数字与单位）；敌人/道具/场景是否每项都有完整设定；场景章节是否写清分区、地标、动线、前景物体与背景层次；
UI 是否逐界面说明；引导章节是否给出区域指示牌、名字标签、目标指引链与交互提示（第一次玩的玩家能否不看说明就知道去哪、做什么）；章节之间的命名与数值是否矛盾；范围是否超出 5~15 分钟的单页网页游戏。`;

export async function designerFromIdea(llm: LLM, idea: string): Promise<string> {
  return ask(llm, DESIGNER_SYSTEM, `游戏创意：${idea}\n\n请把它扩写为完整的 GDD。直接输出 Markdown。`);
}

export async function designerFromDocument(llm: LLM, doc: string): Promise<string> {
  return ask(
    llm,
    DESIGNER_SYSTEM,
    `下面是用户提供的游戏策划稿。请将其规范化为上述章节结构的 GDD：
- 用户原稿中的所有设定、数值、命名必须保留，不得删改或"优化"掉；
- 原稿缺失的章节按其设计意图补全；
- 原稿范围超出能力时，在"范围与取舍"中给出 MVP 切分，其余内容标为后续版本（不要删除）；
- 文末增加"补全说明"章节，逐条列出你补充或假设的内容。
直接输出 Markdown。

===== 用户策划稿 =====
${doc}`,
  );
}

export async function designerRevise(llm: LLM, gdd: string, feedback: string): Promise<string> {
  return ask(
    llm,
    DESIGNER_SYSTEM,
    `下面是当前的 GDD 与用户的修改意见。请输出修改后的完整 GDD（Markdown，章节结构不变）。${revisionBlock(gdd, feedback)}\n直接输出 Markdown。`,
  );
}

/** 策划自检：找出缺失、空泛、矛盾之处 */
export async function reviewGdd(llm: LLM, gdd: string): Promise<{ score: number; issues: string[] }> {
  const text = await ask(
    llm,
    GDD_REVIEW_SYSTEM,
    `GDD：
${truncate(gdd, GDD_CONTEXT)}

请逐章检查，列出需要补全或细化的具体问题（指明章节与缺什么，最多 15 条，按重要性排序）。评分 0~10，8 分及以上表示已足够细致。只输出 JSON 代码块：
\`\`\`json
{"score": 6, "issues": ["7. 敌人设定卡：巡逻机器人缺少感知范围与追击速度", "..."]}
\`\`\``,
  );
  const raw = extractJson<{ score?: number; issues?: unknown[] }>(text);
  return { score: Math.max(0, Math.min(10, Number(raw.score) || 0)), issues: Array.isArray(raw.issues) ? raw.issues.map(String).slice(0, 15) : [] };
}

/** GDD 细化：评审 → 按问题补全，最多 GDD_REVIEW_ROUNDS 轮（默认 1，设为 0 关闭） */
async function refineGdd(llm: LLM, state: GameState, write: () => void, forced = false) {
  const rounds = Math.max(forced ? 1 : 0, Number(process.env.GDD_REVIEW_ROUNDS ?? 1) || 0);
  const d = state.design;
  for (let i = 1; i <= rounds; i++) {
    log.step(`预制作 · 策划评审：检查 GDD 细致度（第 ${i}/${rounds} 轮）`);
    const r = await reviewGdd(llm, d.gdd!);
    (d.gddReview ??= []).push({ round: i, score: r.score, issues: r.issues });
    log.info(`  评分 ${r.score}/10${r.issues.length ? `，${r.issues.length} 个问题：${r.issues.slice(0, 3).join('；')}` : ''}`);
    if (r.score >= 8 || !r.issues.length) break;
    log.step('预制作 · 主策划：按评审意见补全细化 GDD');
    d.gdd = await designerRevise(llm, d.gdd!, `策划评审发现以下问题，请逐条补全细化（保持已有设定不变，只补充与修正）：\n${r.issues.map((x) => `- ${x}`).join('\n')}`);
    write();
  }
}

// ---------------------------------------------------------------- 美术总监

const ART_DIRECTOR_SYSTEM = `你是一名游戏美术总监（Art Director），负责为 AI 资产管线制定美术设定集（Art Bible）。
资产将由 Seedream 生成概念图和贴图，由 Tripo / 混元3D 从概念图生成 3D 模型，最终在 Three.js（PBR、实时阴影）中渲染。
因此设定必须：风格统一、可被文字精确描述、适合实时渲染（偏低多边形/风格化通常比照片写实更稳定）。`;

const DEFAULT_UI_THEME: UiTheme = {
  primary: '#ffc83d',
  accent: '#4fc3f7',
  danger: '#ff5a5f',
  success: '#5bd67a',
  text: '#f4f6fa',
  panel: 'rgba(16, 22, 32, 0.72)',
  panelBorder: 'rgba(255, 255, 255, 0.14)',
  font: "'PingFang SC', 'Microsoft YaHei', 'Noto Sans CJK SC', system-ui, sans-serif",
  radius: 10,
  style: 'clean',
};

function sanitizeUiTheme(raw: any): UiTheme | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const cssColor = (v: unknown, d: string) =>
    typeof v === 'string' && /^(#[0-9a-f]{3,8}|rgba?\([\d\s.,%]+\)|hsla?\([\d\s.,%deg]+\))$/i.test(v.trim()) ? v.trim() : d;
  const t = DEFAULT_UI_THEME;
  return {
    primary: cssColor(raw.primary, t.primary),
    accent: cssColor(raw.accent, t.accent),
    danger: cssColor(raw.danger, t.danger),
    success: cssColor(raw.success, t.success),
    text: cssColor(raw.text, t.text),
    panel: cssColor(raw.panel, t.panel),
    panelBorder: cssColor(raw.panelBorder, t.panelBorder),
    font: t.font,
    radius: raw.radius === undefined || !Number.isFinite(Number(raw.radius)) ? t.radius : Math.min(24, Math.max(0, Number(raw.radius))),
    style: ['clean', 'scifi', 'cartoon', 'fantasy', 'retro'].includes(raw.style) ? raw.style : t.style,
  };
}

/** 美术设定里的 UI 主题写入游戏目录，engine/UI.ts 在构建时读取 */
export function writeUiTheme(gameDirPath: string, theme: UiTheme | undefined) {
  if (!theme) return;
  const p = path.join(gameDirPath, 'src', 'generated', 'theme.json');
  if (!fs.existsSync(path.dirname(p))) return;
  fs.writeFileSync(p, JSON.stringify(theme, null, 2) + '\n');
}

export async function artDirector(llm: LLM, gdd: string, revision?: string): Promise<{ bible: ArtBible; markdown: string }> {
  const text = await ask(
    llm,
    ART_DIRECTOR_SYSTEM,
    withRevision(`GDD：
${truncate(gdd, GDD_CONTEXT)}

请输出：
1. 美术设定集 Markdown（风格定义、色板及用途、光照与时间、材质规范、造型语言、角色规范、场景规范、UI 风格、参考方向）；
2. 一个 \`\`\`json 代码块：
{
  "styleName": "风格名",
  "keywords": ["风格化低多边形", "..."],
  "palette": [{"name": "主色", "hex": "#4A90D9", "usage": "主角与可交互物"}],   // 5~8 色
  "lighting": "光照描述",
  "materials": "材质规范（粗糙度、金属度、是否手绘纹理等）",
  "shapeLanguage": "造型语言",
  "characterRules": "角色设计规范（比例、轮廓、面部等）",
  "environmentRules": "场景设计规范",
  "uiStyle": "UI 风格",
  "uiTheme": {"primary": "#FFC83D", "accent": "#4FC3F7", "danger": "#FF5A5F", "success": "#5BD67A", "text": "#F4F6FA",
              "panel": "rgba(16, 22, 32, 0.72)", "panelBorder": "rgba(255, 255, 255, 0.14)", "radius": 10, "style": "clean"},
              // 游戏内 HUD 主题：颜色取自色板并保证在场景上可读（panel 为半透明深色或浅色底，text 与 panel 对比度足够）；radius 为圆角像素（0 为硬朗科幻，12+ 为圆润卡通）；style 为 clean/scifi/cartoon/fantasy/retro 之一
  "promptPrefix": "所有图像生成共用的中文风格前缀（一两句）",
  "negativeRules": ["写实照片", "复杂背景", "..."]
}`, revision),
  );
  const raw = extractJson<any>(text);
  const arr = (v: unknown) => (Array.isArray(v) ? v.map(String) : []);
  const bible: ArtBible = {
    styleName: String(raw.styleName ?? '风格化'),
    keywords: arr(raw.keywords),
    palette: Array.isArray(raw.palette)
      ? raw.palette
          .filter((p: any) => /^#?[0-9a-f]{6}$/i.test(String(p?.hex ?? '')))
          .map((p: any) => ({ name: String(p.name ?? ''), hex: String(p.hex).startsWith('#') ? p.hex : `#${p.hex}`, usage: String(p.usage ?? '') }))
      : [],
    lighting: String(raw.lighting ?? ''),
    materials: String(raw.materials ?? ''),
    shapeLanguage: String(raw.shapeLanguage ?? ''),
    characterRules: String(raw.characterRules ?? ''),
    environmentRules: String(raw.environmentRules ?? ''),
    uiStyle: String(raw.uiStyle ?? ''),
    uiTheme: sanitizeUiTheme(raw.uiTheme),
    promptPrefix: String(raw.promptPrefix ?? ''),
    negativeRules: arr(raw.negativeRules),
  };
  return { bible, markdown: markdownBeforeJson(text) };
}

// ---------------------------------------------------------------- 技术美术

const TECH_ARTIST_SYSTEM = `你是一名技术美术（Technical Artist），负责把 GDD 和美术设定拆成可生产的资产清单，并为每个资产选择生产方式与技术规格。

生产方式 source：
- "generate"：AI 生成。3D 类（character/creature/prop/vehicle/environment）走「Seedream 概念图 → 区域超分 → Tripo/混元3D 图生 3D → 优化 → 质检」；texture 走「Seedream → 无缝化 → 2 的幂次 → 派生法线/粗糙度」；skybox/ui 走「Seedream → 后处理」。
- "catalog"：使用免费资源库中的现成模型（必须填写清单中存在的 catalogId）。
- "procedural"：由程序员用代码生成（几何体、粒子、简单道具、地形高度等），适合几何简单或数量多的东西。

规格约束（实时渲染预算）：
- 三角面预算 polyBudget：主角 8000~20000，敌人/生物 5000~12000，道具 500~4000，载具 8000~15000，场景件 2000~20000；
- textureSize：512 / 1024 / 2048（贴图默认 1024）；
- targetHeight：游戏内真实高度（米），主角约 1.6~2；
- 角色/生物的 animations 只能从以下预设中选：${TRIPO_ANIMATIONS.join(', ')}；
- 贴图 tileable=true 时给出 repeatMeters（一次平铺覆盖的米数）；
- upscale：只对需要细节的关键资产使用。例如主角概念图的面部/徽章区域：{"factor":2,"regions":[{"x":0.3,"y":0.05,"w":0.4,"h":0.3,"reason":"面部"}]}（坐标为归一化，左上为原点）；不确定区域时用 "auto"；整图用 "full"；
- 生成类 3D 资产不超过 8 个，生成类贴图不超过 6 张，天空盒最多 1 张；core 资产优先保证质量。`;

const CATEGORIES = new Set<AssetCategory>(['character', 'creature', 'prop', 'vehicle', 'environment', 'texture', 'skybox', 'ui']);
const SOURCES = new Set<AssetSource>(['generate', 'catalog', 'procedural']);

export function sanitizeAssets(raw: unknown): AssetSpec[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: AssetSpec[] = [];
  for (const a of raw as any[]) {
    let id = String(a?.id ?? '').toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-|-$/g, '');
    if (!id || !CATEGORIES.has(a.category)) continue;
    while (seen.has(id)) id += '-2';
    seen.add(id);
    const num = (v: unknown) => (typeof v === 'number' && v > 0 ? v : undefined);
    let upscale: AssetSpec['upscale'];
    if (a.upscale && typeof a.upscale === 'object') {
      const regions = a.upscale.regions;
      upscale = {
        factor: Math.min(4, Math.max(2, Number(a.upscale.factor) || 2)),
        regions:
          regions === 'auto' || regions === 'full'
            ? regions
            : Array.isArray(regions)
              ? regions
                  .filter((r: any) => [r?.x, r?.y, r?.w, r?.h].every((v) => typeof v === 'number'))
                  .map((r: any) => ({ x: clamp01(r.x), y: clamp01(r.y), w: clamp01(r.w), h: clamp01(r.h), reason: r.reason }))
              : 'auto',
      };
    }
    out.push({
      id,
      name: String(a.name ?? id),
      category: a.category,
      description: String(a.description ?? ''),
      gameplayRole: String(a.gameplayRole ?? ''),
      source: SOURCES.has(a.source) ? a.source : 'procedural',
      catalogId: a.catalogId ? String(a.catalogId) : undefined,
      priority: a.priority === 'nice' ? 'nice' : 'core',
      targetHeight: num(a.targetHeight),
      polyBudget: num(a.polyBudget),
      textureSize: num(a.textureSize),
      animations: Array.isArray(a.animations) ? a.animations.map(String).filter((x: string) => TRIPO_ANIMATIONS.includes(x)) : undefined,
      tileable: a.category === 'texture' ? a.tileable !== false : undefined,
      repeatMeters: num(a.repeatMeters),
      upscale,
      promptHints: a.promptHints ? String(a.promptHints) : undefined,
    });
  }
  return out;
}

const clamp01 = (v: number) => Math.max(0, Math.min(1, v));

export async function technicalArtist(llm: LLM, gdd: string, bible: ArtBible, revision?: string): Promise<AssetSpec[]> {
  const providers = `当前可用：图像生成 ${seedreamAvailable() ? 'Seedream 可用' : '不可用'}；3D 生成 ${resolveModel3DProvider() ?? '不可用'}。
（不可用时仍可规划 generate，管线会自动降级到资源库或程序化，但请更多考虑 catalog 与 procedural）`;
  const text = await ask(
    llm,
    TECH_ARTIST_SYSTEM,
    withRevision(`GDD：
${truncate(gdd, GDD_CONTEXT)}

美术设定：${JSON.stringify(bible)}

免费资源库（id（名称））：${assetSummary()}

${providers}

请先用 Markdown 表格简述资产清单与取舍理由，然后输出 \`\`\`json 代码块：
{ "assets": [ {
  "id": "hero", "name": "主角", "category": "character", "description": "外观的具体描述（体型、服装、配色、标志特征）",
  "gameplayRole": "玩家角色", "source": "generate", "priority": "core",
  "targetHeight": 1.8, "polyBudget": 15000, "textureSize": 1024, "animations": ["idle", "walk", "run", "jump"],
  "upscale": {"factor": 2, "regions": "auto"}, "promptHints": "可选：额外提示词"
}, {
  "id": "ground-grass", "name": "草地", "category": "texture", "description": "...", "gameplayRole": "主地面",
  "source": "generate", "priority": "core", "tileable": true, "repeatMeters": 4, "textureSize": 1024
} ] }`, revision),
  );
  const raw = extractJson<any>(text);
  const assets = sanitizeAssets(raw.assets ?? raw);
  if (!assets.length) throw new Error('技术美术没有给出有效的资产清单');
  return assets;
}

// ---------------------------------------------------------------- 场景设计师

const SCENE_DESIGNER_SYSTEM = `你是一名资深场景设计师（Environment / Scene Designer），负责为每个游戏场景制定详细的场景布局方案。
方案会驱动后续流程：先按方案用 Seedream 生成一张结构与配色合理的全局场景概念图（用户可交互调整）→ 视觉模型把概念图分割成前景物体与背景 →
前景物体逐个提取后经 Tripo/混元3D 图生 3D → 背景细化为天空盒与地面/墙面贴图（必要时超分）→ 关卡设计师按方案生成可游玩的关卡布局。

规则：
- 场景 1~4 个，与 GDD「场景与关卡」一致；必须且只能有一个 main=true（可游玩的主关卡）；
- 每个场景 3~8 个前景物体：体积明显、轮廓清晰、适合单独建模的静态物体（建筑件、家具、设备、地标、植物、岩石等）。不要把角色、敌人、可拾取物、地面、墙面、天空当作前景物体；
- 前景物体的 assetId 优先引用资产清单中 environment/prop/vehicle 类的资产；清单中没有就写一个新的 id，并给出 category（prop/environment/vehicle），会自动加入资产清单；
- 每个前景物体的 description 写清可用于建模的外观（造型、材质、配色、标志特征），size 为真实尺寸（米）；
- 背景分为天空、远景、地面、墙体/边界四层；background.textures 列出需要从背景细化的地面/墙面贴图（引用清单中 texture 资产或新 id），region 只能是 "ground"（地面）或 "wall"（墙面/围合）；
- camera 描述全局概念图的视角：必须能同时看清所有前景物体与主要分区（通常为高处 30°~45° 斜俯视），物体之间不要互相遮挡；
- 配色取自美术设定色板，给出该场景的主色（3~6 个 hex）。`;

export async function sceneDesigner(
  llm: LLM,
  gdd: string,
  bible: ArtBible,
  assets: AssetSpec[],
  revision?: string,
): Promise<{ scenes: SceneDesign[]; assets: AssetSpec[]; markdown: string }> {
  const usable = assets
    .filter((a) => ['environment', 'prop', 'vehicle', 'texture'].includes(a.category))
    .map((a) => `${a.id}（${a.name}，${a.category}，${a.source}${a.targetHeight ? `，高 ${a.targetHeight}m` : ''}）：${a.description.slice(0, 60)}`)
    .join('\n');
  const text = await ask(
    llm,
    SCENE_DESIGNER_SYSTEM,
    withRevision(`GDD：
${truncate(gdd, GDD_CONTEXT)}

美术设定：${bible.styleName}；${bible.keywords.join('、')}；光照 ${bible.lighting}；场景规范 ${bible.environmentRules}
色板：${bible.palette.map((c) => `${c.name} ${c.hex}（${c.usage}）`).join('；')}

资产清单中可用于场景的资产：
${usable || '无'}

请先为每个场景写详细的布局方案（Markdown：功能定位、尺寸、分区表、玩家动线、视线与地标、前景物体表、背景层次、光照与配色、概念图构图），然后输出 \`\`\`json 代码块：
{ "scenes": [ {
  "id": "lobby", "name": "大堂", "main": true, "purpose": "开场教学与接取任务", "size": [50, 30],
  "mood": "明亮、忙碌的现代办公", "timeOfDay": "上午", "lighting": "冷白主光 + 暖黄点光", "palette": ["#E8ECEF", "#3A6EA5", "#F2B134"],
  "camera": "东南角高处 40° 斜俯视，看向大堂中央，前台位于画面中心偏上",
  "flow": "南侧入口 → 前台接任务 → 东侧电梯厅",
  "zones": [ {"name": "入口区", "position": "南侧", "description": "旋转门与雨棚", "gameplay": "出生点、教学提示"} ],
  "landmarks": ["中央前台上方的公司 Logo 墙"],
  "foreground": [ {"id": "reception-desk", "name": "前台", "assetId": "reception-desk", "category": "prop",
                   "description": "弧形白色前台，木纹台面，正面蓝色灯带", "placement": "大堂中央偏北，正对入口",
                   "size": [5, 1.1, 1.6], "count": 1, "importance": "hero"} ],
  "background": { "sky": "透过玻璃幕墙可见的晴朗天空", "far": "城市天际线", "ground": "浅灰抛光大理石地砖", "walls": "玻璃幕墙与白色石材墙",
                  "textures": [ {"assetId": "lobby-floor", "region": "ground", "description": "浅灰抛光大理石地砖", "repeatMeters": 2},
                                {"assetId": "lobby-wall-stone", "region": "wall", "description": "米白色石材墙面", "repeatMeters": 3} ] }
} ] }`, revision),
  );
  const r = sanitizeScenes(extractJson<any>(text), assets);
  if (!r.scenes.length) throw new Error('场景设计师没有给出有效的场景方案');
  return { scenes: r.scenes, assets: r.assets, markdown: scenesMarkdown(r.scenes, markdownBeforeJson(text), r.changes) };
}

// ---------------------------------------------------------------- 关卡设计师

const LEVEL_DESIGNER_SYSTEM = `你是一名资深关卡设计师（Level Designer），负责把 GDD 的「关卡与场景设计」落成精确的关卡布局数据。
布局会由 Blender 自动布置成场景（导入模型、烘焙 AO、渲染预览、导出 VR 漫游），游戏代码读取同一份数据生成标记点与碰撞。

坐标约定：单位米，Y 向上，地面是 XZ 平面（y=0），原点在场地中心，-Z 为北/前方；position 是物体底部中心；rotationY 为绕 Y 轴角度（度）。

规则：
- objects 只放静态物体（建筑、墙、地标、树、石头、平台、装饰）。assetId 只能引用资产清单中 environment/prop/vehicle 类的 id（模型），或 texture 类 id（贴到 box/plane 几何体上）；没有合适资产就用 shape（box/cylinder/sphere/plane）+ 色板颜色做几何体；
- 会动/会被拾取/会生成的东西（玩家、敌人、金币、道具、终点、触发区）一律用 markers 表示，不要放进 objects；移动路线用 paths；
- 必须有且只有一个 type="spawn" 的标记；所有标记与路径必须在场地边界内，且不得落在有碰撞体的物体内部；
- 场地四周如需围墙，用 tags 包含 "wall-boundary" 的长方体；
- 布局要服务玩法：留出清晰的主路径与开阔的战斗/收集区域，地标帮助定位，避免死角；数量与 GDD 的数值表一致；
- viewpoints：2~3 个 purpose="preview"（高处俯瞰，用于渲染预览图），3~6 个 purpose="vr"（人眼高度约 1.6m，用于 VR 漫游热点）；
- 静态物体总数控制在 80 个以内（重复的小道具宁可少放，游戏代码可以按标记点批量生成）。
- 输出要精简：布局思路不超过 15 行；JSON 紧凑书写（每个物体/标记/牌子占一行，不要缩进展开），不要输出 JSON 以外的第二份数据。
- GDD 与场景方案中的坐标若和「-Z 为北」的约定冲突，以 GDD 的数值为准，在布局思路中用一句话说明即可，不要反复推敲。

材质与氛围（没有贴图资产的几何体会用程序化 PBR 材质渲染）：
- 几何体物体和 ground 填 surface：concrete / plaster / tiles / planks / brick / metal / carpet / grass / asphalt / fabric / stone / plastic / sand，color 用色板颜色给材质染色；
- 不同功能的地面用不同 surface 的 plane 区分（广场铺砖、道路沥青、草地），让玩家一眼看出可走区域与分区；
- environment.preset：outdoor（白天室外）/ indoor（室内，无天空）/ night（夜景，提高自发光与泛光）。

引导与可读性（评审会以第一次进入的玩家视角检查）：
- zones：把场地划分为 2~6 个命名区域（rect 为 [中心 x, 中心 z, 宽, 深]），玩家进入时会显示区域名；
- signs：在每个区域入口、岔路口和出生点附近放实体指示牌（style：post 立牌 / wall 墙牌 / hanging 吊牌 / floor 地面文字；text ≤ 8 个字，sub 写方向或说明，如"→ 北侧瞭望塔"）；文字面朝本地 +Z，rotationY 让牌面朝向玩家来的方向；
- label：地标物体（高塔、大门、主建筑）和关键标记（goal/exit/npc/key/pickup/door/switch/chest/shop/checkpoint/poi 等）都要填玩家可见的名字（≤ 8 个字），标记可加 icon（一个 emoji）；
- routes：从出生点到主要目标/终点的推荐路线（3~10 个点，避开碰撞体），教程或迷路时在地面显示箭头；
- 远处要有可见的地标作为方向锚点。`;

export async function levelDesigner(
  llm: LLM,
  gdd: string,
  bible: ArtBible,
  assets: AssetSpec[],
  name: string,
  revision?: string,
  scene?: SceneDesign,
): Promise<{ level: LevelLayout; markdown: string; issues: string[] }> {
  const usable = assets
    .filter((a) => ['environment', 'prop', 'vehicle', 'texture'].includes(a.category))
    .map((a) => `${a.id}（${a.name}，${a.category}${a.targetHeight ? `，高 ${a.targetHeight}m` : ''}）`)
    .join('、');
  const prompt = `GDD：
${truncate(gdd, GDD_CONTEXT)}

色板：${bible.palette.map((c) => `${c.name} ${c.hex}（${c.usage}）`).join('；')}
可用静态资产：${usable || '无（全部用几何体）'}
其他资产（只能作为标记的视觉，不要放进 objects）：${assets.filter((a) => !['environment', 'prop', 'vehicle', 'texture'].includes(a.category)).map((a) => a.id).join('、') || '无'}
${
  scene
    ? `
场景布局方案（必须遵循：场地尺寸、分区位置、动线与地标按方案落位；每个前景物体都要用对应 assetId 放进 objects，数量与尺寸一致；地面/墙面优先使用方案中的贴图）：
${sceneBrief(scene)}
背景贴图：${scene.background.textures.map((t) => `${t.assetId}（${t.region}）`).join('、') || '无'}
`
    : ''
}
请先用 Markdown 简述布局思路（分区、主路径、节奏、地标），然后输出 \`\`\`json 代码块：
{
  "bounds": {"width": 40, "depth": 40},
  "ground": {"assetId": "可选 texture id", "color": "#5a7a3a", "surface": "grass"},
  "ambient": {"sky": "#a8c4e0", "ground": "#3a3a2a", "intensity": 1.0},
  "sun": {"direction": [-0.5, -1, -0.3], "color": "#fff4e0", "intensity": 2.5},
  "environment": {"preset": "outdoor"},
  "objects": [ {"id": "tower-n", "assetId": "watchtower", "size": [3, 6, 3], "position": [0, 0, -15], "rotationY": 0, "collider": "box", "label": "瞭望塔"},
               {"id": "plaza", "shape": "plane", "size": [14, 0.02, 14], "position": [0, 0, 4], "surface": "tiles", "color": "#d8d2c4", "collider": "none"},
               {"id": "wall-e", "shape": "box", "size": [1, 2, 40], "position": [20, 0, 0], "surface": "brick", "color": "#7a6a5a", "collider": "box", "tags": ["wall-boundary"]} ],
  "markers": [ {"id": "spawn", "type": "spawn", "position": [0, 0, 12], "rotationY": 180}, {"id": "coin1", "type": "coin", "position": [5, 0.6, 3]},
               {"id": "exit", "type": "goal", "position": [6, 0, -17], "label": "出口", "icon": "🚪"} ],
  "paths": [ {"id": "patrol-a", "points": [[-8, 0, -8], [8, 0, -8], [8, 0, 8]], "loop": true} ],
  "zones": [ {"id": "plaza", "name": "中央广场", "rect": [0, 4, 14, 14]}, {"id": "north", "name": "北部塔区", "rect": [0, -14, 20, 10]} ],
  "signs": [ {"id": "sign-start", "text": "中央广场", "sub": "↑ 北部塔区", "position": [2.5, 0, 10], "rotationY": 0, "style": "post"},
             {"id": "sign-north", "text": "北部塔区", "sub": "出口在塔后", "position": [-3, 0, -9], "rotationY": 0, "style": "post"} ],
  "routes": [ {"id": "main", "label": "前往出口", "points": [[0, 0, 12], [0, 0, 0], [5, 0, -10], [6, 0, -17]]} ],
  "viewpoints": [ {"id": "overview", "position": [25, 22, 25], "lookAt": [0, 0, 0], "purpose": "preview"},
                  {"id": "plaza", "position": [0, 1.6, 6], "lookAt": [0, 1.6, -10], "purpose": "vr"} ]
}`;
  let text = await ask(llm, LEVEL_DESIGNER_SYSTEM, withRevision(prompt, revision));
  let level = sanitizeLevel(extractJson<any>(text), assets, name);
  let issues = validateLevel(level);
  if (issues.length) {
    log.warn(`关卡布局校验发现 ${issues.length} 个问题，请关卡设计师修正一次`);
    const fixed = await ask(
      llm,
      LEVEL_DESIGNER_SYSTEM,
      `${prompt}\n\n你上一版布局：\n\`\`\`json\n${JSON.stringify(level)}\n\`\`\`\n\n自动校验发现以下问题：\n${issues.map((i) => `- ${i}`).join('\n')}\n\n请修正后重新输出完整的 \`\`\`json 布局（先用一两句话说明改动）。`,
    );
    try {
      const next = sanitizeLevel(extractJson<any>(fixed), assets, name);
      const nextIssues = validateLevel(next);
      if (nextIssues.length <= issues.length) {
        level = next;
        issues = nextIssues;
        text = fixed;
      }
    } catch (e) {
      log.warn(`关卡修正版解析失败，保留原布局：${(e as Error).message}`);
    }
  }
  return { level, markdown: levelMarkdown(level, issues, markdownBeforeJson(text)), issues };
}

// ---------------------------------------------------------------- 技术策划

export const TECH_LEAD_SYSTEM = `你是一名游戏技术策划 / 主程（Tech Lead），负责把 GDD 拆成 AI 程序员可以逐个实现、可自动验证的代码里程碑，并撰写技术设计。
${SCOPE_RULES}

里程碑规则（3~6 个，不含资产集成，集成里程碑会自动插入）：
- stage="prototype"：m1 必须是灰盒原型（场景、光照、可操控的玩家、相机、HUD、getState 契约中 since=m1 的字段），全部用程序化几何体，颜色取自美术色板；
  m1 的关卡必须通过 engine/Level.ts 的 buildLevel() 从 src/generated/level.json 构建（出生点、标记、路径、碰撞都读布局，不要硬编码坐标），
  相机必须使用 engine/CameraRig.ts（第一/第三人称同步渲染：V 切换主视角，C 切换 单视图/画中画/分屏）；
- stateContract 必须包含 view.main（"first"|"third"）与 view.mode（"single"|"pip"|"split"），since=m1；m1 至少一个场景验证 V/C 切换后 view 字段变化；
- 引导（engine/Guide.ts + engine/UI.ts）：stateContract 必须包含 guide.objective（当前目标文字，没有为 null）与 ui.prompt（当前按键提示，没有为 null），since 为第一个有目标的里程碑；
  至少一个场景断言完成目标后 guide.objective 改变（op "changed"），有交互物时至少一个场景走到交互物旁断言 ui.prompt 非空（op "exists"）；
  每个 gameplay/integration/polish 里程碑的验收标准里写明本阶段的引导要求（任务面板、目标标记、名字标签、交互提示、区域名）；
- stage="gameplay"：逐步加入核心玩法（敌人、收集、计分、关卡、胜负、开始/结算界面）；
- stage="polish"：资产集成之后的打磨（粒子与打击反馈、镜头效果、音效（WebAudio 合成）、UI 动效、难度平衡）；
- 每个里程碑 1~3 个自动化场景。
${SCENARIO_DOC}`;

export async function techLead(llm: LLM, gdd: string, assets: AssetSpec[], level?: LevelLayout, revision?: string): Promise<{ plan: Plan; techDesign: string }> {
  const assetBrief = assets.map((a) => `${a.id}（${a.name}，${a.category}，${a.source}）`).join('、');
  const text = await ask(
    llm,
    TECH_LEAD_SYSTEM,
    withRevision(`GDD：
${truncate(gdd, GDD_CONTEXT)}

资产清单：${assetBrief}
${level ? `关卡布局（src/generated/level.json）：${levelSummary(level)}\n` : ''}

请输出：
1. 技术设计文档 Markdown：模块划分（src/game/ 下的文件与职责）、游戏状态机、场景图结构、碰撞与物理方案、相机方案、输入映射、性能预算（三角面、Draw Call、贴图内存、目标帧率）、getState 契约说明；
2. 一个 \`\`\`json 代码块：
{
  "title": "游戏名", "summary": "一句话玩法", "genre": "类型", "controls": ["WASD 移动", "Space 跳跃"],
  "stateContract": [ {"path": "player.x", "description": "玩家坐标 x", "since": "m1"} ],
  "milestones": [ {"id": "m1", "title": "灰盒原型", "stage": "prototype", "goal": "...", "acceptance": ["..."], "scenarios": [ ... ]} ]
}`, revision),
  );
  const raw = extractJson<any>(text);
  const milestones = normalizeMilestones(sanitizeMilestones(raw.milestones));
  if (milestones.length < 2) throw new Error('技术策划没有给出有效的里程碑');
  const plan: Plan = {
    title: String(raw.title ?? '未命名游戏'),
    summary: String(raw.summary ?? ''),
    genre: String(raw.genre ?? ''),
    controls: Array.isArray(raw.controls) ? raw.controls.map(String) : [],
    stateContract: sanitizeContract(raw.stateContract, milestones[0].id),
    milestones,
  };
  return { plan, techDesign: markdownBeforeJson(text) };
}

// ---------------------------------------------------------------- 编排

function designDir(name: string) {
  const d = path.join(gameDir(name), 'design');
  fs.mkdirSync(d, { recursive: true });
  return d;
}

export function assetListMarkdown(assets: AssetSpec[]): string {
  const rows = assets.map(
    (a) =>
      `| ${a.id} | ${a.name} | ${a.category} | ${a.source}${a.catalogId ? `（${a.catalogId}）` : ''} | ${a.priority} | ${a.targetHeight ?? '-'} | ${a.polyBudget ?? '-'} | ${a.textureSize ?? '-'} | ${a.animations?.join(', ') ?? '-'} | ${a.upscale ? `×${a.upscale.factor} ${typeof a.upscale.regions === 'string' ? a.upscale.regions : `${a.upscale.regions.length} 区域`}` : '-'} | ${a.description.replace(/\|/g, '/')} |`,
  );
  return `# 资产清单\n\n| ID | 名称 | 类别 | 生产方式 | 优先级 | 高度(m) | 面数预算 | 贴图 | 动画 | 超分 | 描述 |\n|---|---|---|---|---|---|---|---|---|---|---|\n${rows.join('\n')}\n`;
}

export type DesignTarget = 'gdd' | 'art' | 'assets' | 'scenes' | 'level' | 'tech';
/** 预制作文档的上下游顺序 */
export const DESIGN_ORDER: DesignTarget[] = ['gdd', 'art', 'assets', 'scenes', 'level', 'tech'];

/** 某个文档的当前版本（交给角色在此基础上修改） */
function currentVersion(d: GameState['design'], target: DesignTarget): string {
  switch (target) {
    case 'gdd':
      return d.gdd ?? '';
    case 'art':
      return `${d.artBibleMarkdown ?? ''}\n\n\`\`\`json\n${JSON.stringify(d.artBible, null, 1)}\n\`\`\``;
    case 'assets':
      return `\`\`\`json\n${JSON.stringify({ assets: d.assets }, null, 1)}\n\`\`\``;
    case 'scenes':
      return `\`\`\`json\n${JSON.stringify({ scenes: d.scenes }, null, 1)}\n\`\`\``;
    case 'level':
      return `\`\`\`json\n${JSON.stringify(d.level)}\n\`\`\``;
    case 'tech':
      return `${d.techDesign ?? ''}\n\n\`\`\`json\n${JSON.stringify(d.plan)}\n\`\`\``;
  }
}

export interface PreproductionOptions {
  force?: Exclude<DesignTarget, 'gdd'>[];
  /** 交互式修改：目标文档 + 用户意见（目标文档会被重做，其余按 force 决定） */
  revise?: { target: DesignTarget; feedback: string };
  /** 对已有 GDD 再做一次策划评审与细化 */
  refineGdd?: boolean;
  /** 取消信号 */
  signal?: AbortSignal;
}

/**
 * 预制作：主策划（+ 策划评审细化）→ 美术总监 → 技术美术 → 场景设计师 → 关卡设计师 → 技术策划。
 * 每一步完成即存档，已有结果的步骤会跳过（支持断点续跑；用户也可以手改 design/ 下的文档后 replan）。
 */
export async function runPreproduction(state: GameState, opts: PreproductionOptions = {}) {
  throwIfAborted(opts.signal);
  const ref = requireRoleModel('planner');
  const llm = createLLM(ref);
  const dir = designDir(state.name);
  const d = state.design;
  const force = new Set<DesignTarget>(opts.force ?? []);
  rawOutputDir = path.join(PATHS.runs, state.name, 'preproduction');
  const step = (title: string) => {
    throwIfAborted(opts.signal);
    log.step(`预制作 · ${title}（${ref.provider}:${ref.model}）`);
  };
  const rev = (target: DesignTarget) => (opts.revise?.target === target ? revisionBlock(currentVersion(d, target), opts.revise.feedback) : undefined);
  if (opts.revise) force.add(opts.revise.target);

  const writeGdd = () => {
    fs.writeFileSync(path.join(dir, 'GDD.md'), d.gdd + '\n');
    saveState(state);
  };
  if (!d.gdd) {
    step(state.input.kind === 'idea' ? '主策划：由创意扩写 GDD' : '主策划：规范化并补全策划稿');
    d.gdd = state.input.kind === 'idea' ? await designerFromIdea(llm, state.input.text) : await designerFromDocument(llm, state.input.text);
    writeGdd();
    await refineGdd(llm, state, writeGdd);
    saveState(state);
  } else if (opts.revise?.target === 'gdd') {
    step('主策划：按修改意见修订 GDD');
    d.gdd = await designerRevise(llm, d.gdd, opts.revise.feedback);
    writeGdd();
  }
  if (opts.refineGdd) await refineGdd(llm, state, writeGdd, true);

  if (!d.artBible || force.has('art')) {
    step(rev('art') ? '美术总监：按修改意见修订美术设定集' : '美术总监：美术设定集');
    const { bible, markdown } = await artDirector(llm, d.gdd, rev('art'));
    d.artBible = bible;
    d.artBibleMarkdown = markdown;
    fs.writeFileSync(path.join(dir, 'ART_BIBLE.md'), markdown + '\n');
    writeUiTheme(gameDir(state.name), bible.uiTheme);
    saveState(state);
  }

  if (!d.assets || force.has('assets')) {
    step(rev('assets') ? '技术美术：按修改意见修订资产清单' : '技术美术：资产清单与规格');
    d.assets = await technicalArtist(llm, d.gdd, d.artBible, rev('assets'));
    fs.writeFileSync(path.join(dir, 'ASSET_LIST.md'), assetListMarkdown(d.assets));
    saveState(state);
  }

  if (!d.scenes || force.has('scenes')) {
    step(rev('scenes') ? '场景设计师：按修改意见修订场景布局方案' : '场景设计师：场景布局方案');
    const r = await sceneDesigner(llm, d.gdd, d.artBible, d.assets, rev('scenes'));
    d.scenes = r.scenes;
    d.scenesMarkdown = r.markdown;
    if (r.assets.length !== d.assets.length || r.assets.some((a, i) => a.source !== d.assets![i]?.source)) {
      d.assets = r.assets;
      fs.writeFileSync(path.join(dir, 'ASSET_LIST.md'), assetListMarkdown(d.assets));
    }
    fs.writeFileSync(path.join(dir, 'SCENES.md'), r.markdown);
    saveState(state);
  }

  if (!d.level || force.has('level')) {
    step(rev('level') ? '关卡设计师：按修改意见修订关卡布局' : '关卡设计师：关卡布局');
    const { level, markdown, issues } = await levelDesigner(llm, d.gdd, d.artBible, d.assets, state.name, rev('level'), mainScene(d));
    d.level = level;
    fs.writeFileSync(path.join(dir, 'LEVEL.md'), markdown);
    writeLevelJson(gameDir(state.name), level);
    if (issues.length) log.warn(`关卡布局仍有 ${issues.length} 个问题（见 design/LEVEL.md），程序员会在实现时规避`);
    saveState(state);
  }

  if (!d.plan || force.has('tech')) {
    step(rev('tech') ? '技术策划：按修改意见修订技术设计' : '技术策划：技术设计与代码里程碑');
    const { plan, techDesign } = await techLead(llm, d.gdd, d.assets, d.level, rev('tech'));
    d.plan = plan;
    d.techDesign = techDesign;
    fs.writeFileSync(path.join(dir, 'TECH_DESIGN.md'), techDesign + '\n');
    saveState(state);
  }

  const p = d.plan!;
  log.info(color.bold(`\n《${p.title}》${p.genre ? `（${p.genre}）` : ''}  ${p.summary}`));
  log.info(`美术：${d.artBible.styleName}｜${d.artBible.palette.map((c) => c.hex).join(' ')}`);
  log.info(`资产：${d.assets.length} 个（生成 ${d.assets.filter((a) => a.source === 'generate').length}，资源库 ${d.assets.filter((a) => a.source === 'catalog').length}，程序化 ${d.assets.filter((a) => a.source === 'procedural').length}）`);
  if (d.scenes) log.info(`场景：${d.scenes.map((s) => `${s.name}${s.main ? '（主关卡）' : ''} 前景 ${s.foreground.length}`).join('、')}`);
  if (d.level) log.info(`关卡：${levelSummary(d.level)}`);
  log.info(`代码里程碑：${p.milestones.map((m) => `${m.id} ${m.title}`).join(' → ')}`);
}

/** 用户手改了 design/GDD.md 时读回 */
export function reloadGddFromDisk(state: GameState): boolean {
  const f = path.join(gameDir(state.name), 'design', 'GDD.md');
  if (!fs.existsSync(f)) return false;
  const text = fs.readFileSync(f, 'utf8').trim();
  if (text && text !== state.design.gdd?.trim()) {
    state.design.gdd = text;
    return true;
  }
  return false;
}
