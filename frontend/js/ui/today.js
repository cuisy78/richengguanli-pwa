import { meta } from '../db.js';
import { todayStr, weekday, WK_CN, WK_EN } from '../time.js';
import { config, cycleIndex, dayName, tasksFor, summary, templates, categoryNames } from '../domain.js';
import { $, esc } from './common.js';
import { rowHTML } from './rows.js';

let cat = '全部';

function headHTML(ds, list) {
  const c = config();
  const i = cycleIndex(ds);
  const s = summary(list);
  const name = i !== null ? dayName(i) : '';
  return `<div class="date"><div class="big">${ds.slice(5).replace('-', '.')}</div>
    <div class="date-r"><span class="mono">${WK_EN[weekday(ds)]}</span><span>星期${WK_CN[weekday(ds)]}</span></div>
    <div class="cyc mono">${i !== null ? `<b>D${i + 1}</b>${name ? `<span class="nm">${esc(name)}</span>` : ''}<small>OF ${c.cycle_length}</small>` : ''}</div></div>
  <div class="stack">${list.length ? list.map((t) => `<i style="flex:${t.m}"><s style="width:${(Math.min(t.v, t.m) / t.m) * 100}%"></s>${t.v > t.m ? `<u style="width:${Math.min((t.v - t.m) / t.m, 1) * 100}%"></u>` : ''}</i>`).join('') : '<i style="flex:1"></i>'}</div>
  <div class="sum mono"><span><b>${s.g}</b>/${s.m} MIN</span>${s.o ? `<span class="ov">+${s.o} OVER</span>` : ''}<span><b>${s.pct}</b>%</span><span><b>${s.done}</b>/${s.n} DONE</span></div>`;
}

export function liveToday(ds) {
  if (ds !== todayStr() || !config()) return;
  $('#t-head').innerHTML = headHTML(ds, tasksFor(ds));
}

export function renderToday() {
  const ds = todayStr();
  const c = config();
  const filterEl = $('#t-filter'), rowsEl = $('#t-rows'), hint = $('#t-hint');
  if (!c) {
    $('#t-head').innerHTML = `<p class="boot mono">${meta.synced ? '正在初始化…' : '等待首次同步…'}</p>`;
    filterEl.innerHTML = ''; rowsEl.innerHTML = ''; hint.hidden = true;
    return;
  }
  const list = tasksFor(ds);
  $('#t-head').innerHTML = headHTML(ds, list);

  const present = new Set(list.map((t) => t.tpl.category || '未分类'));
  const cats = [...categoryNames(), '未分类'].filter((x) => present.has(x));
  for (const x of present) if (!cats.includes(x)) cats.push(x);
  if (cat !== '全部' && !cats.includes(cat)) cat = '全部';
  filterEl.innerHTML = cats.length > 1
    ? ['全部', ...cats].map((x) => `<button class="${x === cat ? 'on' : ''}" data-cat-f="${esc(x)}">${esc(x)}</button>`).join('')
    : '';

  const shown = list.filter((t) => cat === '全部' || (t.tpl.category || '未分类') === cat);
  hint.hidden = shown.length === 0;
  if (shown.length) {
    rowsEl.innerHTML = shown.map((t, i) => rowHTML(t, i, ds, false)).join('');
  } else if (!templates().length) {
    rowsEl.innerHTML = '<li class="empty"><p>还没有任务模板</p><button data-go="tpl">去新建模板 →</button></li>';
  } else if (ds < c.start_date) {
    rowsEl.innerHTML = `<li class="empty"><p>循环从 ${c.start_date} 开始</p><button data-go="cycle">去排班 →</button></li>`;
  } else {
    const i = cycleIndex(ds);
    rowsEl.innerHTML = `<li class="empty"><p>今天（D${i + 1}${dayName(i) ? ' ' + esc(dayName(i)) : ''}）没有安排</p><button data-go="cycle">去排班 →</button></li>`;
  }
}

export function onTodayClick(b) {
  if (b.dataset.catF !== undefined) { cat = b.dataset.catF; renderToday(); return true; }
  return false;
}
