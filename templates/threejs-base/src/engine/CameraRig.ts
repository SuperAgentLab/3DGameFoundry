import * as THREE from 'three';
import type { Engine } from './Engine';

export type ViewMain = 'first' | 'third';
/** single：只显示主视角；pip：主视角全屏 + 另一视角小窗；split：左右分屏 */
export type ViewMode = 'single' | 'pip' | 'split';

export interface CameraRigOptions {
  /** 第一人称眼睛高度（米，相对 follow 传入的脚底位置） */
  eyeHeight?: number;
  /** 第三人称相机到角色的水平距离与高度 */
  distance?: number;
  height?: number;
  /** 第三人称注视点高度 */
  lookHeight?: number;
  /** 相机跟随平滑度（越大越紧） */
  smoothing?: number;
  /** 画中画宽度占屏幕宽度的比例 */
  pipScale?: number;
  firstFov?: number;
  thirdFov?: number;
  /** 切换主视角 / 切换显示模式的按键 */
  swapKey?: string;
  modeKey?: string;
}

export interface FollowOptions {
  /** 俯仰角（弧度，正值抬头），仅影响第一人称 */
  pitch?: number;
  /** 第三人称相机的朝向（默认与 yaw 相同，即在角色身后）；传固定值可做固定方位的追尾相机 */
  thirdYaw?: number;
}

const STORAGE_KEY = 'camera-rig-view';
const MODES: ViewMode[] = ['single', 'pip', 'split'];
/** 只对第三人称可见的图层（玩家自己的身体等） */
export const THIRD_PERSON_ONLY_LAYER = 1;

/**
 * 第一/第三人称同步渲染：两台相机每帧同时跟随角色，按显示模式用视口裁剪渲染到同一画布。
 * - V 切换主视角（第一 ↔ 第三），C 循环显示模式（单视图 → 画中画 → 分屏）；
 * - URL 参数 ?view=first|third|pip|split 可指定初始状态（便于自动化测试）；
 * - 选择会记在 localStorage（自动化测试时不读不写，保证可复现）。
 *
 * 约定：yaw 为角色朝向（即 object.rotation.y），yaw=0 时面朝 -Z。
 */
export class CameraRig {
  /** 第三人称相机就是 engine.camera（其他代码里对 engine.camera 的引用仍然有效） */
  readonly third: THREE.PerspectiveCamera;
  readonly first: THREE.PerspectiveCamera;
  main: ViewMain = 'third';
  mode: ViewMode = 'single';

  private readonly opts: Required<CameraRigOptions>;
  private readonly frame: HTMLDivElement;
  private readonly label: HTMLDivElement;
  private readonly size = new THREE.Vector2();
  private initialized = false;
  private readonly tmp = new THREE.Vector3();

  constructor(private readonly engine: Engine, options: CameraRigOptions = {}) {
    this.opts = {
      eyeHeight: 1.6,
      distance: 6,
      height: 3,
      lookHeight: 1.2,
      smoothing: 6,
      pipScale: 0.28,
      firstFov: 75,
      thirdFov: 60,
      swapKey: 'KeyV',
      modeKey: 'KeyC',
      ...options,
    };
    this.third = engine.camera;
    this.third.fov = this.opts.thirdFov;
    this.third.layers.enable(THIRD_PERSON_ONLY_LAYER);
    this.first = new THREE.PerspectiveCamera(this.opts.firstFov, 1, 0.05, this.third.far);
    this.first.rotation.order = 'YXZ';

    this.frame = document.createElement('div');
    Object.assign(this.frame.style, {
      position: 'fixed',
      pointerEvents: 'none',
      border: '2px solid rgba(255,255,255,0.85)',
      borderRadius: '6px',
      boxShadow: '0 4px 16px rgba(0,0,0,0.35)',
      display: 'none',
      zIndex: '5',
    });
    this.label = document.createElement('div');
    Object.assign(this.label.style, {
      position: 'fixed',
      pointerEvents: 'none',
      font: '12px/1.4 system-ui, sans-serif',
      color: '#fff',
      background: 'rgba(0,0,0,0.45)',
      padding: '2px 8px',
      borderRadius: '4px',
      zIndex: '6',
    });
    document.body.append(this.frame, this.label);

    this.restore();
    engine.setRenderer((renderer, scene) => this.render(renderer, scene));
    engine.onUpdate(() => {
      if (engine.input.wasPressed(this.opts.swapKey)) this.swap();
      if (engine.input.wasPressed(this.opts.modeKey)) this.cycleMode();
    });
  }

  /** 让物体只出现在第三人称画面里（例如玩家自己的身体，避免挡住第一人称视线） */
  hideFromFirstPerson(obj: THREE.Object3D) {
    obj.traverse((o) => o.layers.set(THIRD_PERSON_ONLY_LAYER));
  }

  /** 每帧调用：两台相机同时跟随（position 为角色脚底位置） */
  follow(position: THREE.Vector3, yaw: number, dt: number, opts: FollowOptions = {}) {
    const { eyeHeight, distance, height, lookHeight, smoothing } = this.opts;
    this.first.position.set(position.x, position.y + eyeHeight, position.z);
    this.first.rotation.set(THREE.MathUtils.clamp(opts.pitch ?? 0, -1.4, 1.4), yaw, 0);

    const ty = opts.thirdYaw ?? yaw;
    const desired = this.tmp.set(position.x + Math.sin(ty) * distance, position.y + height, position.z + Math.cos(ty) * distance);
    if (this.initialized) this.third.position.lerp(desired, 1 - Math.exp(-smoothing * dt));
    else this.third.position.copy(desired);
    this.initialized = true;
    this.third.lookAt(position.x, position.y + lookHeight, position.z);
  }

  /** 当前主视角相机（射线检测、准星等应基于它） */
  get active(): THREE.PerspectiveCamera {
    return this.main === 'first' ? this.first : this.third;
  }

  swap() {
    this.setView(this.main === 'first' ? 'third' : 'first', this.mode);
  }

  cycleMode() {
    this.setView(this.main, MODES[(MODES.indexOf(this.mode) + 1) % MODES.length]);
  }

  setView(main: ViewMain, mode: ViewMode = this.mode) {
    this.main = main;
    this.mode = mode;
    if (!isE2E()) {
      try {
        localStorage.setItem(STORAGE_KEY, JSON.stringify({ main, mode }));
      } catch {
        /* 隐私模式等情况下忽略 */
      }
    }
  }

  /** 给 getState() 用：{ main, mode } */
  state(): { main: ViewMain; mode: ViewMode } {
    return { main: this.main, mode: this.mode };
  }

  private restore() {
    if (!isE2E()) {
      try {
        const saved = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? 'null');
        if (saved?.main === 'first' || saved?.main === 'third') this.main = saved.main;
        if (MODES.includes(saved?.mode)) this.mode = saved.mode;
      } catch {
        /* 忽略损坏的存档 */
      }
    }
    for (const v of (new URLSearchParams(location.search).get('view') ?? '').split(',')) {
      if (v === 'first' || v === 'third') this.main = v;
      if ((MODES as string[]).includes(v)) this.mode = v as ViewMode;
    }
  }

  private render(renderer: THREE.WebGLRenderer, scene: THREE.Scene) {
    const { x: w, y: h } = renderer.getSize(this.size);
    const primary = this.active;
    const secondary = this.main === 'first' ? this.third : this.first;
    const name = (c: THREE.Camera) => (c === this.first ? '第一人称' : '第三人称');

    if (this.mode === 'split') {
      const half = Math.floor(w / 2);
      this.draw(scene, primary, 0, 0, half, h, true, false);
      this.draw(scene, secondary, half, 0, w - half, h, false, false);
      this.showFrame(half - 1, 0, 2, h, `${name(primary)} ｜ ${name(secondary)}　V 切换主视角 · C 切换模式`, 'split');
    } else if (this.mode === 'pip') {
      const pw = Math.round(w * this.opts.pipScale);
      const ph = Math.round((pw * 9) / 16);
      const margin = 16;
      this.draw(scene, primary, 0, 0, w, h, true, true);
      // three 的视口原点在左下角；小窗放在右下角，避开左上角 HUD
      this.draw(scene, secondary, w - pw - margin, margin, pw, ph, false, false);
      this.showFrame(w - pw - margin, h - ph - margin, pw, ph, `小窗：${name(secondary)}　V 切换 · C 模式`, 'pip');
    } else {
      this.draw(scene, primary, 0, 0, w, h, true, true);
      this.showFrame(0, 0, 0, 0, '', 'single');
    }
    renderer.setScissorTest(false);
    renderer.setViewport(0, 0, w, h);
  }

  /** 主视角在页面上的矩形（CSS 像素，原点在左上角）；引导标签等屏幕投影要用它 */
  primaryRect(): { x: number; y: number; w: number; h: number } {
    const rect = this.engine.renderer.domElement.getBoundingClientRect();
    const w = this.mode === 'split' ? Math.floor(rect.width / 2) : rect.width;
    return { x: rect.left, y: rect.top, w, h: rect.height };
  }

  /** fullscreen=true 时走引擎的后处理链（只有全屏主视图），其余视口直接渲染 */
  private draw(scene: THREE.Scene, cam: THREE.PerspectiveCamera, x: number, y: number, w: number, h: number, first: boolean, fullscreen: boolean) {
    if (w <= 0 || h <= 0) return;
    const aspect = w / h;
    if (cam.aspect !== aspect) {
      cam.aspect = aspect;
      cam.updateProjectionMatrix();
    }
    // 同一帧的第二次渲染复用阴影贴图
    this.engine.renderView(scene, cam, fullscreen ? undefined : { x, y, w, h }, !first);
  }

  /** 画中画边框与提示（DOM 坐标原点在左上角） */
  private showFrame(x: number, y: number, w: number, h: number, text: string, mode: ViewMode) {
    const rect = this.engine.renderer.domElement.getBoundingClientRect();
    if (mode === 'single') {
      this.frame.style.display = 'none';
      this.label.style.display = 'none';
      return;
    }
    Object.assign(this.frame.style, {
      display: 'block',
      left: `${rect.left + x}px`,
      top: `${rect.top + y}px`,
      width: `${w}px`,
      height: `${h}px`,
      border: mode === 'split' ? 'none' : '2px solid rgba(255,255,255,0.85)',
      background: mode === 'split' ? 'rgba(255,255,255,0.85)' : 'transparent',
      boxSizing: 'border-box',
    });
    Object.assign(this.label.style, {
      display: 'block',
      left: mode === 'split' ? `${rect.left + x - 140}px` : `${rect.left + x}px`,
      top: mode === 'split' ? `${rect.top + rect.height - 30}px` : `${rect.top + y - 24}px`,
    });
    if (this.label.textContent !== text) this.label.textContent = text;
  }
}

function isE2E(): boolean {
  return Boolean((window as unknown as { __E2E?: boolean }).__E2E);
}
