import data from '../generated/assets.json';

/**
 * 资产清单：由美术管线自动写入 src/generated/assets.json（不要手改）。
 * 游戏代码只通过资产 id 取资源，美术重做/替换资产时代码无需修改。
 */
export interface AssetInfo {
  id: string;
  name: string;
  category: string;
  kind: 'model' | 'texture' | 'image' | 'procedural';
  /** ready：生产完成；fallback：降级产物；procedural：需要代码程序化实现 */
  status: 'ready' | 'fallback' | 'procedural';
  url?: string;
  maps?: { color: string; normal?: string; roughness?: string };
  animationFiles?: Record<string, string>;
  animations?: string[];
  targetHeight?: number;
  repeatMeters?: number;
  /** Blender 生成的 LOD，ratio 越小越简化（配合 THREE.LOD 使用，见 Assets.loadAssetLOD） */
  lods?: { url: string; ratio: number; triangles: number }[];
  /** 碰撞盒（模型本地坐标，原点在底部中心，单位米） */
  collider?: { type: 'box'; size: [number, number, number]; center: [number, number, number] };
  description: string;
}

const assets = (data as unknown as { assets: Record<string, AssetInfo> }).assets;

/** 取资产信息；不存在时返回 undefined（应回退到程序化实现） */
export function asset(id: string): AssetInfo | undefined {
  return assets[id];
}

/** 有可加载的文件（模型 url 或贴图组）时返回 true */
export function hasFile(id: string): boolean {
  const a = assets[id];
  return !!a && a.kind !== 'procedural' && !!(a.url || a.maps);
}

export function allAssets(): AssetInfo[] {
  return Object.values(assets);
}
