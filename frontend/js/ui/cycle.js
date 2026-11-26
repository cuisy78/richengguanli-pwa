import { S } from '../db.js';
import { LIMITS } from '../config.js';
import { todayStr, isValidDate } from '../time.js';
import {
  config, cycleIndex, dayName, templates, categoryNames, assignments,
  setCycleLength, setStartDate, toggleAssign, reorderDay, renameDay, shrinkLoss,
} from '../domain.js';
import { $, esc, pad, ui, flushDeferred } from './common.js';

let csel = null;
let mode = 'all';

/** 每天的有效分配（模板未删除），按顺序 */
function dayList(i) {
  return assignments(i).filter((a) => { const t = S.task_templates.get(a.task_template_id); return t && !t.deleted; });
}

export function renderCycle() {
  const c = config();
  if (!c) {
    for (const id of ['#c-cfg', '#c-bar', '#c-mx', '#c-olh']) $(id).innerHTML = '';
    $('#c-ol').innerHTML = '<li class="empty"><p>等待首次同步…</p></li>';
    return;
  }
  const n = c.cycle_length;
  const td = cycleIndex(todayStr());
  if (csel === null) csel = td ?? 0;
  if (csel >= n) csel = n - 1;

  $('#c-cfg').innerHTML = `<span>LEN</span><button data-len="-1" aria-label="减少一天">−</button><b>${pad(n)}</b><button data-len="1" aria-label="增加一天">＋</button><span class="gap"></span><span>START</span><input type="date" id="c-start" value="${c.start_date}" aria-label="循环起始日期">`;

  const all = templates();
  const days = Array.from({ length: n }, (_, i) => dayList(i));
  const used = new Set(days.flat().map((a) => a.task_template_id));
  const shown = all.filter((t) => mode === 'all' || used.has(t.id));
  $('#c-bar').innerHTML = `<button class="${mode === 'all' ? 'on' : ''}" data-mx="all">全部 ${all.length}</button><button class="${mode === 'used' ? 'on' : ''}" data-mx="used">已排入 ${used.size}</button><span class="gap"></span><span>${shown.length}×${n}</span>`;

  if (!all.length) {
    $('#c-mx').innerHTML = '';
    $('#c-olh').innerHTML = '';
    $('#c-ol').innerHTML = '<li class="empty"><p>还没有任务模板，先去新建</p><button data-go="tpl">去模板页 →</button></li>';
    return;
  }

  // 每天：模板 id → 当天第几个（1 起）
  const pos = days.map((d) => new Map(d.map((a, k) => [a.task_template_id, k + 1])));
  const groups = [...categoryNames(), null]
    .map((g) => ({ g, items: shown.filter((t) => (t.category || null) === g) }))
    .filter((x) => x.items.length);

  const head = `<thead><tr><th></th>${days.map((_, i) => {
    const nm = dayName(i);
    return `<th class="${i === csel ? 'on' : ''}${i === td ? ' td' : ''}"><button data-cday="${i}" title="${esc(nm)}"><span class="dn">D${i + 1}</span><span class="vn${nm ? '' : ' none'}">${nm ? esc(nm) : '·'}</span></button></th>`;
  }).join('')}</tr></thead>`;
  const body = `<tbody>${groups.map(({ g, items }) =>
    `<tr class="grp"><th>${g === null ? '未分类' : esc(g)}</th><td colspan="${n}"></td></tr>` +
    items.map((t) => `<tr><th title="${esc(t.title)}">${esc(t.title)}</th>${pos.map((p, i) => {
      const k = p.get(t.id);
      return `<td class="${i === csel ? 'on' : ''}"><button class="${k ? 'in' : ''}" data-cell="${i}" data-tpl="${t.id}" aria-label="D${i + 1} ${esc(t.title)}${k ? ' 已排入' : ''}">${k || ''}</button></td>`;
    }).join('')}</tr>`).join('')).join('')}</tbody>`;
  const foot = `<tfoot><tr><th>MIN</th>${days.map((d, i) => `<td class="${i === csel ? 'on' : ''}">${d.reduce((s, a) => s + S.task_templates.get(a.task_template_id).target_minutes, 0)}</td>`).join('')}</tr></tfoot>`;
  $('#c-mx').innerHTML = head + body + foot;

  const sel = days[csel];
  $('#c-olh').innerHTML = `<span>D${csel + 1}</span><input class="dname" id="c-name" data-name="${csel}" value="${esc(dayName(csel))}" placeholder="给这一天起个名字" maxlength="${LIMITS.dayNameMax}" aria-label="D${csel + 1} 名称"><span>${sel.reduce((s, a) => s + S.task_templates.get(a.task_template_id).target_minutes, 0)} MIN</span>`;
  $('#c-ol').innerHTML = sel.length
    ? sel.map((a, k) => { const t = S.task_templates.get(a.task_template_id); return `<li data-id="${t.id}"><span class="g mono" aria-label="拖动排序">⋮⋮</span><span class="mono" style="font-size:11px;color:var(--ink2)">${pad(k + 1)}</span><span class="t">${esc(t.title)}</span><small class="mono">${t.target_minutes}MIN</small><button class="x" data-rm="${t.id}" aria-label="移出这一天">×</button></li>`; }).join('')
    : '<li class="empty"><p>这一天还没有任务，点上方格子添加</p></li>';
}

export async function onCycleClick(b) {
  const d = b.dataset;
  if (d.mx) { mode = d.mx; renderCycle(); return true; }
  if (d.cday !== undefined) { csel = +d.cday; renderCycle(); return true; }
  if (d.cell !== undefined) { csel = +d.cell; await toggleAssign(+d.cell, d.tpl); return true; }
  if (d.rm) { await toggleAssign(csel, d.rm); return true; }
  if (d.len) {
    const c = config();
    const n = c.cycle_length + +d.len;
    if (n < 1 || n > LIMITS.cycleMax) return true;
    const loss = +d.len < 0 ? shrinkLoss(n) : [];
    if (loss.length && !confirm(`缩短到 ${n} 天会删除 ${loss.map((i) => 'D' + (i + 1)).join('、')} 的排班和名称，确定吗？`)) return true;
    await setCycleLength(n);
    return true;
  }
  return false;
}

/* ---------- 改名 + 拖拽排序 ---------- */
let nameTimer;
let rd = null;

export function initCycle() {
  const sec = document.querySelector('[data-screen=cycle]');

  sec.addEventListener('change', (e) => {
    if (e.target.id === 'c-start' && isValidDate(e.target.value)) setStartDate(e.target.value);
    if (e.target.id === 'c-name') { clearTimeout(nameTimer); renameDay(+e.target.dataset.name, e.target.value); }
  });
  sec.addEventListener('input', (e) => {
    if (e.target.id !== 'c-name') return;
    const i = +e.target.dataset.name, v = e.target.value.trim();
    const vn = document.querySelectorAll('#c-mx thead th')[i + 1]?.querySelector('.vn');
    if (vn) { vn.textContent = v || '·'; vn.classList.toggle('none', !v); }
    clearTimeout(nameTimer);
    nameTimer = setTimeout(() => renameDay(i, e.target.value), 600);
  });
  sec.addEventListener('keydown', (e) => { if (e.target.id === 'c-name' && e.key === 'Enter') e.target.blur(); });

  const ol = $('#c-ol');
  ol.addEventListener('pointerdown', (e) => {
    const g = e.target.closest('.g');
    if (!g) return;
    e.preventDefault();
    const li = g.closest('li');
    rd = { li, pid: e.pointerId };
    li.classList.add('dragging');
    ui.dragging = true;
    try { g.setPointerCapture(e.pointerId); } catch { /* ignore */ }
  });
  ol.addEventListener('pointermove', (e) => {
    if (!rd || e.pointerId !== rd.pid) return;
    const { li } = rd;
    const prev = li.previousElementSibling, next = li.nextElementSibling;
    if (prev) { const r = prev.getBoundingClientRect(); if (e.clientY < r.top + r.height / 2) { ol.insertBefore(li, prev); return; } }
    if (next) { const r = next.getBoundingClientRect(); if (e.clientY > r.top + r.height / 2) ol.insertBefore(next, li); }
  });
  const end = (e) => {
    if (!rd || e.pointerId !== rd.pid) return;
    rd.li.classList.remove('dragging');
    rd = null;
    ui.dragging = false;
    const order = [...ol.querySelectorAll('li[data-id]')].map((x) => x.dataset.id);
    reorderDay(csel, order).then(flushDeferred);
  };
  ol.addEventListener('pointerup', end);
  ol.addEventListener('pointercancel', end);
}
