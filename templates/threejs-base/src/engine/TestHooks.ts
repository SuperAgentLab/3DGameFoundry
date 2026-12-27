export interface GameTestHooks {
  /** 初始化（含资源加载）完成后为 true */
  ready: boolean;
  /** 返回可 JSON 序列化的游戏状态，供自动化测试读取 */
  getState: () => unknown;
}

declare global {
  interface Window {
    __game?: GameTestHooks;
  }
}

export function exposeTestHooks(getState: () => unknown) {
  window.__game = { ready: false, getState };
}

export function markReady() {
  if (window.__game) window.__game.ready = true;
}
