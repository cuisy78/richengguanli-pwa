import { S, meta, readRecovery } from '../db.js';
import { LIMITS, APP_VERSION } from '../config.js';
import { hhmm, dateOf } from '../time.js';
import { auth } from '../api.js';
import { syncState, pendingCount, syncNow } from '../sync.js';
import {
  templates, categoryNames, validateTemplate, saveTemplate, deleteTemplate,
  validateCategory, addCategory, renameCategory, deleteCategory,
} from '../domain.js';
import { $, esc, toast, openSheet } from './common.js';

let onLogout = () => {};
let onLogin = () => {};
export function initTemplates({ logout, login }) { onLogout = logout; onLogin = login; }

const STATUS_CN = { idle: '待同步', syncing: '同步中', ok: '正常', offline: '离线', error: '失败', unauth: '未登录' };

export function renderAccount() {
  const el = $('#p-acct');
  if (!el) return;
  const logged = !!auth.token;
  const last = meta.lastSyncAt ? `${dateOf(meta.lastSyncAt)} ${hhmm(meta.lastSyncAt)}` : '从未';
  el.innerHTML = `
    <div class="row"><span>同步状态</span><span class="mono">${STATUS_CN[syncState.status] || syncState.status}${syncState.status === 'error' && syncState.error ? ' · ' + esc(syncState.error.message) : ''}</span></div>
    <div class="row"><span>上次同步</span><span class="mono">${last}</span></div>
    <div class="row"><span>待同步</span><span class="mono">${pendingCount()} 条</span></div>
    <div class="btns">
      ${meta.recoveryCount ? '<button data-acct="recovery">下载待同步修改</button>' : ''}
      <button data-acct="sync"${logged ? '' : ' disabled'}>立即同步</button>
      ${logged ? '<button data-acct="logout">退出登录</button>' : '<button data-acct="login">登录</button>'}
    </div>
    <p class="ver mono">v${APP_VERSION}</p>`;
}

export function renderTpl() {
  const all = templates();
  $('#p-sub').textContent = `${all.length} TEMPLATES`;
  $('#p-cats').innerHTML = categoryNames().map((n) => `<button data-cat-edit="${esc(n)}">${esc(n)}</button>`).join('') +
    '<button class="add" data-cat-new>＋ 分类</button>';
  $('#p-tt').innerHTML = `<colgroup><col><col style="width:26%"><col style="width:12%"><col style="width:16%"></colgroup>
    <thead><tr><th class="mono">NAME</th><th class="mono">CAT</th><th class="mono">P</th><th class="mono n">MIN</th></tr></thead>
    <tbody>${all.length ? all.map((t) => `<tr data-tpl-edit="${t.id}"><td>${esc(t.title)}</td><td>${t.category ? esc(t.category) : '<span style="color:var(--ink2)">—</span>'}</td><td class="mono">${t.priority}</td><td class="mono n">${t.target_minutes}</td></tr>`).join('')
      : '<tr><td colspan="4" class="empty" style="white-space:normal">还没有模板。模板定义"要做什么、做多久"，再到排班页把它们排进每一天。</td></tr>'}</tbody>`;
  renderAccount();
}

/* ---------- 模板表单 ---------- */
function tplSheet(id) {
  const t = id ? S.task_templates.get(id) : null;
  let pri = t?.priority ?? 2;
  const cats = categoryNames();
  if (t?.category && !cats.includes(t.category)) cats.push(t.category);
  openSheet(`<h2>${t ? '编辑模板' : '新建模板'}</h2>
  <form novalidate>
    <div class="fld"><span>名称</span><input class="inp" name="title" maxlength="${LIMITS.titleMax}" value="${esc(t?.title)}" autocomplete="off"></div>
    <div class="fld"><span>目标时长（分钟）</span><input class="inp mono" name="target_minutes" type="number" inputmode="numeric" min="1" max="${LIMITS.targetMax}" value="${t?.target_minutes ?? 30}">
      <div class="quick">${[15, 30, 45, 60, 90, 120].map((m) => `<button type="button" data-q="${m}">${m}</button>`).join('')}</div></div>
    <div class="fld"><span>分类</span><select class="inp" name="category"><option value="">无</option>${cats.map((c) => `<option value="${esc(c)}"${t?.category === c ? ' selected' : ''}>${esc(c)}</option>`).join('')}</select></div>
    <div class="fld"><span>优先级（P1 最高）</span><div class="seg">${[1, 2, 3, 4].map((p) => `<button type="button" data-p="${p}" class="${p === pri ? 'on' : ''}">P${p}</button>`).join('')}</div></div>
    <div class="fld"><span>备注</span><textarea class="inp" name="note" maxlength="${LIMITS.noteMax}">${esc(t?.note)}</textarea></div>
    <p class="err" id="f-err"></p>
    <div class="acts">${t ? '<button type="button" class="btn danger" data-del>删除</button>' : ''}<button type="button" class="btn" data-dismiss>取消</button><button class="btn pri">保存</button></div>
  </form>`, (sh, close) => {
    const f = sh.querySelector('form');
    sh.querySelectorAll('[data-q]').forEach((b) => { b.onclick = () => { f.target_minutes.value = b.dataset.q; }; });
    sh.querySelectorAll('[data-p]').forEach((b) => {
      b.onclick = () => { pri = +b.dataset.p; sh.querySelectorAll('[data-p]').forEach((x) => x.classList.toggle('on', x === b)); };
    });
    f.onsubmit = async (e) => {
      e.preventDefault();
      const data = { title: f.title.value, target_minutes: Number(f.target_minutes.value), category: f.category.value, priority: pri, note: f.note.value };
      const err = validateTemplate(data);
      if (err) { sh.querySelector('#f-err').textContent = err; return; }
      await saveTemplate(data, id);
      close();
      toast(t ? '已保存' : '已新建，去排班页把它排进某一天');
    };
    const del = sh.querySelector('[data-del]');
    if (del) del.onclick = async () => {
      if (!confirm(`删除「${t.title}」？它会从所有排班中移除，已有的每日记录保留。`)) return;
      await deleteTemplate(id);
      close();
      toast('已删除');
    };
    if (!t) f.title.focus();
  });
}

/* ---------- 分类表单 ---------- */
function catSheet(name) {
  const used = name ? templates().filter((t) => t.category === name).length : 0;
  openSheet(`<h2>${name ? '编辑分类' : '新建分类'}</h2>
  <form novalidate>
    <div class="fld"><span>名称</span><input class="inp" name="name" maxlength="${LIMITS.categoryMax}" value="${esc(name)}" autocomplete="off"></div>
    ${name ? `<p class="mono" style="font-size:11px;color:var(--ink2);margin:0">${used} 个模板使用这个分类</p>` : ''}
    <p class="err" id="f-err"></p>
    <div class="acts">${name ? '<button type="button" class="btn danger" data-del>删除</button>' : ''}<button type="button" class="btn" data-dismiss>取消</button><button class="btn pri">保存</button></div>
  </form>`, (sh, close) => {
    const f = sh.querySelector('form');
    f.onsubmit = async (e) => {
      e.preventDefault();
      const v = f.name.value.trim();
      const err = validateCategory(v, name);
      if (err) { sh.querySelector('#f-err').textContent = err; return; }
      if (name) await renameCategory(name, v); else await addCategory(v);
      close();
    };
    const del = sh.querySelector('[data-del]');
    if (del) del.onclick = async () => {
      if (used && !confirm(`删除分类「${name}」？${used} 个模板会变成未分类。`)) return;
      await deleteCategory(name);
      close();
    };
    f.name.focus();
  });
}

async function downloadRecovery() {
  try {
    const batches = await readRecovery();
    if (!batches.length) return;
    const contents = JSON.stringify({ version: 1, batches }, null, 2);
    const url = URL.createObjectURL(new Blob([contents], { type: 'application/json' }));
    const link = document.createElement('a');
    link.href = url;
    link.download = 'schedule-recovery-' + new Date().toISOString().slice(0, 10) + '.json';
    document.body.append(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 30_000);
  } catch {
    toast('无法读取本机归档');
  }
}

export function onTplClick(b) {
  const d = b.dataset;
  if (d.tplNew !== undefined) { tplSheet(null); return true; }
  if (d.catNew !== undefined) { catSheet(null); return true; }
  if (d.catEdit !== undefined) { catSheet(d.catEdit); return true; }
  if (d.acct === 'sync') { syncNow(); return true; }
  if (d.acct === 'recovery') { downloadRecovery(); return true; }
  if (d.acct === 'logout') { if (confirm('退出登录？本机数据会保留，未同步的修改会在下次登录后上传。')) onLogout(); return true; }
  if (d.acct === 'login') { onLogin(); return true; }
  return false;
}

/** 表格行不是 button，单独处理 */
export function initTemplateRows() {
  $('#p-tt').addEventListener('click', (e) => {
    const tr = e.target.closest('[data-tpl-edit]');
    if (tr) tplSheet(tr.dataset.tplEdit);
  });
}
