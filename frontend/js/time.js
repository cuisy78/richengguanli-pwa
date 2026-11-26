// 所有日期按 Asia/Shanghai（UTC+8，无夏令时）计算，不依赖设备时区设置。
const OFFSET = 8 * 3600e3;
const DAY = 864e5;
export const LOCK_MS = 48 * 3600e3;

/** 某个时间点对应的北京日期 YYYY-MM-DD */
export const dateOf = (ms = Date.now()) => new Date(ms + OFFSET).toISOString().slice(0, 10);
export const todayStr = () => dateOf(Date.now());

/** 北京时间 ds 当天 00:00 的毫秒时间戳 */
export const dayStart = (ds) => Date.parse(ds + 'T00:00:00+08:00');

export const isValidDate = (ds) => /^\d{4}-\d{2}-\d{2}$/.test(ds) && dateOf(dayStart(ds)) === ds;

export const addDays = (ds, n) => new Date(Date.parse(ds + 'T00:00:00Z') + n * DAY).toISOString().slice(0, 10);

/** a - b 相差的天数 */
export const diffDays = (a, b) => Math.round((Date.parse(a + 'T00:00:00Z') - Date.parse(b + 'T00:00:00Z')) / DAY);

/** 0=周日 … 6=周六 */
export const weekday = (ds) => new Date(ds + 'T00:00:00Z').getUTCDay();

/** 该日期的记录是否已锁定（距当天 00:00 超过 48 小时） */
export const isLocked = (ds, now = Date.now()) => now - dayStart(ds) > LOCK_MS;

/** 距离锁定还剩多少毫秒（已锁定返回 0） */
export const lockLeft = (ds, now = Date.now()) => Math.max(0, dayStart(ds) + LOCK_MS - now);

/** 毫秒时间戳 → 北京时间 HH:MM */
export const hhmm = (ms) => new Date(ms + OFFSET).toISOString().slice(11, 16);

export const WK_CN = '日一二三四五六';
export const WK_EN = ['SUN', 'MON', 'TUE', 'WED', 'THU', 'FRI', 'SAT'];
