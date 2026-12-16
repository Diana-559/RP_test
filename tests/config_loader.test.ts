import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { deepMerge, mergeMany } from '../src/core/card_loader/merge.js';
import { CardLoader, ConfigValidationError, validateCardConfig } from '../src/core/card_loader/loader.js';
import { WorldLoader, validateWorldConfig } from '../src/core/card_loader/world_loader.js';
import { FileAssetProvider } from '../src/core/assets/asset_provider.js';
import type { CharacterCardConfig, WorldConfig } from '../src/types/schema.js';

const CARDS_ROOT = path.resolve('data/cards');
const WORLDS_ROOT = path.resolve('data/worlds');

function loadWorld(): WorldConfig {
  return new WorldLoader(WORLDS_ROOT).loadWorld('bluewhale');
}

test('deepMerge：普通对象深度合并', () => {
  const base = { a: 1, nested: { x: 1, y: 2 }, list: ['a', 'b'] };
  const patch = { nested: { y: 3, z: 4 }, list: ['c'] } as never;
  const merged = deepMerge(base, patch as never);
  assert.deepEqual(merged, { a: 1, nested: { x: 1, y: 3, z: 4 }, list: ['c'] });
  // 不修改入参
  assert.deepEqual(base, { a: 1, nested: { x: 1, y: 2 }, list: ['a', 'b'] });
});

test('deepMerge：带唯一键的数组按键合并，新键追加，纯字符串数组直接覆盖', () => {
  const base = {
    enabled_modules: ['core', 'old'],
    schedule: {
      fixed_routines: [
        { routine_id: 'r1', weekdays: ['mon'], start_minutes: 100, end_minutes: 200, activity: 'A' },
        { routine_id: 'r2', weekdays: ['tue'], start_minutes: 300, end_minutes: 400, activity: 'B' },
      ],
      random_activity_pool: [],
    },
    custom_events: [
      { key: 'birthday', description: 'base' },
      { key: 'anniversary', description: 'base-anniv' },
    ],
    lorebook: [
      { key: 'lore_a', triggers: ['one'], content: 'A' },
    ],
  };
  const patch = {
    enabled_modules: ['core', 'new'],
    schedule: {
      fixed_routines: [
        { routine_id: 'r1', activity: 'A2' },
        { routine_id: 'r3', weekdays: ['wed'], start_minutes: 500, end_minutes: 600, activity: 'C' },
      ],
      random_activity_pool: [],
    },
    custom_events: [
      { key: 'birthday', description: 'patched' },
      { key: 'new_event', description: 'added' },
    ],
    lorebook: [
      { key: 'lore_a', content: 'A2' },
      { key: 'lore_b', triggers: ['two'], content: 'B' },
    ],
  };
  const merged = deepMerge(base, patch as never);
  assert.deepEqual(merged.enabled_modules, ['core', 'new']);
  // 同键深度合并：r1 保留 weekdays，只覆盖 activity；顺序保持
  assert.deepEqual(merged.schedule.fixed_routines[0], {
    routine_id: 'r1',
    weekdays: ['mon'],
    start_minutes: 100,
    end_minutes: 200,
    activity: 'A2',
  });
  assert.equal(merged.schedule.fixed_routines[1].routine_id, 'r2');
  assert.equal(merged.schedule.fixed_routines[2].routine_id, 'r3');
  assert.equal(merged.schedule.fixed_routines.length, 3);
  // custom_events 按 key 合并
  assert.deepEqual(
    merged.custom_events.map((e) => `${e.key}:${e.description}`),
    ['birthday:patched', 'anniversary:base-anniv', 'new_event:added'],
  );
  // lorebook 按 key 合并，triggers 字符串数组被替换
  assert.deepEqual(merged.lorebook[0], { key: 'lore_a', triggers: ['one'], content: 'A2' });
  assert.equal(merged.lorebook[1].key, 'lore_b');
  // 原始数据未被修改
  assert.equal(base.schedule.fixed_routines[0].activity, 'A');
});

test('deepMerge：无唯一键的数组直接覆盖，mergeMany 顺序应用', () => {
  const base = { tags: ['a', 'b'], obj: { p: 1, q: 2 } };
  const merged = mergeMany(base, [{ tags: ['x'], obj: { p: 10 } } as never, { obj: { q: 20 } } as never]);
  assert.deepEqual(merged, { tags: ['x'], obj: { p: 10, q: 20 } });
  // 数组对象没有唯一键时整体覆盖
  const r = deepMerge({ items: [{ x: 1 }, { x: 2 }] }, { items: [{ x: 3 }] } as never);
  assert.deepEqual(r, { items: [{ x: 3 }] });
});

test('WorldLoader：加载并校验示例世界', () => {
  const world = loadWorld();
  assert.equal(world.world_id, 'bluewhale');
  assert.equal(world.name, '潮汐湾');
  assert.ok(world.periods.length >= 5);
  assert.ok(world.places.some((p) => p.id === 'place_blue_cafe'));
  assert.ok(world.places.some((p) => p.id === 'place_harbor_bar' && p.open_hours?.start_minutes === 1200 && p.open_hours?.end_minutes === 120));
  const errors = validateWorldConfig(JSON.parse(JSON.stringify(world)));
  assert.deepEqual(errors, []);
});

test('validateWorldConfig：引用错误能被检出', () => {
  const world = loadWorld();
  const broken = JSON.parse(JSON.stringify(world));
  broken.starting_location_id = 'place_not_exist';
  broken.places[0].district_id = 'd_not_exist';
  broken.edges.push({ from: 'place_blue_cafe', to: 'nowhere', walk_minutes: 5 });
  const errors = validateWorldConfig(broken);
  assert.ok(errors.some((e) => e.includes('starting_location_id')));
  assert.ok(errors.some((e) => e.includes('district_id')));
  assert.ok(errors.some((e) => e.includes('edges[') && e.includes('.to')));
});

test('CardLoader：三层合并 —— GlobalDefaults → extends → card', () => {
  const world = loadWorld();
  const loader = new CardLoader({ cardsRoot: CARDS_ROOT, defaults: world.card_defaults });
  const lin = loader.loadCard('char_lin');

  assert.equal(lin.card_id, 'char_lin');
  assert.equal(lin.name, '林夏');
  assert.deepEqual(lin.extends, ['base_young']);
  // persona.md 生效
  assert.ok(lin.persona.includes('建筑设计师'));
  assert.ok(lin.persona.includes('禁区'));
  // GlobalDefaults（世界层）与卡层的深度合并
  assert.equal(lin.emotion_config.decay_per_turn, 8);
  assert.equal(lin.relationship_overrides.initial_attributes?.affection, 18);
  assert.equal(lin.relationship_overrides.initial_attributes?.trust, 16);
  // 卡里没写的属性保留世界默认值（卡里未写 possessiveness）
  assert.equal(lin.relationship_overrides.initial_attributes?.possessiveness, 0);
  // 人格修正：卡覆盖世界默认 1.0
  assert.equal(lin.relationship_overrides.personality_modifiers?.jealousy_sensitivity, 1.2);
  assert.equal(lin.relationship_overrides.personality_modifiers?.trust_building_speed, 0.95);
  // 卡未覆盖的人格项继承世界/模板默认
  assert.equal(lin.relationship_overrides.personality_modifiers?.forgiveness_tendency, 1.0);
  assert.equal(lin.relationship_overrides.stage_debounce?.upgrade_streak, 2);
  // 字符串数组：后者直接覆盖
  assert.deepEqual(lin.enabled_modules, ['core', 'relationship', 'emotion', 'memory', 'lorebook']);
  // 唯一键数组：父卡 + 子卡合并
  assert.equal(lin.schedule.fixed_routines.length, 11);
  const routineIds = lin.schedule.fixed_routines.map((r) => r.routine_id);
  assert.ok(routineIds.includes('r_lin_sleep'));
  assert.ok(routineIds.includes('r_lin_sat_park'));
  // 随机池：继承父卡 1 条 + 子卡 6 条 = 7 条
  assert.equal(lin.schedule.random_activity_pool.length, 7);
  const poolIds = lin.schedule.random_activity_pool.map((r) => r.activity_id);
  assert.ok(poolIds.includes('base_cafe_reading'));
  assert.ok(poolIds.includes('a_lin_bar_soup'));
  // location_anchors 深度合并
  assert.deepEqual(Object.keys(lin.schedule.location_anchors).sort(), ['@favorite_cafe', '@home', '@workplace']);
  // custom_events 按 key 合并：父卡 1 + 子卡 2
  assert.deepEqual(lin.custom_events.map((e) => e.key).sort(), ['birthday', 'deadline_crunch', 'hot_noodle_soup']);
  // 手机配置
  assert.equal(lin.phone.number, '138-0000-1123');
  // schedule.json 是独立文件，也已读入
  const bar = lin.schedule.random_activity_pool.find((a) => a.activity_id === 'a_lin_bar_soup');
  assert.equal(bar?.location_ref, 'place_harbor_bar');
  assert.deepEqual(bar?.duration_range_minutes, [30, 60]);
});

test('CardLoader：第二张卡周予，以及缓存不被调用方污染', () => {
  const world = loadWorld();
  const loader = new CardLoader({ cardsRoot: CARDS_ROOT, defaults: world.card_defaults });
  const zhou = loader.loadCard('char_zhou');
  assert.equal(zhou.name, '周予');
  assert.equal(zhou.schedule.fixed_routines.length, 8);
  assert.equal(zhou.schedule.location_anchors['@workplace'], 'place_tide_office');
  assert.ok(zhou.schedule.random_activity_pool.some((a) => a.activity_id === 'base_cafe_reading'));
  // 修改返回对象不影响缓存
  zhou.schedule.fixed_routines.length = 0;
  zhou.name = '被篡改';
  const again = loader.loadCard('char_zhou');
  assert.equal(again.name, '周予');
  assert.equal(again.schedule.fixed_routines.length, 8);
  // 列出卡片
  assert.deepEqual(loader.listCardIds(), ['base_young', 'char_lin', 'char_zhou']);
});

test('CardLoader：extends 循环与缺失父卡报错；校验失败抛 ConfigValidationError', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rp-cards-'));
  try {
    fs.mkdirSync(path.join(root, 'a'));
    fs.mkdirSync(path.join(root, 'b'));
    fs.writeFileSync(path.join(root, 'a', 'card.json'), JSON.stringify({ card_id: 'a', name: 'A', extends: ['b'] }));
    fs.writeFileSync(path.join(root, 'b', 'card.json'), JSON.stringify({ card_id: 'b', name: 'B', extends: ['a'] }));
    const loader = new CardLoader({ cardsRoot: root });
    assert.throws(() => loader.loadCard('a'), /循环/);
    assert.throws(() => loader.loadCard('missing'), /找不到角色卡/);

    // 校验失败：缺少 name、initial_attributes 越界
    const base = {
      card_id: 'bad',
      name: '坏卡',
      persona: 'x',
      enabled_modules: [],
      extends: [],
      schedule: { location_anchors: {}, fixed_routines: [], random_activity_pool: [] },
      relationship_overrides: { initial_attributes: { affection: 999 } },
      emotion_config: { decay_per_turn: 8 },
      lorebook: [],
      secret_defs: [],
      memory_seed: [],
      custom_events: [],
      phone: {},
      meta: {},
    };
    const errors = validateCardConfig({ ...base, name: '' });
    assert.ok(errors.some((e) => e.includes('name')));
    assert.ok(validateCardConfig(base).some((e) => e.includes('affection')));

    fs.mkdirSync(path.join(root, 'bad'));
    fs.writeFileSync(path.join(root, 'bad', 'card.json'), JSON.stringify({ ...base, name: '' }));
    assert.throws(() => loader.loadCard('bad'), ConfigValidationError);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('CardLoader：单张卡只有 GlobalDefaults 时也能补齐默认值', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rp-cards-'));
  try {
    fs.mkdirSync(path.join(root, 'solo'));
    fs.writeFileSync(
      path.join(root, 'solo', 'card.json'),
      JSON.stringify({ card_id: 'solo', name: '独行卡', enabled_modules: ['core'] }),
    );
    fs.writeFileSync(path.join(root, 'solo', 'persona.md'), '# 独行卡\n\n简洁的人设。');
    const world = new WorldLoader(WORLDS_ROOT).loadWorld('bluewhale');
    const loader = new CardLoader({ cardsRoot: root, defaults: world.card_defaults });
    const card: CharacterCardConfig = loader.loadCard('solo');
    assert.equal(card.persona, '# 独行卡\n\n简洁的人设。');
    assert.deepEqual(card.schedule, { location_anchors: {}, fixed_routines: [], random_activity_pool: [] });
    assert.equal(card.relationship_overrides.initial_attributes?.affection, 15);
    assert.equal(card.emotion_config.clear_threshold, 5);
    assert.equal(card.phone.call_allowed, true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('FileAssetProvider：可玩角色列表排除模板卡，资产可按需加载', () => {
  const provider = new FileAssetProvider(WORLDS_ROOT, CARDS_ROOT);
  const worlds = provider.listWorlds();
  assert.equal(worlds.length, 1);
  assert.equal(worlds[0].world_id, 'bluewhale');
  assert.equal(worlds[0].name, '潮汐湾');
  // 模板卡 base_young 通过 meta.template === card_id 标记；继承它的林夏/周予仍应可玩
  const cards = provider.listPlayableCards('bluewhale');
  assert.deepEqual(cards.map((c) => c.card_id), ['char_lin', 'char_zhou']);
  assert.deepEqual(cards.map((c) => c.name), ['林夏', '周予']);
  const assets = provider.loadAssets('bluewhale', ['char_lin', 'char_zhou']);
  assert.equal(assets.world.world_id, 'bluewhale');
  assert.equal(Object.keys(assets.cards).length, 2);
  assert.equal(assets.map.getPlaceOf('zone_cafe_window')?.id, 'place_blue_cafe');
});
