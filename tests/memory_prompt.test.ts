import test from 'node:test';
import assert from 'node:assert/strict';
import { loadDemo, makeSnapshot, makeWorldAt, cloneJson, makeCharacterState } from './helpers.js';
import {
  addMemory,
  applyPromiseUpdates,
  formatPromiseTarget,
  retrieveMemories,
  seedMemories,
  settlePromisesOnTick,
} from '../src/modules/memory/store.js';
import { lastTurnsText, matchLorebook, matchLorebookForHistory } from '../src/modules/lorebook/matcher.js';
import {
  DEFAULT_SLOT_BUDGETS,
  PromptCompiler,
  buildTensionDirectives,
  compilePrompt,
  estimateTokens,
  truncateTextToTokens,
  type PromptCompileContext,
} from '../src/modules/prompt_compiler/compiler.js';
import { findActiveOverride, resolveCharacterSlice } from '../src/modules/npc_autonomy/engine.js';
import { toAbsMinutes } from '../src/utils/time.js';
import type { ChatMessage, GlobalSnapshot, MemoryEntry } from '../src/types/schema.js';

function mem(id: string, summary: string, partial: Partial<MemoryEntry> = {}): MemoryEntry {
  return {
    memory_id: id,
    summary,
    tags: [],
    emotional_weight: 2,
    location_id: null,
    character_ids: ['char_lin'],
    turn_id: 1,
    world_abs_minutes: 100,
    source: 'extraction',
    ...partial,
  };
}

test('记忆：种子记忆与新增记忆（去重、权重钳制、地点回退）', () => {
  const demo = loadDemo();
  const seeds = seedMemories(demo.cards.char_lin, toAbsMinutes(1, 1110));
  assert.equal(seeds.length, 2);
  assert.equal(seeds[0].memory_id, 'seed_char_lin_1');
  assert.equal(seeds[0].source, 'seed');
  assert.deepEqual(seeds[0].character_ids, ['char_lin']);
  assert.equal(seeds[0].location_id, 'place_qiming_office');
  assert.equal(seeds[1].location_id, 'place_blue_cafe');
  assert.ok(seeds[0].summary.includes('滨水文化中心'));

  const memories: MemoryEntry[] = [];
  assert.equal(addMemory(memories, null, { turnId: 1, worldAbsMinutes: 0, characterIds: ['char_lin'] }), null);
  assert.equal(addMemory(memories, { summary: '   ' }, { turnId: 1, worldAbsMinutes: 0, characterIds: ['char_lin'] }), null);
  const added = addMemory(
    memories,
    { summary: '玩家在咖啡馆陪她改方案', tags: ['工作', '工作', '安慰'], emotional_weight: 9, location_id: null },
    { turnId: 3, worldAbsMinutes: 2000, characterIds: ['char_lin', 'char_lin'], locationId: 'place_blue_cafe' },
  );
  assert.ok(added);
  assert.equal(added.summary, '玩家在咖啡馆陪她改方案');
  assert.deepEqual(added.tags, ['工作', '安慰']);
  assert.equal(added.emotional_weight, 5);
  assert.equal(added.location_id, 'place_blue_cafe');
  assert.deepEqual(added.character_ids, ['char_lin']);
  assert.equal(added.turn_id, 3);
  assert.equal(added.world_abs_minutes, 2000);
  assert.equal(added.source, 'extraction');
  // 摘要重复 → 忽略
  assert.equal(
    addMemory(memories, { summary: '玩家在咖啡馆陪她改方案' }, { turnId: 4, worldAbsMinutes: 2100, characterIds: ['char_lin'] }),
    null,
  );
  assert.equal(memories.length, 1);
});

test('记忆检索：地点锚定最多 2 条 + 其他高权重/标签相关最多 2 条，并按角色过滤', () => {
  const memories: MemoryEntry[] = [
    mem('m1', '在蓝鲸咖啡馆聊工作', { location_id: 'place_blue_cafe', tags: ['工作'], emotional_weight: 3, turn_id: 5 }),
    mem('m2', '雨天的咖啡馆', { location_id: 'place_blue_cafe', emotional_weight: 1, turn_id: 1 }),
    mem('m3', '靠窗的第二张桌子', { location_id: 'place_blue_cafe', emotional_weight: 2, turn_id: 2 }),
    mem('m4', '一起赶竞标方案', { location_id: 'place_qiming_office', tags: ['工作', '竞标'], emotional_weight: 4, turn_id: 3 }),
    mem('m5', '安慰她的那晚', { location_id: null, tags: ['安慰'], emotional_weight: 5, turn_id: 4 }),
    mem('m6', '周予知道的咖啡馆八卦', { location_id: 'place_blue_cafe', tags: ['工作'], emotional_weight: 5, character_ids: ['char_zhou'] }),
    mem('m7', '城里的工作机会', { location_id: null, tags: ['工作'], emotional_weight: 2, character_ids: [], turn_id: 2 }),
  ];
  const result = retrieveMemories(memories, {
    locationId: 'place_blue_cafe',
    queryText: '今天的工作和竞标，还有那晚的安慰',
    characterIds: ['char_lin'],
    nowTurn: 10,
  });
  assert.deepEqual(result.location.map((m) => m.memory_id), ['m1', 'm3']);
  assert.deepEqual(result.general.map((m) => m.memory_id), ['m4', 'm5']);
  // 周予的记忆不进入林夏的检索
  assert.ok(![...result.location, ...result.general].some((m) => m.memory_id === 'm6'));
  // 不传角色过滤时，周予记忆可出现
  const unfiltered = retrieveMemories(memories, {
    locationId: 'place_blue_cafe',
    queryText: '工作',
    nowTurn: 10,
  });
  assert.ok(unfiltered.location.some((m) => m.memory_id === 'm6'));
  // 空角色数组 → 只允许全局记忆（character_ids 为空）
  const globalOnly = retrieveMemories(memories, {
    locationId: 'place_qiming_office',
    queryText: '工作 竞标',
    characterIds: [],
  });
  assert.equal(globalOnly.location.length, 0);
  assert.deepEqual(globalOnly.general.map((m) => m.memory_id), ['m7']);
  // 上限可配置
  const limited = retrieveMemories(memories, { locationId: 'place_blue_cafe', maxLocation: 1, maxGeneral: 1, characterIds: ['char_lin'] });
  assert.equal(limited.location.length, 1);
  assert.equal(limited.general.length, 1);
  // 无 query 时也不报错，按权重/时效返回
  const emptyQuery = retrieveMemories(memories, { characterIds: ['char_lin'], nowTurn: 10 });
  assert.equal(emptyQuery.location.length, 0);
  assert.equal(emptyQuery.general.length, 2);
});

test('承诺：create 生成 PromiseRecord 与 ScheduleOverride，重复 create 去重', () => {
  const snapshot: GlobalSnapshot = makeSnapshot({ session_id: 's_promise' });
  const ctx = {
    characterIds: ['char_lin'],
    turnId: 3,
    currentAbsMinutes: toAbsMinutes(1, 1110),
    locationId: 'place_blue_cafe',
  };
  const res = applyPromiseUpdates(
    snapshot.promises,
    snapshot.characters,
    [
      {
        action: 'create',
        content: '明天下午一起看建筑方案',
        made_by: 'player',
        target_day_offset: 1,
        target_time_minutes: 900,
        duration_minutes: 120,
        target_location_id: 'place_blue_cafe',
      },
    ],
    ctx,
  );
  assert.equal(res.created.length, 1);
  const p = res.created[0];
  assert.equal(p.character_id, 'char_lin');
  assert.equal(p.made_by, 'player');
  assert.equal(p.target_day, 2);
  assert.equal(p.target_time_minutes, 900);
  assert.equal(p.target_end_minutes, 1020);
  assert.equal(p.target_location_id, 'place_blue_cafe');
  assert.equal(p.status, 'active');
  assert.equal(p.created_turn_id, 3);
  assert.equal(res.overrides.length, 1);
  const ov = snapshot.characters.char_lin.schedule_overrides[0];
  assert.equal(ov.override_id, `override_${p.promise_id}`);
  assert.equal(ov.source, 'promise');
  assert.equal(ov.promise_id, p.promise_id);
  assert.equal(ov.target_day, 2);
  assert.equal(ov.start_minutes, 900);
  assert.equal(ov.end_minutes, 1020);
  assert.equal(ov.location_id, 'place_blue_cafe');
  assert.match(ov.activity, /明天下午一起看建筑方案/);
  assert.equal(snapshot.characters.char_lin.schedule_overrides.length, 1);

  // 重复创建（同内容、同时间）被忽略
  const dup = applyPromiseUpdates(
    snapshot.promises,
    snapshot.characters,
    [{ action: 'create', content: '明天下午一起看建筑方案', target_day_offset: 1, target_time_minutes: 900 }],
    ctx,
  );
  assert.equal(dup.created.length, 0);
  assert.equal(snapshot.promises.length, 1);
  assert.equal(snapshot.characters.char_lin.schedule_overrides.length, 1);

  // 缺省字段：目标时间取当前时间、时长 60 分钟、地点回退到上下文地点
  const res2 = applyPromiseUpdates(
    snapshot.promises,
    snapshot.characters,
    [{ action: 'create', content: '待会儿再聊', target_day_offset: 0 }],
    ctx,
  );
  const p2 = res2.created[0];
  assert.equal(p2.target_day, 1);
  assert.equal(p2.target_time_minutes, 1110);
  assert.equal(p2.target_end_minutes, 1170);
  assert.equal(p2.target_location_id, 'place_blue_cafe');
  assert.equal(formatPromiseTarget(p2), '第 1 天 18:30（地点：place_blue_cafe）');

  // 没有关联角色 → 忽略并给出 warning
  const res3 = applyPromiseUpdates(snapshot.promises, snapshot.characters, [{ action: 'create', content: '无人认领的约定' }], {
    ...ctx,
    characterIds: [],
  });
  assert.equal(res3.created.length, 0);
  assert.ok(res3.warnings.length > 0);
});

test('承诺：与 NPC 自主引擎联动，约定时间自动走 ScheduleOverride', () => {
  const demo = loadDemo();
  const snapshot = makeSnapshot({ session_id: 's_promise_auto' });
  applyPromiseUpdates(
    snapshot.promises,
    snapshot.characters,
    [{ action: 'create', content: '一起看建筑方案', target_day_offset: 1, target_time_minutes: 900, duration_minutes: 120, target_location_id: 'place_blue_cafe' }],
    { characterIds: ['char_lin'], turnId: 1, currentAbsMinutes: toAbsMinutes(1, 1110), locationId: 'place_blue_cafe' },
  );
  const lin = snapshot.characters.char_lin;
  // 约定开始前 → 不生效
  const before = makeWorldAt(840, { day: 2, weekday: 'sat' });
  assert.equal(findActiveOverride(lin.schedule_overrides, before), null);
  // 约定进行中（周六 16:30）→ 最高优先级切片，覆盖固定作息
  const during = makeWorldAt(990, { day: 2, weekday: 'sat' });
  const active = findActiveOverride(lin.schedule_overrides, during);
  assert.ok(active);
  assert.equal(active?.override.source, 'promise');
  const slice = resolveCharacterSlice('char_lin', during, lin, demo.cards.char_lin, demo.map);
  assert.equal(slice.source, 'schedule_override');
  assert.equal(slice.location_id, 'place_blue_cafe');
  assert.equal(slice.valid_until_abs_minutes, toAbsMinutes(2, 1020));
  assert.equal(slice.override_id, `override_${snapshot.promises[0].promise_id}`);
  // 约定结束后 → 失效
  const after = makeWorldAt(1020, { day: 2, weekday: 'sat' });
  assert.equal(findActiveOverride(lin.schedule_overrides, after), null);
});

test('承诺：fulfill / cancel / break 状态流转与 Override 清理；Tick 结算 kept / expired', () => {
  const snapshot = makeSnapshot({ session_id: 's_promise_flow' });
  const baseCtx = {
    characterIds: ['char_lin'],
    turnId: 1,
    currentAbsMinutes: toAbsMinutes(1, 1110),
    locationId: 'place_blue_cafe',
  };
  const r1 = applyPromiseUpdates(
    snapshot.promises,
    snapshot.characters,
    [{ action: 'create', content: '晚上一起喝一杯', target_day_offset: 1, target_time_minutes: 1200, duration_minutes: 90, target_location_id: 'place_harbor_bar' }],
    baseCtx,
  );
  const p = r1.created[0];
  assert.equal(snapshot.characters.char_lin.schedule_overrides.length, 1);
  const fulfilled = applyPromiseUpdates(
    snapshot.promises,
    snapshot.characters,
    [{ action: 'fulfill', promise_id: p.promise_id }],
    { ...baseCtx, currentAbsMinutes: toAbsMinutes(2, 600) },
  );
  assert.equal(fulfilled.updated.length, 1);
  assert.equal(p.status, 'kept');
  assert.equal(p.resolved_abs_minutes, toAbsMinutes(2, 600));
  assert.equal(snapshot.characters.char_lin.schedule_overrides.length, 0);
  // 已结束的承诺不能再次 fulfill
  const again = applyPromiseUpdates(snapshot.promises, snapshot.characters, [{ action: 'fulfill', promise_id: p.promise_id }], baseCtx);
  assert.equal(again.updated.length, 0);
  assert.ok(again.warnings.length > 0);

  // cancel / break
  const r2 = applyPromiseUpdates(snapshot.promises, snapshot.characters, [{ action: 'create', content: '周末去海边' }], baseCtx);
  const p2 = r2.created[0];
  applyPromiseUpdates(snapshot.promises, snapshot.characters, [{ action: 'cancel', promise_id: p2.promise_id }], baseCtx);
  assert.equal(p2.status, 'cancelled');
  const r3 = applyPromiseUpdates(snapshot.promises, snapshot.characters, [{ action: 'create', content: '说好不告诉别人' }], baseCtx);
  const p3 = r3.created[0];
  applyPromiseUpdates(snapshot.promises, snapshot.characters, [{ action: 'break', promise_id: p3.promise_id }], baseCtx);
  assert.equal(p3.status, 'broken');

  // Tick 结算：玩家与角色同在约定地点且在窗口内 → kept
  const snap2 = makeSnapshot({ session_id: 's_tick_kept' });
  const rr = applyPromiseUpdates(
    snap2.promises,
    snap2.characters,
    [{ action: 'create', content: '一起看方案', target_day_offset: 1, target_time_minutes: 900, duration_minutes: 120, target_location_id: 'place_blue_cafe' }],
    baseCtx,
  );
  const promise = rr.created[0];
  snap2.world.day = 2;
  snap2.world.time_minutes = 930;
  snap2.world.player_location_id = 'place_blue_cafe';
  snap2.characters.char_lin.location_id = 'place_blue_cafe';
  snap2.characters.char_lin.activity_slice = {
    character_id: 'char_lin',
    location_id: 'place_blue_cafe',
    source: 'schedule_override',
    activity: '履约：一起看方案',
    availability: 'available',
    scene_seed: 'x',
    valid_until_abs_minutes: toAbsMinutes(2, 1020),
    override_id: `override_${promise.promise_id}`,
  };
  const kept = settlePromisesOnTick(snap2);
  assert.equal(kept.kept.length, 1);
  assert.equal(kept.expired.length, 0);
  assert.equal(promise.status, 'kept');
  assert.equal(snap2.characters.char_lin.schedule_overrides.length, 0);

  // 窗口结束仍未完成 → expired
  const snap3 = makeSnapshot({ session_id: 's_tick_expired' });
  const rr3 = applyPromiseUpdates(
    snap3.promises,
    snap3.characters,
    [{ action: 'create', content: '一起看方案', target_day_offset: 1, target_time_minutes: 900, duration_minutes: 120, target_location_id: 'place_blue_cafe' }],
    baseCtx,
  );
  snap3.world.day = 2;
  snap3.world.time_minutes = 1021;
  snap3.world.player_location_id = 'place_old_pier';
  const expired = settlePromisesOnTick(snap3);
  assert.equal(expired.kept.length, 0);
  assert.equal(expired.expired.length, 1);
  assert.equal(rr3.created[0].status, 'expired');
  assert.equal(snap3.characters.char_lin.schedule_overrides.length, 0);

  // 尚未到窗口 → 保持 active
  const snap4 = makeSnapshot({ session_id: 's_tick_pending' });
  const rr4 = applyPromiseUpdates(
    snap4.promises,
    snap4.characters,
    [{ action: 'create', content: '一起看方案', target_day_offset: 1, target_time_minutes: 900, target_location_id: 'place_blue_cafe' }],
    baseCtx,
  );
  snap4.world.day = 2;
  snap4.world.time_minutes = 800;
  const pending = settlePromisesOnTick(snap4);
  assert.equal(pending.kept.length + pending.expired.length, 0);
  assert.equal(rr4.created[0].status, 'active');
  assert.equal(snap4.characters.char_lin.schedule_overrides.length, 1);
});

test('世界书：最近 2 轮触发、角色过滤、always_active 与排序', () => {
  const demo = loadDemo();
  const linCard = demo.cards.char_lin;
  const history: ChatMessage[] = [
    { role: 'user', content: '今天在蓝鲸咖啡馆靠窗的位置坐坐？' },
    { role: 'assistant', content: '她点了海盐焦糖拿铁，把速写本摊开。' },
    { role: 'user', content: '最近竞标怎么样？方案还要改多久？' },
    { role: 'assistant', content: '“图纸还要再改一版。”她叹了口气。' },
    { role: 'user', content: '那今晚早点休息吧。' },
  ];
  assert.equal(
    lastTurnsText(history, 2),
    ['最近竞标怎么样？方案还要改多久？', '“图纸还要再改一版。”她叹了口气。', '那今晚早点休息吧。'].join('\n'),
  );
  const matches = matchLorebookForHistory(linCard.lorebook, history, { characterIds: ['char_lin'] });
  assert.deepEqual(matches.map((m) => m.entry.key), ['lore_lin_competition']);
  const allMatches = matchLorebookForHistory(linCard.lorebook, history, { characterIds: ['char_lin'], rounds: 3 });
  assert.deepEqual(allMatches.map((m) => m.entry.key), ['lore_blue_whale_cafe', 'lore_lin_competition']);
  assert.ok(allMatches[0].matched_terms.length >= 3);
  assert.ok(allMatches[0].score > allMatches[1].score);

  // 角色过滤 + always_active + 稳定排序 + 去重
  const entries = [
    { key: 'g_always', triggers: [], content: '全局常驻词条', always_active: true, priority: 2 },
    { key: 'lin_only', triggers: ['蓝鲸'], content: '林夏专属', character_ids: ['char_lin'], priority: 15 },
    { key: 'zhou_only', triggers: ['蓝鲸'], content: '周予专属', character_ids: ['char_zhou'], priority: 9 },
    { key: 'g_trigger', triggers: ['蓝鲸', '咖啡馆'], content: '全局触发', priority: 1 },
    { key: 'lin_only', triggers: ['蓝鲸'], content: '重复 key 只保留第一条', character_ids: ['char_lin'] },
  ];
  const m1 = matchLorebook(entries, '蓝鲸咖啡馆', { characterIds: ['char_zhou'], maxEntries: 10 });
  assert.deepEqual(m1.map((m) => m.entry.key).sort(), ['g_always', 'g_trigger', 'zhou_only']);
  const m2 = matchLorebook(entries, '蓝鲸咖啡馆', { characterIds: ['char_lin'], maxEntries: 10 });
  assert.deepEqual(m2.map((m) => m.entry.key), ['lin_only', 'g_trigger', 'g_always']);
  assert.equal(m2[0].entry.content, '林夏专属');
  assert.deepEqual(matchLorebook(entries, '蓝鲸咖啡馆', { maxEntries: 0 }), []);
  assert.deepEqual(matchLorebook(entries, '完全无关的话', { characterIds: ['char_lin'], maxEntries: 10 }).map((m) => m.entry.key), ['g_always']);
});

function linHoldingSlice() {
  const state = makeCharacterState(loadDemo().cards.char_lin);
  state.location_id = 'place_blue_cafe';
  state.availability = 'available';
  state.activity_slice = {
    character_id: 'char_lin',
    location_id: 'place_blue_cafe',
    source: 'random_activity',
    activity: '在蓝鲸咖啡馆靠窗位置画速写',
    availability: 'available',
    scene_seed: '暖黄的灯下，铅笔在纸上沙沙作响。',
    valid_until_abs_minutes: 1300,
  };
  return state;
}

function baseContext(overrides: Partial<PromptCompileContext> = {}): PromptCompileContext {
  const demo = loadDemo();
  const world = makeWorldAt(1110, { day: 1, weekday: 'fri', player_location_id: 'place_blue_cafe' });
  const characterState = linHoldingSlice();
  const memories: MemoryEntry[] = [
    mem('seed_cafe', '林夏喜欢蓝鲸咖啡馆的靠窗角落，觉得那里安静，适合画速写。', {
      location_id: 'place_blue_cafe',
      tags: ['咖啡馆', '蓝鲸咖啡馆', '习惯'],
      emotional_weight: 2,
      character_ids: ['char_lin'],
    }),
    mem('seed_office', '林夏最近在赶潮汐湾滨水文化中心的设计竞标。', {
      location_id: 'place_qiming_office',
      tags: ['工作', '竞标', '建筑'],
      emotional_weight: 3,
      character_ids: ['char_lin'],
    }),
    mem('mem_comfort', '玩家曾在她加班时送过一杯热牛奶。', {
      location_id: null,
      tags: ['安慰', '热牛奶'],
      emotional_weight: 4,
      turn_id: 2,
      character_ids: ['char_lin'],
    }),
    mem('mem_zhou', '周予的旧码头专题。', {
      location_id: 'place_old_pier',
      tags: ['工作'],
      character_ids: ['char_zhou'],
    }),
  ];
  const history: ChatMessage[] = [
    { role: 'user', content: '今天在蓝鲸咖啡馆靠窗的位置坐坐？' },
    { role: 'assistant', content: '她点了海盐焦糖拿铁，把速写本摊开。' },
    { role: 'user', content: '最近竞标怎么样？方案还要改多久？' },
    { role: 'assistant', content: '“图纸还要再改一版。”她叹了口气。' },
    { role: 'user', content: '别太累了，我陪你一起看方案吧。' },
  ];
  return {
    channel: 'face_to_face',
    playerName: '旅人',
    worldName: demo.world.name,
    world,
    playerLocation: {
      id: 'place_blue_cafe',
      name: '蓝鲸咖啡馆',
      description: '老街口的咖啡馆，招牌是海盐焦糖拿铁。',
      atmosphere: '烘焙香气和低低的爵士乐。',
    },
    character: demo.cards.char_lin,
    characterState,
    characterLocation: { id: 'place_blue_cafe', name: '蓝鲸咖啡馆' },
    promises: [],
    memories,
    history,
    max_context_tokens: 8000,
    ...overrides,
  };
}

test('Prompt：Token 估算与截断工具', () => {
  assert.equal(estimateTokens(''), 0);
  assert.equal(estimateTokens('abc'), 1);
  assert.equal(estimateTokens('abcd'), 1);
  assert.equal(estimateTokens('你好'), 2);
  assert.equal(estimateTokens('你好abc'), 3);
  assert.equal(truncateTextToTokens('你好世界', 3), '你好…');
  assert.ok(estimateTokens(truncateTextToTokens('你好世界', 3)) <= 3);
  assert.equal(truncateTextToTokens('short', 100), 'short');
  assert.equal(truncateTextToTokens('abc', 0), '');
  assert.equal(truncateTextToTokens('你好世界', 1).length > 0, true);
});

test('Prompt：8 槽位顺序、内容与双通道指令', () => {
  const ctx = baseContext();
  // 加入一条活跃承诺与一条 hinted 秘密
  ctx.promises = [
    {
      promise_id: 'p1',
      content: '明天下午一起看建筑方案',
      made_by: 'player',
      character_id: 'char_lin',
      created_turn_id: 2,
      created_abs_minutes: toAbsMinutes(1, 1110),
      target_day: 2,
      target_time_minutes: 900,
      target_end_minutes: 1020,
      target_location_id: 'place_blue_cafe',
      status: 'active',
      resolved_abs_minutes: null,
    },
    {
      promise_id: 'p2',
      content: '周末去旧码头拍照',
      made_by: 'character',
      character_id: 'char_zhou',
      created_turn_id: 2,
      created_abs_minutes: toAbsMinutes(1, 1110),
      target_day: 3,
      target_time_minutes: 600,
      target_end_minutes: 660,
      target_location_id: 'place_old_pier',
      status: 'active',
      resolved_abs_minutes: null,
    },
    {
      promise_id: 'p3',
      content: '已经完成的约定',
      made_by: 'player',
      character_id: 'char_lin',
      created_turn_id: 1,
      created_abs_minutes: 0,
      target_day: 1,
      target_time_minutes: 600,
      target_end_minutes: 660,
      target_location_id: 'place_blue_cafe',
      status: 'kept',
      resolved_abs_minutes: 700,
    },
  ];
  ctx.characterState.secrets[0].status = 'hinted';

  const compiled = compilePrompt(ctx);
  const keys = compiled.slot_reports.map((s) => s.key);
  assert.deepEqual(keys, ['system_rules', 'persona', 'world_slice', 'relationship', 'promises', 'memories', 'lorebook', 'history']);
  // 7 条 system + 5 条历史
  assert.equal(compiled.messages.filter((m) => m.role === 'system').length, 7);
  assert.equal(compiled.messages.filter((m) => m.role !== 'system').length, 5);
  assert.deepEqual(
    compiled.messages.slice(0, 7).map((m) => m.role),
    Array(7).fill('system'),
  );
  assert.equal(compiled.messages[7].role, 'user');
  assert.equal(compiled.messages[7].content, ctx.history[0].content);
  assert.deepEqual(compiled.trimmed_slots, []);
  assert.equal(compiled.total_tokens, compiled.messages.reduce((sum, m) => sum + estimateTokens(m.content), 0));

  const report = (key: string) => compiled.slot_reports.find((s) => s.key === key)!.content;
  assert.match(report('system_rules'), /通道：面对面/);
  assert.match(report('system_rules'), /禁止以“作为 AI\/语言模型”自居/);
  assert.match(report('persona'), /林夏/);
  assert.match(report('persona'), /禁区/);
  assert.match(report('world_slice'), /第 1 天/);
  assert.match(report('world_slice'), /周五/);
  assert.match(report('world_slice'), /18:30/);
  assert.match(report('world_slice'), /天气：晴/);
  assert.match(report('world_slice'), /蓝鲸咖啡馆/);
  assert.match(report('world_slice'), /在蓝鲸咖啡馆靠窗位置画速写/);
  assert.match(report('world_slice'), /暖黄的灯下/);
  assert.match(report('relationship'), /初识/);
  assert.match(report('relationship'), /好感 18\.0/);
  assert.match(report('relationship'), /当前情绪/);
  assert.match(report('promises'), /明天下午一起看建筑方案/);
  assert.match(report('promises'), /第 2 天 15:00/);
  assert.match(report('promises'), /尚未说出口/);
  assert.ok(!report('promises').includes('周末去旧码头拍照'), '其他角色的承诺不应出现');
  assert.ok(!report('promises').includes('已经完成的约定'), '已结束的承诺不应出现');
  assert.match(report('memories'), /【地点记忆】林夏喜欢蓝鲸咖啡馆的靠窗角落/);
  assert.match(report('memories'), /【相关记忆】/);
  assert.match(report('memories'), /热牛奶/);
  assert.ok(!report('memories').includes('周予的旧码头专题'), '其他角色的记忆不应出现');
  assert.match(report('lorebook'), /【滨水文化中心竞标】/);
  assert.match(report('lorebook'), /截止日期就在下周一/);
  assert.ok(!report('lorebook').includes('【蓝鲸咖啡馆】'), '只计算最近 2 轮提到的世界书');
  // 槽位预算报告
  assert.equal(compiled.slot_reports[0].budget_tokens, DEFAULT_SLOT_BUDGETS.system_rules);
  assert.equal(compiled.slot_reports.find((s) => s.key === 'history')!.role, 'history');
  assert.equal(compiled.max_context_tokens, 8000);
  // 槽位报告按顺序拼起来就是 messages 里的 system 内容
  const sysMessages = compiled.messages.filter((m) => m.role === 'system').map((m) => m.content);
  assert.deepEqual(
    sysMessages,
    keys.filter((k) => k !== 'history').map((k) => report(k)),
  );
});

test('Prompt：手机通道与忙碌/睡眠状态指令', () => {
  const phoneCtx = baseContext({ channel: 'phone', characterLocation: { id: 'place_qiming_office', name: '启明设计事务所' } });
  phoneCtx.characterState.availability = 'busy';
  const compiled = compilePrompt(phoneCtx);
  const rules = compiled.slot_reports.find((s) => s.key === 'system_rules')!.content;
  assert.match(rules, /通道：手机/);
  assert.match(rules, /回复偏简短、略显忙碌/);
  assert.ok(!rules.includes('通道：面对面'));
  assert.match(compiled.slot_reports.find((s) => s.key === 'world_slice')!.content, /位于启明设计事务所/);

  phoneCtx.characterState.availability = 'sleeping';
  const sleepingRules = compilePrompt(phoneCtx).slot_reports.find((s) => s.key === 'system_rules')!.content;
  assert.match(sleepingRules, /对方已经睡着/);
});

test('Prompt：记忆锚定面对面取玩家地点、手机取角色地点', () => {
  const memories: MemoryEntry[] = [
    mem('cafe', '咖啡馆的回忆', { location_id: 'place_blue_cafe', character_ids: ['char_lin'], emotional_weight: 3 }),
    mem('office', '事务所的回忆', { location_id: 'place_qiming_office', character_ids: ['char_lin'], emotional_weight: 3 }),
  ];
  const ctx = baseContext({
    memories,
    playerLocation: { id: 'place_blue_cafe', name: '蓝鲸咖啡馆', description: '咖啡馆' },
    characterLocation: { id: 'place_qiming_office', name: '启明设计事务所' },
  });
  const face = compilePrompt(ctx).slot_reports.find((s) => s.key === 'memories')!.content;
  assert.match(face, /地点记忆】咖啡馆的回忆/);
  assert.ok(!face.includes('地点记忆】事务所的回忆'));
  const phone = compilePrompt({ ...ctx, channel: 'phone' }).slot_reports.find((s) => s.key === 'memories')!.content;
  assert.match(phone, /地点记忆】事务所的回忆/);
  assert.ok(!phone.includes('地点记忆】咖啡馆的回忆'));
});

test('Prompt：裁剪优先级 —— 先历史、再记忆/世界书、再承诺；固定槽位不裁剪', () => {
  const ctx = baseContext();
  ctx.promises = [
    {
      promise_id: 'p1',
      content: '明天下午一起看建筑方案',
      made_by: 'player',
      character_id: 'char_lin',
      created_turn_id: 2,
      created_abs_minutes: toAbsMinutes(1, 1110),
      target_day: 2,
      target_time_minutes: 900,
      target_end_minutes: 1020,
      target_location_id: 'place_blue_cafe',
      status: 'active',
      resolved_abs_minutes: null,
    },
  ];
  // 构造更长的历史（8 轮短句）
  const longHistory: ChatMessage[] = [];
  for (let i = 1; i <= 7; i++) {
    longHistory.push({
      role: 'user',
      content: i === 7 ? '旧消息 7，最近竞标方案图纸怎么样' : `旧消息 ${i}`,
    });
    longHistory.push({ role: 'assistant', content: `旧回复 ${i}` });
  }
  longHistory.push({ role: 'user', content: '嗯。' });
  ctx.history = longHistory;

  const full = compilePrompt({ ...ctx, max_context_tokens: 100000 });
  const tokensOf = (key: string) => full.slot_reports.find((s) => s.key === key)!.tokens;
  const sysFixed = tokensOf('system_rules') + tokensOf('persona') + tokensOf('world_slice') + tokensOf('relationship');
  const varTokens = tokensOf('promises') + tokensOf('memories') + tokensOf('lorebook');
  const historyTokens = tokensOf('history');
  assert.ok(historyTokens > 10);

  // 只给历史留最后一条短消息的空间：历史被裁，第 5~7 槽位保持完整
  const budget1 = sysFixed + varTokens + 5;
  const c1 = compilePrompt({ ...ctx, max_context_tokens: budget1 });
  assert.ok(c1.trimmed_slots.includes('history'));
  assert.ok(!c1.trimmed_slots.includes('memories'));
  assert.ok(!c1.trimmed_slots.includes('lorebook'));
  assert.ok(!c1.trimmed_slots.includes('promises'));
  assert.ok(c1.total_tokens <= budget1);
  const historyReport1 = c1.slot_reports.find((s) => s.key === 'history')!;
  assert.equal(historyReport1.trimmed, true);
  const nonSystem1 = c1.messages.filter((m) => m.role !== 'system');
  assert.equal(nonSystem1.length, 1);
  assert.equal(nonSystem1[0].content, '嗯。');
  // 第 1~4 槽位与完整编译完全一致
  for (const key of ['system_rules', 'persona', 'world_slice', 'relationship'] as const) {
    assert.equal(
      c1.slot_reports.find((s) => s.key === key)!.content,
      full.slot_reports.find((s) => s.key === key)!.content,
    );
    assert.equal(c1.slot_reports.find((s) => s.key === key)!.trimmed, false);
  }

  // 预算小于固定槽位之和：历史、记忆、世界书、承诺全部被裁空，但固定槽位一个都不少
  const budget0 = Math.max(0, sysFixed - 50);
  const c0 = compilePrompt({ ...ctx, max_context_tokens: budget0 });
  for (const key of ['history', 'memories', 'lorebook', 'promises'] as const) {
    assert.ok(c0.trimmed_slots.includes(key), `期望 ${key} 被裁剪`);
    assert.equal(c0.slot_reports.find((s) => s.key === key)!.tokens, 0);
    assert.equal(c0.slot_reports.find((s) => s.key === key)!.content, '');
  }
  assert.equal(c0.messages.filter((m) => m.role !== 'system').length, 0);
  // 只有 4 条固定 system 消息（persona 非空）
  assert.equal(c0.messages.length, 4);
  for (const key of ['system_rules', 'persona', 'world_slice', 'relationship'] as const) {
    assert.equal(c0.slot_reports.find((s) => s.key === key)!.trimmed, false);
    assert.ok(c0.messages.some((m) => m.content === full.slot_reports.find((s) => s.key === key)!.content));
  }
  assert.equal(c0.total_tokens, sysFixed);

  // 单槽位默认预算：记忆/世界书/承诺超出自身预算时被裁剪到预算以内
  const perSlot = compilePrompt({ ...ctx, slot_budgets: { promises: 12, memories: 12, lorebook: 12 } });
  for (const key of ['promises', 'memories', 'lorebook'] as const) {
    const s = perSlot.slot_reports.find((r) => r.key === key)!;
    assert.equal(s.trimmed, true);
    assert.ok(s.tokens <= 12, `${key} tokens=${s.tokens}`);
  }
  // PromptCompiler 类包装与函数版本一致
  const compiler = new PromptCompiler({ max_context_tokens: budget1, slot_budgets: { system_rules: 300 } });
  const viaClass = compiler.compile({ ...ctx, max_context_tokens: undefined });
  assert.equal(viaClass.total_tokens, c1.total_tokens);
  assert.equal(viaClass.trimmed_slots.includes('history'), true);
});

test('Prompt：矛盾张力指令与提示词里的关系质感', () => {
  const stateA = makeCharacterState(loadDemo().cards.char_lin);
  stateA.relationship.attributes = {
    affection: 70,
    trust: 20,
    attachment: 60,
    desire: 40,
    respect: 40,
    security: 20,
    familiarity: 40,
    possessiveness: 60,
  };
  const directives = buildTensionDirectives(stateA.relationship).join('；');
  assert.match(directives, /好感、愿意亲近，但信任不足/);
  assert.match(directives, /依赖对方的陪伴/);
  assert.match(directives, /占有欲/);

  // 另一组矛盾：高欲望低好感、高尊重低依赖、高熟悉低好感
  const stateB = makeCharacterState(loadDemo().cards.char_lin);
  stateB.relationship.attributes = {
    affection: 25,
    trust: 60,
    attachment: 10,
    desire: 70,
    respect: 60,
    security: 60,
    familiarity: 60,
    possessiveness: 10,
  };
  const directivesB = buildTensionDirectives(stateB.relationship).join('；');
  assert.match(directivesB, /被对方吸引/);
  assert.match(directivesB, /认可对方/);
  assert.match(directivesB, /非常了解对方，但关系已经疏远/);

  const ctx = baseContext({ characterState: stateA });
  const rel = compilePrompt(ctx).slot_reports.find((s) => s.key === 'relationship')!.content;
  assert.match(rel, /相处张力/);
  assert.match(rel, /信任不足/);
  assert.match(rel, /绝不可向玩家报出数值/);
  // 默认平凡关系会得到通用指令
  const plain = makeCharacterState(loadDemo().cards.char_lin);
  assert.equal(buildTensionDirectives(plain.relationship).length, 1);
});
