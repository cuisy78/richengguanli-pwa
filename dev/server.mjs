#!/usr/bin/env node
// 本地开发服务器：托管 frontend/，并在内存里模拟后端（实现需求文档第六、七章的全部接口）。
// 也是后端的参考实现：字段名、状态码、校验规则、同步语义都与文档一致。
//
//   node dev/server.mjs                       # 模拟后端，http://127.0.0.1:8787
//   node dev/server.mjs --lan                 # 监听 0.0.0.0，手机可用局域网 IP 访问（无 Service Worker）
//   node dev/server.mjs --proxy http://127.0.0.1:8788   # /api/* 转发到 wrangler dev
//   node dev/server.mjs --setup-code abc      # 模拟配置了 SETUP_CODE
//   node dev/server.mjs --reset               # 清空模拟数据库
//
// 模拟数据库保存在 dev/.mock-db.json。

import http from 'node:http';
import crypto from 'node:crypto';
import os from 'node:os';
import { readFile, writeFile, rm } from 'node:fs/promises';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..', 'frontend');
const DB_FILE = path.join(HERE, '.mock-db.json');

/* ---------------- 参数 ---------------- */
const argv = process.argv.slice(2);
const arg = (name, def) => { const i = argv.indexOf('--' + name); return i < 0 ? def : (argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : true); };
const PORT = Number(arg('port', 8787));
const HOST = arg('lan', false) ? '0.0.0.0' : arg('host', '127.0.0.1');
const PROXY = arg('proxy', null);
const SETUP_CODE = arg('setup-code', null);
if (arg('reset', false) && existsSync(DB_FILE)) await rm(DB_FILE);

/* ---------------- 常量（与文档一致） ---------------- */
const DAY = 864e5;
const LOCK_MS = 48 * 3600e3;
const JWT_TTL = 30 * DAY;
const PBKDF2_ITER = 100000;
const MAX_CHANGES = 500;
const PAGE = 1000;

const COLS = {
  categories: ['id', 'name', 'sort_order', 'updated_at', 'deleted'],
  task_templates: ['id', 'title', 'target_minutes', 'category', 'priority', 'note', 'created_at', 'updated_at', 'deleted'],
  cycle_config: ['id', 'cycle_length', 'start_date', 'updated_at'],
  cycle_days: ['id', 'cycle_config_id', 'day_index', 'name', 'updated_at', 'deleted'],
  cycle_day_tasks: ['id', 'cycle_config_id', 'day_index', 'task_template_id', 'sort_order', 'updated_at', 'deleted'],
  daily_records: ['id', 'date', 'task_template_id', 'target_minutes_snapshot', 'completed_minutes', 'updated_at', 'locked'],
};
const TABLES = Object.keys(COLS);
/** 自然键（用于模拟 UNIQUE 索引） */
const NATKEY = {
  categories: (r) => r.name,
  cycle_days: (r) => `${r.cycle_config_id}:${r.day_index}`,
  cycle_day_tasks: (r) => `${r.cycle_config_id}:${r.day_index}:${r.task_template_id}`,
  daily_records: (r) => `${r.date}:${r.task_template_id}`,
};

/* ---------------- 模拟数据库 ---------------- */
let db = {
  jwt_secret: crypto.randomBytes(32).toString('hex'),
  auth: null,                       // { username, password_hash, created_at }
  login_by_source: {},
  generation: crypto.randomBytes(16).toString('hex'),
  seq: 0,
  tables: Object.fromEntries(TABLES.map((t) => [t, {}])),
};
if (existsSync(DB_FILE)) {
  try { db = { ...db, ...JSON.parse(readFileSync(DB_FILE, 'utf8')) }; } catch { console.warn('模拟数据库损坏，已重新初始化'); }
}
delete db.login;
for (const t of TABLES) db.tables[t] ||= {};
let saveTimer;
const save = () => { clearTimeout(saveTimer); saveTimer = setTimeout(() => writeFile(DB_FILE, JSON.stringify(db)), 150); };

/* ---------------- 工具 ---------------- */
const b64u = (buf) => Buffer.from(buf).toString('base64url');
const send = (res, status, data, headers = {}) => {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...headers });
  res.end(JSON.stringify(data));
};
const fail = (res, status, code, message, extra = {}) => send(res, status, { error: { code, message, ...extra } });
function readUsername(value) {
  const username = typeof value === 'string' ? value.trim() : '';
  if (username.length < 1 || username.length > 64 || /[\u0000-\u001f\u007f]/.test(username)) return null;
  return username;
}
const chars = (s) => [...s].length;
const isInt = Number.isInteger;
const str = (v, min, max) => typeof v === 'string' && chars(v) >= min && chars(v) <= max;
const isDate = (s) => typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s) && new Date(s + 'T00:00:00Z').toISOString().slice(0, 10) === s;
const dayStart = (ds) => Date.parse(ds + 'T00:00:00+08:00');

async function readJSON(req) {
  const chunks = [];
  let size = 0;
  for await (const c of req) { size += c.length; if (size > 2e6) throw new Error('too large'); chunks.push(c); }
  if (!size) return null;
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

/* ---------------- 认证 ---------------- */
function hashPassword(pw) {
  const salt = crypto.randomBytes(16);
  const h = crypto.pbkdf2Sync(pw, salt, PBKDF2_ITER, 32, 'sha256');
  return `pbkdf2$${PBKDF2_ITER}$${salt.toString('base64')}$${h.toString('base64')}`;
}
function checkPassword(pw, stored) {
  const [alg, iter, salt, hash] = stored.split('$');
  if (alg !== 'pbkdf2') return false;
  const want = Buffer.from(hash, 'base64');
  const got = crypto.pbkdf2Sync(pw, Buffer.from(salt, 'base64'), Number(iter), want.length, 'sha256');
  return crypto.timingSafeEqual(want, got);
}
function sessionTag() {
  if (!db.auth) return null;
  return b64u(crypto.createHmac('sha256', db.jwt_secret)
    .update('session:' + db.generation + ':' + db.auth.password_hash).digest());
}
function signJWT() {
  const now = Math.floor(Date.now() / 1000);
  const exp = now + JWT_TTL / 1000;
  const head = b64u(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const body = b64u(JSON.stringify({ sub: 'owner', iat: now, exp, session: sessionTag() }));
  const sig = b64u(crypto.createHmac('sha256', db.jwt_secret).update(head + '.' + body).digest());
  return { token: `${head}.${body}.${sig}`, expires_at: exp * 1000 };
}
function verifyJWT(h) {
  const m = /^Bearer (.+)$/.exec(h || '');
  if (!m) return false;
  const [head, body, sig] = m[1].split('.');
  if (!head || !body || !sig) return false;
  const want = Buffer.from(b64u(crypto.createHmac('sha256', db.jwt_secret).update(head + '.' + body).digest()));
  const got = Buffer.from(sig);
  if (want.length !== got.length || !crypto.timingSafeEqual(want, got)) return false;
  try { const p = JSON.parse(Buffer.from(body, 'base64url')); return p.sub === 'owner' && p.exp * 1000 > Date.now() && typeof p.session === 'string' && p.session === sessionTag(); } catch { return false; }
}

/* ---------------- 同步校验 ---------------- */
function validate(t, r, now) {
  if (!r || typeof r !== 'object') return 'invalid';
  if (typeof r.id !== 'string' || !/^[A-Za-z0-9-]{1,64}$/.test(r.id)) return 'invalid';
  if (!isInt(r.updated_at) || r.updated_at > now + DAY) return 'invalid';
  if (COLS[t].includes('deleted') && r.deleted !== 0 && r.deleted !== 1) return 'invalid';
  switch (t) {
    case 'categories':
      if (!str(r.name, 1, 20) || !isInt(r.sort_order)) return 'invalid';
      break;
    case 'task_templates':
      if (!str(r.title, 1, 40) || !isInt(r.target_minutes) || r.target_minutes < 1 || r.target_minutes > 1440) return 'invalid';
      if (!isInt(r.priority) || r.priority < 1 || r.priority > 4 || !isInt(r.created_at)) return 'invalid';
      if (!(r.category === null || str(r.category, 1, 20))) return 'invalid';
      if (!(r.note === null || str(r.note, 0, 500))) return 'invalid';
      break;
    case 'cycle_config':
      if (r.id !== 'default' || !isInt(r.cycle_length) || r.cycle_length < 1 || r.cycle_length > 60 || !isDate(r.start_date)) return 'invalid';
      break;
    case 'cycle_days':
      if (r.cycle_config_id !== 'default' || !isInt(r.day_index) || r.day_index < 0 || r.day_index > 59 || !str(r.name, 0, 12)) return 'invalid';
      break;
    case 'cycle_day_tasks':
      if (r.cycle_config_id !== 'default' || !isInt(r.day_index) || r.day_index < 0 || r.day_index > 59) return 'invalid';
      if (!isInt(r.sort_order) || !str(r.task_template_id, 1, 64)) return 'invalid';
      break;
    case 'daily_records':
      if (!isDate(r.date) || !str(r.task_template_id, 1, 64)) return 'invalid';
      if (!isInt(r.target_minutes_snapshot) || r.target_minutes_snapshot < 1 || r.target_minutes_snapshot > 1440) return 'invalid';
      if (!isInt(r.completed_minutes)) return 'invalid';
      if (now - dayStart(r.date) > LOCK_MS) return 'locked';
      if (r.completed_minutes < 0 || r.completed_minutes > r.target_minutes_snapshot * 10) return 'out_of_range';
      break;
  }
  return null;
}

function naturalConflict(t, r) {
  const f = NATKEY[t];
  if (!f) return false;
  const k = f(r);
  return Object.values(db.tables[t]).some((x) => x.id !== r.id && f(x) === k);
}

function handleSync(body) {
  const now = Date.now();
  const results = [];
  const forced = [];
  for (const ch of body.changes) {
    const t = ch?.table;
    const r = ch?.row;
    const id = typeof r?.id === 'string' ? r.id : null;
    if (!COLS[t]) { results.push({ table: t ?? null, id, status: 'rejected', reason: 'invalid' }); continue; }
    const reason = validate(t, r, now) || (naturalConflict(t, r) ? 'invalid' : null);
    if (reason) { results.push({ table: t, id, status: 'rejected', reason }); if (id) forced.push([t, id]); continue; }
    const ex = db.tables[t][r.id];
    if (ex && ex.updated_at >= r.updated_at) { results.push({ table: t, id, status: 'ignored', reason: null }); forced.push([t, id]); continue; }
    const row = Object.fromEntries(COLS[t].map((c) => [c, r[c] ?? null]));
    if (t === 'daily_records') row.locked = 0;
    row.server_seq = ++db.seq;
    db.tables[t][r.id] = row;
    results.push({ table: t, id, status: 'applied', reason: null });
  }
  if (body.changes.length) save();

  const newer = [];
  for (const t of TABLES) for (const row of Object.values(db.tables[t])) if (row.server_seq > body.cursor) newer.push({ table: t, row });
  newer.sort((a, b) => a.row.server_seq - b.row.server_seq);
  const page = newer.slice(0, PAGE);
  const inPage = new Set(page.map((x) => x.table + ':' + x.row.id));
  for (const [t, id] of forced) {
    const row = db.tables[t][id];
    if (row && !inPage.has(t + ':' + id)) { page.push({ table: t, row }); inPage.add(t + ':' + id); }
  }
  const cursor = newer.length ? newer[Math.min(PAGE, newer.length) - 1].row.server_seq : body.cursor;
  return { results, server_changes: page, cursor, has_more: newer.length > PAGE, generation: db.generation, server_time: now };
}

/* ---------------- API 路由 ---------------- */
async function handleApi(req, res, url) {
  const p = url.pathname;
  let body = null;
  if (req.method === 'POST') {
    try { body = await readJSON(req); } catch { return fail(res, 400, 'bad_request', '请求体不是合法 JSON'); }
  }

  if (p === '/api/health' && req.method === 'GET') return send(res, 200, { ok: true, time: Date.now() });

  if (p === '/api/auth/status' && req.method === 'GET') {
    return send(res, 200, { initialized: !!db.auth, setup_code_required: !!SETUP_CODE });
  }

  if (p === '/api/auth/setup' && req.method === 'POST') {
    if (db.auth) return fail(res, 409, 'already_initialized', '已设置账号和密码');
    if (SETUP_CODE && body?.setup_code !== SETUP_CODE) return fail(res, 403, 'invalid_setup_code', '初始化口令错误');
    const username = readUsername(body?.username);
    if (!username) return fail(res, 400, 'bad_request', '账号须为 1–64 个字符，不含控制字符');
    const pw = body?.password;
    if (typeof pw !== 'string') return fail(res, 400, 'bad_request', '缺少 password');
    if (pw.length < 8 || pw.length > 128) return fail(res, 400, 'weak_password', '密码需要 8–128 位');
    db.auth = { username, password_hash: hashPassword(pw), created_at: Date.now() };
    save();
    return send(res, 201, signJWT());
  }

  if (p === '/api/auth/login' && req.method === 'POST') {
    if (!db.auth) return fail(res, 409, 'not_initialized', '尚未设置账号和密码');
    const now = Date.now();
    const address = req.socket.remoteAddress ?? 'unavailable';
    const source = crypto.createHash('sha256').update(address).digest('hex');
    const login = db.login_by_source[source] ?? { fails: [], locked_until: 0 };
    if (login.locked_until > now) {
      const retryAfter = Math.ceil((login.locked_until - now) / 1000);
      return send(res, 429, { error: { code: 'too_many_attempts', message: '尝试次数过多', retry_after: retryAfter } },
        { 'Retry-After': String(retryAfter) });
    }
    const username = readUsername(body?.username);
    if (!username) return fail(res, 400, 'bad_request', '账号须为 1–64 个字符，不含控制字符');
    const pw = body?.password;
    if (typeof pw !== 'string') return fail(res, 400, 'bad_request', '缺少 password');
    const correctPassword = pw.length <= 128 && checkPassword(pw, db.auth.password_hash);
    if (!correctPassword || (db.auth.username != null && db.auth.username !== username)) {
      login.fails = login.fails.filter((t) => now - t < 15 * 60e3).concat(now);
      if (login.fails.length >= 5) { login.locked_until = now + 15 * 60e3; login.fails = []; }
      db.login_by_source[source] = login;
      save();
      return fail(res, 401, 'invalid_password', '账号或密码错误');
    }
    db.auth.username ??= username;
    delete db.login_by_source[source];
    save();
    return send(res, 200, signJWT());
  }

  if (p === '/api/sync' && req.method === 'POST') {
    if (!verifyJWT(req.headers.authorization)) return fail(res, 401, 'unauthorized', '未登录或登录已过期');
    if (!body || !isInt(body.cursor) || body.cursor < 0 || !Array.isArray(body.changes) || body.changes.length > MAX_CHANGES) {
      return fail(res, 400, 'bad_request', '请求格式错误');
    }
    if (body.generation !== db.generation) {
      return fail(res, 409, 'sync_reset_required', '需要重新全量同步', { generation: db.generation });
    }
    return send(res, 200, handleSync(body));
  }

  return fail(res, 404, 'not_found', '接口不存在');
}

async function proxyApi(req, res, url) {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  const headers = { ...req.headers };
  delete headers.host;
  delete headers['content-length'];
  try {
    const r = await fetch(PROXY.replace(/\/$/, '') + url.pathname + url.search, {
      method: req.method, headers, body: chunks.length ? Buffer.concat(chunks) : undefined,
    });
    const buf = Buffer.from(await r.arrayBuffer());
    res.writeHead(r.status, { 'Content-Type': r.headers.get('content-type') || 'application/json', 'Cache-Control': 'no-store' });
    res.end(buf);
  } catch (e) {
    fail(res, 502, 'proxy_error', '无法连接后端：' + e.message);
  }
}

/* ---------------- 静态文件 ---------------- */
const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8', '.svg': 'image/svg+xml',
  '.png': 'image/png', '.ico': 'image/x-icon', '.webmanifest': 'application/manifest+json', '.txt': 'text/plain; charset=utf-8',
};
async function serveStatic(req, res, url) {
  let p = decodeURIComponent(url.pathname);
  if (p.endsWith('/')) p += 'index.html';
  let file = path.resolve(ROOT, '.' + p);
  if (!file.startsWith(ROOT)) { res.writeHead(403); return res.end(); }
  let data;
  try { data = await readFile(file); } catch {
    if (path.extname(p)) { res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }); return res.end('Not found'); }
    file = path.join(ROOT, 'index.html');
    data = await readFile(file);
  }
  res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
  res.end(req.method === 'HEAD' ? undefined : data);
}

/* ---------------- 启动 ---------------- */
const server = http.createServer(async (req, res) => {
  const t0 = Date.now();
  const url = new URL(req.url, 'http://x');
  try {
    if (url.pathname.startsWith('/api/')) await (PROXY ? proxyApi(req, res, url) : handleApi(req, res, url));
    else await serveStatic(req, res, url);
  } catch (e) {
    console.error(e);
    if (!res.headersSent) fail(res, 500, 'internal', '服务器内部错误');
  }
  if (url.pathname.startsWith('/api/')) console.log(`${req.method} ${url.pathname} ${res.statusCode} ${Date.now() - t0}ms`);
});

server.listen(PORT, HOST, () => {
  console.log(`前端: http://${HOST === '0.0.0.0' ? '127.0.0.1' : HOST}:${PORT}`);
  console.log(PROXY ? `API 转发到: ${PROXY}` : `API: 内存模拟（数据文件 ${DB_FILE}）`);
  if (HOST === '0.0.0.0') {
    for (const list of Object.values(os.networkInterfaces())) for (const a of list || []) {
      if (a.family === 'IPv4' && !a.internal) console.log(`局域网: http://${a.address}:${PORT}（非 HTTPS，Service Worker 不可用）`);
    }
  }
});
