import type { VisualReport } from './visual';

export type Step =
  /** 按住一个键 ms 毫秒（key 使用 KeyboardEvent.code，如 KeyW、ArrowUp、Space、ShiftLeft） */
  | { type: 'key'; key: string; ms?: number }
  /** 同时按住多个键 */
  | { type: 'keys'; keys: string[]; ms?: number }
  /** 快速点按一个键若干次 */
  | { type: 'press'; key: string; times?: number }
  | { type: 'wait'; ms: number }
  /** 在画面坐标点击（默认画面中心，视口 1280x720） */
  | { type: 'click'; x?: number; y?: number }
  /** 从画面中心拖动鼠标 */
  | { type: 'mouseMove'; dx: number; dy: number; steps?: number };

export type ExpectOp =
  | 'exists'
  | 'truthy'
  | 'falsy'
  | 'eq'
  | 'neq'
  | 'gt'
  | 'gte'
  | 'lt'
  | 'lte'
  | 'changed'
  | 'unchanged'
  | 'increased'
  | 'decreased';

export interface Expectation {
  /** getState() 返回对象中的路径，如 player.position.z */
  path: string;
  op: ExpectOp;
  value?: unknown;
}

export interface Scenario {
  name: string;
  /** 测试参数，以 URL 查询串传给游戏，例如 "skipMenu=1&timeLimit=8"（游戏用 URLSearchParams 读取） */
  query?: string;
  steps: Step[];
  expect: Expectation[];
}

export interface ScenarioResult {
  name: string;
  ok: boolean;
  details: string[];
  screenshot?: string;
}

export interface VerifyReport {
  ok: boolean;
  typecheck: { ok: boolean; output: string };
  build: { ok: boolean; output: string };
  runtime: {
    ok: boolean;
    ran: boolean;
    ready: boolean;
    blank: boolean;
    fps?: number;
    errors: string[];
    warnings: string[];
    failedRequests: string[];
    missingStatePaths: string[];
    initialState?: unknown;
  };
  scenarios: ScenarioResult[];
  screenshots: string[];
  /** 画面指标、画面问题与高画质效果图 */
  visual?: VisualReport;
  durationMs: number;
}
