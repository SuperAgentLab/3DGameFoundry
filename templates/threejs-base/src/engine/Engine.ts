import * as THREE from 'three';
import { RoomEnvironment } from 'three/addons/environments/RoomEnvironment.js';
import { HDRLoader } from 'three/addons/loaders/HDRLoader.js';
import { EffectComposer } from 'three/addons/postprocessing/EffectComposer.js';
import { GTAOPass } from 'three/addons/postprocessing/GTAOPass.js';
import { OutputPass } from 'three/addons/postprocessing/OutputPass.js';
import { RenderPass } from 'three/addons/postprocessing/RenderPass.js';
import { ShaderPass } from 'three/addons/postprocessing/ShaderPass.js';
import { UnrealBloomPass } from 'three/addons/postprocessing/UnrealBloomPass.js';
import { VignetteShader } from 'three/addons/shaders/VignetteShader.js';
import { Input } from './Input';

export type UpdateFn = (dt: number, elapsed: number) => void;
export type RenderFn = (renderer: THREE.WebGLRenderer, scene: THREE.Scene, camera: THREE.PerspectiveCamera) => void;

/**
 * 画质档位：
 * - low：直接渲染（无后处理）；
 * - medium：多重采样 + 泛光 + 暗角；
 * - high：再加环境光遮蔽（GTAO）。
 * URL 参数 ?quality=low|medium|high 可指定；默认 high（自动化测试为了速度默认 low，验证器另拍一张 high 效果图），帧率过低时自动降档。
 */
export type Quality = 'low' | 'medium' | 'high';

/** 视口矩形（像素，原点在画布左下角，与 renderer.setViewport 一致） */
export interface ViewRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface PostFXOptions {
  /** 泛光强度（0 关闭） */
  bloom?: number;
  /** 亮度高于该值的像素才会泛光（0~1） */
  bloomThreshold?: number;
  /** 暗角强度（0 关闭） */
  vignette?: number;
  /** 曝光 */
  exposure?: number;
}

/** 渲染器、场景、相机、主循环与输入。游戏逻辑写在 src/game/ 里，一般不需要改这个文件。 */
export class Engine {
  readonly renderer: THREE.WebGLRenderer;
  readonly scene = new THREE.Scene();
  readonly camera: THREE.PerspectiveCamera;
  readonly input: Input;
  quality: Quality;
  private readonly container: HTMLElement;
  private readonly updaters = new Set<UpdateFn>();
  private renderFn: RenderFn = (_r, scene, camera) => this.renderView(scene, camera);
  private elapsed = 0;
  private last = 0;
  private readonly pmrem: THREE.PMREMGenerator;
  private composer: EffectComposer | null = null;
  private renderPass: RenderPass | null = null;
  private gtao: GTAOPass | null = null;
  private bloom: UnrealBloomPass | null = null;
  private vignette: ShaderPass | null = null;
  private readonly autoQuality: boolean;
  private readonly maxDt: number;
  private fpsFrames = 0;
  private fpsTime = 0;

  constructor(container: HTMLElement) {
    this.container = container;
    const param = new URLSearchParams(location.search).get('quality');
    const e2e = Boolean((window as unknown as { __E2E?: boolean }).__E2E);
    this.autoQuality = !param && !e2e;
    this.quality = param === 'low' || param === 'medium' || param === 'high' ? param : e2e ? 'low' : 'high';

    const low = this.quality === 'low';
    this.renderer = new THREE.WebGLRenderer({ antialias: !low, powerPreference: 'high-performance' });
    this.renderer.setPixelRatio(low ? 0.75 : Math.min(window.devicePixelRatio, 2));
    this.maxDt = e2e ? 0.1 : 0.05;
    this.renderer.setSize(container.clientWidth, container.clientHeight);
    this.renderer.outputColorSpace = THREE.SRGBColorSpace;
    this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
    this.renderer.toneMappingExposure = 1;
    this.renderer.shadowMap.enabled = true;
    this.renderer.shadowMap.type = THREE.PCFShadowMap;
    container.appendChild(this.renderer.domElement);

    this.camera = new THREE.PerspectiveCamera(60, container.clientWidth / container.clientHeight, 0.1, 1000);
    this.input = new Input(window, this.renderer.domElement);

    // 默认的中性环境光照：没有它，金属/光滑材质会发黑。buildLevel 或 loadEnvironmentMap 可以替换
    this.pmrem = new THREE.PMREMGenerator(this.renderer);
    this.scene.environment = this.pmrem.fromScene(new RoomEnvironment(), 0.04).texture;
    this.scene.environmentIntensity = 0.6;

    this.setupPostFX();
    window.addEventListener('resize', () => this.resize());
  }

  /** 注册额外的每帧更新函数，返回取消函数 */
  onUpdate(fn: UpdateFn): () => void {
    this.updaters.add(fn);
    return () => this.updaters.delete(fn);
  }

  /** 替换每帧的渲染方式（CameraRig 用它做多视角同步渲染） */
  setRenderer(fn: RenderFn) {
    this.renderFn = fn;
  }

  /**
   * 渲染一个视图。不传 rect 表示全屏主视图（走后处理链）；传 rect 时在该视口内直接渲染（小窗、分屏）。
   * 调用方负责之后恢复 scissor/viewport（CameraRig 已处理）。
   */
  renderView(scene: THREE.Scene, camera: THREE.PerspectiveCamera, rect?: ViewRect, reuseShadows = false) {
    const r = this.renderer;
    const autoUpdate = r.shadowMap.autoUpdate;
    if (reuseShadows) r.shadowMap.autoUpdate = false;
    if (!rect && this.composer && this.renderPass) {
      r.setScissorTest(false);
      const { x: w, y: h } = r.getSize(new THREE.Vector2());
      r.setViewport(0, 0, w, h);
      this.renderPass.scene = scene;
      this.renderPass.camera = camera;
      if (this.gtao) {
        this.gtao.scene = scene;
        this.gtao.camera = camera;
      }
      this.composer.render();
    } else {
      if (rect) {
        r.setViewport(rect.x, rect.y, rect.w, rect.h);
        r.setScissor(rect.x, rect.y, rect.w, rect.h);
        r.setScissorTest(true);
      }
      r.render(scene, camera);
    }
    r.shadowMap.autoUpdate = autoUpdate;
  }

  /** 调整后处理参数（美术方向：雾气重的场景降低泛光、夜景提高泛光等） */
  setPostFX(o: PostFXOptions) {
    if (o.exposure !== undefined) this.renderer.toneMappingExposure = o.exposure;
    if (this.bloom) {
      if (o.bloom !== undefined) {
        this.bloom.strength = o.bloom;
        this.bloom.enabled = o.bloom > 0;
      }
      if (o.bloomThreshold !== undefined) this.bloom.threshold = o.bloomThreshold;
    }
    if (this.vignette && o.vignette !== undefined) {
      this.vignette.uniforms.darkness.value = o.vignette;
      this.vignette.enabled = o.vignette > 0;
    }
  }

  /** 设置环境光照强度（影响所有 PBR 材质的反射与漫反射环境光） */
  setEnvironmentIntensity(v: number) {
    this.scene.environmentIntensity = v;
  }

  /**
   * 加载全景环境贴图（.hdr 或等距柱状 .jpg/.png，例如资源库导入的 HDRI），用作环境光照，可选同时作为天空背景。
   * 失败时保留默认环境，不抛异常。
   */
  async loadEnvironmentMap(url: string, opts: { background?: boolean; intensity?: number; blurriness?: number } = {}): Promise<boolean> {
    try {
      const tex = /\.hdr$/i.test(url) ? await new HDRLoader().loadAsync(url) : await new THREE.TextureLoader().loadAsync(url);
      tex.mapping = THREE.EquirectangularReflectionMapping;
      if (!/\.hdr$/i.test(url)) tex.colorSpace = THREE.SRGBColorSpace;
      this.scene.environment = this.pmrem.fromEquirectangular(tex).texture;
      if (opts.intensity !== undefined) this.scene.environmentIntensity = opts.intensity;
      if (opts.background) {
        this.scene.background = tex;
        this.scene.backgroundBlurriness = opts.blurriness ?? 0;
      }
      return true;
    } catch (err) {
      console.warn(`环境贴图加载失败，保留默认环境：${url}`, err);
      return false;
    }
  }

  start(update: UpdateFn) {
    this.last = performance.now();
    this.renderer.setAnimationLoop((now) => {
      const raw = (now - this.last) / 1000;
      // 限制 dt，避免切后台回来时物体瞬移或穿墙；自动化测试用软件渲染帧率低，放宽上限让移动距离与按键时长一致
      const dt = Math.min(raw, this.maxDt);
      this.last = now;
      this.elapsed += dt;
      update(dt, this.elapsed);
      for (const fn of this.updaters) fn(dt, this.elapsed);
      this.renderFn(this.renderer, this.scene, this.camera);
      this.input.endFrame();
      this.adaptQuality(raw);
    });
  }

  private setupPostFX() {
    this.composer?.dispose();
    this.composer = this.renderPass = this.gtao = this.bloom = this.vignette = null;
    if (this.quality === 'low') return;
    const { x: w, y: h } = this.renderer.getSize(new THREE.Vector2());
    const target = new THREE.WebGLRenderTarget(w, h, { type: THREE.HalfFloatType, samples: 4 });
    const composer = new EffectComposer(this.renderer, target);
    composer.setPixelRatio(this.renderer.getPixelRatio());
    composer.setSize(w, h);
    this.renderPass = new RenderPass(this.scene, this.camera);
    composer.addPass(this.renderPass);
    if (this.quality === 'high') {
      this.gtao = new GTAOPass(this.scene, this.camera, w, h);
      this.gtao.output = GTAOPass.OUTPUT.Default;
      this.gtao.blendIntensity = 0.85;
      composer.addPass(this.gtao);
    }
    // 阈值 > 1：只有高光与自发光（HDR 值）才泛光，普通亮面不会发雾
    this.bloom = new UnrealBloomPass(new THREE.Vector2(w / 2, h / 2), 0.3, 0.45, 1.05);
    composer.addPass(this.bloom);
    composer.addPass(new OutputPass());
    this.vignette = new ShaderPass(VignetteShader);
    this.vignette.uniforms.offset.value = 1.05;
    this.vignette.uniforms.darkness.value = 1.1;
    composer.addPass(this.vignette);
    this.composer = composer;
  }

  /** 实际游玩时帧率持续过低就降一档（自动化测试与显式指定画质时不降） */
  private adaptQuality(raw: number) {
    if (!this.autoQuality || this.quality === 'low') return;
    this.fpsFrames++;
    this.fpsTime += raw;
    if (this.fpsTime < 3) return;
    const fps = this.fpsFrames / this.fpsTime;
    this.fpsFrames = 0;
    this.fpsTime = 0;
    if (fps < 28) {
      this.quality = this.quality === 'high' ? 'medium' : 'low';
      console.info(`帧率 ${fps.toFixed(0)}，画质降为 ${this.quality}`);
      this.setupPostFX();
    }
  }

  private resize() {
    const w = this.container.clientWidth;
    const h = this.container.clientHeight;
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
    this.renderer.setSize(w, h);
    this.composer?.setSize(w, h);
    this.gtao?.setSize(w, h);
  }
}
