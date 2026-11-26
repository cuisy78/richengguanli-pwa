// 业务规则：读视图 + 所有写操作。写操作只改本地（并进 outbox），由同步引擎负责推送。
import { S, write } from './db.js';
import { uuid4, uuid5 } from './uuid.js';
import { CFG_ID, LIMITS } from './config.js';
import { todayStr, diffDays, isLocked } from './time.js';

/** 新的 updated_at：严格大于该记录上一个版本 */
export const stamp = (prev) => { const n = Date.now(); return prev && prev.updated_at >= n ? prev.updated_at + 1 : n; };
const live = (t) => [...S[t].values()].filter((r) => !r.deleted);

export const ids = {
  record: (ds, tplId) => uuid5(`${ds}:${tplId}`),
  assign: (i, tplId) => uuid5(`${CFG_ID}:${i}:${tplId}`),
  day: (i) => uuid5(`${CFG_ID}:${i}`),
  category: (name) => uuid5(`category:${name}`),
};

/* ---------------- 读 ---------------- */

export const config = () => S.cycle_config.get(CFG_ID) || null;

/** ds 是循环的第几天（0 起）；没有配置或早于起始日期返回 null */
export function cycleIndex(ds) {
  const c = config();
  if (!c || ds < c.start_date) return null;
  const n = c.cycle_length;
  return ((diffDays(ds, c.start_date) % n) + n) % n;
}

export function dayName(i) {
  const r = S.cycle_days.get(ids.day(i));
  return r && !r.deleted ? r.name : '';
}

export const templates = () =>
  live('task_templates').sort((a, b) => a.priority - b.priority || a.created_at - b.created_at);

export const categories = () =>
  live('categories').sort((a, b) => a.sort_order - b.sort_order || a.name.localeCompare(b.name, 'zh'));

/** 模板用到、但分类表里没有的名称也算进来（其他设备的数据可能还没到齐） */
export function categoryNames() {
  const names = categories().map((c) => c.name);
  for (const t of templates()) if (t.category && !names.includes(t.category)) names.push(t.category);
  return names;
}

export const assignments = (i) =>
  live('cycle_day_tasks').filter((r) => r.day_index === i).sort((a, b) => a.sort_order - b.sort_order);

export function recordsOn(ds) {
  const out = [];
  for (const r of S.daily_records.values()) if (r.date === ds) out.push(r);
  return out;
}

/**
 * 某一天显示的任务 = 当前排班算出的当天任务 ∪ 当天已有记录的任务。
 * 返回 [{ id, tpl, so, rec, m, v }]，m=目标（快照优先），v=已完成分钟。
 */
export function tasksFor(ds) {
  const map = new Map();
  const i = cycleIndex(ds);
  if (i !== null) {
    for (const a of assignments(i)) {
      const t = S.task_templates.get(a.task_template_id);
      if (t && !t.deleted) map.set(t.id, { tpl: t, so: a.sort_order });
    }
  }
  for (const r of recordsOn(ds)) {
    const t = S.task_templates.get(r.task_template_id);
    if (t && !map.has(t.id)) map.set(t.id, { tpl: t, so: 1e9 });
  }
  return [...map.values()]
    .map((x) => {
      const rec = S.daily_records.get(ids.record(ds, x.tpl.id)) || null;
      return { ...x, id: x.tpl.id, rec, m: rec ? rec.target_minutes_snapshot : x.tpl.target_minutes, v: rec ? rec.completed_minutes : 0 };
    })
    .sort((a, b) => a.tpl.priority - b.tpl.priority || a.so - b.so || a.tpl.created_at - b.tpl.created_at);
}

/** 汇总：g=有效完成（每项封顶到目标），m=总目标，o=超额，done=完成项数 */
export function summary(list) {
  let g = 0, m = 0, o = 0, done = 0;
  for (const t of list) { g += Math.min(t.v, t.m); m += t.m; o += Math.max(t.v - t.m, 0); if (t.v >= t.m) done++; }
  return { g, m, o, done, n: list.length, pct: m ? Math.round((g / m) * 100) : 0 };
}

/* ---------------- 每日记录 ---------------- */

/**
 * 设置某天某任务的完成分钟数。
 * commit=false：只改内存（拖动过程中）；commit=true：写入 IndexedDB 并进入待推送。
 * 返回 false 表示该日期已锁定。
 */
export async function setMinutes(ds, tplId, v, commit = true) {
  if (isLocked(ds)) return false;
  const id = ids.record(ds, tplId);
  const prev = S.daily_records.get(id);
  const tpl = S.task_templates.get(tplId);
  const snap = prev ? prev.target_minutes_snapshot : tpl.target_minutes;
  const val = Math.max(0, Math.min(Math.round(v), snap * LIMITS.overflowFactor));
  const row = {
    id, date: ds, task_template_id: tplId,
    target_minutes_snapshot: snap, completed_minutes: val,
    updated_at: stamp(prev), locked: 0,
  };
  if (!commit) { S.daily_records.set(id, row); return true; }
  await write([{ table: 'daily_records', row }]);
  return true;
}

/** 拖动取消/数值没变时恢复内存里的原始状态（不写库） */
export function restoreRecord(ds, tplId, original) {
  const id = ids.record(ds, tplId);
  if (original) S.daily_records.set(id, original);
  else S.daily_records.delete(id);
}

/* ---------------- 模板 ---------------- */

export function validateTemplate(f) {
  const title = (f.title || '').trim();
  if (!title) return '请填写任务名称';
  if (title.length > LIMITS.titleMax) return `名称最多 ${LIMITS.titleMax} 个字`;
  const m = Number(f.target_minutes);
  if (!Number.isInteger(m) || m < 1 || m > LIMITS.targetMax) return `目标时长需为 1–${LIMITS.targetMax} 的整数`;
  if ((f.note || '').length > LIMITS.noteMax) return `备注最多 ${LIMITS.noteMax} 个字`;
  return null;
}

export async function saveTemplate(f, id = null) {
  const prev = id ? S.task_templates.get(id) : null;
  const now = Date.now();
  const row = {
    id: prev?.id || uuid4(),
    title: f.title.trim(),
    target_minutes: Number(f.target_minutes),
    category: f.category || null,
    priority: Number(f.priority) || 2,
    note: (f.note || '').trim() || null,
    created_at: prev?.created_at || now,
    updated_at: stamp(prev),
    deleted: 0,
  };
  const items = [{ table: 'task_templates', row }];
  // 改了目标时长：今天已有的记录跟着改快照，更早的不动
  if (prev && prev.target_minutes !== row.target_minutes) {
    const ds = todayStr();
    const r = S.daily_records.get(ids.record(ds, row.id));
    if (r && !isLocked(ds)) {
      items.push({ table: 'daily_records', row: {
        ...r, target_minutes_snapshot: row.target_minutes,
        completed_minutes: Math.min(r.completed_minutes, row.target_minutes * LIMITS.overflowFactor),
        updated_at: stamp(r),
      } });
    }
  }
  await write(items);
  return row;
}

export async function deleteTemplate(id) {
  const prev = S.task_templates.get(id);
  if (!prev) return;
  const items = [{ table: 'task_templates', row: { ...prev, deleted: 1, updated_at: stamp(prev) } }];
  for (const a of S.cycle_day_tasks.values()) {
    if (!a.deleted && a.task_template_id === id) items.push({ table: 'cycle_day_tasks', row: { ...a, deleted: 1, updated_at: stamp(a) } });
  }
  await write(items);
}

/* ---------------- 分类 ---------------- */

export function validateCategory(name, except = null) {
  const n = (name || '').trim();
  if (!n) return '请填写分类名称';
  if (n.length > LIMITS.categoryMax) return `分类名称最多 ${LIMITS.categoryMax} 个字`;
  if (n !== except && categoryNames().includes(n)) return '已有同名分类';
  return null;
}

function categoryRow(name, sort_order) {
  const id = ids.category(name);
  const prev = S.categories.get(id);
  return { id, name, sort_order, updated_at: stamp(prev), deleted: 0 };
}

export async function addCategory(name) {
  const max = Math.max(-1, ...categories().map((c) => c.sort_order));
  await write([{ table: 'categories', row: categoryRow(name.trim(), max + 1) }]);
}

export async function renameCategory(oldName, name) {
  name = name.trim();
  if (name === oldName) return;
  const old = S.categories.get(ids.category(oldName));
  const max = Math.max(-1, ...categories().map((c) => c.sort_order));
  const items = [{ table: 'categories', row: categoryRow(name, old && !old.deleted ? old.sort_order : max + 1) }];
  if (old && !old.deleted) items.push({ table: 'categories', row: { ...old, deleted: 1, updated_at: stamp(old) } });
  for (const t of live('task_templates')) {
    if (t.category === oldName) items.push({ table: 'task_templates', row: { ...t, category: name, updated_at: stamp(t) } });
  }
  await write(items);
}

export async function deleteCategory(name) {
  const old = S.categories.get(ids.category(name));
  const items = [];
  if (old && !old.deleted) items.push({ table: 'categories', row: { ...old, deleted: 1, updated_at: stamp(old) } });
  for (const t of live('task_templates')) {
    if (t.category === name) items.push({ table: 'task_templates', row: { ...t, category: null, updated_at: stamp(t) } });
  }
  await write(items);
}

/* ---------------- 循环排班 ---------------- */

/** 只在完成过一次完整同步、且服务端也没有配置时调用 */
export async function ensureConfig() {
  if (config()) return;
  await write([{ table: 'cycle_config', row: { id: CFG_ID, cycle_length: 7, start_date: todayStr(), updated_at: Date.now() } }]);
}

/** 缩短到 n 天会丢掉哪些天（有排班或有名字的） */
export function shrinkLoss(n) {
  const days = new Set();
  for (const a of live('cycle_day_tasks')) if (a.day_index >= n) days.add(a.day_index);
  for (const d of live('cycle_days')) if (d.day_index >= n && d.name) days.add(d.day_index);
  return [...days].sort((a, b) => a - b);
}

export async function setCycleLength(n) {
  const c = config();
  n = Math.max(1, Math.min(LIMITS.cycleMax, n));
  if (!c || n === c.cycle_length) return;
  const items = [{ table: 'cycle_config', row: { ...c, cycle_length: n, updated_at: stamp(c) } }];
  if (n < c.cycle_length) {
    for (const t of ['cycle_day_tasks', 'cycle_days']) {
      for (const r of live(t)) if (r.day_index >= n) items.push({ table: t, row: { ...r, deleted: 1, updated_at: stamp(r) } });
    }
  }
  await write(items);
}

export async function setStartDate(ds) {
  const c = config();
  if (!c || c.start_date === ds) return;
  await write([{ table: 'cycle_config', row: { ...c, start_date: ds, updated_at: stamp(c) } }]);
}

/** 点格子：分配或取消 */
export async function toggleAssign(i, tplId) {
  const id = ids.assign(i, tplId);
  const prev = S.cycle_day_tasks.get(id);
  let row;
  if (prev && !prev.deleted) {
    row = { ...prev, deleted: 1, updated_at: stamp(prev) };
  } else {
    const max = Math.max(-1, ...assignments(i).map((a) => a.sort_order));
    row = { id, cycle_config_id: CFG_ID, day_index: i, task_template_id: tplId, sort_order: max + 1, updated_at: stamp(prev), deleted: 0 };
  }
  await write([{ table: 'cycle_day_tasks', row }]);
}

/** 按新顺序保存，只改顺序真正变了的 */
export async function reorderDay(i, tplIds) {
  const items = [];
  tplIds.forEach((tid, k) => {
    const r = S.cycle_day_tasks.get(ids.assign(i, tid));
    if (r && !r.deleted && r.sort_order !== k) items.push({ table: 'cycle_day_tasks', row: { ...r, sort_order: k, updated_at: stamp(r) } });
  });
  await write(items);
}

export async function renameDay(i, name) {
  name = (name || '').trim().slice(0, LIMITS.dayNameMax);
  const id = ids.day(i);
  const prev = S.cycle_days.get(id);
  if (prev && !prev.deleted && prev.name === name) return;
  if ((!prev || prev.deleted) && !name) return;
  await write([{ table: 'cycle_days', row: { id, cycle_config_id: CFG_ID, day_index: i, name, updated_at: stamp(prev), deleted: 0 } }]);
}
