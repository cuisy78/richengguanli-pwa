import { openDB, meta, bus } from './db.js';
import { auth } from './api.js';
import { syncNow, scheduleSync, syncState, pendingCount } from './sync.js';
import { config, ensureConfig } from './domain.js';
import { todayStr, hhmm } from './time.js';
import { $, $$, esc, setRenderer, requestRender, setGo, toast } from './ui/common.js';
import { initRows } from './ui/rows.js';
import { renderToday, liveToday, onTodayClick } from './ui/today.js';
import { renderHistory, liveHistory, initHistory, onHistoryClick } from './ui/history.js';
import { renderCycle, initCycle, onCycleClick } from './ui/cycle.js';
import { renderTpl, renderAccount, initTemplates, initTemplateRows, onTplClick } from './ui/templates.js';
import { showAuth, initAuth } from './ui/auth.js';

const R = { today: renderToday, history: renderHistory, cycle: renderCycle, tpl: renderTpl };
let screen = 'today';

function render() { R[screen](); renderSync(); }

function goTo(s) {
  if (!R[s]) s = 'today';
  screen = s;
  $$('.screen').forEach((e) => e.classList.toggle('on', e.dataset.screen === s));
  $$('.nav button').forEach((b) => b.classList.toggle('on', b.dataset.go === s));
  R[s]();
  scrollTo(0, 0);
  try { sessionStorage.setItem('screen', s); } catch { /* ignore */ }
}

function renderSync() {
  const el = $('#sync');
  const st = syncState.status;
  const n = pendingCount();
  let text;
  switch (st) {
    case 'syncing': text = '同步中…'; break;
    case 'offline': text = n ? `离线 · ${n} 条待同步` : '离线'; break;
    case 'unauth': text = '未登录 · 点此登录'; break;
    case 'error': text = '同步失败 · 点此重试'; break;
    case 'ok': text = n ? `${n} 条待同步` : `已同步 ${hhmm(meta.lastSyncAt)}`; break;
    default: text = meta.lastSyncAt ? `上次同步 ${hhmm(meta.lastSyncAt)}` : '未同步';
  }
  el.className = 'sync mono ' + st;
  el.textContent = text;
  if (screen === 'tpl') renderAccount();
}

function logout() {
  auth.clear();
  syncState.status = 'unauth';
  renderSync();
  showAuth();
}

/* ---------- Service Worker ---------- */
function registerSW() {
  if (!('serviceWorker' in navigator) || !window.isSecureContext) return;
  let userAsked = false;
  navigator.serviceWorker.addEventListener('controllerchange', () => { if (userAsked) location.reload(); });
  navigator.serviceWorker.register('/sw.js').then((reg) => {
    const notify = (w) => {
      const b = $('#upd');
      b.hidden = false;
      b.onclick = () => { userAsked = true; b.textContent = '正在更新…'; w.postMessage('skipWaiting'); };
    };
    if (reg.waiting && navigator.serviceWorker.controller) notify(reg.waiting);
    reg.addEventListener('updatefound', () => {
      const w = reg.installing;
      w?.addEventListener('statechange', () => { if (w.state === 'installed' && navigator.serviceWorker.controller) notify(w); });
    });
    document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') reg.update().catch(() => {}); });
  }).catch(() => { /* 不影响使用 */ });
}

/* ---------- 跨天 ---------- */
let lastDay = todayStr();
function tick() {
  const d = todayStr();
  if (d !== lastDay) { lastDay = d; requestRender(); }
  else if (screen === 'history') requestRender();   // 刷新"还能改多久"
}

async function boot() {
  try {
    await openDB();
  } catch (e) {
    $('#t-head').innerHTML = `<p class="boot">无法打开本地数据库：${esc(e.message)}</p>`;
    return;
  }
  setRenderer(render);
  setGo(goTo);
  initRows((ds) => { liveToday(ds); liveHistory(ds); });
  initHistory();
  initCycle();
  initTemplates({ logout, login: showAuth });
  initTemplateRows();
  initAuth(() => { syncNow(); renderSync(); });

  bus.addEventListener('change', (e) => { if (e.detail.dirty) scheduleSync(); requestRender(); });
  window.addEventListener('sync:state', () => {
    renderSync();
    if (syncState.status === 'ok' && meta.synced && !config()) ensureConfig();
  });
  window.addEventListener('sync:rejected', (e) => toast(`${e.detail.count} 条修改被服务器拒绝，已恢复为服务器上的版本`, { ms: 5000 }));
  window.addEventListener('sync:archived', () => toast('原待同步修改已归档，可在模板页下载', { ms: 5500 }));
  window.addEventListener('auth:required', () => { syncState.status = 'unauth'; renderSync(); showAuth(); });
  window.addEventListener('online', () => syncNow());
  window.addEventListener('offline', () => { syncState.status = 'offline'; renderSync(); });
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') { tick(); syncNow(); } });
  setInterval(() => { if (document.visibilityState === 'visible') syncNow(); }, 5 * 60e3);
  setInterval(tick, 60e3);

  document.addEventListener('click', async (e) => {
    const b = e.target.closest('button');
    if (!b || b.closest('#sheet, #auth, #toast, #upd')) return;
    if (b.dataset.go) { goTo(b.dataset.go); return; }
    if (b.id === 'sync') {
      if (!auth.token) showAuth(); else syncNow();
      return;
    }
    if (onTodayClick(b) || onHistoryClick(b) || onTplClick(b)) return;
    await onCycleClick(b);
  });

  let s = 'today';
  try { s = sessionStorage.getItem('screen') || 'today'; } catch { /* ignore */ }
  goTo(s);
  renderSync();
  registerSW();

  if (auth.token) syncNow();
  else if (navigator.onLine) showAuth();
  else { syncState.status = 'unauth'; renderSync(); }
}

boot();
