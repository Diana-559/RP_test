import type { PeriodDef, TimeRange, Weekday, WorldState } from '../types/schema.js';

export const MINUTES_PER_DAY = 1440;

export const WEEKDAYS: readonly Weekday[] = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'];

export const WEEKDAY_LABELS: Record<Weekday, string> = {
  mon: '周一',
  tue: '周二',
  wed: '周三',
  thu: '周四',
  fri: '周五',
  sat: '周六',
  sun: '周日',
};

/** 把所有“有效期/冷却/比对”统一到绝对分钟：abs = (day - 1) * 1440 + time_minutes。day 从 1 开始。 */
export function toAbsMinutes(day: number, time_minutes: number): number {
  return (day - 1) * MINUTES_PER_DAY + time_minutes;
}

/** 绝对分钟拆回 { day, time_minutes }，对负值与溢出值安全。 */
export function fromAbsMinutes(absMinutes: number): { day: number; time_minutes: number } {
  const abs = Math.floor(absMinutes);
  const day = Math.floor(abs / MINUTES_PER_DAY) + 1;
  return { day, time_minutes: abs - (day - 1) * MINUTES_PER_DAY };
}

/** 时间展示：HH:MM（分钟数可溢出或为负，自动归一化） */
export function formatTime(time_minutes: number): string {
  const m = normalizeTimeMinutes(Math.round(time_minutes));
  const hh = String(Math.floor(m / 60)).padStart(2, '0');
  const mm = String(m % 60).padStart(2, '0');
  return `${hh}:${mm}`;
}

export function normalizeTimeMinutes(time_minutes: number): number {
  return ((Math.round(time_minutes) % MINUTES_PER_DAY) + MINUTES_PER_DAY) % MINUTES_PER_DAY;
}

export function weekdayIndex(weekday: Weekday): number {
  const idx = WEEKDAYS.indexOf(weekday);
  if (idx < 0) throw new Error(`未知的星期: ${weekday}`);
  return idx;
}

/** 从某星期向后推 days 天 */
export function advanceWeekday(weekday: Weekday, days: number): Weekday {
  const idx = weekdayIndex(weekday);
  return WEEKDAYS[(((idx + days) % 7) + 7) % 7];
}

export function sameWeekday(a: Weekday, b: Weekday): boolean {
  return a === b;
}

/**
 * 判断 time 是否落在 [start, end) 区间内。
 * - start > end：跨零点（例：酒吧 1200 → 120，表示 20:00 ~ 次日 02:00）
 * - start === end：视为全天开放
 * - start < end：普通区间（end 不含）
 */
export function isTimeInRange(time_minutes: number, start_minutes: number, end_minutes: number): boolean {
  const t = normalizeTimeMinutes(time_minutes);
  const s = normalizeTimeMinutes(start_minutes);
  const rawE = Math.round(end_minutes);
  // 允许 end_minutes = 1440 表示当天 24:00
  if (rawE === MINUTES_PER_DAY) {
    return t >= s;
  }
  const e = normalizeTimeMinutes(rawE);
  if (s === e) return true;
  if (s > e) {
    return t >= s || t < e;
  }
  return t >= s && t < e;
}

export function isTimeInRangeAt(time_minutes: number, range: TimeRange): boolean {
  return isTimeInRange(time_minutes, range.start_minutes, range.end_minutes);
}

/**
 * 把某天的 [start, end) 区间换算为绝对分钟区间 [startAbs, endAbs)。
 * end <= start 时视为跨午夜到次日。start === end 时按 24 小时处理。
 */
export function rangeToAbsMinutes(day: number, start_minutes: number, end_minutes: number): { startAbs: number; endAbs: number } {
  const startAbs = toAbsMinutes(day, start_minutes);
  const rawEnd = Math.round(end_minutes);
  let endAbs: number;
  if (rawEnd > start_minutes || rawEnd === MINUTES_PER_DAY) {
    endAbs = toAbsMinutes(day, rawEnd);
  } else if (rawEnd === start_minutes) {
    endAbs = startAbs + MINUTES_PER_DAY;
  } else {
    endAbs = toAbsMinutes(day + 1, rawEnd);
  }
  return { startAbs, endAbs };
}

/** 找到 time 所属时段；支持跨零点区间。无匹配时返回 null。 */
export function findPeriod(time_minutes: number, periods: readonly PeriodDef[]): PeriodDef | null {
  for (const p of periods) {
    if (isTimeInRange(time_minutes, p.start_minutes, p.end_minutes)) return p;
  }
  return null;
}

/** matchPeriod：无匹配时退化到第一个时段（若配置为空则 'unknown'），保证永远返回一个时段键。 */
export function matchPeriod(time_minutes: number, periods: readonly PeriodDef[]): string {
  const p = findPeriod(time_minutes, periods);
  return p?.key ?? periods[0]?.key ?? 'unknown';
}

/** 某绝对分钟时刻所属的时段（与 matchPeriod 相同，但输入为绝对分钟） */
export function matchPeriodAbs(absMinutes: number, periods: readonly PeriodDef[]): string {
  return matchPeriod(fromAbsMinutes(absMinutes).time_minutes, periods);
}

export function currentAbsMinutes(world: Pick<WorldState, 'day' | 'time_minutes'>): number {
  return toAbsMinutes(world.day, world.time_minutes);
}

/** 距离下一次到达某时刻还有多少分钟（若已过则算到次日），结果范围 [0, 1440)。 */
export function minutesUntil(target_time_minutes: number, current_time_minutes: number): number {
  const target = normalizeTimeMinutes(target_time_minutes);
  const current = normalizeTimeMinutes(current_time_minutes);
  return (target - current + MINUTES_PER_DAY) % MINUTES_PER_DAY;
}

/** 把分钟数格式化为“X 小时 Y 分钟”，供 UI 展示。 */
export function formatDuration(minutes: number): string {
  const m = Math.max(0, Math.round(minutes));
  const h = Math.floor(m / 60);
  const rest = m % 60;
  if (h === 0) return `${rest} 分钟`;
  if (rest === 0) return `${h} 小时`;
  return `${h} 小时 ${rest} 分钟`;
}
