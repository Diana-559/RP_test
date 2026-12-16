import type {
  WeatherRule,
  Weekday,
  WorldConfig,
  WorldState,
  WorldTimeDelta,
} from '../../types/schema.js';
import {
  MINUTES_PER_DAY,
  WEEKDAYS,
  advanceWeekday,
  fromAbsMinutes,
  matchPeriod,
  toAbsMinutes,
} from '../../utils/time.js';
import { createRng, hashSeed } from '../../utils/seeded_rng.js';

export interface AdvanceTimeOutput {
  nextState: WorldState;
  delta: WorldTimeDelta;
}

/**
 * 根据世界配置初始化初始时钟状态。
 * 若只给了 start.day 没给 weekday，则按“第 1 天 = 周一”推导，保证星期与天数自洽。
 */
export function createInitialWorldState(world: WorldConfig): WorldState {
  const start = world.start ?? {};
  const day = Math.max(1, Math.floor(start.day ?? 1));
  const weekday: Weekday = start.weekday ?? WEEKDAYS[(day - 1) % 7];
  const time_minutes = ((Math.round(start.time_minutes ?? 480) % MINUTES_PER_DAY) + MINUTES_PER_DAY) % MINUTES_PER_DAY;
  const period = matchPeriod(time_minutes, world.periods);
  const weather = start.weather ?? 'sunny';
  return {
    world_id: world.world_id,
    day,
    weekday,
    time_minutes,
    period,
    weather,
    player_location_id: world.starting_location_id,
  };
}

/**
 * 按规则概率矩阵抽取下一时段天气。
 * 先找 from_weather 与 period 都匹配的规则；若没有，放宽到只匹配 from_weather；
 * 仍没有则保持当前天气。随机数由 (salt, 下一日, 下一时段, 当前天气) 确定，保证可复现。
 */
export function rollWeather(
  currentWeather: string,
  nextDay: number,
  nextPeriod: string,
  rules: readonly WeatherRule[],
  salt: string | number = 'weather',
): string {
  const pickRules = (matchPeriodStrict: boolean): WeatherRule[] =>
    rules.filter(
      (r) =>
        (r.from_weather === '*' || r.from_weather === currentWeather) &&
        (!matchPeriodStrict || r.period === undefined || r.period === nextPeriod),
    );

  let matched = pickRules(true);
  if (matched.length === 0) matched = pickRules(false);
  if (matched.length === 0) return currentWeather;

  const choices: Array<{ weather: string; weight: number }> = [];
  for (const rule of matched) {
    for (const choice of rule.choices) {
      if (choice.weight > 0 && Number.isFinite(choice.weight)) {
        choices.push({ weather: choice.weather, weight: choice.weight });
      }
    }
  }
  if (choices.length === 0) return currentWeather;

  const rng = createRng(hashSeed(salt, nextDay, nextPeriod, currentWeather));
  const picked = rng.weightedPick(choices, (c) => c.weight);
  return picked?.weather ?? currentWeather;
}

/**
 * 世界时钟推进（对应蓝图 2.1）。
 * - 所有比较基于绝对分钟，不会出现跨午夜比较 Bug。
 * - 跨日或跨时段时按 seed 重新抽取天气；否则天气保持不变。
 * - deltaMinutes 为负数按 0 处理，小数四舍五入。
 *
 * @param seedSalt 可选种子盐（内核传 session_id 可让天气随存档变化；默认用 world_id）
 */
export function advanceTime(
  state: WorldState,
  deltaMinutes: number,
  worldConfig: WorldConfig,
  seedSalt: string | number = state.world_id,
): AdvanceTimeOutput {
  const prevAbs = toAbsMinutes(state.day, state.time_minutes);
  const nextAbs = prevAbs + Math.max(0, Math.round(deltaMinutes));
  const { day: nextDay, time_minutes: nextTime } = fromAbsMinutes(nextAbs);
  const daysCrossed = nextDay - state.day;
  const nextWeekday = advanceWeekday(state.weekday, daysCrossed);
  const nextPeriod = matchPeriod(nextTime, worldConfig.periods);

  const willRerollWeather = daysCrossed > 0 || nextPeriod !== state.period;
  const nextWeather = willRerollWeather
    ? rollWeather(state.weather, nextDay, nextPeriod, worldConfig.weather_rules, seedSalt)
    : state.weather;

  return {
    nextState: {
      ...state,
      day: nextDay,
      weekday: nextWeekday,
      time_minutes: nextTime,
      period: nextPeriod,
      weather: nextWeather,
    },
    delta: {
      prevAbs,
      nextAbs,
      elapsedMinutes: nextAbs - prevAbs,
      daysCrossed,
      periodChanged: nextPeriod !== state.period,
      prevPeriod: state.period,
      nextPeriod,
      prevWeather: state.weather,
      nextWeather,
    },
  };
}

/** 当前世界状态的绝对分钟 */
export function currentAbs(state: Pick<WorldState, 'day' | 'time_minutes'>): number {
  return toAbsMinutes(state.day, state.time_minutes);
}

/**
 * 把目标时刻（可跨到未来某天）换算成绝对分钟。
 * 若目标时刻早于当前时刻，默认顺延到下一个周期（每天一次）。
 */
export function nextOccurrenceAbs(state: WorldState, targetDay: number, targetTimeMinutes: number): number {
  return toAbsMinutes(Math.max(state.day, targetDay), targetTimeMinutes);
}
