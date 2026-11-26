import { todayStr, addDays, weekday, isLocked, lockLeft, isValidDate, WK_CN } from '../time.js';
import { cycleIndex, dayName, tasksFor, summary } from '../domain.js';
import { $, esc, pad } from './common.js';
import { rowHTML } from './rows.js';

let hsel = null;

const monday = (ds) => addDays(ds, -((weekday(ds) + 6) % 7));

function weekHTML() {
  const today = todayStr();
  const mon = monday(hsel);
  return Array.from({ length: 7 }, (_, k) => {
    const ds = addDays(mon, k);
    if (ds > today) return `<button class="wd" disabled><small>${WK_CN[weekday(ds)]}</small><div class="vb"></div><b class="mono">${ds.slice(8)}</b></button>`;
    const s = summary(tasksFor(ds));
    return `<button class="wd${ds === hsel ? ' on' : ''}${isLocked(ds) ? ' lk' : ''}" data-day="${ds}" aria-label="${ds}">
      <small>${ds === today ? '今' : WK_CN[weekday(ds)]}</small>
      <div class="vb"><i style="height:${s.m ? (s.g / s.m) * 100 : 0}%"></i>${s.o ? '<u></u>' : ''}</div>
      <b class="mono">${ds.slice(8)}</b></button>`;
  }).join('');
}

function statusHTML(list) {
  const s = summary(list);
  const i = cycleIndex(hsel);
  const left = [i !== null ? `D${i + 1}${dayName(i) ? ' ' + esc(dayName(i)) : ''}` : '—', `${s.g}/${s.m} MIN`, s.o ? `<b>+${s.o}</b>` : ''].filter(Boolean).join(' · ');
  let right;
  if (isLocked(hsel)) right = '已锁定 · 只读';
  else if (hsel === todayStr()) right = '今天';
  else { const ms = lockLeft(hsel); right = `可修改 · <b>${pad(Math.floor(ms / 3600e3))}:${pad(Math.floor((ms % 3600e3) / 60e3))}</b> 后锁定`; }
  return `<div class="status mono"><span>${left}</span><span>${right}</span></div>`;
}

export function liveHistory(ds) {
  if (ds !== hsel) return;
  $('#h-week').innerHTML = weekHTML();
  $('#h-status').innerHTML = statusHTML(tasksFor(hsel));
}

export function renderHistory() {
  const today = todayStr();
  if (!hsel || hsel > today) hsel = addDays(today, -1);
  const inp = $('#h-date');
  inp.max = today;
  inp.value = hsel;
  $('#h-sub').textContent = hsel.replace(/-/g, '.');
  $('[data-hweek="1"]').disabled = monday(hsel) >= monday(today);
  $('#h-week').innerHTML = weekHTML();
  const list = tasksFor(hsel);
  $('#h-status').innerHTML = statusHTML(list);
  const ro = isLocked(hsel);
  $('#h-rows').innerHTML = list.length
    ? list.map((t, i) => rowHTML(t, i, hsel, ro)).join('')
    : '<li class="empty"><p>这一天没有任务</p></li>';
}

export function initHistory() {
  $('#h-date').addEventListener('change', (e) => {
    const v = e.target.value;
    if (isValidDate(v) && v <= todayStr()) { hsel = v; renderHistory(); }
  });
}

export function onHistoryClick(b) {
  if (b.dataset.day) { hsel = b.dataset.day; renderHistory(); return true; }
  if (b.dataset.hweek) {
    const n = addDays(hsel, 7 * +b.dataset.hweek);
    hsel = n > todayStr() ? todayStr() : n;
    renderHistory();
    return true;
  }
  return false;
}
