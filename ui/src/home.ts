import { api, clock, guard, h, mount, toast } from './dom';
import type { GameSummary } from './types';

export function progressBar(p: { percent: number; counts: Record<string, number>; total: number }, big = false) {
  const seg = (k: string) => (p.total ? ((p.counts[k] ?? 0) / p.total) * 100 : 0);
  return h(
    `div.pbar${big ? '.big' : ''}`,
    { title: `${p.percent}%` },
    ['done', 'skipped', 'running', 'failed', 'blocked'].map((k) => h(`i.s-${k}`, { style: { width: `${seg(k)}%` } })),
  );
}

export function stageChip(stage: string) {
  const cls = { 预制作中: 'pre', 策划待确认: 'plan', 制作中: 'prod', 已发布: 'done' }[stage] ?? 'pre';
  return h(`span.chip.stage-${cls}`, stage);
}

export function homePage(root: HTMLElement): () => void {
  let mode: 'idea' | 'gdd' = 'idea';
  let fileName = '';
  const text = h('textarea.big-input', {
    rows: 5,
    placeholder: '用一句话描述你想做的游戏，例如：一个在漂浮岛屿间收集星星的第三人称平台跳跃游戏，有简单的敌人和计时挑战',
  }) as HTMLTextAreaElement;
  const nameInput = h('input', { placeholder: '游戏目录名（可选，英文/拼音，留空自动生成）' }) as HTMLInputElement;
  const onlyPlan = h('input', { type: 'checkbox', checked: true }) as HTMLInputElement;
  const file = h('input', { type: 'file', accept: '.md,.markdown,.txt', style: { display: 'none' } }) as HTMLInputElement;
  const fileLabel = h('span.muted');
  file.addEventListener('change', async () => {
    const f = file.files?.[0];
    if (!f) return;
    fileName = f.name;
    text.value = await f.text();
    fileLabel.textContent = `已载入 ${f.name}（${text.value.length} 字）`;
  });

  const tabs = h('div.seg');
  const setMode = (m: typeof mode) => {
    mode = m;
    mount(
      tabs,
      h(`button${m === 'idea' ? '.on' : ''}`, { onclick: () => setMode('idea') }, '一句话创意'),
      h(`button${m === 'gdd' ? '.on' : ''}`, { onclick: () => setMode('gdd') }, '已有策划稿（GDD）'),
    );
    text.placeholder =
      m === 'idea'
        ? '用一句话描述你想做的游戏，例如：一个在漂浮岛屿间收集星星的第三人称平台跳跃游戏，有简单的敌人和计时挑战'
        : '粘贴完整的策划稿（Markdown），或点击下方「上传文件」。主策划会基于它补全为标准 GDD，保留你的设定。';
    text.rows = m === 'idea' ? 5 : 14;
    uploadBtn.style.display = m === 'gdd' ? '' : 'none';
  };
  const uploadBtn = h('button.ghost', { onclick: () => file.click() }, '上传文件');

  const submit = h(
    'button.primary',
    {
      onclick: guard(async () => {
        const body = { mode, text: text.value, name: nameInput.value.trim() || undefined, onlyPlan: onlyPlan.checked, fileName, keepGoing: true };
        const { name } = await api<{ name: string }>('/api/games', { body });
        toast(`已开始：${name}`, 'ok');
        location.hash = `#/game/${encodeURIComponent(name)}/plan`;
      }),
    },
    '开始策划 →',
  );

  const list = h('div.cards');
  const form = h(
    'section.panel.create',
    h('h2', '新建游戏'),
    tabs,
    text,
    h('div.row', uploadBtn, file, fileLabel),
    h('div.row', nameInput),
    h('label.check', onlyPlan, '先只做策划（推荐）：确认、修改策划方案后再开始制作'),
    h('div.row.end', submit),
  );
  setMode('idea');

  mount(root, h('div.home', form, h('section', h('h2', '我的游戏'), list)));

  const card = (g: GameSummary) =>
    h(
      'a.card',
      { href: `#/game/${encodeURIComponent(g.name)}/${g.stage === '策划待确认' || g.stage === '预制作中' ? 'plan' : 'production'}` },
      h('div.cover', g.cover ? h('img', { src: g.cover, loading: 'lazy' }) : h('span', (g.title ?? g.name).slice(0, 2))),
      h(
        'div.card-body',
        h('div.card-title', g.title ?? g.name, g.job?.running ? h('span.live', '运行中') : g.external ? h('span.live', '终端运行中') : null),
        h('div.muted.small', `${g.name} · ${clock(g.createdAt)}${g.genre ? ` · ${g.genre}` : ''}`),
        h('p.card-sum', g.summary ?? g.input.text),
        h('div.row', stageChip(g.stage), g.progress.total ? h('span.muted.small', `${g.progress.finished}/${g.progress.total} 任务`) : null),
        g.progress.total ? progressBar(g.progress) : null,
      ),
    );

  const load = guard(async () => {
    const games = await api<GameSummary[]>('/api/games');
    mount(list, games.length ? games.map(card) : h('p.muted', '还没有游戏，在左侧输入一个创意试试。'));
  });
  load();
  const es = new EventSource('/api/events');
  let t = 0;
  es.addEventListener('games', () => {
    clearTimeout(t);
    t = window.setTimeout(load, 300);
  });
  return () => es.close();
}
