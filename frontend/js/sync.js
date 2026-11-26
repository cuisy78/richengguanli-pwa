import { meta, outbox, syncBatch, applySync, resetSync, refreshDB } from './db.js';
import { api, auth } from './api.js';

export const syncState = { status: 'idle', error: null };
const BATCH = 500;
const GENERATION = /^[0-9a-f]{32}$/;
let running = null;
let again = false;
let timer;
let retryTimer;

function setStatus(status, error = null) {
  syncState.status = status;
  syncState.error = error;
  window.dispatchEvent(new Event('sync:state'));
}

export const pendingCount = () => outbox.size;

export function scheduleSync(delay = 800) {
  clearTimeout(timer);
  timer = setTimeout(syncNow, delay);
}

export function syncNow() {
  clearTimeout(timer);
  clearTimeout(retryTimer);
  if (running) { again = true; return running; }
  running = (async () => {
    try { do { again = false; await once(); } while (again); }
    finally { running = null; }
  })();
  return running;
}

function validResponse(batch, response) {
  return response?.generation === batch.generation && Array.isArray(response?.results)
    && response.results.length === batch.sent.length && Array.isArray(response.server_changes)
    && Number.isSafeInteger(response.cursor)
    && response.cursor >= batch.cursor && typeof response.has_more === 'boolean';
}

async function once() {
  if (!navigator.onLine) return setStatus('offline');
  if (!auth.token) return setStatus('unauth');
  setStatus('syncing');
  let rejected = 0;
  let archived = 0;
  try {
    for (let round = 0; round < 100; round++) {
      const batch = await syncBatch(BATCH);
      if (batch.generation !== meta.generation) await refreshDB();
      let response;
      try {
        const { cursor, generation, changes } = batch;
        const body = generation ? { cursor, generation, changes } : { cursor: 0, generation: null, changes: [] };
        response = await api('/api/sync', { method: 'POST', body });
      } catch (error) {
        const generation = error.body?.error?.generation;
        if (error.status !== 409 || error.code !== 'sync_reset_required'
          || typeof generation !== 'string' || !GENERATION.test(generation) || generation === batch.generation) throw error;
        archived += await resetSync(batch.generation, generation);
        continue;
      }
      if (!validResponse(batch, response)) throw new Error('服务端返回的同步状态无效');
      const result = await applySync(batch, response);
      if (result.stale) { await refreshDB(); continue; }
      rejected += result.rejected;
      if (!response.has_more && !result.pending) {
        setStatus('ok');
        return;
      }
    }
    throw new Error('同步未完成，将自动重试');
  } catch (error) {
    if (error.status === 401) return setStatus('unauth', error);
    setStatus(error.status === 0 ? 'offline' : 'error', error);
    retryTimer = setTimeout(syncNow, 30e3);
  } finally {
    if (rejected) window.dispatchEvent(new CustomEvent('sync:rejected', { detail: { count: rejected } }));
    if (archived) window.dispatchEvent(new Event('sync:archived'));
  }
}
