// 任务行：整行即进度条。相对拖动 + 目标处停顿 + 超额（需求文档 4.1）。
import { S } from '../db.js';
import { LIMITS } from '../config.js';
import { isLocked } from '../time.js';
import { setMinutes, restoreRecord, ids } from '../domain.js';
import { esc, pad, ui, toast, requestRender, flushDeferred } from './common.js';

const DET = 18;          // 目标处停顿的像素
const SLOP = 6;          // 小于这个横向位移不算拖动
const MAXX = LIMITS.overflowFactor;

const cls = (v, m) => (v >= m ? ' done' : '') + (v > m ? ' over' : '') + (v === 0 ? ' z' : '');
const vars = (v, m) => `--p:${(Math.min(v, m) / m) * 100}%;--o:${Math.min(Math.max(v - m, 0) / m, 1) * 100}%`;
const v2p = (v, m, w) => (v <= m ? (v / m) * w : w + DET + ((v - m) / m) * w);
const p2v = (p, m, w) => (p <= 0 ? 0 : p <= w ? Math.round((p / w) * m) : p <= w + DET ? m : Math.min(m * MAXX, m + Math.round(((p - w - DET) / w) * m)));

export function rowHTML(t, i, ds, ro) {
  const tp = t.tpl;
  const meta = [`P${tp.priority}`, tp.category ? esc(tp.category) : null, `${t.m}MIN`].filter(Boolean).join(' · ');
  return `<li class="r${cls(t.v, t.m)}${ro ? ' ro' : ''}" data-ds="${ds}" data-id="${tp.id}" data-m="${t.m}" data-v="${t.v}" style="${vars(t.v, t.m)}">
  <div class="bar"${ro ? '' : ` tabindex="0" role="slider" aria-label="${esc(tp.title)}" aria-valuemin="0" aria-valuemax="${t.m * MAXX}" aria-valuenow="${t.v}"`}>
    <div class="fill"></div><div class="ovf"></div>
    <div class="r-in"><span class="idx mono">${pad(i + 1)}</span>
      <div class="r-t"><h3>${esc(tp.title)}${tp.deleted ? ' <small class="mono">已删除</small>' : ''}</h3>
        <div class="r-m mono">${meta}${tp.note ? ' <button class="nb mono" data-note aria-label="展开备注">注</button>' : ''}</div></div>
      <div class="r-v mono"><em class="plus">+${Math.max(0, t.v - t.m)}</em><b>${t.v}</b><span>/${t.m}</span></div></div>
  </div>
  ${tp.note ? `<div class="r-note" hidden>${esc(tp.note)}</div>` : ''}
</li>`;
}

function paint(li, v) {
  const m = +li.dataset.m;
  li.dataset.v = v;
  li.className = 'r' + cls(v, m) + (li.classList.contains('drag') ? ' drag' : '');
  li.setAttribute('style', vars(v, m));
  li.querySelector('.r-v b').textContent = v;
  li.querySelector('.plus').textContent = '+' + Math.max(0, v - m);
  li.querySelector('.bar').setAttribute('aria-valuenow', v);
}

let onLive = () => {};
let drag = null;

function finish() {
  if (!drag) return;
  const d = drag;
  drag = null;
  d.li.classList.remove('drag');
  ui.dragging = false;
  if (d.on) {
    const v = +d.li.dataset.v;
    if (v === d.v0) restoreRecord(d.ds, d.id, d.orig);
    else setMinutes(d.ds, d.id, v, true);
  }
  flushDeferred();
}

/** live(ds)：拖动过程中数值变化时回调，用于刷新顶部汇总 */
export function initRows(live) {
  onLive = live;

  document.addEventListener('pointerdown', (e) => {
    if (e.button > 0) return;
    const bar = e.target.closest('.r .bar');
    if (!bar || e.target.closest('button')) return;
    const li = bar.closest('.r');
    if (li.classList.contains('ro')) return;
    const ds = li.dataset.ds, id = li.dataset.id;
    const w = bar.clientWidth, m = +li.dataset.m, v0 = +li.dataset.v;
    const orig = S.daily_records.get(ids.record(ds, id));
    drag = { li, bar, ds, id, pid: e.pointerId, x: e.clientX, w, m, v0, orig: orig ? { ...orig } : null, p0: v2p(v0, m, w), on: false };
  });

  document.addEventListener('pointermove', (e) => {
    if (!drag || e.pointerId !== drag.pid) return;
    const dx = e.clientX - drag.x;
    if (!drag.on) {
      if (Math.abs(dx) < SLOP) return;
      if (isLocked(drag.ds)) { drag = null; toast('这一天已锁定，只能查看'); requestRender(); return; }
      drag.on = true;
      ui.dragging = true;
      try { drag.bar.setPointerCapture(drag.pid); } catch { /* 合成事件等情况 */ }
      drag.li.classList.add('drag');
    }
    const v = p2v(drag.p0 + dx, drag.m, drag.w);
    const old = +drag.li.dataset.v;
    if (v === old) return;
    if ((old < drag.m && v >= drag.m) || (old === drag.m && v > drag.m)) navigator.vibrate?.(8);
    paint(drag.li, v);
    setMinutes(drag.ds, drag.id, v, false);
    onLive(drag.ds);
  });

  document.addEventListener('pointerup', (e) => { if (drag && e.pointerId === drag.pid) finish(); });
  document.addEventListener('pointercancel', (e) => { if (drag && e.pointerId === drag.pid) finish(); });

  document.addEventListener('keydown', (e) => {
    const bar = e.target.closest?.('.r .bar[role=slider]');
    if (!bar || (e.key !== 'ArrowRight' && e.key !== 'ArrowLeft')) return;
    e.preventDefault();
    const li = bar.closest('.r');
    if (isLocked(li.dataset.ds)) { toast('这一天已锁定，只能查看'); return; }
    const m = +li.dataset.m, v = +li.dataset.v, s = e.shiftKey ? 5 : 1;
    const nv = e.key === 'ArrowRight' ? Math.min(m * MAXX, v + s) : Math.max(0, v - s);
    if (nv === v) return;
    paint(li, nv);
    setMinutes(li.dataset.ds, li.dataset.id, nv, true);
    onLive(li.dataset.ds);
  });

  document.addEventListener('click', (e) => {
    const b = e.target.closest('[data-note]');
    if (!b) return;
    const n = b.closest('.r').querySelector('.r-note');
    if (n) n.hidden = !n.hidden;
  });
}
