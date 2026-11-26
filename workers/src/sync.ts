import { badRequest, isObject, json } from './http';
import { prepareAuthClock, unauthorized, type ActiveSession, type AuthClock } from './session';
import { NATURAL_KEYS, SYNC_COLUMNS } from './tables.mjs';
import { DAY_MS, LOCK_MS, dayStart, isDate } from './time';

const MAX_CHANGES = 500;
const PAGE_SIZE = 1000;
const MAX_BINDS = 100;
const ID_PATTERN = /^[A-Za-z0-9-]{1,64}$/;

type Table = keyof typeof SYNC_COLUMNS;
type Reason = 'invalid' | 'locked' | 'out_of_range';
type Row = Record<string, unknown>;
type Result = {
  table: unknown;
  id: string | null;
  status: 'applied' | 'ignored' | 'rejected';
  reason: Reason | null;
};

interface D1Change {
  table_name: Table;
  server_seq: number;
  payload: string;
}

const TABLES = Object.keys(SYNC_COLUMNS) as Table[];

function isTable(value: unknown): value is Table {
  return typeof value === 'string' && Object.hasOwn(SYNC_COLUMNS, value);
}

function integer(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value);
}

function integerIn(value: unknown, min: number, max: number): value is number {
  return integer(value) && value >= min && value <= max;
}

function stringIn(value: unknown, min: number, max: number) {
  if (typeof value !== 'string' || value.length < min || value.length > max * 2) return false;
  const length = Array.from(value).length;
  return length >= min && length <= max;
}

function validate(table: Table, row: Row, now: number): Reason | null {
  if (!integer(row.updated_at) || row.updated_at > now + DAY_MS) return 'invalid';
  const columns: readonly string[] = SYNC_COLUMNS[table];
  if (columns.includes('deleted') && row.deleted !== 0 && row.deleted !== 1) return 'invalid';

  switch (table) {
    case 'categories':
      return stringIn(row.name, 1, 20) && integer(row.sort_order) ? null : 'invalid';
    case 'task_templates':
      return stringIn(row.title, 1, 40) && integerIn(row.target_minutes, 1, 1440)
        && integerIn(row.priority, 1, 4) && integer(row.created_at)
        && (row.category === null || stringIn(row.category, 1, 20))
        && (row.note === null || stringIn(row.note, 0, 500)) ? null : 'invalid';
    case 'cycle_config':
      return row.id === 'default' && integerIn(row.cycle_length, 1, 60)
        && isDate(row.start_date) ? null : 'invalid';
    case 'cycle_days':
      return row.cycle_config_id === 'default' && integerIn(row.day_index, 0, 59)
        && stringIn(row.name, 0, 12) ? null : 'invalid';
    case 'cycle_day_tasks':
      return row.cycle_config_id === 'default' && integerIn(row.day_index, 0, 59)
        && stringIn(row.task_template_id, 1, 64) && integer(row.sort_order) ? null : 'invalid';
    case 'daily_records':
      if (!isDate(row.date) || !stringIn(row.task_template_id, 1, 64)
        || !integerIn(row.target_minutes_snapshot, 1, 1440)
        || !integer(row.completed_minutes)) return 'invalid';
      if (now - dayStart(row.date) > LOCK_MS) return 'locked';
      return integerIn(row.completed_minutes, 0, row.target_minutes_snapshot * 10) ? null : 'out_of_range';
  }
}

function writeQueries(table: Table) {
  const columns: readonly string[] = SYNC_COLUMNS[table];
  const inserted = columns.filter((column) => column !== 'server_seq');
  const values = inserted.map((_, index) => '?' + (index + 1));
  const naturalKeys: readonly string[] | undefined = (NATURAL_KEYS as Partial<Record<Table, readonly string[]>>)[table];
  if (naturalKeys) {
    // 发生自然键冲突时返回该键的已有 ID，保留已有行的全部值和序号。
    const match = naturalKeys.map((column) => column + ' = ' + values[inserted.indexOf(column)]);
    values[0] = 'COALESCE((SELECT id FROM ' + table + ' WHERE id <> ?1 AND ' + match.join(' AND ') + '), ?1)';
  }
  const updates = columns.filter((column) => column !== 'id').map((column) => {
    const incoming = 'excluded.' + column;
    return column + ' = ' + (naturalKeys
      ? 'CASE WHEN ' + table + '.id = ?1 THEN ' + incoming + ' ELSE ' + table + '.' + column + ' END'
      : incoming);
  });
  const conflictingId = naturalKeys ? table + '.id <> ?1 OR ' : '';
  return {
    inserted,
    upsert: `
      INSERT INTO ${table} (${columns.join(', ')})
      SELECT ${values.join(', ')}, (SELECT last_seq + 1 FROM sync_sequence WHERE id = 1)
      WHERE EXISTS (
        SELECT 1 FROM sync_sequence JOIN owner_auth ON owner_auth.id = sync_sequence.id
        WHERE sync_sequence.id = 1 AND generation = ?${inserted.length + 1}
          AND password_hash = ?${inserted.length + 2}
      )
      ON CONFLICT(id) DO UPDATE SET ${updates.join(', ')}
      WHERE ${conflictingId}excluded.updated_at > ${table}.updated_at
      RETURNING id
    `,
  };
}

const WRITE_QUERIES = new Map(TABLES.map((table) => [table, writeQueries(table)]));

async function push(db: D1Database, changes: unknown[], now: number, session: ActiveSession) {
  const statements: D1PreparedStatement[] = [];
  const pending: Result[] = [];
  const results: Result[] = [];

  for (const change of changes) {
    const table = isObject(change) ? change.table ?? null : null;
    const row = isObject(change) && isObject(change.row) ? change.row : null;
    const id = typeof row?.id === 'string' ? row.id : null;
    const result: Result = { table, id, status: 'rejected', reason: 'invalid' };
    results.push(result);
    if (!isTable(table) || !row || id === null || !ID_PATTERN.test(id)) continue;

    const reason = validate(table, row, now);
    if (reason) {
      result.reason = reason;
      continue;
    }
    const query = WRITE_QUERIES.get(table)!;
    statements.push(db.prepare(query.upsert).bind(
      ...query.inserted.map((column) => column === 'locked' ? 0 : row[column]),
      session.generation, session.password_hash,
    ));
    pending.push(result);
  }

  if (statements.length) {
    const outcomes = await db.batch<{ id: string }>(statements);
    pending.forEach((result, index) => {
      const storedId = outcomes[index].results[0]?.id;
      if (storedId === undefined || storedId === result.id) {
        result.status = storedId === undefined ? 'ignored' : 'applied';
        result.reason = null;
      }
    });
  }
  return results;
}

function selectChange(table: Table) {
  const columns = SYNC_COLUMNS[table].map((column) => "'" + column + "', " + column);
  return "SELECT '" + table + "' AS table_name, server_seq, json_object("
    + columns.join(', ') + ') AS payload FROM ' + table;
}

const CHANGE_QUERIES = new Map(TABLES.map((table) => [table, selectChange(table)]));

// D1 限制每个 UNION 语句最多五项。分别取两组最早的候选，再合成同一页。
const PULL_QUERIES = [TABLES.slice(0, 3), TABLES.slice(3)].map((tables) =>
  tables.map((table) => CHANGE_QUERIES.get(table)! + ' WHERE server_seq > ?1').join(' UNION ALL ')
    + ' ORDER BY server_seq LIMIT ' + (PAGE_SIZE + 1),
);

function pullCorrections(db: D1Database, results: Result[]) {
  const idsByTable = new Map<Table, Set<string>>();
  for (const { status, table, id } of results) {
    if (status === 'applied' || !isTable(table) || id === null || !ID_PATTERN.test(id)) continue;
    const ids = idsByTable.get(table) ?? new Set<string>();
    ids.add(id);
    idsByTable.set(table, ids);
  }

  const queries: D1PreparedStatement[] = [];
  for (const [table, wanted] of idsByTable) {
    const ids = [...wanted];
    for (let start = 0; start < ids.length; start += MAX_BINDS) {
      const chunk = ids.slice(start, start + MAX_BINDS);
      const params = chunk.map(() => '?').join(', ');
      queries.push(db.prepare(CHANGE_QUERIES.get(table)! + ' WHERE id IN (' + params + ')').bind(...chunk));
    }
  }
  return queries;
}

function resetRequired(generation: string) {
  return json({ error: { code: 'sync_reset_required', message: '需要重新全量同步', generation } }, 409);
}

async function pull(db: D1Database, cursor: number, results: Result[], session: ActiveSession) {
  const [state, ...reads] = await db.batch([
    prepareAuthClock(db),
    ...PULL_QUERIES.map((query) => db.prepare(query).bind(cursor)),
    ...pullCorrections(db, results),
  ]);
  const current = state.results[0] as AuthClock | undefined;
  if (current?.generation !== session.generation || current?.password_hash !== session.password_hash) return null;
  const [first, second, ...corrections] = reads as D1Result<D1Change>[];
  const candidates = first.results.concat(second.results).sort((a, b) => a.server_seq - b.server_seq);
  const page = candidates.slice(0, PAGE_SIZE);
  const next = page.at(-1)?.server_seq ?? cursor;
  const seen = new Set(page.map((entry) => entry.server_seq));
  for (const { results: rows } of corrections) {
    for (const entry of rows) {
      if (seen.has(entry.server_seq)) continue;
      seen.add(entry.server_seq);
      page.push(entry);
    }
  }
  return {
    server_changes: page.map(({ table_name, payload }) => ({ table: table_name, row: JSON.parse(payload) })),
    cursor: next,
    has_more: candidates.length > PAGE_SIZE,
  };
}

export async function sync(db: D1Database, body: unknown, session: ActiveSession) {
  if (!isObject(body) || !integer(body.cursor) || body.cursor < 0
    || !Array.isArray(body.changes) || body.changes.length > MAX_CHANGES) {
    return badRequest('请求格式错误');
  }
  const { generation, last_seq } = session;
  if (body.generation !== generation) return resetRequired(generation);
  const now = Date.now();
  if (!body.changes.length && body.cursor >= last_seq) {
    return json({ results: [], server_changes: [], cursor: body.cursor, has_more: false, generation, server_time: now });
  }
  const results = await push(db, body.changes, now, session);
  const page = await pull(db, body.cursor, results, session);
  if (!page) return unauthorized();
  return json({ results, ...page, generation, server_time: now });
}
