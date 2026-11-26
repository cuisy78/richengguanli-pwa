import { base64, derivePasswordBits, utf8 } from './crypto';
import type { Env } from './db';
import { BACKUP_COLUMNS } from './tables.mjs';
import { LOCK_MS, beijingDate } from './time';

const BACKUP_ITERATIONS = 100_000;
const MAGIC = utf8.encode('SCHBK1');
const BACKUP_TABLES = Object.keys(BACKUP_COLUMNS) as (keyof typeof BACKUP_COLUMNS)[];

async function snapshot(db: D1Database, now: number) {
  // 减 1 毫秒，让恰好 48 小时的记录保持可编辑。
  const lastLockedDate = beijingDate(now - LOCK_MS - 1);
  const [, , ...reads] = await db.batch([
    db.prepare('UPDATE daily_records SET locked = 1 WHERE date <= ? AND locked = 0').bind(lastLockedDate),
    db.prepare('DELETE FROM auth_login_attempts WHERE expires_at <= ?').bind(now),
    ...BACKUP_TABLES.map((table) => db.prepare('SELECT ' + BACKUP_COLUMNS[table].join(', ') + ' FROM ' + table)),
  ]);
  return {
    version: 3,
    exported_at: now,
    tables: Object.fromEntries(BACKUP_TABLES.map((table, index) => [table, reads[index].results])),
  };
}

async function encrypt(data: unknown, password: string) {
  const input = new Response(JSON.stringify(data));
  const gzip = input.body!.pipeThrough(new CompressionStream('gzip'));
  const compressed = await new Response(gzip).arrayBuffer();
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const bits = await derivePasswordBits(password, salt, BACKUP_ITERATIONS);
  const key = await crypto.subtle.importKey('raw', bits, 'AES-GCM', false, ['encrypt']);
  const ciphertext = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, tagLength: 128 }, key, compressed);

  const file = new Uint8Array(MAGIC.length + salt.length + iv.length + ciphertext.byteLength);
  file.set(MAGIC);
  file.set(salt, MAGIC.length);
  file.set(iv, MAGIC.length + salt.length);
  file.set(new Uint8Array(ciphertext), MAGIC.length + salt.length + iv.length);
  return file;
}

async function privateRepository(repo: string, token: string) {
  const url = 'https://api.github.com/repos/' + repo;
  const headers = {
    Accept: 'application/vnd.github+json',
    Authorization: 'Bearer ' + token,
    'Content-Type': 'application/json',
    'User-Agent': 'schedule-pwa-worker',
    'X-GitHub-Api-Version': '2022-11-28',
  };
  const response = await fetch(url, { headers, redirect: 'manual' });
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error('GitHub repository metadata GET failed: ' + response.status);
  }
  const metadata = await response.json<{ private?: boolean; visibility?: string }>();
  if (metadata.private !== true || metadata.visibility !== 'private') {
    throw new Error('The backup repository must be private');
  }
  return { url, headers };
}

async function saveToGithub(repository: { url: string; headers: HeadersInit }, date: string, file: Uint8Array) {
  const url = repository.url + '/contents/backups/' + date + '.json.gz.enc';
  const { headers } = repository;
  const existing = await fetch(url, { headers, redirect: 'manual' });
  const body: { message: string; content: string; sha?: string } = {
    message: 'backup: ' + date,
    content: base64(file),
  };
  if (existing.ok) {
    const entry = await existing.json<{ sha?: string }>();
    if (!entry.sha) throw new Error('GitHub Contents response has no file SHA');
    body.sha = entry.sha;
  } else {
    await existing.body?.cancel();
    if (existing.status !== 404) throw new Error('GitHub Contents GET failed: ' + existing.status);
  }

  const upload = await fetch(url, { method: 'PUT', headers, body: JSON.stringify(body), redirect: 'manual' });
  await upload.body?.cancel();
  if (!upload.ok) throw new Error('GitHub Contents PUT failed: ' + upload.status);
}

export async function runBackup(env: Env) {
  const now = Date.now();
  const data = await snapshot(env.DB, now);
  if (!env.BACKUP_PASSWORD || !env.GITHUB_TOKEN || !env.GITHUB_REPO
    || !/^[A-Za-z0-9-]+\/(?!\.{1,2}$)[A-Za-z0-9_.-]+$/.test(env.GITHUB_REPO)) {
    throw new Error('Set BACKUP_PASSWORD, GITHUB_TOKEN and GITHUB_REPO (owner/repo) to enable backup');
  }

  const repository = await privateRepository(env.GITHUB_REPO, env.GITHUB_TOKEN);
  const date = beijingDate(now);
  const file = await encrypt(data, env.BACKUP_PASSWORD);
  await saveToGithub(repository, date, file);
  console.log('Backup saved for ' + date);
}
