import type { Task } from '../../src/harness/types';
import { api, artifactUrl, guard, h, isImage, KIND_LABEL, lightbox, md, since, STATUS_LABEL, toast } from './dom';
import { progressBar } from './home';
import type { Ctx } from './plan';
import type { GalleryGroup } from './types';

const LANES = [
  ['art', '美术'],
  ['scene', '场景（Blender）'],
  ['code', '编码'],
  ['qa', 'QA'],
] as const;

interface ProdUI {
  keepGoing: boolean;
  critic: boolean;
  lanes: Set<string>;
  improve: string;
  selected: string | null;
}
const uiState = new Map<string, ProdUI>();

let galleryCache: { name: string; at: number; groups: GalleryGroup[] } | null = null;
async function galleryFor(name: string): Promise<GalleryGroup[]> {
  if (galleryCache?.name === name && Date.now() - galleryCache.at < 4000) return galleryCache.groups;
  const groups = await api<GalleryGroup[]>(`/api/games/${encodeURIComponent(name)}/gallery`);
  galleryCache = { name, at: Date.now(), groups };
  return groups;
}

export function productionTab(ctx: Ctx): HTMLElement {
  const { data, name } = ctx;
  const s = data.state;
  const ui = uiState.get(name) ?? { keepGoing: true, critic: true, lanes: new Set(LANES.map((l) => l[0])), improve: '', selected: null };
  uiState.set(name, ui);

  if (!s.production) {
    return h('div.empty', h('p', '还没有生产计划。请先在「策划」页完成预制作。'), h('button.primary', { onclick: () => ctx.go('plan') }, '去策划'));
  }
  const tasks = s.production.tasks;
  const st = (t: Task) => s.tasks[t.id] ?? { status: 'pending' as const, attempts: 0 };
  const p = data.summary.progress;
  const running = data.job?.running;
  const isProd = (running || !!data.summary.external) && (!data.job || !running || data.job.kind === 'run' || data.job!.kind === 'improve' || data.job!.kind === 'create');

  const check = (label: string, value: boolean, set: (v: boolean) => void) => {
    const el = h('input', { type: 'checkbox', checked: value }) as HTMLInputElement;
    el.addEventListener('change', () => set(el.checked));
    return h('label.check', el, label);
  };
  const opts = () => ({ keepGoing: ui.keepGoing, critic: ui.critic, lanes: ui.lanes.size === LANES.length ? [] : [...ui.lanes] });

  const allDone = p.total > 0 && p.finished === p.total;
  const controls = h(
    'div.panel.controls',
    h(
      'div.row',
      running
        ? h('button.danger', { onclick: guard(() => api(`/api/games/${encodeURIComponent(name)}/stop`, { body: {} })) }, '■ 停止')
        : h(
            'button.primary',
            {
              disabled: !!data.summary.external,
              onclick: guard(async () => {
                if (!ui.lanes.size) throw new Error('至少选择一条生产线');
                await api(`/api/games/${encodeURIComponent(name)}/run`, { body: opts() });
                toast('开始制作', 'ok');
                await ctx.refresh();
              }),
            },
            data.summary.external ? '终端中运行中…' : allDone ? '重新检查 / 继续' : p.finished ? '▶ 继续制作' : '▶ 开始制作',
          ),
      check('失败后继续其他任务', ui.keepGoing, (v) => (ui.keepGoing = v)),
      check('视觉评审', ui.critic, (v) => (ui.critic = v)),
      h('span.sep'),
      h('span.muted.small', '生产线：'),
      LANES.map(([id, label]) =>
        check(label, ui.lanes.has(id), (v) => {
          if (v) ui.lanes.add(id);
          else ui.lanes.delete(id);
        }),
      ),
    ),
    allDone
      ? (() => {
          const inp = h('input.grow', { value: ui.improve, placeholder: '追加新需求进行迭代，例如：加入一个 Boss 战和背景音乐' }) as HTMLInputElement;
          inp.addEventListener('input', () => (ui.improve = inp.value));
          return h(
            'div.row',
            inp,
            h(
              'button.ghost',
              {
                disabled: running,
                onclick: guard(async () => {
                  await api(`/api/games/${encodeURIComponent(name)}/improve`, { body: { request: inp.value, ...opts() } });
                  ui.improve = '';
                  await ctx.refresh();
                }),
              },
              '迭代',
            ),
          );
        })()
      : null,
  );

  const first = Object.values(s.tasks).map((t) => t.startedAt).filter(Boolean).sort()[0];
  const last = Object.values(s.tasks).map((t) => t.finishedAt).filter(Boolean).sort().pop();
  const activeTasks = tasks.filter((t) => st(t).status === 'running');
  const overview = h(
    'div.panel.overview',
    h('div.row', h('b.big-num', `${p.percent}%`), h('span', `${p.finished} / ${p.total} 个任务完成`), h('span.grow'), first ? h('span.muted.small', '累计用时 ', h('span', { 'data-since': first, 'data-end': isProd ? '' : (last ?? '') }, since(first, isProd ? undefined : last))) : null),
    progressBar(p, true),
    h(
      'div.row.counts',
      Object.entries(STATUS_LABEL).map(([k, label]) => (p.counts[k] ? h(`span.chip.s-${k}`, `${label} ${p.counts[k]}`) : null)),
    ),
    activeTasks.length
      ? h(
          'div.active',
          h('span.muted.small', '正在进行：'),
          activeTasks.map((t) => h('button.chip.s-running', { onclick: () => select(t.id) }, `${t.title} · `, h('span', { 'data-since': st(t).startedAt }, since(st(t).startedAt)))),
        )
      : null,
  );

  const phases = s.production.phases
    .map((ph) => {
      const list = tasks.filter((t) => t.phase === ph.id);
      if (!list.length) return null;
      const done = list.filter((t) => ['done', 'skipped'].includes(st(t).status)).length;
      return h(
        'section.phase',
        h('header', h('h3', ph.title), h('span.muted.small', ph.description), h('span.grow'), h('span.small', `${done}/${list.length}`)),
        h(
          'div.tasks',
          list.map((t) => {
            const ts = st(t);
            const thumb = (ts.artifacts ?? []).filter(isImage).slice(-1)[0];
            return h(
              `button.task.s-${ts.status}${ui.selected === t.id ? '.sel' : ''}`,
              { onclick: () => select(t.id), 'data-id': t.id },
              thumb ? h('img.thumb', { src: artifactUrl(name, thumb), loading: 'lazy' }) : null,
              h('div.task-top', h('span.kind', KIND_LABEL[t.kind] ?? t.kind), h(`span.st`, STATUS_LABEL[ts.status])),
              h('div.task-title', t.title),
              h(
                'div.task-meta',
                ts.status === 'running' ? h('span', { 'data-since': ts.startedAt }, since(ts.startedAt)) : ts.finishedAt && ts.startedAt ? since(ts.startedAt, ts.finishedAt) : '',
                ts.attempts > 1 ? ` · 第 ${ts.attempts} 次` : '',
                ts.score !== undefined ? ` · ${ts.score}/10` : '',
              ),
            );
          }),
        ),
      );
    })
    .filter(Boolean);

  const drawer = h('div.drawer-host');
  const select = (id: string | null) => {
    ui.selected = id;
    root.querySelectorAll('.task.sel').forEach((e) => e.classList.remove('sel'));
    if (id) root.querySelector(`.task[data-id="${CSS.escape(id)}"]`)?.classList.add('sel');
    renderDrawer();
  };

  const renderDrawer = () => {
    drawer.replaceChildren();
    const t = tasks.find((x) => x.id === ui.selected);
    if (!t) return;
    const ts = st(t);
    const imgs = (ts.artifacts ?? []).filter(isImage).map((a) => ({ url: artifactUrl(name, a), name: a.split('/').pop()! }));
    const files = (ts.artifacts ?? []).filter((a) => !isImage(a));
    const stageBox = h('div');
    if (t.assetId)
      galleryFor(name).then((groups) => {
        const g = groups.find((x) => x.id === t.assetId);
        if (!g) return;
        const list = g.images.map((i) => ({ url: i.url, name: i.name }));
        stageBox.replaceChildren(
          h('h4', `资产「${g.title}」的中间产物（${g.images.length}）`),
          h('div.thumbs', list.map((im, i) => h('figure', { onclick: () => lightbox(list, i) }, h('img', { src: im.url, loading: 'lazy' }), h('figcaption', im.name)))),
        );
      });
    const deps = [...t.deps, ...(t.softDeps ?? [])];
    drawer.append(
      h(
        'aside.drawer',
        h('header', h('div', h('div.muted.small', `${t.id} · ${KIND_LABEL[t.kind] ?? t.kind}`), h('h3', t.title)), h('button.ghost', { onclick: () => select(null) }, '×')),
        h(
          'div.row',
          h(`span.chip.s-${ts.status}`, STATUS_LABEL[ts.status]),
          ts.attempts ? h('span.muted.small', `尝试 ${ts.attempts} 次`) : null,
          ts.startedAt ? h('span.muted.small', `用时 ${since(ts.startedAt, ts.finishedAt)}`) : null,
          ts.score !== undefined ? h('span.chip', `评分 ${ts.score}/10`) : null,
        ),
        ts.error ? h('pre.err', ts.error) : null,
        ts.summary ? h('div', h('h4', '结果'), md(ts.summary)) : null,
        ts.notes?.length ? h('div', h('h4', '过程记录'), h('ul', ts.notes.map((n) => h('li', n)))) : null,
        t.acceptance.length ? h('div', h('h4', '验收标准'), h('ul', t.acceptance.map((a) => h('li', a)))) : null,
        imgs.length
          ? h('div', h('h4', `截图 / 产物（${imgs.length}）`), h('div.thumbs', imgs.map((im, i) => h('figure', { onclick: () => lightbox(imgs, i) }, h('img', { src: im.url, loading: 'lazy' }), h('figcaption', im.name)))))
          : null,
        stageBox,
        files.length ? h('div', h('h4', '文件'), h('ul', files.map((f) => h('li', h('a', { href: artifactUrl(name, f), target: '_blank' }, f))))) : null,
        deps.length
          ? h('div', h('h4', '依赖'), h('div.row.wrap', deps.map((dep) => h(`button.chip.s-${s.tasks[dep]?.status ?? 'pending'}`, { onclick: () => select(dep) }, dep))))
          : null,
        h(
          'div.row.end',
          h(
            'button.ghost',
            {
              disabled: running,
              onclick: guard(async () => {
                if (!confirm(`重做「${t.title}」及其所有下游任务？`)) return;
                await api(`/api/games/${encodeURIComponent(name)}/redo`, { body: { patterns: [t.id] } });
                toast('已标记重做，点击「继续制作」执行', 'ok');
                await ctx.refresh();
              }),
            },
            '重做此任务及下游',
          ),
        ),
      ),
    );
  };

  const root = h('div.production', controls, overview, phases, drawer);
  renderDrawer();
  return root;
}
