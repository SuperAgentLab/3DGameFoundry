import * as THREE from 'three';
import { GLTFLoader, type GLTF } from 'three/addons/loaders/GLTFLoader.js';
import { MeshoptDecoder } from 'three/addons/libs/meshopt_decoder.module.js';
import * as SkeletonUtils from 'three/addons/utils/SkeletonUtils.js';
import { asset } from './Manifest';

// 资产管线输出的模型使用 Meshopt 压缩，解码器随 three 一起打包，无需联网
const loader = new GLTFLoader().setMeshoptDecoder(MeshoptDecoder);
const cache = new Map<string, Promise<GLTF>>();

export interface LoadedModel {
  root: THREE.Object3D;
  animations: THREE.AnimationClip[];
  /** 加载失败时为 true，root 是一个占位方块 */
  placeholder: boolean;
}

export interface LoadModelOptions {
  /** 把模型等比缩放到这个高度（米） */
  targetHeight?: number;
  /** 让模型底部贴在 y=0 */
  groundAlign?: boolean;
  castShadow?: boolean;
  receiveShadow?: boolean;
}

/**
 * 加载 glTF/GLB 模型。url 用相对路径，例如 'assets/robot-expressive/RobotExpressive.glb'（不要以 / 开头）。
 * 同一 url 只下载一次，每次返回独立克隆（支持骨骼动画）。
 */
export async function loadModel(url: string, opts: LoadModelOptions = {}): Promise<LoadedModel> {
  const { targetHeight, groundAlign = true, castShadow = true, receiveShadow = false } = opts;
  let gltf: GLTF;
  try {
    if (!cache.has(url)) cache.set(url, loader.loadAsync(url));
    gltf = await cache.get(url)!;
  } catch (err) {
    console.warn(`模型加载失败，使用占位方块：${url}`, err);
    const box = new THREE.Mesh(
      new THREE.BoxGeometry(1, targetHeight ?? 1, 1),
      new THREE.MeshStandardMaterial({ color: 0xff00ff }),
    );
    box.position.y = (targetHeight ?? 1) / 2;
    const root = new THREE.Group();
    root.add(box);
    return { root, animations: [], placeholder: true };
  }

  const model = SkeletonUtils.clone(gltf.scene);
  model.traverse((o) => {
    if ((o as THREE.Mesh).isMesh) {
      o.castShadow = castShadow;
      o.receiveShadow = receiveShadow;
    }
  });

  const root = new THREE.Group();
  root.add(model);
  if (targetHeight || groundAlign) {
    const size = measure(model).getSize(new THREE.Vector3());
    if (targetHeight && size.y > 0) model.scale.multiplyScalar(targetHeight / size.y);
    if (groundAlign) model.position.y -= measure(model).min.y;
  }
  return { root, animations: gltf.animations, placeholder: false };
}

/** 计算包围盒前必须先更新矩阵；骨骼网格要按骨骼姿态逐顶点计算（precise），否则尺寸会严重失真 */
function measure(obj: THREE.Object3D): THREE.Box3 {
  obj.updateMatrixWorld(true);
  let skinned = false;
  obj.traverse((o) => {
    if ((o as THREE.SkinnedMesh).isSkinnedMesh) skinned = true;
  });
  return new THREE.Box3().setFromObject(obj, skinned);
}

/** 按资产 id 加载模型（尺寸取清单中的 targetHeight），并合并清单里的额外动画文件 */
export async function loadAssetModel(id: string, opts: LoadModelOptions = {}): Promise<LoadedModel> {
  const a = asset(id);
  if (!a?.url) {
    console.warn(`资产 ${id} 没有模型文件，使用占位方块`);
    return loadModel(`missing/${id}.glb`, { targetHeight: a?.targetHeight, ...opts });
  }
  const model = await loadModel(a.url, { targetHeight: a.targetHeight, ...opts });
  if (a.animationFiles) model.animations = [...model.animations, ...(await loadClips(a.animationFiles))];
  return model;
}

/**
 * 按资产 id 加载带 LOD 的静态模型：近处用原模型，远处切换到 Blender 生成的简化版本。
 * distances 为各级切换距离（米），清单里没有 LOD 时等同于 loadAssetModel。
 */
export async function loadAssetLOD(id: string, distances = [25, 60], opts: LoadModelOptions = {}): Promise<THREE.Object3D> {
  const a = asset(id);
  const base = await loadAssetModel(id, opts);
  if (!a?.lods?.length || base.placeholder) return base.root;
  const lod = new THREE.LOD();
  lod.addLevel(base.root, 0);
  const levels = await Promise.all(a.lods.map((l) => loadModel(l.url, { targetHeight: a.targetHeight, ...opts })));
  levels.forEach((m, i) => {
    if (!m.placeholder) lod.addLevel(m.root, distances[i] ?? distances[distances.length - 1] * (i + 1));
  });
  return lod;
}

/** 加载仅含动画轨道的 glb，返回以动画名命名的剪辑 */
export async function loadClips(files: Record<string, string>): Promise<THREE.AnimationClip[]> {
  const out: THREE.AnimationClip[] = [];
  for (const [name, url] of Object.entries(files)) {
    try {
      if (!cache.has(url)) cache.set(url, loader.loadAsync(url));
      const clip = (await cache.get(url)!).animations[0];
      if (clip) {
        const c = clip.clone();
        c.name = name;
        out.push(c);
      }
    } catch (err) {
      console.warn(`动画加载失败：${url}`, err);
    }
  }
  return out;
}

const textureLoader = new THREE.TextureLoader();

/** 加载贴图。color=true 表示颜色贴图（sRGB）；repeat 为平铺次数 */
export async function loadTexture(url: string, opts: { color?: boolean; repeat?: [number, number] } = {}): Promise<THREE.Texture> {
  const tex = await textureLoader.loadAsync(url);
  tex.colorSpace = opts.color === false ? THREE.NoColorSpace : THREE.SRGBColorSpace;
  tex.anisotropy = 8;
  if (opts.repeat) {
    tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
    tex.repeat.set(...opts.repeat);
  }
  return tex;
}

/**
 * 按资产 id 创建 PBR 材质。surfaceSize 为表面的世界尺寸（米），平铺次数 = 尺寸 / 清单中的 repeatMeters。
 * 资产不可用时返回 fallbackColor 的纯色材质。
 */
export async function loadPBRMaterial(
  id: string,
  surfaceSize: [number, number] = [1, 1],
  fallbackColor: THREE.ColorRepresentation = 0x888888,
): Promise<THREE.MeshStandardMaterial> {
  const a = asset(id);
  if (!a?.maps) return new THREE.MeshStandardMaterial({ color: fallbackColor, roughness: 0.8 });
  const r = a.repeatMeters ?? 2;
  const repeat: [number, number] = [surfaceSize[0] / r, surfaceSize[1] / r];
  try {
    const [map, normalMap, roughnessMap] = await Promise.all([
      loadTexture(a.maps.color, { repeat }),
      a.maps.normal ? loadTexture(a.maps.normal, { color: false, repeat }) : undefined,
      a.maps.roughness ? loadTexture(a.maps.roughness, { color: false, repeat }) : undefined,
    ]);
    return new THREE.MeshStandardMaterial({ map, normalMap, roughnessMap, roughness: roughnessMap ? 1 : 0.8 });
  } catch (err) {
    console.warn(`材质 ${id} 加载失败，使用纯色`, err);
    return new THREE.MeshStandardMaterial({ color: fallbackColor, roughness: 0.8 });
  }
}

/** 骨骼动画小工具：play('Walking') 会平滑切换动作。 */
export class Animator {
  readonly mixer: THREE.AnimationMixer;
  private readonly actions = new Map<string, THREE.AnimationAction>();
  private current?: THREE.AnimationAction;

  constructor(root: THREE.Object3D, clips: THREE.AnimationClip[]) {
    this.mixer = new THREE.AnimationMixer(root);
    this.addClips(clips);
  }

  addClips(clips: THREE.AnimationClip[]) {
    for (const clip of clips) this.actions.set(clip.name, this.mixer.clipAction(clip));
  }

  get names(): string[] {
    return [...this.actions.keys()];
  }

  play(name: string, fade = 0.2, loop = true) {
    const next = this.actions.get(name);
    if (!next || next === this.current) return;
    next.reset();
    next.setLoop(loop ? THREE.LoopRepeat : THREE.LoopOnce, Infinity);
    next.clampWhenFinished = !loop;
    next.fadeIn(fade).play();
    this.current?.fadeOut(fade);
    this.current = next;
  }

  setTimeScale(scale: number) {
    if (this.current) this.current.timeScale = scale;
  }

  update(dt: number) {
    this.mixer.update(dt);
  }
}
