import type { DesignTarget } from '../../src/harness/preproduction';
import { api, clock, guard, h, md, toast } from './dom';
import { levelMap } from './level';
import { scenesDoc } from './scenes';
import type { GameDetail } from './types';

export interface Ctx {
  name: string;
  data: GameDetail;
  busy: boolean;
  refresh(): Promise<void>;
  go(tab: string): void;
}

type DocId = DesignTarget | 'source' | 'production';

const DOCS: { id: DocId; title: string; role: string }[] = [
  { id: 'source', title: '原始策划稿', role: '你的输入' },
  { id: 'gdd', title: 'GDD 游戏设计文档', role: '主策划' },
  { id: 'art', title: '美术设定集', role: '美术总监' },
  { id: 'assets', title: '资产清单', role: '技术美术' },
  { id: 'scenes', title: '场景设计', role: '场景设计师' },
  { id: 'level', title: '关卡布局', role: '关卡设计师' },
  { id: 'tech', title: '技术设计与里程碑', role: '技术策划' },
  { id: 'production', title: '生产计划', role: '制作人（自动编排）' },
];
const ORDER: DesignTarget[] = ['gdd', 'art', 'assets', 'scenes', 'level', 'tech'];
const TITLE = Object.fromEntries(DOCS.map((d) => [d.id, d.title])) as Record<DocId, string>;
const EDITABLE = new Set<DocId>(['gdd', 'assets', 'scenes', 'level', 'tech']);
const REPLANNABLE = new Set<DocId>(['art', 'assets', 'scenes', 'level', 'tech']);

interface PlanUI {
  doc: DocId;
  editing: boolean;
  editText: string;
  feedback: Partial<Record<DocId, string>>;
  cascade: boolean;
}
const uiState = new Map<string, PlanUI>();

/** 用户正在输入或编辑时，不要用新状态覆盖界面 */
export function planBusyEditing(name: string): boolean {
  const ui = uiState.get(name);
  const a = document.activeElement;
  return !!ui?.editing || (!!a && (a.tagName === 'TEXTAREA' || a.tagName === 'INPUT') && !!a.closest('.plan'));
}

export function planTab(ctx: Ctx): HTMLElement {
  const { data, name } = ctx;
  const d = data.state.design;
  const ui = uiState.get(name) ?? { doc: 'gdd', editing: false, editText: '', feedback: {}, cascade: true };
  uiState.set(name, ui);
  const rerender = () => {
    const el = planTab(ctx);
    root.replaceWith(el);
  };

  const ready = (id: DocId): boolean =>
    ({
      source: !!data.docs.source,
      gdd: !!d.gdd,
      art: !!d.artBible,
      assets: !!d.assets,
      scenes: !!d.scenes?.length,
      level: !!d.level,
      tech: !!d.plan,
      production: !!data.docs.production,
    })[id];
  const docs = DOCS.filter((x) => x.id !== 'source' || data.docs.source);
  if (!docs.some((x) => x.id === ui.doc)) ui.doc = 'gdd';

  const nav = h(
    'nav.docnav',
    docs.map((x) =>
      h(
        `button${ui.doc === x.id ? '.on' : ''}`,
        {
          onclick: () => {
            if (ui.editing && !confirm('放弃未保存的编辑？')) return;
            ui.doc = x.id;
            ui.editing = false;
            rerender();
          },
        },
        h('span.dot', { class: ready(x.id) ? 'ok' : data.job?.running ? 'wait' : '' }),
        h('span', h('b', x.title), h('small', x.role)),
      ),
    ),
  );

  const assetName = (id: string) => d.assets?.find((a) => a.id === id)?.name ?? id;
  const doc = ui.doc;

  let content: HTMLElement;
  if (ui.editing) {
    const ta = h('textarea.editor', { value: ui.editText, spellcheck: 'false' }) as HTMLTextAreaElement;
    ta.addEventListener('input', () => (ui.editText = ta.value));
    content = h(
      'div.doc-edit',
      h(
        'div.row',
        h('b', `编辑 ${TITLE[doc]}`),
        h('span.muted.small', doc === 'assets' || doc === 'scenes' || doc === 'level' ? 'JSON 格式；保存时会自动校验与修正' : 'Markdown 格式'),
        h('span.grow'),
        h('button.ghost', { onclick: () => ((ui.editing = false), rerender()) }, '取消'),
        h(
          'button.primary',
          {
            onclick: guard(async () => {
              const r = await api<{ issues: string[] }>(`/api/games/${encodeURIComponent(name)}/design/${doc}`, { method: 'PUT', body: { content: ui.editText } });
              ui.editing = false;
              toast(r.issues?.length ? `已保存，关卡校验提示：${r.issues.join('；')}` : '已保存，生产计划已同步更新', r.issues?.length ? 'info' : 'ok');
              await ctx.refresh();
            }),
          },
          '保存',
        ),
      ),
      doc === 'tech' ? h('p.muted.small', '这里只编辑技术设计正文；里程碑与测试场景请用右侧「按意见修改」让技术策划调整。') : null,
      ta,
    );
  } else if (!ready(doc)) {
    content = h('div.empty', data.job?.running ? h('div.spinner') : null, h('p', data.job?.running ? `${DOCS.find((x) => x.id === doc)!.role}正在撰写…（左侧绿点表示已完成的文档）` : '尚未生成'));
  } else if (doc === 'source') content = md(data.docs.source);
  else if (doc === 'gdd') content = md(d.gdd);
  else if (doc === 'art') {
    const palette = ((d.artBible as any)?.palette ?? []) as (string | { hex?: string; color?: string; name?: string; role?: string })[];
    const swatch = (c: (typeof palette)[number]) => (typeof c === 'string' ? { hex: c.match(/#[0-9a-f]{3,8}/i)?.[0], label: c } : { hex: c.hex ?? c.color, label: [c.name ?? c.role, c.hex ?? c.color].filter(Boolean).join(' ') });
    const sw = palette.map(swatch).filter((c) => c.hex);
    content = h('div', sw.length ? h('div.palette', sw.map((c) => h('i', { style: { background: c.hex }, title: c.label }))) : null, md(data.docs.art ?? d.artBibleMarkdown));
  } else if (doc === 'assets') {
    content = h(
      'div',
      h(
        'table.grid',
        h('thead', h('tr', ['ID', '名称', '类别', '来源', '描述'].map((t) => h('th', t)))),
        h(
          'tbody',
          d.assets!.map((a) =>
            h('tr', h('td', h('code', a.id)), h('td', a.name), h('td', a.category), h('td', h(`span.chip.src-${a.source}`, a.source)), h('td.desc', (a as any).description ?? (a as any).prompt ?? '')),
          ),
        ),
      ),
      h('details', h('summary', '完整清单文档'), md(data.docs.assets)),
    );
  } else if (doc === 'scenes') {
    content = scenesDoc(ctx);
  } else if (doc === 'level') {
    content = h('div', levelMap(d.level!, assetName), md(data.docs.level));
  } else if (doc === 'tech') {
    const p = d.plan!;
    content = h(
      'div',
      h('div.plan-head', h('h2', p.title), h('p', p.summary), h('div.row', h('span.chip', p.genre), p.controls.map((c) => h('span.chip.key', c)))),
      h('h3', '代码里程碑'),
      h(
        'div.milestones',
        p.milestones.map((m) =>
          h(
            'div.ms',
            h('div.row', h('code', m.id), h('b', m.title), h('span.chip', m.stage)),
            h('p', m.goal),
            h('ul', m.acceptance.map((a) => h('li', a))),
            h('div.muted.small', `自动化测试场景：${m.scenarios.map((s) => s.name).join('、') || '无'}`),
          ),
        ),
      ),
      h('details', h('summary', '技术设计正文'), md(d.techDesign)),
    );
  } else content = md(data.docs.production);

  const side = h('aside.plan-side');
  const isTarget = ORDER.includes(doc as DesignTarget);
  if (isTarget && ready(doc)) {
    const downstream = ORDER.slice(ORDER.indexOf(doc as DesignTarget) + 1);
    const fb = h('textarea', {
      rows: 6,
      value: ui.feedback[doc] ?? '',
      placeholder: `对「${TITLE[doc]}」的修改意见，例如：\n${
        { gdd: '把单局时长缩短到 3 分钟，加入二段跳', art: '整体换成低多边形卡通风，主色调偏暖', assets: '删掉载具，增加两种敌人', scenes: '主场景改成黄昏的海港，前景加入灯塔和渔船，色调偏橙紫', level: '地图缩小一半，中央加一座高塔，金币分布更分散', tech: '第一个里程碑只做移动和跳跃' }[doc as DesignTarget]
      }`,
    }) as HTMLTextAreaElement;
    fb.addEventListener('input', () => (ui.feedback[doc] = fb.value));
    const cascade = h('input', { type: 'checkbox', checked: ui.cascade }) as HTMLInputElement;
    cascade.addEventListener('change', () => (ui.cascade = cascade.checked));
    side.append(
      h(
        'div.panel',
        h('h3', '按意见修改'),
        h('p.muted.small', `${DOCS.find((x) => x.id === doc)!.role}会在当前版本基础上按你的意见修订，未提到的部分保持不变。`),
        fb,
        downstream.length ? h('label.check', cascade, `同时更新下游：${downstream.map((t) => TITLE[t]).join('、')}`) : null,
        h(
          'button.primary.wide',
          {
            disabled: ctx.busy,
            onclick: guard(async () => {
              if (!fb.value.trim()) throw new Error('请先写下修改意见');
              await api(`/api/games/${encodeURIComponent(name)}/revise`, { body: { target: doc, feedback: fb.value, cascade: ui.cascade && downstream.length > 0 } });
              ui.feedback[doc] = '';
              toast('已提交修改，进度见下方日志', 'ok');
              await ctx.refresh();
            }),
          },
          ctx.busy ? '有任务在运行…' : '提交修改',
        ),
      ),
    );
    const tools = h('div.panel', h('h3', '其他操作'));
    if (EDITABLE.has(doc))
      tools.append(
        h(
          'button.ghost.wide',
          {
            disabled: ctx.busy,
            onclick: () => {
              ui.editText = doc === 'gdd' ? (d.gdd ?? '') : doc === 'tech' ? (d.techDesign ?? '') : JSON.stringify(doc === 'assets' ? d.assets : doc === 'scenes' ? d.scenes : d.level, null, 2);
              ui.editing = true;
              rerender();
            },
          },
          '直接编辑',
        ),
      );
    if (REPLANNABLE.has(doc))
      tools.append(
        h(
          'button.ghost.wide',
          {
            disabled: ctx.busy,
            onclick: guard(async () => {
              if (!confirm(`丢弃当前「${TITLE[doc]}」并重新生成？（下游已生成的资产/代码任务会在重新编排后按需重做）`)) return;
              await api(`/api/games/${encodeURIComponent(name)}/replan`, { body: { targets: [doc] } });
              await ctx.refresh();
            }),
          },
          '重新生成',
        ),
      );
    if (doc === 'gdd') {
      const last = d.gddReview?.at(-1);
      if (last) tools.append(h('p.muted.small', `上次策划评审：${last.score}/10${last.issues.length ? `，${last.issues.length} 条问题` : ''}`));
      tools.append(
        h(
          'button.ghost.wide',
          {
            disabled: ctx.busy,
            onclick: guard(async () => {
              await api(`/api/games/${encodeURIComponent(name)}/replan`, { body: { targets: ['gdd'] } });
              toast('主策划评审员将逐章检查 GDD 并让主策划补充细节', 'ok');
              await ctx.refresh();
            }),
          },
          '策划评审并细化',
        ),
      );
    }
    if (tools.childElementCount > 1) side.append(tools);
  }

  if (d.plan && data.summary.stage === '策划待确认') {
    side.prepend(
      h(
        'div.panel.cta',
        h('h3', '策划确认无误？'),
        h('p.small', `将按生产计划开始制作：${data.state.production?.tasks.length ?? 0} 个任务（美术、场景、编码、QA 并行）。`),
        h('button.primary.wide', { disabled: ctx.busy, onclick: () => ctx.go('production') }, '去制作 →'),
      ),
    );
  }

  const revs = (data.state.revisions ?? []).slice().reverse();
  if (revs.length)
    side.append(
      h(
        'div.panel',
        h('h3', '修改记录'),
        h(
          'ul.revs',
          revs.slice(0, 30).map((r) =>
            h('li', h('div.row', h('span.chip', TITLE[r.target as DocId] ?? r.target), h('span.muted.small', clock(r.at)), r.cascade ? h('span.muted.small', '含下游') : null), h('div.small', r.mode === 'edit' ? '手动编辑' : r.feedback)),
          ),
        ),
      ),
    );

  const root = h('div.plan', nav, h('article.doc', content), side);
  return root;
}
