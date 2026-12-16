import type {
  ActivityCondition,
  CharacterActivitySlice,
  CharacterCardConfig,
  CharacterRuntimeState,
  FixedRoutine,
  RandomActivityItem,
  ScheduleOverride,
  WeightModifier,
  WorldState,
} from '../../types/schema.js';
import { createRng, hashSeed, pickDurationWithSeed, weightedPickWithSeed } from '../../utils/seeded_rng.js';
import { isTimeInRange, rangeToAbsMinutes, toAbsMinutes } from '../../utils/time.js';
import type { WorldMap } from '../../core/world_map/map.js';

export interface ActiveOverride {
  override: ScheduleOverride;
  startAbs: number;
  endAbs: number;
}

/** 第 2 步：找到当前生效的约定/剧情覆盖（支持跨午夜）。多个同时生效时取最新创建的。 */
export function findActiveOverride(overrides: readonly ScheduleOverride[], world: WorldState): ActiveOverride | null {
  const nowAbs = toAbsMinutes(world.day, world.time_minutes);
  let best: ActiveOverride | null = null;
  for (const override of overrides) {
    const { startAbs, endAbs } = rangeToAbsMinutes(override.target_day, override.start_minutes, override.end_minutes);
    if (nowAbs < startAbs || nowAbs >= endAbs) continue;
    if (!best || (override.created_at_abs_minutes ?? -Infinity) >= (best.override.created_at_abs_minutes ?? -Infinity)) {
      best = { override, startAbs, endAbs };
    }
  }
  return best;
}

/** 第 3 步：按星期与时段匹配固定作息（区间支持跨零点） */
export function findMatchingRoutine(
  routines: readonly FixedRoutine[],
  weekday: WorldState['weekday'],
  time_minutes: number,
): FixedRoutine | undefined {
  return routines.find((r) => r.weekdays.includes(weekday) && isTimeInRange(time_minutes, r.start_minutes, r.end_minutes));
}

/** 固定作息结束时刻的绝对分钟（跨零点自动落到次日） */
export function calcRoutineEndAbs(day: number, time_minutes: number, end_minutes: number): number {
  if (end_minutes > time_minutes) return toAbsMinutes(day, end_minutes);
  return toAbsMinutes(day + 1, end_minutes);
}

/**
 * 逻辑地点别名解析：
 *  - @home / @workplace / @favorite_cafe 等 → location_anchors 查表
 *  - @player_district_public → 玩家所在 district 下 privacy !== private 且当前开放的地点随机择一
 *  - 无 @ 前缀 → 视为原始 location_id
 */
export function resolveLocationAlias(
  ref: string,
  anchors: Record<string, string>,
  world: WorldState,
  map: WorldMap,
  seedCharacterId = '',
): string {
  const fallback = (): string => anchors['@home'] ?? world.player_location_id;

  if (ref === '@player_district_public') {
    const districtId = map.getDistrictIdOf(world.player_location_id);
    const candidates = districtId ? map.getPublicOpenPlacesInDistrict(districtId, world) : [];
    if (candidates.length > 0) {
      const rng = createRng(
        hashSeed(world.world_id, seedCharacterId, world.day, Math.floor(world.time_minutes / 30), '@player_district_public'),
      );
      return rng.pick(candidates).id;
    }
    return fallback();
  }

  if (ref === '@player_location') {
    return world.player_location_id;
  }

  if (ref.startsWith('@')) {
    const mapped = anchors[ref];
    if (mapped && map.resolve(mapped)) return mapped;
    return fallback();
  }

  return ref;
}

/** 判断单个行动条件是否成立 */
export function checkCondition(
  condition: ActivityCondition,
  world: WorldState,
  charState: CharacterRuntimeState,
  map: WorldMap,
  anchors: Record<string, string>,
): boolean {
  switch (condition.type) {
    case 'period_in':
      return condition.periods.includes(world.period);
    case 'period_not_in':
      return !condition.periods.includes(world.period);
    case 'weather_in':
      return condition.weathers.includes(world.weather);
    case 'weather_not_in':
      return !condition.weathers.includes(world.weather);
    case 'weekday_in':
      return condition.weekdays.includes(world.weekday);
    case 'relationship_min':
      return charState.relationship.attributes[condition.attribute] >= condition.value;
    case 'relationship_max':
      return charState.relationship.attributes[condition.attribute] <= condition.value;
    case 'flag_present':
      return charState.relationship.flags.includes(condition.flag);
    case 'flag_absent':
      return !charState.relationship.flags.includes(condition.flag);
    case 'location_open': {
      const loc = condition.location_ref.startsWith('@')
        ? anchors[condition.location_ref]
        : condition.location_ref;
      if (!loc) return false;
      return map.isOpen(loc, world);
    }
    case 'player_location_is':
      return world.player_location_id === condition.location_id;
    default:
      return false;
  }
}

export function checkConditions(
  conditions: readonly ActivityCondition[],
  world: WorldState,
  charState: CharacterRuntimeState,
  map: WorldMap,
  anchors: Record<string, string>,
): boolean {
  return conditions.every((c) => checkCondition(c, world, charState, map, anchors));
}

/** 对基础权重依次应用所有命中条件的乘数（结果不会小于 0） */
export function applyWeightModifiers(
  baseWeight: number,
  modifiers: readonly WeightModifier[],
  world: WorldState,
  charState: CharacterRuntimeState,
  map: WorldMap,
  anchors: Record<string, string>,
): number {
  let weight = Number.isFinite(baseWeight) ? baseWeight : 0;
  for (const modifier of modifiers) {
    if (checkConditions(modifier.when, world, charState, map, anchors)) {
      weight *= modifier.multiplier;
    }
  }
  return Number.isFinite(weight) && weight > 0 ? weight : 0;
}

/** 第 5 步保底：回到 @home 休息（绝不返回 undefined） */
export function buildFallbackHomeSlice(charId: string, homeLocationId: string, validUntilAbs: number): CharacterActivitySlice {
  return {
    character_id: charId,
    location_id: homeLocationId,
    source: 'fallback_home',
    activity: '在家休息',
    availability: 'available',
    scene_seed: '在家里安静地休息，屋里只有窗外的风声。',
    valid_until_abs_minutes: validUntilAbs,
  };
}

/**
 * 角色自主行动切片（对应蓝图 2.3 的 5 步优先级）：
 *  1. 仍有效的旧切片直接复用（防止高频瞬移），除非有新的 ScheduleOverride 生效
 *  2. ScheduleOverride（约定/剧情）最高优先级
 *  3. 固定作息 fixed_routines
 *  4. 空闲时段按 seed 加权随机（random_activity_pool）
 *  5. @home 保底
 */
export function resolveCharacterSlice(
  charId: string,
  world: WorldState,
  charState: CharacterRuntimeState,
  card: CharacterCardConfig,
  map: WorldMap,
): CharacterActivitySlice {
  const nowAbs = toAbsMinutes(world.day, world.time_minutes);
  const schedule = card.schedule;
  const anchors = schedule.location_anchors;
  const activeOverride = findActiveOverride(charState.schedule_overrides, world);

  // 第 1 步：复用仍有效的切片
  const current = charState.activity_slice;
  if (current && nowAbs < current.valid_until_abs_minutes) {
    // 没有覆盖，或当前切片已经反映了这个覆盖（同 override_id）→ 直接复用
    if (!activeOverride) return current;
    if (current.source === 'schedule_override' && current.override_id === activeOverride.override.override_id) {
      return current;
    }
  }

  // 第 2 步：约定/剧情日程覆盖
  if (activeOverride) {
    const o = activeOverride.override;
    return {
      character_id: charId,
      location_id: o.location_id,
      source: 'schedule_override',
      activity: o.activity,
      availability: o.availability ?? 'available',
      scene_seed: `正按照约定在${map.getName(o.location_id)}${o.activity}`,
      valid_until_abs_minutes: activeOverride.endAbs,
      override_id: o.override_id,
    };
  }

  // 第 3 步：固定作息
  const routine = findMatchingRoutine(schedule.fixed_routines, world.weekday, world.time_minutes);
  if (routine) {
    return {
      character_id: charId,
      location_id: resolveLocationAlias(routine.location_ref, anchors, world, map, charId),
      source: 'fixed_routine',
      activity: routine.activity,
      availability: routine.availability,
      scene_seed: routine.scene_seed,
      valid_until_abs_minutes: calcRoutineEndAbs(world.day, world.time_minutes, routine.end_minutes),
    };
  }

  // 第 4 步：空闲时段加权随机行为池
  const candidates = schedule.random_activity_pool
    .filter((item) => checkConditions(item.conditions, world, charState, map, anchors))
    .map((item) => ({
      item,
      weight: applyWeightModifiers(item.base_weight, item.weight_modifiers, world, charState, map, anchors),
    }))
    .filter((x) => x.weight > 0);

  if (candidates.length > 0) {
    const picked = weightedPickWithSeed(candidates, hashSeed(world.world_id, charId, world.day, Math.floor(world.time_minutes / 30)));
    if (picked) {
      const duration = pickDurationWithSeed(
        picked.item.duration_range_minutes,
        hashSeed(charId, nowAbs),
      );
      return {
        character_id: charId,
        location_id: resolveLocationAlias(picked.item.location_ref, anchors, world, map, charId),
        source: 'random_activity',
        activity: picked.item.activity,
        availability: picked.item.availability,
        scene_seed: picked.item.scene_seed,
        valid_until_abs_minutes: nowAbs + duration,
      };
    }
  }

  // 第 5 步：保底
  const home = anchors['@home'] && map.resolve(anchors['@home']) ? anchors['@home'] : world.player_location_id;
  return buildFallbackHomeSlice(charId, home, nowAbs + 60);
}

/** 让角色刷新切片并回写运行时状态（便于内核与测试复用） */
export function refreshCharacterSlice(
  world: WorldState,
  charState: CharacterRuntimeState,
  card: CharacterCardConfig,
  map: WorldMap,
): CharacterActivitySlice {
  const slice = resolveCharacterSlice(charState.character_id, world, charState, card, map);
  // 校验地点合法性；非法时退回保底（避免把未知 id 写入状态）
  if (!map.resolve(slice.location_id)) {
    const home = card.schedule.location_anchors['@home'] && map.resolve(card.schedule.location_anchors['@home']!)
      ? card.schedule.location_anchors['@home']!
      : world.player_location_id;
    const fallback = buildFallbackHomeSlice(charState.character_id, home, toAbsMinutes(world.day, world.time_minutes) + 60);
    charState.activity_slice = fallback;
    charState.location_id = fallback.location_id;
    charState.availability = fallback.availability;
    return fallback;
  }
  charState.activity_slice = slice;
  charState.location_id = slice.location_id;
  charState.availability = slice.availability;
  return slice;
}

/** 供调试/测试：列出当前所有有效候选及权重 */
export function listWeightedCandidates(
  charState: CharacterRuntimeState,
  card: CharacterCardConfig,
  world: WorldState,
  map: WorldMap,
): Array<{ item: RandomActivityItem; weight: number }> {
  const anchors = card.schedule.location_anchors;
  return card.schedule.random_activity_pool
    .filter((item) => checkConditions(item.conditions, world, charState, map, anchors))
    .map((item) => ({
      item,
      weight: applyWeightModifiers(item.base_weight, item.weight_modifiers, world, charState, map, anchors),
    }))
    .filter((x) => x.weight > 0);
}
