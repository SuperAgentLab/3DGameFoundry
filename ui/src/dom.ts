import { marked } from 'marked';
import type { TaskKind, TaskStatus } from '../../src/harness/types';

export type Child = Node | string | number | null | undefined | false | Child[];
type Props = Record<string, unknown>;

/** h('div#id.card.active', { onclick }, ...children) */
export function h(spec: string, props?: Props | Child, ...children: Child[]): HTMLElement {
  const [head, ...classes] = spec.split('.');
  const [tag, id] = head.split('#');
  const el = document.createElement(tag || 'div');
  if (id) el.id = id;
  if (classes.length) el.className = classes.join(' ');
  if (props instanceof Node || typeof props !== 'object' || props === null || Array.isArray(props)) children.unshift(props as Child);
  else {
    for (const [k, v] of Object.entries(props)) {
      if (v === undefined || v === null || v === false) continue;
      if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2), v as EventListener);
      else if (k === 'class') el.className += (el.className ? ' ' : '') + v;
      else if (k === 'style' && typeof v === 'object') Object.assign(el.style, v);
      else if (k === 'html') el.innerHTML = String(v);
      else if (k === 'value' && 'value' in el) (el as HTMLInputElement).value = String(v);
      else if (k === 'checked' && 'checked' in el) (el as HTMLInputElement).checked = Boolean(v);
      else el.setAttribute(k, v === true ? '' : String(v));
    }
  }
  append(el, children);
  return el;
}

function append(el: HTMLElement, children: Child[]) {
  for (const c of children) {
    if (c === null || c === undefined || c === false) continue;
    if (Array.isArray(c)) append(el, c);
    else el.append(c instanceof Node ? c : String(c));
  }
}

export function mount(el: HTMLElement, ...children: Child[]) {
  el.replaceChildren();
  append(el, children);
}

export async function api<T = any>(url: string, opts: { method?: string; body?: unknown } = {}): Promise<T> {
  const res = await fetch(url, {
    method: opts.method ?? (opts.body ? 'POST' : 'GET'),
    headers: opts.body ? { 'content-type': 'application/json' } : undefined,
    body: opts.body ? JSON.stringify(opts.body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error ?? `请求失败（${res.status}）`);
  return data as T;
}

export function toast(message: string, kind: 'ok' | 'err' | 'info' = 'info') {
  let box = document.getElementById('toasts');
  if (!box) document.body.append((box = h('div', { id: 'toasts' })));
  const t = h(`div.toast.${kind}`, message);
  box.append(t);
  setTimeout(() => t.classList.add('out'), 3600);
  setTimeout(() => t.remove(), 4000);
}

/** 包一层：出错时弹提示 */
export function guard<A extends unknown[]>(fn: (...a: A) => Promise<unknown>) {
  return (...a: A) => fn(...a).catch((e: Error) => toast(e.message, 'err'));
}

export function md(text: string | null | undefined): HTMLElement {
  return h('div.md', { html: text ? (marked.parse(text, { async: false }) as string) : '' });
}

export function since(iso?: string, end?: string): string {
  if (!iso) return '';
  const s = Math.max(0, Math.round(((end ? Date.parse(end) : Date.now()) - Date.parse(iso)) / 1000));
  if (s < 60) return `${s} 秒`;
  if (s < 3600) return `${Math.floor(s / 60)} 分 ${s % 60} 秒`;
  return `${Math.floor(s / 3600)} 小时 ${Math.floor((s % 3600) / 60)} 分`;
}

export function clock(iso?: string): string {
  if (!iso) return '';
  const d = new Date(iso);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getMonth() + 1}/${d.getDate()} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

export const STATUS_LABEL: Record<TaskStatus, string> = {
  pending: '等待',
  running: '进行中',
  done: '完成',
  skipped: '跳过',
  failed: '失败',
  blocked: '受阻',
};

export const KIND_LABEL: Record<TaskKind, string> = {
  sceneconcept: '场景概念图',
  segment: '前景/背景分割',
  backdrop: '背景细化',
  styleframe: '风格帧',
  concept: '概念图',
  texture: '贴图',
  image: '图片',
  upscale: '超分',
  model: '3D 模型',
  material: '材质',
  publish: '资产发布',
  layout: '关卡布置',
  bake: 'AO 烘焙',
  render: '场景渲染',
  vr: 'VR 导出',
  code: '编码',
  qa: 'QA',
};

/** 任务产物路径（相对游戏目录）→ 可访问的 URL */
export function artifactUrl(game: string, rel: string): string {
  const runs = `../../runs/${game}/`;
  const enc = (p: string) => p.split('/').map(encodeURIComponent).join('/');
  if (rel.startsWith(runs)) return `/runfiles/${encodeURIComponent(game)}/${enc(rel.slice(runs.length))}`;
  return `/files/${encodeURIComponent(game)}/${enc(rel)}`;
}

export const isImage = (p: string) => /\.(png|jpe?g|webp)$/i.test(p);

/** 简易图片灯箱，支持左右键切换 */
export function lightbox(images: { url: string; name: string }[], start: number) {
  let i = start;
  const img = h('img');
  const cap = h('div.lb-cap');
  const show = () => {
    img.setAttribute('src', images[i].url);
    cap.textContent = `${images[i].name}（${i + 1}/${images.length}）`;
  };
  const close = () => {
    box.remove();
    document.removeEventListener('keydown', onKey);
  };
  const step = (d: number) => {
    i = (i + d + images.length) % images.length;
    show();
  };
  const onKey = (e: KeyboardEvent) => {
    if (e.key === 'Escape') close();
    if (e.key === 'ArrowRight') step(1);
    if (e.key === 'ArrowLeft') step(-1);
  };
  const box = h(
    'div.lightbox',
    { onclick: (e: Event) => e.target === box && close() },
    h('button.lb-nav.prev', { onclick: () => step(-1) }, '‹'),
    h('figure', img, cap),
    h('button.lb-nav.next', { onclick: () => step(1) }, '›'),
    h('button.lb-close', { onclick: close }, '×'),
  );
  document.addEventListener('keydown', onKey);
  document.body.append(box);
  show();
}
