import { S, meta } from '../db.js';
import { api, auth } from '../api.js';
import { $, esc } from './common.js';

const MSG = {
  invalid_password: '账号或密码错误',
  weak_password: '密码需要 8–128 位',
  invalid_setup_code: '初始化口令错误',
  network: '网络不可用，请检查连接',
};

const hasLocalData = () => meta.synced || S.task_templates.size > 0;

let onDone = () => {};
export function initAuth(done) { onDone = done; }

export function hideAuth() { const el = $('#auth'); el.hidden = true; el.innerHTML = ''; }

function frame(inner) {
  return `<div class="auth"><div class="big">日程</div>${inner}
    ${hasLocalData() ? '<button class="later" data-later>稍后再说，先离线使用</button>' : ''}</div>`;
}

export async function showAuth() {
  const el = $('#auth');
  el.hidden = false;
  el.innerHTML = frame('<p class="mono">正在连接服务器…</p>');
  bindLater(el);
  let st;
  try {
    st = await api('/api/auth/status', { withToken: false, timeout: 10000 });
  } catch (e) {
    el.innerHTML = frame(`<p>无法连接服务器（${esc(e.message)}）。</p><div class="acts"><button class="btn pri" data-retry>重试</button></div>`);
    el.querySelector('[data-retry]').onclick = showAuth;
    bindLater(el);
    return;
  }
  render(st.initialized ? 'login' : 'setup', st);
}

function bindLater(el) {
  const b = el.querySelector('[data-later]');
  if (b) b.onclick = hideAuth;
}

function render(mode, st) {
  const el = $('#auth');
  const setup = mode === 'setup';
  el.innerHTML = frame(`<p>${setup ? '第一次使用，请设置账号和访问密码（至少 8 位）。' : '请输入账号和密码。'}</p>
    <form novalidate>
      <label class="fld"><span>账号</span><input class="inp" name="username" maxlength="64" autocomplete="username" autocapitalize="none" spellcheck="false"></label>
      <div class="fld"><span>密码</span><input class="inp" name="pw" type="password" autocomplete="${setup ? 'new-password' : 'current-password'}" minlength="8" maxlength="128"></div>
      ${setup ? '<div class="fld"><span>再输一次</span><input class="inp" name="pw2" type="password" autocomplete="new-password" maxlength="128"></div>' : ''}
      ${setup && st.setup_code_required ? '<div class="fld"><span>初始化口令（部署时设置的 SETUP_CODE）</span><input class="inp" name="code" autocomplete="off"></div>' : ''}
      <p class="err" id="a-err"></p>
      <div class="acts"><button class="btn pri">${setup ? '设置账号并进入' : '登录'}</button></div>
    </form>`);
  bindLater(el);
  const f = el.querySelector('form');
  const err = el.querySelector('#a-err');
  f.username.focus();
  f.onsubmit = async (e) => {
    e.preventDefault();
    const username = f.username.value.trim();
    if (!username || username.length > 64 || /[\u0000-\u001f\u007f]/.test(username)) {
      err.textContent = '请输入 1–64 个字符的账号';
      f.username.focus();
      return;
    }
    const pw = f.pw.value;
    if (setup) {
      if (pw.length < 8 || pw.length > 128) { err.textContent = MSG.weak_password; return; }
      if (pw !== f.pw2.value) { err.textContent = '两次输入不一致'; return; }
    } else if (!pw) { err.textContent = '请输入密码'; return; }
    const btn = f.querySelector('.btn');
    btn.disabled = true;
    err.textContent = '';
    try {
      const body = setup ? { username, password: pw, ...(f.code ? { setup_code: f.code.value.trim() } : {}) } : { username, password: pw };
      const res = await api(setup ? '/api/auth/setup' : '/api/auth/login', { method: 'POST', body, withToken: false });
      auth.save(res.token, res.expires_at);
      hideAuth();
      onDone();
    } catch (e2) {
      btn.disabled = false;
      if (e2.code === 'already_initialized') return render('login', st);
      if (e2.code === 'not_initialized') return render('setup', st);
      if (e2.code === 'too_many_attempts') {
        const s = e2.body?.retry_after || e2.body?.error?.retry_after || 900;
        err.textContent = `尝试次数过多，请 ${Math.ceil(s / 60)} 分钟后再试`;
        return;
      }
      err.textContent = MSG[e2.code] || e2.message;
    }
  };
}
