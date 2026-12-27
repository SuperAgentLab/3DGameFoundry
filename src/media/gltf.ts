import fs from 'node:fs';
import { Document, NodeIO, Primitive } from '@gltf-transform/core';
import { ALL_EXTENSIONS } from '@gltf-transform/extensions';
import { dedup, getBounds, meshopt, prune, resample, simplify, textureCompress, weld } from '@gltf-transform/functions';
import draco3d from 'draco3dgltf';
import { MeshoptDecoder, MeshoptEncoder, MeshoptSimplifier } from 'meshoptimizer';
import sharp from 'sharp';

export interface ModelStats {
  triangles: number;
  vertices: number;
  meshes: number;
  materials: number;
  textures: number;
  maxTextureSize: number;
  animations: string[];
  skinned: boolean;
  /** 场景包围盒尺寸（含节点变换，米）[x, y, z] */
  size: [number, number, number];
  sizeKB: number;
}

let ioPromise: Promise<NodeIO> | null = null;

/** 支持读取 Draco / Meshopt 压缩的模型；输出统一用 Meshopt（three 自带本地解码器，无需联网） */
function io(): Promise<NodeIO> {
  ioPromise ??= (async () => {
    await Promise.all([MeshoptDecoder.ready, MeshoptEncoder.ready]);
    return new NodeIO().registerExtensions(ALL_EXTENSIONS).registerDependencies({
      'draco3d.decoder': await draco3d.createDecoderModule(),
      'meshopt.decoder': MeshoptDecoder,
      'meshopt.encoder': MeshoptEncoder,
    });
  })();
  return ioPromise;
}

function stripCompression(doc: Document) {
  for (const ext of doc.getRoot().listExtensionsUsed()) {
    if (ext.extensionName === 'KHR_draco_mesh_compression' || ext.extensionName === 'EXT_meshopt_compression') ext.dispose();
  }
}

function countPrimitive(p: Primitive): { tris: number; verts: number } {
  const pos = p.getAttribute('POSITION');
  const verts = pos?.getCount() ?? 0;
  const idx = p.getIndices();
  const n = idx ? idx.getCount() : verts;
  return { tris: p.getMode() === Primitive.Mode.TRIANGLES ? Math.floor(n / 3) : 0, verts };
}

export function documentStats(doc: Document, fileSize: number): ModelStats {
  const root = doc.getRoot();
  let triangles = 0;
  let vertices = 0;
  for (const mesh of root.listMeshes()) {
    for (const p of mesh.listPrimitives()) {
      const c = countPrimitive(p);
      triangles += c.tris;
      vertices += c.verts;
    }
  }
  let maxTextureSize = 0;
  for (const t of root.listTextures()) {
    const s = t.getSize();
    if (s) maxTextureSize = Math.max(maxTextureSize, s[0], s[1]);
  }
  const scene = root.getDefaultScene() ?? root.listScenes()[0];
  let size: [number, number, number] = [0, 0, 0];
  if (scene) {
    const b = getBounds(scene);
    size = [0, 1, 2].map((i) => Math.round((b.max[i] - b.min[i]) * 1000) / 1000) as [number, number, number];
  }
  return {
    triangles,
    vertices,
    meshes: root.listMeshes().length,
    materials: root.listMaterials().length,
    textures: root.listTextures().length,
    maxTextureSize,
    animations: root.listAnimations().map((a, i) => a.getName() || `animation_${i}`),
    skinned: root.listSkins().length > 0,
    size,
    sizeKB: Math.round(fileSize / 1024),
  };
}

/** 写出去掉 Draco/Meshopt 压缩的副本（Blender 无法导入 Meshopt） */
export async function decompressModel(src: string, dest: string): Promise<void> {
  const nodeIO = await io();
  const doc = await nodeIO.read(src);
  stripCompression(doc);
  await nodeIO.write(dest, doc);
}

export async function modelStats(file: string): Promise<ModelStats> {
  const doc = await (await io()).read(file);
  return documentStats(doc, fs.statSync(file).size);
}

export interface OptimizeOptions {
  /** 三角面预算；超出时用 meshoptimizer 减面（骨骼模型不减面，避免蒙皮失真） */
  maxTriangles: number;
  /** 贴图最长边上限 */
  maxTextureSize: number;
}

export interface OptimizeResult {
  before: ModelStats;
  after: ModelStats;
  steps: string[];
}

/** 资产优化：去重、清理、动画重采样、超预算减面、贴图限尺寸并重新压缩 */
export async function optimizeModel(src: string, dest: string, opts: OptimizeOptions): Promise<OptimizeResult> {
  const nodeIO = await io();
  const doc = await nodeIO.read(src);
  const before = documentStats(doc, fs.statSync(src).size);
  const steps: string[] = ['dedup', 'prune', 'resample'];
  if (doc.getRoot().listExtensionsUsed().some((e) => /draco|meshopt/i.test(e.extensionName))) {
    stripCompression(doc);
    steps.unshift('解压 Draco/Meshopt');
  }
  await doc.transform(dedup(), prune(), resample());

  if (before.triangles > opts.maxTriangles && !before.skinned) {
    await MeshoptSimplifier.ready;
    await doc.transform(weld());
    // 误差容限逐级放宽，直到满足面数预算（误差为网格半径的比例）
    for (const error of [0.005, 0.02, 0.05]) {
      const current = documentStats(doc, 0).triangles;
      if (current <= opts.maxTriangles) break;
      const ratio = Math.max(0.02, opts.maxTriangles / current);
      await doc.transform(simplify({ simplifier: MeshoptSimplifier, ratio, error }));
      steps.push(`simplify(ratio=${ratio.toFixed(2)}, error=${error}) → ${documentStats(doc, 0).triangles}`);
    }
    // 硬边/UV 接缝很多的模型标准减面减不动，用 sloppy 兜底（不保拓扑，仅用于超预算的情况）
    const remaining = documentStats(doc, 0).triangles;
    if (remaining > opts.maxTriangles) {
      sloppySimplify(doc, opts.maxTriangles / remaining);
      steps.push(`simplifySloppy → ${documentStats(doc, 0).triangles}`);
    }
  } else if (before.triangles > opts.maxTriangles) {
    steps.push('超出面数预算，但为骨骼模型，跳过减面');
  }

  if (before.textures > 0) {
    await doc.transform(
      textureCompress({ encoder: sharp, resize: [opts.maxTextureSize, opts.maxTextureSize], quality: 88 }),
    );
    steps.push(`textureCompress(max=${opts.maxTextureSize})`);
  }

  // 量化压缩后包围盒读数会失真，所以先统计再压缩
  const after = documentStats(doc, 0);
  await doc.transform(meshopt({ encoder: MeshoptEncoder, level: 'medium' }));
  steps.push('meshopt 压缩');

  await nodeIO.write(dest, doc);
  after.sizeKB = Math.round(fs.statSync(dest).size / 1024);
  return { before, after, steps };
}

/**
 * 只保留动画轨道（删除网格与蒙皮），并把动画重命名为 name。
 * 用于 Tripo 动画重定向结果：同一骨架、节点名一致，游戏里把这些剪辑挂到主模型的 AnimationMixer 上即可。
 */
export async function extractAnimations(src: string, dest: string, name: string): Promise<string[]> {
  const nodeIO = await io();
  const doc = await nodeIO.read(src);
  stripCompression(doc);
  const root = doc.getRoot();
  for (const node of root.listNodes()) {
    node.setMesh(null);
    node.setSkin(null);
  }
  const anims = root.listAnimations();
  anims.forEach((a, i) => a.setName(anims.length === 1 ? name : `${name}_${i}`));
  await doc.transform(prune({ keepLeaves: true }), resample());
  await nodeIO.write(dest, doc);
  return anims.map((a) => a.getName());
}

function sloppySimplify(doc: Document, ratio: number) {
  for (const mesh of doc.getRoot().listMeshes()) {
    for (const prim of mesh.listPrimitives()) {
      const idx = prim.getIndices();
      const pos = prim.getAttribute('POSITION');
      if (!idx || !pos || prim.getMode() !== Primitive.Mode.TRIANGLES) continue;
      const indices = new Uint32Array(idx.getArray()!);
      const target = Math.max(3, Math.floor((indices.length * ratio) / 3) * 3);
      if (target >= indices.length) continue;
      const positions = new Float32Array(pos.getArray()!);
      const [next] = MeshoptSimplifier.simplifySloppy(indices, positions, 3, null, target, 0.05);
      if (next.length >= 3) idx.setArray(new Uint32Array(next));
    }
  }
}

export function formatStats(s: ModelStats): string {
  return `${s.triangles.toLocaleString()} 三角面，${s.meshes} 网格，${s.materials} 材质，${s.textures} 贴图（最大 ${s.maxTextureSize}px），${s.sizeKB}KB，尺寸 ${s.size.join('×')}，${s.skinned ? '有骨骼' : '无骨骼'}，动画：${s.animations.join(', ') || '无'}`;
}
