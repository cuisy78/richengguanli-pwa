import { base64url, fromBase64url, utf8 } from './crypto';
import { apiError, isObject } from './http';
import { DAY_MS } from './time';

const JWT_TTL_SECONDS = 30 * DAY_MS / 1000;
const JWT_HEADER = base64url(utf8.encode(JSON.stringify({ alg: 'HS256', typ: 'JWT' })));

const READ_CLOCK = `
  SELECT sync_sequence.generation, sync_sequence.last_seq, owner_auth.password_hash
  FROM sync_sequence LEFT JOIN owner_auth ON owner_auth.id = sync_sequence.id
  WHERE sync_sequence.id = 1
`;

export interface AuthClock {
  generation: string;
  last_seq: number;
  password_hash: string | null;
}

export type ActiveSession = AuthClock & { password_hash: string };

export function prepareAuthClock(db: D1Database) {
  return db.prepare(READ_CLOCK);
}

export function jwtKey(secret: string | undefined) {
  if (!secret || secret.length < 32) throw new Error('JWT_SECRET must contain at least 32 characters');
  return crypto.subtle.importKey('raw', utf8.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify']);
}

async function sessionTag(key: CryptoKey, session: ActiveSession) {
  // 该标签随重置密码或恢复库变更。令牌只包含标签，不携带密码哈希。
  const signed = await crypto.subtle.sign('HMAC', key, utf8.encode('session:' + session.generation + ':' + session.password_hash));
  return base64url(new Uint8Array(signed));
}

export async function signToken(key: CryptoKey, session: ActiveSession) {
  const iat = Math.floor(Date.now() / 1000);
  const exp = iat + JWT_TTL_SECONDS;
  const claims = { sub: 'owner', iat, exp, session: await sessionTag(key, session) };
  const message = JWT_HEADER + '.' + base64url(utf8.encode(JSON.stringify(claims)));
  const signature = await crypto.subtle.sign('HMAC', key, utf8.encode(message));
  return { token: message + '.' + base64url(new Uint8Array(signature)), expires_at: exp * 1000 };
}

export async function authenticate(request: Request, db: D1Database, secret: string | undefined): Promise<ActiveSession | null> {
  const match = /^Bearer ([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]+)$/i.exec(request.headers.get('Authorization') ?? '');
  if (!match) return null;

  const [, header, payload, signature] = match;
  if (header !== JWT_HEADER) return null;
  const key = await jwtKey(secret);
  let claims: unknown;
  try {
    if (!await crypto.subtle.verify('HMAC', key, fromBase64url(signature), utf8.encode(header + '.' + payload))) return null;
    claims = JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(fromBase64url(payload)));
  } catch {
    return null;
  }
  if (!isObject(claims) || claims.sub !== 'owner' || typeof claims.exp !== 'number'
    || !Number.isSafeInteger(claims.exp) || claims.exp <= Math.floor(Date.now() / 1000)
    || typeof claims.session !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(claims.session)) return null;

  const clock = await prepareAuthClock(db).first<AuthClock>();
  if (!clock?.password_hash) return null;
  const active = { ...clock, password_hash: clock.password_hash };
  const wanted = await sessionTag(key, active);
  return crypto.subtle.timingSafeEqual(utf8.encode(claims.session), utf8.encode(wanted)) ? active : null;
}

export function unauthorized() {
  return apiError(401, 'unauthorized', '未登录或登录已过期');
}
