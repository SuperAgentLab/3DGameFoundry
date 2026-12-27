import type { SceneDesign } from '../../src/harness/types';
import { api, clock, guard, h, lightbox, md, toast } from './dom';
import type { Ctx } from './plan';
import type { SceneArt } from './types';

const feedbackOf = new Map<string, string>();

function figure(url: string | null, caption: string, all: { url: string; name: string }[]): HTMLElement | null {
  if (!url) return null;
  const i = all.length;
  all.push({ url, name: caption });
  return h('figure', { onclick: () => lightbox(all, i) }, h('img', { src: url, loading: 'lazy' }), h('figcaption', caption));
}

function swatches(colors: string[]) {
  const sw = colors.map((c) => ({ hex: c.match(/#[0-9a-f]{3,8}/i)?.[0], label: c })).filter((c) => c.hex);
  return sw.length ? h('div.palette.small', sw.map((c) => h('i', { style: { background: c.hex }, title: c.label }))) : null;
}

function sceneCard(ctx: Ctx, sc: SceneDesign, art: SceneArt | undefined): HTMLElement {
  const { name } = ctx;
  const key = `${name}/${sc.id}`;
  const images: { url: string; name: string }[] = [];
  const post = (body: { feedback?: string; use?: number }) =>
    api(`/api/games/${encodeURIComponent(name)}/scenes/${sc.id}/concept`, { body }).then(async () => {
      toast('已提交，进度见下方日志；完成后图像会自动刷新', 'ok');
      await ctx.refresh();
    });

  const fb = h('textarea', {
    rows: 3,
    value: feedbackOf.get(key) ?? '',
    placeholder: '对概念图的调整意见，例如：镜头再拉高一些看到整个广场；整体色调更暖；把中央的塔放大并移到画面左侧',
  }) as HTMLTextAreaElement;
  fb.addEventListener('input', () => feedbackOf.set(key, fb.value));

  const concept = art?.concept
    ? h('div.scene-concept', { onclick: () => lightbox(images, 0) }, h('img', { src: art.concept }))
    : h('div.empty.scene-concept', h('p', ctx.busy ? '有任务在运行…' : '还没有全局场景概念图'));
  if (art?.concept) images.push({ url: art.concept, name: `${sc.name} · 当前概念图 v${art.current}` });

  const versions = (art?.versions ?? []).slice().reverse();
  const versionRow = versions.length
    ? h(
        'div.versions',
        versions.map((v) =>
          h(
            `div.ver${v.v === art!.current ? '.on' : ''}`,
            v.url ? h('img', { src: v.url, loading: 'lazy', onclick: () => v.url && lightbox([{ url: v.url, name: `v${v.v}` }], 0) }) : null,
            h('div.row', h('b', `v${v.v}`), v.score !== undefined ? h('span.chip', `${v.score}/10`) : null, h('span.chip', v.source === 'graybox' ? '白模' : 'Seedream'), h('span.muted.small', clock(v.at))),
            v.feedback ? h('div.small', v.feedback) : null,
            v.v === art!.current
              ? h('span.muted.small', '当前版本')
              : h('button.ghost', { disabled: ctx.busy, onclick: guard(() => post({ use: v.v })) }, '设为当前'),
          ),
        ),
      )
    : null;

  const controls = h(
    'div.panel.scene-controls',
    h('h4', '概念图交互调整'),
    fb,
    h(
      'div.row',
      h(
        'button.primary',
        {
          disabled: ctx.busy || !art?.concept || !ctx.data.imageGen,
          title: ctx.data.imageGen ? '' : '需要在 .env 中配置 ARK_API_KEY（Seedream）',
          onclick: guard(async () => {
            if (!fb.value.trim()) throw new Error('请先写下调整意见');
            await post({ feedback: fb.value.trim() });
            feedbackOf.delete(key);
          }),
        },
        '按意见调整',
      ),
      h('button.ghost', { disabled: ctx.busy, onclick: guard(() => post({})) }, art?.concept ? '重新生成' : '生成概念图'),
    ),
    ctx.data.imageGen ? null : h('p.small.warn', '未配置 Seedream（ARK_API_KEY）：当前用 Blender 白模渲染作为场景图，无法按意见重绘。'),
    h('p.muted.small', '调整后，该场景的分割、前景 3D 资产与背景细化会在下次「开始制作」时按新图重做。'),
  );

  const zones = h(
    'table.grid',
    h('thead', h('tr', ['功能区', '位置', '描述', '玩法'].map((t) => h('th', t)))),
    h('tbody', sc.zones.map((z) => h('tr', h('td', h('b', z.name)), h('td', z.position), h('td.desc', z.description), h('td.desc', z.gameplay)))),
  );
  const crops = new Map((art?.crops ?? []).map((c) => [c.id, c]));
  const fg = h(
    'table.grid',
    h('thead', h('tr', ['前景物体', '资产', '尺寸 (m)', '数量', '摆放', '分割裁剪'].map((t) => h('th', t)))),
    h(
      'tbody',
      sc.foreground.map((o) => {
        const c = crops.get(o.id);
        return h(
          'tr',
          h('td', h('b', o.name), o.importance === 'hero' ? h('span.chip', '重点') : null, h('div.muted.small', o.description)),
          h('td', h('code', o.assetId)),
          h('td', o.size.join(' × ')),
          h('td', String(o.count)),
          h('td.desc', o.placement),
          h('td', c?.url ? h('img.crop', { src: c.url, onclick: () => lightbox([{ url: c.url!, name: o.name }], 0) }) : h('span.muted.small', c?.found === false ? '未在图中找到' : '—')),
        );
      }),
    ),
  );
  const bg = sc.background;
  const pipeline = h(
    'div.thumbs',
    [
      figure(art?.graybox ?? null, 'Blender 白模结构参考', images),
      figure(art?.grayboxPlan ?? null, '白模俯视图', images),
      figure(art?.overlay ?? null, '前景 / 背景分割', images),
      figure(art?.background ?? null, '背景层（去前景、超分）', images),
      figure(art?.backdrop ?? null, '天空盒（等距柱状）', images),
    ].filter(Boolean),
  );

  return h(
    'section.scene-card',
    h(
      'div.row',
      h('h3', sc.name),
      sc.main ? h('span.chip', '主场景') : null,
      h('code.muted', sc.id),
      h('span.grow'),
      h('span.muted.small', `${sc.size.width} × ${sc.size.depth} m · ${sc.timeOfDay} · ${sc.mood}`),
    ),
    h('p', sc.purpose),
    swatches(sc.palette),
    h('div.scene-main', h('div', concept, versionRow), controls),
    pipeline.childElementCount ? h('div', h('h4', '中间产物'), pipeline) : null,
    h('h4', '布局分区'),
    zones,
    h('h4', '前景物体（图生 3D）'),
    fg,
    h('h4', '背景（图像细化）'),
    h(
      'ul.small',
      h('li', h('b', '天空：'), bg.sky),
      h('li', h('b', '远景：'), bg.far),
      h('li', h('b', '地面：'), bg.ground),
      h('li', h('b', '围合：'), bg.walls),
      bg.textures.length ? h('li', h('b', '贴图：'), bg.textures.map((t) => `${t.assetId}（${t.region === 'ground' ? '地面' : '墙面'}）`).join('、')) : null,
    ),
    h('ul.small', h('li', h('b', '镜头：'), sc.camera), h('li', h('b', '动线：'), sc.flow), h('li', h('b', '光照：'), sc.lighting), sc.landmarks.length ? h('li', h('b', '地标：'), sc.landmarks.join('、')) : null),
  );
}

export function scenesDoc(ctx: Ctx): HTMLElement {
  const d = ctx.data.state.design;
  const art = new Map((ctx.data.sceneArt ?? []).map((a) => [a.id, a]));
  return h(
    'div.scenes',
    h('p.muted.small', '流程：场景布局方案 → 白模结构参考 → 全局场景概念图（可多轮按意见调整、切换版本）→ 视觉模型分割前景 / 背景 → 前景裁剪超分后图生 3D、背景补全超分并细化为天空盒与地面 / 墙面贴图。'),
    (d.scenes ?? [])
      .slice()
      .sort((a, b) => Number(b.main) - Number(a.main))
      .map((sc) => sceneCard(ctx, sc, art.get(sc.id))),
    h('details', h('summary', '完整场景设计文档'), md(ctx.data.docs.scenes)),
  );
}
