import * as THREE from 'three';
import type { CameraRig } from './CameraRig';
import type { Engine } from './Engine';
import { level, markers, routes, vec3, zoneAt, type LevelZone } from './Level';
import { createUI, theme, type GameUI } from './UI';

/**
 * 引导系统：让玩家任何时候都知道「我在哪、该去哪、能和什么互动」。
 *
 *   const guide = new Guide(engine, rig, { occluders: built.root });
 *   guide.autoFromLevel();                       // level.json 中带 label 的标记/物体自动加名字标签，区域进入时显示横幅
 *   guide.label(npc.root, '人事 小雅', { kind: 'npc', icon: '💬' });
 *   guide.setObjective('把文件交给 周导师', mentor.root);  // 光柱 + 屏幕外方向箭头 + 距离 + 指南针标记
 *   guide.showRoute('main');                     // 沿 level.routes 画地面箭头
 *   guide.update(dt, player.position);           // 每帧调用
 *   getState() 里加入 guide: guide.state()
 */
export type LabelKind = 'npc' | 'item' | 'poi' | 'danger' | 'exit' | 'info';

export interface LabelOptions {
  kind?: LabelKind;
  icon?: string;
  /** 超过这个距离（米）不显示 */
  maxDistance?: number;
  /** 标签相对目标的高度（米）；对物体默认取包围盒顶部 + 0.35 */
  offsetY?: number;
  /** 被墙挡住时仍显示（半透明） */
  showThroughWalls?: boolean;
}

type Target = THREE.Object3D | THREE.Vector3;

interface LabelEntry {
  target: Target;
  el: HTMLDivElement;
  opts: Required<Omit<LabelOptions, 'icon'>> & { icon?: string };
  occluded: boolean;
  visible: boolean;
}

const KIND_COLOR: Record<LabelKind, string> = {
  npc: theme.accent,
  item: theme.primary,
  poi: theme.text,
  danger: theme.danger,
  exit: theme.success,
  info: theme.text,
};

const CSS = `
.guide-layer { position: fixed; inset: 0; pointer-events: none; z-index: 9; font-family: var(--ui-font, system-ui); }
.guide-label { position: absolute; left: 0; top: 0; transform: translate(-50%, -100%); white-space: nowrap; display: flex; align-items: center; gap: 6px;
  padding: 3px 10px; border-radius: 999px; background: rgba(12,16,24,.68); color: #fff; font-size: 13px; font-weight: 600;
  border: 1px solid rgba(255,255,255,.18); box-shadow: 0 2px 10px rgba(0,0,0,.35); transition: opacity .2s; }
.guide-label::after { content: ''; position: absolute; left: 50%; bottom: -6px; transform: translateX(-50%); border: 6px solid transparent; border-bottom: 0;
  border-top-color: rgba(12,16,24,.68); }
.guide-label .dot { width: 8px; height: 8px; border-radius: 50%; }
.guide-target { position: absolute; left: 0; top: 0; transform: translate(-50%, -50%); display: flex; flex-direction: column; align-items: center; gap: 2px;
  color: var(--ui-primary, #ffc83d); font-weight: 800; text-shadow: 0 2px 6px rgba(0,0,0,.7); }
.guide-target .gem { width: 18px; height: 18px; transform: rotate(45deg); border: 3px solid currentColor; background: rgba(0,0,0,.25); animation: guide-bob 1.2s ease-in-out infinite; }
.guide-target .arrow { width: 0; height: 0; border-left: 14px solid transparent; border-right: 14px solid transparent; border-bottom: 24px solid currentColor;
  filter: drop-shadow(0 2px 4px rgba(0,0,0,.6)); }
.guide-target .txt { font-size: 12px; color: #fff; background: rgba(12,16,24,.7); padding: 1px 8px; border-radius: 999px; max-width: 220px; overflow: hidden; text-overflow: ellipsis; }
@keyframes guide-bob { 50% { transform: rotate(45deg) translate(-3px, -3px); } }
.guide-compass { position: absolute; top: 12px; left: 50%; transform: translateX(-50%); width: 360px; height: 30px; overflow: hidden; border-radius: 8px;
  background: linear-gradient(90deg, transparent, rgba(12,16,24,.6) 15%, rgba(12,16,24,.6) 85%, transparent); color: #fff; font-size: 12px; font-weight: 700; }
.guide-compass span { position: absolute; top: 7px; transform: translateX(-50%); opacity: .85; }
.guide-compass .obj { top: 2px; color: var(--ui-primary, #ffc83d); font-size: 16px; opacity: 1; }
.guide-compass::after { content: ''; position: absolute; left: 50%; bottom: 0; width: 2px; height: 8px; background: #fff; transform: translateX(-50%); }
.guide-zone { position: absolute; top: 48px; left: 50%; transform: translateX(-50%); font-size: 12px; letter-spacing: .1em; opacity: .85; color: #fff;
  text-shadow: 0 1px 4px rgba(0,0,0,.8); }
`;

function ensureStyles() {
  if (document.getElementById('guide-style')) return;
  const s = document.createElement('style');
  s.id = 'guide-style';
  s.textContent = CSS;
  document.head.append(s);
}

const BEACON_VERT = 'varying vec2 vUv; void main() { vUv = uv; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }';
const BEACON_FRAG = `uniform vec3 color; uniform float time; varying vec2 vUv;
void main() { float a = (1.0 - vUv.y) * (0.55 + 0.25 * sin(time * 3.0 - vUv.y * 12.0)); gl_FragColor = vec4(color, a * 0.6); }`;

export class Guide {
  private readonly engine: Engine;
  private readonly rig: CameraRig;
  private readonly ui: GameUI;
  private readonly layer: HTMLDivElement;
  private readonly labels: LabelEntry[] = [];
  private readonly occluders: THREE.Object3D[];
  private readonly raycaster = new THREE.Raycaster();
  private readonly tmp = new THREE.Vector3();
  private readonly tmp2 = new THREE.Vector3();
  private readonly box = new THREE.Box3();
  private frame = 0;

  private objectiveText: string | null = null;
  private objectiveTarget: Target | null = null;
  private targetDistance: number | null = null;
  private readonly targetEl: HTMLDivElement;
  private readonly beacon: THREE.Group;
  private readonly beaconMat: THREE.ShaderMaterial;
  private readonly ring: THREE.Mesh;

  private readonly compass: HTMLDivElement;
  private readonly compassObj: HTMLSpanElement;
  private readonly compassMarks: { el: HTMLSpanElement; yaw: number }[] = [];
  private readonly zoneEl: HTMLDivElement;
  private zone: LevelZone | undefined;
  private zonesEnabled = false;

  private routeId: string | null = null;
  private routeMesh: THREE.InstancedMesh | null = null;
  private elapsed = 0;
  private visibleCount = 0;

  constructor(engine: Engine, rig: CameraRig, opts: { occluders?: THREE.Object3D; ui?: GameUI; compass?: boolean } = {}) {
    ensureStyles();
    this.engine = engine;
    this.rig = rig;
    this.ui = opts.ui ?? createUI();
    this.occluders = opts.occluders ? [opts.occluders] : [];
    this.layer = document.createElement('div');
    this.layer.className = 'guide-layer';
    document.body.append(this.layer);

    this.targetEl = document.createElement('div');
    this.targetEl.className = 'guide-target';
    this.targetEl.dataset.guide = 'objective';
    this.targetEl.style.display = 'none';
    this.layer.append(this.targetEl);

    const color = new THREE.Color(theme.primary);
    this.beaconMat = new THREE.ShaderMaterial({
      uniforms: { color: { value: color }, time: { value: 0 } },
      vertexShader: BEACON_VERT,
      fragmentShader: BEACON_FRAG,
      transparent: true,
      depthWrite: false,
      side: THREE.DoubleSide,
      blending: THREE.AdditiveBlending,
      fog: false,
    });
    this.beacon = new THREE.Group();
    this.beacon.name = 'guide-beacon';
    const pillar = new THREE.Mesh(new THREE.CylinderGeometry(0.35, 0.6, 14, 24, 1, true).translate(0, 7, 0), this.beaconMat);
    pillar.renderOrder = 10;
    this.ring = new THREE.Mesh(
      new THREE.RingGeometry(0.7, 0.95, 40).rotateX(-Math.PI / 2),
      new THREE.MeshBasicMaterial({ color, transparent: true, opacity: 0.8, depthWrite: false, fog: false }),
    );
    this.ring.position.y = 0.03;
    this.beacon.add(pillar, this.ring);
    this.beacon.visible = false;
    engine.scene.add(this.beacon);

    this.compass = document.createElement('div');
    this.compass.className = 'guide-compass';
    this.compass.style.display = opts.compass === false ? 'none' : 'block';
    for (const [t, yaw] of [['北', 0], ['东北', 45], ['东', 90], ['东南', 135], ['南', 180], ['西南', 225], ['西', 270], ['西北', 315]] as const) {
      const el = document.createElement('span');
      el.textContent = t;
      if (t.length > 1) el.style.opacity = '0.45';
      this.compass.append(el);
      this.compassMarks.push({ el, yaw: THREE.MathUtils.degToRad(yaw) });
    }
    this.compassObj = document.createElement('span');
    this.compassObj.className = 'obj';
    this.compassObj.textContent = '▼';
    this.compassObj.style.display = 'none';
    this.compass.append(this.compassObj);
    this.layer.append(this.compass);

    this.zoneEl = document.createElement('div');
    this.zoneEl.className = 'guide-zone';
    this.zoneEl.dataset.guide = 'zone';
    this.layer.append(this.zoneEl);
  }

  /** 给物体或位置加一个名字标签 */
  label(target: Target, text: string, opts: LabelOptions = {}): HTMLDivElement {
    const kind = opts.kind ?? 'poi';
    const el = document.createElement('div');
    el.className = 'guide-label';
    el.dataset.guide = 'label';
    const dot = document.createElement('span');
    dot.className = 'dot';
    dot.style.background = KIND_COLOR[kind];
    el.append(dot);
    if (opts.icon) el.append(opts.icon);
    el.append(text);
    el.style.display = 'none';
    this.layer.append(el);
    let offsetY = opts.offsetY;
    if (offsetY === undefined) {
      if (target instanceof THREE.Vector3) offsetY = 1.2;
      else {
        target.updateMatrixWorld(true);
        this.box.setFromObject(target);
        offsetY = this.box.isEmpty() ? 2 : this.box.max.y - target.getWorldPosition(this.tmp).y + 0.35;
      }
    }
    this.labels.push({
      target,
      el,
      opts: { kind, icon: opts.icon, maxDistance: opts.maxDistance ?? (kind === 'npc' || kind === 'exit' ? 30 : 20), offsetY, showThroughWalls: opts.showThroughWalls ?? false },
      occluded: false,
      visible: false,
    });
    return el;
  }

  /** 移除某个物体/位置的标签 */
  removeLabel(target: Target) {
    for (let i = this.labels.length - 1; i >= 0; i--) {
      if (this.labels[i].target === target) {
        this.labels[i].el.remove();
        this.labels.splice(i, 1);
      }
    }
  }

  /** 按 level.json 自动添加：带 label 的标记与静态物体的名字标签；开启区域进入横幅与当前位置显示 */
  autoFromLevel(opts: { skipMarkerTypes?: string[] } = {}) {
    const KIND: Record<string, LabelKind> = { npc: 'npc', exit: 'exit', goal: 'exit', door: 'exit', enemy: 'danger', hazard: 'danger', item: 'item', pickup: 'item' };
    // 会移动的实体（敌人、巡逻 NPC）的标记只是出生点，应由游戏代码对实体对象调用 label()
    const skip = new Set(opts.skipMarkerTypes ?? ['enemy']);
    for (const m of level.markers) {
      if (!m.label || m.type === 'spawn' || skip.has(m.type)) continue;
      this.label(vec3(m.position), m.label, { kind: KIND[m.type] ?? 'poi', icon: m.icon, offsetY: 2.2 });
    }
    for (const o of level.objects) {
      if (!o.label) continue;
      this.label(new THREE.Vector3(o.position[0], o.position[1] + o.size[1], o.position[2]), o.label, { kind: 'poi', offsetY: 0.4, maxDistance: 35 });
    }
    this.zonesEnabled = (level.zones?.length ?? 0) > 0;
  }

  /** 设置当前目标：屏幕上的目标标记/边缘箭头、距离、指南针标记、场景中的光柱 */
  setObjective(text: string, target: Target | null) {
    this.objectiveText = text;
    this.objectiveTarget = target;
    this.beacon.visible = !!target;
    this.compassObj.style.display = target ? 'block' : 'none';
    this.targetEl.style.display = target ? 'flex' : 'none';
  }

  clearObjective() {
    this.setObjective('', null);
    this.objectiveText = null;
    this.targetDistance = null;
  }

  /** 沿 level.routes 中的路线画地面箭头（null 关闭） */
  showRoute(id: string | null) {
    if (this.routeMesh) {
      this.engine.scene.remove(this.routeMesh);
      this.routeMesh.dispose();
      this.routeMesh = null;
    }
    this.routeId = id;
    const route = id ? routes().find((r) => r.id === id) : undefined;
    if (!route || route.points.length < 2) return;
    const pts = route.points.map(vec3);
    const spots: { p: THREE.Vector3; yaw: number }[] = [];
    for (let i = 0; i < pts.length - 1; i++) {
      const a = pts[i];
      const b = pts[i + 1];
      const len = a.distanceTo(b);
      const yaw = Math.atan2(b.x - a.x, b.z - a.z);
      for (let t = 0.6; t < len; t += 1.6) spots.push({ p: a.clone().lerp(b, t / len), yaw });
    }
    const shape = new THREE.Shape();
    shape.moveTo(-0.35, -0.2);
    shape.lineTo(0, 0.2);
    shape.lineTo(0.35, -0.2);
    shape.lineTo(0.35, -0.02);
    shape.lineTo(0, 0.38);
    shape.lineTo(-0.35, -0.02);
    const geo = new THREE.ShapeGeometry(shape).rotateX(-Math.PI / 2).rotateY(Math.PI);
    const mat = new THREE.MeshBasicMaterial({ color: theme.primary, transparent: true, opacity: 0.75, depthWrite: false, fog: false });
    const mesh = new THREE.InstancedMesh(geo, mat, spots.length);
    const m = new THREE.Matrix4();
    const q = new THREE.Quaternion();
    spots.forEach((s, i) => {
      q.setFromAxisAngle(new THREE.Vector3(0, 1, 0), s.yaw);
      m.compose(s.p.clone().setY(s.p.y + 0.03), q, new THREE.Vector3(1, 1, 1));
      mesh.setMatrixAt(i, m);
    });
    mesh.name = `route:${id}`;
    mesh.renderOrder = 5;
    this.routeMesh = mesh;
    this.engine.scene.add(mesh);
  }

  /** 每帧调用。playerPos 为玩家脚底位置 */
  update(dt: number, playerPos: THREE.Vector3) {
    this.elapsed += dt;
    this.frame++;
    const cam = this.rig.active;
    cam.updateMatrixWorld();
    const rect = this.rig.primaryRect();
    const camPos = cam.getWorldPosition(this.tmp2);

    let visible = 0;
    for (const l of this.labels) {
      const p = this.worldPos(l.target, this.tmp).setY(this.tmp.y + l.opts.offsetY);
      const dist = p.distanceTo(playerPos);
      if (this.frame % 8 === 0 && this.occluders.length) l.occluded = this.isOccluded(camPos, p);
      const screen = dist <= l.opts.maxDistance && (!l.occluded || l.opts.showThroughWalls) ? this.project(p, cam, rect) : null;
      if (!screen || screen.offscreen) {
        if (l.visible) l.el.style.display = 'none';
        l.visible = false;
        continue;
      }
      if (!l.visible) l.el.style.display = 'flex';
      l.visible = true;
      visible++;
      const fade = THREE.MathUtils.clamp((l.opts.maxDistance - dist) / 6, 0.25, 1) * (l.occluded ? 0.45 : 1);
      l.el.style.opacity = fade.toFixed(2);
      l.el.style.transform = `translate(${screen.x}px, ${screen.y}px) translate(-50%, -100%) scale(${THREE.MathUtils.clamp(1.15 - dist / 60, 0.75, 1.1).toFixed(2)})`;
    }
    this.visibleCount = visible;

    this.updateObjective(playerPos, cam, rect);
    this.updateCompass(cam);
    this.updateZone(playerPos);
    if (this.routeMesh) (this.routeMesh.material as THREE.MeshBasicMaterial).opacity = 0.55 + 0.25 * Math.sin(this.elapsed * 3);
  }

  /** 给 getState() 用 */
  state() {
    return {
      objective: this.objectiveText,
      targetDistance: this.targetDistance === null ? null : Math.round(this.targetDistance * 10) / 10,
      zone: this.zone?.name ?? null,
      labels: this.visibleCount,
      route: this.routeId,
    };
  }

  private updateObjective(playerPos: THREE.Vector3, cam: THREE.PerspectiveCamera, rect: { x: number; y: number; w: number; h: number }) {
    const target = this.objectiveTarget;
    if (!target) return;
    const p = this.worldPos(target, this.tmp);
    this.beacon.position.set(p.x, target instanceof THREE.Vector3 ? p.y : 0, p.z);
    this.beaconMat.uniforms.time.value = this.elapsed;
    const s = 1 + Math.sin(this.elapsed * 4) * 0.12;
    this.ring.scale.set(s, 1, s);
    const dist = Math.hypot(p.x - playerPos.x, p.z - playerPos.z);
    this.targetDistance = dist;
    // 很近时隐藏光柱，避免挡住视线
    this.beacon.visible = dist > 2.5;

    const anchor = p.clone().setY(p.y + 2.4);
    const screen = this.project(anchor, cam, rect, true)!;
    const label = `${this.objectiveText ?? ''} · ${dist < 10 ? dist.toFixed(1) : Math.round(dist)} m`;
    if (!this.targetEl.firstChild) this.targetEl.innerHTML = '<div class="gem"></div><div class="txt"></div>';
    const icon = this.targetEl.firstChild as HTMLDivElement;
    const txt = this.targetEl.lastChild as HTMLDivElement;
    const cls = screen.offscreen ? 'arrow' : 'gem';
    if (icon.className !== cls) icon.className = cls;
    icon.style.transform = screen.offscreen ? `rotate(${screen.angle + Math.PI / 2}rad)` : '';
    if (txt.textContent !== label) txt.textContent = label;
    this.targetEl.style.transform = `translate(${screen.x}px, ${screen.y}px) translate(-50%, -50%)`;
  }

  private updateCompass(cam: THREE.PerspectiveCamera) {
    if (this.compass.style.display === 'none') return;
    const dir = cam.getWorldDirection(this.tmp);
    // 北为 -Z，东为 +X；heading 为顺时针角
    const heading = Math.atan2(dir.x, -dir.z);
    const width = 360;
    const fov = Math.PI; // 罗盘条显示前方 180°
    const place = (el: HTMLElement, yaw: number) => {
      const d = Math.atan2(Math.sin(yaw - heading), Math.cos(yaw - heading));
      if (Math.abs(d) > fov / 2) {
        el.style.visibility = 'hidden';
        return;
      }
      el.style.visibility = 'visible';
      el.style.left = `${width / 2 + (d / (fov / 2)) * (width / 2)}px`;
    };
    for (const m of this.compassMarks) place(m.el, m.yaw);
    if (this.objectiveTarget) {
      const p = this.worldPos(this.objectiveTarget, this.tmp);
      const c = cam.getWorldPosition(new THREE.Vector3());
      place(this.compassObj, Math.atan2(p.x - c.x, -(p.z - c.z)));
    }
  }

  private updateZone(playerPos: THREE.Vector3) {
    if (!this.zonesEnabled) return;
    const z = zoneAt(playerPos);
    if (z?.id === this.zone?.id) return;
    const first = this.zone === undefined && this.frame < 5;
    this.zone = z;
    this.zoneEl.textContent = z ? `◆ ${z.name}` : '';
    if (z && !first) this.ui.banner(z.name, '进入区域', 1800);
  }

  private worldPos(t: Target, out: THREE.Vector3): THREE.Vector3 {
    return t instanceof THREE.Vector3 ? out.copy(t) : t.getWorldPosition(out);
  }

  private isOccluded(from: THREE.Vector3, to: THREE.Vector3): boolean {
    const dir = to.clone().sub(from);
    const len = dir.length();
    if (len < 1) return false;
    this.raycaster.set(from, dir.divideScalar(len));
    this.raycaster.far = len - 0.6;
    const hits = this.raycaster.intersectObjects(this.occluders, true);
    return hits.some((h) => (h.object as THREE.Mesh).isMesh && h.object.name !== 'ground' && h.object.name !== 'sky' && h.object.visible);
  }

  /** 投影到页面坐标；clamp=true 时屏幕外的点钳到边缘并给出方向角 */
  private project(p: THREE.Vector3, cam: THREE.PerspectiveCamera, rect: { x: number; y: number; w: number; h: number }, clamp = false) {
    const v = p.clone().project(cam);
    const behind = v.z > 1;
    let nx = v.x;
    let ny = v.y;
    if (behind) {
      nx = -nx;
      ny = -ny;
    }
    const inside = !behind && Math.abs(nx) <= 0.92 && Math.abs(ny) <= 0.9;
    if (inside) return { x: rect.x + ((nx + 1) / 2) * rect.w, y: rect.y + ((1 - ny) / 2) * rect.h, offscreen: false, angle: 0 };
    if (!clamp) return { x: 0, y: 0, offscreen: true, angle: 0 };
    if (behind && Math.abs(ny) < 0.2) ny = -0.5;
    const angle = Math.atan2(-ny, nx);
    const m = Math.max(Math.abs(nx) / 0.88, Math.abs(ny) / 0.82, 1e-6);
    const ex = nx / m;
    const ey = ny / m;
    return { x: rect.x + ((ex + 1) / 2) * rect.w, y: rect.y + ((1 - ey) / 2) * rect.h, offscreen: true, angle };
  }
}

/** 某类标记里离 pos 最近的一个（常用于"最近的金币/出口"作为目标） */
export function nearestMarker(type: string, pos: THREE.Vector3, exclude: Set<string> = new Set()): { id: string; position: THREE.Vector3 } | null {
  let best: { id: string; position: THREE.Vector3 } | null = null;
  let bestD = Infinity;
  for (const m of markers(type)) {
    if (exclude.has(m.id)) continue;
    const p = vec3(m.position);
    const d = p.distanceToSquared(pos);
    if (d < bestD) {
      bestD = d;
      best = { id: m.id, position: p };
    }
  }
  return best;
}
