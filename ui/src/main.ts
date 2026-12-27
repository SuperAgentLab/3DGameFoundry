import './style.css';
import { api, guard, h, lightbox, md, mount, since } from './dom';
import { homePage, progressBar, stageChip } from './home';
import { planBusyEditing, planTab, type Ctx } from './plan';
import { productionTab } from './production';
import type { GalleryGroup, GameDetail, JobInfo, UIConfig } from './types';

const app = document.getElementById('app')!;
const TABS = [
  ['plan', '策划'],
  ['production', '制作'],
  ['gallery', '画廊'],
  ['play', '试玩'],
  ['qa', 'QA 报告'],
] as const;
type Tab = (typeof TABS)[number][0];

let dispose: (() => void) | null = null;

function shell(config: UIConfig | null) {
  const view = h('main#view');
  mount(
    app,
    h(
      'header.top',
      h('a.brand', { href: '#/' }, h('b', '游戏 Agent'), h('span', '工作台')),
      h('span.grow'),
      config
        ? h(
            'div.badges',
            Object.entries(config.models).map(([r, m]) => h('span.badge', { title: r }, `${{ planner: '策划', coder: '编码', critic: '评审' }[r] ?? r}：${m ?? '未配置'}`)),
            h(`span.badge${config.blender ? '' : '.off'}`, config.blender ?? 'Blender 未找到'),
          )
        : null,
    ),
    view,
  );
  return view;
}

// ---------------------------------------------------------------- 游戏页

function gamePage(root: HTMLElement, name: string, initialTab: Tab): () => void {
  let tab: Tab = initialTab;
  let data: GameDetail | null = null;
  let lines: string[] = [];
  let job: JobInfo | null = null;
  let logOpen = false;
  let wasRunning = false;
  let pendingRender = false;

  const header = h('div.game-head');
  const tabs = h('nav.tabs');
  const body = h('div.tab-body');
  const logBody = h('div.log-lines');
  const logHead = h('div.log-head');
  const dock = h('div.log-dock', logHead, logBody);
  mount(root, h('div.game', header, tabs, body), dock);

  const ctx = (): Ctx => ({
    name,
    data: data!,
    busy: !!job?.running || !!data?.summary?.external,
    refresh,
    go: (t) => (location.hash = `#/game/${encodeURIComponent(name)}/${t}`),
  });

  const renderHeader = () => {
    const s = data?.summary;
    const plan = data?.state?.design.plan;
    mount(
      header,
      h('a.back', { href: '#/' }, '‹ 全部游戏'),
      h(
        'div.row',
        h('h1', plan?.title ?? name),
        s ? stageChip(s.stage) : stageChip('预制作中'),
        h('span.muted', name),
        h('span.grow'),
        job?.running
          ? h('span.jobline', h('span.pulse'), job.label, ' · ', h('span', { 'data-since': job.startedAt }, since(job.startedAt)), h('button.danger.sm', { onclick: guard(() => api(`/api/games/${encodeURIComponent(name)}/stop`, { body: {} })) }, '停止'))
          : s?.external
            ? h('span.jobline', h('span.pulse'), `终端中正在运行 ${s.external}（进度实时同步；如需停止请在终端按 Ctrl+C）`)
            : job
            ? h('span.muted.small', `${job.label}：${job.stopped ? '已停止' : job.exitCode === 0 ? '完成' : '失败'}`)
            : null,
      ),
      plan ? h('p.muted', plan.summary) : null,
      s?.progress.total ? h('div.head-progress', progressBar(s.progress), h('span.small', `${s.progress.percent}%`)) : null,
    );
    mount(
      tabs,
      TABS.map(([id, label]) => h(`a${tab === id ? '.on' : ''}`, { href: `#/game/${encodeURIComponent(name)}/${id}` }, label)),
    );
  };

  const renderLogHead = () => {
    if (job?.running && !wasRunning) logOpen = true;
    wasRunning = !!job?.running;
    mount(
      logHead,
      h('b', '运行日志'),
      job ? h('span.muted.small', job.running ? `${job.label}（运行中）` : `${job.label}（${job.stopped ? '已停止' : job.exitCode === 0 ? '已完成' : '失败'}）`) : h('span.muted.small', '暂无任务'),
      h('span.grow'),
      h('a.small', { href: `/runfiles/${encodeURIComponent(name)}/ui-jobs.log`, target: '_blank' }, '完整日志'),
      h('button.ghost.sm', { onclick: () => ((logOpen = !logOpen), renderLogHead()) }, logOpen ? '收起' : '展开'),
    );
    dock.classList.toggle('closed', !logOpen);
  };

  const lineClass = (l: string) =>
    /✗|失败|错误|Error|error/.test(l) ? 'err' : /⚠|警告|warn/.test(l) ? 'warn' : /✓|完成|通过|■ 任务结束/.test(l) ? 'ok' : /^\s*(▶|━|==|#)/.test(l) ? 'step' : '';
  const addLines = (ls: string[]) => {
    const atBottom = logBody.scrollHeight - logBody.scrollTop - logBody.clientHeight < 40;
    for (const l of ls) logBody.append(h(`div.${lineClass(l) || 'l'}`, l));
    while (logBody.childElementCount > 1500) logBody.firstChild!.remove();
    if (atBottom) logBody.scrollTop = logBody.scrollHeight;
  };

  const renderBody = async () => {
    if (!data) return;
    if (data.pending) {
      mount(body, h('div.empty', h('div.spinner'), h('p', '正在创建项目并开始预制作，下方日志会实时显示进度…')));
      return;
    }
    if (tab === 'plan') {
      if (planBusyEditing(name)) {
        pendingRender = true;
        return;
      }
      mount(body, planTab(ctx()));
    } else if (tab === 'production') mount(body, productionTab(ctx()));
    else if (tab === 'gallery') await renderGallery();
    else if (tab === 'play') renderPlay();
    else if (tab === 'qa') mount(body, data.docs.qa ? h('article.doc', md(data.docs.qa), data.docs.credits ? h('details', h('summary', '致谢与资源来源'), md(data.docs.credits)) : null) : h('div.empty', h('p', 'QA 尚未运行。制作流程最后会自动执行全量回归、性能预算与视觉终审。')));
    pendingRender = false;
  };

  let galleryFilter = 'all';
  const renderGallery = async () => {
    const groups = await api<GalleryGroup[]>(`/api/games/${encodeURIComponent(name)}/gallery`);
    if (tab !== 'gallery') return;
    const kinds: [string, string][] = [
      ['all', '全部'],
      ['asset', '美术资产'],
      ['scene', 'Blender 场景'],
      ['code', '游戏截图'],
    ];
    const rank = { scene: 0, asset: 1, preview: 2, code: 3 };
    const shown = groups
      .filter((g) => galleryFilter === 'all' || g.kind === galleryFilter)
      .map((g, i) => ({ g, i }))
      .sort((a, b) => rank[a.g.kind] - rank[b.g.kind] || (a.g.kind === 'code' ? b.i - a.i : a.i - b.i))
      .map((x) => x.g);
    const section = (g: GalleryGroup) => {
      const list = g.images.map((i) => ({ url: i.url, name: `${g.title} / ${i.name}` }));
      return h(
        'section.gal-group',
        h('h3', g.title, h('span.muted.small', ` ${g.images.length} 张`)),
        h('div.thumbs', g.images.map((im, i) => h('figure', { onclick: () => lightbox(list, i) }, h('img', { src: im.url, loading: 'lazy' }), h('figcaption', im.name)))),
      );
    };
    const recentShots = 4;
    const codeGroups = shown.filter((g) => g.kind === 'code');
    const older = codeGroups.slice(recentShots);
    mount(
      body,
      h(
        'div.gallery',
        h(
          'div.seg',
          kinds.map(([k, label]) =>
            h(`button${galleryFilter === k ? '.on' : ''}`, { onclick: () => ((galleryFilter = k), renderGallery()) }, `${label}（${groups.filter((g) => k === 'all' || g.kind === k).reduce((n, g) => n + g.images.length, 0)}）`),
          ),
        ),
        shown.length
          ? [
              shown.filter((g) => !older.includes(g)).map(section),
              older.length ? h('details', h('summary', `更早的游戏截图（${older.length} 批）`), older.map(section)) : null,
            ]
          : h('div.empty', h('p', '还没有中间产物。制作开始后，风格帧、概念图、超分、3D 转台、Blender 渲染和游戏截图会实时出现在这里。')),
      ),
    );
  };

  let playView = '';
  const renderPlay = () => {
    if (!data!.hasDist && !data!.hasRelease) {
      mount(body, h('div.empty', h('p', '还没有可试玩的构建。完成第一个代码里程碑后即可试玩。')));
      return;
    }
    const src = `/play/${encodeURIComponent(name)}/${playView ? `?view=${playView}` : ''}`;
    const frame = h('iframe.play', { src, allow: 'fullscreen; autoplay; gamepad', title: '游戏' });
    const views: [string, string][] = [
      ['', '默认'],
      ['third', '第三人称'],
      ['first', '第一人称'],
      ['pip', '画中画'],
      ['split', '分屏'],
    ];
    mount(
      body,
      h(
        'div.playwrap',
        h(
          'div.row',
          h('span.muted.small', '视角：'),
          h('div.seg', views.map(([v, label]) => h(`button${playView === v ? '.on' : ''}`, { onclick: () => ((playView = v), renderPlay()) }, label))),
          h('span.muted.small', '游戏内按 V 切换主视角，C 切换模式'),
          h('span.grow'),
          h('a.ghost.btn', { href: src, target: '_blank' }, '新窗口打开'),
        ),
        frame,
      ),
    );
    frame.addEventListener('load', () => (frame as HTMLIFrameElement).contentWindow?.focus());
  };

  let refreshing: Promise<void> | null = null;
  async function refresh() {
    refreshing ??= (async () => {
      try {
        data = await api<GameDetail>(`/api/games/${encodeURIComponent(name)}`);
        job = data.job;
        renderHeader();
        renderLogHead();
        await renderBody();
      } finally {
        refreshing = null;
      }
    })();
    return refreshing;
  }

  const es = new EventSource(`/api/games/${encodeURIComponent(name)}/events`);
  let t = 0;
  const soon = (ms = 400) => {
    clearTimeout(t);
    t = window.setTimeout(() => refresh().catch(() => {}), ms);
  };
  es.addEventListener('hello', (e) => {
    const m = JSON.parse((e as MessageEvent).data);
    logBody.replaceChildren();
    lines = m.lines;
    addLines(lines);
    job = m.job;
    renderLogHead();
  });
  es.addEventListener('log', (e) => addLines([JSON.parse((e as MessageEvent).data).line]));
  es.addEventListener('job', (e) => {
    job = JSON.parse((e as MessageEvent).data);
    renderLogHead();
    soon(100);
  });
  es.addEventListener('state', () => soon(tab === 'gallery' ? 1500 : 400));
  const onFocusOut = () => setTimeout(() => pendingRender && !planBusyEditing(name) && renderBody(), 200);
  root.addEventListener('focusout', onFocusOut);

  const timer = setInterval(() => {
    root.querySelectorAll<HTMLElement>('[data-since]').forEach((el) => {
      const end = el.dataset.end;
      if (end === undefined || end === '') el.textContent = since(el.dataset.since);
    });
  }, 1000);

  refresh().catch((e) => mount(body, h('div.empty', h('p', e.message))));

  return Object.assign(
    () => {
      es.close();
      clearInterval(timer);
    },
    {
      setTab(next: Tab) {
        tab = next;
        renderHeader();
        renderBody();
      },
      game: name,
    },
  );
}

// ---------------------------------------------------------------- 路由

type GameDisposer = (() => void) & { setTab?: (t: Tab) => void; game?: string };

async function main() {
  const config = await api<UIConfig>('/api/config').catch(() => null);
  const view = shell(config);
  const route = () => {
    const parts = location.hash.replace(/^#\/?/, '').split('/').map(decodeURIComponent);
    if (parts[0] === 'game' && parts[1]) {
      const tab = (TABS.some(([id]) => id === parts[2]) ? parts[2] : 'plan') as Tab;
      const cur = dispose as GameDisposer | null;
      if (cur?.game === parts[1] && cur.setTab) return cur.setTab(tab);
      dispose?.();
      dispose = gamePage(view, parts[1], tab);
    } else {
      dispose?.();
      dispose = homePage(view);
    }
    window.scrollTo(0, 0);
  };
  window.addEventListener('hashchange', route);
  route();
}

main();
