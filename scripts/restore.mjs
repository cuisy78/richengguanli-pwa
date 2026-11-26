#!/usr/bin/env node
import { createDecipheriv, pbkdf2Sync } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { stdin, stderr } from 'node:process';
import { createInterface } from 'node:readline/promises';
import { Writable } from 'node:stream';
import { gunzipSync } from 'node:zlib';
import { BACKUP_COLUMNS } from '../workers/src/tables.mjs';

const MAGIC = Buffer.from('SCHBK1');
const SALT_END = MAGIC.length + 16;
const IV_END = SALT_END + 12;
const TAG_LENGTH = 16;
const ITERATIONS = 100_000;
const USAGE = '用法 node scripts/restore.mjs <备份.json.gz.enc> [restore.sql] [--key-file <密钥文件>]';

async function readPassword() {
  if (process.env.BACKUP_PASSWORD) return process.env.BACKUP_PASSWORD;
  if (!stdin.isTTY) throw new Error('请在终端输入密码，或设置 BACKUP_PASSWORD 环境变量');
  stderr.write('备份密码（输入不回显） ');
  const muted = new Writable({ write(_chunk, _encoding, next) { next(); } });
  const prompt = createInterface({ input: stdin, output: muted, terminal: true });
  const abort = new AbortController();
  prompt.once('SIGINT', () => abort.abort());
  try {
    return await prompt.question('', { signal: abort.signal });
  } finally {
    prompt.close();
    stderr.write('\n');
  }
}

async function readKeyFile(path) {
  const file = await readFile(path, 'utf8');
  const key = file.replace(/^\uFEFF/, '').replace(/\r?\n$/, '');
  if (!key || /[\r\n\u0000]/.test(key)) throw new Error('密钥文件须为单行 UTF-8 文本');
  return key;
}

function decrypt(file, password) {
  if (file.length <= IV_END + TAG_LENGTH || !file.subarray(0, MAGIC.length).equals(MAGIC)) {
    throw new Error('文件不是 SCHBK1 备份');
  }
  const salt = file.subarray(MAGIC.length, SALT_END);
  const iv = file.subarray(SALT_END, IV_END);
  const key = pbkdf2Sync(password, salt, ITERATIONS, 32, 'sha256');
  const decipher = createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(file.subarray(-TAG_LENGTH));
  try {
    return Buffer.concat([decipher.update(file.subarray(IV_END, -TAG_LENGTH)), decipher.final()]);
  } catch {
    throw new Error('解密失败，备份密码错误或文件已损坏');
  }
}

function sqlValue(value) {
  if (value === null) return 'NULL';
  if (Number.isSafeInteger(value)) return String(value);
  if (typeof value === 'string') {
    if (value.includes('\0')) return "CAST(X'" + Buffer.from(value).toString('hex') + "' AS TEXT)";
    return "'" + value.replaceAll("'", "''") + "'";
  }
  throw new Error('备份包含不支持的字段值');
}

function toSql(data) {
  const tables = data?.tables;
  const names = Object.keys(BACKUP_COLUMNS);
  const legacy = data?.version === 1 || data?.version === 2;
  const expected = legacy ? names.filter((name) => name !== 'auth_login_attempts') : names;
  if ((!legacy && data?.version !== 3) || !Number.isSafeInteger(data?.exported_at)
    || !tables || typeof tables !== 'object' || Object.keys(tables).length !== expected.length
    || expected.some((name) => !Array.isArray(tables[name]))) {
    throw new Error('备份版本或表结构不受支持');
  }

  const sequence = tables.sync_sequence;
  if (sequence.length !== 1 || sequence[0]?.id !== 1
    || !Number.isSafeInteger(sequence[0].last_seq) || sequence[0].last_seq < 0) {
    throw new Error('备份缺少有效的同步序号');
  }

  const statements = ['-- schedule-pwa backup v' + data.version + ', exported_at=' + data.exported_at];
  for (const name of [...names].reverse()) statements.push('DELETE FROM ' + name + ';');
  for (const name of names) {
    const columns = BACKUP_COLUMNS[name];
    let storedColumns = columns;
    if (legacy && name === 'owner_auth') {
      storedColumns = [
        ...columns.filter((column) => data.version !== 1 || column !== 'username'),
        'login_failures', 'locked_until',
      ];
    }
    if (legacy && name === 'sync_sequence') storedColumns = ['id', 'last_seq'];
    const insert = 'INSERT INTO ' + name + ' (' + columns.join(', ') + ') VALUES (';
    for (const row of tables[name] ?? []) {
      if (!row || typeof row !== 'object' || Object.keys(row).length !== storedColumns.length
        || storedColumns.some((column) => !Object.hasOwn(row, column))) {
        throw new Error('备份记录不符合表结构 ' + name);
      }
      // 每次执行恢复 SQL 时生成标识。重复执行同一份 SQL 也会使旧客户端重新握手。
      const values = columns.map((column) =>
        name === 'sync_sequence' && column === 'generation'
          ? 'lower(hex(randomblob(16)))'
          : sqlValue(row[column] ?? null),
      );
      statements.push(insert + values.join(', ') + ');');
    }
  }
  return statements.join('\n') + '\n';
}

async function main() {
  const args = process.argv.slice(2);
  if (args.length === 1 && args[0] === '--help') {
    console.log(USAGE);
    return;
  }
  const keyIndex = args.indexOf('--key-file');
  let keyPath;
  if (keyIndex >= 0) {
    [, keyPath] = args.splice(keyIndex, 2);
    if (!keyPath || keyPath.startsWith('--')) throw new Error(USAGE);
  }
  if (args.length < 1 || args.length > 2 || args.some((arg) => arg.startsWith('--'))) {
    throw new Error(USAGE);
  }

  const [source, output = 'restore.sql'] = args;
  const encrypted = await readFile(source);
  const password = keyPath ? await readKeyFile(keyPath) : await readPassword();
  if (!password) throw new Error('备份密码不能为空');
  const compressed = decrypt(encrypted, password);
  const data = JSON.parse(gunzipSync(compressed).toString('utf8'));
  const sql = toSql(data);
  await writeFile(output, sql, { flag: 'wx', mode: 0o600 });
  console.log('已生成 ' + output);
}

try {
  await main();
} catch (error) {
  console.error(error.code === 'EEXIST' ? '输出文件已存在，请指定新的 SQL 文件名' : error.message);
  process.exitCode = 1;
}
