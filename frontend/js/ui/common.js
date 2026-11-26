export const $ = (s, r = document) => r.querySelector(s);
export const $$ = (s, r = document) => [...r.querySelectorAll(s)];
export const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
export const pad = (n) => String(n).padStart(2, '0');

/* ---------- 渲染调度：拖动中或正在输入时推迟重绘 ---------- */
export const ui = { dragging: false, deferred: false };
let renderer = () => {};
let queued = false;
export const setRenderer = (fn) => { renderer = fn; };

function busy() {
  if (ui.dragging) return true;
  const a = document.activeElement;
  return !!(a && a.closest('main') && /^(INPUT|TEXTAREA|SELECT)$/.test(a.tagName) && a.type !== 'date');
}
export function requestRender() {
  if (queued) return;
  queued = true;
  requestAnimationFrame(() => {
    queued = false;
    if (busy()) { ui.deferred = true; return; }
    ui.deferred = false;
    renderer();
  });
}
export function flushDeferred() { if (ui.deferred) requestRender(); }
document.addEventListener('focusout', () => setTimeout(flushDeferred, 0));

/* ---------- 提示条 ---------- */
let toastTimer;
export function toast(msg, { action, onAction, ms = 3200 } = {}) {
  const el = $('#toast');
  el.innerHTML = `<span>${esc(msg)}</span>${action ? `<button>${esc(action)}</button>` : ''}`;
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.hidden = true; }, ms);
  if (action) el.querySelector('button').onclick = () => { el.hidden = true; onAction?.(); };
}

/* ---------- 底部弹层 ---------- */
let closeCurrent = null;
export function openSheet(html, bind) {
  closeCurrent?.();
  const root = $('#sheet');
  root.innerHTML = `<div class="sh-bg" data-close></div><div class="sh" role="dialog" aria-modal="true">${html}</div>`;
  root.hidden = false;
  document.body.classList.add('locked');
  const onKey = (e) => { if (e.key === 'Escape') close(); };
  function close() {
    root.hidden = true;
    root.innerHTML = '';
    document.body.classList.remove('locked');
    document.removeEventListener('keydown', onKey);
    closeCurrent = null;
    flushDeferred();
  }
  closeCurrent = close;
  document.addEventListener('keydown', onKey);
  root.querySelector('[data-close]').onclick = close;
  root.querySelectorAll('[data-dismiss]').forEach((b) => { b.onclick = close; });
  const sh = root.querySelector('.sh');
  bind?.(sh, close);
  return close;
}

/** 屏幕切换（由 app.js 注册实际实现） */
let goImpl = () => {};
export const setGo = (fn) => { goImpl = fn; };
export const go = (s) => goImpl(s);
