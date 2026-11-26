// 同步和备份恢复共用的表名及列名。所有动态 SQL 标识符均来自此处。
export const SYNC_COLUMNS = /** @type {const} */ ({
  categories: ['id', 'name', 'sort_order', 'updated_at', 'deleted', 'server_seq'],
  task_templates: [
    'id', 'title', 'target_minutes', 'category', 'priority', 'note', 'created_at',
    'updated_at', 'deleted', 'server_seq',
  ],
  cycle_config: ['id', 'cycle_length', 'start_date', 'updated_at', 'server_seq'],
  cycle_days: ['id', 'cycle_config_id', 'day_index', 'name', 'updated_at', 'deleted', 'server_seq'],
  cycle_day_tasks: [
    'id', 'cycle_config_id', 'day_index', 'task_template_id', 'sort_order',
    'updated_at', 'deleted', 'server_seq',
  ],
  daily_records: [
    'id', 'date', 'task_template_id', 'target_minutes_snapshot', 'completed_minutes',
    'updated_at', 'locked', 'server_seq',
  ],
});

export const NATURAL_KEYS = /** @type {const} */ ({
  categories: ['name'],
  cycle_days: ['cycle_config_id', 'day_index'],
  cycle_day_tasks: ['cycle_config_id', 'day_index', 'task_template_id'],
  daily_records: ['date', 'task_template_id'],
});

export const BACKUP_COLUMNS = /** @type {const} */ ({
  sync_sequence: ['id', 'last_seq', 'generation'],
  owner_auth: ['id', 'username', 'password_hash', 'created_at'],
  auth_login_attempts: ['source_id', 'failures', 'locked_until', 'expires_at'],
  ...SYNC_COLUMNS,
});
