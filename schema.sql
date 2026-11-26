CREATE TABLE IF NOT EXISTS sync_sequence (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  last_seq INTEGER NOT NULL CHECK (last_seq >= 0),
  generation TEXT NOT NULL CHECK (length(generation) = 32)
) STRICT;

INSERT INTO sync_sequence (id, last_seq, generation)
VALUES (1, 0, lower(hex(randomblob(16)))) ON CONFLICT(id) DO NOTHING;

CREATE TABLE IF NOT EXISTS owner_auth (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  username TEXT,
  password_hash TEXT NOT NULL,
  created_at INTEGER NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS auth_login_attempts (
  source_id TEXT PRIMARY KEY,
  failures TEXT NOT NULL,
  locked_until INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
) STRICT;

CREATE INDEX IF NOT EXISTS auth_login_attempts_expiration ON auth_login_attempts(expires_at);

-- 引用离线同步时可以乱序到达。相关 ID 是逻辑引用。
CREATE TABLE IF NOT EXISTS categories (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  sort_order INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  deleted INTEGER NOT NULL CHECK (deleted IN (0, 1)),
  server_seq INTEGER NOT NULL CHECK (server_seq > 0)
) STRICT;

CREATE TABLE IF NOT EXISTS task_templates (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  target_minutes INTEGER NOT NULL CHECK (target_minutes BETWEEN 1 AND 1440),
  category TEXT,
  priority INTEGER NOT NULL CHECK (priority BETWEEN 1 AND 4),
  note TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  deleted INTEGER NOT NULL CHECK (deleted IN (0, 1)),
  server_seq INTEGER NOT NULL CHECK (server_seq > 0)
) STRICT;

CREATE TABLE IF NOT EXISTS cycle_config (
  id TEXT PRIMARY KEY CHECK (id = 'default'),
  cycle_length INTEGER NOT NULL CHECK (cycle_length BETWEEN 1 AND 60),
  start_date TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  server_seq INTEGER NOT NULL CHECK (server_seq > 0)
) STRICT;

CREATE TABLE IF NOT EXISTS cycle_days (
  id TEXT PRIMARY KEY,
  cycle_config_id TEXT NOT NULL CHECK (cycle_config_id = 'default'),
  day_index INTEGER NOT NULL CHECK (day_index BETWEEN 0 AND 59),
  name TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  deleted INTEGER NOT NULL CHECK (deleted IN (0, 1)),
  server_seq INTEGER NOT NULL CHECK (server_seq > 0)
) STRICT;

CREATE TABLE IF NOT EXISTS cycle_day_tasks (
  id TEXT PRIMARY KEY,
  cycle_config_id TEXT NOT NULL CHECK (cycle_config_id = 'default'),
  day_index INTEGER NOT NULL CHECK (day_index BETWEEN 0 AND 59),
  task_template_id TEXT NOT NULL,
  sort_order INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  deleted INTEGER NOT NULL CHECK (deleted IN (0, 1)),
  server_seq INTEGER NOT NULL CHECK (server_seq > 0)
) STRICT;

CREATE TABLE IF NOT EXISTS daily_records (
  id TEXT PRIMARY KEY,
  date TEXT NOT NULL,
  task_template_id TEXT NOT NULL,
  target_minutes_snapshot INTEGER NOT NULL CHECK (target_minutes_snapshot BETWEEN 1 AND 1440),
  completed_minutes INTEGER NOT NULL CHECK (completed_minutes BETWEEN 0 AND target_minutes_snapshot * 10),
  updated_at INTEGER NOT NULL,
  locked INTEGER NOT NULL DEFAULT 0 CHECK (locked IN (0, 1)),
  server_seq INTEGER NOT NULL CHECK (server_seq > 0)
) STRICT;

CREATE UNIQUE INDEX IF NOT EXISTS categories_name ON categories(name);
CREATE UNIQUE INDEX IF NOT EXISTS cycle_days_natural ON cycle_days(cycle_config_id, day_index);
CREATE UNIQUE INDEX IF NOT EXISTS cycle_day_tasks_natural ON cycle_day_tasks(cycle_config_id, day_index, task_template_id);
CREATE UNIQUE INDEX IF NOT EXISTS daily_records_natural ON daily_records(date, task_template_id);

-- 每次写入取 last_seq + 1，触发器在同一 SQL 事务内推进计数器。
CREATE UNIQUE INDEX IF NOT EXISTS categories_server_seq ON categories(server_seq);

CREATE TRIGGER IF NOT EXISTS categories_advance_seq_insert
AFTER INSERT ON categories
BEGIN
  UPDATE sync_sequence SET last_seq = NEW.server_seq WHERE id = 1 AND last_seq < NEW.server_seq;
END;

CREATE TRIGGER IF NOT EXISTS categories_advance_seq_update
AFTER UPDATE OF server_seq ON categories
BEGIN
  UPDATE sync_sequence SET last_seq = NEW.server_seq WHERE id = 1 AND last_seq < NEW.server_seq;
END;

CREATE UNIQUE INDEX IF NOT EXISTS task_templates_server_seq ON task_templates(server_seq);

CREATE TRIGGER IF NOT EXISTS task_templates_advance_seq_insert
AFTER INSERT ON task_templates
BEGIN
  UPDATE sync_sequence SET last_seq = NEW.server_seq WHERE id = 1 AND last_seq < NEW.server_seq;
END;

CREATE TRIGGER IF NOT EXISTS task_templates_advance_seq_update
AFTER UPDATE OF server_seq ON task_templates
BEGIN
  UPDATE sync_sequence SET last_seq = NEW.server_seq WHERE id = 1 AND last_seq < NEW.server_seq;
END;

CREATE UNIQUE INDEX IF NOT EXISTS cycle_config_server_seq ON cycle_config(server_seq);

CREATE TRIGGER IF NOT EXISTS cycle_config_advance_seq_insert
AFTER INSERT ON cycle_config
BEGIN
  UPDATE sync_sequence SET last_seq = NEW.server_seq WHERE id = 1 AND last_seq < NEW.server_seq;
END;

CREATE TRIGGER IF NOT EXISTS cycle_config_advance_seq_update
AFTER UPDATE OF server_seq ON cycle_config
BEGIN
  UPDATE sync_sequence SET last_seq = NEW.server_seq WHERE id = 1 AND last_seq < NEW.server_seq;
END;

CREATE UNIQUE INDEX IF NOT EXISTS cycle_days_server_seq ON cycle_days(server_seq);

CREATE TRIGGER IF NOT EXISTS cycle_days_advance_seq_insert
AFTER INSERT ON cycle_days
BEGIN
  UPDATE sync_sequence SET last_seq = NEW.server_seq WHERE id = 1 AND last_seq < NEW.server_seq;
END;

CREATE TRIGGER IF NOT EXISTS cycle_days_advance_seq_update
AFTER UPDATE OF server_seq ON cycle_days
BEGIN
  UPDATE sync_sequence SET last_seq = NEW.server_seq WHERE id = 1 AND last_seq < NEW.server_seq;
END;

CREATE UNIQUE INDEX IF NOT EXISTS cycle_day_tasks_server_seq ON cycle_day_tasks(server_seq);

CREATE TRIGGER IF NOT EXISTS cycle_day_tasks_advance_seq_insert
AFTER INSERT ON cycle_day_tasks
BEGIN
  UPDATE sync_sequence SET last_seq = NEW.server_seq WHERE id = 1 AND last_seq < NEW.server_seq;
END;

CREATE TRIGGER IF NOT EXISTS cycle_day_tasks_advance_seq_update
AFTER UPDATE OF server_seq ON cycle_day_tasks
BEGIN
  UPDATE sync_sequence SET last_seq = NEW.server_seq WHERE id = 1 AND last_seq < NEW.server_seq;
END;

CREATE UNIQUE INDEX IF NOT EXISTS daily_records_server_seq ON daily_records(server_seq);

CREATE TRIGGER IF NOT EXISTS daily_records_advance_seq_insert
AFTER INSERT ON daily_records
BEGIN
  UPDATE sync_sequence SET last_seq = NEW.server_seq WHERE id = 1 AND last_seq < NEW.server_seq;
END;

CREATE TRIGGER IF NOT EXISTS daily_records_advance_seq_update
AFTER UPDATE OF server_seq ON daily_records
BEGIN
  UPDATE sync_sequence SET last_seq = NEW.server_seq WHERE id = 1 AND last_seq < NEW.server_seq;
END;
