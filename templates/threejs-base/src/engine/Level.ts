import * as THREE from 'three';
import data from '../generated/level.json';
import { loadAssetModel, loadModel, loadPBRMaterial } from './Assets';
import { allAssets, asset, hasFile } from './Manifest';
import { applyWorldUV, guessSurface, surfaceBox, surfaceMaterial, SURFACE_KINDS, type SurfaceKind } from './Materials';

/**
 * 关卡布局：由关卡设计师写入 src/generated/level.json（不要手改坐标，改布局请改 design/LEVEL.md 后 replan）。
 * 坐标单位米，Y 向上，原点在场地中心，-Z 为北；position 为物体底部中心；rotationY 单位为度。
 * Blender 按同一份数据布置场景并导出 assets/level/level.glb（含烘焙 AO）；没有 Blender 产物时这里用灰盒构建。
 */
export type Vec3 = [number, number, number];

export interface LevelObject {
  id: string;
  assetId?: string;
  shape?: 'box' | 'cylinder' | 'sphere' | 'plane';
  size: Vec3;
  position: Vec3;
  rotationY?: number;
  color?: string;
  collider: 'box' | 'cylinder' | 'none';
  tags?: string[];
  /** 程序化表面材质类型（没有贴图资产时使用；缺省按 id/标签推测） */
  surface?: SurfaceKind;
  /** 场景中显示的名称标签（地标、可交互物） */
  label?: string;
}

export interface LevelMarker {
  id: string;
  type: string;
  position: Vec3;
  rotationY?: number;
  /** 引导标签文字（NPC 名字、目标名称等），由 Guide 显示 */
  label?: string;
  /** 标签图标（一个 emoji 或短符号） */
  icon?: string;
  props?: Record<string, unknown>;
}

/** 命名区域：玩家进入时显示区域名横幅，HUD 显示当前位置 */
export interface LevelZone {
  id: string;
  name: string;
  /** XZ 矩形 [中心x, 中心z, 宽, 深] */
  rect: [number, number, number, number];
  color?: string;
}

/** 场景中的实体文字牌（区域名、方向指示、门牌、警示） */
export interface LevelSign {
  id: string;
  text: string;
  /** 副标题/方向，例如 "→ 会议室" */
  sub?: string;
  position: Vec3;
  rotationY?: number;
  /** wall：贴墙牌；post：立柱指示牌；hanging：吊牌；floor：地面喷涂 */
  style?: 'wall' | 'post' | 'hanging' | 'floor';
  width?: number;
  color?: string;
}

/** 主路线（引导玩家的推荐路径，Guide.showRoute 会沿它画地面箭头） */
export interface LevelRoute {
  id: string;
  label?: string;
  points: Vec3[];
}

export interface LevelEnvironment {
  /** outdoor：渐变天空；indoor：室内（顶光、较弱的天光）；night：夜景（更暗、泛光更强） */
  preset?: 'outdoor' | 'indoor' | 'night';
  /** 资源库/美术管线的全景贴图资产 id（HDRI），用于环境光照与天空 */
  hdri?: string;
  /** 环境光照强度 */
  envIntensity?: number;
  exposure?: number;
}

export interface LevelData {
  version: 1;
  name: string;
  bounds: { width: number; depth: number };
  ground: { assetId?: string; color: string; surface?: SurfaceKind };
  ambient: { sky: string; ground: string; intensity: number };
  sun: { direction: Vec3; color: string; intensity: number };
  fog?: { color: string; near: number; far: number };
  environment?: LevelEnvironment;
  objects: LevelObject[];
  markers: LevelMarker[];
  paths: { id: string; points: Vec3[]; loop: boolean }[];
  zones?: LevelZone[];
  signs?: LevelSign[];
  routes?: LevelRoute[];
  viewpoints: { id: string; position: Vec3; lookAt?: Vec3; purpose: 'preview' | 'vr' }[];
}

export const level = data as unknown as LevelData;

export const vec3 = (p: Vec3) => new THREE.Vector3(p[0], p[1], p[2]);
const rad = (deg = 0) => THREE.MathUtils.degToRad(deg);

/** 某类标记，例如 markers('coin')、markers('enemy') */
export function markers(type: string): LevelMarker[] {
  return level.markers.filter((m) => m.type === type);
}

export function marker(id: string): LevelMarker | undefined {
  return level.markers.find((m) => m.id === id);
}

/** 玩家出生点（位置与朝向，朝向为 rotationY 弧度） */
export function spawn(): { position: THREE.Vector3; yaw: number } {
  const m = markers('spawn')[0];
  return { position: m ? vec3(m.position) : new THREE.Vector3(), yaw: rad(m?.rotationY) };
}

/** 巡逻路径的点列 */
export function path(id: string): { points: THREE.Vector3[]; loop: boolean } | undefined {
  const p = level.paths.find((x) => x.id === id);
  return p && { points: p.points.map(vec3), loop: p.loop };
}

export const zones = (): LevelZone[] => level.zones ?? [];
export const signs = (): LevelSign[] => level.signs ?? [];
export const routes = (): LevelRoute[] => level.routes ?? [];

/** 位置所在的区域（多个重叠时取面积最小的） */
export function zoneAt(pos: THREE.Vector3): LevelZone | undefined {
  let best: LevelZone | undefined;
  for (const z of zones()) {
    const [cx, cz, w, d] = z.rect;
    if (Math.abs(pos.x - cx) <= w / 2 && Math.abs(pos.z - cz) <= d / 2 && (!best || w * d < best.rect[2] * best.rect[3])) best = z;
  }
  return best;
}

export interface Collider {
  id: string;
  minX: number;
  maxX: number;
  minZ: number;
  maxZ: number;
  top: number;
}

let colliderCache: Collider[] | null = null;

/** 静态物体在 XZ 平面上的碰撞矩形（旋转后取轴对齐包围盒） */
export function colliders(): Collider[] {
  colliderCache ??= level.objects
    .filter((o) => o.collider !== 'none')
    .map((o) => {
      const a = rad(o.rotationY);
      const hw = o.size[0] / 2;
      const hd = o.size[2] / 2;
      const ex = Math.abs(Math.cos(a)) * hw + Math.abs(Math.sin(a)) * hd;
      const ez = Math.abs(Math.sin(a)) * hw + Math.abs(Math.cos(a)) * hd;
      return { id: o.id, minX: o.position[0] - ex, maxX: o.position[0] + ex, minZ: o.position[2] - ez, maxZ: o.position[2] + ez, top: o.position[1] + o.size[1] };
    });
  return colliderCache;
}

/**
 * 把半径为 radius 的圆（角色）推出所有碰撞体并限制在场地内；直接修改 pos，返回是否发生碰撞。
 * 角色脚底高于物体顶部时不碰撞（可站上去的平台由游戏自己处理高度）。
 */
export function resolveCircle(pos: THREE.Vector3, radius: number): boolean {
  let hit = false;
  for (const c of colliders()) {
    if (pos.y >= c.top - 0.05) continue;
    const nx = THREE.MathUtils.clamp(pos.x, c.minX, c.maxX);
    const nz = THREE.MathUtils.clamp(pos.z, c.minZ, c.maxZ);
    const dx = pos.x - nx;
    const dz = pos.z - nz;
    const d2 = dx * dx + dz * dz;
    if (d2 >= radius * radius) continue;
    hit = true;
    if (d2 > 1e-8) {
      const d = Math.sqrt(d2);
      pos.x = nx + (dx / d) * radius;
      pos.z = nz + (dz / d) * radius;
    } else {
      // 圆心在矩形内部：沿最近的边推出
      const pushes = [c.minX - radius - pos.x, c.maxX + radius - pos.x, c.minZ - radius - pos.z, c.maxZ + radius - pos.z];
      const i = pushes.reduce((best, v, k) => (Math.abs(v) < Math.abs(pushes[best]) ? k : best), 0);
      if (i < 2) pos.x += pushes[i];
      else pos.z += pushes[i];
    }
  }
  const hw = level.bounds.width / 2 - radius;
  const hd = level.bounds.depth / 2 - radius;
  if (Math.abs(pos.x) > hw || Math.abs(pos.z) > hd) {
    pos.x = THREE.MathUtils.clamp(pos.x, -hw, hw);
    pos.z = THREE.MathUtils.clamp(pos.z, -hd, hd);
    hit = true;
  }
  return hit;
}

export interface BuiltLevel {
  root: THREE.Group;
  sun: THREE.DirectionalLight;
  /** true：使用 Blender 布置并烘焙的 level.glb；false：灰盒 */
  fromBlender: boolean;
  /** 场景文字牌（id → 对象），可用于高亮或动画 */
  signs: Map<string, THREE.Object3D>;
}

/** buildLevel 只需要引擎的这几个能力（避免循环依赖） */
interface EnvTarget {
  loadEnvironmentMap(url: string, opts?: { background?: boolean; intensity?: number }): Promise<boolean>;
  setEnvironmentIntensity(v: number): void;
  setPostFX(o: { bloom?: number; exposure?: number; vignette?: number }): void;
}

const E2E = () => Boolean((window as unknown as { __E2E?: boolean }).__E2E);

/**
 * 构建关卡：天空/环境光照/雾、半球光与太阳光（含阴影范围）、静态物体（带程序化 PBR 材质）、场景文字牌。
 * 传入 engine 时会按 level.environment 设置 HDRI、曝光和后处理。
 */
export async function buildLevel(scene: THREE.Scene, engine?: EnvTarget): Promise<BuiltLevel> {
  const root = new THREE.Group();
  root.name = 'level';
  scene.add(root);
  const env = level.environment ?? {};
  const preset = env.preset ?? 'outdoor';
  const span = Math.max(level.bounds.width, level.bounds.depth);
  const fog = level.fog ?? { color: level.ambient.sky, near: span * 0.6, far: span * 2 };
  scene.fog = new THREE.Fog(fog.color, fog.near, fog.far);

  let hdriLoaded = false;
  // 没有指定时，自动使用美术管线登记的 .hdr 天空盒（例如 Poly Haven 降级产物）
  const hdri = env.hdri ? asset(env.hdri) : preset === 'outdoor' ? allAssets().find((a) => a.category === 'skybox' && /\.hdr$/i.test(a.url ?? '')) : undefined;
  if (engine && hdri?.url) hdriLoaded = await engine.loadEnvironmentMap(hdri.url, { background: preset === 'outdoor', intensity: env.envIntensity ?? 1 });
  if (!hdriLoaded) {
    scene.background = new THREE.Color(fog.color);
    if (preset !== 'indoor') root.add(skyDome(level.ambient.sky, fog.color, level.ambient.ground, span));
  }
  if (engine) {
    if (env.envIntensity !== undefined && !hdriLoaded) engine.setEnvironmentIntensity(env.envIntensity);
    else if (!hdriLoaded) engine.setEnvironmentIntensity(preset === 'indoor' ? 0.8 : preset === 'night' ? 0.25 : 0.55);
    engine.setPostFX({ exposure: env.exposure ?? (preset === 'night' ? 0.85 : 0.95), bloom: preset === 'night' ? 0.7 : 0.3 });
  }

  const hemiScale = preset === 'indoor' ? 0.75 : preset === 'night' ? 0.4 : 1;
  scene.add(new THREE.HemisphereLight(level.ambient.sky, level.ambient.ground, level.ambient.intensity * hemiScale));
  const sun = new THREE.DirectionalLight(level.sun.color, level.sun.intensity);
  const dir = vec3(level.sun.direction).normalize();
  sun.position.copy(dir).multiplyScalar(-span);
  sun.castShadow = true;
  const shadowSize = E2E() ? 1024 : 2048;
  sun.shadow.mapSize.set(shadowSize, shadowSize);
  const half = span / 2 + 2;
  Object.assign(sun.shadow.camera, { left: -half, right: half, top: half, bottom: -half, near: 0.5, far: span * 3 });
  sun.shadow.bias = -0.0003;
  sun.shadow.normalBias = 0.02;
  sun.shadow.radius = 3;
  scene.add(sun, sun.target);

  const signMap = new Map<string, THREE.Object3D>();
  const addSigns = () => {
    for (const s of signs()) {
      const obj = buildSign(s);
      signMap.set(s.id, obj);
      root.add(obj);
    }
  };

  const lvl = asset('level');
  if (lvl?.url && hasFile('level')) {
    const m = await loadModel(lvl.url, { groundAlign: false, castShadow: true, receiveShadow: true });
    if (!m.placeholder) {
      root.add(m.root);
      addSigns();
      return { root, sun, fromBlender: true, signs: signMap };
    }
  }

  const g = level.ground;
  const groundGeo = applyWorldUV(new THREE.PlaneGeometry(level.bounds.width, level.bounds.depth).rotateX(-Math.PI / 2));
  const groundMat =
    g.assetId && asset(g.assetId)?.maps
      ? await loadPBRMaterial(g.assetId, [1, 1], g.color)
      : surfaceMaterial(validSurface(g.surface) ?? guessSurface('ground', level.name, preset === 'indoor' ? 'floor' : ''), { color: g.color });
  const ground = new THREE.Mesh(groundGeo, groundMat);
  ground.name = 'ground';
  ground.receiveShadow = true;
  root.add(ground);

  await Promise.all(level.objects.map(async (o) => root.add(await buildObject(o))));
  addSigns();
  return { root, sun, fromBlender: false, signs: signMap };
}

const validSurface = (s: unknown): SurfaceKind | undefined => (SURFACE_KINDS.includes(s as SurfaceKind) ? (s as SurfaceKind) : undefined);

async function buildObject(o: LevelObject): Promise<THREE.Object3D> {
  const [w, h, d] = o.size;
  let obj: THREE.Object3D;
  const a = o.assetId ? asset(o.assetId) : undefined;
  if (a?.kind === 'model' && hasFile(a.id)) {
    obj = (await loadAssetModel(a.id, { targetHeight: h, castShadow: true, receiveShadow: true })).root;
  } else {
    const color = o.color;
    const mat =
      a?.kind === 'texture' && a.maps
        ? await loadPBRMaterial(a.id, [1, 1], color ?? '#8a8f99')
        : surfaceMaterial(validSurface(o.surface) ?? guessSurface(o.id, o.label, ...(o.tags ?? []), o.assetId), { color });
    if (!o.shape || o.shape === 'box') {
      const mesh = surfaceBox([w, h, d], 'concrete', { bevel: Math.min(0.06, Math.min(w, h, d) * 0.08) });
      mesh.material = mat;
      obj = mesh;
    } else {
      let geo: THREE.BufferGeometry;
      if (o.shape === 'cylinder') geo = new THREE.CylinderGeometry(w / 2, w / 2, h, 32).translate(0, h / 2, 0);
      else if (o.shape === 'sphere') geo = new THREE.SphereGeometry(h / 2, 32, 20).scale(w / h, 1, d / h).translate(0, h / 2, 0);
      else geo = new THREE.PlaneGeometry(w, d).rotateX(-Math.PI / 2).translate(0, 0.02, 0);
      const mesh = new THREE.Mesh(applyWorldUV(geo), mat);
      mesh.castShadow = o.shape !== 'plane';
      mesh.receiveShadow = true;
      obj = mesh;
    }
  }
  obj.name = o.id;
  obj.position.set(...o.position);
  obj.rotation.y = rad(o.rotationY);
  obj.userData = { levelId: o.id, collider: o.collider, tags: o.tags ?? [], label: o.label };
  return obj;
}

/** 渐变天空球（天顶 → 地平线雾色 → 地面色），不受雾影响 */
function skyDome(sky: string, horizon: string, groundColor: string, span: number): THREE.Mesh {
  const top = new THREE.Color(sky).multiplyScalar(0.85);
  const mat = new THREE.ShaderMaterial({
    side: THREE.BackSide,
    depthWrite: false,
    fog: false,
    uniforms: { top: { value: top }, horizon: { value: new THREE.Color(horizon) }, bottom: { value: new THREE.Color(groundColor) } },
    vertexShader: 'varying vec3 vDir; void main() { vDir = normalize(position); gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }',
    fragmentShader: `uniform vec3 top; uniform vec3 horizon; uniform vec3 bottom; varying vec3 vDir;
      void main() { float h = vDir.y; vec3 c = h > 0.0 ? mix(horizon, top, pow(smoothstep(0.0, 0.6, h), 0.8)) : mix(horizon, bottom, smoothstep(0.0, 0.2, -h));
      gl_FragColor = vec4(c, 1.0);
      #include <tonemapping_fragment>
      #include <colorspace_fragment>
      }`,
  });
  const mesh = new THREE.Mesh(new THREE.SphereGeometry(Math.min(900, span * 5), 32, 16), mat);
  mesh.name = 'sky';
  mesh.renderOrder = -1;
  mesh.frustumCulled = false;
  return mesh;
}

// ------------------------------------------------------------ 场景文字牌

function signTexture(text: string, sub: string | undefined, bg: string | null, aspect: number): THREE.CanvasTexture {
  const H = 256;
  const W = Math.round(H * aspect);
  const canvas = document.createElement('canvas');
  canvas.width = W;
  canvas.height = H;
  const ctx = canvas.getContext('2d')!;
  const font = "'PingFang SC', 'Microsoft YaHei', 'Noto Sans CJK SC', system-ui, sans-serif";
  if (bg) {
    ctx.fillStyle = bg;
    ctx.fillRect(0, 0, W, H);
    ctx.strokeStyle = 'rgba(255,255,255,0.85)';
    ctx.lineWidth = 10;
    ctx.strokeRect(14, 14, W - 28, H - 28);
  }
  ctx.fillStyle = bg ? '#ffffff' : 'rgba(255,255,255,0.92)';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  const mainSize = sub ? H * 0.36 : H * 0.46;
  let size = mainSize;
  ctx.font = `700 ${size}px ${font}`;
  while (ctx.measureText(text).width > W * 0.88 && size > 20) {
    size -= 4;
    ctx.font = `700 ${size}px ${font}`;
  }
  ctx.fillText(text, W / 2, sub ? H * 0.4 : H / 2);
  if (sub) {
    ctx.font = `500 ${H * 0.2}px ${font}`;
    ctx.globalAlpha = 0.85;
    ctx.fillText(sub, W / 2, H * 0.74);
  }
  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = 8;
  return tex;
}

/**
 * 文字牌：文字面朝本地 +Z（rotationY=0 时面向南方 / 从 +Z 走来的玩家）。
 * position：wall/hanging 为牌面中心，post 为立柱底部，floor 为地面中心。
 */
export function buildSign(s: LevelSign): THREE.Object3D {
  const group = new THREE.Group();
  group.name = `sign:${s.id}`;
  const style = s.style ?? 'post';
  const width = s.width ?? Math.min(4, Math.max(1.2, s.text.length * 0.32 + 0.6));
  const height = width * (s.sub ? 0.36 : 0.3);
  const bg = s.color ?? '#1f3b57';

  if (style === 'floor') {
    const tex = signTexture(s.text, s.sub, null, width / height);
    const mat = new THREE.MeshStandardMaterial({ map: tex, transparent: true, roughness: 0.8, depthWrite: false, polygonOffset: true, polygonOffsetFactor: -2 });
    const plane = new THREE.Mesh(new THREE.PlaneGeometry(width, height).rotateX(-Math.PI / 2), mat);
    plane.position.y = 0.02;
    plane.receiveShadow = true;
    group.add(plane);
  } else {
    const tex = signTexture(s.text, s.sub, bg, width / height);
    const face = new THREE.MeshStandardMaterial({ map: tex, emissive: 0xffffff, emissiveMap: tex, emissiveIntensity: 0.35, roughness: 0.55 });
    const back = new THREE.MeshStandardMaterial({ color: new THREE.Color(bg).multiplyScalar(0.5), roughness: 0.6, metalness: 0.3 });
    const board = new THREE.Mesh(new THREE.BoxGeometry(width, height, 0.06), [back, back, back, back, face, back]);
    board.castShadow = true;
    const boardY = style === 'post' ? 2.0 : 0;
    board.position.y = boardY;
    group.add(board);
    const metal = new THREE.MeshStandardMaterial({ color: 0x5b6168, roughness: 0.4, metalness: 0.8 });
    if (style === 'post') {
      const pole = new THREE.Mesh(new THREE.CylinderGeometry(0.05, 0.06, boardY + height / 2, 12).translate(0, (boardY + height / 2) / 2, -0.05), metal);
      pole.castShadow = true;
      group.add(pole);
    } else if (style === 'hanging') {
      for (const x of [-width * 0.4, width * 0.4]) {
        const cable = new THREE.Mesh(new THREE.CylinderGeometry(0.008, 0.008, 1, 6).translate(0, height / 2 + 0.5, 0), metal);
        cable.position.x = x;
        group.add(cable);
      }
    }
  }
  group.position.set(...s.position);
  group.rotation.y = rad(s.rotationY);
  group.userData = { signId: s.id, text: s.text };
  return group;
}

