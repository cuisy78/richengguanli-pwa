import { uuid4 } from './uuid.js';

// IndexedDB 是持久状态；内存镜像供界面同步读取。
export const TABLES = ['categories', 'task_templates', 'cycle_config', 'cycle_days', 'cycle_day_tasks', 'daily_records'];
const DB_NAME = 'schedule';
const DB_VER = 2;
const SYNC_STORES = [...TABLES, 'outbox', 'meta'];
const ALL_STORES = [...SYNC_STORES, 'recovery'];
const ORDER = Object.fromEntries(TABLES.map((table, index) => [table, index]));

export const S = Object.fromEntries(TABLES.map((table) => [table, new Map()]));
export const outbox = new Map();
export const meta = { generation: null, cursor: 0, lastSyncAt: 0, synced: false };
export const bus = new EventTarget();
let idb;
let channel;

const keyOf = (table, id) => table + ':' + id;
const read = (request) => new Promise((resolve, reject) => {
  request.onsuccess = () => resolve(request.result);
  request.onerror = () => reject(request.error);
});
const done = (tx) => new Promise((resolve, reject) => {
  tx.oncomplete = () => resolve();
  tx.onabort = tx.onerror = () => reject(tx.error ?? new Error('本地保存失败'));
});

// 将依赖读取结果的写入放在 IndexedDB 成功回调内，保证事务仍处于活动状态。
function onRead(requests, callback) {
  if (!requests.length) return callback([]);
  const values = new Array(requests.length);
  let waiting = requests.length;
  requests.forEach((request, index) => {
    request.onsuccess = () => {
      values[index] = request.result;
      if (--waiting === 0) callback(values);
    };
  });
}

function writeMeta(store, values) {
  for (const [k, v] of Object.entries(values)) store.put({ k, v });
}

function emitChange(dirty, keys) {
  bus.dispatchEvent(new CustomEvent('change', { detail: { dirty } }));
  if (keys) channel?.postMessage(keys);
}

function updateMirror({ table, id, key, row, queued }) {
  if (row) S[table].set(id, row); else S[table].delete(id);
  if (queued) outbox.set(key, queued); else outbox.delete(key);
}

function applyMetadata(rows, recoveryCount) {
  Object.assign(meta, { generation: null, cursor: 0, lastSyncAt: 0, synced: false }, Object.fromEntries(
    rows.map(({ k, v }) => [k, v]),
  ), { recoveryCount });
}

export async function refreshDB() {
  const tx = idb.transaction(ALL_STORES);
  const all = await Promise.all([
    ...SYNC_STORES.map((name) => read(tx.objectStore(name).getAll())),
    read(tx.objectStore('recovery').count()),
  ]);
  TABLES.forEach((table, index) => {
    S[table].clear();
    for (const row of all[index]) S[table].set(row.id, row);
  });
  outbox.clear();
  for (const entry of all[TABLES.length]) outbox.set(entry.key, entry);
  applyMetadata(all[TABLES.length + 1], all[TABLES.length + 2]);
  emitChange(false);
}

async function refreshChanged(keys) {
  const tx = idb.transaction(ALL_STORES);
  const pending = tx.objectStore('outbox');
  const entries = keys.flatMap((key) => {
    if (typeof key !== 'string') return [];
    const split = key.indexOf(':');
    const table = key.slice(0, split);
    const id = key.slice(split + 1);
    return split > 0 && id && Object.hasOwn(S, table) ? [{ table, id, key }] : [];
  });
  const [metadata, count, ...patches] = await Promise.all([
    read(tx.objectStore('meta').getAll()),
    read(tx.objectStore('recovery').count()),
    ...entries.map(async (entry) => {
      const [row, queued] = await Promise.all([
        read(tx.objectStore(entry.table).get(entry.id)),
        read(pending.get(entry.key)),
      ]);
      return { ...entry, row, queued };
    }),
  ]);
  const generation = metadata.find(({ k }) => k === 'generation')?.v ?? null;
  if (generation !== meta.generation) return refreshDB();
  for (const patch of patches) updateMirror(patch);
  applyMetadata(metadata, count);
  emitChange(false);
}

function listenForChanges() {
  if (typeof BroadcastChannel === 'undefined') return;
  channel = new BroadcastChannel('schedule-database');
  const keys = new Set();
  let scheduled = false;
  channel.onmessage = ({ data }) => {
    if (!Array.isArray(data)) return;
    for (const key of data) keys.add(key);
    if (scheduled) return;
    scheduled = true;
    setTimeout(() => {
      const batch = [...keys];
      keys.clear();
      scheduled = false;
      refreshChanged(batch).catch((error) => console.error('本地数据更新失败', error));
    }, 0);
  };
}

export async function openDB() {
  idb = await new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, DB_VER);
    request.onupgradeneeded = ({ oldVersion }) => {
      const database = request.result;
      if (oldVersion === 0) {
        for (const table of TABLES) database.createObjectStore(table, { keyPath: 'id' });
        database.createObjectStore('outbox', { keyPath: 'key' });
        const metadata = database.createObjectStore('meta', { keyPath: 'k' });
        // 已存在的 v1 客户端没有标识记录。空标识仅表示本机是新安装。
        metadata.put({ k: 'generation', v: null });
      }
      database.createObjectStore('recovery', { keyPath: 'id' });
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
    request.onblocked = () => reject(new Error('IndexedDB 被其他标签页占用，请关闭后重试'));
  });
  idb.onversionchange = () => { idb.close(); location.reload(); };
  await refreshDB();
  listenForChanges();
}

function archive(store, generation, changes) {
  if (!changes.length) return 0;
  store.put({ id: uuid4(), archived_at: Date.now(), generation, changes });
  return 1;
}

export function readRecovery() {
  return read(idb.transaction('recovery').objectStore('recovery').getAll());
}

// 把数据和它本次编辑的唯一标记一同提交，再更新内存镜像。
export async function write(items) {
  if (!items.length) return;
  const expectedGeneration = meta.generation;
  const tx = idb.transaction(ALL_STORES, 'readwrite');
  const finished = done(tx);
  const metadata = tx.objectStore('meta');
  const pending = tx.objectStore('outbox');
  const committed = [];
  let moved = false;
  onRead([metadata.get('generation'), ...items.map(({ table, row }) => tx.objectStore(table).get(row.id))],
    ([generation, ...prior]) => {
      if ((generation?.v ?? null) !== expectedGeneration) {
        moved = true;
        archive(tx.objectStore('recovery'), expectedGeneration, items);
        return;
      }
      items.forEach(({ table, row }, index) => {
        const old = prior[index];
        const updated = old && old.updated_at >= row.updated_at ? { ...row, updated_at: old.updated_at + 1 } : row;
        const entry = { key: keyOf(table, row.id), table, id: row.id, revision: uuid4() };
        tx.objectStore(table).put(updated);
        pending.put(entry);
        committed.push({ table, id: row.id, key: entry.key, row: updated, queued: entry });
      });
    });
  await finished;
  if (moved) {
    await refreshDB();
    channel?.postMessage([]);
    return;
  }
  for (const patch of committed) updateMirror(patch);
  emitChange(true, committed.map(({ key }) => key));
}

// 取同一个只读事务内的编辑标记和对应记录。
export async function syncBatch(limit) {
  const tx = idb.transaction(SYNC_STORES);
  const finished = done(tx);
  const metadata = tx.objectStore('meta');
  let batch;
  onRead([metadata.get('generation'), metadata.get('cursor'), tx.objectStore('outbox').getAll()],
    ([generation, cursor, outboxEntries]) => {
      const entries = outboxEntries.sort((a, b) => ORDER[a.table] - ORDER[b.table]).slice(0, limit);
      onRead(entries.map(({ table, id }) => tx.objectStore(table).get(id)), (rows) => {
        const sent = [], missing = [], changes = [];
        entries.forEach((entry, index) => {
          if (!rows[index]) { missing.push(entry); return; }
          const { server_seq, ...row } = rows[index];
          sent.push(entry);
          changes.push({ table: entry.table, row });
        });
        batch = { generation: generation?.v ?? null, cursor: cursor?.v ?? 0, sent, missing, changes };
      });
    });
  await finished;
  return batch;
}

export async function resetSync(expected, generation) {
  const tx = idb.transaction(ALL_STORES, 'readwrite');
  const finished = done(tx);
  const metadata = tx.objectStore('meta');
  const pending = tx.objectStore('outbox');
  let archived = 0;
  let reset = false;
  onRead([metadata.get('generation'), pending.getAll()], ([current, entries]) => {
    if ((current?.v ?? null) !== expected) return;
    reset = true;
    const commit = () => {
      writeMeta(metadata, { generation, cursor: 0, synced: false, lastSyncAt: 0 });
    };
    if (current?.v === null) {
      // 新安装在首次同步前产生的本地修改可以在确认标识后上传。
      commit();
      return;
    }
    onRead(entries.map(({ table, id }) => tx.objectStore(table).get(id)), (rows) => {
      const changes = entries.flatMap(({ table }, index) => rows[index] ? [{ table, row: rows[index] }] : []);
      archived = archive(tx.objectStore('recovery'), expected, changes);
      for (const table of TABLES) tx.objectStore(table).clear();
      pending.clear();
      commit();
    });
  });
  await finished;
  await refreshDB();
  if (reset) channel?.postMessage([]);
  return archived;
}

// 在一个事务中确认指定编辑、合并回包和推进游标。其他编辑仍留在待推送队列。
export async function applySync(batch, response) {
  const incoming = new Map();
  for (const { table, row } of response.server_changes) {
    if (Object.hasOwn(S, table) && row?.id) incoming.set(keyOf(table, row.id), { table, id: row.id, row });
  }
  const ack = new Map(batch.missing.map((entry) => [entry.key, { entry, status: 'missing' }]));
  batch.sent.forEach((entry, index) => {
    const status = response.results[index]?.status;
    if (status === 'applied' || status === 'ignored' || status === 'rejected') ack.set(entry.key, { entry, status });
  });
  const keys = new Set([...incoming.keys(), ...ack.keys()]);
  const tx = idb.transaction(SYNC_STORES, 'readwrite');
  const finished = done(tx);
  const metadata = tx.objectStore('meta');
  const pending = tx.objectStore('outbox');
  const mirror = [];
  let nextMeta, total = 0, rejected = 0;
  const changed = new Set();
  onRead([metadata.get('generation'), metadata.get('cursor')], ([clock, priorCursor]) => {
    if ((clock?.v ?? null) !== batch.generation) return;
    let waiting = keys.size;
    function complete() {
      onRead([pending.count()], ([count]) => {
        total = count;
        nextMeta = { cursor: Math.max(priorCursor?.v ?? 0, response.cursor) };
        if (!response.has_more && !count) Object.assign(nextMeta, { synced: true, lastSyncAt: Date.now() });
        writeMeta(metadata, nextMeta);
      });
    }
    if (!waiting) return complete();
    for (const key of keys) {
      const reply = incoming.get(key);
      const sent = ack.get(key);
      const { table, id } = reply ?? sent.entry;
      const store = tx.objectStore(table);
      onRead([store.get(id), pending.get(key)], ([local, queued]) => {
        const confirmed = sent && queued && sent.entry.revision === queued.revision
          && (sent.status !== 'missing' || !local);
        if (confirmed) {
          pending.delete(key);
          changed.add(key);
        }
        let row = local;
        if (!queued || confirmed) {
          if (confirmed && sent.status === 'rejected') {
            rejected++;
            if (!reply) { store.delete(id); row = undefined; }
          }
          if (reply && (reply.row.server_seq ?? 0) >= (local?.server_seq ?? 0)) {
            row = reply.row;
            store.put(row);
            changed.add(key);
          }
        }
        mirror.push({ table, id, key, row, queued: confirmed ? null : queued });
        if (--waiting === 0) complete();
      });
    }
  });
  await finished;
  if (!nextMeta) return { stale: true };
  for (const patch of mirror) updateMirror(patch);
  Object.assign(meta, nextMeta);
  if (mirror.length) emitChange(false, changed.size ? [...changed] : undefined);
  return { stale: false, pending: total, rejected };
}
