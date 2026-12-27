import sharp from 'sharp';

/** 单张截图的画面指标 */
export interface ShotMetrics {
  name: string;
  file: string;
  /** 出现最多的颜色（每通道 3 bit 量化）占画面的比例 */
  dominant: number;
  /** 平均亮度 0~255 */
  luma: number;
  /** 有明显明暗变化的像素比例（细节/纹理/轮廓的丰富程度） */
  edges: number;
  /** 截图时屏幕上可见的引导元素（名字标签、目标标记、区域名）数量 */
  guides: number;
  /** 截图时是否显示全屏界面（菜单/结算），这类截图不做画面检查 */
  overlay: boolean;
}

export interface VisualReport {
  shots: ShotMetrics[];
  /** 画面问题（VISUAL_GATE 开启时任何一条都会让验证不通过） */
  issues: string[];
  /** 高画质效果图（给视觉评审看） */
  beauty?: string;
}

// 缩到很小再统计：细碎的噪声纹理被平均掉，只剩物体轮廓、明暗分区这类"结构"
const W = 64;
const H = 36;

/** input 应为隐藏了 HTML 界面的纯 3D 画面截图 */
export async function measureShot(input: string | Buffer): Promise<Pick<ShotMetrics, 'dominant' | 'luma' | 'edges'>> {
  const { data } = await sharp(input).resize(W, H, { fit: 'fill', kernel: 'cubic' }).removeAlpha().raw().toBuffer({ resolveWithObject: true });
  const bins = new Map<number, number>();
  const luma = new Float32Array(W * H);
  let sum = 0;
  for (let i = 0; i < W * H; i++) {
    const r = data[i * 3];
    const g = data[i * 3 + 1];
    const b = data[i * 3 + 2];
    const key = ((r >> 5) << 6) | ((g >> 5) << 3) | (b >> 5);
    bins.set(key, (bins.get(key) ?? 0) + 1);
    luma[i] = 0.299 * r + 0.587 * g + 0.114 * b;
    sum += luma[i];
  }
  let edges = 0;
  for (let y = 1; y < H - 1; y++) {
    for (let x = 1; x < W - 1; x++) {
      const i = y * W + x;
      const gx = luma[i + 1] - luma[i - 1];
      const gy = luma[i + W] - luma[i - W];
      if (Math.hypot(gx, gy) > 14) edges++;
    }
  }
  return {
    dominant: Math.max(...bins.values()) / (W * H),
    luma: sum / (W * H),
    edges: edges / ((W - 2) * (H - 2)),
  };
}

/** 根据指标判断明显的画面问题；只检查游玩画面（不含菜单/结算界面） */
export function visualIssues(shots: ShotMetrics[]): string[] {
  const issues: string[] = [];
  const play = shots.filter((s) => !s.overlay);
  for (const s of play) {
    const pct = (v: number) => `${Math.round(v * 100)}%`;
    if (s.dominant >= 0.5 && s.edges < 0.05) {
      issues.push(`「${s.name}」画面 ${pct(s.dominant)} 是同一种颜色、细节极少（边缘 ${pct(s.edges)}）：镜头可能贴着墙/被遮挡，或场景空旷单调`);
    } else if (s.edges < 0.025) {
      issues.push(`「${s.name}」画面几乎没有细节（边缘 ${pct(s.edges)}）：物体太少、材质全是纯色，或者雾/泛光过强`);
    }
    if (s.luma < 30) issues.push(`「${s.name}」画面过暗（平均亮度 ${Math.round(s.luma)}/255）`);
    if (s.luma > 230) issues.push(`「${s.name}」画面过曝（平均亮度 ${Math.round(s.luma)}/255）`);
  }
  // 单张截图偶发问题可能是场景内容本身；超过一半的游玩截图有问题才算失败
  return issues.length && issues.length * 2 >= play.length ? issues : [];
}

export function formatVisual(v: VisualReport): string {
  const lines = v.shots.map(
    (s) =>
      `  ${s.name}${s.overlay ? '（界面）' : ''}：主色 ${Math.round(s.dominant * 100)}%，亮度 ${Math.round(s.luma)}，细节 ${Math.round(s.edges * 100)}%，引导元素 ${s.guides}`,
  );
  return lines.join('\n');
}
