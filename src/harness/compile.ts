import fs from 'node:fs';
import path from 'node:path';
import { blenderAvailable, blenderVersion } from '../blender';
import { resolveModel3DProvider } from '../providers';
import { writeLevelJson } from './level';
import { seedreamAvailable } from '../providers/seedream';
import { resolveUpscaleProvider } from '../providers/upscale';
import { gameDir, type GameState } from '../project/workspace';
import { proceduralEntry, readManifest, upsertManifest } from './manifest';
import { IMAGE_CATEGORIES, MODEL_CATEGORIES, type AssetSpec, type Phase, type ProductionPlan, type Task, type TaskKind } from './types';

export const PHASES: Phase[] = [
  { id: 'pre', title: '预制作', description: '主策划 GDD、美术设定集、资产清单、技术设计与代码里程碑' },
  { id: 'proto', title: '原型与核心玩法', description: '灰盒原型与玩法迭代（与美术生产并行）' },
  { id: 'sceneart', title: '场景美术', description: '场景布局方案 → 白模结构图 → 全局场景概念图（可按意见调整）→ 前景/背景分割 → 前景裁剪超分 → 背景补全、超分与天空盒细化' },
  { id: 'art', title: '美术生产', description: '风格帧 → 概念设计 → 区域超分 → 图生 3D / 贴图制作 → Blender 资产整理（LOD/碰撞盒）→ 优化 → 资产质检' },
  { id: 'scene', title: '场景搭建（Blender）', description: '按关卡布局在 Blender 中布置场景 → 烘焙环境光遮蔽 → 渲染预览与全景 → Nukxon VR 漫游导出' },
  { id: 'integrate', title: '资产集成', description: '用清单中的资产替换灰盒，接入动画与 PBR 材质' },
  { id: 'polish', title: '打磨', description: '反馈、特效、音效、UI 动效与平衡' },
  { id: 'release', title: 'QA 与发布', description: '全量回归、性能与资源预算、视觉终审、发布包与致谢清单' },
];

export const ROLE_OF: Record<TaskKind, string> = {
  sceneconcept: '场景概念设计师',
  segment: '图像分割（视觉模型）',
  backdrop: '背景美术',
  styleframe: '概念设计师',
  concept: '概念设计师',
  texture: '材质美术',
  image: '2D 美术',
  upscale: '图像后期',
  model: '3D 美术 / 技术美术',
  material: '材质美术',
  publish: '技术美术',
  layout: '关卡美术',
  bake: '灯光师',
  render: '灯光师',
  vr: '技术美术',
  code: '游戏程序',
  qa: 'QA',
};

const has3D = (a: AssetSpec) => MODEL_CATEGORIES.includes(a.category);

/** 把设计文档编译成制作任务图（DAG）。纯函数式、可重复执行；任务 id 稳定，已完成的任务状态会保留。 */
export function compileProduction(state: GameState): ProductionPlan {
  const { plan, assets = [] } = state.design;
  if (!plan) throw new Error('缺少技术策划的代码计划，无法编译制作计划');
  const tasks: Task[] = [];
  const add = (t: Task) => tasks.push(t);

  // ---- 美术生产
  const generated = assets.filter((a) => a.source === 'generate');
  const needsStyleframe = generated.some((a) => a.category !== 'texture');
  if (needsStyleframe) {
    add({
      id: 'art.styleframe',
      kind: 'styleframe',
      phase: 'art',
      title: '主视觉风格帧（Key Art）',
      deps: [],
      acceptance: ['体现美术设定集的色板、光照与造型语言', '作为后续所有概念图的风格参考'],
    });
  }
  const styleDep = needsStyleframe ? ['art.styleframe'] : [];
  const artTaskIds: string[] = [];

  // ---- 场景美术：每个场景 概念图 → 分割 → 背景细化；前景资产的概念图从分割结果中提取
  const segmentOf = new Map<string, string>();
  const backdropOf = new Map<string, string>();
  for (const sc of state.design.scenes ?? []) {
    const id = (s: string) => `sceneart.${sc.id}.${s}`;
    add({
      id: id('concept'),
      kind: 'sceneconcept',
      phase: 'sceneart',
      title: `场景「${sc.name}」：全局场景概念图`,
      deps: [],
      softDeps: styleDep,
      params: { sceneId: sc.id },
      acceptance: ['结构与透视合理、比例符合布局方案', '配色符合色板', '所有前景物体清晰完整、互不遮挡', '可在网页「场景设计」中按意见调整'],
    });
    add({
      id: id('segment'),
      kind: 'segment',
      phase: 'sceneart',
      title: `场景「${sc.name}」：前景 / 背景分割`,
      deps: [id('concept')],
      params: { sceneId: sc.id },
      acceptance: ['每个前景物体都有包围框', '标出地面 / 墙面 / 天空区域', '小尺寸裁剪已超分'],
    });
    add({
      id: id('backdrop'),
      kind: 'backdrop',
      phase: 'sceneart',
      title: `场景「${sc.name}」：背景补全、超分与天空盒细化`,
      deps: [id('concept')],
      softDeps: [id('segment')],
      params: { sceneId: sc.id },
      acceptance: ['背景层无前景残留、透视与光照一致', '天空盒为 2:1 且左右可衔接'],
    });
    artTaskIds.push(id('backdrop'));
    for (const f of sc.foreground) if (!segmentOf.has(f.assetId)) segmentOf.set(f.assetId, id('segment'));
    for (const t of sc.background.textures) if (!backdropOf.has(t.assetId)) backdropOf.set(t.assetId, id('backdrop'));
  }

  for (const a of assets) {
    if (a.source === 'procedural') continue;
    const ids = (s: string) => `art.${a.id}.${s}`;
    if (a.source === 'catalog' && has3D(a)) {
      add({
        id: ids('model'),
        kind: 'model',
        phase: 'art',
        title: `${a.name}：资源库模型导入与优化`,
        deps: [],
        assetId: a.id,
        acceptance: [`面数 ≤ ${a.polyBudget ?? '默认预算'}`, '转台预览质检通过'],
      });
      artTaskIds.push(ids('model'));
      continue;
    }
    if (a.source !== 'generate') continue;

    let prev: string;
    if (has3D(a)) {
      const seg = segmentOf.get(a.id);
      add({
        id: ids('concept'),
        kind: 'concept',
        phase: 'art',
        title: seg ? `${a.name}：从场景图提取建模设定图` : `${a.name}：建模用概念设定图`,
        deps: seg ? [] : styleDep,
        softDeps: seg ? [seg, ...styleDep] : undefined,
        assetId: a.id,
        acceptance: seg
          ? ['保持场景中的造型与配色', '单一主体、完整入画、纯色背景', '符合美术设定与描述']
          : ['单一主体、完整入画、纯色背景、均匀光照', '符合美术设定与描述'],
      });
      prev = ids('concept');
    } else if (a.category === 'texture') {
      const bd = backdropOf.get(a.id);
      add({
        id: ids('texture'),
        kind: 'texture',
        phase: 'art',
        title: bd ? `${a.name}：从场景背景细化贴图` : `${a.name}：基础色贴图生成`,
        deps: [],
        softDeps: bd ? [bd] : undefined,
        assetId: a.id,
        acceptance: ['正交平铺视角、无透视无阴影'],
      });
      prev = ids('texture');
    } else {
      add({
        id: ids('image'),
        kind: 'image',
        phase: 'art',
        title: `${a.name}：${a.category === 'skybox' ? '全景天空盒' : 'UI 图形'}生成`,
        deps: styleDep,
        assetId: a.id,
        acceptance: ['符合美术设定'],
      });
      prev = ids('image');
    }

    if (a.upscale) {
      add({
        id: ids('upscale'),
        kind: 'upscale',
        phase: 'art',
        title: `${a.name}：${typeof a.upscale.regions === 'string' ? (a.upscale.regions === 'full' ? '整图' : '关键区域') : `${a.upscale.regions.length} 个指定区域`}超分 ×${a.upscale.factor}`,
        deps: [prev],
        assetId: a.id,
        acceptance: ['超分区域细节清晰、与周围过渡自然'],
      });
      prev = ids('upscale');
    }

    if (has3D(a)) {
      add({
        id: ids('model'),
        kind: 'model',
        phase: 'art',
        title: `${a.name}：图生 3D${a.animations?.length ? ' + 绑骨与动画' : ''} + 优化`,
        deps: [prev],
        assetId: a.id,
        acceptance: [`面数 ≤ ${a.polyBudget ?? '默认预算'}`, `游戏内高度 ${a.targetHeight ?? '-'}m`, '转台预览质检通过'],
      });
      artTaskIds.push(ids('model'));
    } else if (a.category === 'texture') {
      add({
        id: ids('material'),
        kind: 'material',
        phase: 'art',
        title: `${a.name}：无缝化 + PBR 贴图组（法线/粗糙度）`,
        deps: [prev],
        assetId: a.id,
        acceptance: ['接缝分数 ≤ 1.6', '2 的幂次尺寸', '材质球预览质检通过'],
      });
      artTaskIds.push(ids('material'));
    } else if (IMAGE_CATEGORIES.includes(a.category)) {
      add({
        id: ids('publish'),
        kind: 'publish',
        phase: 'art',
        title: `${a.name}：后处理与发布`,
        deps: [prev],
        assetId: a.id,
        acceptance: ['尺寸与格式符合用途'],
      });
      artTaskIds.push(ids('publish'));
    }
  }

  // ---- 场景搭建（Blender）：资产就绪后按关卡布局布置
  const sceneTaskIds: string[] = [];
  if (state.design.level) {
    add({
      id: 'scene.layout',
      kind: 'layout',
      phase: 'scene',
      title: '关卡布置：导入资产、摆放、灯光与观察点',
      deps: [],
      softDeps: artTaskIds,
      acceptance: ['布局中的物体全部落位（缺失资产以几何体替代）', '导出 level.glb 带碰撞/标签元数据', '三角面在预算内'],
    });
    add({
      id: 'scene.bake',
      kind: 'bake',
      phase: 'scene',
      title: '环境光遮蔽烘焙（Cycles，第二套 UV）',
      deps: ['scene.layout'],
      acceptance: ['静态物体都有 AO 贴图', '导出的 glTF 带 occlusionTexture'],
    });
    add({
      id: 'scene.render',
      kind: 'render',
      phase: 'scene',
      title: '预览渲染：俯视平面图、观察点透视图、全景图',
      deps: ['scene.bake'],
      acceptance: ['平面图能看清布局', '预览图构图与氛围符合美术设定'],
    });
    add({
      id: 'scene.vr',
      kind: 'vr',
      phase: 'scene',
      title: 'Nukxon VR 漫游：热点相机与导出',
      deps: ['scene.bake'],
      acceptance: ['VR 观察点已放置热点相机', '生成 Nukxon 就绪的 .blend（插件可用时导出 .nukxon）'],
    });
    sceneTaskIds.push('scene.layout', 'scene.bake', 'scene.render', 'scene.vr');
    writeLevelJson(gameDir(state.name), state.design.level);
  }

  // ---- 代码里程碑
  let prevCode: string | null = null;
  for (const m of plan.milestones) {
    const id = `code.${m.id}`;
    const phase = m.stage === 'integration' ? 'integrate' : m.stage === 'polish' ? 'polish' : 'proto';
    add({
      id,
      kind: 'code',
      phase,
      title: `${m.id} ${m.title}`,
      deps: prevCode ? [prevCode] : [],
      softDeps: m.stage === 'integration' ? [...artTaskIds, ...sceneTaskIds] : undefined,
      milestoneId: m.id,
      acceptance: m.acceptance,
    });
    prevCode = id;
  }

  add({
    id: 'qa.release',
    kind: 'qa',
    phase: 'release',
    title: '全量回归 + 性能预算 + 视觉终审 + 发布包',
    deps: prevCode ? [prevCode] : [],
    softDeps: [...artTaskIds, ...sceneTaskIds],
    acceptance: ['所有自动化场景通过', '无控制台错误与资源 404', '资源与包体在预算内', '终审评分达标'],
  });

  // 程序化资产直接登记到清单，程序员据此实现
  const dir = gameDir(state.name);
  const manifest = readManifest(dir);
  for (const a of assets) {
    if (a.source === 'procedural' && !manifest.assets[a.id]) upsertManifest(dir, proceduralEntry(a, '资产清单规划为程序化实现'));
  }

  for (const t of tasks) state.tasks[t.id] ??= { status: 'pending', attempts: 0 };
  return { phases: PHASES, tasks, compiledAt: new Date().toISOString() };
}

const STATUS_MARK: Record<string, string> = {
  pending: '⬜ 待开始',
  running: '🔄 进行中',
  done: '✅ 完成',
  skipped: '⏭️ 跳过',
  failed: '❌ 失败',
  blocked: '⛔ 阻塞',
};

function toolOf(t: Task): string {
  switch (t.kind) {
    case 'sceneconcept':
      return seedreamAvailable() ? `Seedream${blenderAvailable() ? ' + Blender 白模参考' : ''}` : blenderAvailable() ? '（降级）Blender 白模渲染' : '（降级）跳过';
    case 'segment':
      return '视觉模型定位 + sharp 裁剪 + 超分';
    case 'backdrop':
      return seedreamAvailable() ? `Seedream 补全/细化 + 超分：${resolveUpscaleProvider()}` : '（降级）近似修补 + 超分';
    case 'styleframe':
    case 'concept':
    case 'texture':
    case 'image':
      return seedreamAvailable() ? 'Seedream' : '（降级）程序化/跳过';
    case 'upscale':
      return `超分：${resolveUpscaleProvider()}`;
    case 'model':
      return resolveModel3DProvider() ?? '（降级）资源库/程序化';
    case 'material':
      return 'sharp 无缝化 + Sobel 法线';
    case 'publish':
      return 'sharp';
    case 'layout':
    case 'render':
      return blenderAvailable() ? `Blender ${blenderVersion() ?? ''}（EEVEE）`.trim() : '（降级）跳过，游戏内灰盒';
    case 'bake':
      return blenderAvailable() ? 'Blender Cycles' : '（降级）跳过';
    case 'vr':
      return blenderAvailable() ? 'Blender + Nukxon VR Exporter' : '（降级）跳过';
    case 'code':
      return '编码代理 + 无头验证';
    case 'qa':
      return '验证器 + 视觉评审';
  }
}

/** 人类可读的制作计划与进度（每次任务状态变化都会刷新） */
export function writeProductionDoc(state: GameState) {
  const prod = state.production;
  if (!prod) return;
  const plan = state.design.plan!;
  const lines: string[] = [
    `# 《${plan.title}》制作计划`,
    '',
    `> ${plan.summary}`,
    '',
    `输入：${state.input.kind === 'idea' ? '游戏创意' : `策划稿 ${state.input.source ?? ''}`}　｜　编译时间：${prod.compiledAt}`,
    '',
    '设计文档：[GDD](design/GDD.md) · [美术设定集](design/ART_BIBLE.md) · [资产清单](design/ASSET_LIST.md) · [技术设计](design/TECH_DESIGN.md)',
    '',
  ];
  const counts = Object.values(state.tasks).reduce<Record<string, number>>((m, s) => ((m[s.status] = (m[s.status] ?? 0) + 1), m), {});
  lines.push(`进度：${Object.entries(counts).map(([k, v]) => `${STATUS_MARK[k] ?? k} ${v}`).join('　')}`, '');

  lines.push(`## 阶段 0 · 预制作`, '', PHASES[0].description, '');
  lines.push('| 产出 | 角色 | 状态 |', '|---|---|---|');
  lines.push(`| GDD | 主策划 | ${state.design.gdd ? STATUS_MARK.done : STATUS_MARK.pending} |`);
  lines.push(`| 美术设定集 | 美术总监 | ${state.design.artBible ? STATUS_MARK.done : STATUS_MARK.pending} |`);
  lines.push(`| 资产清单（${state.design.assets?.length ?? 0} 项） | 技术美术 | ${state.design.assets ? STATUS_MARK.done : STATUS_MARK.pending} |`);
  if (state.design.level) lines.push(`| 关卡布局（[LEVEL.md](design/LEVEL.md)） | 关卡设计师 | ${STATUS_MARK.done} |`);
  lines.push(`| 技术设计 + ${plan.milestones.length} 个代码里程碑 | 技术策划 | ${STATUS_MARK.done} |`, '');

  prod.phases.slice(1).forEach((ph, i) => {
    const ts = prod.tasks.filter((t) => t.phase === ph.id);
    if (!ts.length) return;
    lines.push(`## 阶段 ${i + 1} · ${ph.title}`, '', ph.description, '');
    lines.push('| 任务 | 角色 | 工具 | 依赖 | 验收标准 | 状态 | 备注 |', '|---|---|---|---|---|---|---|');
    for (const t of ts) {
      const s = state.tasks[t.id];
      const deps = [...t.deps, ...(t.softDeps?.length ? [`(软依赖 ${t.softDeps.length} 项美术/场景)`] : [])].join('<br>') || '-';
      const note = [
        s?.score !== undefined ? `评分 ${s.score}` : '',
        s?.status === 'skipped' || s?.status === 'blocked' ? (s.summary ?? '') : '',
        ...(s?.notes ?? []).slice(-2),
        s?.error ?? '',
      ]
        .filter(Boolean)
        .join('<br>')
        .replace(/\|/g, '/')
        .slice(0, 300);
      lines.push(`| \`${t.id}\`<br>${t.title} | ${ROLE_OF[t.kind]} | ${toolOf(t)} | ${deps} | ${t.acceptance.join('；')} | ${STATUS_MARK[s?.status ?? 'pending']} | ${note || '-'} |`);
    }
    lines.push('');
  });
  fs.writeFileSync(path.join(gameDir(state.name), 'PRODUCTION.md'), lines.join('\n'));
}
