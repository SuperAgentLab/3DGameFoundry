import type { AssetCategory, AssetSpec, GameDesign, SceneDesign, SceneForeground } from './types';

/** 场景布局方案：清洗、与资产清单关联、文档 */

const FG_CATEGORIES: AssetCategory[] = ['prop', 'environment', 'vehicle'];
const DEFAULT_POLY: Record<string, number> = { prop: 3000, environment: 10000, vehicle: 12000 };

const slug = (v: unknown) =>
  String(v ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-|-$/g, '');
const str = (v: unknown, d = '') => (v === undefined || v === null ? d : String(v));
const num = (v: unknown, d: number) => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : d);
const hex = (v: unknown) => {
  const s = str(v).trim();
  return /^#?[0-9a-f]{6}$/i.test(s) ? (s.startsWith('#') ? s : `#${s}`) : null;
};

/**
 * 清洗场景设计师的输出。前景物体与背景贴图必须对应资产清单：
 * 已有资产直接关联（程序化的前景物体改为 AI 生成，走图生 3D）；不存在的按场景描述新建资产。
 */
export function sanitizeScenes(raw: unknown, assets: AssetSpec[]): { scenes: SceneDesign[]; assets: AssetSpec[]; changes: string[] } {
  const list = Array.isArray(raw) ? raw : Array.isArray((raw as any)?.scenes) ? (raw as any).scenes : [];
  const out = assets.map((a) => ({ ...a }));
  const byId = new Map(out.map((a) => [a.id, a]));
  const changes: string[] = [];
  const scenes: SceneDesign[] = [];
  const seen = new Set<string>();

  for (const s of list.slice(0, 4) as any[]) {
    let id = slug(s?.id) || `scene-${scenes.length + 1}`;
    while (seen.has(id)) id += '-2';
    seen.add(id);
    const size = Array.isArray(s?.size) ? { width: num(s.size[0], 40), depth: num(s.size[1], 40) } : { width: num(s?.size?.width, 40), depth: num(s?.size?.depth, 40) };

    const foreground: SceneForeground[] = [];
    for (const f of (Array.isArray(s?.foreground) ? s.foreground : []).slice(0, 10)) {
      const fid = slug(f?.id) || slug(f?.assetId);
      if (!fid) continue;
      const sz = Array.isArray(f?.size) ? f.size : [];
      const item: SceneForeground = {
        id: fid,
        name: str(f.name, fid),
        assetId: slug(f.assetId) || fid,
        description: str(f.description),
        placement: str(f.placement),
        size: [num(sz[0], 1), num(sz[1], 1), num(sz[2], 1)],
        count: Math.max(1, Math.round(num(f.count, 1))),
        importance: f.importance === 'hero' ? 'hero' : 'normal',
      };
      let a = byId.get(item.assetId);
      if (a && !FG_CATEGORIES.includes(a.category)) a = undefined;
      if (!a) {
        const category: AssetCategory = FG_CATEGORIES.includes(f.category) ? f.category : 'prop';
        let aid = item.assetId;
        while (byId.has(aid)) aid += '-fg';
        a = {
          id: aid,
          name: item.name,
          category,
          description: item.description,
          gameplayRole: `场景「${str(s.name, id)}」前景物体`,
          source: 'generate',
          priority: item.importance === 'hero' ? 'core' : 'nice',
          targetHeight: item.size[1],
          polyBudget: DEFAULT_POLY[category],
          textureSize: 1024,
          upscale: item.importance === 'hero' ? { factor: 2, regions: 'auto' } : undefined,
        };
        out.push(a);
        byId.set(aid, a);
        item.assetId = aid;
        changes.push(`新增前景资产 ${aid}（${item.name}）`);
      } else if (a.source === 'procedural') {
        a.source = 'generate';
        a.upscale ??= item.importance === 'hero' ? { factor: 2, regions: 'auto' } : undefined;
        changes.push(`${a.id} 作为场景前景物体，改为 AI 生成（图生 3D）`);
      }
      if (!foreground.some((x) => x.id === item.id)) foreground.push(item);
    }

    const textures: SceneDesign['background']['textures'] = [];
    for (const t of Array.isArray(s?.background?.textures) ? s.background.textures : []) {
      const region = /wall|墙|围|边界/i.test(String(t?.region ?? '')) || /wall/i.test(String(t?.assetId ?? '')) ? 'wall' : 'ground';
      let tid = slug(t?.assetId);
      if (!tid) continue;
      let a = byId.get(tid);
      if (a && a.category !== 'texture') {
        tid += '-tex';
        a = byId.get(tid);
      }
      if (!a) {
        a = {
          id: tid,
          name: str(t.name, `${str(s.name, id)}${region === 'ground' ? '地面' : '墙面'}`),
          category: 'texture',
          description: str(t.description, region === 'ground' ? str(s?.background?.ground) : str(s?.background?.walls)),
          gameplayRole: `场景「${str(s.name, id)}」背景${region === 'ground' ? '地面' : '墙面'}`,
          source: 'generate',
          priority: 'core',
          tileable: true,
          repeatMeters: num(t.repeatMeters, 4),
          textureSize: 1024,
        };
        out.push(a);
        byId.set(tid, a);
        changes.push(`新增背景贴图 ${tid}（${a.name}）`);
      } else if (a.source === 'procedural') {
        a.source = 'generate';
        changes.push(`${a.id} 作为场景背景贴图，改为从场景图细化生成`);
      }
      if (!textures.some((x) => x.assetId === tid)) textures.push({ assetId: tid, region });
    }

    scenes.push({
      id,
      name: str(s?.name, id),
      main: Boolean(s?.main),
      purpose: str(s?.purpose),
      size,
      mood: str(s?.mood),
      timeOfDay: str(s?.timeOfDay),
      lighting: str(s?.lighting),
      palette: (Array.isArray(s?.palette) ? s.palette : []).map(hex).filter(Boolean).slice(0, 8) as string[],
      camera: str(s?.camera, '高处 35° 俯视全景，主体位于画面中央'),
      flow: str(s?.flow),
      zones: (Array.isArray(s?.zones) ? s.zones : []).slice(0, 10).map((z: any) => ({
        name: str(z?.name),
        position: str(z?.position),
        description: str(z?.description),
        gameplay: str(z?.gameplay),
      })),
      landmarks: (Array.isArray(s?.landmarks) ? s.landmarks : []).map((x: unknown) => str(x)).slice(0, 8),
      foreground,
      background: {
        sky: str(s?.background?.sky),
        far: str(s?.background?.far),
        ground: str(s?.background?.ground),
        walls: str(s?.background?.walls),
        textures,
      },
    });
  }
  if (scenes.length && !scenes.some((s) => s.main)) scenes[0].main = true;
  scenes.forEach((s, i) => (s.main = s.main && scenes.findIndex((x) => x.main) === i));
  return { scenes, assets: out, changes };
}

export const mainScene = (d: GameDesign) => d.scenes?.find((s) => s.main) ?? d.scenes?.[0];

/** 资产在哪个场景里作为前景物体 / 背景贴图出现 */
export function sceneLinkOf(d: GameDesign, assetId: string): { scene: SceneDesign; foreground?: SceneForeground; texture?: { region: 'ground' | 'wall' } } | null {
  for (const scene of d.scenes ?? []) {
    const fg = scene.foreground.find((f) => f.assetId === assetId);
    if (fg) return { scene, foreground: fg };
    const tex = scene.background.textures.find((t) => t.assetId === assetId);
    if (tex) return { scene, texture: tex };
  }
  return null;
}

/** 给概念图提示词与下游角色用的场景文字描述 */
export function sceneBrief(s: SceneDesign): string {
  return [
    `场景「${s.name}」（${s.size.width}×${s.size.depth}m）：${s.purpose}`,
    `氛围：${s.mood}；时间：${s.timeOfDay}；光照：${s.lighting}${s.palette.length ? `；主色：${s.palette.join(' ')}` : ''}`,
    s.zones.length ? `分区：${s.zones.map((z) => `${z.name}（${z.position}）${z.description}`).join('；')}` : '',
    s.flow ? `玩家动线：${s.flow}` : '',
    s.landmarks.length ? `地标：${s.landmarks.join('、')}` : '',
    `前景物体：${s.foreground.map((f) => `${f.name}×${f.count}（${f.placement}，约 ${f.size.join('×')}m）：${f.description}`).join('；')}`,
    `背景：天空 ${s.background.sky}；远景 ${s.background.far}；地面 ${s.background.ground}；墙体/边界 ${s.background.walls}`,
  ]
    .filter(Boolean)
    .join('\n');
}

export function scenesMarkdown(scenes: SceneDesign[], notes: string, changes: string[]): string {
  const parts = scenes.map(
    (s) => `## ${s.name}（${s.id}）${s.main ? '〔主关卡〕' : ''}

- 功能定位：${s.purpose}
- 尺寸：${s.size.width} × ${s.size.depth} m
- 氛围 / 时间 / 光照：${s.mood}；${s.timeOfDay}；${s.lighting}
- 主色：${s.palette.join(' ') || '沿用美术设定'}
- 概念图构图：${s.camera}
- 玩家动线：${s.flow}
- 地标：${s.landmarks.join('、') || '-'}

### 分区

| 分区 | 位置 | 描述 | 玩法 |
|---|---|---|---|
${s.zones.map((z) => `| ${z.name} | ${z.position} | ${z.description.replace(/\|/g, '/')} | ${z.gameplay.replace(/\|/g, '/')} |`).join('\n')}

### 前景物体（分割后图生 3D）

| ID | 名称 | 资产 | 位置 | 尺寸(m) | 数量 | 重要性 | 外观 |
|---|---|---|---|---|---|---|---|
${s.foreground.map((f) => `| ${f.id} | ${f.name} | ${f.assetId} | ${f.placement.replace(/\|/g, '/')} | ${f.size.join('×')} | ${f.count} | ${f.importance} | ${f.description.replace(/\|/g, '/')} |`).join('\n')}

### 背景（细化为天空盒与贴图）

- 天空：${s.background.sky}
- 远景：${s.background.far}
- 地面：${s.background.ground}
- 墙体 / 边界：${s.background.walls}
- 贴图：${s.background.textures.map((t) => `${t.assetId}（${t.region === 'ground' ? '地面' : '墙面'}）`).join('、') || '无'}
`,
  );
  return `# 场景设计\n\n${notes}\n\n${changes.length ? `## 资产清单联动\n\n${changes.map((c) => `- ${c}`).join('\n')}\n\n` : ''}${parts.join('\n')}`;
}
