/**
 * 全局类型契约。
 * 所有模块只依赖本文件中的类型定义，避免循环依赖。
 *
 * 关键约定：
 *  - 时间一律使用“全局绝对分钟” abs_minutes = (day - 1) * 1440 + time_minutes 做比较；
 *    time_minutes 只用于 UI 展示与每日固定日程匹配。
 *  - day 从 1 开始。
 */

/* ────────────────────────────── 基础枚举类型 ────────────────────────────── */

export type Weekday = 'mon' | 'tue' | 'wed' | 'thu' | 'fri' | 'sat' | 'sun';

/** 对话通道：面对面 / 手机 */
export type Channel = 'face_to_face' | 'phone';

/** 角色可联系状态 */
export type Availability = 'available' | 'busy' | 'sleeping' | 'away';

/** 天气键（由世界配置自定义，例如 sunny / cloudy / rainy / stormy / foggy） */
export type WeatherKey = string;

/** 地点隐私等级 */
export type PrivacyLevel = 'public' | 'semi_private' | 'private';

/** 行动切片的来源（对应 NPCAutonomy 的 5 级优先级） */
export type ActivitySliceSource =
  | 'schedule_override'
  | 'fixed_routine'
  | 'random_activity'
  | 'fallback_home';

/** 关系八维键 */
export type RelationshipAttributeKey =
  | 'affection'
  | 'trust'
  | 'attachment'
  | 'desire'
  | 'respect'
  | 'security'
  | 'familiarity'
  | 'possessiveness';

/** 关系阶段键 */
export type RelationshipStage =
  | 'stranger'
  | 'acquaintance'
  | 'familiar'
  | 'friend'
  | 'close_friend'
  | 'ambiguous'
  | 'lover'
  | 'deep_intimacy';

/** 关系八维键的固定顺序（用于展示、校验与测试） */
export const RELATIONSHIP_ATTRIBUTE_KEYS: readonly RelationshipAttributeKey[] = [
  'affection',
  'trust',
  'attachment',
  'desire',
  'respect',
  'security',
  'familiarity',
  'possessiveness',
];

/** 关系阶段的固定顺序（从疏到近） */
export const RELATIONSHIP_STAGES: readonly RelationshipStage[] = [
  'stranger',
  'acquaintance',
  'familiar',
  'friend',
  'close_friend',
  'ambiguous',
  'lover',
  'deep_intimacy',
];

export const RELATIONSHIP_ATTRIBUTE_LABELS: Record<RelationshipAttributeKey, string> = {
  affection: '好感',
  trust: '信任',
  attachment: '依赖',
  desire: '欲望/吸引',
  respect: '尊重',
  security: '安全感',
  familiarity: '熟悉度',
  possessiveness: '占有欲',
};

export const RELATIONSHIP_STAGE_LABELS: Record<RelationshipStage, string> = {
  stranger: '陌生人',
  acquaintance: '初识',
  familiar: '熟人',
  friend: '朋友',
  close_friend: '亲密朋友',
  ambiguous: '暧昧',
  lover: '恋人',
  deep_intimacy: '深度亲密',
};

export type DeepPartial<T> = T extends (infer U)[]
  ? U[]
  : T extends object
    ? { [K in keyof T]?: DeepPartial<T[K]> }
    : T;

/* ────────────────────────────── 时间 / 世界状态 ────────────────────────────── */

/** 一天内的分钟区间；start_minutes > end_minutes 时表示跨零点（如酒吧 1200~120）。 */
export interface TimeRange {
  start_minutes: number;
  end_minutes: number;
}

export interface PeriodDef extends TimeRange {
  key: string;
  name: string;
}

export interface WeatherChoice {
  weather: WeatherKey;
  weight: number;
}

/** 天气转移规则：from_weather === '*' 匹配任意当前天气；period 省略表示任意时段。 */
export interface WeatherRule {
  from_weather: WeatherKey | '*';
  period?: string;
  choices: WeatherChoice[];
}

/** 世界时钟状态（可被序列化进快照） */
export interface WorldState {
  world_id: string;
  /** 第几天，从 1 开始 */
  day: number;
  weekday: Weekday;
  /** 0..1439 */
  time_minutes: number;
  period: string;
  weather: WeatherKey;
  /** 玩家当前所在地点 id（供 NPC 别名 @player_district_public 等使用） */
  player_location_id: string;
}

export interface WorldTimeDelta {
  prevAbs: number;
  nextAbs: number;
  elapsedMinutes: number;
  daysCrossed: number;
  periodChanged: boolean;
  prevPeriod: string;
  nextPeriod: string;
  prevWeather: WeatherKey;
  nextWeather: WeatherKey;
}

/* ────────────────────────────── 地图 ────────────────────────────── */

export interface District {
  id: string;
  name: string;
  description?: string;
}

export interface Zone {
  id: string;
  name: string;
  description?: string;
  tags?: string[];
}

/** 准入规则。permission_required 时检查 gate_character_id 对应角色的关系。 */
export type AccessRule =
  | { type: 'public' }
  | {
      type: 'permission_required';
      /** 需要其许可的角色；玩家与该角色的关系满足 min_trust 或命中 or_flags 之一即可进入 */
      gate_character_id: string;
      min_trust?: number;
      or_flags?: string[];
      deny_reason?: string;
    };

export interface Place {
  id: string;
  name: string;
  district_id: string;
  description: string;
  atmosphere?: string;
  privacy: PrivacyLevel;
  zones?: Zone[];
  /** null / 省略 表示全天开放；start > end 表示跨零点。 */
  open_hours?: TimeRange | null;
  access_rule?: AccessRule | null;
  tags?: string[];
}

/** 地图图边：默认无向；directed=true 时仅 from → to 生效。 */
export interface MapEdge {
  from: string;
  to: string;
  walk_minutes: number;
  /** null / 省略 时回退到 walk_minutes */
  transit_minutes?: number | null;
  directed?: boolean;
  label?: string;
}

/* ────────────────────────────── 角色卡配置 ────────────────────────────── */

/** 五级行动优先级中第 2 级的约定/剧情覆盖 */
export interface ScheduleOverride {
  override_id: string;
  location_id: string;
  activity: string;
  availability?: Availability;
  /** 生效日（与 world.day 同一基准） */
  target_day: number;
  start_minutes: number;
  /** 若 end_minutes <= start_minutes 视为跨午夜到次日 */
  end_minutes: number;
  source: 'promise' | 'story' | 'manual';
  promise_id?: string;
  character_id?: string;
  created_at_abs_minutes?: number;
}

export interface FixedRoutine {
  routine_id: string;
  weekdays: Weekday[];
  start_minutes: number;
  end_minutes: number;
  /** 逻辑地点别名（@home 等）或原始 location_id */
  location_ref: string;
  activity: string;
  availability: Availability;
  scene_seed: string;
}

/* ----- 随机行动池条件 ----- */

export type ActivityCondition =
  | { type: 'period_in'; periods: string[] }
  | { type: 'period_not_in'; periods: string[] }
  | { type: 'weather_in'; weathers: WeatherKey[] }
  | { type: 'weather_not_in'; weathers: WeatherKey[] }
  | { type: 'weekday_in'; weekdays: Weekday[] }
  | { type: 'relationship_min'; attribute: RelationshipAttributeKey; value: number }
  | { type: 'relationship_max'; attribute: RelationshipAttributeKey; value: number }
  | { type: 'flag_present'; flag: string }
  | { type: 'flag_absent'; flag: string }
  | { type: 'location_open'; location_ref: string }
  | { type: 'player_location_is'; location_id: string };

export interface WeightModifier {
  when: ActivityCondition[];
  multiplier: number;
}

export interface RandomActivityItem {
  activity_id: string;
  activity: string;
  location_ref: string;
  availability: Availability;
  scene_seed: string;
  base_weight: number;
  conditions: ActivityCondition[];
  weight_modifiers: WeightModifier[];
  /** [最短分钟, 最长分钟] */
  duration_range_minutes: [number, number];
}

export interface CardSchedule {
  /** 逻辑地点别名 → location_id，例如 { "@home": "place_lin_home" } */
  location_anchors: Record<string, string>;
  fixed_routines: FixedRoutine[];
  random_activity_pool: RandomActivityItem[];
}

/* ----- 关系配置 ----- */

export type RelationshipAttributes = Record<RelationshipAttributeKey, number>;

export type DesireMode = 'romantic' | 'slow_burn' | 'platonic_only';

export interface PersonalityModifiers {
  /** 嫉妒敏感度 0.5~1.5 */
  jealousy_sensitivity: number;
  /** 情绪表达强度 0.5~1.5 */
  emotional_expression: number;
  /** 依恋倾向 0.5~1.5 */
  attachment_tendency: number;
  /** 建立信任的速度 0.5~1.5 */
  trust_building_speed: number;
  /** 原谅倾向 0.5~1.5（越低，负面事件伤害越大） */
  forgiveness_tendency: number;
  /** 对浪漫的开放度 0.5~1.5 */
  romantic_openness: number;
  /** 边界严格度 0.5~1.5（越高，越界或过早调情的反噬越重） */
  boundary_strictness?: number;
}

export interface StageDebounceConfig {
  /** 升级需要连续满足条件的结算次数 */
  upgrade_streak: number;
  /** 降级需要连续不满足条件的结算次数 */
  downgrade_streak: number;
}

export interface RelationshipOverrides {
  desire_mode?: DesireMode;
  initial_attributes?: Partial<RelationshipAttributes>;
  initial_stage?: RelationshipStage;
  initial_flags?: string[];
  personality_modifiers?: Partial<PersonalityModifiers>;
  stage_debounce?: Partial<StageDebounceConfig>;
}

export interface RelationshipStageRule {
  /** 全部满足 */
  all?: Partial<Record<`${RelationshipAttributeKey}_min`, number>>;
  /** 必须命中的剧情标记 */
  required_flags?: string[];
  /** 命中任一即可的剧情标记 */
  optional_flags?: string[];
}

export interface RelationshipRulesConfig {
  /** 各阶段规则；缺省阶段使用内置默认 */
  stages?: Partial<Record<RelationshipStage, RelationshipStageRule>>;
  /** 内置阈值覆盖 */
  attribute_min?: number;
  attribute_max?: number;
  normal_event_delta_cap?: number;
  major_event_delta_cap?: number;
  /** 单回合同一属性的累计增量上限（防止同轮多事件叠加爆表） */
  normal_turn_delta_cap?: number;
  major_turn_delta_cap?: number;
  /** 置信度低于此值时丢弃事件 */
  confidence_floor?: number;
  /** 低于此值的置信度会衰减重要度 */
  confidence_full?: number;
  /** 重复事件滑动窗口（回合数） */
  repetition_window_turns?: number;
  /** 连续重复的乘数序列（正向事件递减） */
  positive_repetition_multipliers?: number[];
  /** 连续重复的乘数序列（负面事件递增，制造反噬） */
  negative_repetition_multipliers?: number[];
  /** trust / security 低于此值触发反噬标记 */
  backlash_threshold?: number;
  /** 阶段防抖 */
  stage_debounce?: Partial<StageDebounceConfig>;
}

/* ----- 情绪配置 ----- */

export interface EmotionConfig {
  /** 每回合自然衰减的强度 */
  decay_per_turn: number;
  /** 强度低于此值清空当前情绪 */
  clear_threshold: number;
  /** 未给 duration_turns 时的默认持续回合 */
  default_duration_turns: number;
  /** 同一主情绪再次出现时的融合系数（新值权重） */
  same_emotion_blend: number;
}

/* ----- 世界书 / 秘密 / 记忆种子 ----- */

export interface LoreEntry {
  key: string;
  title?: string;
  triggers: string[];
  content: string;
  priority?: number;
  always_active?: boolean;
  character_ids?: string[];
}

export interface SecretUnlockConditions {
  trust_min?: number;
  security_min?: number;
  affection_min?: number;
  familiarity_min?: number;
  stage_in?: RelationshipStage[];
  required_flags?: string[];
}

export interface SecretDef {
  secret_id: string;
  content: string;
  /** 提示状态的秘密才会进入提示词 */
  hint?: string;
  /** 满足条件后自动由 hidden 解锁为 hinted */
  unlock_conditions?: SecretUnlockConditions;
}

export interface MemorySeed {
  summary: string;
  tags?: string[];
  emotional_weight?: number;
  location_id?: string | null;
}

/** 卡内自定义事件（用于配置合并与角色专属关系事件扩展） */
export interface CustomEventDef {
  key: string;
  description: string;
  conditions?: ActivityCondition[];
  /** 可选：配置后可直接作为该角色的关系事件白名单参与数值结算 */
  effects?: Partial<Record<RelationshipAttributeKey, number>>;
  major?: boolean;
  personality_key?: keyof PersonalityModifiers;
  invert_personality?: boolean;
  add_flags?: string[];
  remove_flags?: string[];
}

export interface PhoneConfig {
  number?: string;
  call_allowed?: boolean;
}

/** 最终合并完成的角色卡配置 */
export interface CharacterCardConfig {
  card_id: string;
  name: string;
  /** 来自 persona.md 的完整文本 */
  persona: string;
  enabled_modules: string[];
  /** 父卡 id 列表，按优先级从低到高合并 */
  extends: string[];
  schedule: CardSchedule;
  relationship_overrides: RelationshipOverrides;
  emotion_config: EmotionConfig;
  lorebook: LoreEntry[];
  secret_defs: SecretDef[];
  memory_seed: MemorySeed[];
  custom_events: CustomEventDef[];
  phone: PhoneConfig;
  meta: Record<string, unknown>;
}

/** 世界级角色卡默认值（GlobalDefaults 层） */
export type GlobalDefaults = DeepPartial<Omit<CharacterCardConfig, 'card_id' | 'extends' | 'persona'>> & {
  persona?: string;
};

/* ----- 提示词预算 ----- */

export interface SlotBudgets {
  system_rules: number;
  persona: number;
  world_slice: number;
  relationship: number;
  promises: number;
  memories: number;
  lorebook: number;
}

export interface PromptBudgetConfig {
  max_context_tokens: number;
  slot_budgets: SlotBudgets;
}

/* ----- 世界配置 ----- */

export interface WorldStartConfig {
  day?: number;
  weekday?: Weekday;
  time_minutes?: number;
  weather?: WeatherKey;
}

export interface WorldConfig {
  world_id: string;
  name: string;
  description?: string;
  starting_location_id: string;
  start?: WorldStartConfig;
  periods: PeriodDef[];
  weather_rules: WeatherRule[];
  districts: District[];
  places: Place[];
  edges: MapEdge[];
  card_defaults: GlobalDefaults;
  rules?: {
    relationship?: RelationshipRulesConfig;
    emotion?: EmotionConfig;
  };
  prompt?: Partial<PromptBudgetConfig> & { max_context_tokens?: number };
  /** 玩家默认名称 */
  default_player_name?: string;
}

/* ────────────────────────────── 运行时状态（进入快照） ────────────────────────────── */

export interface CharacterActivitySlice {
  character_id: string;
  location_id: string;
  source: ActivitySliceSource;
  activity: string;
  availability: Availability;
  scene_seed: string;
  /** 绝对分钟；到达该时刻后切片失效，需要重新解析 */
  valid_until_abs_minutes: number;
  /** 仅在 source === 'schedule_override' 时存在 */
  override_id?: string;
}

export interface StageState {
  candidate: RelationshipStage | null;
  streak: number;
  lower_streak: number;
  last_changed_turn: number;
}

export interface RelationshipState {
  desire_mode?: DesireMode;
  attributes: RelationshipAttributes;
  stage: RelationshipStage;
  flags: string[];
  stage_state: StageState;
}

export interface EmotionalState {
  primary: string;
  secondary: string | null;
  /** 0..100 */
  intensity: number;
  /** 剩余持续回合 */
  duration_turns: number;
  /** 情绪归零后的默认中性状态 */
  neutral?: boolean;
}

export interface EmotionSuggestion {
  primary: string;
  secondary?: string | null;
  intensity: number;
  duration_turns?: number;
  /** 可选：抽取置信度 0..1 */
  confidence?: number;
}

export interface SecretState {
  secret_id: string;
  status: 'hidden' | 'hinted' | 'revealed';
}

export interface CharacterRuntimeState {
  character_id: string;
  /** 最近一次已知所在地点 */
  location_id: string | null;
  availability: Availability;
  activity_slice: CharacterActivitySlice | null;
  schedule_overrides: ScheduleOverride[];
  relationship: RelationshipState;
  emotion: EmotionalState;
  personality: PersonalityModifiers;
  secrets: SecretState[];
  /** 通用冷却/计数（如重复事件计数在关系状态单独存，不放这里） */
  counters: Record<string, number>;
  /** 该角色已触发的事件历史（供重复递减与审计；同时写入 ledger） */
  event_history: EventHistoryEntry[];
}

export interface EventHistoryEntry {
  event_type: string;
  turn_id: number;
  intensity: number;
  negative: boolean;
  abs_minutes: number;
}

export interface MemoryEntry {
  memory_id: string;
  summary: string;
  tags: string[];
  emotional_weight: number;
  location_id: string | null;
  character_ids: string[];
  turn_id: number;
  world_abs_minutes: number;
  source: 'extraction' | 'promise' | 'seed' | 'system';
}

export type PromiseStatus = 'active' | 'kept' | 'broken' | 'expired' | 'cancelled';

export interface PromiseRecord {
  promise_id: string;
  content: string;
  made_by: 'player' | 'character';
  /** 承诺关联的角色（通常为对方） */
  character_id: string;
  created_turn_id: number;
  created_abs_minutes: number;
  target_day: number;
  target_time_minutes: number;
  target_end_minutes: number;
  target_location_id: string | null;
  status: PromiseStatus;
  resolved_abs_minutes?: number | null;
}

export interface PlayerState {
  name: string;
}

export interface GlobalSnapshot {
  schema_version: number;
  session_id: string;
  /** 产生该快照时对应的是第几回合（用于关键帧策略与调试） */
  turn_id: number;
  world: WorldState;
  player: PlayerState;
  characters: Record<string, CharacterRuntimeState>;
  memories: MemoryEntry[];
  promises: PromiseRecord[];
  world_flags: Record<string, string | number | boolean>;
  /** 最近一次进入提示词的世界书词条 key */
  last_lore_keys: string[];
}

/* ────────────────────────────── 抽取器 Schema ────────────────────────────── */

export interface ExtractionEvent {
  /** 必须命中事件白名单 */
  type: string;
  /** 0.5 ~ 2.0 */
  importance: number;
  /** 0 ~ 1，缺省按 0.7 处理 */
  confidence?: number;
  reason?: string;
  evidence_quote?: string;
  /** 仅作为解释/候选，不直接信任其最终数值 */
  candidate_targets?: Partial<Record<RelationshipAttributeKey, number>>;
}

export interface MemoryCandidate {
  summary: string;
  tags?: string[];
  emotional_weight?: number;
  location_id?: string | null;
}

export interface PromiseUpdate {
  action: 'create' | 'fulfill' | 'cancel' | 'break';
  promise_id?: string;
  /** 关联角色；缺省取本次对话目标角色 */
  character_id?: string;
  content?: string;
  made_by?: 'player' | 'character';
  target_day_offset?: number;
  target_time_minutes?: number;
  duration_minutes?: number;
  target_location_id?: string | null;
}

export interface FlagCandidate {
  flag: string;
  confidence?: number;
  reason?: string;
}

export interface ExtractionResult {
  is_ooc: boolean;
  elapsed_minutes: number;
  events: ExtractionEvent[];
  emotion_suggestion?: EmotionSuggestion | null;
  memory_candidate?: MemoryCandidate | null;
  promise_updates?: PromiseUpdate[];
  flag_candidates?: FlagCandidate[];
}

/** 抽取结果的默认空值（LLM 失败时的降级结果） */
export function emptyExtraction(isOoc = false): ExtractionResult {
  return {
    is_ooc: isOoc,
    elapsed_minutes: 0,
    events: [],
    emotion_suggestion: null,
    memory_candidate: null,
    promise_updates: [],
    flag_candidates: [],
  };
}

/** 角色卡事件白名单规则（供关系引擎使用） */
export interface RelationshipEventRule {
  type: string;
  /** 中文名，仅用于调试与提示 */
  label: string;
  effects: Partial<Record<RelationshipAttributeKey, number>>;
  major?: boolean;
  /** 命中后新增的剧情标记 */
  add_flags?: string[];
  /** 命中后移除的剧情标记 */
  remove_flags?: string[];
  /** 人格修正键：正向事件直接乘；负向事件取 2 - 修正值 形成反噬 */
  personality_key?: keyof PersonalityModifiers;
  /** true 时人格修正取 2 - 值（宽恕度越低，负面事件伤害越大） */
  invert_personality?: boolean;
}

/* ────────────────────────────── 持久化记录 ────────────────────────────── */

export interface SessionRecord {
  session_id: string;
  world_id: string;
  active_turn_id: number | null;
  active_swipe_id: string | null;
  current_state: GlobalSnapshot;
  /**
   * 当前活跃状态对应的快照 id。
   * 说明：这是 sessions 表相对蓝图 5 表结构的唯一扩展列 —— 用于权威追踪
   * “无楼层时的等待/移动”与“楼层级快照”之间的当前快照，避免异步分支切换产生歧义。
   */
  current_snapshot_id: string | null;
  updated_at: number;
}

export interface TurnNode {
  session_id: string;
  turn_id: number;
  parent_turn_id: number | null;
  channel: Channel;
  location_id: string;
  target_char_ids: string[];
  user_text: string;
  is_ooc: boolean;
  active_swipe_index: number;
  created_at: number;
}

export interface SwipeBranch {
  swipe_id: string;
  session_id: string;
  turn_id: number;
  swipe_index: number;
  assistant_text: string;
  elapsed_minutes: number;
  extracted: ExtractionResult | null;
  snapshot_before_id: string;
  snapshot_after_id: string | null;
}

export interface SnapshotRecord {
  snapshot_id: string;
  session_id: string;
  is_keyframe: boolean;
  base_snapshot_id: string | null;
  payload: JsonPatchOperation[] | GlobalSnapshot;
  created_at: number;
}

export interface EventLedgerEntry {
  ledger_id: string;
  session_id: string;
  turn_id: number;
  swipe_id: string;
  character_id: string;
  event_type: string;
  deltas: Record<string, number>;
  evidence_quote: string | null;
  world_abs_minutes: number;
}

/* ────────────────────────────── JSON Patch (RFC6902 子集) ────────────────────────────── */

export interface JsonPatchOperation {
  op: 'add' | 'remove' | 'replace';
  path: string;
  value?: unknown;
}

/* ────────────────────────────── Prompt Compiler ────────────────────────────── */

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

export type PromptSlotKey =
  | 'system_rules'
  | 'persona'
  | 'world_slice'
  | 'relationship'
  | 'promises'
  | 'memories'
  | 'lorebook'
  | 'history';

export interface PromptSlotReport {
  key: PromptSlotKey;
  role: 'system' | 'history';
  content: string;
  tokens: number;
  budget_tokens: number;
  trimmed: boolean;
}

export interface CompiledPrompt {
  messages: ChatMessage[];
  slot_reports: PromptSlotReport[];
  total_tokens: number;
  max_context_tokens: number;
  trimmed_slots: PromptSlotKey[];
}

/* ────────────────────────────── 控制器输入输出 ────────────────────────────── */

export interface CreateSessionResult {
  session_id: string;
  snapshot: GlobalSnapshot;
  snapshot_id: string;
}

export interface LocationExitView {
  location_id: string;
  name: string;
  minutes: number;
  allowed: boolean;
  reason?: string;
}

export interface LocationView {
  location_id: string;
  kind: 'district' | 'place' | 'zone';
  name: string;
  description: string;
  atmosphere?: string;
  district_id?: string;
  place_id?: string;
  privacy?: PrivacyLevel;
  open: boolean;
  allowed: boolean;
  reason?: string;
  zones?: Zone[];
  exits: LocationExitView[];
}

export interface CharacterView {
  character_id: string;
  name: string;
  availability: Availability;
  location_id: string;
  location_name: string;
  activity: string;
  scene_seed: string;
  source: ActivitySliceSource;
  emotion: EmotionalState;
  relationship: RelationshipState;
  co_located: boolean;
  is_phone_contact: boolean;
}

export interface DashboardState {
  session_id: string;
  world: WorldState;
  world_name: string;
  player: PlayerState;
  location: LocationView;
  characters_here: CharacterView[];
  phone_contacts: CharacterView[];
  promises: PromiseRecord[];
  pending_settlements: number;
}

export interface MovePlayerResult {
  ok: boolean;
  moved: boolean;
  reason?: string;
  minutes: number;
  world: WorldState;
  location: LocationView;
  encountered: CharacterView[];
  elapsed: WorldTimeDelta;
}

export type AdvancePreset = 'wait_15m' | 'wait_1h' | 'sleep_8h' | 'meal' | 'rest_until_morning';

export interface AdvanceTimeResult {
  elapsed: WorldTimeDelta;
  world: WorldState;
  characters_here: CharacterView[];
  /** 本次推进中到期的承诺 */
  expired_promises: PromiseRecord[];
  /** 本次推进中被满足的承诺 */
  kept_promises: PromiseRecord[];
}

export interface InspectCharacterResult {
  character: CharacterView;
  location: LocationView | null;
  distance_from_player: number | null;
  route: string[];
}

export interface SendMessageRequest {
  text: string;
  channel?: Channel;
  target_character_ids?: string[];
}

export interface SendMessageMeta {
  turn_id: number;
  swipe_id: string;
  parent_turn_id: number | null;
  channel: Channel;
  target_character_ids: string[];
  snapshot_before_id: string;
  /** 电话通道对方正在睡觉等被引擎拦截时为 true */
  intercepted?: boolean;
  interception_reason?: string;
}

export interface SendMessageResult extends SendMessageMeta {
  stream: AsyncIterable<string>;
  /** 回复生成完毕（流结束）后 resolve；附带最终文本 */
  completion: Promise<{ swipe_id: string; assistant_text: string }>;
  /** 异步结算（抽取+数值）完成后的结果 */
  settlement: Promise<SettlementResult>;
}

export type SettlementStatus = 'settled' | 'cold_branch' | 'discarded' | 'failed';

export interface SettlementResult {
  ticket: SettlementTicket;
  status: SettlementStatus;
  elapsed_minutes: number;
  snapshot_after_id: string | null;
  extraction: ExtractionResult | null;
  error?: string;
}

export interface SettlementTicket {
  session_id: string;
  turn_id: number;
  swipe_id: string;
  base_snapshot_id: string;
}

export interface SwipeResult {
  turn_id: number;
  swipe_id: string;
  swipe_index: number;
  stream: AsyncIterable<string>;
  completion: Promise<{ swipe_id: string; assistant_text: string }>;
  settlement: Promise<SettlementResult>;
}

export interface SwitchSwipeResult {
  turn_id: number;
  swipe_index: number;
  swipe_id: string;
  snapshot_id: string;
  world: WorldState;
}

export interface RollbackResult {
  active_turn_id: number | null;
  active_swipe_id: string | null;
  snapshot_id: string;
  snapshot: GlobalSnapshot;
}

/** 关系结算输出 */
export interface RelationshipDelta {
  character_id: string;
  event_type: string;
  event_label: string;
  deltas: Record<string, number>;
  importance: number;
  confidence: number;
  personality_modifier: number;
  state_modifier: number;
  repetition_modifier: number;
  /** 每个受影响属性的明细（基础增量、状态修正、更新前后值） */
  attribute_details: Record<
    string,
    { base_delta: number; delta: number; state_modifier: number; before: number; after: number }
  >;
  stage_before: RelationshipStage;
  stage_after: RelationshipStage;
  flags_added: string[];
  flags_removed: string[];
  major: boolean;
  evidence_quote: string | null;
  clamped: boolean;
}

export interface RelationshipApplyResult {
  deltas: RelationshipDelta[];
  ledger: EventLedgerEntry[];
  flags_added: string[];
  flags_removed: string[];
  stage_before: RelationshipStage;
  stage_after: RelationshipStage;
  emotion_override?: EmotionSuggestion | null;
}

/* ────────────────────────────── LLM 网关 ────────────────────────────── */

export interface LlmRequestOptions {
  signal?: AbortSignal;
  temperature?: number;
  max_tokens?: number;
}

export interface LlmGateway {
  /** 流式生成主回复 */
  streamChat(messages: ChatMessage[], options?: LlmRequestOptions): AsyncIterable<string>;
  /** 非流式补全（抽取等） */
  complete(messages: ChatMessage[], options?: LlmRequestOptions): Promise<string>;
  /** JSON 抽取（带解析降级），失败时返回安全默认值 */
  extract(messages: ChatMessage[], options?: LlmRequestOptions): Promise<ExtractionResult>;
}

/** 供 UI/服务端消费的通用事件 */
export type KernelEvent =
  | { type: 'STATE_SETTLED'; session_id: string; turn_id: number; swipe_id: string; status: SettlementStatus; snapshot_after_id: string | null }
  | { type: 'WORLD_TICK'; session_id: string; elapsed: WorldTimeDelta }
  | { type: 'SWIPE_COMPLETED'; session_id: string; turn_id: number; swipe_id: string };

export type KernelEventListener = (event: KernelEvent) => void;
