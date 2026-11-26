import { API_BASE } from './config.js';

const KEY = 'schedule.auth';

export const auth = {
  get token() {
    try {
      const t = JSON.parse(localStorage.getItem(KEY) || 'null');
      return t && t.expires_at > Date.now() ? t.token : null;
    } catch { return null; }
  },
  save(token, expires_at) { try { localStorage.setItem(KEY, JSON.stringify({ token, expires_at })); } catch { /* 隐私模式 */ } },
  clear() { try { localStorage.removeItem(KEY); } catch { /* ignore */ } },
};

export class ApiError extends Error {
  constructor(status, code, message, body) {
    super(message || code);
    this.status = status;   // 0 = 网络错误
    this.code = code;
    this.body = body;
  }
}

/**
 * 调用后端。withToken=false 用于 /api/auth/*。
 * 401 且带 token 的请求会清除 token 并广播 auth:required。
 */
export async function api(path, { method = 'GET', body, withToken = true, timeout = 20000 } = {}) {
  const headers = { Accept: 'application/json' };
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const requestToken = withToken ? auth.token : null;
  if (withToken) {
    if (!requestToken) throw new ApiError(401, 'unauthorized', '未登录');
    headers.Authorization = 'Bearer ' + requestToken;
  }
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeout);
  let res;
  try {
    res = await fetch(API_BASE + path, {
      method, headers, cache: 'no-store', signal: ac.signal,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch {
    throw new ApiError(0, 'network', '网络不可用');
  } finally {
    clearTimeout(timer);
  }
  let data = null;
  try { data = await res.json(); } catch { /* 非 JSON */ }
  if (!res.ok) {
    const e = data?.error || {};
    const err = new ApiError(res.status, e.code || 'http_' + res.status, e.message || `请求失败（${res.status}）`, data);
    if (res.status === 401 && requestToken && auth.token === requestToken) {
      auth.clear();
      window.dispatchEvent(new Event('auth:required'));
    }
    throw err;
  }
  return data;
}
