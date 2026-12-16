import { randomUUID } from 'node:crypto';
import type {
  AdvancePreset,
  AdvanceTimeResult,
  Channel,
  CharacterCardConfig,
  CharacterRuntimeState,
  CharacterView,
  ChatMessage,
  CompiledPrompt,
  CreateSessionResult,
  DashboardState,
  EventLedgerEntry,
  ExtractionResult,
  GlobalSnapshot,
  InspectCharacterResult,
  KernelEvent,
  KernelEventListener,
  LlmGateway,
  LocationExitView,
  LocationView,
  MovePlayerResult,
  RollbackResult,
  SendMessageRequest,
  SendMessageResult,
  SessionRecord,
  SettlementResult,
  SettlementTicket,
  SwipeResult,
  SwitchSwipeResult,
  TurnNode,
  WorldState,
  WorldTimeDelta,
} from '../../types/schema.js';
import { emptyExtraction } from '../../types/schema.js';
import type { AssetProvider, KernelAssets } from '../assets/asset_provider.js';
import { ChatTree } from '../chat_tree/tree.js';
import type { SqliteRepo } from '../storage/sqlite_repo.js';
import { advanceTime as advanceClock, createInitialWorldState } from '../world_clock/clock.js';
import type { MoveMode } from '../world_map/map.js';
import { refreshCharacterSlice } from '../../modules/npc_autonomy/engine.js';
import {
  applyRelationshipEvents,
  applyStoryTimeDecay,
  evaluateSecretUnlocks,
  initPersonality,
  initRelationshipState,
} from '../../modules/relationship/engine.js';
import {
  applyEmotionSuggestion,
  createNeutralEmotion,
  emotionLabel,
  tickEmotion,
} from '../../modules/emotion/engine.js';
import {
  addMemory,
  applyPromiseUpdates,
  seedMemories,
  settlePromisesOnTick,
} from '../../modules/memory/store.js';
import { matchLorebookForHistory } from '../../modules/lorebook/matcher.js';
import { compilePrompt } from '../../modules/prompt_compiler/compiler.js';
import { buildExtractionMessages } from '../llm_gateway/gateway.js';
import { detectOoc, sanitizeAssistantReply } from '../../modules/ooc_guard/guard.js';
import {
  formatTime,
  fromAbsMinutes,
  minutesUntil,
  rangeToAbsMinutes,
  toAbsMinutes,
  WEEKDAY_LABELS,
} from '../../utils/time.js';
import { clamp } from '../../utils/seeded_rng.js';

export class KernelError extends Error {
  constructor(
    message: string,
    public readonly code: string = 'KERNEL_ERROR',
  ) {
    super(message);
    this.name = 'KernelError';
  }
}

export interface GameKernelOptions {
  repo: SqliteRepo;
  assets: AssetProvider;
  gateway: LlmGateway;
  /** 时钟（测试可注入） */
  clock?: () => number;
  /** session_id 生成器（测试可注入） */
  idGenerator?: () => string;
  /** 发送新消息/重抽前等待上一轮结算锁的最长时间，默认 1500ms */
  maxWaitForIdleMs?: number;
  /** 每次异步结算完成时回调（含冷分支/失败） */
  onSettled?: (result: SettlementResult) => void;
  listeners?: KernelEventListener[];
}

type ReplyMode = 'normal' | 'intercepted';

interface ReplyRunOptions {
  sessionId: string;
  turnId: number;
  swipeId: string;
  /** 本次生成/结算操作的追踪 token（用于 in-flight 清理） */
  opToken: string;
  channel: Channel;
  targetIds: string[];
  primaryId: string;
  snapshotBeforeId: string;
  /** 生成回复时基于的世界状态（发送/重抽/回滚时取 snapshot_before） */
  stateAtBase: GlobalSnapshot;
  assets: KernelAssets;
  mode: ReplyMode;
  /** 生成主回复用的 messages；intercepted 时可为 null */
  messages: ChatMessage[] | null;
  interceptedText?: string;
  /** 是否为出戏回复（不抽取、不改状态） */
  ooc: boolean;
  /** 抽取器使用的玩家文本（已剥离 OOC 片段） */
  extractionUserText: string;
  loreKeys: string[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

export class GameKernel {
  private readonly repo: SqliteRepo;
  private readonly tree: ChatTree;
  private readonly assets: AssetProvider;
  private readonly gateway: LlmGateway;
  private readonly now: () => number;
  private readonly newId: () => string;
  private readonly maxWaitForIdleMs: number;
  private readonly onSettled?: (result: SettlementResult) => void;
  private readonly listeners = new Set<KernelEventListener>();
  private readonly inFlight = new Map<string, Map<string, Promise<void>>>();
  private readonly assetsCache = new Map<string, KernelAssets>();
  private readonly promptDebug = new Map<string, CompiledPrompt>();

  constructor(options: GameKernelOptions) {
    this.repo = options.repo;
    this.tree = new ChatTree(options.repo);
    this.assets = options.assets;
    this.gateway = options.gateway;
    this.now = options.clock ?? (() => Date.now());
    this.newId = options.idGenerator ?? (() => `session_${randomUUID()}`);
    this.maxWaitForIdleMs = options.maxWaitForIdleMs ?? 1500;
    this.onSettled = options.onSettled;
    for (const listener of options.listeners ?? []) this.listeners.add(listener);
  }

  /* ══════════════════════════════ 事件 ══════════════════════════════ */

  subscribe(listener: KernelEventListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private emit(event: KernelEvent): void {
    for (const listener of [...this.listeners]) {
      try {
        listener(event);
      } catch {
        // 监听者异常不影响游戏循环
      }
    }
  }

  /* ══════════════════════════════ 调试辅助 ══════════════════════════════ */

  /** 返回某个 swipe 最近一次编译的提示词（进程内缓存，供调试台使用） */
  getPromptDebug(swipeId: string): CompiledPrompt | null {
    return this.promptDebug.get(swipeId) ?? null;
  }

  private rememberPrompt(swipeId: string, prompt: CompiledPrompt): void {
    this.promptDebug.set(swipeId, prompt);
    if (this.promptDebug.size > 200) {
      const first = this.promptDebug.keys().next().value as string | undefined;
      if (first !== undefined) this.promptDebug.delete(first);
    }
  }

  getPendingCount(sessionId: string): number {
    return this.inFlight.get(sessionId)?.size ?? 0;
  }

  /** 取当前活跃快照的完整状态（调试面板/服务端用） */
  getCurrentSnapshotState(sessionId: string): GlobalSnapshot {
    return this.currentState(sessionId).state;
  }

  /* ══════════════════════════════ 内部通用 ══════════════════════════════ */

  private clone<T>(value: T): T {
    return JSON.parse(JSON.stringify(value)) as T;
  }

  private assetKey(worldId: string, characterIds: readonly string[]): string {
    return `${worldId}::${[...characterIds].sort().join(',')}`;
  }

  private requireAssets(session: SessionRecord): KernelAssets {
    const ids = Object.keys(session.current_state.characters);
    const key = this.assetKey(session.world_id, ids);
    let cached = this.assetsCache.get(key);
    if (!cached) {
      cached = this.assets.loadAssets(session.world_id, [...ids].sort());
      this.assetsCache.set(key, cached);
    }
    return cached;
  }

  /**
   * 读取当前活跃状态：
   *  - 活跃 Swipe 已结算 → snapshot_after
   *  - 尚未结算 → snapshot_before（保证“在上一轮结算前急着发消息”基于 snapshot_before 继续）
   *  - 尚无对话 → 首张关键帧
   */
  private currentState(sessionId: string): { session: SessionRecord; snapshotId: string; state: GlobalSnapshot } {
    const session = this.repo.requireSession(sessionId);
    let snapshotId = session.current_snapshot_id;
    if (!snapshotId) {
      // 兼容没有 current_snapshot_id 的旧存档
      snapshotId =
        session.active_turn_id === null
          ? this.repo.getLatestSnapshotForBase(sessionId) ?? this.repo.getFirstSnapshotId(sessionId)
          : this.tree.getCurrentSnapshotId(sessionId) ?? this.repo.getFirstSnapshotId(sessionId);
    }
    const state = snapshotId
      ? this.clone(this.repo.getSnapshotState(snapshotId))
      : this.clone(session.current_state);
    return { session, snapshotId: snapshotId ?? '', state };
  }

  private refreshAll(state: GlobalSnapshot, assets: KernelAssets): void {
    for (const charState of Object.values(state.characters)) {
      const card = assets.cards[charState.character_id];
      if (card) refreshCharacterSlice(state.world, charState, card, assets.map);
    }
  }

  private resolvePlaceId(locationId: string | null | undefined, assets: KernelAssets): string | null {
    if (!locationId) return null;
    return assets.map.getPlaceOf(locationId)?.id ?? null;
  }

  private isCoLocated(characterId: string, state: GlobalSnapshot, assets: KernelAssets): boolean {
    const charState = state.characters[characterId];
    if (!charState) return false;
    const charLoc = charState.activity_slice?.location_id ?? charState.location_id;
    const a = this.resolvePlaceId(state.world.player_location_id, assets);
    const b = this.resolvePlaceId(charLoc, assets);
    return a !== null && b !== null && a === b;
  }

  private buildCharacterView(characterId: string, state: GlobalSnapshot, assets: KernelAssets, playerLocationId: string): CharacterView {
    const charState = state.characters[characterId];
    const card = assets.cards[characterId];
    const slice = charState.activity_slice;
    const locationId = slice?.location_id ?? charState.location_id ?? 'unknown';
    const playerPlace = this.resolvePlaceId(playerLocationId, assets);
    const charPlace = this.resolvePlaceId(locationId, assets);
    return {
      character_id: characterId,
      name: card?.name ?? characterId,
      availability: slice?.availability ?? charState.availability,
      location_id: locationId,
      location_name: assets.map.getName(locationId),
      activity: slice?.activity ?? '暂无明确行动',
      scene_seed: slice?.scene_seed ?? '',
      source: slice?.source ?? 'fallback_home',
      emotion: this.clone(charState.emotion),
      relationship: this.clone(charState.relationship),
      co_located: playerPlace !== null && charPlace !== null && playerPlace === charPlace,
      is_phone_contact: Boolean(card?.phone?.number),
    };
  }

  private charactersHere(state: GlobalSnapshot, assets: KernelAssets): CharacterView[] {
    return Object.keys(state.characters)
      .map((id) => this.buildCharacterView(id, state, assets, state.world.player_location_id))
      .filter((view) => view.co_located);
  }

  private buildLocationView(locationId: string, state: GlobalSnapshot, assets: KernelAssets): LocationView {
    const resolved = assets.map.resolve(locationId);
    if (!resolved) {
      return {
        location_id: locationId,
        kind: 'district',
        name: locationId,
        description: '',
        open: false,
        allowed: false,
        reason: '地点不存在',
        exits: [],
      };
    }
    const enter = assets.map.canEnter(locationId, state.world, state.characters);
    const exits: LocationExitView[] = [];
    for (const place of assets.map.getPlaces()) {
      if (resolved.place && place.id === resolved.place.id) {
        // 当前 place 内的其他 zone：固定 1 分钟
        for (const zone of place.zones ?? []) {
          if (zone.id === locationId) continue;
          const check = assets.map.canEnter(zone.id, state.world, state.characters);
          exits.push({
            location_id: zone.id,
            name: zone.name,
            minutes: 1,
            allowed: check.allowed,
            reason: check.reason,
          });
        }
        continue;
      }
      const route = assets.map.findRoute(locationId, place.id, 'walk');
      const check = assets.map.canEnter(place.id, state.world, state.characters);
      exits.push({
        location_id: place.id,
        name: place.name,
        minutes: route.found ? route.minutes : -1,
        allowed: check.allowed && route.found,
        reason: !route.found ? '没有可通行路线' : check.reason,
      });
    }
    exits.sort((a, b) => {
      const am = a.minutes < 0 ? Number.POSITIVE_INFINITY : a.minutes;
      const bm = b.minutes < 0 ? Number.POSITIVE_INFINITY : b.minutes;
      return am - bm || a.name.localeCompare(b.name, 'zh');
    });
    return {
      location_id: locationId,
      kind: resolved.kind,
      name: resolved.name,
      description: resolved.description,
      atmosphere: resolved.atmosphere,
      district_id: resolved.district_id,
      place_id: resolved.place?.id,
      privacy: resolved.place?.privacy,
      open: assets.map.isOpen(locationId, state.world),
      allowed: enter.allowed,
      reason: enter.reason,
      zones: resolved.place?.zones ? resolved.place.zones.map((z) => ({ ...z })) : undefined,
      exits,
    };
  }

  private emptyDelta(world: WorldState): WorldTimeDelta {
    const abs = toAbsMinutes(world.day, world.time_minutes);
    return {
      prevAbs: abs,
      nextAbs: abs,
      elapsedMinutes: 0,
      daysCrossed: 0,
      periodChanged: false,
      prevPeriod: world.period,
      nextPeriod: world.period,
      prevWeather: world.weather,
      nextWeather: world.weather,
    };
  }

  /* ══════════════════════════════ 世界推进 ══════════════════════════════ */

  private presetMinutes(preset: AdvancePreset, world: WorldState): number {
    switch (preset) {
      case 'wait_15m':
        return 15;
      case 'wait_1h':
        return 60;
      case 'sleep_8h':
        return 480;
      case 'meal':
        return 45;
      case 'rest_until_morning': {
        const wait = minutesUntil(7 * 60, world.time_minutes);
        return wait === 0 ? 1440 : wait;
      }
      default:
        throw new KernelError(`未知的等待预设: ${String(preset)}`, 'BAD_PRESET');
    }
  }

  /**
   * 推进世界时钟并刷新所有 NPC 切片、过期/履行承诺。
   * 返回需要写入 event_ledger 的条目，由调用方决定是否提交（冷分支不写账本）。
   */
  private advanceWorld(
    state: GlobalSnapshot,
    minutes: number,
    assets: KernelAssets,
    sessionId: string,
    ledgerContext: { turnId: number; swipeId: string },
  ): {
    delta: WorldTimeDelta;
    keptPromises: GlobalSnapshot['promises'];
    expiredPromises: GlobalSnapshot['promises'];
    ledger: EventLedgerEntry[];
  } {
    const { nextState, delta } = advanceClock(state.world, minutes, assets.world, sessionId);
    state.world = nextState;
    this.refreshAll(state, assets);
    const { kept, expired } = settlePromisesOnTick(state);

    // 清理已过期的 ScheduleOverride
    const nowAbs = toAbsMinutes(state.world.day, state.world.time_minutes);
    for (const charState of Object.values(state.characters)) {
      charState.schedule_overrides = charState.schedule_overrides.filter((o) => {
        const range = rangeToAbsMinutes(o.target_day, o.start_minutes, o.end_minutes);
        return range.endAbs > nowAbs;
      });
    }

    const ledger: EventLedgerEntry[] = [];
    // 玩家履行了约定 → 对应角色结算 keep_promise
    for (const promise of kept) {
      if (promise.made_by !== 'player') continue;
      const charState = state.characters[promise.character_id];
      if (!charState) continue;
      const card = assets.cards[promise.character_id];
      const rel = applyRelationshipEvents({
        sessionId,
        swipeId: ledgerContext.swipeId,
        characterState: charState,
        events: [
          {
            type: 'keep_promise',
            importance: 1,
            confidence: 1,
            reason: '玩家履行了约定',
            evidence_quote: `履行了约定：${promise.content}`,
          },
        ],
        turnId: ledgerContext.turnId,
        worldAbsMinutes: nowAbs,
        rules: assets.world.rules?.relationship,
        customEvents: card?.custom_events,
      });
      ledger.push(...rel.ledger);
      if (card) evaluateSecretUnlocks(charState, card);
    }
    if (delta.daysCrossed >= 7) {
      for (const charState of Object.values(state.characters)) {
        applyStoryTimeDecay(charState, delta.daysCrossed);
      }
    }
    return { delta, keptPromises: kept, expiredPromises: expired, ledger };
  }

  /* ══════════════════════════════ 9 个标准方法 ══════════════════════════════ */

  /** 1. 新建存档 */
  createSession(worldId: string, charIds: string[]): CreateSessionResult {
    const ids = [...new Set(charIds)];
    if (ids.length === 0) throw new KernelError('至少需要选择一个角色', 'NO_CHARACTERS');
    const assets = this.assets.loadAssets(worldId, ids);
    for (const id of ids) {
      if (!assets.cards[id]) throw new KernelError(`角色卡不存在: ${id}`, 'CARD_NOT_FOUND');
    }
    const sessionId = this.newId();
    const worldState = createInitialWorldState(assets.world);
    const initialAbs = toAbsMinutes(worldState.day, worldState.time_minutes);
    const state: GlobalSnapshot = {
      schema_version: 1,
      session_id: sessionId,
      turn_id: 0,
      world: worldState,
      player: { name: assets.world.default_player_name ?? '旅人' },
      characters: {},
      memories: [],
      promises: [],
      world_flags: {},
      last_lore_keys: [],
    };
    for (const id of ids) {
      const card = assets.cards[id];
      state.characters[id] = {
        character_id: id,
        location_id: null,
        availability: 'available',
        activity_slice: null,
        schedule_overrides: [],
        relationship: initRelationshipState(card, assets.world.rules?.relationship),
        emotion: createNeutralEmotion(),
        personality: initPersonality(card),
        secrets: card.secret_defs.map((s) => ({ secret_id: s.secret_id, status: 'hidden' as const })),
        counters: {},
        event_history: [],
      };
      evaluateSecretUnlocks(state.characters[id], card);
      state.memories.push(...seedMemories(card, initialAbs));
    }
    this.refreshAll(state, assets);
    const snapshot = this.repo.commitSnapshot(sessionId, state, null, this.now());
    this.repo.createSession({
      session_id: sessionId,
      world_id: worldId,
      active_turn_id: null,
      active_swipe_id: null,
      current_state: state,
      current_snapshot_id: snapshot.snapshot_id,
      updated_at: this.now(),
    });
    this.assetsCache.set(this.assetKey(worldId, ids), assets);
    return { session_id: sessionId, snapshot: this.clone(state), snapshot_id: snapshot.snapshot_id };
  }

  /** 2. 仪表盘状态（只读，不写库；NPC 切片按当前时间惰性刷新后返回） */
  getDashboardState(sessionId: string): DashboardState {
    const { session, state: base } = this.currentState(sessionId);
    const assets = this.requireAssets(session);
    const state = this.clone(base);
    this.refreshAll(state, assets);
    const playerLoc = state.world.player_location_id;
    const views = Object.keys(state.characters).map((id) => this.buildCharacterView(id, state, assets, playerLoc));
    return {
      session_id: sessionId,
      world: state.world,
      world_name: assets.world.name,
      player: state.player,
      location: this.buildLocationView(playerLoc, state, assets),
      characters_here: views.filter((v) => v.co_located),
      phone_contacts: views.filter((v) => v.is_phone_contact),
      promises: state.promises.filter((p) => p.status === 'active').map((p) => this.clone(p)),
      pending_settlements: this.getPendingCount(sessionId),
    };
  }

  /** 3. 玩家移动 */
  movePlayer(sessionId: string, targetLocId: string, mode: MoveMode = 'walk'): MovePlayerResult {
    this.assertNotBusy(sessionId);
    if (mode !== 'walk' && mode !== 'transit') throw new KernelError(`未知的移动方式: ${String(mode)}`, 'BAD_MODE');
    const { session, snapshotId, state: base } = this.currentState(sessionId);
    const assets = this.requireAssets(session);
    const state = this.clone(base);
    this.refreshAll(state, assets);
    const from = state.world.player_location_id;
    const target = assets.map.resolve(targetLocId);
    if (!target) throw new KernelError(`未知地点: ${targetLocId}`, 'LOCATION_NOT_FOUND');

    const enter = assets.map.canEnter(targetLocId, state.world, state.characters);
    if (!enter.allowed) {
      return {
        ok: false,
        moved: false,
        reason: enter.reason ?? '无法进入该地点',
        minutes: 0,
        world: state.world,
        location: this.buildLocationView(from, state, assets),
        encountered: this.charactersHere(state, assets),
        elapsed: this.emptyDelta(state.world),
      };
    }
    const route = assets.map.findRoute(from, targetLocId, mode);
    if (!route.found) {
      return {
        ok: false,
        moved: false,
        reason: '没有可通行的路线',
        minutes: 0,
        world: state.world,
        location: this.buildLocationView(from, state, assets),
        encountered: this.charactersHere(state, assets),
        elapsed: this.emptyDelta(state.world),
      };
    }

    const ledgerCtx = { turnId: session.active_turn_id ?? 0, swipeId: session.active_swipe_id ?? 'manual' };
    // 玩家到达目标地点后再推进时间，使承诺结算基于到达后的位置
    state.world.player_location_id = targetLocId;
    const tick = this.advanceWorld(state, route.minutes, assets, sessionId, ledgerCtx);
    this.repo.transaction(() => {
      const rec = this.repo.commitSnapshot(sessionId, state, snapshotId, this.now());
      this.repo.updateSessionState(sessionId, state, undefined, this.now(), rec.snapshot_id);
      for (const entry of tick.ledger) this.repo.appendLedger(entry);
    });
    this.emit({ type: 'WORLD_TICK', session_id: sessionId, elapsed: tick.delta });
    return {
      ok: true,
      moved: targetLocId !== from,
      minutes: route.minutes,
      world: state.world,
      location: this.buildLocationView(targetLocId, state, assets),
      encountered: this.charactersHere(state, assets),
      elapsed: tick.delta,
    };
  }

  /** 4. 推进时间（“等待 / 睡觉”） */
  advanceTime(sessionId: string, minutesOrPreset: number | AdvancePreset): AdvanceTimeResult {
    this.assertNotBusy(sessionId);
    const { session, snapshotId, state: base } = this.currentState(sessionId);
    const assets = this.requireAssets(session);
    const state = this.clone(base);
    this.refreshAll(state, assets);

    let minutes: number;
    if (typeof minutesOrPreset === 'string') {
      minutes = this.presetMinutes(minutesOrPreset, state.world);
    } else {
      if (!Number.isFinite(minutesOrPreset) || minutesOrPreset < 0) {
        throw new KernelError('推进分钟数必须是非负数字', 'BAD_MINUTES');
      }
      minutes = Math.round(minutesOrPreset);
    }

    const ledgerCtx = { turnId: session.active_turn_id ?? 0, swipeId: session.active_swipe_id ?? 'manual' };
    const tick = this.advanceWorld(state, minutes, assets, sessionId, ledgerCtx);
    this.repo.transaction(() => {
      const rec = this.repo.commitSnapshot(sessionId, state, snapshotId, this.now());
      this.repo.updateSessionState(sessionId, state, undefined, this.now(), rec.snapshot_id);
      for (const entry of tick.ledger) this.repo.appendLedger(entry);
    });
    this.emit({ type: 'WORLD_TICK', session_id: sessionId, elapsed: tick.delta });
    return {
      elapsed: tick.delta,
      world: state.world,
      characters_here: this.charactersHere(state, assets),
      expired_promises: tick.expiredPromises,
      kept_promises: tick.keptPromises,
    };
  }

  /** 5. 查看/定位角色（类 GTA 切视角）；只读，不写库 */
  inspectCharacter(sessionId: string, charId: string): InspectCharacterResult {
    const { session, state: base } = this.currentState(sessionId);
    const assets = this.requireAssets(session);
    const state = this.clone(base);
    this.refreshAll(state, assets);
    if (!state.characters[charId]) throw new KernelError(`当前存档没有该角色: ${charId}`, 'CHARACTER_NOT_FOUND');
    const view = this.buildCharacterView(charId, state, assets, state.world.player_location_id);
    const resolved = assets.map.resolve(view.location_id);
    const route = assets.map.findRoute(state.world.player_location_id, view.location_id, 'walk');
    return {
      character: view,
      location: resolved ? this.buildLocationView(view.location_id, state, assets) : null,
      distance_from_player: route.found ? route.minutes : null,
      route: route.path.map((id) => assets.map.getName(id)),
    };
  }

  /** 6. 发送消息（流式返回 + 异步后置结算） */
  async sendMessage(sessionId: string, req: SendMessageRequest): Promise<SendMessageResult> {
    await this.waitForIdle(sessionId, this.maxWaitForIdleMs);
    if (!req || typeof req.text !== 'string' || req.text.trim().length === 0) {
      throw new KernelError('消息内容不能为空', 'EMPTY_MESSAGE');
    }
    const { session, snapshotId, state: baseState } = this.currentState(sessionId);
    const assets = this.requireAssets(session);
    const stateBefore = this.clone(baseState);
    this.refreshAll(stateBefore, assets);

    const channel: Channel = req.channel === 'phone' ? 'phone' : 'face_to_face';
    const ooc = detectOoc(req.text);
    const targets = this.resolveTargets(req, stateBefore, assets, channel, ooc.is_ooc && channel === 'face_to_face');
    const primaryId = targets[0] ?? '';
    const parentTurnId = session.active_turn_id;

    const turn = this.tree.appendTurn(sessionId, {
      parent_turn_id: parentTurnId,
      channel,
      location_id: stateBefore.world.player_location_id,
      target_char_ids: targets,
      user_text: req.text,
      is_ooc: ooc.is_ooc,
    });
    const swipeId = `swipe_${randomUUID()}`;
    const opToken = `op_${randomUUID()}`;
    const swipe = this.tree.appendSwipe(sessionId, turn.turn_id, {
      swipe_id: swipeId,
      assistant_text: '',
      snapshot_before_id: snapshotId,
    });
    // 新楼层生成期间，当前快照依然指向 snapshot_before（尚未结算）
    this.repo.updateSessionState(
      sessionId,
      stateBefore,
      { active_turn_id: turn.turn_id, active_swipe_id: swipeId },
      this.now(),
      snapshotId,
    );

    const meta = {
      turn_id: turn.turn_id,
      swipe_id: swipe.swipe_id,
      parent_turn_id: parentTurnId,
      channel,
      target_character_ids: targets,
      snapshot_before_id: snapshotId,
    };

    // 手机通道：对方正在睡觉 → 引擎直接拦截，不唤起模型
    const primaryState = primaryId ? stateBefore.characters[primaryId] : undefined;
    if (channel === 'phone' && primaryId && primaryState?.availability === 'sleeping') {
      const name = assets.cards[primaryId]?.name ?? primaryId;
      const text = `（消息已送达，但${name}似乎已经睡着了，暂时没有回复。）`;
      const op = this.startReply({
        sessionId,
        turnId: turn.turn_id,
        swipeId,
        opToken,
        channel,
        targetIds: targets,
        primaryId,
        snapshotBeforeId: snapshotId,
        stateAtBase: stateBefore,
        assets,
        mode: 'intercepted',
        messages: null,
        interceptedText: text,
        ooc: false,
        extractionUserText: ooc.cleaned_text.trim() || req.text.trim(),
        loreKeys: [],
      });
      this.registerOperation(sessionId, opToken, op.settlement);
      return { ...meta, intercepted: true, interception_reason: '对方正在睡觉，消息未读', stream: op.stream, completion: op.completion, settlement: op.settlement };
    }

    if (ooc.is_ooc) {
      const messages = this.buildOocMessages(req.text);
      const op = this.startReply({
        sessionId,
        turnId: turn.turn_id,
        swipeId,
        opToken,
        channel,
        targetIds: targets,
        primaryId,
        snapshotBeforeId: snapshotId,
        stateAtBase: stateBefore,
        assets,
        mode: 'normal',
        messages,
        ooc: true,
        extractionUserText: ooc.cleaned_text.trim() || req.text.trim(),
        loreKeys: [],
      });
      this.registerOperation(sessionId, opToken, op.settlement);
      return { ...meta, stream: op.stream, completion: op.completion, settlement: op.settlement };
    }

    const history = this.tree.buildHistory(sessionId);
    const { compiled, loreKeys } = this.compileForCharacter(sessionId, stateBefore, assets, primaryId, channel, history);
    this.rememberPrompt(swipeId, compiled);
    const op = this.startReply({
      sessionId,
      turnId: turn.turn_id,
      swipeId,
      opToken,
      channel,
      targetIds: targets,
      primaryId,
      snapshotBeforeId: snapshotId,
      stateAtBase: stateBefore,
      assets,
      mode: 'normal',
      messages: compiled.messages,
      ooc: false,
      extractionUserText: ooc.cleaned_text.trim() || req.text.trim(),
      loreKeys,
    });
    this.registerOperation(sessionId, opToken, op.settlement);
    return { ...meta, stream: op.stream, completion: op.completion, settlement: op.settlement };
  }

  /** 7. 重抽回复：回到该轮 snapshot_before 生成新的 SwipeBranch */
  async swipeReply(sessionId: string, turnId: number): Promise<SwipeResult> {
    await this.waitForIdle(sessionId, this.maxWaitForIdleMs);
    const session = this.repo.requireSession(sessionId);
    const assets = this.requireAssets(session);
    const turn = this.tree.requireTurn(sessionId, turnId);
    const swipes = this.tree.getSwipes(sessionId, turnId);
    const activeSwipe = swipes.find((s) => s.swipe_index === turn.active_swipe_index) ?? swipes[swipes.length - 1];
    if (!activeSwipe) throw new KernelError('该楼层还没有可重抽的回复', 'NO_SWIPE');

    const snapshotBeforeId = activeSwipe.snapshot_before_id;
    const stateBefore = this.clone(this.repo.getSnapshotState(snapshotBeforeId));
    this.refreshAll(stateBefore, assets);
    const targets = turn.target_char_ids.filter((id) => stateBefore.characters[id]);
    const primaryId = targets[0] ?? '';
    if (!turn.is_ooc && !primaryId) throw new KernelError('该楼层没有可用的目标角色', 'NO_TARGETS');
    const channel = turn.channel;

    const nextIndex = swipes.length > 0 ? Math.max(...swipes.map((s) => s.swipe_index)) + 1 : 0;
    const swipeId = `swipe_${randomUUID()}`;
    const opToken = `op_${randomUUID()}`;
    const swipe = this.tree.appendSwipe(sessionId, turnId, {
      swipe_id: swipeId,
      swipe_index: nextIndex,
      assistant_text: '',
      snapshot_before_id: snapshotBeforeId,
    });
    // 重抽等同于回到该轮发送前的状态
    this.repo.updateSessionState(
      sessionId,
      stateBefore,
      { active_turn_id: turnId, active_swipe_id: swipeId },
      this.now(),
      snapshotBeforeId,
    );

    if (turn.is_ooc) {
      const messages = this.buildOocMessages(turn.user_text);
      const op = this.startReply({
        sessionId,
        turnId,
        swipeId,
        opToken,
        channel,
        targetIds: targets,
        primaryId,
        snapshotBeforeId,
        stateAtBase: stateBefore,
        assets,
        mode: 'normal',
        messages,
        ooc: true,
        extractionUserText: turn.user_text.trim(),
        loreKeys: [],
      });
      this.registerOperation(sessionId, opToken, op.settlement);
      return { turn_id: turnId, swipe_id: swipeId, swipe_index: nextIndex, stream: op.stream, completion: op.completion, settlement: op.settlement };
    }

    const primaryState = stateBefore.characters[primaryId];
    if (channel === 'phone' && primaryState?.availability === 'sleeping') {
      const name = assets.cards[primaryId]?.name ?? primaryId;
      const text = `（消息已送达，但${name}似乎已经睡着了，暂时没有回复。）`;
      const op = this.startReply({
        sessionId,
        turnId,
        swipeId,
        opToken,
        channel,
        targetIds: targets,
        primaryId,
        snapshotBeforeId,
        stateAtBase: stateBefore,
        assets,
        mode: 'intercepted',
        messages: null,
        interceptedText: text,
        ooc: false,
        extractionUserText: turn.user_text.trim(),
        loreKeys: [],
      });
      this.registerOperation(sessionId, opToken, op.settlement);
      return { turn_id: turnId, swipe_id: swipeId, swipe_index: nextIndex, stream: op.stream, completion: op.completion, settlement: op.settlement };
    }

    const history = this.buildHistoryToTurn(sessionId, turnId);
    const { compiled, loreKeys } = this.compileForCharacter(sessionId, stateBefore, assets, primaryId, channel, history);
    this.rememberPrompt(swipeId, compiled);
    const op = this.startReply({
      sessionId,
      turnId,
      swipeId,
      opToken,
      channel,
      targetIds: targets,
      primaryId,
      snapshotBeforeId,
      stateAtBase: stateBefore,
      assets,
      mode: 'normal',
      messages: compiled.messages,
      ooc: false,
      extractionUserText: turn.user_text.trim(),
      loreKeys,
    });
    this.registerOperation(sessionId, opToken, op.settlement);
    return { turn_id: turnId, swipe_id: swipeId, swipe_index: nextIndex, stream: op.stream, completion: op.completion, settlement: op.settlement };
  }

  /** 8. 在回复版本之间切换：恢复目标分支的 snapshot_after */
  switchSwipe(sessionId: string, turnId: number, index: number): SwitchSwipeResult {
    return this.tree.switchSwipe(sessionId, turnId, index);
  }

  /** 9. 回滚/删楼：恢复目标楼层快照。默认保留后续楼层为冷分支 */
  rollbackToTurn(sessionId: string, turnId: number, options: { delete_descendants?: boolean } = {}): RollbackResult {
    return this.tree.rollbackToTurn(sessionId, turnId, options);
  }

  /* ══════════════════════════════ 生成与结算细节 ══════════════════════════════ */

  private resolveTargets(
    req: SendMessageRequest,
    state: GlobalSnapshot,
    assets: KernelAssets,
    channel: Channel,
    allowEmpty: boolean,
  ): string[] {
    const requested = req.target_character_ids ?? [];
    for (const id of requested) {
      if (!state.characters[id]) throw new KernelError(`目标角色不存在: ${id}`, 'CHARACTER_NOT_FOUND');
    }
    let targets = [...new Set(requested)];
    if (targets.length === 0) {
      if (channel === 'phone') {
        throw new KernelError('手机消息需要指定联系人', 'NO_TARGETS');
      }
      targets = Object.keys(state.characters).filter((id) => this.isCoLocated(id, state, assets)).sort();
      if (targets.length === 0 && !allowEmpty) {
        throw new KernelError('这里没有可以面对面交谈的角色', 'NO_TARGETS');
      }
    }
    return targets;
  }

  private buildOocMessages(rawText: string): ChatMessage[] {
    return [
      {
        role: 'system',
        content:
          '你是沉浸式角色扮演系统的出戏助手。玩家的消息包含出戏说明或元指令。请用简洁、友好的中文回应，不要推进剧情，不要扮演角色，不要修改任何数值、关系、地点或时间。只回答玩家关于系统或扮演方式的说明/问题。',
      },
      { role: 'user', content: rawText },
    ];
  }

  private buildHistoryToTurn(sessionId: string, turnId: number): ChatMessage[] {
    const turns: TurnNode[] = [];
    let current: TurnNode | null = this.tree.requireTurn(sessionId, turnId);
    while (current) {
      turns.unshift(current);
      current = current.parent_turn_id !== null ? this.repo.getTurnNode(sessionId, current.parent_turn_id) : null;
    }
    const messages: ChatMessage[] = [];
    for (const turn of turns) {
      messages.push({ role: 'user', content: turn.user_text });
      if (turn.turn_id === turnId) break; // 当前楼层只带用户输入，不带旧回复
      const swipes = this.repo.getSwipesForTurn(sessionId, turn.turn_id);
      const active = swipes.find((s) => s.swipe_index === turn.active_swipe_index) ?? swipes[swipes.length - 1];
      if (active && active.assistant_text.trim().length > 0) {
        messages.push({ role: 'assistant', content: active.assistant_text });
      }
    }
    return messages;
  }

  private compileForCharacter(
    sessionId: string,
    state: GlobalSnapshot,
    assets: KernelAssets,
    characterId: string,
    channel: Channel,
    history: ChatMessage[],
  ): { compiled: CompiledPrompt; loreKeys: string[] } {
    const card = assets.cards[characterId];
    const charState = state.characters[characterId];
    if (!card || !charState) throw new KernelError(`角色不存在: ${characterId}`, 'CHARACTER_NOT_FOUND');
    const matches = matchLorebookForHistory(card.lorebook, history, {
      characterIds: [characterId],
      maxEntries: 3,
    });
    const charLocationId = charState.activity_slice?.location_id ?? charState.location_id ?? null;
    const charLocation = charLocationId ? assets.map.resolve(charLocationId) : null;
    const playerLocation = assets.map.resolve(state.world.player_location_id);
    const compiled = compilePrompt({
      channel,
      playerName: state.player.name,
      worldName: assets.world.name,
      world: state.world,
      playerLocation: playerLocation
        ? {
            id: playerLocation.location_id,
            name: playerLocation.name,
            description: playerLocation.description,
            atmosphere: playerLocation.atmosphere,
          }
        : null,
      character: card,
      characterState: charState,
      characterLocation: charLocation ? { id: charLocation.location_id, name: charLocation.name } : null,
      promises: state.promises,
      memories: state.memories,
      history,
      max_context_tokens: assets.world.prompt?.max_context_tokens,
      slot_budgets: assets.world.prompt?.slot_budgets,
      lore_matches: matches,
      resolveLocationName: (locId) => assets.map.getName(locId),
    });
    return { compiled, loreKeys: matches.map((m) => m.entry.key) };
  }

  private buildExtractionContext(state: GlobalSnapshot, assets: KernelAssets, characterId: string, channel: Channel): string {
    const world = state.world;
    const card = assets.cards[characterId];
    const charState = state.characters[characterId];
    const playerLoc = assets.map.resolve(world.player_location_id);
    const lines = [
      `世界：${assets.world.name}；第 ${world.day} 天（${WEEKDAY_LABELS[world.weekday] ?? world.weekday}）${formatTime(world.time_minutes)}；天气：${world.weather}`,
      `玩家所在地点：${playerLoc?.name ?? world.player_location_id}`,
      `对话角色：${card?.name ?? characterId}；通道：${channel === 'phone' ? '手机' : '面对面'}`,
    ];
    if (charState) {
      const slice = charState.activity_slice;
      lines.push(`角色此刻：${slice?.activity ?? '暂无明确行动'}（${slice?.availability ?? charState.availability}）；当前情绪：${emotionLabel(charState.emotion.primary)}（强度 ${Math.round(charState.emotion.intensity)}）`);
    }
    return lines.join('\n');
  }

  private isTicketActive(ticket: SettlementTicket): boolean {
    const session = this.repo.getSession(ticket.session_id);
    if (!session) return false;
    if (session.active_turn_id !== ticket.turn_id || session.active_swipe_id !== ticket.swipe_id) return false;
    return this.repo.getSwipeBranch(ticket.swipe_id) !== null;
  }

  private finishNoop(
    opts: ReplyRunOptions,
    ticket: SettlementTicket,
    extraction: ExtractionResult | null,
    elapsedMinutes: number,
  ): SettlementResult {
    const swipe = this.repo.getSwipeBranch(ticket.swipe_id);
    if (!swipe) {
      return { ticket, status: 'discarded', elapsed_minutes: elapsedMinutes, snapshot_after_id: null, extraction };
    }
    const active = this.isTicketActive(ticket);
    if (active) {
      this.repo.transaction(() => {
        this.repo.updateSwipeBranch(ticket.swipe_id, {
          snapshot_after_id: ticket.base_snapshot_id,
          elapsed_minutes: elapsedMinutes,
          extracted: extraction,
        });
        this.repo.updateSessionState(ticket.session_id, opts.stateAtBase, {
          active_turn_id: ticket.turn_id,
          active_swipe_id: ticket.swipe_id,
        }, this.now(), ticket.base_snapshot_id);
      });
    } else {
      this.repo.updateSwipeBranch(ticket.swipe_id, {
        snapshot_after_id: ticket.base_snapshot_id,
        elapsed_minutes: elapsedMinutes,
        extracted: extraction,
      });
    }
    return {
      ticket,
      status: active ? 'settled' : 'cold_branch',
      elapsed_minutes: elapsedMinutes,
      snapshot_after_id: ticket.base_snapshot_id,
      extraction,
    };
  }

  private async runSettlement(opts: ReplyRunOptions, assistantText: string): Promise<SettlementResult> {
    const ticket: SettlementTicket = {
      session_id: opts.sessionId,
      turn_id: opts.turnId,
      swipe_id: opts.swipeId,
      base_snapshot_id: opts.snapshotBeforeId,
    };
    // 分支已被删除 → 直接丢弃抽取结果
    if (!this.repo.getSwipeBranch(opts.swipeId)) {
      return { ticket, status: 'discarded', elapsed_minutes: 0, snapshot_after_id: null, extraction: null };
    }

    const characterName = opts.assets.cards[opts.primaryId]?.name ?? opts.primaryId;
    const extractionMessages = buildExtractionMessages({
      userText: opts.extractionUserText,
      assistantText,
      characterName,
      contextSummary: this.buildExtractionContext(opts.stateAtBase, opts.assets, opts.primaryId, opts.channel),
    });
    let extraction: ExtractionResult;
    try {
      extraction = await this.gateway.extract(extractionMessages);
    } catch {
      extraction = emptyExtraction(false);
    }
    if (!isRecord(extraction)) extraction = emptyExtraction(false);

    // 抽取期间玩家可能已经重抽/删楼
    const swipeAfterExtract = this.repo.getSwipeBranch(opts.swipeId);
    if (!swipeAfterExtract) {
      return { ticket, status: 'discarded', elapsed_minutes: 0, snapshot_after_id: null, extraction };
    }
    if (extraction.is_ooc) {
      return this.finishNoop(opts, ticket, extraction, 0);
    }

    const assets = opts.assets;
    const stateAfter = this.clone(opts.stateAtBase);
    const elapsed = clamp(Math.round(extraction.elapsed_minutes), 0, 1440);
    const ledgerCtx = { turnId: opts.turnId, swipeId: opts.swipeId };
    const tick = this.advanceWorld(stateAfter, elapsed, assets, opts.sessionId, ledgerCtx);
    const ledgerEntries: EventLedgerEntry[] = [...tick.ledger];

    const primaryId = opts.primaryId;
    const charState = primaryId ? stateAfter.characters[primaryId] : undefined;
    const card = primaryId ? assets.cards[primaryId] : undefined;
    const worldNowAbs = toAbsMinutes(stateAfter.world.day, stateAfter.world.time_minutes);
    const rules = assets.world.rules?.relationship;

    if (charState && card) {
      // 长期关系事件（确定性规则引擎，含角色卡自定义事件）
      const relResult = applyRelationshipEvents({
        sessionId: opts.sessionId,
        swipeId: opts.swipeId,
        characterState: charState,
        events: extraction.events,
        turnId: opts.turnId,
        worldAbsMinutes: worldNowAbs,
        rules,
        customEvents: card.custom_events,
      });
      ledgerEntries.push(...relResult.ledger);

      // 短期情绪：先自然衰减一回合，再应用反噬覆盖或抽取建议
      const ticked = tickEmotion(charState.emotion, card.emotion_config);
      const effectiveEmotion = relResult.emotion_override ?? extraction.emotion_suggestion;
      charState.emotion = applyEmotionSuggestion(ticked, effectiveEmotion, card.emotion_config);

      // 剧情标记候选（置信度 >= 0.6 才写入）
      for (const candidate of extraction.flag_candidates ?? []) {
        if (!candidate.flag) continue;
        if ((candidate.confidence ?? 0.7) < 0.6) continue;
        if (!charState.relationship.flags.includes(candidate.flag)) {
          charState.relationship.flags.push(candidate.flag);
        }
      }

      // 检查并解锁达到阈值的角色秘密（hidden -> hinted）
      evaluateSecretUnlocks(charState, card);
    }

    // 记忆
    const memoryLocation =
      opts.channel === 'face_to_face'
        ? stateAfter.world.player_location_id
        : charState?.activity_slice?.location_id ?? null;
    addMemory(stateAfter.memories, extraction.memory_candidate, {
      turnId: opts.turnId,
      worldAbsMinutes: worldNowAbs,
      characterIds: opts.targetIds,
      locationId: memoryLocation,
    });

    // 承诺（联动 ScheduleOverride）
    if (extraction.promise_updates && extraction.promise_updates.length > 0) {
      applyPromiseUpdates(stateAfter.promises, stateAfter.characters, extraction.promise_updates, {
        characterIds: opts.targetIds,
        turnId: opts.turnId,
        currentAbsMinutes: worldNowAbs,
        locationId: stateAfter.world.player_location_id,
      });
      this.refreshAll(stateAfter, assets);
    }

    stateAfter.last_lore_keys = [...opts.loreKeys];
    stateAfter.turn_id = opts.turnId;

    // 乐观锁提交：检查活跃指针是否仍指向该 turn + swipe
    const active = this.isTicketActive(ticket);
    if (!this.repo.getSwipeBranch(opts.swipeId)) {
      return { ticket, status: 'discarded', elapsed_minutes: elapsed, snapshot_after_id: null, extraction };
    }
    let snapshotAfterId: string;
    if (active) {
      const snapshot = this.repo.transaction(() => {
        const rec = this.repo.commitSnapshot(ticket.session_id, stateAfter, ticket.base_snapshot_id, this.now());
        this.repo.updateSwipeBranch(ticket.swipe_id, {
          elapsed_minutes: elapsed,
          extracted: extraction,
          snapshot_after_id: rec.snapshot_id,
        });
        for (const entry of ledgerEntries) this.repo.appendLedger(entry);
        this.repo.updateSessionState(ticket.session_id, stateAfter, {
          active_turn_id: ticket.turn_id,
          active_swipe_id: ticket.swipe_id,
        }, this.now(), rec.snapshot_id);
        return rec;
      });
      snapshotAfterId = snapshot.snapshot_id;
    } else {
      // 冷分支：仅静默更新该分支的 snapshot_after，不覆盖当前活跃状态，不写账本
      const snapshot = this.repo.transaction(() => {
        const rec = this.repo.commitSnapshot(ticket.session_id, stateAfter, ticket.base_snapshot_id, this.now());
        this.repo.updateSwipeBranch(ticket.swipe_id, {
          elapsed_minutes: elapsed,
          extracted: extraction,
          snapshot_after_id: rec.snapshot_id,
        });
        return rec;
      });
      snapshotAfterId = snapshot.snapshot_id;
    }

    return {
      ticket,
      status: active ? 'settled' : 'cold_branch',
      elapsed_minutes: elapsed,
      snapshot_after_id: snapshotAfterId,
      extraction,
    };
  }

  private startReply(opts: ReplyRunOptions): {
    stream: AsyncIterable<string>;
    completion: Promise<{ swipe_id: string; assistant_text: string }>;
    settlement: Promise<SettlementResult>;
  } {
    const ticket: SettlementTicket = {
      session_id: opts.sessionId,
      turn_id: opts.turnId,
      swipe_id: opts.swipeId,
      base_snapshot_id: opts.snapshotBeforeId,
    };
    const chunks: string[] = [];
    const waiters: Array<() => void> = [];
    const notify = (): void => {
      while (waiters.length > 0) waiters.shift()!();
    };
    let streamDone = false;
    let streamError: unknown = null;

    let resolveCompletion!: (value: { swipe_id: string; assistant_text: string }) => void;
    let rejectCompletion!: (reason?: unknown) => void;
    const completion = new Promise<{ swipe_id: string; assistant_text: string }>((resolve, reject) => {
      resolveCompletion = resolve;
      rejectCompletion = reject;
    });
    completion.catch(() => undefined);

    const run = (async (): Promise<void> => {
      let text = '';
      try {
        if (opts.interceptedText !== undefined) {
          text = opts.interceptedText;
          chunks.push(text);
          notify();
        } else {
          const messages = opts.messages ?? [];
          for await (const chunk of this.gateway.streamChat(messages, { temperature: 0.85 })) {
            if (typeof chunk !== 'string' || chunk.length === 0) continue;
            text += chunk;
            chunks.push(chunk);
            notify();
          }
        }
        let finalText: string;
        if (opts.interceptedText !== undefined) {
          finalText = opts.interceptedText;
        } else if (opts.ooc) {
          finalText = text.trim();
        } else {
          const cleaned = sanitizeAssistantReply(text);
          finalText = cleaned.text.length > 0 ? cleaned.text : text.trim();
        }
        if (finalText.length === 0) finalText = '（……）';
        if (this.repo.getSwipeBranch(opts.swipeId)) {
          this.repo.updateSwipeBranch(opts.swipeId, { assistant_text: finalText });
        }
        resolveCompletion({ swipe_id: opts.swipeId, assistant_text: finalText });
        this.emit({ type: 'SWIPE_COMPLETED', session_id: opts.sessionId, turn_id: opts.turnId, swipe_id: opts.swipeId });
      } catch (err) {
        try {
          if (text.trim().length > 0 && this.repo.getSwipeBranch(opts.swipeId)) {
            this.repo.updateSwipeBranch(opts.swipeId, { assistant_text: text.trim() });
          }
        } catch {
          // ignore
        }
        streamError = err;
        rejectCompletion(err);
      } finally {
        streamDone = true;
        notify();
      }
    })();
    run.catch(() => undefined);

    const stream: AsyncIterable<string> = {
      [Symbol.asyncIterator](): AsyncIterator<string> {
        let index = 0;
        return {
          async next(): Promise<IteratorResult<string>> {
            while (true) {
              if (index < chunks.length) return { done: false, value: chunks[index++] };
              if (streamDone) {
                if (streamError) throw streamError;
                return { done: true, value: undefined };
              }
              await new Promise<void>((resolve) => waiters.push(resolve));
            }
          },
          async return(): Promise<IteratorResult<string>> {
            return { done: true, value: undefined };
          },
        };
      },
    };

    const settlement: Promise<SettlementResult> = completion
      .then(({ assistant_text }) => {
        if (opts.ooc || opts.interceptedText !== undefined) {
          return this.finishNoop(opts, ticket, null, 0);
        }
        return this.runSettlement(opts, assistant_text);
      })
      .catch((err: unknown): SettlementResult => ({
        ticket,
        status: 'failed',
        elapsed_minutes: 0,
        snapshot_after_id: null,
        extraction: null,
        error: err instanceof Error ? err.message : String(err),
      }))
      .then((result) => {
        this.removeOperation(opts.sessionId, opts.opToken);
        this.handleSettlementResult(result);
        return result;
      });

    return { stream, completion, settlement };
  }

  private handleSettlementResult(result: SettlementResult): void {
    if (result.status === 'settled') {
      this.emit({
        type: 'STATE_SETTLED',
        session_id: result.ticket.session_id,
        turn_id: result.ticket.turn_id,
        swipe_id: result.ticket.swipe_id,
        status: result.status,
        snapshot_after_id: result.snapshot_after_id,
      });
    }
    try {
      this.onSettled?.(result);
    } catch {
      // 回调异常不影响主流程
    }
  }

  /* ══════════════════════════════ 并发防线 ══════════════════════════════ */

  private registerOperation(sessionId: string, token: string, settlement: Promise<SettlementResult>): void {
    let map = this.inFlight.get(sessionId);
    if (!map) {
      map = new Map();
      this.inFlight.set(sessionId, map);
    }
    const tracked = settlement.then(
      () => undefined,
      () => undefined,
    );
    // 兜底清理：正常情况下 startReply 的最终 then 会先一步移除
    tracked.finally(() => this.removeOperation(sessionId, token));
    map.set(token, tracked);
  }

  private removeOperation(sessionId: string, token: string): void {
    const map = this.inFlight.get(sessionId);
    if (!map) return;
    map.delete(token);
    if (map.size === 0) this.inFlight.delete(sessionId);
  }

  /** 等待上一轮生成/结算最多 timeoutMs；超时则继续（聊天永不卡死） */
  private async waitForIdle(sessionId: string, timeoutMs: number): Promise<void> {
    const pending = this.inFlight.get(sessionId);
    if (!pending || pending.size === 0) return;
    const waits = [...pending.values()];
    await new Promise<void>((resolve) => {
      let done = false;
      const finish = (): void => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(finish, timeoutMs);
      void Promise.allSettled(waits).then(() => finish());
    });
  }

  private assertNotBusy(sessionId: string): void {
    if (this.getPendingCount(sessionId) > 0) {
      throw new KernelError('上一轮对话仍在生成或结算中，请稍候再行动', 'BUSY');
    }
  }
}
