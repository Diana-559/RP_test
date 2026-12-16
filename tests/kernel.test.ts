import test from 'node:test';
import assert from 'node:assert/strict';
import { SqliteRepo } from '../src/core/storage/sqlite_repo.js';
import { GameKernel, KernelError } from '../src/core/kernel/kernel.js';
import { FileAssetProvider } from '../src/core/assets/asset_provider.js';
import { emptyExtraction } from '../src/types/schema.js';
import { CARDS_ROOT, WORLDS_ROOT } from './helpers.js';
import type {
  ChatMessage,
  ExtractionResult,
  KernelEvent,
  LlmGateway,
  LlmRequestOptions,
  SettlementResult,
} from '../src/types/schema.js';

type ExtractionSource = ExtractionResult | (() => Promise<ExtractionResult>);

class ScriptedGateway implements LlmGateway {
  chatCalls: ChatMessage[][] = [];
  extractCalls: ChatMessage[][] = [];
  streamGate?: () => Promise<void>;
  onExtractStart?: () => void;

  constructor(
    public chatReplies: string[] = [],
    public extractions: ExtractionSource[] = [],
  ) {}

  async *streamChat(messages: ChatMessage[], _options?: LlmRequestOptions): AsyncIterable<string> {
    this.chatCalls.push(messages);
    const reply = this.chatReplies.shift() ?? '（默认回复）';
    const mid = Math.max(1, Math.floor(reply.length / 2));
    yield reply.slice(0, mid);
    if (this.streamGate) await this.streamGate();
    if (reply.length > mid) yield reply.slice(mid);
  }

  async complete(_messages: ChatMessage[]): Promise<string> {
    return '';
  }

  async extract(messages: ChatMessage[]): Promise<ExtractionResult> {
    this.extractCalls.push(messages);
    this.onExtractStart?.();
    const src = this.extractions.shift();
    if (!src) return emptyExtraction(false);
    return typeof src === 'function' ? await src() : src;
  }
}

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

interface KernelHarness {
  repo: SqliteRepo;
  gateway: ScriptedGateway;
  kernel: GameKernel;
  events: KernelEvent[];
  settled: SettlementResult[];
}

function makeHarness(options: { chatReplies?: string[]; extractions?: ExtractionSource[]; maxWait?: number } = {}): KernelHarness {
  const repo = new SqliteRepo(':memory:');
  const gateway = new ScriptedGateway(options.chatReplies ?? [], options.extractions ?? []);
  const events: KernelEvent[] = [];
  const settled: SettlementResult[] = [];
  const kernel = new GameKernel({
    repo,
    assets: new FileAssetProvider(WORLDS_ROOT, CARDS_ROOT),
    gateway,
    clock: () => 1_700_000_000_000,
    idGenerator: () => 'session_test',
    maxWaitForIdleMs: options.maxWait ?? 25,
    listeners: [(e) => events.push(e)],
    onSettled: (r) => settled.push(r),
  });
  return { repo, gateway, kernel, events, settled };
}

async function consumeStream(stream: AsyncIterable<string>): Promise<string> {
  let out = '';
  for await (const chunk of stream) out += chunk;
  return out;
}

/** 从开局（周五 18:30）推进到周六 12:00：此时林夏在蓝鲸咖啡馆（r_lin_sat_cafe），周予在旧码头 */
function advanceToSaturdayNoon(kernel: GameKernel, sessionId: string): void {
  kernel.advanceTime(sessionId, 1050);
}

test('Kernel：创建存档、仪表盘、营业时间拦截与移动', () => {
  const h = makeHarness();
  try {
    const created = h.kernel.createSession('bluewhale', ['char_lin', 'char_zhou']);
    assert.equal(created.session_id, 'session_test');
    assert.equal(created.snapshot.world.day, 1);
    assert.equal(created.snapshot.world.weekday, 'fri');
    assert.equal(created.snapshot.world.time_minutes, 1110);
    assert.equal(created.snapshot.characters.char_lin.relationship.attributes.trust, 16);
    assert.equal(created.snapshot.characters.char_lin.personality.trust_building_speed, 0.95);
    assert.equal(created.snapshot.characters.char_lin.activity_slice?.source !== undefined, true);
    assert.equal(created.snapshot.memories.length, 3);
    assert.equal(h.repo.getSnapshot(created.snapshot_id)?.is_keyframe, true);
    assert.equal(h.repo.requireSession('session_test').active_turn_id, null);

    const dash = h.kernel.getDashboardState('session_test');
    assert.equal(dash.world_name, '潮汐湾');
    assert.equal(dash.location.location_id, 'place_blue_cafe');
    assert.equal(dash.location.kind, 'place');
    assert.equal(dash.location.open, true);
    assert.equal(dash.location.allowed, true);
    assert.equal(dash.phone_contacts.length, 2);
    assert.equal(dash.pending_settlements, 0);
    assert.deepEqual(dash.promises, []);
    assert.ok(dash.location.exits.length > 0);
    assert.equal(dash.location.exits.find((e) => e.location_id === 'place_player_home')?.minutes, 5);
    const barExit = dash.location.exits.find((e) => e.location_id === 'place_harbor_bar');
    assert.equal(barExit?.allowed, false);
    assert.match(barExit?.reason ?? '', /不营业/);

    // 营业时间拦截（周五 18:30 老港酒馆未开门）
    const denied = h.kernel.movePlayer('session_test', 'place_harbor_bar', 'transit');
    assert.equal(denied.ok, false);
    assert.equal(denied.moved, false);
    assert.equal(denied.minutes, 0);
    assert.match(denied.reason ?? '', /不营业/);
    assert.equal(denied.location.location_id, 'place_blue_cafe');
    assert.equal(h.repo.getSnapshots('session_test').length, 1);

    // 等到 21:30 后坐公交去老港酒馆（2 + 8 + 2 = 12 分钟）
    const waited = h.kernel.advanceTime('session_test', 180);
    assert.equal(waited.world.time_minutes, 1290);
    const moved = h.kernel.movePlayer('session_test', 'place_harbor_bar', 'transit');
    assert.equal(moved.ok, true);
    assert.equal(moved.minutes, 12);
    assert.equal(moved.world.time_minutes, 1302);
    assert.equal(moved.location.name, '老港酒馆');
    assert.equal(h.repo.requireSession('session_test').current_state.world.player_location_id, 'place_harbor_bar');
    assert.equal(h.repo.requireSession('session_test').current_state.world.time_minutes, 1302);

    // 林夏公寓：trust 16 < 50 且没有邀请标记 → 拒绝，不扣时间、不写快照
    const snapshotCount = h.repo.getSnapshots('session_test').length;
    const deniedHome = h.kernel.movePlayer('session_test', 'place_lin_home', 'walk');
    assert.equal(deniedHome.ok, false);
    assert.equal(deniedHome.reason, '林夏还没有邀请你去她的公寓。');
    assert.equal(h.repo.getSnapshots('session_test').length, snapshotCount);
    assert.equal(h.repo.requireSession('session_test').current_state.world.player_location_id, 'place_harbor_bar');

    // 同一 place 内的 zone 移动固定 1 分钟
    const zoneMove = h.kernel.movePlayer('session_test', 'zone_bar_counter', 'walk');
    assert.equal(zoneMove.ok, true);
    assert.equal(zoneMove.minutes, 1);
    assert.equal(zoneMove.location.kind, 'zone');
    assert.equal(zoneMove.location.place_id, 'place_harbor_bar');

    // 未知地点 / 非法方式
    assert.throws(() => h.kernel.movePlayer('session_test', 'nowhere'), /未知地点|地点不存在/);
    assert.throws(() => h.kernel.movePlayer('session_test', 'place_blue_cafe', 'fly' as never), /未知的移动方式/);
    assert.throws(() => h.kernel.movePlayer('unknown_session', 'place_blue_cafe'), /存档会话不存在/);
  } finally {
    h.repo.close();
  }
});

test('Kernel：完整对话闭环（面对面）— 流式回复、关系/情绪/记忆/承诺/标记与账本', async () => {
  const replyText = '林夏把速写本合上，抬头看你：“……谢谢。”';
  const extraction: ExtractionResult = {
    is_ooc: false,
    elapsed_minutes: 10,
    events: [
      { type: 'emotional_support', importance: 1.5, confidence: 0.9, evidence_quote: '别急' },
      { type: 'remember_preference', importance: 1.0, confidence: 0.9, evidence_quote: '方案' },
    ],
    emotion_suggestion: { primary: 'moved', intensity: 50, duration_turns: 3 },
    memory_candidate: { summary: '玩家主动提出陪她看方案', tags: ['工作', '安慰'], emotional_weight: 4 },
    promise_updates: [
      {
        action: 'create',
        content: '明天下午一起看方案',
        made_by: 'player',
        target_day_offset: 1,
        target_time_minutes: 900,
        duration_minutes: 120,
        target_location_id: 'place_blue_cafe',
      },
    ],
    flag_candidates: [{ flag: 'gallery_invited', confidence: 0.9, reason: '她说下次带你去画廊' }],
  };
  const h = makeHarness({ chatReplies: [replyText], extractions: [extraction] });
  try {
    h.kernel.createSession('bluewhale', ['char_lin', 'char_zhou']);
    advanceToSaturdayNoon(h.kernel, 'session_test');
    const dash = h.kernel.getDashboardState('session_test');
    assert.equal(dash.world.day, 2);
    assert.equal(dash.world.weekday, 'sat');
    assert.equal(dash.world.time_minutes, 720);
    assert.deepEqual(dash.characters_here.map((c) => c.character_id), ['char_lin']);

    const res = await h.kernel.sendMessage('session_test', {
      text: '别急，方案明天我陪你一起看。',
      channel: 'face_to_face',
    });
    assert.equal(res.channel, 'face_to_face');
    assert.deepEqual(res.target_character_ids, ['char_lin']);
    assert.equal(res.intercepted, undefined);
    assert.ok(res.stream);
    // 发送后立即处于生成中
    assert.equal(h.kernel.getDashboardState('session_test').pending_settlements, 1);

    const streamed = await consumeStream(res.stream);
    assert.equal(streamed, replyText);
    const completion = await res.completion;
    assert.equal(completion.swipe_id, res.swipe_id);
    assert.equal(completion.assistant_text, replyText);
    const settle = await res.settlement;
    assert.equal(settle.status, 'settled');
    assert.equal(settle.elapsed_minutes, 10);
    assert.equal(settle.ticket.turn_id, 1);
    assert.equal(settle.ticket.swipe_id, res.swipe_id);
    assert.equal(settle.ticket.base_snapshot_id, res.snapshot_before_id);
    assert.equal(settle.extraction?.events.length, 2);
    assert.ok(settle.snapshot_after_id);

    // 主模型提示词：包含角色人设、8 槽位与当前用户消息
    assert.equal(h.gateway.chatCalls.length, 1);
    const messages = h.gateway.chatCalls[0];
    assert.ok(messages.filter((m) => m.role === 'system').length >= 6);
    assert.ok(messages.some((m) => m.role === 'system' && m.content.includes('林夏')));
    assert.ok(messages.some((m) => m.role === 'system' && m.content.includes('通道：面对面')));
    assert.equal(messages[messages.length - 1].role, 'user');
    assert.equal(messages[messages.length - 1].content, '别急，方案明天我陪你一起看。');
    // 抽取提示词：玩家与角色对话都在
    assert.equal(h.gateway.extractCalls.length, 1);
    const extractUser = h.gateway.extractCalls[0][1].content;
    assert.ok(extractUser.includes('玩家：别急，方案明天我陪你一起看。'));
    assert.ok(extractUser.includes(`林夏：${replyText}`));
    // 调试提示词缓存
    assert.ok(h.kernel.getPromptDebug(res.swipe_id));
    assert.equal(h.kernel.getDashboardState('session_test').pending_settlements, 0);

    // 世界状态：时间推进 10 分钟、关系按公式变化、情绪/记忆/承诺/标记、lore 记录
    const state = h.kernel.getCurrentSnapshotState('session_test');
    assert.equal(state.world.day, 2);
    assert.equal(state.world.time_minutes, 730);
    assert.equal(state.turn_id, 1);
    const lin = state.characters.char_lin;
    assert.equal(lin.relationship.attributes.trust, 21);
    assert.equal(lin.relationship.attributes.affection, 23.8);
    assert.equal(lin.relationship.attributes.familiarity, 15.9);
    assert.equal(lin.relationship.stage, 'acquaintance');
    assert.deepEqual(lin.relationship.flags, ['gallery_invited']);
    assert.deepEqual(lin.emotion, { primary: 'moved', secondary: null, intensity: 50, duration_turns: 3, neutral: false });
    assert.equal(state.memories.length, 4);
    const newMemory = state.memories[state.memories.length - 1];
    assert.equal(newMemory.summary, '玩家主动提出陪她看方案');
    assert.deepEqual(newMemory.tags, ['工作', '安慰']);
    assert.equal(newMemory.emotional_weight, 4);
    assert.equal(newMemory.location_id, 'place_blue_cafe');
    assert.deepEqual(newMemory.character_ids, ['char_lin']);
    assert.equal(newMemory.turn_id, 1);
    assert.equal(state.promises.length, 1);
    const promise = state.promises[0];
    assert.equal(promise.character_id, 'char_lin');
    assert.equal(promise.made_by, 'player');
    assert.equal(promise.status, 'active');
    assert.equal(promise.target_day, 3);
    assert.equal(promise.target_time_minutes, 900);
    assert.equal(promise.target_end_minutes, 1020);
    assert.equal(promise.target_location_id, 'place_blue_cafe');
    assert.equal(lin.schedule_overrides.length, 1);
    assert.equal(lin.schedule_overrides[0].override_id, `override_${promise.promise_id}`);
    assert.equal(lin.schedule_overrides[0].target_day, 3);
    assert.equal(lin.schedule_overrides[0].start_minutes, 900);
    assert.deepEqual(state.last_lore_keys, ['lore_lin_competition']);
    // 周予未参与，不受影响
    assert.equal(state.characters.char_zhou.relationship.attributes.trust, 24);
    assert.equal(state.characters.char_zhou.emotion.primary, 'calm');

    // 账本：两条事件；快照：创建 + 等待 + 本轮结算
    const ledger = h.repo.getLedger('session_test');
    assert.equal(ledger.length, 2);
    assert.deepEqual(ledger.map((l) => l.event_type).sort(), ['emotional_support', 'remember_preference']);
    assert.ok(ledger.every((l) => l.turn_id === 1 && l.swipe_id === res.swipe_id && l.character_id === 'char_lin'));
    assert.equal(h.repo.getSnapshots('session_test').length, 3);
    assert.deepEqual(h.repo.requireSession('session_test').current_state, state);
    const turn = h.repo.getTurnNode('session_test', 1);
    assert.equal(turn?.parent_turn_id, null);
    assert.deepEqual(turn?.target_char_ids, ['char_lin']);
    assert.equal(turn?.is_ooc, false);
    const swipe = h.repo.getSwipeBranch(res.swipe_id);
    assert.equal(swipe?.snapshot_after_id, settle.snapshot_after_id);
    assert.equal(swipe?.elapsed_minutes, 10);
    assert.equal(swipe?.extracted?.events.length, 2);

    // 事件总线
    assert.ok(h.events.some((e) => e.type === 'SWIPE_COMPLETED' && e.swipe_id === res.swipe_id));
    assert.ok(h.events.some((e) => e.type === 'STATE_SETTLED' && e.swipe_id === res.swipe_id && e.status === 'settled'));
    assert.ok(h.events.some((e) => e.type === 'WORLD_TICK'));
    assert.ok(h.settled.some((s) => s.ticket.swipe_id === res.swipe_id && s.status === 'settled'));

    // 仪表盘反映最新状态
    const after = h.kernel.getDashboardState('session_test');
    assert.equal(after.world.time_minutes, 730);
    assert.equal(after.characters_here[0].relationship.attributes.trust, 21);
    assert.equal(after.promises.length, 1);
    assert.equal(after.characters_here[0].location_name, '蓝鲸咖啡馆');
  } finally {
    h.repo.close();
  }
});

test('Kernel：Swipe 重抽竞态 —— 旧结算变冷分支、不覆盖活跃状态、不写账本', async () => {
  const gate = deferred<ExtractionResult>();
  const extractionCold: ExtractionResult = {
    is_ooc: false,
    elapsed_minutes: 20,
    events: [{ type: 'emotional_support', importance: 1.5, confidence: 0.9, evidence_quote: '别急' }],
  };
  const extractionActive: ExtractionResult = {
    is_ooc: false,
    elapsed_minutes: 7,
    events: [{ type: 'remember_preference', importance: 1, confidence: 1, evidence_quote: '你好' }],
  };
  const started = deferred<void>();
  const h = makeHarness({
    chatReplies: ['第一版回复', '第二版回复'],
    extractions: [() => gate.promise, extractionActive],
    maxWait: 30,
  });
  h.gateway.onExtractStart = () => started.resolve();
  try {
    h.kernel.createSession('bluewhale', ['char_lin', 'char_zhou']);
    advanceToSaturdayNoon(h.kernel, 'session_test');

    const send1 = await h.kernel.sendMessage('session_test', { text: '你好', channel: 'face_to_face' });
    assert.equal(await consumeStream(send1.stream), '第一版回复');
    await send1.completion;
    await started.promise; // 第一轮抽取已被调用并卡在 gate 上
    assert.equal(h.kernel.getDashboardState('session_test').pending_settlements, 1);
    // 此时 session 活跃指针尚未更新到 snapshot_after
    assert.equal(h.kernel.getCurrentSnapshotState('session_test').world.time_minutes, 720);

    // 在旧抽取未完成时重抽：最多等 30ms 后继续
    const swipeOp = await h.kernel.swipeReply('session_test', 1);
    assert.equal(swipeOp.turn_id, 1);
    assert.equal(swipeOp.swipe_index, 1);
    assert.equal(await consumeStream(swipeOp.stream), '第二版回复');
    await swipeOp.completion;
    const swipeSettle = await swipeOp.settlement;
    assert.equal(swipeSettle.status, 'settled');
    assert.equal(swipeSettle.elapsed_minutes, 7);

    // 旧抽取现在才返回：活跃指针已指向新 swipe → 冷分支
    gate.resolve(extractionCold);
    const coldSettle = await send1.settlement;
    assert.equal(coldSettle.status, 'cold_branch');
    assert.equal(coldSettle.elapsed_minutes, 20);
    assert.ok(coldSettle.snapshot_after_id);
    const coldSwipe = h.repo.getSwipeBranch(send1.swipe_id);
    assert.equal(coldSwipe?.snapshot_after_id, coldSettle.snapshot_after_id);
    assert.equal(coldSwipe?.extracted?.events[0].type, 'emotional_support');

    // 活跃状态仍是第二版分支：720 + 7 = 727；未被第一版的 +20 分钟覆盖
    let state = h.kernel.getCurrentSnapshotState('session_test');
    assert.equal(state.world.time_minutes, 727);
    assert.equal(state.characters.char_lin.relationship.attributes.trust, 16);
    // 第二版分支只有 remember_preference：好感 18 → 20.6，信任不变
    assert.equal(state.characters.char_lin.relationship.attributes.affection, 20.6);
    const session = h.repo.requireSession('session_test');
    assert.equal(session.active_swipe_id, swipeOp.swipe_id);
    assert.equal(h.repo.getSwipesForTurn('session_test', 1).length, 2);

    // 账本只记录活跃分支的事件；冷分支不写账本
    const ledger = h.repo.getLedger('session_test');
    assert.equal(ledger.length, 1);
    assert.equal(ledger[0].event_type, 'remember_preference');
    assert.equal(ledger[0].swipe_id, swipeOp.swipe_id);

    // 切回第一版分支：冷分支快照可用（720 + 20 = 740，信任 21）
    const switched = h.kernel.switchSwipe('session_test', 1, 0);
    assert.equal(switched.swipe_id, send1.swipe_id);
    assert.equal(switched.world.time_minutes, 740);
    state = h.kernel.getCurrentSnapshotState('session_test');
    assert.equal(state.characters.char_lin.relationship.attributes.trust, 21);
    assert.equal(state.world.time_minutes, 740);
    // 再切回第二版
    const back = h.kernel.switchSwipe('session_test', 1, 1);
    assert.equal(back.swipe_id, swipeOp.swipe_id);
    assert.equal(back.world.time_minutes, 727);
    assert.equal(h.kernel.getCurrentSnapshotState('session_test').characters.char_lin.relationship.attributes.trust, 16);

    // 只有活跃分支的结算触发 STATE_SETTLED
    const settledEvents = h.events.filter((e) => e.type === 'STATE_SETTLED');
    assert.ok(settledEvents.some((e) => e.type === 'STATE_SETTLED' && e.swipe_id === swipeOp.swipe_id));
    assert.ok(!settledEvents.some((e) => e.type === 'STATE_SETTLED' && e.swipe_id === send1.swipe_id));
    assert.ok(h.settled.some((s) => s.ticket.swipe_id === send1.swipe_id && s.status === 'cold_branch'));
    // 快照：初始 + 等待 + 活跃结算 + 冷分支结算
    assert.equal(h.repo.getSnapshots('session_test').length, 4);
    assert.equal(h.kernel.getDashboardState('session_test').pending_settlements, 0);
  } finally {
    h.repo.close();
  }
});

test('Kernel：上一轮抽取未完成时发下一条消息 —— 等锁超时后基于 snapshot_before 继续', async () => {
  const gate = deferred<ExtractionResult>();
  const extract1: ExtractionResult = {
    is_ooc: false,
    elapsed_minutes: 30,
    events: [{ type: 'apology', importance: 1, confidence: 1, evidence_quote: '抱歉' }],
  };
  const extract2: ExtractionResult = { is_ooc: false, elapsed_minutes: 2, events: [] };
  const started = deferred<void>();
  const h = makeHarness({
    chatReplies: ['第一轮回复', '第二轮回复'],
    extractions: [() => gate.promise, extract2],
    maxWait: 25,
  });
  h.gateway.onExtractStart = () => started.resolve();
  try {
    h.kernel.createSession('bluewhale', ['char_lin', 'char_zhou']);
    advanceToSaturdayNoon(h.kernel, 'session_test');

    const send1 = await h.kernel.sendMessage('session_test', { text: '第一句话', channel: 'phone', target_character_ids: ['char_lin'] });
    await consumeStream(send1.stream);
    await send1.completion;
    await started.promise;

    // 等锁最多 25ms 后继续：父楼层是第一轮、snapshot_before 仍是上一轮发送前的快照
    const send2 = await h.kernel.sendMessage('session_test', { text: '第二句话', channel: 'phone', target_character_ids: ['char_lin'] });
    assert.equal(send2.turn_id, 2);
    assert.equal(send2.parent_turn_id, 1);
    assert.equal(send2.snapshot_before_id, send1.snapshot_before_id);
    assert.equal(await consumeStream(send2.stream), '第二轮回复');
    await send2.completion;
    const settle2 = await send2.settlement;
    assert.equal(settle2.status, 'settled');
    assert.equal(settle2.elapsed_minutes, 2);
    let state = h.kernel.getCurrentSnapshotState('session_test');
    assert.equal(state.world.time_minutes, 722);
    assert.equal(state.turn_id, 2);
    assert.equal(h.repo.requireSession('session_test').active_turn_id, 2);

    // 第一轮抽取现在返回：已不是活跃指针 → 冷分支，不覆盖第二轮状态
    gate.resolve(extract1);
    const settle1 = await send1.settlement;
    assert.equal(settle1.status, 'cold_branch');
    assert.ok(h.repo.getSwipeBranch(send1.swipe_id)?.snapshot_after_id);
    state = h.kernel.getCurrentSnapshotState('session_test');
    assert.equal(state.world.time_minutes, 722);
    assert.equal(state.turn_id, 2);
    assert.equal(state.characters.char_lin.relationship.attributes.trust, 16);
    // 冷分支快照自身保存了第一轮的 +30 分钟
    const coldState = h.repo.getSnapshotState(settle1.snapshot_after_id!);
    assert.equal(coldState.world.time_minutes, 750);
    assert.ok(coldState.characters.char_lin.relationship.attributes.trust > 16);
    // 账本只记录活跃的第二轮（无事件）→ 空
    assert.equal(h.repo.getLedger('session_test').length, 0);
    // 第三轮以第二轮为父楼层
    const send3 = await h.kernel.sendMessage('session_test', { text: '第三句话', channel: 'face_to_face' });
    assert.equal(send3.parent_turn_id, 2);
    await consumeStream(send3.stream);
    await send3.completion;
    await send3.settlement;
    assert.equal(h.kernel.getDashboardState('session_test').pending_settlements, 0);
  } finally {
    h.repo.close();
  }
});

test('Kernel：OOC 拦截与混合 OOC 文本（不抽取、不改状态；混合文本剥离后正常抽取）', async () => {
  const extraction: ExtractionResult = {
    is_ooc: false,
    elapsed_minutes: 4,
    events: [{ type: 'emotional_support', importance: 1.2, confidence: 0.85, evidence_quote: '别太累了' }],
  };
  const h = makeHarness({
    chatReplies: ['（系统）收到你的说明，我们继续。', '……谢谢。'],
    extractions: [extraction],
  });
  try {
    h.kernel.createSession('bluewhale', ['char_lin']);
    const before = h.kernel.getCurrentSnapshotState('session_test');
    const ooc = await h.kernel.sendMessage('session_test', {
      text: '（OOC：我打字有点慢，稍等一下）',
      channel: 'face_to_face',
      target_character_ids: ['char_lin'],
    });
    assert.equal(await consumeStream(ooc.stream), '（系统）收到你的说明，我们继续。');
    await ooc.completion;
    const oocSettle = await ooc.settlement;
    assert.equal(oocSettle.status, 'settled');
    assert.equal(oocSettle.elapsed_minutes, 0);
    assert.equal(oocSettle.snapshot_after_id, ooc.snapshot_before_id);
    assert.equal(oocSettle.extraction, null);
    // OOC 不调用抽取器
    assert.equal(h.gateway.extractCalls.length, 0);
    // OOC 使用出戏助手提示词
    assert.ok(h.gateway.chatCalls[0].some((m) => m.role === 'system' && m.content.includes('出戏助手')));
    const afterOoc = h.kernel.getCurrentSnapshotState('session_test');
    assert.deepEqual(afterOoc.world, before.world);
    assert.deepEqual(afterOoc.characters.char_lin.relationship, before.characters.char_lin.relationship);
    assert.equal(afterOoc.turn_id, before.turn_id);
    assert.equal(h.repo.getSnapshots('session_test').length, 1);
    const oocTurn = h.repo.getTurnNode('session_test', 1);
    assert.equal(oocTurn?.is_ooc, true);
    assert.equal(h.repo.getLedger('session_test').length, 0);
    const oocSwipe = h.repo.getSwipeBranch(ooc.swipe_id);
    assert.equal(oocSwipe?.snapshot_after_id, ooc.snapshot_before_id);
    assert.equal(h.repo.requireSession('session_test').current_state.world.time_minutes, before.world.time_minutes);

    // 混合文本：剥离 OOC 片段后按正常对话处理，抽取器拿到干净文本
    const mixed = await h.kernel.sendMessage('session_test', {
      text: '(OOC: 我打字慢) 别太累了',
      channel: 'face_to_face',
      target_character_ids: ['char_lin'],
    });
    assert.equal(mixed.parent_turn_id, 1);
    assert.equal(await consumeStream(mixed.stream), '……谢谢。');
    await mixed.completion;
    const mixedSettle = await mixed.settlement;
    assert.equal(mixedSettle.status, 'settled');
    assert.equal(mixedSettle.elapsed_minutes, 4);
    assert.equal(h.gateway.extractCalls.length, 1);
    const extractUser = h.gateway.extractCalls[0][1].content;
    assert.ok(extractUser.includes('玩家：别太累了'));
    assert.ok(!extractUser.includes('我打字慢'));
    const mixedTurn = h.repo.getTurnNode('session_test', 2);
    assert.equal(mixedTurn?.is_ooc, false);
    const state = h.kernel.getCurrentSnapshotState('session_test');
    assert.equal(state.world.time_minutes, before.world.time_minutes + 4);
    assert.ok(state.characters.char_lin.relationship.attributes.trust > 16);
  } finally {
    h.repo.close();
  }
});

test('Kernel：手机通道对方在睡觉 → 引擎直接拦截，不调用模型', async () => {
  const h = makeHarness();
  try {
    h.kernel.createSession('bluewhale', ['char_lin']);
    // 18:30 + 315 分钟 = 23:45，林夏处于 23:30–07:00 的睡觉作息
    const waited = h.kernel.advanceTime('session_test', 315);
    assert.equal(waited.world.time_minutes, 1425);
    assert.equal(waited.world.day, 1);
    const lin = h.kernel.getCurrentSnapshotState('session_test').characters.char_lin;
    assert.equal(lin.availability, 'sleeping');
    const snapCount = h.repo.getSnapshots('session_test').length;

    const res = await h.kernel.sendMessage('session_test', {
      text: '睡了吗？',
      channel: 'phone',
      target_character_ids: ['char_lin'],
    });
    assert.equal(res.intercepted, true);
    assert.match(res.interception_reason ?? '', /睡觉/);
    const streamed = await consumeStream(res.stream);
    assert.match(streamed, /睡着了/);
    const completion = await res.completion;
    assert.match(completion.assistant_text, /睡着了/);
    const settle = await res.settlement;
    assert.equal(settle.status, 'settled');
    assert.equal(settle.elapsed_minutes, 0);
    assert.equal(settle.snapshot_after_id, res.snapshot_before_id);
    assert.equal(h.gateway.chatCalls.length, 0);
    assert.equal(h.gateway.extractCalls.length, 0);
    assert.equal(h.repo.getSnapshots('session_test').length, snapCount);
    const state = h.kernel.getCurrentSnapshotState('session_test');
    assert.equal(state.world.time_minutes, 1425);
    const turn = h.repo.getTurnNode('session_test', 1);
    assert.equal(turn?.channel, 'phone');
    assert.deepEqual(turn?.target_char_ids, ['char_lin']);
    const swipe = h.repo.getSwipeBranch(res.swipe_id);
    assert.equal(swipe?.snapshot_after_id, res.snapshot_before_id);
    assert.equal(h.repo.requireSession('session_test').active_swipe_id, res.swipe_id);
  } finally {
    h.repo.close();
  }
});

test('Kernel：生成/结算期间禁止移动与等待；结束后恢复', async () => {
  const gate = deferred<void>();
  const h = makeHarness({
    chatReplies: ['这是一条会暂停在中间的回复内容。'],
    extractions: [{ is_ooc: false, elapsed_minutes: 0, events: [] }],
  });
  h.gateway.streamGate = () => gate.promise;
  try {
    h.kernel.createSession('bluewhale', ['char_lin']);
    const res = await h.kernel.sendMessage('session_test', {
      text: '你好',
      channel: 'face_to_face',
      target_character_ids: ['char_lin'],
    });
    // 流被门卡住期间
    assert.throws(
      () => h.kernel.movePlayer('session_test', 'zone_cafe_window'),
      (err: unknown) => err instanceof KernelError && err.code === 'BUSY',
    );
    assert.throws(
      () => h.kernel.advanceTime('session_test', 30),
      (err: unknown) => err instanceof KernelError && err.code === 'BUSY',
    );
    assert.equal(h.kernel.getPendingCount('session_test'), 1);

    gate.resolve();
    const streamed = await consumeStream(res.stream);
    assert.equal(streamed, '这是一条会暂停在中间的回复内容。');
    await res.completion;
    const settle = await res.settlement;
    assert.equal(settle.status, 'settled');
    assert.equal(h.kernel.getPendingCount('session_test'), 0);

    const moved = h.kernel.movePlayer('session_test', 'zone_cafe_window', 'walk');
    assert.equal(moved.ok, true);
    assert.equal(moved.minutes, 1);
    assert.equal(moved.location.kind, 'zone');
  } finally {
    h.repo.close();
  }
});

test('Kernel：等待预设、inspectCharacter、分支回滚与错误输入', async () => {
  const h = makeHarness();
  try {
    assert.throws(() => h.kernel.createSession('bluewhale', []), /至少需要选择一个角色/);
    const created = h.kernel.createSession('bluewhale', ['char_lin', 'char_zhou']);
    assert.deepEqual(Object.keys(created.snapshot.characters).sort(), ['char_lin', 'char_zhou']);

    // 等待到次日早上 07:00
    const morning = h.kernel.advanceTime('session_test', 'rest_until_morning');
    assert.equal(morning.elapsed.elapsedMinutes, 750);
    assert.equal(morning.world.day, 2);
    assert.equal(morning.world.time_minutes, 420);
    assert.equal(morning.world.weekday, 'sat');
    assert.equal(morning.world.period, 'early_morning');
    assert.equal(morning.characters_here.length, 0);

    // 再等到 12:00：林夏在蓝鲸咖啡馆，周予在旧码头
    h.kernel.advanceTime('session_test', 300);
    const linInspect = h.kernel.inspectCharacter('session_test', 'char_lin');
    assert.equal(linInspect.character.character_id, 'char_lin');
    assert.equal(linInspect.character.location_id, 'place_blue_cafe');
    assert.equal(linInspect.character.co_located, true);
    assert.equal(linInspect.distance_from_player, 0);
    assert.deepEqual(linInspect.route, ['蓝鲸咖啡馆']);
    assert.equal(linInspect.location?.name, '蓝鲸咖啡馆');
    const zhouInspect = h.kernel.inspectCharacter('session_test', 'char_zhou');
    assert.equal(zhouInspect.character.location_id, 'place_old_pier');
    assert.equal(zhouInspect.character.co_located, false);
    assert.match(zhouInspect.character.activity, /采风/);
    assert.equal(zhouInspect.distance_from_player, 37);
    assert.equal(zhouInspect.route[zhouInspect.route.length - 1], '旧码头');
    assert.ok(zhouInspect.location);
    assert.equal(zhouInspect.location?.name, '旧码头');

    // 错误输入
    assert.throws(() => h.kernel.advanceTime('session_test', -1), /非负/);
    assert.throws(() => h.kernel.advanceTime('session_test', 'no_such_preset' as never), /未知的等待预设/);
    assert.throws(() => h.kernel.inspectCharacter('session_test', 'char_nobody'), /没有该角色/);
    await assert.rejects(() => h.kernel.sendMessage('session_test', { text: '   ' }), /不能为空/);
    await assert.rejects(
      () => h.kernel.sendMessage('session_test', { text: '你好', channel: 'phone' }),
      /需要指定联系人/,
    );
    await assert.rejects(
      () => h.kernel.sendMessage('session_test', { text: '你好', target_character_ids: ['char_nobody'] }),
      /目标角色不存在/,
    );

    // 构造两轮对话后回滚第一轮：第二轮保留为冷分支
    h.gateway.chatReplies.push('第一轮回复', '第二轮回复');
    h.gateway.extractions.push(
      { is_ooc: false, elapsed_minutes: 5, events: [] },
      { is_ooc: false, elapsed_minutes: 6, events: [] },
    );
    const t1 = await h.kernel.sendMessage('session_test', { text: '第一轮', channel: 'face_to_face' });
    await consumeStream(t1.stream);
    await t1.completion;
    await t1.settlement;
    const t2 = await h.kernel.sendMessage('session_test', { text: '第二轮', channel: 'face_to_face' });
    assert.equal(t2.parent_turn_id, 1);
    await consumeStream(t2.stream);
    await t2.completion;
    await t2.settlement;
    assert.equal(h.kernel.getCurrentSnapshotState('session_test').world.time_minutes, 731);

    const rolled = h.kernel.rollbackToTurn('session_test', 1);
    assert.equal(rolled.active_turn_id, 1);
    assert.equal(rolled.active_swipe_id, t1.swipe_id);
    assert.equal(rolled.snapshot.world.time_minutes, 725);
    assert.equal(h.repo.requireSession('session_test').active_turn_id, 1);
    assert.ok(h.repo.getTurnNode('session_test', 2), '默认回滚保留冷分支');
    assert.equal(h.kernel.getDashboardState('session_test').pending_settlements, 0);

    // 从第一轮分叉：新楼层 turn_id 取最大 + 1 = 3，父楼层为 1
    h.gateway.chatReplies.push('分叉回复');
    h.gateway.extractions.push({ is_ooc: false, elapsed_minutes: 3, events: [] });
    const t3 = await h.kernel.sendMessage('session_test', { text: '换个话题', channel: 'face_to_face' });
    assert.equal(t3.turn_id, 3);
    assert.equal(t3.parent_turn_id, 1);
    await consumeStream(t3.stream);
    await t3.completion;
    await t3.settlement;
    assert.equal(h.kernel.getCurrentSnapshotState('session_test').world.time_minutes, 728);

    // 删楼模式：回滚到第一轮并删除后代（turn 2、3）
    const deleted = h.kernel.rollbackToTurn('session_test', 1, { delete_descendants: true });
    assert.equal(deleted.snapshot.world.time_minutes, 725);
    assert.equal(h.repo.getTurnNode('session_test', 2), null);
    assert.equal(h.repo.getTurnNode('session_test', 3), null);
    assert.equal(h.repo.getSwipesForTurn('session_test', 2).length, 0);
  } finally {
    h.repo.close();
  }
});
