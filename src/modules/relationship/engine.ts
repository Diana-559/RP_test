import { randomUUID } from 'node:crypto';
import type {
  CharacterCardConfig,
  CharacterRuntimeState,
  CustomEventDef,
  DesireMode,
  EmotionSuggestion,
  EventLedgerEntry,
  ExtractionEvent,
  PersonalityModifiers,
  RelationshipApplyResult,
  RelationshipAttributes,
  RelationshipAttributeKey,
  RelationshipDelta,
  RelationshipEventRule,
  RelationshipOverrides,
  RelationshipRulesConfig,
  RelationshipStage,
  RelationshipStageRule,
  RelationshipState,
  StageDebounceConfig,
} from '../../types/schema.js';
import { RELATIONSHIP_ATTRIBUTE_KEYS, RELATIONSHIP_STAGES } from '../../types/schema.js';
import { clamp, round1 } from '../../utils/seeded_rng.js';
import { deepMerge } from '../../core/card_loader/merge.js';

/* ══════════════════════════════ 默认配置 ══════════════════════════════ */

export const DEFAULT_INITIAL_ATTRIBUTES: RelationshipAttributes = {
  affection: 20,
  trust: 20,
  attachment: 10,
  desire: 5,
  respect: 30,
  security: 25,
  familiarity: 10,
  possessiveness: 5,
};

export const DEFAULT_PERSONALITY_MODIFIERS: PersonalityModifiers = {
  jealousy_sensitivity: 1.0,
  emotional_expression: 1.0,
  attachment_tendency: 1.0,
  trust_building_speed: 1.0,
  forgiveness_tendency: 1.0,
  romantic_openness: 1.0,
  boundary_strictness: 1.0,
};

export const DEFAULT_STAGE_DEBOUNCE: StageDebounceConfig = {
  upgrade_streak: 2,
  downgrade_streak: 3,
};

export const DEFAULT_STAGE_RULES: Record<RelationshipStage, RelationshipStageRule> = {
  stranger: {},
  acquaintance: { all: { familiarity_min: 8, affection_min: 10 } },
  familiar: { all: { familiarity_min: 18, affection_min: 18, trust_min: 18 } },
  friend: { all: { affection_min: 40, trust_min: 35, familiarity_min: 25 } },
  close_friend: { all: { affection_min: 55, trust_min: 55, security_min: 45, familiarity_min: 45 } },
  ambiguous: { all: { affection_min: 60, desire_min: 50, familiarity_min: 35 } },
  lover: {
    all: { affection_min: 75, trust_min: 65, familiarity_min: 40 },
    required_flags: ['relationship_confirmed'],
  },
  deep_intimacy: {
    all: { affection_min: 85, trust_min: 80, attachment_min: 70, security_min: 70 },
    required_flags: ['relationship_confirmed', 'major_shared_experience'],
  },
};

export interface ResolvedRelationshipRules {
  attribute_min: number;
  attribute_max: number;
  normal_event_delta_cap: number;
  major_event_delta_cap: number;
  normal_turn_delta_cap: number;
  major_turn_delta_cap: number;
  confidence_floor: number;
  confidence_full: number;
  repetition_window_turns: number;
  positive_repetition_multipliers: number[];
  negative_repetition_multipliers: number[];
  backlash_threshold: number;
  stage_debounce: StageDebounceConfig;
  stages: Record<RelationshipStage, RelationshipStageRule>;
}

export const DEFAULT_RELATIONSHIP_RULES: ResolvedRelationshipRules = {
  attribute_min: 0,
  attribute_max: 100,
  normal_event_delta_cap: 5,
  major_event_delta_cap: 15,
  normal_turn_delta_cap: 8,
  major_turn_delta_cap: 18,
  confidence_floor: 0.45,
  confidence_full: 0.75,
  repetition_window_turns: 6,
  positive_repetition_multipliers: [1, 0.6, 0.3, 0.15],
  negative_repetition_multipliers: [1, 1.15, 1.3, 1.45, 1.5],
  backlash_threshold: 20,
  stage_debounce: DEFAULT_STAGE_DEBOUNCE,
  stages: DEFAULT_STAGE_RULES,
};

/** 把世界/角色覆盖规则与内置默认值合并 */
export function resolveRelationshipRules(overrides?: RelationshipRulesConfig): ResolvedRelationshipRules {
  const merged = deepMerge(DEFAULT_RELATIONSHIP_RULES, (overrides ?? {}) as Partial<ResolvedRelationshipRules>);
  return {
    ...merged,
    stage_debounce: { ...DEFAULT_STAGE_DEBOUNCE, ...(merged.stage_debounce ?? {}) },
    stages: { ...DEFAULT_STAGE_RULES, ...(merged.stages ?? {}) },
  };
}

/* ══════════════════════════════ 事件白名单 ══════════════════════════════ */

/**
 * 白名单事件效果表。
 * 公式：delta = base_delta × importance × confidence_scale × personality_modifier × state_modifier × repetition_modifier
 * - importance 钳制在 0.5~2.0
 * - 置信度低于 floor 丢弃；低于 full 时按置信度衰减
 * - personality_modifier 由事件的 personality_key 决定：负向事件取 2 - 值（反噬/低宽恕惩罚更重）
 * - state_modifier：正向 = 1.25 - 当前值/200；负向 = 0.75 + 当前值/200
 * - repetition_modifier：正向重复递减 [1,0.6,0.3,0.15]（超出后为 0），负向重复递增 [1,1.15,1.3,1.45,1.5]
 * - 普通事件单项增量上限 5，重大事件 15（{@link RelationshipRulesConfig} 可覆盖）
 * AI 提供的 candidate_targets 一律不参与最终数值计算。
 */
export const RELATIONSHIP_EVENT_RULES: Record<string, RelationshipEventRule> = {
  emotional_support: {
    type: 'emotional_support',
    label: '情感支持',
    effects: { affection: 2, trust: 3, security: 3, attachment: 1 },
    personality_key: 'trust_building_speed',
  },
  keep_promise: {
    type: 'keep_promise',
    label: '履行承诺',
    effects: { trust: 5, respect: 2, security: 2 },
    personality_key: 'trust_building_speed',
  },
  remember_preference: {
    type: 'remember_preference',
    label: '记住偏好',
    effects: { affection: 2, familiarity: 3 },
    personality_key: 'attachment_tendency',
  },
  shared_success: {
    type: 'shared_success',
    label: '共同克服困难',
    effects: { affection: 3, trust: 3, attachment: 2, respect: 2 },
    personality_key: 'trust_building_speed',
  },
  public_humiliation: {
    type: 'public_humiliation',
    label: '当众羞辱',
    effects: { affection: -5, respect: -5, security: -4 },
    personality_key: 'forgiveness_tendency',
    invert_personality: true,
  },
  betrayal: {
    type: 'betrayal',
    label: '背叛',
    effects: { trust: -12, security: -8, affection: -6 },
    major: true,
    personality_key: 'forgiveness_tendency',
    invert_personality: true,
    add_flags: ['backlash', 'betrayed'],
    remove_flags: ['relationship_confirmed', 'romantic_tension_established'],
  },
  romantic_interaction: {
    type: 'romantic_interaction',
    label: '浪漫互动',
    effects: { affection: 2, desire: 3 },
    personality_key: 'romantic_openness',
  },
  jealousy_trigger: {
    type: 'jealousy_trigger',
    label: '嫉妒触发',
    effects: { possessiveness: 3 },
    personality_key: 'jealousy_sensitivity',
  },
  relationship_confirmed: {
    type: 'relationship_confirmed',
    label: '确认关系',
    effects: { affection: 4, trust: 3, security: 2 },
    major: true,
    personality_key: 'romantic_openness',
    add_flags: ['relationship_confirmed'],
    remove_flags: ['broken_up', 'betrayed'],
  },
  major_shared_experience: {
    type: 'major_shared_experience',
    label: '重大共同经历',
    effects: { affection: 3, trust: 3, attachment: 2, respect: 2, familiarity: 2 },
    major: true,
    personality_key: 'trust_building_speed',
    add_flags: ['major_shared_experience'],
  },
  romantic_tension: {
    type: 'romantic_tension',
    label: '暧昧张力',
    effects: { desire: 3, affection: 1 },
    personality_key: 'romantic_openness',
    add_flags: ['romantic_tension_established'],
  },
  apology: {
    type: 'apology',
    label: '道歉修复',
    effects: { trust: 2, affection: 1, security: 2 },
    personality_key: 'forgiveness_tendency',
  },
  boundary_respect: {
    type: 'boundary_respect',
    label: '尊重边界',
    effects: { trust: 3, respect: 3, security: 3 },
    personality_key: 'trust_building_speed',
  },
  breakup: {
    type: 'breakup',
    label: '分手/决裂',
    effects: { affection: -8, trust: -8, security: -8, attachment: -4, possessiveness: -3 },
    major: true,
    personality_key: 'forgiveness_tendency',
    invert_personality: true,
    add_flags: ['backlash', 'broken_up'],
    remove_flags: ['relationship_confirmed', 'romantic_tension_established'],
  },
  casual_bonding: {
    type: 'casual_bonding',
    label: '日常愉快互动',
    effects: { affection: 1, familiarity: 1.5, security: 0.5 },
    personality_key: 'emotional_expression',
  },
  gift_or_thoughtful_act: {
    type: 'gift_or_thoughtful_act',
    label: '赠礼或贴心举动',
    effects: { affection: 3, familiarity: 1, attachment: 1 },
    personality_key: 'attachment_tendency',
  },
  vulnerability_shared: {
    type: 'vulnerability_shared',
    label: '坦露脆弱或秘密',
    effects: { trust: 3.5, security: 3, familiarity: 3, attachment: 2 },
    personality_key: 'trust_building_speed',
  },
  promise_made: {
    type: 'promise_made',
    label: '许下重要承诺',
    effects: { trust: 1, security: 1 },
    personality_key: 'trust_building_speed',
  },
  competence_or_protection: {
    type: 'competence_or_protection',
    label: '展现能力或保护角色',
    effects: { respect: 4, security: 3.5, trust: 2, affection: 1.5 },
    personality_key: 'trust_building_speed',
  },
  neglect_or_cold_shoulder: {
    type: 'neglect_or_cold_shoulder',
    label: '冷落敷衍',
    effects: { affection: -2, security: -2.5, attachment: -1 },
    personality_key: 'forgiveness_tendency',
    invert_personality: true,
  },
  argument_or_conflict: {
    type: 'argument_or_conflict',
    label: '争执冲突',
    effects: { affection: -2.5, security: -2.5, respect: -1.5 },
    personality_key: 'forgiveness_tendency',
    invert_personality: true,
  },
  boundary_violation: {
    type: 'boundary_violation',
    label: '越界或冒犯',
    effects: { security: -5, respect: -4.5, trust: -3.5, affection: -3 },
    personality_key: 'boundary_strictness',
  },
  break_promise: {
    type: 'break_promise',
    label: '违背承诺',
    effects: { trust: -6, respect: -3, security: -3.5, affection: -2 },
    personality_key: 'forgiveness_tendency',
    invert_personality: true,
  },
  lie_or_deception: {
    type: 'lie_or_deception',
    label: '欺骗或隐瞒',
    effects: { trust: -7, security: -4, respect: -3 },
    personality_key: 'forgiveness_tendency',
    invert_personality: true,
  },
};

export function isKnownRelationshipEvent(type: string): boolean {
  return Object.prototype.hasOwnProperty.call(RELATIONSHIP_EVENT_RULES, type);
}

/* ══════════════════════════════ 初始化 ══════════════════════════════ */

export function initPersonality(card: CharacterCardConfig): PersonalityModifiers {
  const overrides = card.relationship_overrides.personality_modifiers ?? {};
  const out = { ...DEFAULT_PERSONALITY_MODIFIERS };
  for (const key of Object.keys(DEFAULT_PERSONALITY_MODIFIERS) as Array<keyof PersonalityModifiers>) {
    const v = overrides[key];
    if (v !== undefined && Number.isFinite(v)) out[key] = clamp(v, 0.5, 1.5);
  }
  return out;
}

export function initRelationshipState(
  card: CharacterCardConfig,
  rulesOverrides?: RelationshipRulesConfig,
): RelationshipState {
  const rules = resolveRelationshipRules(rulesOverrides);
  const attributes = { ...DEFAULT_INITIAL_ATTRIBUTES };
  const initial = card.relationship_overrides.initial_attributes ?? {};
  for (const key of RELATIONSHIP_ATTRIBUTE_KEYS) {
    const v = initial[key];
    if (v !== undefined && Number.isFinite(v)) {
      attributes[key] = clamp(round1(v), rules.attribute_min, rules.attribute_max);
    }
  }
  const overrides: RelationshipOverrides = card.relationship_overrides;
  const stage =
    overrides.initial_stage && RELATIONSHIP_STAGES.includes(overrides.initial_stage)
      ? overrides.initial_stage
      : 'stranger';
  const desireMode: DesireMode = overrides.desire_mode ?? 'romantic';
  if (desireMode === 'platonic_only') {
    attributes.desire = Math.min(attributes.desire, 15);
  }
  return {
    desire_mode: desireMode,
    attributes,
    stage,
    flags: [...new Set(overrides.initial_flags ?? [])],
    stage_state: { candidate: null, streak: 0, lower_streak: 0, last_changed_turn: 0 },
  };
}

/* ══════════════════════════════ 阶段机 ══════════════════════════════ */

function thresholdAttribute(key: string): RelationshipAttributeKey | null {
  if (!key.endsWith('_min')) return null;
  const attr = key.slice(0, -4);
  return (RELATIONSHIP_ATTRIBUTE_KEYS as readonly string[]).includes(attr) ? (attr as RelationshipAttributeKey) : null;
}

export function isStageEligible(
  stage: RelationshipStage,
  attributes: RelationshipAttributes,
  flags: readonly string[],
  rules: ResolvedRelationshipRules = DEFAULT_RELATIONSHIP_RULES,
  desireMode?: DesireMode,
): boolean {
  if (desireMode === 'platonic_only' && (stage === 'ambiguous' || stage === 'lover' || stage === 'deep_intimacy')) {
    return false;
  }
  const rule = rules.stages[stage];
  if (!rule) return stage === 'stranger';
  for (const flag of rule.required_flags ?? []) {
    if (!flags.includes(flag)) return false;
  }
  for (const [key, value] of Object.entries(rule.all ?? {})) {
    const attr = thresholdAttribute(key);
    if (!attr || typeof value !== 'number') continue;
    if (attributes[attr] < value) return false;
  }
  return true;
}

/** 当前属性/标记下满足条件的最高阶段 */
export function highestEligibleStage(
  attributes: RelationshipAttributes,
  flags: readonly string[],
  rules: ResolvedRelationshipRules = DEFAULT_RELATIONSHIP_RULES,
  desireMode?: DesireMode,
): RelationshipStage {
  for (let i = RELATIONSHIP_STAGES.length - 1; i >= 0; i--) {
    const stage = RELATIONSHIP_STAGES[i];
    if (isStageEligible(stage, attributes, flags, rules, desireMode)) return stage;
  }
  return 'stranger';
}

/* ══════════════════════════════ 事件结算 ══════════════════════════════ */

export interface ApplyRelationshipInput {
  sessionId: string;
  swipeId: string;
  characterState: CharacterRuntimeState;
  events: readonly ExtractionEvent[];
  turnId: number;
  worldAbsMinutes: number;
  rules?: RelationshipRulesConfig;
  /** 可选：角色卡自定义事件定义，含 effects 时自动纳入本角色白名单 */
  customEvents?: readonly CustomEventDef[];
}

function finiteOr(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

/** 修正系数保留 3 位小数（人格 0.95 这类值不能被四舍五入成 1） */
function round3(value: number): number {
  return Math.round(value * 1000) / 1000;
}

/**
 * 对单个角色结算一批抽取事件：
 *  - 白名单过滤 + 同轮同类型去重（保留重要度×置信度最高的一条）
 *  - confidence 门控、人格修正、状态修正、重复递减/递增、增量上限、0~100 钳制、1 位小数
 *  - 阶段防抖状态机：升级需连续升级次数、降级需连续不满足次数；重大负面/反噬可立即降级
 *  - 事件写入 event_history 与 event_ledger
 *  - 原地修改 characterState，返回结算明细
 */
export function applyRelationshipEvents(input: ApplyRelationshipInput): RelationshipApplyResult {
  const { characterState, sessionId, swipeId, turnId, worldAbsMinutes } = input;
  const rules = resolveRelationshipRules(input.rules);
  const rel = characterState.relationship;
  const deltas: RelationshipDelta[] = [];
  const ledger: EventLedgerEntry[] = [];
  const flagsAddedOverall = new Set<string>();
  const flagsRemovedOverall = new Set<string>();
  const stageBefore = rel.stage;

  // 合并角色卡自定义数值事件到本轮规则表
  const customRuleMap: Record<string, RelationshipEventRule> = {};
  for (const ce of input.customEvents ?? []) {
    if (ce && ce.key && ce.effects && Object.keys(ce.effects).length > 0) {
      customRuleMap[ce.key] = {
        type: ce.key,
        label: ce.description || ce.key,
        effects: ce.effects,
        major: ce.major,
        personality_key: ce.personality_key,
        invert_personality: ce.invert_personality,
        add_flags: ce.add_flags,
        remove_flags: ce.remove_flags,
      };
    }
  }
  const resolveEventRule = (type: string): RelationshipEventRule | undefined =>
    customRuleMap[type] ?? RELATIONSHIP_EVENT_RULES[type];

  let emotionOverride: EmotionSuggestion | null = null;
  const turnCumulative: Partial<Record<RelationshipAttributeKey, number>> = {};
  let hasMajorEventThisTurn = false;

  // 1) 白名单 + 同轮去重（保留重要度×置信度最高者）
  const chosen = new Map<string, ExtractionEvent>();
  for (const event of input.events ?? []) {
    if (!event || typeof event.type !== 'string' || !resolveEventRule(event.type)) continue;
    const score = finiteOr(event.importance, 1) * finiteOr(event.confidence, 0.7);
    const current = chosen.get(event.type);
    if (!current) {
      chosen.set(event.type, event);
      continue;
    }
    const currentScore = finiteOr(current.importance, 1) * finiteOr(current.confidence, 0.7);
    if (score > currentScore) chosen.set(event.type, event);
  }

  const trustBefore = rel.attributes.trust;
  const securityBefore = rel.attributes.security;

  for (const event of chosen.values()) {
    const baseRule = resolveEventRule(event.type);
    if (!baseRule) continue;

    // 越级调情反噬（v2.0）：关系不到位或纯友情角色下触发浪漫互动时，转为不适反噬
    let rule = baseRule;
    if (
      event.type === 'romantic_interaction' &&
      (rel.attributes.affection < 30 || rel.attributes.security < 25 || rel.desire_mode === 'platonic_only')
    ) {
      rule = {
        ...baseRule,
        label: '越级调情反噬',
        effects: { affection: -2.5, security: -3, respect: -2, desire: -2 },
        personality_key: 'boundary_strictness',
        invert_personality: false,
      };
      emotionOverride = { primary: 'embarrassed', intensity: 60, duration_turns: 2 };
    }
    if (rule.major) hasMajorEventThisTurn = true;

    const importance = clamp(finiteOr(event.importance, 1), 0.5, 2.0);
    const rawConfidence = clamp(finiteOr(event.confidence, 0.7), 0, 1);
    const hasEvidence =
      typeof event.evidence_quote === 'string' && event.evidence_quote.trim().length > 0;
    // 缺乏上下文证据时降低置信度权重
    const effectiveConfidence = rawConfidence * (hasEvidence ? 1 : 0.7);
    if (effectiveConfidence < rules.confidence_floor) continue;
    const confidenceScale = effectiveConfidence < rules.confidence_full ? effectiveConfidence : 1;

    const isNegative = Object.values(rule.effects).some((v) => (v ?? 0) < 0);

    // 重复修正：窗口内同类型、同方向的历史事件次数
    const priorCount = characterState.event_history.filter(
      (h) =>
        h.event_type === event.type &&
        h.negative === isNegative &&
        h.turn_id < turnId &&
        h.turn_id > turnId - rules.repetition_window_turns,
    ).length;
    let repetitionModifier: number;
    if (isNegative) {
      const arr = rules.negative_repetition_multipliers;
      repetitionModifier = arr.length > 0 ? arr[Math.min(priorCount, arr.length - 1)] : 1;
    } else {
      const arr = rules.positive_repetition_multipliers;
      repetitionModifier = arr.length > 0 ? (priorCount >= arr.length ? 0 : arr[priorCount]) : 1;
    }

    // 人格修正
    let personalityModifier = 1;
    if (rule.personality_key) {
      const raw = characterState.personality[rule.personality_key] ?? 1;
      personalityModifier = rule.invert_personality ? 2 - raw : raw;
      personalityModifier = clamp(personalityModifier, 0.5, 1.5);
    }

    const cap = rule.major ? rules.major_event_delta_cap : rules.normal_event_delta_cap;
    const appliedDeltas: Record<string, number> = {};
    const details: RelationshipDelta['attribute_details'] = {};
    const stateModifiers: number[] = [];
    let clamped = false;

    for (const key of RELATIONSHIP_ATTRIBUTE_KEYS) {
      const base = rule.effects[key];
      if (base === undefined || base === 0) continue;
      const before = rel.attributes[key];
      const positive = base > 0;
      const stateModifier = positive ? 1.25 - before / 200 : 0.75 + before / 200;
      const raw =
        base * importance * confidenceScale * personalityModifier * stateModifier * repetitionModifier;
      let capped = clamp(raw, -cap, cap);
      if (Math.abs(capped - raw) > 1e-9) clamped = true;
      // 单回合累计变化上限保护
      const turnCap = hasMajorEventThisTurn ? rules.major_turn_delta_cap : rules.normal_turn_delta_cap;
      const usedThisTurn = turnCumulative[key] ?? 0;
      const nextTotal = clamp(usedThisTurn + capped, -turnCap, turnCap);
      const allowedDelta = nextTotal - usedThisTurn;
      if (Math.abs(allowedDelta - capped) > 1e-9) clamped = true;
      capped = allowedDelta;
      turnCumulative[key] = nextTotal;

      const unclampedAfter = before + capped;
      const maxBound = key === 'desire' && rel.desire_mode === 'platonic_only' ? Math.min(15, rules.attribute_max) : rules.attribute_max;
      const after = clamp(round1(unclampedAfter), rules.attribute_min, maxBound);
      if (Math.abs(round1(unclampedAfter) - after) > 1e-9) clamped = true;
      const applied = round1(after - before);
      rel.attributes[key] = after;
      details[key] = {
        base_delta: base,
        delta: applied,
        state_modifier: round3(stateModifier),
        before: round1(before),
        after,
      };
      if (Math.abs(applied) > 0) appliedDeltas[key] = applied;
      stateModifiers.push(stateModifier);
    }

    // 剧情标记
    const flagsAdded: string[] = [];
    const flagsRemoved: string[] = [];
    for (const flag of rule.remove_flags ?? []) {
      const idx = rel.flags.indexOf(flag);
      if (idx >= 0) {
        rel.flags.splice(idx, 1);
        flagsRemoved.push(flag);
        flagsRemovedOverall.add(flag);
      }
    }
    for (const flag of rule.add_flags ?? []) {
      if (!rel.flags.includes(flag)) {
        rel.flags.push(flag);
        flagsAdded.push(flag);
        flagsAddedOverall.add(flag);
      }
    }

    // 历史（重复递减/递增的依据）
    characterState.event_history.push({
      event_type: event.type,
      turn_id: turnId,
      intensity: round1(importance * confidenceScale),
      negative: isNegative,
      abs_minutes: worldAbsMinutes,
    });
    if (characterState.event_history.length > 200) {
      characterState.event_history.splice(0, characterState.event_history.length - 200);
    }

    const evidenceQuote = hasEvidence ? event.evidence_quote!.trim() : null;
    const delta: RelationshipDelta = {
      character_id: characterState.character_id,
      event_type: event.type,
      event_label: rule.label,
      deltas: appliedDeltas,
      importance: round3(importance),
      confidence: round3(effectiveConfidence),
      personality_modifier: round3(personalityModifier),
      state_modifier: stateModifiers.length
        ? round3(stateModifiers.reduce((a, b) => a + b, 0) / stateModifiers.length)
        : 0,
      repetition_modifier: round3(repetitionModifier),
      attribute_details: details,
      stage_before: stageBefore,
      stage_after: stageBefore,
      flags_added: flagsAdded,
      flags_removed: flagsRemoved,
      major: !!rule.major,
      evidence_quote: evidenceQuote,
      clamped,
    };
    deltas.push(delta);

    if (Object.keys(appliedDeltas).length > 0) {
      ledger.push({
        ledger_id: `ledger_${randomUUID()}`,
        session_id: sessionId,
        turn_id: turnId,
        swipe_id: swipeId,
        character_id: characterState.character_id,
        event_type: event.type,
        deltas: appliedDeltas,
        evidence_quote: evidenceQuote,
        world_abs_minutes: worldAbsMinutes,
      });
    }
  }

  // 2) 反噬：信任/安全感跌破阈值，或事件本身触发 backlash 标记（背叛、分手）
  const thresholdBroken =
    (trustBefore >= rules.backlash_threshold && rel.attributes.trust < rules.backlash_threshold) ||
    (securityBefore >= rules.backlash_threshold && rel.attributes.security < rules.backlash_threshold);
  if (thresholdBroken && !rel.flags.includes('backlash')) {
    rel.flags.push('backlash');
    flagsAddedOverall.add('backlash');
    ledger.push({
      ledger_id: `ledger_${randomUUID()}`,
      session_id: sessionId,
      turn_id: turnId,
      swipe_id: swipeId,
      character_id: characterState.character_id,
      event_type: 'backlash',
      deltas: {},
      evidence_quote: null,
      world_abs_minutes: worldAbsMinutes,
    });
  }
  const backlashTriggered = thresholdBroken || flagsAddedOverall.has('backlash');

  // 3) 阶段防抖状态机（每个结算都运行，即使没有事件）
  const st = { ...rel.stage_state };
  const curIdx = RELATIONSHIP_STAGES.indexOf(rel.stage);
  const eligible = highestEligibleStage(rel.attributes, rel.flags, rules, rel.desire_mode);
  const eliIdx = RELATIONSHIP_STAGES.indexOf(eligible);
  let nextStage: RelationshipStage = rel.stage;
  const debounce = rules.stage_debounce;

  if (eliIdx > curIdx) {
    if (st.candidate === eligible) st.streak += 1;
    else {
      st.candidate = eligible;
      st.streak = 1;
    }
    st.lower_streak = 0;
    if (st.streak >= debounce.upgrade_streak) {
      nextStage = eligible;
      st.candidate = null;
      st.streak = 0;
      st.lower_streak = 0;
      st.last_changed_turn = turnId;
    }
  } else if (eliIdx < curIdx) {
    st.candidate = null;
    st.streak = 0;
    if (backlashTriggered) {
      nextStage = eligible;
      st.lower_streak = 0;
      st.last_changed_turn = turnId;
    } else {
      st.lower_streak += 1;
      if (st.lower_streak >= debounce.downgrade_streak) {
        nextStage = eligible;
        st.lower_streak = 0;
        st.last_changed_turn = turnId;
      }
    }
  } else {
    st.candidate = null;
    st.streak = 0;
    st.lower_streak = 0;
    if (backlashTriggered && curIdx > 0) {
      nextStage = RELATIONSHIP_STAGES[curIdx - 1];
      st.last_changed_turn = turnId;
    }
  }

  rel.stage = nextStage;
  rel.stage_state = st;
  for (const d of deltas) {
    d.stage_before = stageBefore;
    d.stage_after = nextStage;
  }

  return {
    deltas,
    ledger,
    flags_added: [...flagsAddedOverall],
    flags_removed: [...flagsRemovedOverall],
    stage_before: stageBefore,
    stage_after: nextStage,
    emotion_override: emotionOverride,
  };
}

/* ══════════════════════════════ 秘密解锁与剧情时间衰减 ══════════════════════════════ */

/**
 * 检查角色所有 hidden 状态的秘密：一旦满足 unlock_conditions（缺省为 trust>=55 且 security>=45），
 * 自动解锁为 hinted，使其进入提示词供角色在合适时机流露。
 */
export function evaluateSecretUnlocks(
  charState: CharacterRuntimeState,
  card: CharacterCardConfig,
): string[] {
  const unlocked: string[] = [];
  const attrs = charState.relationship.attributes;
  const stage = charState.relationship.stage;
  const flags = charState.relationship.flags;

  for (const secret of charState.secrets) {
    if (secret.status !== 'hidden') continue;
    const def = card.secret_defs.find((d) => d.secret_id === secret.secret_id);
    if (!def) continue;
    const cond = def.unlock_conditions ?? { trust_min: 55, security_min: 45 };
    if (cond.trust_min !== undefined && attrs.trust < cond.trust_min) continue;
    if (cond.security_min !== undefined && attrs.security < cond.security_min) continue;
    if (cond.affection_min !== undefined && attrs.affection < cond.affection_min) continue;
    if (cond.familiarity_min !== undefined && attrs.familiarity < cond.familiarity_min) continue;
    if (cond.stage_in && cond.stage_in.length > 0 && !cond.stage_in.includes(stage)) continue;
    if (cond.required_flags && !cond.required_flags.every((f) => flags.includes(f))) continue;

    secret.status = 'hinted';
    unlocked.push(secret.secret_id);
  }
  return unlocked;
}

/**
 * 剧情内长时间无互动（单次跨越 >= 7 天，最多按 30 天折算）时的温和自然衰减。
 * trust / respect / familiarity 默认不自动衰减。
 */
export function applyStoryTimeDecay(
  charState: CharacterRuntimeState,
  daysCrossed: number,
): Partial<Record<RelationshipAttributeKey, number>> {
  if (daysCrossed < 7) return {};
  const effectiveWeeks = Math.min(daysCrossed, 30) / 7;
  const decaySpecs: Array<{ key: RelationshipAttributeKey; ratePerWeek: number; floor: number }> = [
    { key: 'affection', ratePerWeek: 1.0, floor: 25 },
    { key: 'attachment', ratePerWeek: 1.5, floor: 15 },
    { key: 'desire', ratePerWeek: 2.0, floor: 10 },
    { key: 'security', ratePerWeek: 1.0, floor: 20 },
    { key: 'possessiveness', ratePerWeek: 2.0, floor: 5 },
  ];
  const applied: Partial<Record<RelationshipAttributeKey, number>> = {};
  const attrs = charState.relationship.attributes;
  for (const spec of decaySpecs) {
    const before = attrs[spec.key];
    if (before <= spec.floor) continue;
    const after = Math.max(spec.floor, round1(before - spec.ratePerWeek * effectiveWeeks));
    const diff = round1(after - before);
    if (diff < 0) {
      attrs[spec.key] = after;
      applied[spec.key] = diff;
    }
  }
  return applied;
}
