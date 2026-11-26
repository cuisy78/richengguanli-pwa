-- 仅用于 1.0 已建库，第一次加载 1.1 Worker 前执行一次。
ALTER TABLE sync_sequence ADD COLUMN generation TEXT NOT NULL DEFAULT '';
UPDATE sync_sequence SET generation = lower(hex(randomblob(16))) WHERE id = 1 AND generation = '';

ALTER TABLE owner_auth DROP COLUMN login_failures;
ALTER TABLE owner_auth DROP COLUMN locked_until;

CREATE TABLE IF NOT EXISTS auth_login_attempts (
  source_id TEXT PRIMARY KEY,
  failures TEXT NOT NULL,
  locked_until INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
) STRICT;

CREATE INDEX IF NOT EXISTS auth_login_attempts_expiration ON auth_login_attempts(expires_at);

