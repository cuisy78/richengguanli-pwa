export interface Env {
  DB: D1Database;
  JWT_SECRET?: string;
  SETUP_CODE?: string;
  BACKUP_PASSWORD?: string;
  GITHUB_TOKEN?: string;
  GITHUB_REPO?: string;
}
