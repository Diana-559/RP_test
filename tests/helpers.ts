import path from 'node:path';
import type {
  CharacterCardConfig,
  CharacterRuntimeState,
  GlobalSnapshot,
  RelationshipAttributes,
  RelationshipOverrides,
  WorldConfig,
  WorldState,
} from '../src/types/schema.js';
import {
  RELATIONSHIP_ATTRIBUTE_KEYS,
  RELATIONSHIP_STAGES,
} from '../src/types/schema.js';
import { CardLoader } from '../src/core/card_loader/loader.js';
import { WorldLoader } from '../src/core/card_loader/world_loader.js';
import { WorldMap } from '../src/core/world_map/map.js';
import { createInitialWorldState } from '../src/core/world_clock/clock.js';

export const CARDS_ROOT = path.resolve('data/cards');
export const WORLDS_ROOT = path.resolve('data/worlds');

export interface DemoAssets {
  world: WorldConfig;
  cards: Record<string, CharacterCardConfig>;
  cardLoader: CardLoader;
  map: WorldMap;
}

let cached: DemoAssets | null = null;

/** 读取示例世界 + 两张示例角色卡（测试共享，返回深拷贝避免互相污染） */
export function loadDemo(): DemoAssets {
  if (!cached) {
    const world = new WorldLoader(WORLDS_ROOT).loadWorld('bluewhale');
    const cardLoader = new CardLoader({ cardsRoot: CARDS_ROOT, defaults: world.card_defaults });
    const cards: Record<string, CharacterCardConfig> = {};
    for (const id of ['char_lin', 'char_zhou']) cards[id] = cardLoader.loadCard(id);
    cached = { world, cards, cardLoader, map: new WorldMap(world) };
  }
  return {
    world: JSON.parse(JSON.stringify(cached.world)) as WorldConfig,
    cards: JSON.parse(JSON.stringify(cached.cards)) as Record<string, CharacterCardConfig>,
    cardLoader: cached.cardLoader,
    map: new WorldMap(JSON.parse(JSON.stringify(cached.world)) as WorldConfig),
  };
}

export function initialWorld(): WorldState {
  return createInitialWorldState(loadDemo().world);
}

export const DEFAULT_ATTRIBUTES: RelationshipAttributes = {
  affection: 20,
  trust: 20,
  attachment: 10,
  desire: 5,
  respect: 30,
  security: 25,
  familiarity: 10,
  possessiveness: 5,
};

export function mergedAttributes(overrides?: RelationshipOverrides): RelationshipAttributes {
  const attrs = { ...DEFAULT_ATTRIBUTES };
  for (const key of RELATIONSHIP_ATTRIBUTE_KEYS) {
    const v = overrides?.initial_attributes?.[key];
    if (v !== undefined) attrs[key] = v;
  }
  return attrs;
}

/** 构造一个最小可用的角色运行时状态 */
export function makeCharacterState(card: CharacterCardConfig): CharacterRuntimeState {
  const rel = card.relationship_overrides;
  const stage = rel.initial_stage && RELATIONSHIP_STAGES.includes(rel.initial_stage) ? rel.initial_stage : 'stranger';
  return {
    character_id: card.card_id,
    location_id: null,
    availability: 'available',
    activity_slice: null,
    schedule_overrides: [],
    relationship: {
      attributes: mergedAttributes(rel),
      stage,
      flags: [...(rel.initial_flags ?? [])],
      stage_state: { candidate: null, streak: 0, lower_streak: 0, last_changed_turn: 0 },
    },
    emotion: { primary: 'calm', secondary: null, intensity: 0, duration_turns: 0, neutral: true },
    personality: {
      jealousy_sensitivity: 1,
      emotional_expression: 1,
      attachment_tendency: 1,
      trust_building_speed: 1,
      forgiveness_tendency: 1,
      romantic_openness: 1,
      ...(rel.personality_modifiers ?? {}),
    },
    secrets: card.secret_defs.map((s) => ({ secret_id: s.secret_id, status: 'hidden' as const })),
    counters: {},
    event_history: [],
  };
}

export function makeWorldAt(
  time_minutes: number,
  opts: Partial<Pick<WorldState, 'day' | 'weekday' | 'weather' | 'period' | 'player_location_id'>> = {},
): WorldState {
  const demo = loadDemo();
  const base = createInitialWorldState(demo.world);
  // 仅用于测试的基础世界：period 由调用者给出或直接按时间匹配
  const period = opts.period ?? (demo.world.periods.find((p) => {
    const t = ((time_minutes % 1440) + 1440) % 1440;
    const s = p.start_minutes;
    const e = p.end_minutes;
    if (s === e) return true;
    return s > e ? t >= s || t < e : t >= s && t < e;
  })?.key ?? base.period);
  return {
    ...base,
    day: opts.day ?? 1,
    weekday: opts.weekday ?? 'fri',
    time_minutes,
    period,
    weather: opts.weather ?? 'sunny',
    player_location_id: opts.player_location_id ?? 'place_blue_cafe',
  };
}

/** 一个最小但字段齐全的 GlobalSnapshot，供存储/内核测试使用 */
export function makeSnapshot(overrides: Partial<GlobalSnapshot> = {}): GlobalSnapshot {
  const demo = loadDemo();
  const characters: Record<string, CharacterRuntimeState> = {};
  for (const [id, card] of Object.entries(demo.cards)) characters[id] = makeCharacterState(card);
  return {
    schema_version: 1,
    session_id: 'session_test',
    turn_id: 0,
    world: initialWorld(),
    player: { name: '测试玩家' },
    characters,
    memories: [],
    promises: [],
    world_flags: {},
    last_lore_keys: [],
    ...overrides,
  };
}

export function cloneJson<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}
