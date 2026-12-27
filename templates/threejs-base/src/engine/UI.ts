import themeData from '../generated/theme.json';

/**
 * 游戏 UI 组件库（纯 HTML/CSS，离线可用）。主题来自 src/generated/theme.json（美术总监按美术设定生成，不要手改）。
 *
 * 常用：
 *   const ui = createUI();
 *   const hp = ui.bar('hp', { label: '生命', color: 'danger', max: 100 });  hp.set(80);
 *   const coins = ui.counter('coins', { icon: '🪙', label: '金币' });       coins.set(3, 10);
 *   ui.objective('收集金币', ['找到 10 枚金币', '回到出口']); ui.completeStep(0);
 *   ui.prompt('E', '与 人事小雅 交谈'); ui.hidePrompt();
 *   ui.toast('获得 文件袋', 'success'); ui.banner('中央广场', '收集区');
 *   ui.controls([['WASD', '移动'], ['Shift', '冲刺'], ['E', '交互']]);
 *   ui.screen({ title, subtitle, lines, hint, kind: 'menu' | 'win' | 'lose' | 'pause' }); ui.hideScreen();
 *   getState() 里加入 ui: ui.state()
 */
export interface Theme {
  primary: string;
  accent: string;
  danger: string;
  success: string;
  text: string;
  panel: string;
  panelBorder: string;
  font: string;
  radius: number;
  style?: string;
}

export const theme: Theme = themeData as Theme;

type Tone = 'primary' | 'accent' | 'danger' | 'success' | 'neutral';

const CSS = `
:root {
  --ui-primary: ${theme.primary}; --ui-accent: ${theme.accent}; --ui-danger: ${theme.danger}; --ui-success: ${theme.success};
  --ui-text: ${theme.text}; --ui-panel: ${theme.panel}; --ui-border: ${theme.panelBorder}; --ui-radius: ${theme.radius}px;
  --ui-font: ${theme.font};
}
#hud, .ui-layer, #overlay { font-family: var(--ui-font); color: var(--ui-text); }
.ui-layer { position: fixed; inset: 0; pointer-events: none; z-index: 10; }
.ui-panel { background: var(--ui-panel); border: 1px solid var(--ui-border); border-radius: var(--ui-radius);
  backdrop-filter: blur(6px); box-shadow: 0 6px 24px rgba(0,0,0,.28); }
#hud { position: fixed; top: 16px; left: 16px; font-size: 15px; line-height: 1.6; white-space: pre-line; pointer-events: none; z-index: 10;
  padding: 10px 14px; text-shadow: 0 1px 2px rgba(0,0,0,.6); }
#hud:empty { display: none; }
.ui-stats { position: absolute; top: 16px; left: 16px; display: flex; flex-direction: column; gap: 8px; min-width: 220px; padding: 12px 14px; }
.ui-stats:empty { display: none; }
.ui-bar { display: grid; grid-template-columns: 52px 1fr 44px; align-items: center; gap: 8px; font-size: 13px; }
.ui-bar .track { height: 10px; border-radius: 6px; background: rgba(255,255,255,.12); overflow: hidden; }
.ui-bar .fill { height: 100%; border-radius: 6px; transition: width .25s ease, background .25s; }
.ui-bar .val { text-align: right; opacity: .85; font-variant-numeric: tabular-nums; }
.ui-counter { display: flex; align-items: center; gap: 8px; font-size: 15px; font-weight: 600; }
.ui-counter .icon { font-size: 18px; width: 22px; text-align: center; }
.ui-counter .num { font-variant-numeric: tabular-nums; }
.ui-counter.pop .num { animation: ui-pop .35s ease; }
@keyframes ui-pop { 0% { transform: scale(1); } 40% { transform: scale(1.45); color: var(--ui-primary); } 100% { transform: scale(1); } }
.ui-objective { position: absolute; top: 16px; right: 16px; width: 280px; padding: 12px 16px; }
.ui-objective h3 { margin: 0 0 6px; font-size: 12px; letter-spacing: .12em; color: var(--ui-primary); font-weight: 700; }
.ui-objective .title { font-size: 16px; font-weight: 700; margin-bottom: 6px; }
.ui-objective ul { margin: 0; padding: 0; list-style: none; font-size: 13px; }
.ui-objective li { padding: 3px 0 3px 22px; position: relative; opacity: .9; }
.ui-objective li::before { content: ''; position: absolute; left: 2px; top: 7px; width: 10px; height: 10px; border: 2px solid var(--ui-primary); border-radius: 3px; }
.ui-objective li.done { opacity: .5; text-decoration: line-through; }
.ui-objective li.done::before { background: var(--ui-success); border-color: var(--ui-success); }
.ui-objective li.current { font-weight: 600; opacity: 1; }
.ui-prompt { position: absolute; left: 50%; bottom: 22%; transform: translateX(-50%); display: none; align-items: center; gap: 10px;
  padding: 10px 18px; font-size: 16px; font-weight: 600; }
.ui-prompt.show { display: flex; animation: ui-rise .2s ease; }
.ui-key { display: inline-flex; min-width: 26px; height: 26px; padding: 0 6px; align-items: center; justify-content: center; border-radius: 6px;
  background: var(--ui-text); color: #111; font-weight: 800; font-size: 13px; box-shadow: 0 3px 0 rgba(0,0,0,.45); }
.ui-toasts { position: absolute; left: 50%; top: 18%; transform: translateX(-50%); display: flex; flex-direction: column; align-items: center; gap: 8px; }
.ui-toast { padding: 8px 18px; font-size: 15px; font-weight: 600; animation: ui-rise .25s ease; border-left: 4px solid var(--ui-accent); }
.ui-toast.success { border-left-color: var(--ui-success); } .ui-toast.danger { border-left-color: var(--ui-danger); } .ui-toast.primary { border-left-color: var(--ui-primary); }
.ui-toast.out { opacity: 0; transition: opacity .4s; }
@keyframes ui-rise { from { opacity: 0; transform: translate(-50%, 8px); } to { opacity: 1; transform: translate(-50%, 0); } }
.ui-toasts .ui-toast { animation-name: ui-fade; } @keyframes ui-fade { from { opacity: 0; } to { opacity: 1; } }
.ui-banner { position: absolute; left: 50%; top: 26%; transform: translateX(-50%); text-align: center; opacity: 0; transition: opacity .5s; }
.ui-banner.show { opacity: 1; }
.ui-banner .t { font-size: 40px; font-weight: 800; letter-spacing: .08em; text-shadow: 0 3px 12px rgba(0,0,0,.6); }
.ui-banner .s { font-size: 15px; opacity: .85; margin-top: 4px; text-shadow: 0 2px 6px rgba(0,0,0,.6); }
.ui-banner .line { width: 160px; height: 2px; margin: 8px auto 0; background: linear-gradient(90deg, transparent, var(--ui-primary), transparent); }
.ui-controls { position: absolute; left: 16px; bottom: 16px; display: flex; flex-wrap: wrap; gap: 10px; max-width: 60%; padding: 8px 12px; font-size: 13px; }
.ui-controls span { display: inline-flex; align-items: center; gap: 6px; opacity: .9; }
.ui-flash { position: absolute; inset: 0; opacity: 0; transition: opacity .35s; background: radial-gradient(ellipse at center, transparent 45%, var(--ui-danger) 130%); }
.ui-flash.on { opacity: .85; transition: none; }
#overlay { position: fixed; inset: 0; display: none; align-items: center; justify-content: center; flex-direction: column; z-index: 20; text-align: center;
  background: radial-gradient(ellipse at center, rgba(10,14,22,.55), rgba(5,8,14,.85)); }
#overlay .card { padding: 34px 48px; min-width: 360px; max-width: 560px; }
#overlay h1 { margin: 0 0 8px; font-size: 52px; font-weight: 900; letter-spacing: .06em; text-shadow: 0 4px 18px rgba(0,0,0,.5); }
#overlay.win h1 { color: var(--ui-success); } #overlay.lose h1 { color: var(--ui-danger); } #overlay.menu h1 { color: var(--ui-primary); }
#overlay p { margin: 0 0 16px; font-size: 17px; opacity: .9; }
#overlay .lines { display: grid; grid-template-columns: auto auto; gap: 6px 18px; justify-content: center; margin: 10px 0 20px; font-size: 14px; text-align: left; }
#overlay .hint { display: inline-block; margin-top: 6px; padding: 10px 22px; border-radius: 999px; background: var(--ui-primary); color: #111; font-weight: 800;
  animation: ui-pulse 1.4s ease-in-out infinite; }
@keyframes ui-pulse { 50% { transform: scale(1.06); } }
`;

function ensureStyles() {
  if (document.getElementById('ui-theme')) return;
  const style = document.createElement('style');
  style.id = 'ui-theme';
  style.textContent = CSS;
  document.head.append(style);
}

const toneColor = (t: Tone | string) => (t === 'neutral' ? 'var(--ui-text)' : ['primary', 'accent', 'danger', 'success'].includes(t) ? `var(--ui-${t})` : t);

function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls: string, parent?: HTMLElement): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  e.className = cls;
  parent?.append(e);
  return e;
}

export interface Bar {
  set(value: number, max?: number): void;
}
export interface Counter {
  set(value: number, total?: number): void;
}

export class GameUI {
  readonly root: HTMLDivElement;
  private readonly stats: HTMLDivElement;
  private readonly objectiveEl: HTMLDivElement;
  private readonly promptEl: HTMLDivElement;
  private readonly toastsEl: HTMLDivElement;
  private readonly bannerEl: HTMLDivElement;
  private readonly controlsEl: HTMLDivElement;
  private readonly flashEl: HTMLDivElement;
  private steps: { text: string; done: boolean }[] = [];
  private objectiveTitle: string | null = null;
  private promptText: string | null = null;
  private bannerText: string | null = null;
  private lastToast: string | null = null;
  private bannerTimer = 0;
  private screenKind: string | null = null;

  constructor() {
    ensureStyles();
    this.root = el('div', 'ui-layer', document.body);
    this.stats = el('div', 'ui-stats ui-panel', this.root);
    this.objectiveEl = el('div', 'ui-objective ui-panel', this.root);
    this.objectiveEl.style.display = 'none';
    this.promptEl = el('div', 'ui-prompt ui-panel', this.root);
    this.toastsEl = el('div', 'ui-toasts', this.root);
    this.bannerEl = el('div', 'ui-banner', this.root);
    this.controlsEl = el('div', 'ui-controls ui-panel', this.root);
    this.controlsEl.style.display = 'none';
    this.flashEl = el('div', 'ui-flash', this.root);
  }

  /** 状态条（生命、体力、进度）。color 用主题色名或 CSS 颜色 */
  bar(id: string, o: { label: string; color?: Tone | string; max?: number }): Bar {
    const row = el('div', 'ui-bar', this.stats);
    row.dataset.id = id;
    el('span', 'label', row).textContent = o.label;
    const track = el('div', 'track', row);
    const fill = el('div', 'fill', track);
    fill.style.background = toneColor(o.color ?? 'primary');
    const val = el('span', 'val', row);
    let max = o.max ?? 100;
    return {
      set(v: number, m?: number) {
        if (m !== undefined) max = m;
        const pct = Math.max(0, Math.min(1, v / max));
        fill.style.width = `${pct * 100}%`;
        val.textContent = `${Math.round(v)}`;
        fill.style.filter = pct < 0.25 ? 'saturate(1.6) brightness(1.2)' : '';
      },
    };
  }

  /** 计数器（金币、分数、时间）。数值变大时有弹跳动画 */
  counter(id: string, o: { icon?: string; label?: string; format?: (v: number, total?: number) => string }): Counter {
    const row = el('div', 'ui-counter', this.stats);
    row.dataset.id = id;
    el('span', 'icon', row).textContent = o.icon ?? '•';
    if (o.label) el('span', 'label', row).textContent = o.label;
    const num = el('span', 'num', row);
    let last: number | null = null;
    return {
      set(v: number, total?: number) {
        const text = o.format ? o.format(v, total) : total !== undefined ? `${v} / ${total}` : `${v}`;
        if (num.textContent !== text) num.textContent = text;
        if (last !== null && v > last) {
          row.classList.remove('pop');
          void row.offsetWidth;
          row.classList.add('pop');
        }
        last = v;
      },
    };
  }

  /** 右上角任务追踪：标题 + 步骤列表（当前步骤加粗） */
  objective(title: string, steps: string[] = []) {
    this.objectiveTitle = title;
    this.steps = steps.map((text) => ({ text, done: false }));
    this.renderObjective();
  }

  completeStep(index: number) {
    if (this.steps[index]) this.steps[index].done = true;
    this.renderObjective();
  }

  clearObjective() {
    this.objectiveTitle = null;
    this.steps = [];
    this.renderObjective();
  }

  private renderObjective() {
    const o = this.objectiveEl;
    if (!this.objectiveTitle) {
      o.style.display = 'none';
      return;
    }
    o.style.display = 'block';
    o.innerHTML = '';
    el('h3', '', o).textContent = '当前目标';
    el('div', 'title', o).textContent = this.objectiveTitle;
    const ul = el('ul', '', o);
    const current = this.steps.findIndex((s) => !s.done);
    this.steps.forEach((s, i) => {
      const li = el('li', s.done ? 'done' : i === current ? 'current' : '', ul);
      li.textContent = s.text;
    });
  }

  /** 屏幕下方的交互提示，例如 prompt('E', '打开 储物柜') */
  prompt(key: string, text: string) {
    const full = `[${key}] ${text}`;
    if (this.promptText === full) return;
    this.promptText = full;
    this.promptEl.innerHTML = '';
    el('span', 'ui-key', this.promptEl).textContent = key;
    el('span', '', this.promptEl).textContent = text;
    this.promptEl.classList.add('show');
  }

  hidePrompt() {
    if (this.promptText === null) return;
    this.promptText = null;
    this.promptEl.classList.remove('show');
  }

  /** 短暂提示（拾取、任务更新、警告） */
  toast(text: string, tone: Tone = 'accent', ms = 2200) {
    this.lastToast = text;
    const t = el('div', `ui-toast ui-panel ${tone}`, this.toastsEl);
    t.textContent = text;
    while (this.toastsEl.children.length > 3) this.toastsEl.firstElementChild?.remove();
    setTimeout(() => t.classList.add('out'), ms);
    setTimeout(() => {
      t.remove();
      if (this.lastToast === text && !this.toastsEl.children.length) this.lastToast = null;
    }, ms + 450);
  }

  /** 大字横幅（进入区域、关卡开始、阶段切换） */
  banner(title: string, subtitle = '', ms = 2200) {
    this.bannerText = title;
    this.bannerEl.innerHTML = '';
    el('div', 't', this.bannerEl).textContent = title;
    if (subtitle) el('div', 's', this.bannerEl).textContent = subtitle;
    el('div', 'line', this.bannerEl);
    this.bannerEl.classList.add('show');
    clearTimeout(this.bannerTimer);
    this.bannerTimer = window.setTimeout(() => {
      this.bannerEl.classList.remove('show');
      this.bannerText = null;
    }, ms);
  }

  /** 左下角按键说明 */
  controls(list: [string, string][]) {
    this.controlsEl.innerHTML = '';
    this.controlsEl.style.display = list.length ? 'flex' : 'none';
    for (const [key, text] of list) {
      const s = el('span', '', this.controlsEl);
      el('span', 'ui-key', s).textContent = key;
      s.append(text);
    }
  }

  /** 受伤/警告时屏幕边缘闪红 */
  flash() {
    this.flashEl.classList.add('on');
    requestAnimationFrame(() => requestAnimationFrame(() => this.flashEl.classList.remove('on')));
  }

  /** 全屏界面：开始菜单、暂停、胜利、失败 */
  screen(o: { title: string; subtitle?: string; lines?: [string, string][]; hint?: string; kind?: 'menu' | 'win' | 'lose' | 'pause' }) {
    showOverlay(o.title, o.subtitle ?? '', o);
    this.screenKind = o.kind ?? 'menu';
  }

  hideScreen() {
    hideOverlay();
    this.screenKind = null;
  }

  /** 给 getState() 用 */
  state() {
    return {
      prompt: this.promptText,
      banner: this.bannerText,
      toast: this.lastToast,
      objective: this.objectiveTitle,
      step: this.steps.find((s) => !s.done)?.text ?? null,
      screen: this.screenKind,
    };
  }
}

let shared: GameUI | null = null;

/** 全局唯一的 UI 实例 */
export function createUI(): GameUI {
  shared ??= new GameUI();
  return shared;
}

export interface HUD {
  set(text: string): void;
}

/** 简单文字 HUD（左上角，支持 \n 换行）。正式游戏优先用 createUI() 的 bar/counter/objective */
export function createHUD(): HUD {
  ensureStyles();
  const hud = document.getElementById('hud')!;
  hud.classList.add('ui-panel');
  let last = '';
  return {
    set(text: string) {
      if (text !== last) hud.textContent = last = text;
    },
  };
}

/** 全屏提示层（开始/暂停/胜利/失败） */
export function showOverlay(title: string, subtitle = '', o: { lines?: [string, string][]; hint?: string; kind?: string } = {}) {
  ensureStyles();
  const ov = document.getElementById('overlay')!;
  ov.className = o.kind ?? '';
  ov.innerHTML = '';
  const card = el('div', 'card ui-panel', ov);
  el('h1', '', card).textContent = title;
  if (subtitle) el('p', '', card).textContent = subtitle;
  if (o.lines?.length) {
    const grid = el('div', 'lines', card);
    for (const [k, v] of o.lines) {
      const key = el('span', '', grid);
      el('span', 'ui-key', key).textContent = k;
      el('span', '', grid).textContent = v;
    }
  }
  if (o.hint) el('div', 'hint', card).textContent = o.hint;
  ov.style.display = 'flex';
}

export function hideOverlay() {
  document.getElementById('overlay')!.style.display = 'none';
}
