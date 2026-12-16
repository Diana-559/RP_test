import test from 'node:test';
import assert from 'node:assert/strict';
import {
  toAbsMinutes,
  fromAbsMinutes,
  isTimeInRange,
  rangeToAbsMinutes,
  matchPeriod,
  findPeriod,
  advanceWeekday,
  formatTime,
  minutesUntil,
  formatDuration,
  MINUTES_PER_DAY,
} from '../src/utils/time.js';
import type { PeriodDef } from '../src/types/schema.js';

const periods: PeriodDef[] = [
  { key: 'late_night', name: '深夜', start_minutes: 0, end_minutes: 360 },
  { key: 'morning', name: '上午', start_minutes: 360, end_minutes: 720 },
  { key: 'afternoon', name: '下午', start_minutes: 720, end_minutes: 1080 },
  { key: 'evening', name: '傍晚', start_minutes: 1080, end_minutes: 1320 },
  { key: 'night', name: '夜晚', start_minutes: 1320, end_minutes: 1440 },
];

test('toAbsMinutes / fromAbsMinutes 互为逆运算', () => {
  assert.equal(toAbsMinutes(1, 0), 0);
  assert.equal(toAbsMinutes(1, 1439), 1439);
  assert.equal(toAbsMinutes(2, 0), 1440);
  assert.equal(toAbsMinutes(3, 90), 2 * MINUTES_PER_DAY + 90);
  for (const [day, time] of [
    [1, 0],
    [1, 1439],
    [2, 0],
    [5, 601],
    [10, 1439],
  ] as const) {
    assert.deepEqual(fromAbsMinutes(toAbsMinutes(day, time)), { day, time_minutes: time });
  }
  assert.deepEqual(fromAbsMinutes(-1), { day: 0, time_minutes: 1439 });
});

test('isTimeInRange：普通区间、跨零点区间与全天区间', () => {
  // 普通区间 [360, 720)
  assert.equal(isTimeInRange(360, 360, 720), true);
  assert.equal(isTimeInRange(719, 360, 720), true);
  assert.equal(isTimeInRange(720, 360, 720), false);
  // 跨零点 20:00 ~ 次日 02:00
  assert.equal(isTimeInRange(1200, 1200, 120), true);
  assert.equal(isTimeInRange(1259, 1200, 120), true);
  assert.equal(isTimeInRange(0, 1200, 120), true);
  assert.equal(isTimeInRange(119, 1200, 120), true);
  assert.equal(isTimeInRange(120, 1200, 120), false);
  assert.equal(isTimeInRange(600, 1200, 120), false);
  // start === end 视为全天
  assert.equal(isTimeInRange(0, 600, 600), true);
  assert.equal(isTimeInRange(600, 600, 600), true);
  // end = 1440 表示到当天结束
  assert.equal(isTimeInRange(1439, 1320, 1440), true);
  assert.equal(isTimeInRange(0, 1320, 1440), false);
  // 溢出输入归一化
  assert.equal(isTimeInRange(24 * 60 + 60, 1200, 120), true);
});

test('跨零点区间的绝对分钟换算', () => {
  const sameDay = rangeToAbsMinutes(1, 600, 720);
  assert.deepEqual(sameDay, { startAbs: 600, endAbs: 720 });
  const cross = rangeToAbsMinutes(2, 1200, 120);
  assert.deepEqual(cross, { startAbs: 1440 + 1200, endAbs: 2880 + 120 });
  assert.equal(cross.endAbs - cross.startAbs, 360);
  const allDay = rangeToAbsMinutes(1, 600, 600);
  assert.equal(allDay.endAbs - allDay.startAbs, 1440);
});

test('matchPeriod 支持跨零点时段并覆盖全天', () => {
  assert.equal(matchPeriod(0, periods), 'late_night');
  assert.equal(matchPeriod(359, periods), 'late_night');
  assert.equal(matchPeriod(360, periods), 'morning');
  assert.equal(matchPeriod(900, periods), 'afternoon');
  assert.equal(matchPeriod(1200, periods), 'evening');
  assert.equal(matchPeriod(1400, periods), 'night');
  const lateBar: PeriodDef[] = [
    { key: 'day', name: '白天', start_minutes: 480, end_minutes: 1200 },
    { key: 'bar_time', name: '夜生活', start_minutes: 1200, end_minutes: 480 },
  ];
  assert.equal(matchPeriod(1200, lateBar), 'bar_time');
  assert.equal(matchPeriod(60, lateBar), 'bar_time');
  assert.equal(matchPeriod(479, lateBar), 'bar_time');
  assert.equal(matchPeriod(480, lateBar), 'day');
  assert.equal(findPeriod(1300, periods)?.key, 'evening');
  assert.equal(findPeriod(1340, periods)?.key, 'night');
});

test('advanceWeekday 跨周', () => {
  assert.equal(advanceWeekday('mon', 1), 'tue');
  assert.equal(advanceWeekday('sun', 1), 'mon');
  assert.equal(advanceWeekday('sat', 8), 'sun');
  assert.equal(advanceWeekday('wed', 0), 'wed');
});

test('时间格式化与等待分钟', () => {
  assert.equal(formatTime(0), '00:00');
  assert.equal(formatTime(9 * 60 + 5), '09:05');
  assert.equal(formatTime(1440 + 61), '01:01');
  assert.equal(formatTime(-61), '22:59');
  assert.equal(minutesUntil(540, 480), 60);
  assert.equal(minutesUntil(480, 540), 1380);
  assert.equal(minutesUntil(480, 480), 0);
  assert.equal(formatDuration(45), '45 分钟');
  assert.equal(formatDuration(120), '2 小时');
  assert.equal(formatDuration(125), '2 小时 5 分钟');
});
