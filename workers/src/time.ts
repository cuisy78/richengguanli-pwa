export const DAY_MS = 86_400_000;
export const LOCK_MS = 2 * DAY_MS;
const BEIJING_OFFSET_MS = 8 * 3_600_000;

export function isDate(value: unknown): value is string {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const ms = Date.parse(value + 'T00:00:00Z');
  return Number.isFinite(ms) && new Date(ms).toISOString().slice(0, 10) === value;
}

export function dayStart(date: string) {
  return Date.parse(date + 'T00:00:00+08:00');
}

export function beijingDate(ms: number) {
  return new Date(ms + BEIJING_OFFSET_MS).toISOString().slice(0, 10);
}
