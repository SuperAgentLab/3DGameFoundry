import type { Plan } from '../agent/planner';
import type { Region } from '../media/image';
import type { LevelLayout } from './level';

/** 美术设定集：所有图像/模型生成共享的风格约束，保证整套资产风格统一 */
export interface ArtBible {
  styleName: string;
  keywords: string[];
  palette: { name: string; hex: string; usage: string }[];
  lighting: string;
  materials: string;
  shapeLanguage: string;
  characterRules: string;
  environmentRules: string;
  uiStyle: string;
  /** 游戏内 UI 主题（写入 src/generated/theme.json，由 engine/UI.ts 读取） */
  uiTheme?: UiTheme;
  /** 每条生成提示词的统一前缀 */
  promptPrefix: string;
  /** 统一的禁止项（Seedream 不支持负向提示词，会写进正向提示词的"避免"部分） */
  negativeRules: string[];
}

export interface UiTheme {
  primary: string;
  accent: string;
  danger: string;
  success: string;
  text: string;
  panel: string;
  panelBorder: string;
  font: string;
  radius: number;
  style: string;
}

export type AssetCategory = 'character' | 'creature' | 'prop' | 'vehicle' | 'environment' | 'texture' | 'skybox' | 'ui';
export type AssetSource = 'generate' | 'catalog' | 'procedural';

export const MODEL_CATEGORIES: AssetCategory[] = ['character', 'creature', 'prop', 'vehicle', 'environment'];
export const IMAGE_CATEGORIES: AssetCategory[] = ['skybox', 'ui'];

export interface UpscaleSpec {
  factor: number;
  /** 'full' 整图；'auto' 由视觉模型挑选关键区域；或显式给出归一化区域 */
  regions: Region[] | 'auto' | 'full';
}

export interface AssetSpec {
  id: string;
  name: string;
  category: AssetCategory;
  description: string;
  gameplayRole: string;
  source: AssetSource;
  catalogId?: string;
  priority: 'core' | 'nice';
  /** 3D：游戏内高度（米） */
  targetHeight?: number;
  /** 3D：三角面预算 */
  polyBudget?: number;
  /** 贴图最长边 */
  textureSize?: number;
  /** 3D 角色/生物：需要的动画（Tripo 预设名） */
  animations?: string[];
  /** 贴图：是否需要无缝平铺 */
  tileable?: boolean;
  /** 贴图：一次平铺覆盖的世界尺寸（米） */
  repeatMeters?: number;
  upscale?: UpscaleSpec;
  /** 额外的提示词细节 */
  promptHints?: string;
}

/** 场景中的前景物体：从全局场景图中分割出来，走图生 3D */
export interface SceneForeground {
  id: string;
  name: string;
  /** 对应资产清单中的 3D 资产 */
  assetId: string;
  /** 外观描述（造型、材质、配色、标志特征） */
  description: string;
  /** 在场景中的位置与朝向（文字描述，例如"大堂中央偏北，正对入口"） */
  placement: string;
  /** [宽, 高, 深]（米） */
  size: [number, number, number];
  count: number;
  importance: 'hero' | 'normal';
}

/** 场景布局方案（场景设计师产出）：概念图生成、前景/背景拆分与关卡布局都以它为准 */
export interface SceneDesign {
  id: string;
  name: string;
  /** 是否为可游玩的主关卡（对应 design.level） */
  main: boolean;
  purpose: string;
  size: { width: number; depth: number };
  mood: string;
  timeOfDay: string;
  lighting: string;
  palette: string[];
  /** 全局概念图的视角与构图 */
  camera: string;
  /** 玩家动线 */
  flow: string;
  zones: { name: string; position: string; description: string; gameplay: string }[];
  landmarks: string[];
  foreground: SceneForeground[];
  background: {
    sky: string;
    far: string;
    ground: string;
    walls: string;
    /** 从背景中细化的贴图（对应资产清单中的 texture 资产） */
    textures: { assetId: string; region: 'ground' | 'wall' }[];
  };
}

export interface GameDesign {
  gdd?: string;
  /** GDD 自检记录（每轮评审发现的问题） */
  gddReview?: { round: number; score: number; issues: string[] }[];
  artBible?: ArtBible;
  artBibleMarkdown?: string;
  assets?: AssetSpec[];
  /** 场景布局方案 */
  scenes?: SceneDesign[];
  scenesMarkdown?: string;
  /** 关卡布局（关卡设计师产出，Blender 布置、游戏代码读取） */
  level?: LevelLayout;
  plan?: Plan;
  techDesign?: string;
}

export type TaskKind =
  | 'sceneconcept'
  | 'segment'
  | 'backdrop'
  | 'styleframe'
  | 'concept'
  | 'texture'
  | 'image'
  | 'upscale'
  | 'model'
  | 'material'
  | 'publish'
  | 'layout'
  | 'bake'
  | 'render'
  | 'vr'
  | 'code'
  | 'qa';

export type Lane = 'art' | 'scene' | 'code' | 'qa';

export interface Task {
  id: string;
  kind: TaskKind;
  phase: string;
  title: string;
  /** 硬依赖：必须成功（done/skipped） */
  deps: string[];
  /** 软依赖：只需结束（任何终态），用于"美术失败也不阻塞集成" */
  softDeps?: string[];
  assetId?: string;
  milestoneId?: string;
  params?: Record<string, unknown>;
  acceptance: string[];
}

export interface Phase {
  id: string;
  title: string;
  description: string;
}

export interface ProductionPlan {
  phases: Phase[];
  tasks: Task[];
  compiledAt: string;
}

export type TaskStatus = 'pending' | 'running' | 'done' | 'skipped' | 'failed' | 'blocked';

export interface TaskState {
  status: TaskStatus;
  attempts: number;
  startedAt?: string;
  finishedAt?: string;
  summary?: string;
  error?: string;
  score?: number;
  notes?: string[];
  artifacts?: string[];
}

export interface GameInput {
  kind: 'idea' | 'gdd';
  text: string;
  /** 策划稿来源文件 */
  source?: string;
}
