import test from 'node:test';
import assert from 'node:assert/strict';
import { loadDemo, makeCharacterState, makeWorldAt, initialWorld, cloneJson } from './helpers.js';
import { advanceTime, createInitialWorldState, rollWeather } from '../src/core/world_clock/clock.js';
import { WorldMap } from '../src/core/world_map/map.js';
import {
  applyWeightModifiers,
  calcRoutineEndAbs,
  checkConditions,
  findActiveOverride,
  findMatchingRoutine,
  refreshCharacterSlice,
  resolveCharacterSlice,
  resolveLocationAlias,
} from '../src/modules/npc_autonomy/engine.js';
import { toAbsMinutes, advanceWeekday } from '../src/utils/time.js';
import type { ScheduleOverride } from '../src/types/schema.js';

test('WorldClock：初始状态与推进 30 分钟（不跨时段）', () => {
  const demo = loadDemo();
  const state = createInitialWorldState(demo.world);
  assert.equal(state.day, 1);
  assert.equal(state.weekday, 'fri');
  assert.equal(state.time_minutes, 1110);
  assert.equal(state.period, 'evening');
  assert.equal(state.weather, 'sunny');
  assert.equal(state.player_location_id, 'place_blue_cafe');

  const { nextState, delta } = advanceTime(state, 30, demo.world);
  assert.equal(nextState.time_minutes, 1140);
  assert.equal(nextState.day, 1);
  assert.equal(nextState.weekday, 'fri');
  assert.equal(nextState.period, 'evening');
  assert.equal(nextState.weather, state.weather);
  assert.equal(delta.elapsedMinutes, 30);
  assert.equal(delta.daysCrossed, 0);
  assert.equal(delta.periodChanged, false);
  assert.equal(delta.prevAbs, 1110);
  assert.equal(delta.nextAbs, 1140);
  // 原状态不可变
  assert.equal(state.time_minutes, 1110);
});

test('WorldClock：跨时段刷新天气，跨日切换星期与时段', () => {
  const demo = loadDemo();
  const state = createInitialWorldState(demo.world);

  // 18:30 + 120 = 20:30 → 进入 night
  const hourLater = advanceTime(state, 120, demo.world);
  assert.equal(hourLater.nextState.day, 1);
  assert.equal(hourLater.nextState.time_minutes, 1230);
  assert.equal(hourLater.nextState.period, 'night');
  assert.equal(hourLater.delta.periodChanged, true);
  assert.equal(hourLater.delta.daysCrossed, 0);
  assert.equal(
    hourLater.nextState.weather,
    rollWeather(state.weather, 1, 'night', demo.world.weather_rules, state.world_id),
  );

  // 18:30 + 360 = 次日 00:30
  const nextDay = advanceTime(state, 360, demo.world);
  assert.equal(nextDay.nextState.day, 2);
  assert.equal(nextDay.nextState.time_minutes, 30);
  assert.equal(nextDay.nextState.weekday, 'sat');
  assert.equal(nextDay.nextState.period, 'late_night');
  assert.equal(nextDay.delta.daysCrossed, 1);
  assert.equal(
    nextDay.nextState.weather,
    rollWeather(state.weather, 2, 'late_night', demo.world.weather_rules, state.world_id),
  );

  // 连续推进 3 天：星期与天数同步
  const threeDays = advanceTime(state, 3 * 1440 + 30, demo.world);
  assert.equal(threeDays.nextState.day, 4);
  assert.equal(threeDays.nextState.weekday, advanceWeekday('fri', 3));
  assert.equal(threeDays.nextState.time_minutes, 1140);
  assert.equal(threeDays.delta.daysCrossed, 3);
});

test('WorldClock：负值与小数保护、确定性、session 种子', () => {
  const demo = loadDemo();
  const state = createInitialWorldState(demo.world);
  const neg = advanceTime(state, -60, demo.world);
  assert.equal(neg.nextState.time_minutes, state.time_minutes);
  assert.equal(neg.delta.elapsedMinutes, 0);
  assert.equal(neg.nextState.weather, state.weather);

  const frac = advanceTime(state, 30.6, demo.world);
  assert.equal(frac.delta.elapsedMinutes, 31);
  assert.equal(frac.nextState.time_minutes, 1141);

  const a = advanceTime(state, 400, demo.world, 'session_a');
  const b = advanceTime(state, 400, demo.world, 'session_a');
  const c = advanceTime(state, 400, demo.world, 'session_b');
  assert.deepEqual(a.nextState, b.nextState);
  assert.deepEqual(a.delta, b.delta);
  // 不同 seed 可能抽到不同天气，但都必须是合法结果
  assert.ok(demo.world.weather_rules.some((r) => r.choices.some((ch) => ch.weather === c.nextState.weather)));
});

test('rollWeather：相同输入可复现，结果限定在匹配规则内', () => {
  const demo = loadDemo();
  const rules = demo.world.weather_rules;
  const first = rollWeather('sunny', 2, 'night', rules, 'seed');
  const second = rollWeather('sunny', 2, 'night', rules, 'seed');
  assert.equal(first, second);
  const allowed = new Set<string>();
  for (const rule of rules) {
    if ((rule.from_weather === '*' || rule.from_weather === 'sunny') && (rule.period === undefined || rule.period === 'night')) {
      for (const ch of rule.choices) allowed.add(ch.weather);
    }
  }
  assert.ok(allowed.has(first));
  // 没有任何规则匹配时保持当前天气
  assert.equal(rollWeather('snowy', 1, 'night', [], 'seed'), 'snowy');
  // 找不到 from_weather 匹配规则时，放宽到只按时段匹配通配规则
  assert.ok(allowed.has(rollWeather('snowy', 1, 'night', rules, 'seed')));
});

test('WorldMap：同地点 0 分钟、同 place 内固定 1 分钟', () => {
  const { map } = loadDemo();
  assert.equal(map.commuteMinutes('place_blue_cafe', 'place_blue_cafe'), 0);
  assert.equal(map.commuteMinutes('zone_cafe_window', 'zone_cafe_counter'), 1);
  assert.equal(map.commuteMinutes('zone_cafe_window', 'place_blue_cafe'), 1);
  assert.equal(map.commuteMinutes('place_blue_cafe', 'zone_cafe_second_floor'), 1);
  assert.equal(map.resolve('zone_cafe_window')?.kind, 'zone');
  assert.equal(map.resolve('zone_cafe_window')?.node_id, 'place_blue_cafe');
  assert.equal(map.getName('zone_cafe_window'), '靠窗角落');
});

test('WorldMap：Dijkstra 步行/公交最短路与 transit 回退 walk', () => {
  const { map } = loadDemo();
  // 蓝鲸咖啡馆 → 你的出租屋
  assert.equal(map.commuteMinutes('place_blue_cafe', 'place_player_home', 'walk'), 5);
  assert.equal(map.commuteMinutes('place_blue_cafe', 'place_player_home', 'transit'), 2);
  const homeToLibraryWalk = map.findRoute('place_player_home', 'place_library', 'walk');
  assert.equal(homeToLibraryWalk.found, true);
  assert.equal(homeToLibraryWalk.minutes, 13);
  const homeToLibraryTransit = map.findRoute('zone_player_room', 'place_library', 'transit');
  assert.equal(homeToLibraryTransit.minutes, 5);
  // 出租屋 → 图书馆公交：出租屋 → 中心城区 → 图书馆
  assert.deepEqual(homeToLibraryTransit.path, ['place_player_home', 'd_downtown', 'place_library']);
  // 跨层级：中心城区 → 林夏公寓
  assert.equal(map.commuteMinutes('d_downtown', 'place_lin_home', 'walk'), 35);
  assert.equal(map.commuteMinutes('d_downtown', 'place_lin_home', 'transit'), 14);
  // transit_minutes = null 时回退 walk_minutes：两间公寓之间的边只定义了步行 6 分钟
  assert.equal(map.commuteMinutes('place_lin_home', 'place_zhou_home', 'walk'), 6);
  assert.equal(map.commuteMinutes('place_lin_home', 'place_zhou_home', 'transit'), 6);
  // 酒馆 → 旧码头：直达边公交回退为 8 分钟，但经老港区中转（2+5）更短，Dijkstra 取 7
  assert.equal(map.commuteMinutes('place_harbor_bar', 'place_old_pier', 'walk'), 8);
  assert.equal(map.commuteMinutes('place_harbor_bar', 'place_old_pier', 'transit'), 7);
  // 网络内任意两节点可达
  for (const id of ['place_old_pier', 'place_lin_home', 'place_zhou_home', 'place_central_park']) {
    assert.ok(Number.isFinite(map.commuteMinutes('zone_cafe_window', id, 'walk')));
  }
  // 未知地点
  const bad = map.findRoute('place_blue_cafe', 'not_exist');
  assert.equal(bad.found, false);
  assert.equal(bad.minutes, Infinity);
});

test('WorldMap：营业时间（含跨零点）与跨区联通', () => {
  const { map } = loadDemo();
  // 蓝鲸咖啡馆 08:00–22:00
  assert.equal(map.isOpen('place_blue_cafe', { time_minutes: 480 }), true);
  assert.equal(map.isOpen('place_blue_cafe', { time_minutes: 1319 }), true);
  assert.equal(map.isOpen('place_blue_cafe', { time_minutes: 1320 }), false);
  assert.equal(map.isOpen('zone_cafe_window', { time_minutes: 1320 }), false);
  // 老港酒馆 20:00–次日 02:00
  assert.equal(map.isOpen('place_harbor_bar', { time_minutes: 1200 }), true);
  assert.equal(map.isOpen('place_harbor_bar', { time_minutes: 60 }), true);
  assert.equal(map.isOpen('place_harbor_bar', { time_minutes: 119 }), true);
  assert.equal(map.isOpen('place_harbor_bar', { time_minutes: 120 }), false);
  assert.equal(map.isOpen('place_harbor_bar', { time_minutes: 780 }), false);
  // 行政区与全天开放地点
  assert.equal(map.isOpen('d_downtown', { time_minutes: 3 }), true);
  assert.equal(map.isOpen('place_central_park', { time_minutes: 3 }), true);
  assert.equal(map.isOpen('no_such_place', { time_minutes: 3 }), false);
  // 玩家所在 district 的开放且非 private 地点
  const atEvening = map.getPublicOpenPlacesInDistrict('d_downtown', { time_minutes: 1110 });
  assert.deepEqual(
    atEvening.map((p) => p.id).sort(),
    ['place_blue_cafe', 'place_central_park', 'place_library', 'place_qiming_office', 'place_tide_office'],
  );
  const lateNight = map.getPublicOpenPlacesInDistrict('d_downtown', { time_minutes: 1380 });
  assert.deepEqual(lateNight.map((p) => p.id), ['place_central_park']);
});

test('WorldMap.canEnter：营业时间、permission_required 的 min_trust 与 or_flags', () => {
  const demo = loadDemo();
  const lin = makeCharacterState(demo.cards.char_lin);
  const characters = { char_lin: lin };

  // 咖啡馆：21:00 可进，23:00 关门
  assert.equal(demo.map.canEnter('place_blue_cafe', { time_minutes: 1260 }, characters).allowed, true);
  const closed = demo.map.canEnter('zone_cafe_window', { time_minutes: 1380 }, characters);
  assert.equal(closed.allowed, false);
  assert.match(closed.reason ?? '', /不营业/);
  // 酒馆跨零点
  assert.equal(demo.map.canEnter('place_harbor_bar', { time_minutes: 60 }, characters).allowed, true);
  assert.equal(demo.map.canEnter('place_harbor_bar', { time_minutes: 600 }, characters).allowed, false);
  // 公共地点与行政区
  assert.equal(demo.map.canEnter('d_harbor', { time_minutes: 600 }, characters).allowed, true);
  assert.equal(demo.map.canEnter('place_central_park', { time_minutes: 600 }, characters).allowed, true);
  // 林夏公寓：初始 trust 16 < 50，被拒并提示邀请
  const denied = demo.map.canEnter('zone_lin_living_room', { time_minutes: 1000 }, characters);
  assert.equal(denied.allowed, false);
  assert.equal(denied.reason, '林夏还没有邀请你去她的公寓。');
  // trust 达标即可进入
  lin.relationship.attributes.trust = 50;
  assert.equal(demo.map.canEnter('place_lin_home', { time_minutes: 1000 }, characters).allowed, true);
  // 或命中 or_flags 也可进入（即使 trust 低）
  lin.relationship.attributes.trust = 10;
  lin.relationship.flags.push('invited_to_lin_home');
  assert.equal(demo.map.canEnter('place_lin_home', { time_minutes: 1000 }, characters).allowed, true);
  // 未知地点
  assert.equal(demo.map.canEnter('nowhere', { time_minutes: 1000 }, characters).allowed, false);
});

test('NPC 自主：固定作息优先级与跨零点切片有效期', () => {
  const demo = loadDemo();
  const lin = makeCharacterState(demo.cards.char_lin);

  // 周五 09:30 → r_lin_work_am
  const morning = makeWorldAt(570, { day: 1, weekday: 'fri' });
  const work = resolveCharacterSlice('char_lin', morning, lin, demo.cards.char_lin, demo.map);
  assert.equal(work.source, 'fixed_routine');
  assert.equal(work.location_id, 'place_qiming_office');
  assert.equal(work.availability, 'busy');
  assert.match(work.activity, /方案/);
  assert.equal(work.valid_until_abs_minutes, toAbsMinutes(1, 720));

  // 周五 12:00 → r_lin_lunch
  const noon = makeWorldAt(720, { day: 1, weekday: 'fri' });
  const lunch = resolveCharacterSlice('char_lin', noon, lin, demo.cards.char_lin, demo.map);
  assert.equal(lunch.location_id, 'place_blue_cafe');
  assert.equal(lunch.valid_until_abs_minutes, toAbsMinutes(1, 780));

  // 周六 01:00 → 跨零点的睡觉作息，valid_until 落到当天 07:00
  const lateNight = makeWorldAt(60, { day: 2, weekday: 'sat' });
  const sleep = resolveCharacterSlice('char_lin', lateNight, lin, demo.cards.char_lin, demo.map);
  assert.equal(sleep.source, 'fixed_routine');
  assert.equal(sleep.availability, 'sleeping');
  assert.equal(sleep.location_id, 'place_lin_home');
  assert.equal(sleep.valid_until_abs_minutes, toAbsMinutes(2, 420));

  // 23:40 同样匹配跨零点睡觉作息，结束时间在次日
  const beforeMidnight = makeWorldAt(1420, { day: 1, weekday: 'fri' });
  const sleep2 = resolveCharacterSlice('char_lin', beforeMidnight, lin, demo.cards.char_lin, demo.map);
  assert.equal(sleep2.availability, 'sleeping');
  assert.equal(sleep2.valid_until_abs_minutes, toAbsMinutes(2, 420));

  // 18:30 周五空闲 → 随机池（无固定作息）
  const evening = makeWorldAt(1110, { day: 1, weekday: 'fri' });
  assert.equal(findMatchingRoutine(demo.cards.char_lin.schedule.fixed_routines, 'fri', 1110), undefined);
});

test('NPC 自主：有效期内复用切片防止瞬移，过期后重算', () => {
  const demo = loadDemo();
  const lin = makeCharacterState(demo.cards.char_lin);
  const world = makeWorldAt(570, { day: 1, weekday: 'fri' });
  const first = resolveCharacterSlice('char_lin', world, lin, demo.cards.char_lin, demo.map);
  lin.activity_slice = first;
  lin.location_id = first.location_id;
  // 10:00 仍在有效期内 → 同一个切片对象
  const later = makeWorldAt(600, { day: 1, weekday: 'fri' });
  const reused = resolveCharacterSlice('char_lin', later, lin, demo.cards.char_lin, demo.map);
  assert.equal(reused, first);
  // 到 12:00 过期 → 重新解析为午休切片
  const expired = makeWorldAt(720, { day: 1, weekday: 'fri' });
  const next = resolveCharacterSlice('char_lin', expired, lin, demo.cards.char_lin, demo.map);
  assert.notEqual(next, first);
  assert.equal(next.location_id, 'place_blue_cafe');
  assert.equal(next.activity, '在蓝鲸咖啡馆吃午饭，边吃边翻速写本');
});

test('NPC 自主：ScheduleOverride 最高优先级、更高优先级覆盖与跨午夜生效', () => {
  const demo = loadDemo();
  const lin = makeCharacterState(demo.cards.char_lin);
  const baseWorld = makeWorldAt(570, { day: 1, weekday: 'fri' });
  const routineSlice = resolveCharacterSlice('char_lin', baseWorld, lin, demo.cards.char_lin, demo.map);
  lin.activity_slice = routineSlice;

  const override: ScheduleOverride = {
    override_id: 'ov1',
    location_id: 'place_blue_cafe',
    activity: '见你',
    target_day: 1,
    start_minutes: 540,
    end_minutes: 660,
    availability: 'available',
    source: 'promise',
    created_at_abs_minutes: 545,
  };
  lin.schedule_overrides.push(override);
  const active = findActiveOverride(lin.schedule_overrides, baseWorld);
  assert.equal(active?.override.override_id, 'ov1');
  assert.equal(active?.endAbs, toAbsMinutes(1, 660));

  // 旧固定作息切片仍在有效期内，但新 override 生效 → 必须重算
  const sliced = resolveCharacterSlice('char_lin', baseWorld, lin, demo.cards.char_lin, demo.map);
  assert.equal(sliced.source, 'schedule_override');
  assert.equal(sliced.location_id, 'place_blue_cafe');
  assert.equal(sliced.override_id, 'ov1');
  assert.equal(sliced.valid_until_abs_minutes, toAbsMinutes(1, 660));
  assert.equal(sliced.scene_seed, '正按照约定在蓝鲸咖啡馆见你');

  // 10:30 仍有效 → 复用同一个 override 切片
  lin.activity_slice = sliced;
  const sameOverride = resolveCharacterSlice('char_lin', makeWorldAt(630, { day: 1, weekday: 'fri' }), lin, demo.cards.char_lin, demo.map);
  assert.equal(sameOverride, sliced);

  // 新的 override（10:30 生效）应覆盖旧的
  lin.schedule_overrides.push({
    override_id: 'ov2',
    location_id: 'place_old_pier',
    activity: '临时看海',
    target_day: 1,
    start_minutes: 630,
    end_minutes: 720,
    source: 'story',
    created_at_abs_minutes: 629,
  });
  const world1030 = makeWorldAt(630, { day: 1, weekday: 'fri' });
  const newer = resolveCharacterSlice('char_lin', world1030, lin, demo.cards.char_lin, demo.map);
  assert.equal(newer.override_id, 'ov2');
  assert.equal(newer.location_id, 'place_old_pier');

  // 过期后回落到固定作息
  const afterOverride = makeWorldAt(720, { day: 1, weekday: 'fri' });
  const fallback = resolveCharacterSlice('char_lin', afterOverride, lin, demo.cards.char_lin, demo.map);
  assert.equal(fallback.source, 'fixed_routine');
  assert.equal(fallback.location_id, 'place_blue_cafe');

  // 跨午夜 override：第 1 天 23:00 ~ 次日 01:00，在次日 00:30 生效
  lin.schedule_overrides = [
    {
      override_id: 'ov_midnight',
      location_id: 'place_harbor_bar',
      activity: '说好今晚一起喝一杯',
      target_day: 1,
      start_minutes: 1380,
      end_minutes: 60,
      source: 'promise',
    },
  ];
  const midnight = makeWorldAt(30, { day: 2, weekday: 'sat' });
  const activeMid = findActiveOverride(lin.schedule_overrides, midnight);
  assert.equal(activeMid?.override.override_id, 'ov_midnight');
  assert.equal(activeMid?.endAbs, toAbsMinutes(2, 60));
  const midSlice = resolveCharacterSlice('char_lin', midnight, lin, demo.cards.char_lin, demo.map);
  assert.equal(midSlice.source, 'schedule_override');
  assert.equal(midSlice.valid_until_abs_minutes, toAbsMinutes(2, 60));
});

test('NPC 自主：空闲随机池按 seed 可复现，切片有效期来自 duration_range', () => {
  const demo = loadDemo();
  const world = makeWorldAt(1110, { day: 1, weekday: 'fri' }); // 18:30 周五
  const linA = makeCharacterState(demo.cards.char_lin);
  const linB = makeCharacterState(demo.cards.char_lin);
  const sliceA = resolveCharacterSlice('char_lin', world, linA, demo.cards.char_lin, demo.map);
  const sliceB = resolveCharacterSlice('char_lin', world, linB, demo.cards.char_lin, demo.map);
  assert.equal(sliceA.source, 'random_activity');
  assert.deepEqual(sliceA, sliceB);
  assert.ok(demo.map.resolve(sliceA.location_id));
  const nowAbs = toAbsMinutes(1, 1110);
  const duration = sliceA.valid_until_abs_minutes - nowAbs;
  assert.ok(duration >= 15 && duration <= 90, `duration=${duration}`);
  assert.ok(sliceA.activity.length > 0 && sliceA.scene_seed.length > 0);

  // 22:30 周五：夜晚，只允许夜晚条件满足的行动
  const nightWorld = makeWorldAt(1350, { day: 1, weekday: 'fri' });
  const nightA = resolveCharacterSlice('char_lin', nightWorld, makeCharacterState(demo.cards.char_lin), demo.cards.char_lin, demo.map);
  const nightB = resolveCharacterSlice('char_lin', nightWorld, makeCharacterState(demo.cards.char_lin), demo.cards.char_lin, demo.map);
  assert.deepEqual(nightA, nightB);
  assert.equal(nightA.source, 'random_activity');
  assert.ok(['place_harbor_bar', 'place_qiming_office', 'place_lin_home'].includes(nightA.location_id));

  // 条件与权重修正
  const lin = makeCharacterState(demo.cards.char_lin);
  const anchors = demo.cards.char_lin.schedule.location_anchors;
  assert.equal(
    checkConditions([{ type: 'period_in', periods: ['evening'] }, { type: 'weekday_in', weekdays: ['fri'] }], world, lin, demo.map, anchors),
    true,
  );
  assert.equal(checkConditions([{ type: 'flag_present', flag: 'nope' }], world, lin, demo.map, anchors), false);
  assert.equal(checkConditions([{ type: 'flag_absent', flag: 'nope' }], world, lin, demo.map, anchors), true);
  assert.equal(checkConditions([{ type: 'location_open', location_ref: '@favorite_cafe' }], world, lin, demo.map, anchors), true);
  assert.equal(
    checkConditions([{ type: 'location_open', location_ref: '@favorite_cafe' }], makeWorldAt(1330), lin, demo.map, anchors),
    false,
  );
  assert.equal(checkConditions([{ type: 'relationship_min', attribute: 'trust', value: 16 }], world, lin, demo.map, anchors), true);
  assert.equal(checkConditions([{ type: 'relationship_min', attribute: 'trust', value: 17 }], world, lin, demo.map, anchors), false);
  const weighted = applyWeightModifiers(
    2,
    [
      { when: [{ type: 'weather_in', weathers: ['sunny'] }], multiplier: 1.2 },
      { when: [{ type: 'period_in', periods: ['night'] }], multiplier: 2 },
    ],
    world,
    lin,
    demo.map,
    anchors,
  );
  assert.equal(weighted, 2.4);
  assert.equal(applyWeightModifiers(-5, [], world, lin, demo.map, anchors), 0);
});

test('NPC 自主：地点别名解析与 @player_district_public', () => {
  const demo = loadDemo();
  const lin = demo.cards.char_lin;
  const anchors = lin.schedule.location_anchors;
  const evening = makeWorldAt(1110, { day: 1, weekday: 'fri', player_location_id: 'place_blue_cafe' });
  assert.equal(resolveLocationAlias('@home', anchors, evening, demo.map), 'place_lin_home');
  assert.equal(resolveLocationAlias('@workplace', anchors, evening, demo.map), 'place_qiming_office');
  assert.equal(resolveLocationAlias('@favorite_cafe', anchors, evening, demo.map), 'place_blue_cafe');
  assert.equal(resolveLocationAlias('place_old_pier', anchors, evening, demo.map), 'place_old_pier');
  assert.equal(resolveLocationAlias('@unknown_alias', anchors, evening, demo.map), 'place_lin_home');

  // 玩家在中心城区：只能选该区当前开放且非 private 的地点
  const picked = resolveLocationAlias('@player_district_public', anchors, evening, demo.map, 'char_lin');
  assert.ok(
    ['place_blue_cafe', 'place_central_park', 'place_library', 'place_qiming_office', 'place_tide_office'].includes(picked),
    `picked=${picked}`,
  );
  // 23:00 只有公园开放
  const late = makeWorldAt(1380, { day: 1, weekday: 'fri', player_location_id: 'place_blue_cafe' });
  assert.equal(resolveLocationAlias('@player_district_public', anchors, late, demo.map, 'char_lin'), 'place_central_park');
  // 玩家在山坡住宅区（只有 private 的公寓）→ 回退 @home
  const hill = makeWorldAt(1380, { day: 1, weekday: 'fri', player_location_id: 'place_lin_home' });
  assert.equal(resolveLocationAlias('@player_district_public', anchors, hill, demo.map, 'char_lin'), 'place_lin_home');
});

test('NPC 自主：无任何可用行动时保底 @home，绝不返回 undefined', () => {
  const demo = loadDemo();
  const linCard = cloneJson(demo.cards.char_lin);
  linCard.schedule = { location_anchors: {}, fixed_routines: [], random_activity_pool: [] };
  const lin = makeCharacterState(linCard);
  const world = makeWorldAt(1110, { day: 1, weekday: 'fri', player_location_id: 'place_blue_cafe' });
  const slice = resolveCharacterSlice('char_lin', world, lin, linCard, demo.map);
  assert.equal(slice.source, 'fallback_home');
  assert.equal(slice.location_id, 'place_blue_cafe');
  assert.equal(slice.availability, 'available');
  assert.equal(slice.valid_until_abs_minutes, toAbsMinutes(1, 1110) + 60);
  assert.ok(slice.activity.length > 0);

  // 非法地点（注入坏切片）会被 refresh 修正
  lin.activity_slice = {
    character_id: 'char_lin',
    location_id: 'place_does_not_exist',
    source: 'random_activity',
    activity: 'x',
    availability: 'available',
    scene_seed: 'x',
    valid_until_abs_minutes: toAbsMinutes(1, 1110) + 30,
  };
  const refreshed = refreshCharacterSlice(world, lin, linCard, demo.map);
  assert.equal(refreshed.location_id, 'place_blue_cafe');
  assert.equal(lin.activity_slice?.location_id, 'place_blue_cafe');
});

test('calcRoutineEndAbs：跨零点与当天结束', () => {
  assert.equal(calcRoutineEndAbs(1, 570, 720), toAbsMinutes(1, 720));
  assert.equal(calcRoutineEndAbs(1, 1420, 420), toAbsMinutes(2, 420));
  assert.equal(calcRoutineEndAbs(2, 30, 420), toAbsMinutes(2, 420));
});
