import { base64, base64url, derivePasswordBits, fromBase64, utf8 } from './crypto';
import type { Env } from './db';
import { apiError, badRequest, isObject, json } from './http';
import { jwtKey, prepareAuthClock, signToken, type AuthClock } from './session';

const PBKDF2_ITERATIONS = 100_000;
const LOGIN_WINDOW_MS = 15 * 60_000;
const MAX_FAILURES = 5;
const AUTH_ID = 1;

interface Owner {
  username: string | null;
  password_hash: string;
}

async function hashPassword(password: string) {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const hash = await derivePasswordBits(password, salt, PBKDF2_ITERATIONS);
  return ['pbkdf2', PBKDF2_ITERATIONS, base64(salt), base64(new Uint8Array(hash))].join('$');
}

async function checkPassword(password: string, stored: string) {
  const [algorithm, rounds, encodedSalt, encodedHash] = stored.split('$');
  const iterations = Number(rounds);
  if (algorithm !== 'pbkdf2' || !Number.isInteger(iterations) || iterations < 50_000 || iterations > 100_000) {
    throw new Error('Invalid stored password hash');
  }
  const salt = fromBase64(encodedSalt);
  const expected = fromBase64(encodedHash);
  if (salt.length !== 16 || expected.length !== 32) throw new Error('Invalid stored password hash');
  const actual = await derivePasswordBits(password, salt, iterations);
  return crypto.subtle.timingSafeEqual(actual, expected);
}

function getOwner(db: D1Database) {
  return db.prepare('SELECT username, password_hash FROM owner_auth WHERE id = ?').bind(AUTH_ID).first<Owner>();
}

export async function authStatus(env: Env) {
  const owner = await env.DB.prepare('SELECT 1 FROM owner_auth WHERE id = ?').bind(AUTH_ID).first();
  return json({ initialized: owner !== null, setup_code_required: true });
}

async function correctSetupCode(code: unknown, secret: string) {
  if (typeof code !== 'string') return false;
  const [actual, expected] = await Promise.all(
    [code, secret].map((value) => crypto.subtle.digest('SHA-256', utf8.encode(value))),
  );
  return crypto.subtle.timingSafeEqual(actual, expected);
}

function readUsername(value: unknown) {
  const username = typeof value === 'string' ? value.trim() : '';
  if (username.length < 1 || username.length > 64 || /[\u0000-\u001f\u007f]/.test(username)) return null;
  return username;
}

function alreadyInitialized() {
  return apiError(409, 'already_initialized', '已设置账号和密码');
}

export async function authSetup(env: Env, body: unknown) {
  const clock = await prepareAuthClock(env.DB).first<AuthClock>();
  if (!clock) throw new Error('Database schema has not been initialized');
  if (clock.password_hash) return alreadyInitialized();
  if (!env.SETUP_CODE) return apiError(503, 'setup_unavailable', '服务端尚未配置初始化口令');
  const fields = isObject(body) ? body : {};
  if (!await correctSetupCode(fields.setup_code, env.SETUP_CODE)) {
    return apiError(403, 'invalid_setup_code', '初始化口令错误');
  }
  const username = readUsername(fields.username);
  if (!username) return badRequest('账号须为 1–64 个字符，不含控制字符');
  const password = fields.password;
  if (typeof password !== 'string') return badRequest('缺少 password');
  if (password.length < 8 || password.length > 128) {
    return apiError(400, 'weak_password', '密码需要 8–128 位');
  }

  const key = await jwtKey(env.JWT_SECRET);
  const hash = await hashPassword(password);
  const token = await signToken(key, { ...clock, password_hash: hash });
  const inserted = await env.DB.prepare(`
    INSERT INTO owner_auth (id, username, password_hash, created_at)
    SELECT ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM sync_sequence WHERE id = 1 AND generation = ?)
    ON CONFLICT(id) DO NOTHING RETURNING id
  `).bind(AUTH_ID, username, hash, Date.now(), clock.generation).first();
  return inserted ? json(token, 201) : alreadyInitialized();
}

function tooManyAttempts(lockedUntil: number, now: number) {
  const retryAfter = Math.ceil((lockedUntil - now) / 1000);
  return json({
    error: { code: 'too_many_attempts', message: '尝试次数过多', retry_after: retryAfter },
  }, 429, { 'Retry-After': String(retryAfter) });
}

const GET_LOCK = 'SELECT locked_until FROM auth_login_attempts WHERE source_id = ?';

function ipv6Network(address: string) {
  try {
    const canonical = new URL('http://[' + address + ']/').hostname.slice(1, -1);
    if (canonical.startsWith('::ffff:') && canonical.split(':').length === 5) return canonical;
    const [left, right] = canonical.split('::');
    const start = left ? left.split(':') : [];
    const end = right ? right.split(':') : [];
    const groups = right === undefined ? start : [...start, ...Array(8 - start.length - end.length).fill('0'), ...end];
    return groups.slice(0, 4).join(':') + '::/64';
  } catch {
    return 'unavailable';
  }
}

async function sourceId(request: Request, secret: string | undefined) {
  let address = request.headers.get('CF-Connecting-IP') ?? 'unavailable';
  // Pseudo IPv4 Overwrite Headers 只在保留的 IPv4 范围内使用原始 IPv6。
  if (/^(24[0-9]|25[0-5])\./.test(address)) {
    const original = request.headers.get('CF-Connecting-IPv6');
    if (original?.includes(':')) address = original;
  }
  const group = address.includes(':') ? ipv6Network(address) : address;
  // 不保存原始地址。与 JWT 签名使用不同的消息前缀。
  const hash = await crypto.subtle.sign('HMAC', await jwtKey(secret), utf8.encode('login-source:' + group));
  return base64url(new Uint8Array(hash));
}

async function lockedUntil(db: D1Database, source: string) {
  return (await db.prepare(GET_LOCK).bind(source).first<number>('locked_until')) ?? 0;
}

const RECORD_FAILURE = `
  WITH recent AS (
    SELECT COUNT(*) AS count, json_group_array(attempt.value) AS stamps
    FROM auth_login_attempts, json_each(auth_login_attempts.failures) AS attempt
    WHERE source_id = ?1 AND attempt.value > ?2 - ?3
  )
  INSERT INTO auth_login_attempts (source_id, failures, locked_until, expires_at)
  SELECT ?1, json_array(?2), 0, ?2 + ?3
  WHERE EXISTS (SELECT 1 FROM owner_auth WHERE id = ?4 AND password_hash = ?5)
  ON CONFLICT(source_id) DO UPDATE SET
    failures = CASE WHEN (SELECT count FROM recent) + 1 >= ?6 THEN '[]'
                    ELSE json_insert((SELECT stamps FROM recent), '$[#]', ?2) END,
    locked_until = CASE WHEN (SELECT count FROM recent) + 1 >= ?6 THEN ?2 + ?3 ELSE 0 END,
    expires_at = ?2 + ?3
  WHERE auth_login_attempts.locked_until <= ?2
  RETURNING source_id
`;

function notInitialized() {
  return apiError(409, 'not_initialized', '尚未设置账号和密码');
}

function invalidCredentials() {
  return apiError(401, 'invalid_password', '账号或密码错误');
}

async function acceptLogin(env: Env, source: string, username: string, owner: Owner, now: number) {
  const [result] = await env.DB.batch([
    env.DB.prepare(`
      UPDATE owner_auth SET username = COALESCE(username, ?1)
      WHERE id = ?2 AND password_hash = ?3 AND (username IS NULL OR username = ?1)
        AND NOT EXISTS (SELECT 1 FROM auth_login_attempts WHERE source_id = ?4 AND locked_until > ?5)
      RETURNING id
    `).bind(username, AUTH_ID, owner.password_hash, source, now),
    env.DB.prepare(`
      DELETE FROM auth_login_attempts WHERE source_id = ?1 AND locked_until <= ?2
        AND EXISTS (SELECT 1 FROM owner_auth WHERE id = ?3 AND password_hash = ?4 AND username = ?5)
    `).bind(source, now, AUTH_ID, owner.password_hash, username),
  ]);
  return result.results.length > 0;
}

export async function authLogin(request: Request, env: Env, body: unknown) {
  const owner = await getOwner(env.DB);
  if (!owner) return notInitialized();
  const source = await sourceId(request, env.JWT_SECRET);
  const lock = await lockedUntil(env.DB, source);
  const now = Date.now();
  if (lock > now) return tooManyAttempts(lock, now);

  const fields = isObject(body) ? body : {};
  const username = readUsername(fields.username);
  if (!username) return badRequest('账号须为 1–64 个字符，不含控制字符');
  const password = fields.password;
  if (typeof password !== 'string') return badRequest('缺少 password');
  const correctPassword = password.length <= 128 && await checkPassword(password, owner.password_hash);
  const valid = correctPassword && (owner.username === null || owner.username === username);
  const finishedAt = Date.now();
  if (valid) {
    if (await acceptLogin(env, source, username, owner, finishedAt)) {
      const clock = await prepareAuthClock(env.DB).first<AuthClock>();
      if (clock?.password_hash === owner.password_hash) {
        const key = await jwtKey(env.JWT_SECRET);
        return json(await signToken(key, { ...clock, password_hash: owner.password_hash }));
      }
    }
  } else {
    const failure = await env.DB.prepare(RECORD_FAILURE)
      .bind(source, finishedAt, LOGIN_WINDOW_MS, AUTH_ID, owner.password_hash, MAX_FAILURES).first();
    if (failure) return invalidCredentials();
  }

  // 密码验证期间可能有同来源请求触发锁定，或管理员重置了账户。
  const [current, currentLock] = await Promise.all([getOwner(env.DB), lockedUntil(env.DB, source)]);
  if (!current) return notInitialized();
  const checkedAt = Date.now();
  if (currentLock > checkedAt) return tooManyAttempts(currentLock, checkedAt);
  return invalidCredentials();
}
