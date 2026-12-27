import type { LevelLayout } from '../../src/harness/level';
import { h } from './dom';

const MARKER_COLOR: Record<string, string> = {
  spawn: '#4ade80',
  coin: '#facc15',
  enemy: '#f87171',
  pickup: '#38bdf8',
  goal: '#c084fc',
  trigger: '#fb923c',
};
const markerColor = (t: string) => MARKER_COLOR[t] ?? '#e5e7eb';

interface Hit {
  label: string;
  test: (x: number, y: number) => boolean;
}

/** 关卡布局俯视图：x 向右，-Z（游戏前方）向上 */
export function levelMap(level: LevelLayout, assetName: (id: string) => string): HTMLElement {
  const canvas = h('canvas.level-canvas') as HTMLCanvasElement;
  const tip = h('div.level-tip');
  const wrap = h('div.level-map', canvas, tip);
  const hits: Hit[] = [];

  const draw = () => {
    const cssW = wrap.clientWidth || 640;
    const { width, depth } = level.bounds;
    const scale = (cssW - 24) / Math.max(width, depth * 1.0);
    const cssH = Math.min(depth * scale + 24, 720);
    const s = Math.min(scale, (cssH - 24) / depth);
    const dpr = window.devicePixelRatio || 1;
    canvas.width = cssW * dpr;
    canvas.height = cssH * dpr;
    canvas.style.width = `${cssW}px`;
    canvas.style.height = `${cssH}px`;
    const g = canvas.getContext('2d')!;
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.clearRect(0, 0, cssW, cssH);
    const cx = cssW / 2;
    const cy = cssH / 2;
    const P = (x: number, z: number): [number, number] => [cx + x * s, cy + z * s];
    hits.length = 0;

    g.fillStyle = level.ground.color || '#3f5f3a';
    g.fillRect(cx - (width / 2) * s, cy - (depth / 2) * s, width * s, depth * s);
    g.strokeStyle = 'rgba(255,255,255,.08)';
    g.lineWidth = 1;
    const grid = width > 60 ? 10 : 5;
    for (let x = -width / 2; x <= width / 2; x += grid) {
      g.beginPath();
      g.moveTo(...P(x, -depth / 2));
      g.lineTo(...P(x, depth / 2));
      g.stroke();
    }
    for (let z = -depth / 2; z <= depth / 2; z += grid) {
      g.beginPath();
      g.moveTo(...P(-width / 2, z));
      g.lineTo(...P(width / 2, z));
      g.stroke();
    }

    for (const o of level.objects) {
      const [px, pz] = P(o.position[0], o.position[2]);
      const w = o.size[0] * s;
      const d = o.size[2] * s;
      const rot = o.rotationY ?? 0;
      g.save();
      g.translate(px, pz);
      g.rotate(-rot);
      g.fillStyle = o.color ?? (o.assetId ? '#a78bfa' : '#9ca3af');
      g.globalAlpha = o.shape === 'plane' ? 0.55 : 0.92;
      g.strokeStyle = o.assetId ? '#ede9fe' : 'rgba(0,0,0,.45)';
      g.lineWidth = o.assetId ? 1.5 : 1;
      if (o.shape === 'cylinder' || o.shape === 'sphere') {
        g.beginPath();
        g.ellipse(0, 0, w / 2, d / 2, 0, 0, Math.PI * 2);
        g.fill();
        g.stroke();
      } else {
        g.fillRect(-w / 2, -d / 2, w, d);
        g.strokeRect(-w / 2, -d / 2, w, d);
      }
      g.restore();
      const r = Math.max(w, d) / 2 + 2;
      hits.push({
        label: `${o.id}${o.assetId ? ` · ${assetName(o.assetId)}` : o.shape ? ` · ${o.shape}` : ''}\n尺寸 ${o.size.map((v) => +v.toFixed(2)).join('×')} m，高 ${o.size[1]} m`,
        test: (x, y) => Math.hypot(x - px, y - pz) < r,
      });
    }

    for (const p of level.paths) {
      if (p.points.length < 2) continue;
      g.strokeStyle = 'rgba(248,113,113,.8)';
      g.setLineDash([5, 4]);
      g.lineWidth = 1.5;
      g.beginPath();
      p.points.forEach((pt, i) => (i ? g.lineTo(...P(pt[0], pt[2])) : g.moveTo(...P(pt[0], pt[2]))));
      if (p.loop) g.closePath();
      g.stroke();
      g.setLineDash([]);
    }

    for (const m of level.markers) {
      const [px, pz] = P(m.position[0], m.position[2]);
      g.fillStyle = markerColor(m.type);
      g.strokeStyle = '#111';
      g.lineWidth = 1.5;
      g.beginPath();
      if (m.type === 'spawn') {
        for (let i = 0; i < 10; i++) {
          const a = (i / 10) * Math.PI * 2 - Math.PI / 2;
          const rr = i % 2 ? 4 : 9;
          i ? g.lineTo(px + Math.cos(a) * rr, pz + Math.sin(a) * rr) : g.moveTo(px + Math.cos(a) * rr, pz + Math.sin(a) * rr);
        }
        g.closePath();
      } else g.arc(px, pz, 5, 0, Math.PI * 2);
      g.fill();
      g.stroke();
      hits.unshift({ label: `${m.id} · 标记 ${m.type}\n位置 ${m.position.map((v) => +v.toFixed(1)).join(', ')}`, test: (x, y) => Math.hypot(x - px, y - pz) < 8 });
    }

    for (const v of level.viewpoints) {
      const [px, pz] = P(v.position[0], v.position[2]);
      const [lx, lz] = v.lookAt ? P(v.lookAt[0], v.lookAt[2]) : [px, pz - 20];
      const a = Math.atan2(lz - pz, lx - px);
      g.fillStyle = v.purpose === 'vr' ? '#f472b6' : '#60a5fa';
      g.beginPath();
      g.moveTo(px, pz);
      g.arc(px, pz, 22, a - 0.4, a + 0.4);
      g.closePath();
      g.globalAlpha = 0.35;
      g.fill();
      g.globalAlpha = 1;
      g.beginPath();
      g.arc(px, pz, 4, 0, Math.PI * 2);
      g.fill();
      hits.unshift({ label: `${v.id} · ${v.purpose === 'vr' ? 'VR 漫游热点' : '预览机位'}`, test: (x, y) => Math.hypot(x - px, y - pz) < 7 });
    }

    g.fillStyle = 'rgba(255,255,255,.7)';
    g.font = '12px system-ui';
    g.fillText(`${width} × ${depth} m`, 8, cssH - 8);
    g.fillText('↑ 前方（-Z）', cssW - 80, 16);
  };

  canvas.addEventListener('mousemove', (e) => {
    const r = canvas.getBoundingClientRect();
    const x = e.clientX - r.left;
    const y = e.clientY - r.top;
    const hit = hits.find((t) => t.test(x, y));
    tip.style.display = hit ? 'block' : 'none';
    if (hit) {
      tip.textContent = hit.label;
      tip.style.left = `${x + 14}px`;
      tip.style.top = `${y + 10}px`;
    }
  });
  canvas.addEventListener('mouseleave', () => (tip.style.display = 'none'));

  const legend = h(
    'div.level-legend',
    [...new Set(level.markers.map((m) => m.type))].map((t) => h('span', h('i', { style: { background: markerColor(t) } }), t)),
    h('span', h('i', { style: { background: '#a78bfa' } }), '资产模型'),
    h('span', h('i', { style: { background: '#9ca3af' } }), '几何体'),
    level.viewpoints.length ? h('span', h('i', { style: { background: '#60a5fa' } }), '预览机位') : null,
    level.viewpoints.some((v) => v.purpose === 'vr') ? h('span', h('i', { style: { background: '#f472b6' } }), 'VR 热点') : null,
    level.paths.length ? h('span', h('i', { style: { background: '#f87171' } }), '巡逻路径') : null,
  );

  const ro = new ResizeObserver(() => draw());
  ro.observe(wrap);
  requestAnimationFrame(draw);
  return h('div', wrap, legend);
}
