import type { GameState } from '../../src/project/workspace';

export type { GameState };

export interface JobInfo {
  kind: 'create' | 'revise' | 'replan' | 'run' | 'improve' | 'scene';
  label: string;
  startedAt: string;
  endedAt?: string;
  exitCode?: number | null;
  stopped?: boolean;
  running: boolean;
}

export interface Progress {
  total: number;
  finished: number;
  counts: Record<string, number>;
  percent: number;
}

export interface GameSummary {
  name: string;
  title: string | null;
  summary: string | null;
  genre: string | null;
  createdAt: string;
  input: { kind: 'idea' | 'gdd'; text: string };
  stage: string;
  progress: Progress;
  job: JobInfo | null;
  /** 在终端中直接运行的命令（非本界面启动） */
  external: string | null;
  cover: string | null;
}

export interface Docs {
  gdd: string | null;
  source: string | null;
  art: string | null;
  assets: string | null;
  scenes: string | null;
  level: string | null;
  tech: string | null;
  production: string | null;
  qa: string | null;
  credits: string | null;
}

export interface GameDetail {
  name: string;
  pending?: boolean;
  state: GameState;
  summary: GameSummary;
  job: JobInfo | null;
  docs: Docs;
  sceneArt?: SceneArt[];
  /** 是否配置了 Seedream（场景概念图按意见调整需要） */
  imageGen?: boolean;
  hasDist: boolean;
  hasRelease: boolean;
}

export interface SceneArt {
  id: string;
  concept: string | null;
  current: number;
  versions: { v: number; at: string; source: 'seedream' | 'graybox'; feedback?: string; score?: number; summary?: string; url: string | null }[];
  graybox: string | null;
  grayboxPlan: string | null;
  overlay: string | null;
  segments: unknown;
  crops: { id: string; name: string; assetId: string; url: string | null; found: boolean | null }[];
  background: string | null;
  backdrop: string | null;
}

export interface GalleryGroup {
  id: string;
  title: string;
  kind: 'asset' | 'scene' | 'code' | 'preview';
  images: { url: string; name: string; mtime: number }[];
}

export interface UIConfig {
  models: Record<string, string | null>;
  providers: unknown;
  blender: string | null;
  nukxon: string | null;
}
