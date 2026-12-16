import type {
  Availability,
  Channel,
  ChatMessage,
  CharacterCardConfig,
  CharacterRuntimeState,
  CompiledPrompt,
  EmotionalState,
  MemoryEntry,
  PromiseRecord,
  PromptSlotKey,
  PromptSlotReport,
  RelationshipState,
  RelationshipStage,
  SlotBudgets,
  WorldState,
} from '../../types/schema.js';
import {
  RELATIONSHIP_ATTRIBUTE_KEYS,
  RELATIONSHIP_ATTRIBUTE_LABELS,
  type RelationshipAttributeKey,
  RELATIONSHIP_STAGE_LABELS,
} from '../../types/schema.js';
import { formatTime, toAbsMinutes, WEEKDAY_LABELS } from '../../utils/time.js';
import { describeEmotion, describeExpressiveness } from '../emotion/engine.js';
import { retrieveMemories } from '../memory/store.js';
import { lastTurnsText, matchLorebookForHistory, type LoreMatch } from '../lorebook/matcher.js';

/** 蓝图第 3 节的默认槽位预算 */
export const DEFAULT_SLOT_BUDGETS: SlotBudgets = {
  system_rules: 300,
  persona: 800,
  world_slice: 350,
  relationship: 350,
  promises: 250,
  memories: 350,
  lorebook: 300,
};

export const DEFAULT_MAX_CONTEXT_TOKENS = 8192;

const CJK_RE = /[\u2E80-\u9FFF\uF900-\uFAFF\uFF00-\uFFEF\u3000-\u303F]/;

/**
 * 轻量 Token 估算（不引入分词器，保证确定性）：
 * CJK 字符 1 token；其余字符 1/4 token；向上取整。
 */
export function estimateTokens(text: string): number {
  if (!text) return 0;
  let cjk = 0;
  let other = 0;
  for (const ch of text) {
    if (CJK_RE.test(ch)) cjk += 1;
    else other += 1;
  }
  return Math.ceil(cjk + other / 4);
}

/** 在不超过 budget token 的前提下截取文本开头，并加省略号 */
export function truncateTextToTokens(text: string, budget: number): string {
  if (budget <= 0) return '';
  if (estimateTokens(text) <= budget) return text;
  const reserve = budget > 1 ? 1 : 0;
  let used = 0;
  let out = '';
  for (const ch of text) {
    const w = CJK_RE.test(ch) ? 1 : 0.25;
    if (used + w > budget - reserve) break;
    used += w;
    out += ch;
  }
  return reserve > 0 ? `${out}…` : out.slice(0, 1);
}

function messagesTokens(messages: readonly ChatMessage[]): number {
  return messages.reduce((sum, m) => sum + estimateTokens(m.content), 0);
}

/** 按行裁剪：优先从末尾丢行；只剩一行仍超预算时截断该行 */
function trimLinesToBudget(lines: readonly string[], budget: number): { lines: string[]; trimmed: boolean } {
  const kept = [...lines];
  let trimmed = false;
  if (kept.length === 0) return { lines: [], trimmed: false };
  while (kept.length > 1 && estimateTokens(kept.join('\n')) > budget) {
    kept.pop();
    trimmed = true;
  }
  if (kept.length === 1 && estimateTokens(kept[0]) > budget) {
    const truncated = truncateTextToTokens(kept[0], Math.max(0, budget));
    if (truncated.length === 0) kept.pop();
    else kept[0] = truncated;
    trimmed = true;
  }
  return { lines: kept, trimmed };
}

const WEATHER_LABELS: Record<string, string> = {
  sunny: '晴',
  cloudy: '多云',
  rainy: '雨',
  stormy: '暴风雨',
  foggy: '雾',
};

const PERIOD_LABELS: Record<string, string> = {
  late_night: '深夜',
  early_morning: '清晨',
  morning: '上午',
  afternoon: '下午',
  evening: '傍晚',
  night: '夜晚',
};

const AVAILABILITY_LABELS: Record<Availability, string> = {
  available: '有空',
  busy: '忙碌',
  sleeping: '睡眠中',
  away: '暂时不在',
};

const STAGE_DIRECTIVES: Record<RelationshipStage, string> = {
  stranger: '保持礼貌的距离，不主动透露私人信息，也不过度热情。',
  acquaintance: '愿意寒暄和简单回应，但仍有所保留。',
  familiar: '互动自然放松，开始记得对方的习惯，偶尔主动开启话题。',
  friend: '愿意分享日常与真实想法，语气更放松，也会主动关心对方。',
  close_friend: '可以表达脆弱，会主动关心并记住对方的近况。',
  ambiguous: '存在尚未说破的张力：靠近与退缩并存，留意对方的反应。',
  lover: '有明确的亲密关系，会用伴侣的方式表达在意，也可以自然地吃醋或撒娇。',
  deep_intimacy: '关系稳定而深入，彼此依赖与信任，能自然地谈论未来与脆弱。',
};

const ATTRIBUTE_BANDS: Record<RelationshipAttributeKey, [string, string, string, string, string]> = {
  affection: ['冷淡疏远', '客气礼貌', '友善自然', '明显偏爱柔和', '深厚珍视'],
  trust: ['高度戒备', '有所保留', '基本信任', '信赖可托付', '毫无保留信赖'],
  attachment: ['完全独立', '偶尔想起', '习惯陪伴', '明显牵挂', '深度依恋'],
  desire: ['无浪漫吸引', '偶有欣赏克制', '清晰暧昧张力', '强烈心动吸引', '极强亲密渴望'],
  respect: ['轻视反感', '普通看待', '平等认可', '重视意见', '高度敬重'],
  security: ['紧张防备', '略微拘谨', '相处放松', '敢展露脆弱', '深度安心'],
  familiarity: ['几乎陌生', '知道基本喜好', '熟悉常见习惯', '了解性格与弱点', '极其默契'],
  possessiveness: ['完全不介意', '略有在意克制', '希望优先关注', '明显吃醋争取', '强烈独占欲'],
};

/** 将单个关系属性数值翻译为自然语言行为描述（不向对话模型暴露原始数字） */
export function describeAttributeBand(key: RelationshipAttributeKey, value: number): string {
  const bands = ATTRIBUTE_BANDS[key];
  const idx = value < 20 ? 0 : value < 40 ? 1 : value < 60 ? 2 : value < 80 ? 3 : 4;
  return `${RELATIONSHIP_ATTRIBUTE_LABELS[key]}：${bands[idx]}`;
}

/** 8 维关系之间的“矛盾张力”行为指令（对应蓝图第 3 节第 4 槽位） */
export function buildTensionDirectives(rel: RelationshipState, emotion?: EmotionalState): string[] {
  const a = rel.attributes;
  const out: string[] = [];
  if (a.affection >= 55 && a.trust < 35) {
    out.push('你有好感、愿意亲近，但信任不足：会关心对方，却不会轻易交出秘密或彻底依赖');
  }
  if (a.attachment >= 55 && a.security < 35) {
    out.push('你很依赖对方的陪伴，同时又缺乏安全感，容易患得患失、反复确认对方的态度');
  }
  if (a.desire >= 55 && a.affection < 35) {
    out.push('你被对方吸引，但情感上并不亲近：不要让欲望演成深情，保持距离与矛盾');
  }
  if (a.respect >= 55 && a.attachment < 25) {
    out.push('你认可对方的能力与判断，但保持独立，不会事事依赖');
  }
  if (a.familiarity >= 55 && a.affection < 30) {
    out.push('你非常了解对方，但关系已经疏远：熟悉反而让语气更克制、更有分寸');
  }
  if (a.possessiveness >= 55 && a.trust < 35) {
    out.push('你有较强的占有欲，同时安全感不足，容易因为竞争者或迟回的消息而不安');
  }
  if (a.affection >= 55 && a.trust >= 55 && a.security >= 55) {
    out.push('关系里信任与安全感充足，你可以更放松地表达真实想法');
  }
  if (
    a.affection >= 65 &&
    emotion &&
    !emotion.neutral &&
    (emotion.primary === 'angry' || emotion.primary === 'hurt') &&
    emotion.intensity >= 30
  ) {
    out.push('你当下正在生气或委屈，语气带刺或刻意冷淡，但底色仍是珍视这段关系，不会真正决裂');
  }
  if (out.length === 0) {
    out.push('各维度可以并存甚至相互矛盾，请按当前状态自然表现，不要只演成单一好感');
  }
  return out;
}

export interface PromptPlayerLocation {
  id: string;
  name: string;
  description?: string;
  atmosphere?: string;
}

export interface PromptCharacterLocation {
  id: string;
  name: string;
}

export interface PromptCompileContext {
  channel: Channel;
  playerName: string;
  worldName: string;
  world: WorldState;
  playerLocation: PromptPlayerLocation | null;
  character: CharacterCardConfig;
  characterState: CharacterRuntimeState;
  characterLocation: PromptCharacterLocation | null;
  promises: readonly PromiseRecord[];
  memories: readonly MemoryEntry[];
  history: readonly ChatMessage[];
  max_context_tokens?: number;
  slot_budgets?: Partial<SlotBudgets>;
  /** 可选：内核预先匹配好的世界书；缺省时编译器按最近 2 轮自动匹配 */
  lore_matches?: readonly LoreMatch[];
  /** 可选：记忆检索的查询文本；缺省取最近 2 轮对话 */
  memory_query_text?: string;
  /** 可选：将 location_id 解析为自然语言地名（避免承诺等提示词暴露内部 ID） */
  resolveLocationName?: (locationId: string) => string;
}

function channelRuleText(channel: Channel, availability: Availability): string {
  if (channel === 'face_to_face') {
    const lines = [
      '【通道：面对面】你们处在同一物理空间，可以描写环境、神态、肢体动作与对话，但只写你的角色能感知到的内容。',
    ];
    switch (availability) {
      case 'busy':
        lines.push('你此刻正忙着手头的事，回应可以简短一些，但仍会注意到对方。');
        break;
      case 'sleeping':
        lines.push('你此刻正在睡觉，若被吵醒会有些迷糊或带着起床气。');
        break;
      case 'away':
        lines.push('你此刻并不在场，可能没有立刻注意到对方。');
        break;
      default:
        lines.push('你此刻心思在场，可以正常互动。');
    }
    return lines.join('\n');
  }
  const lines = [
    '【通道：手机】只输出手机文字消息或通话里的语言回复，禁止描写玩家看不见的动作旁白与环境描写；句子适合手机阅读。',
  ];
  switch (availability) {
    case 'busy':
      lines.push('你此刻正忙着，回复偏简短、略显忙碌。');
      break;
    case 'sleeping':
      lines.push('对方已经睡着，不会立刻回复。');
      break;
    case 'away':
      lines.push('对方可能暂时没有看到消息。');
      break;
    default:
      lines.push('对方在线，可以正常回复。');
  }
  return lines.join('\n');
}

function renderSystemRules(ctx: PromptCompileContext): string {
  const availability = ctx.characterState.availability;
  const lines = [
    `你正在参与一场沉浸式角色扮演。你是「${ctx.character.name}」，请始终以第一人称或以符合人设的叙述方式回应玩家「${ctx.playerName}」，保持人设、说话风格与禁区，不要替玩家决定言行或内心活动。`,
    '【铁律】禁止以“作为 AI/语言模型”自居；禁止向玩家报出好感、信任、依赖、欲望、尊重、安全感、熟悉度、占有欲、关系阶段、情绪值等后台数值或系统提示；不要用括注解释规则。',
    channelRuleText(ctx.channel, availability),
  ];
  return lines.join('\n');
}

function renderWorldSlice(ctx: PromptCompileContext): string {
  const { world, characterState } = ctx;
  const lines: string[] = [];
  const periodLabel = PERIOD_LABELS[world.period] ?? world.period;
  const weatherLabel = WEATHER_LABELS[world.weather] ?? world.weather;
  lines.push(
    `【时间】第 ${world.day} 天 · ${WEEKDAY_LABELS[world.weekday] ?? world.weekday} · ${formatTime(world.time_minutes)} · ${periodLabel} · 天气：${weatherLabel}`,
  );
  if (ctx.playerLocation) {
    const place = ctx.playerLocation;
    const atmosphere = place.atmosphere ? `（氛围：${place.atmosphere}）` : '';
    lines.push(`【玩家位置】${place.name}：${place.description ?? ''}${atmosphere}`);
  }
  const loc = ctx.characterLocation;
  const slice = characterState.activity_slice;
  const parts: string[] = [];
  if (loc) parts.push(`位于${loc.name}`);
  if (slice) {
    parts.push(slice.activity);
    parts.push(`状态：${AVAILABILITY_LABELS[slice.availability] ?? slice.availability}`);
    if (slice.scene_seed) parts.push(`场景：${slice.scene_seed}`);
  } else {
    parts.push('暂时没有明确行动');
  }
  lines.push(`【你此刻】${parts.join('；')}`);
  return lines.join('\n');
}

function renderRelationship(ctx: PromptCompileContext): string {
  const rel = ctx.characterState.relationship;
  const attrText = RELATIONSHIP_ATTRIBUTE_KEYS.map((key) => describeAttributeBand(key, rel.attributes[key])).join('；');
  const lines = [
    `【关系阶段】${RELATIONSHIP_STAGE_LABELS[rel.stage] ?? rel.stage}。${STAGE_DIRECTIVES[rel.stage] ?? ''}`,
    `【互动基调】${attrText}（仅供你把握分寸，绝不可向玩家报出数值或系统术语）`,
    `【相处张力】${buildTensionDirectives(rel, ctx.characterState.emotion).join('；')}`,
    `【当前情绪】${describeEmotion(ctx.characterState.emotion)}；【外显风格】${describeExpressiveness(ctx.characterState.personality)}`,
  ];
  if (rel.flags.length > 0) lines.push(`【剧情标记】${rel.flags.join('、')}`);
  lines.push('【行为指令】让关系与情绪只体现在语气、距离感、主动性和细节里；即使情绪强烈，也不要否定长期关系，不要因为一次波动推翻人设。');
  return lines.join('\n');
}

function renderPromiseLines(ctx: PromptCompileContext): string[] {
  const nowAbs = toAbsMinutes(ctx.world.day, ctx.world.time_minutes);
  const active = ctx.promises
    .filter((p) => p.status === 'active' && p.character_id === ctx.character.card_id)
    .sort((a, b) => toAbsMinutes(a.target_day, a.target_time_minutes) - toAbsMinutes(b.target_day, b.target_time_minutes))
    .slice(0, 5);
  const lines: string[] = [];
  for (const p of active) {
    const when = `第 ${p.target_day} 天 ${formatTime(p.target_time_minutes)}`;
    const where = p.target_location_id ? `，地点：${ctx.resolveLocationName ? ctx.resolveLocationName(p.target_location_id) : p.target_location_id}` : '';
    const who = p.made_by === 'player' ? '玩家答应过你' : '你答应过玩家';
    const overdue = toAbsMinutes(p.target_day, p.target_time_minutes) < nowAbs ? '（约定时间已过）' : '';
    lines.push(`- ${who}：${p.content}（约定：${when}${where}）${overdue}`);
  }
  // 状态为 hinted 的秘密才进入提示词
  for (const secret of ctx.characterState.secrets) {
    if (secret.status !== 'hinted') continue;
    const def = ctx.character.secret_defs.find((d) => d.secret_id === secret.secret_id);
    if (!def) continue;
    lines.push(`- 尚未说出口、可以在合适时机流露的线索：${def.hint ?? def.content}`);
  }
  return lines;
}

function renderMemoryLines(ctx: PromptCompileContext): string[] {
  const queryText = ctx.memory_query_text ?? lastTurnsText(ctx.history, 2);
  const anchorId =
    ctx.channel === 'face_to_face'
      ? ctx.playerLocation?.id ?? ctx.characterLocation?.id ?? null
      : ctx.characterLocation?.id ?? ctx.playerLocation?.id ?? null;
  const retrieval = retrieveMemories(ctx.memories, {
    locationId: anchorId,
    queryText,
    characterIds: [ctx.character.card_id],
    maxLocation: 2,
    maxGeneral: 2,
  });
  return [
    ...retrieval.location.map((m) => `【地点记忆】${m.summary}`),
    ...retrieval.general.map((m) => `【相关记忆】${m.summary}`),
  ];
}

function renderLoreLines(ctx: PromptCompileContext): string[] {
  const matches =
    ctx.lore_matches ??
    matchLorebookForHistory(ctx.character.lorebook, ctx.history, {
      characterIds: [ctx.character.card_id],
      maxEntries: 3,
    });
  return matches.map((m) => `【${m.entry.title ?? m.entry.key}】${m.entry.content}`);
}

interface VarSlot {
  key: 'promises' | 'memories' | 'lorebook';
  lines: string[];
  budget: number;
}

/**
 * 组装 8 个槽位并按优先级裁剪：
 *  第 1 顺位：对话历史（从最早楼层滑动截断）
 *  第 2 顺位：地点记忆 / 世界书（第 6、7 槽位）
 *  第 3 顺位：承诺与秘密提示（第 5 槽位）
 *  第 1~4 槽位永不裁剪。
 */
export function compilePrompt(context: PromptCompileContext): CompiledPrompt {
  const budgets: SlotBudgets = { ...DEFAULT_SLOT_BUDGETS, ...(context.slot_budgets ?? {}) };
  const maxContext = context.max_context_tokens ?? DEFAULT_MAX_CONTEXT_TOKENS;
  const trimmedSlots = new Set<PromptSlotKey>();

  const fixedSlots: Array<{ key: PromptSlotKey; content: string; budget: number }> = [];
  fixedSlots.push({ key: 'system_rules', content: renderSystemRules(context), budget: budgets.system_rules });
  const persona = (context.character.persona ?? '').trim();
  if (persona) fixedSlots.push({ key: 'persona', content: persona, budget: budgets.persona });
  const worldSlice = renderWorldSlice(context);
  if (worldSlice) fixedSlots.push({ key: 'world_slice', content: worldSlice, budget: budgets.world_slice });
  fixedSlots.push({ key: 'relationship', content: renderRelationship(context), budget: budgets.relationship });

  // 第 5~7 槽位：先按各自默认预算裁剪（丢行/截断）
  const varSlots: VarSlot[] = [
    { key: 'promises', lines: renderPromiseLines(context), budget: budgets.promises },
    { key: 'memories', lines: renderMemoryLines(context), budget: budgets.memories },
    { key: 'lorebook', lines: renderLoreLines(context), budget: budgets.lorebook },
  ];
  for (const slot of varSlots) {
    const res = trimLinesToBudget(slot.lines, slot.budget);
    slot.lines = res.lines;
    if (res.trimmed) trimmedSlots.add(slot.key);
  }

  // 第 8 槽位：历史（过滤空内容与 system 消息）
  let historyMessages: ChatMessage[] = context.history
    .filter((m) => (m.role === 'user' || m.role === 'assistant') && m.content.trim().length > 0)
    .map((m) => ({ role: m.role, content: m.content }));
  let historyTrimmed = false;

  const fixedTokens = () => fixedSlots.reduce((sum, s) => sum + estimateTokens(s.content), 0);
  const varTokens = () => varSlots.reduce((sum, s) => sum + estimateTokens(s.lines.join('\n')), 0);
  const totalNow = () => fixedTokens() + varTokens() + messagesTokens(historyMessages);

  // 第 1 顺位：从最早楼层截断历史
  while (historyMessages.length > 0 && totalNow() > maxContext) {
    if (historyMessages.length === 1) {
      const only = historyMessages[0];
      const remaining = Math.max(0, maxContext - fixedTokens() - varTokens());
      const truncated = truncateTextToTokens(only.content, remaining);
      historyMessages = truncated.length > 0 ? [{ role: only.role, content: truncated }] : [];
      historyTrimmed = true;
      break;
    }
    historyMessages.shift();
    historyTrimmed = true;
  }

  // 第 2、3 顺位：历史为空后仍超预算 → 依次丢记忆、世界书、承诺的行
  const dropOrder: Array<'memories' | 'lorebook' | 'promises'> = ['memories', 'lorebook', 'promises'];
  for (const key of dropOrder) {
    if (totalNow() <= maxContext) break;
    const slot = varSlots.find((s) => s.key === key);
    if (!slot) continue;
    while (slot.lines.length > 0 && totalNow() > maxContext) {
      slot.lines.pop();
      trimmedSlots.add(key);
    }
  }

  const finalHistoryTokens = messagesTokens(historyMessages);

  // 组装消息：1~7 槽位各一条 system（空槽位跳过），随后是历史消息
  const messages: ChatMessage[] = [];
  for (const slot of fixedSlots) {
    if (slot.content.length > 0) messages.push({ role: 'system', content: slot.content });
  }
  for (const slot of varSlots) {
    const content = slot.lines.join('\n');
    if (content.length > 0) messages.push({ role: 'system', content });
  }
  for (const m of historyMessages) messages.push(m);

  const systemTokens = messages
    .filter((m) => m.role === 'system')
    .reduce((sum, m) => sum + estimateTokens(m.content), 0);

  const slotReports: PromptSlotReport[] = [];
  const reportRole = (key: PromptSlotKey): 'system' | 'history' => (key === 'history' ? 'history' : 'system');
  for (const slot of fixedSlots) {
    slotReports.push({
      key: slot.key,
      role: 'system',
      content: slot.content,
      tokens: estimateTokens(slot.content),
      budget_tokens: slot.budget,
      trimmed: false,
    });
  }
  // 第 5~7 槽位按蓝图顺序报告（即使内容被裁空也保留报告，便于调试）
  for (const key of ['promises', 'memories', 'lorebook'] as const) {
    const slot = varSlots.find((s) => s.key === key)!;
    const content = slot.lines.join('\n');
    slotReports.push({
      key,
      role: 'system',
      content,
      tokens: estimateTokens(content),
      budget_tokens: slot.budget,
      trimmed: trimmedSlots.has(key),
    });
  }
  slotReports.push({
    key: 'history',
    role: reportRole('history'),
    content: historyMessages.map((m) => `${m.role}: ${m.content}`).join('\n'),
    tokens: finalHistoryTokens,
    budget_tokens: Math.max(0, maxContext - systemTokens),
    trimmed: historyTrimmed,
  });

  return {
    messages,
    slot_reports: slotReports,
    total_tokens: systemTokens + finalHistoryTokens,
    max_context_tokens: maxContext,
    trimmed_slots: [...trimmedSlots, ...(historyTrimmed ? (['history'] as PromptSlotKey[]) : [])],
  };
}

export interface PromptCompilerOptions {
  max_context_tokens?: number;
  slot_budgets?: Partial<SlotBudgets>;
}

/** 蓝图中的 PromptCompiler 类：可预设世界级预算，再按上下文编译 */
export class PromptCompiler {
  constructor(private readonly options: PromptCompilerOptions = {}) {}

  compile(context: PromptCompileContext): CompiledPrompt {
    return compilePrompt({
      ...context,
      max_context_tokens: context.max_context_tokens ?? this.options.max_context_tokens,
      slot_budgets: { ...(this.options.slot_budgets ?? {}), ...(context.slot_budgets ?? {}) },
    });
  }
}
