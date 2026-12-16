import fs from 'node:fs';
import path from 'node:path';
import type {
  CardSchedule,
  CharacterCardConfig,
  DeepPartial,
  EmotionConfig,
  GlobalDefaults,
  RelationshipOverrides,
  Weekday,
} from '../../types/schema.js';
import {
  RELATIONSHIP_ATTRIBUTE_KEYS,
  RELATIONSHIP_STAGES,
} from '../../types/schema.js';
import { deepMerge, isPlainObject } from './merge.js';

export class ConfigValidationError extends Error {
  constructor(
    message: string,
    public readonly errors: string[],
  ) {
    super(`${message}: ${errors.slice(0, 8).join('；')}${errors.length > 8 ? ` …(共 ${errors.length} 条)` : ''}`);
    this.name = 'ConfigValidationError';
  }
}

/** 世界默认层缺席时使用的终极兜底值（最低优先级）。 */
export const BUILTIN_EMOTION_CONFIG: EmotionConfig = {
  decay_per_turn: 8,
  clear_threshold: 5,
  default_duration_turns: 3,
  same_emotion_blend: 0.4,
};

export const BUILTIN_RELATIONSHIP_OVERRIDES: RelationshipOverrides = {
  initial_attributes: {
    affection: 20,
    trust: 20,
    attachment: 10,
    desire: 5,
    respect: 30,
    security: 25,
    familiarity: 10,
    possessiveness: 5,
  },
  initial_stage: 'stranger',
  initial_flags: [],
  personality_modifiers: {
    jealousy_sensitivity: 1.0,
    emotional_expression: 1.0,
    attachment_tendency: 1.0,
    trust_building_speed: 1.0,
    forgiveness_tendency: 1.0,
    romantic_openness: 1.0,
  },
  stage_debounce: { upgrade_streak: 2, downgrade_streak: 3 },
};

export const EMPTY_SCHEDULE: CardSchedule = {
  location_anchors: {},
  fixed_routines: [],
  random_activity_pool: [],
};

export const BUILTIN_CARD_DEFAULTS: GlobalDefaults = {
  persona: '',
  enabled_modules: [],
  schedule: EMPTY_SCHEDULE,
  relationship_overrides: BUILTIN_RELATIONSHIP_OVERRIDES,
  emotion_config: BUILTIN_EMOTION_CONFIG,
  lorebook: [],
  secret_defs: [],
  memory_seed: [],
  custom_events: [],
  phone: { call_allowed: true },
  meta: {},
};

interface RawCard {
  cardId: string;
  layer: DeepPartial<CharacterCardConfig> & {
    extends?: string[];
  };
  parents: string[];
}

export interface CardLoaderOptions {
  /** 角色卡根目录，每张卡占一个子目录（<cardsRoot>/<cardId>/card.json） */
  cardsRoot: string;
  /** 世界级 GlobalDefaults 层 */
  defaults?: GlobalDefaults;
  /** 自定义数组唯一键（默认使用 merge.ts 的 DEFAULT_IDENTITY_KEYS） */
  identityKeys?: readonly string[];
}

function readJsonFile(filePath: string): unknown {
  let text: string;
  try {
    text = fs.readFileSync(filePath, 'utf8');
  } catch (err) {
    throw new Error(`无法读取配置文件 ${filePath}: ${(err as Error).message}`);
  }
  try {
    return JSON.parse(text) as unknown;
  } catch (err) {
    throw new Error(`配置文件不是合法 JSON ${filePath}: ${(err as Error).message}`);
  }
}

function asStringArray(value: unknown, label: string): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || !value.every((v) => typeof v === 'string')) {
    throw new ConfigValidationError('配置类型错误', [`${label} 必须是字符串数组`]);
  }
  return value;
}

/**
 * 角色卡加载器。
 * 读取 card.json / persona.md / schedule.json，按 GlobalDefaults → extends[0..N] → card 合并。
 */
export class CardLoader {
  private readonly rawCache = new Map<string, RawCard>();
  private readonly cardCache = new Map<string, CharacterCardConfig>();
  private readonly identityKeys: readonly string[] | undefined;

  constructor(private readonly options: CardLoaderOptions) {
    this.identityKeys = options.identityKeys;
  }

  /** 列出 cardsRoot 下所有含 card.json 的子目录名 */
  listCardIds(): string[] {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(this.options.cardsRoot, { withFileTypes: true });
    } catch {
      return [];
    }
    return entries
      .filter((e) => e.isDirectory() && fs.existsSync(path.join(this.options.cardsRoot, e.name, 'card.json')))
      .map((e) => e.name)
      .sort();
  }

  loadCard(cardId: string): CharacterCardConfig {
    const cached = this.cardCache.get(cardId);
    if (cached) return deepMerge(cached, {});

    const layers = this.collectLayers(cardId);
    const merged = layers.reduce<GlobalDefaults>(
      (acc, layer) => deepMerge(acc, layer, { identityKeys: this.identityKeys }),
      deepMerge(BUILTIN_CARD_DEFAULTS, this.options.defaults ?? {}, { identityKeys: this.identityKeys }),
    );
    const own = this.readRaw(cardId);
    const finalCard = {
      ...merged,
      card_id: cardId,
      name: (merged as Partial<CharacterCardConfig>).name ?? '',
      persona: merged.persona ?? '',
      extends: own.parents,
    } as CharacterCardConfig;

    const errors = validateCardConfig(finalCard);
    if (errors.length > 0) {
      throw new ConfigValidationError(`角色卡 ${cardId} 校验失败`, errors);
    }
    // 保存一份“已完成校验并规整”的版本
    const normalized = normalizeCardDefaults(finalCard);
    this.cardCache.set(cardId, normalized);
    return deepMerge(normalized, {});
  }

  /** 解析 extends 链，返回按低→高优先级排列的层（GlobalDefaults 不在此列表内） */
  private collectLayers(cardId: string): Array<DeepPartial<CharacterCardConfig>> {
    const ordered = new Map<string, RawCard>();
    const visit = (id: string, stack: string[]): void => {
      if (stack.includes(id)) {
        throw new Error(`角色卡 extends 形成循环: ${[...stack, id].join(' -> ')}`);
      }
      if (ordered.has(id)) return;
      const raw = this.readRaw(id);
      for (const parent of raw.parents) visit(parent, [...stack, id]);
      ordered.set(id, raw);
    };
    visit(cardId, []);
    const layers: Array<DeepPartial<CharacterCardConfig>> = [];
    for (const raw of ordered.values()) {
      // 父卡的 card_id/extends 不应污染最终结果，最终值由最后统一覆盖
      const { card_id: _cid, extends: _ext, ...rest } = raw.layer;
      layers.push(rest as DeepPartial<CharacterCardConfig>);
    }
    return layers;
  }

  private readRaw(cardId: string): RawCard {
    const cached = this.rawCache.get(cardId);
    if (cached) return cached;
    const dir = path.join(this.options.cardsRoot, cardId);
    const cardJsonPath = path.join(dir, 'card.json');
    if (!fs.existsSync(cardJsonPath)) {
      throw new Error(`找不到角色卡 ${cardId}（缺少 ${cardJsonPath}）`);
    }
    const cardJson = readJsonFile(cardJsonPath);
    if (!isPlainObject(cardJson)) {
      throw new ConfigValidationError(`角色卡 ${cardId} 校验失败`, ['card.json 顶层必须是对象']);
    }
    const parents = asStringArray(cardJson.extends, `${cardId}.extends`);

    let layer: RawCard['layer'] = { ...(cardJson as DeepPartial<CharacterCardConfig>) };

    // schedule.json：作为 card.json 之上的一层补丁
    const schedulePath = path.join(dir, 'schedule.json');
    if (fs.existsSync(schedulePath)) {
      const scheduleJson = readJsonFile(schedulePath);
      if (!isPlainObject(scheduleJson)) {
        throw new ConfigValidationError(`角色卡 ${cardId} 校验失败`, ['schedule.json 顶层必须是对象']);
      }
      // schedule.json 既可以是完整 schedule，也可以是 { schedule: {...} } 包装
      const schedulePatch = isPlainObject(scheduleJson.schedule) ? scheduleJson.schedule : scheduleJson;
      layer = deepMerge(layer, { schedule: schedulePatch } as DeepPartial<CharacterCardConfig>, {
        identityKeys: this.identityKeys,
      });
    }

    // persona.md：覆盖 card.json 中的 persona
    const personaPath = path.join(dir, 'persona.md');
    if (fs.existsSync(personaPath)) {
      layer = { ...layer, persona: fs.readFileSync(personaPath, 'utf8').trim() };
    }

    // card.json 里的卡 id 应与目录一致（缺省时采用目录名）
    if (typeof layer.card_id === 'string' && layer.card_id !== cardId) {
      throw new Error(`角色卡目录 ${cardId} 与 card.json 中的 card_id (${layer.card_id}) 不一致`);
    }

    const raw: RawCard = {
      cardId,
      layer: { ...layer, card_id: cardId, extends: parents },
      parents,
    };
    this.rawCache.set(cardId, raw);
    return raw;
  }
}

const WEEKDAY_SET: ReadonlySet<string> = new Set<Weekday>(['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun']);
const PRIVACY_SET = new Set(['public', 'semi_private', 'private']);
const AVAILABILITY_SET = new Set(['available', 'busy', 'sleeping', 'away']);

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function pushErrors(errors: string[], condition: boolean, message: string): void {
  if (!condition) errors.push(message);
}

/** 校验合并后的角色卡（返回错误列表，不抛异常）。 */
export function validateCardConfig(card: unknown): string[] {
  const errors: string[] = [];
  if (!isPlainObject(card)) return ['角色卡顶层必须是对象'];

  pushErrors(errors, typeof card.card_id === 'string' && card.card_id.length > 0, 'card_id 必须是非空字符串');
  pushErrors(errors, typeof card.name === 'string' && card.name.length > 0, 'name 必须是非空字符串');
  pushErrors(errors, typeof card.persona === 'string', 'persona 必须是字符串（可来自 persona.md）');
  pushErrors(
    errors,
    Array.isArray(card.enabled_modules) && card.enabled_modules.every((m) => typeof m === 'string'),
    'enabled_modules 必须是字符串数组',
  );
  pushErrors(
    errors,
    Array.isArray(card.extends) && card.extends.every((m) => typeof m === 'string'),
    'extends 必须是字符串数组',
  );

  // ---- schedule ----
  const schedule = card.schedule;
  if (!isPlainObject(schedule)) {
    errors.push('schedule 必须是对象');
  } else {
    const anchors = schedule.location_anchors;
    if (!isPlainObject(anchors) || !Object.values(anchors).every((v) => typeof v === 'string')) {
      errors.push('schedule.location_anchors 必须是 { 别名: location_id } 的对象');
    }
    const routines = schedule.fixed_routines;
    if (!Array.isArray(routines)) {
      errors.push('schedule.fixed_routines 必须是数组');
    } else {
      const ids = new Set<string>();
      routines.forEach((r, i) => {
        const tag = `schedule.fixed_routines[${i}]`;
        if (!isPlainObject(r)) {
          errors.push(`${tag} 必须是对象`);
          return;
        }
        pushErrors(errors, typeof r.routine_id === 'string' && r.routine_id.length > 0, `${tag}.routine_id 必须是非空字符串`);
        if (typeof r.routine_id === 'string') {
          pushErrors(errors, !ids.has(r.routine_id), `${tag}.routine_id 重复: ${r.routine_id}`);
          ids.add(r.routine_id);
        }
        pushErrors(
          errors,
          Array.isArray(r.weekdays) && r.weekdays.every((w) => typeof w === 'string' && WEEKDAY_SET.has(w)),
          `${tag}.weekdays 必须是星期数组（mon..sun）`,
        );
        pushErrors(errors, isFiniteNumber(r.start_minutes), `${tag}.start_minutes 必须是数字`);
        pushErrors(errors, isFiniteNumber(r.end_minutes), `${tag}.end_minutes 必须是数字`);
        pushErrors(errors, typeof r.location_ref === 'string' && r.location_ref.length > 0, `${tag}.location_ref 必须是非空字符串`);
        pushErrors(errors, typeof r.activity === 'string', `${tag}.activity 必须是字符串`);
        pushErrors(errors, typeof r.availability === 'string' && AVAILABILITY_SET.has(r.availability), `${tag}.availability 非法`);
        pushErrors(errors, typeof r.scene_seed === 'string', `${tag}.scene_seed 必须是字符串`);
      });
    }
    const pool = schedule.random_activity_pool;
    if (!Array.isArray(pool)) {
      errors.push('schedule.random_activity_pool 必须是数组');
    } else {
      const ids = new Set<string>();
      pool.forEach((item, i) => {
        const tag = `schedule.random_activity_pool[${i}]`;
        if (!isPlainObject(item)) {
          errors.push(`${tag} 必须是对象`);
          return;
        }
        pushErrors(errors, typeof item.activity_id === 'string' && item.activity_id.length > 0, `${tag}.activity_id 必须是非空字符串`);
        if (typeof item.activity_id === 'string') {
          pushErrors(errors, !ids.has(item.activity_id), `${tag}.activity_id 重复: ${item.activity_id}`);
          ids.add(item.activity_id);
        }
        pushErrors(errors, typeof item.activity === 'string', `${tag}.activity 必须是字符串`);
        pushErrors(errors, typeof item.location_ref === 'string' && item.location_ref.length > 0, `${tag}.location_ref 必须是非空字符串`);
        pushErrors(errors, typeof item.availability === 'string' && AVAILABILITY_SET.has(item.availability), `${tag}.availability 非法`);
        pushErrors(errors, typeof item.scene_seed === 'string', `${tag}.scene_seed 必须是字符串`);
        pushErrors(errors, isFiniteNumber(item.base_weight) && item.base_weight >= 0, `${tag}.base_weight 必须是非负数字`);
        pushErrors(errors, Array.isArray(item.conditions), `${tag}.conditions 必须是数组`);
        pushErrors(errors, Array.isArray(item.weight_modifiers), `${tag}.weight_modifiers 必须是数组`);
        pushErrors(
          errors,
          Array.isArray(item.duration_range_minutes) &&
            item.duration_range_minutes.length === 2 &&
            item.duration_range_minutes.every(isFiniteNumber) &&
            item.duration_range_minutes[0] > 0 &&
            item.duration_range_minutes[0] <= item.duration_range_minutes[1],
          `${tag}.duration_range_minutes 必须是 [最小分钟, 最大分钟] 且最小 > 0`,
        );
      });
    }
  }

  // ---- relationship_overrides ----
  const rel = card.relationship_overrides;
  if (!isPlainObject(rel)) {
    errors.push('relationship_overrides 必须是对象');
  } else {
    if (rel.initial_attributes !== undefined) {
      if (!isPlainObject(rel.initial_attributes)) {
        errors.push('relationship_overrides.initial_attributes 必须是对象');
      } else {
        for (const [key, value] of Object.entries(rel.initial_attributes)) {
          if (!RELATIONSHIP_ATTRIBUTE_KEYS.includes(key as never)) {
            errors.push(`relationship_overrides.initial_attributes 含未知属性: ${key}`);
          }
          pushErrors(
            errors,
            isFiniteNumber(value) && value >= 0 && value <= 100,
            `relationship_overrides.initial_attributes.${key} 必须在 0~100`,
          );
        }
      }
    }
    if (rel.initial_stage !== undefined) {
      pushErrors(
        errors,
        typeof rel.initial_stage === 'string' && RELATIONSHIP_STAGES.includes(rel.initial_stage as never),
        'relationship_overrides.initial_stage 非法',
      );
    }
    if (rel.initial_flags !== undefined) {
      pushErrors(
        errors,
        Array.isArray(rel.initial_flags) && rel.initial_flags.every((f) => typeof f === 'string'),
        'relationship_overrides.initial_flags 必须是字符串数组',
      );
    }
    if (rel.personality_modifiers !== undefined) {
      if (!isPlainObject(rel.personality_modifiers)) {
        errors.push('relationship_overrides.personality_modifiers 必须是对象');
      } else {
        for (const [key, value] of Object.entries(rel.personality_modifiers)) {
          pushErrors(
            errors,
            isFiniteNumber(value) && value >= 0.5 && value <= 1.5,
            `relationship_overrides.personality_modifiers.${key} 必须在 0.5~1.5`,
          );
        }
      }
    }
    if (rel.stage_debounce !== undefined) {
      if (!isPlainObject(rel.stage_debounce)) {
        errors.push('relationship_overrides.stage_debounce 必须是对象');
      } else {
        for (const key of ['upgrade_streak', 'downgrade_streak']) {
          const v = rel.stage_debounce[key];
          if (v !== undefined) {
            pushErrors(errors, isFiniteNumber(v) && v >= 1 && Number.isInteger(v), `relationship_overrides.stage_debounce.${key} 必须是正整数`);
          }
        }
      }
    }
  }

  // ---- emotion_config ----
  const emo = card.emotion_config;
  if (!isPlainObject(emo)) {
    errors.push('emotion_config 必须是对象');
  } else {
    for (const key of ['decay_per_turn', 'clear_threshold', 'default_duration_turns', 'same_emotion_blend']) {
      const v = emo[key];
      if (v !== undefined) pushErrors(errors, isFiniteNumber(v), `emotion_config.${key} 必须是数字`);
    }
  }

  // ---- lorebook ----
  if (!Array.isArray(card.lorebook)) {
    errors.push('lorebook 必须是数组');
  } else {
    const keys = new Set<string>();
    card.lorebook.forEach((entry, i) => {
      const tag = `lorebook[${i}]`;
      if (!isPlainObject(entry)) {
        errors.push(`${tag} 必须是对象`);
        return;
      }
      pushErrors(errors, typeof entry.key === 'string' && entry.key.length > 0, `${tag}.key 必须是非空字符串`);
      if (typeof entry.key === 'string') {
        pushErrors(errors, !keys.has(entry.key), `${tag}.key 重复: ${entry.key}`);
        keys.add(entry.key);
      }
      pushErrors(errors, Array.isArray(entry.triggers) && entry.triggers.every((t) => typeof t === 'string'), `${tag}.triggers 必须是字符串数组`);
      pushErrors(errors, typeof entry.content === 'string', `${tag}.content 必须是字符串`);
    });
  }

  if (!Array.isArray(card.secret_defs)) errors.push('secret_defs 必须是数组');
  if (!Array.isArray(card.memory_seed)) errors.push('memory_seed 必须是数组');
  if (!Array.isArray(card.custom_events)) errors.push('custom_events 必须是数组');

  return errors;
}

/** 补齐所有必填字段并去除 undefined；在 validateCardConfig 之后调用。 */
function normalizeCardDefaults(card: CharacterCardConfig): CharacterCardConfig {
  const schedule = card.schedule;
  return {
    ...card,
    enabled_modules: card.enabled_modules ?? [],
    extends: [...(card.extends ?? [])],
    schedule: {
      location_anchors: schedule?.location_anchors ?? {},
      fixed_routines: schedule?.fixed_routines ?? [],
      random_activity_pool: schedule?.random_activity_pool ?? [],
    },
    relationship_overrides: card.relationship_overrides ?? {},
    emotion_config: { ...BUILTIN_EMOTION_CONFIG, ...(card.emotion_config ?? {}) },
    lorebook: card.lorebook ?? [],
    secret_defs: card.secret_defs ?? [],
    memory_seed: card.memory_seed ?? [],
    custom_events: card.custom_events ?? [],
    phone: card.phone ?? {},
    meta: card.meta ?? {},
  };
}
