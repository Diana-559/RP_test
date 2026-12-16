import { randomUUID } from 'node:crypto';
import type {
  CharacterCardConfig,
  CharacterRuntimeState,
  GlobalSnapshot,
  MemoryCandidate,
  MemoryEntry,
  PromiseRecord,
  PromiseUpdate,
  ScheduleOverride,
} from '../../types/schema.js';
import { formatTime, fromAbsMinutes, rangeToAbsMinutes, toAbsMinutes } from '../../utils/time.js';
import { clamp } from '../../utils/seeded_rng.js';

/* ══════════════════════════════ 记忆 ══════════════════════════════ */

/** 把角色卡的 memory_seed 转成可持久化的记忆条目（确定性 id） */
export function seedMemories(card: CharacterCardConfig, worldAbsMinutes: number): MemoryEntry[] {
  return card.memory_seed
    .filter((m) => typeof m.summary === 'string' && m.summary.trim().length > 0)
    .map((seed, i) => ({
      memory_id: `seed_${card.card_id}_${i + 1}`,
      summary: seed.summary.trim(),
      tags: [...(seed.tags ?? [])],
      emotional_weight: clamp(Number.isFinite(seed.emotional_weight) ? (seed.emotional_weight as number) : 2, 1, 5),
      location_id: seed.location_id ?? null,
      character_ids: [card.card_id],
      turn_id: 0,
      world_abs_minutes: worldAbsMinutes,
      source: 'seed' as const,
    }));
}

export interface AddMemoryOptions {
  turnId: number;
  worldAbsMinutes: number;
  characterIds: string[];
  /** 抽取器没给 location_id 时的默认地点 */
  locationId?: string | null;
  source?: MemoryEntry['source'];
}

/**
 * 追加一条抽取记忆（去重：摘要完全相同则忽略）。
 * 返回新条目；重复或无效时返回 null。
 */
export function addMemory(
  memories: MemoryEntry[],
  candidate: MemoryCandidate | null | undefined,
  options: AddMemoryOptions,
): MemoryEntry | null {
  if (!candidate || typeof candidate.summary !== 'string') return null;
  const summary = candidate.summary.trim();
  if (summary.length === 0) return null;
  const normalized = summary.replace(/\s+/g, ' ');
  if (memories.some((m) => m.summary.replace(/\s+/g, ' ') === normalized)) return null;

  const weightRaw = candidate.emotional_weight;
  const entry: MemoryEntry = {
    memory_id: `mem_${randomUUID()}`,
    summary,
    tags: Array.isArray(candidate.tags) ? [...new Set(candidate.tags.filter((t) => typeof t === 'string' && t.trim().length > 0).map((t) => t.trim()))] : [],
    emotional_weight: clamp(typeof weightRaw === 'number' && Number.isFinite(weightRaw) ? weightRaw : 2, 1, 5),
    location_id: candidate.location_id ?? options.locationId ?? null,
    character_ids: [...new Set(options.characterIds.filter((id) => typeof id === 'string' && id.length > 0))],
    turn_id: options.turnId,
    world_abs_minutes: options.worldAbsMinutes,
    source: options.source ?? 'extraction',
  };
  memories.push(entry);
  return entry;
}

export interface MemoryQuery {
  locationId?: string | null;
  queryText?: string;
  /** 只取属于这些角色的记忆（空数组 character_ids 的全局记忆始终可选） */
  characterIds?: readonly string[];
  nowTurn?: number;
  /** 地点锚定记忆上限，默认 2 */
  maxLocation?: number;
  /** 其他相关记忆上限，默认 2 */
  maxGeneral?: number;
}

export interface MemoryRetrieval {
  /** 当前地点关联记忆（最多 2 条） */
  location: MemoryEntry[];
  /** 按标签/权重/时效排序的相关记忆（最多 2 条） */
  general: MemoryEntry[];
}

function memoryScore(memory: MemoryEntry, query: MemoryQuery): number {
  let score = clamp(Number.isFinite(memory.emotional_weight) ? memory.emotional_weight : 1, 1, 5) * 1.5;
  const text = (query.queryText ?? '').toLowerCase();
  if (text.length > 0) {
    for (const tag of memory.tags) {
      if (tag && text.includes(tag.toLowerCase())) score += 2.5;
    }
    // 摘要中的关键词命中（粗略的“语义”命中）
    if (memory.summary.length >= 2 && text.includes(memory.summary.slice(0, 6).toLowerCase())) {
      score += 1;
    }
  }
  if (query.locationId && memory.location_id === query.locationId) score += 10;
  if (query.nowTurn !== undefined) {
    const age = Math.max(0, query.nowTurn - memory.turn_id);
    score += 1 / (1 + age / 5);
  }
  return score;
}

function allowedForCharacters(memory: MemoryEntry, characterIds: readonly string[] | undefined): boolean {
  if (characterIds === undefined) return true;
  if (memory.character_ids.length === 0) return true;
  return memory.character_ids.some((id) => characterIds.includes(id));
}

/**
 * 记忆检索：
 *  1. 地点锚定记忆：memory.location_id === 当前 locationId，最多 2 条
 *  2. 其他相关记忆：按标签命中、情感权重、时效打分，最多 2 条
 */
export function retrieveMemories(memories: readonly MemoryEntry[], query: MemoryQuery = {}): MemoryRetrieval {
  const maxLocation = query.maxLocation ?? 2;
  const maxGeneral = query.maxGeneral ?? 2;
  const candidates = memories.filter((m) => allowedForCharacters(m, query.characterIds));
  const sorted = [...candidates].sort((a, b) => {
    const diff = memoryScore(b, query) - memoryScore(a, query);
    if (diff !== 0) return diff;
    const turnDiff = b.turn_id - a.turn_id;
    if (turnDiff !== 0) return turnDiff;
    return a.memory_id.localeCompare(b.memory_id);
  });

  const location: MemoryEntry[] = [];
  if (query.locationId) {
    for (const m of sorted) {
      if (location.length >= maxLocation) break;
      if (m.location_id === query.locationId) location.push(m);
    }
  }
  const chosen = new Set(location.map((m) => m.memory_id));
  const general: MemoryEntry[] = [];
  for (const m of sorted) {
    if (general.length >= maxGeneral) break;
    if (chosen.has(m.memory_id)) continue;
    // 当前地点的记忆只在地点锚定栏呈现，避免重复占用“其他记忆”配额
    if (query.locationId && m.location_id === query.locationId) continue;
    general.push(m);
  }
  return { location, general };
}

/* ══════════════════════════════ 承诺 ══════════════════════════════ */

export interface PromiseApplyContext {
  /** 本次对话涉及的角色（通常 1 个；多人对话时 create 默认取第一个） */
  characterIds: string[];
  turnId: number;
  currentAbsMinutes: number;
  /** 玩家当前地点（抽取器未提供 target_location_id 时的回退） */
  locationId: string | null;
}

export interface PromiseApplyResult {
  created: PromiseRecord[];
  updated: PromiseRecord[];
  /** 为承诺创建的 ScheduleOverride（已写入对应角色的 schedule_overrides） */
  overrides: ScheduleOverride[];
  warnings: string[];
}

function removePromiseOverride(characters: Record<string, CharacterRuntimeState>, promiseId: string): void {
  for (const state of Object.values(characters)) {
    state.schedule_overrides = state.schedule_overrides.filter((o) => o.promise_id !== promiseId);
  }
}

function findActivePromise(
  promises: readonly PromiseRecord[],
  update: PromiseUpdate,
  characterIds: readonly string[],
): PromiseRecord | undefined {
  const active = promises.filter((p) => p.status === 'active');
  if (update.promise_id) {
    return active.find((p) => p.promise_id === update.promise_id);
  }
  const scoped = active.filter(
    (p) =>
      (update.character_id ? p.character_id === update.character_id : characterIds.includes(p.character_id)),
  );
  if (update.content) {
    return scoped.find((p) => p.content === update.content);
  }
  return scoped[0];
}

/**
 * 处理抽取器返回的 promise_updates：
 *  - create：写入 PromiseRecord，并为对应角色创建 ScheduleOverride（约定优先级最高）
 *  - fulfill / cancel / break：更新状态并移除对应 Override
 */
export function applyPromiseUpdates(
  promises: PromiseRecord[],
  characters: Record<string, CharacterRuntimeState>,
  updates: readonly PromiseUpdate[] | undefined,
  context: PromiseApplyContext,
): PromiseApplyResult {
  const result: PromiseApplyResult = { created: [], updated: [], overrides: [], warnings: [] };
  if (!updates || updates.length === 0) return result;

  const currentDay = fromAbsMinutes(context.currentAbsMinutes).day;
  const currentTime = fromAbsMinutes(context.currentAbsMinutes).time_minutes;

  for (const update of updates) {
    if (!update || typeof update.action !== 'string') continue;
    if (update.action === 'create') {
      const content = (update.content ?? '').trim();
      if (!content) {
        result.warnings.push('create 缺少 content，已忽略');
        continue;
      }
      const characterId = update.character_id ?? context.characterIds[0];
      if (!characterId) {
        result.warnings.push(`承诺「${content}」没有关联角色，已忽略`);
        continue;
      }
      const targetDayOffset =
        typeof update.target_day_offset === 'number' && Number.isFinite(update.target_day_offset)
          ? Math.round(update.target_day_offset)
          : 0;
      const targetDay = currentDay + targetDayOffset;
      const targetTime =
        typeof update.target_time_minutes === 'number' && Number.isFinite(update.target_time_minutes)
          ? ((Math.round(update.target_time_minutes) % 1440) + 1440) % 1440
          : currentTime;
      const duration =
        typeof update.duration_minutes === 'number' && Number.isFinite(update.duration_minutes)
          ? Math.max(15, Math.round(update.duration_minutes))
          : 60;
      const targetEnd = targetTime + duration;
      const targetLocationId = update.target_location_id ?? context.locationId ?? null;

      // 去重：同角色、同内容、同目标时间且仍活跃
      const duplicate = promises.find(
        (p) =>
          p.status === 'active' &&
          p.character_id === characterId &&
          p.content === content &&
          p.target_day === targetDay &&
          p.target_time_minutes === targetTime,
      );
      if (duplicate) continue;

      const promise: PromiseRecord = {
        promise_id: `promise_${randomUUID()}`,
        content,
        made_by: update.made_by === 'character' ? 'character' : 'player',
        character_id: characterId,
        created_turn_id: context.turnId,
        created_abs_minutes: context.currentAbsMinutes,
        target_day: targetDay,
        target_time_minutes: targetTime,
        target_end_minutes: targetEnd,
        target_location_id: targetLocationId,
        status: 'active',
        resolved_abs_minutes: null,
      };
      promises.push(promise);
      result.created.push(promise);

      const charState = characters[characterId];
      if (charState && targetLocationId) {
        const override: ScheduleOverride = {
          override_id: `override_${promise.promise_id}`,
          location_id: targetLocationId,
          activity: `履约：${content}`,
          availability: 'available',
          target_day: targetDay,
          start_minutes: targetTime,
          end_minutes: targetEnd,
          source: 'promise',
          promise_id: promise.promise_id,
          character_id: characterId,
          created_at_abs_minutes: context.currentAbsMinutes,
        };
        // 防止 id 冲突（重放/重复结算）
        charState.schedule_overrides = charState.schedule_overrides.filter((o) => o.override_id !== override.override_id);
        charState.schedule_overrides.push(override);
        result.overrides.push(override);
      }
      continue;
    }

    // fulfill / cancel / break
    const target = findActivePromise(promises, update, context.characterIds);
    if (!target) {
      result.warnings.push(`找不到可${update.action}的活跃承诺`);
      continue;
    }
    target.status = update.action === 'fulfill' ? 'kept' : update.action === 'cancel' ? 'cancelled' : 'broken';
    target.resolved_abs_minutes = context.currentAbsMinutes;
    removePromiseOverride(characters, target.promise_id);
    result.updated.push(target);
  }

  return result;
}

export interface PromiseTickResult {
  kept: PromiseRecord[];
  expired: PromiseRecord[];
}

/**
 * 世界时间推进后的承诺结算（内核在刷新 NPC 切片之后调用）：
 *  - 仍在窗口内、玩家与角色都位于约定地点 → kept
 *  - 已超过窗口结束时间 → expired
 *  - 无论 kept / expired，都移除对应的 ScheduleOverride
 */
export function settlePromisesOnTick(snapshot: GlobalSnapshot): PromiseTickResult {
  const nowAbs = toAbsMinutes(snapshot.world.day, snapshot.world.time_minutes);
  const kept: PromiseRecord[] = [];
  const expired: PromiseRecord[] = [];

  for (const promise of snapshot.promises) {
    if (promise.status !== 'active') continue;
    const { startAbs, endAbs } = rangeToAbsMinutes(
      promise.target_day,
      promise.target_time_minutes,
      promise.target_end_minutes,
    );
    const charState = snapshot.characters[promise.character_id];
    let resolved = false;

    if (nowAbs >= endAbs) {
      promise.status = 'expired';
      promise.resolved_abs_minutes = nowAbs;
      expired.push(promise);
      resolved = true;
    } else if (nowAbs >= startAbs && promise.target_location_id && snapshot.world.player_location_id === promise.target_location_id) {
      const charLoc = charState?.activity_slice?.location_id ?? charState?.location_id ?? null;
      if (charLoc === promise.target_location_id) {
        promise.status = 'kept';
        promise.resolved_abs_minutes = nowAbs;
        kept.push(promise);
        resolved = true;
      }
    }
    if (resolved && charState) {
      charState.schedule_overrides = charState.schedule_overrides.filter((o) => o.promise_id !== promise.promise_id);
    }
  }
  return { kept, expired };
}

/** 把承诺目标时间格式化为提示词/UI 展示文本 */
export function formatPromiseTarget(promise: PromiseRecord): string {
  const time = formatTime(promise.target_time_minutes);
  const label = `第 ${promise.target_day} 天 ${time}`;
  return promise.target_location_id ? `${label}（地点：${promise.target_location_id}）` : label;
}
