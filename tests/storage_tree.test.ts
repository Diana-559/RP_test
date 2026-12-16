import test from 'node:test';
import assert from 'node:assert/strict';
import { SqliteRepo } from '../src/core/storage/sqlite_repo.js';
import { applyJsonPatch, generateJsonPatch } from '../src/core/storage/json_patch.js';
import { ChatTree } from '../src/core/chat_tree/tree.js';
import { cloneJson, makeSnapshot } from './helpers.js';
import type {
  EventLedgerEntry,
  GlobalSnapshot,
  SessionRecord,
  SnapshotRecord,
  TurnNode,
} from '../src/types/schema.js';

test('JSON Patch：对象/数组增删改的生成与应用可往返', () => {
  const prev = {
    a: 1,
    keep: 'same',
    removeMe: true,
    nested: { x: 1, y: [1, 2, 3], z: { deep: 'old' } },
    list: [{ id: 'a', v: 1 }, { id: 'b', v: 2 }],
    strList: ['one', 'two', 'three'],
  };
  const next = {
    a: 2,
    keep: 'same',
    added: 'new',
    nested: { x: 1, y: [1, 9], z: { deep: 'new', extra: [1] } },
    list: [{ id: 'a', v: 1 }, { id: 'b', v: 20 }, { id: 'c', v: 3 }],
    strList: ['one'],
  };
  const ops = generateJsonPatch(prev, next);
  assert.ok(ops.length > 0);
  const applied = applyJsonPatch(prev, ops);
  assert.deepEqual(applied, next);
  // 不修改原对象
  assert.deepEqual(prev.nested.y, [1, 2, 3]);
  assert.equal(prev.a, 1);
  assert.ok(ops.some((o) => o.op === 'replace' && o.path === '/a'));
  assert.ok(ops.some((o) => o.op === 'add' && o.path === '/added'));
  assert.ok(ops.some((o) => o.op === 'remove' && o.path === '/removeMe'));
  // 相同对象生成空补丁
  assert.deepEqual(generateJsonPatch(next, cloneJson(next)), []);
  // 根类型变化
  const rootOps = generateJsonPatch({ a: 1 }, [1, 2]);
  assert.equal(rootOps.length, 1);
  assert.deepEqual(applyJsonPatch({ a: 1 }, rootOps), [1, 2]);
  const primOps = generateJsonPatch('a', 'b');
  assert.deepEqual(applyJsonPatch('a', primOps), 'b');
  // 数组 delete 从尾部删除
  const arrOps = generateJsonPatch([1, 2, 3, 4], [1, 2]);
  assert.deepEqual(applyJsonPatch([1, 2, 3, 4], arrOps), [1, 2]);
  // JSON Pointer 转义
  const tricky = { 'a/b~c': { 'd~e/f': 1 } };
  const patched = applyJsonPatch(tricky, generateJsonPatch(tricky, { 'a/b~c': { 'd~e/f': 2 } }));
  assert.deepEqual(patched, { 'a/b~c': { 'd~e/f': 2 } });
  // 非法操作
  assert.throws(() => applyJsonPatch({ a: 1 }, [{ op: 'remove', path: '/nope' }]));
});

function makeSessionRecord(sessionId: string, state: GlobalSnapshot): SessionRecord {
  return {
    session_id: sessionId,
    world_id: state.world.world_id,
    active_turn_id: null,
    active_swipe_id: null,
    current_state: state,
    current_snapshot_id: null,
    updated_at: Date.now(),
  };
}

function makeLedger(sessionId: string, characterId: string, turnId: number, type: string): EventLedgerEntry {
  return {
    ledger_id: `ledger_${sessionId}_${turnId}_${type}`,
    session_id: sessionId,
    turn_id: turnId,
    swipe_id: 'swipe_x',
    character_id: characterId,
    event_type: type,
    deltas: { trust: 3 },
    evidence_quote: 'quote',
    world_abs_minutes: 1110,
  };
}

test('SqliteRepo：5 张表、会话 CRUD、账本过滤与级联清理', () => {
  const repo = new SqliteRepo(':memory:');
  try {
    assert.deepEqual(repo.listTableNames(), ['event_ledger', 'sessions', 'snapshots', 'swipe_branches', 'turn_nodes']);
    const state = makeSnapshot({ session_id: 's_crud', turn_id: 0 });
    repo.createSession(makeSessionRecord('s_crud', state));
    const loaded = repo.requireSession('s_crud');
    assert.deepEqual(loaded.current_state, state);
    assert.equal(loaded.world_id, 'bluewhale');
    assert.equal(loaded.active_turn_id, null);
    assert.equal(loaded.active_swipe_id, null);
    assert.equal(repo.listSessions().length, 1);

    // 更新状态与活跃指针
    const next = cloneJson(state);
    next.world.time_minutes = 1200;
    next.turn_id = 1;
    repo.updateSessionState('s_crud', next, { active_turn_id: 3, active_swipe_id: 'sw1' }, 1234);
    const updated = repo.requireSession('s_crud');
    assert.equal(updated.current_state.world.time_minutes, 1200);
    assert.equal(updated.active_turn_id, 3);
    assert.equal(updated.active_swipe_id, 'sw1');
    assert.equal(updated.updated_at, 1234);
    repo.updateSessionPointers('s_crud', null, null, 2000);
    assert.equal(repo.requireSession('s_crud').active_turn_id, null);
    assert.throws(() => repo.requireSession('missing_session'));

    // 账本
    repo.appendLedger(makeLedger('s_crud', 'char_lin', 1, 'emotional_support'));
    repo.appendLedger(makeLedger('s_crud', 'char_lin', 2, 'keep_promise'));
    repo.appendLedger(makeLedger('s_crud', 'char_zhou', 2, 'betrayal'));
    assert.equal(repo.getLedger('s_crud').length, 3);
    assert.equal(repo.getLedger('s_crud', { characterId: 'char_lin' }).length, 2);
    assert.equal(repo.getLedger('s_crud', { turnId: 2 }).length, 2);
    assert.equal(repo.getLedger('s_crud', { characterId: 'char_lin', turnId: 2 }).length, 1);
    assert.equal(repo.getLedger('s_crud', { limit: 1 }).length, 1);
    assert.deepEqual(repo.getLedger('s_crud')[0].deltas, { trust: 3 });

    // 级联清理
    repo.deleteSession('s_crud');
    assert.equal(repo.getSession('s_crud'), null);
    assert.equal(repo.getLedger('s_crud').length, 0);
    assert.equal(repo.getTurnNodes('s_crud').length, 0);
  } finally {
    repo.close();
  }
});

test('SqliteRepo：每 10 次提交一个关键帧，中间存 JSON Patch，状态可完整还原', () => {
  const repo = new SqliteRepo(':memory:');
  try {
    const sessionId = 's_snap';
    let state = makeSnapshot({ session_id: sessionId, turn_id: 0 });
    const records: SnapshotRecord[] = [];
    let prevSnapId: string | null = null;
    const total = 25;
    for (let i = 0; i < total; i++) {
      state = cloneJson(state);
      state.turn_id = i;
      state.world.time_minutes = (i * 37) % 1440;
      state.world.day = 1 + Math.floor((i * 37) / 1440);
      const lin = state.characters.char_lin;
      lin.relationship.attributes.trust = Math.min(100, 16 + i);
      if (i % 3 === 0) {
        state.memories.push({
          memory_id: `mem_${i}`,
          summary: `记忆 ${i}`,
          tags: ['t'],
          emotional_weight: 2,
          location_id: null,
          character_ids: ['char_lin'],
          turn_id: i,
          world_abs_minutes: i * 10,
          source: 'extraction',
        });
      }
      if (i % 5 === 0) state.world_flags[`flag_${i}`] = true;
      if (i % 7 === 0 && state.characters.char_zhou) {
        state.characters.char_zhou.relationship.attributes.security = Math.max(0, 20 - i);
      }
      if (i % 4 === 0) {
        lin.emotion = { primary: 'happy', secondary: null, intensity: i, duration_turns: 2, neutral: false };
      }
      const rec = repo.commitSnapshot(sessionId, state, prevSnapId, 1000 + i);
      records.push(rec);
      prevSnapId = rec.snapshot_id;
      // 关键帧策略：第 0、10、20 次为关键帧
      assert.equal(rec.is_keyframe, i % 10 === 0, `i=${i}`);
      assert.equal(rec.base_snapshot_id, i % 10 === 0 ? null : records[i - 1].snapshot_id);
      if (i % 10 !== 0) {
        assert.ok(Array.isArray(rec.payload));
      } else {
        assert.ok(!Array.isArray(rec.payload));
      }
      // 每次提交后都能完整还原
      assert.deepEqual(repo.getSnapshotState(rec.snapshot_id), state);
    }
    assert.equal(records.length, total);
    assert.equal(records.filter((r) => r.is_keyframe).length, 3);
    assert.equal(repo.getSnapshots(sessionId).length, total);
    assert.equal(repo.getFirstSnapshotId(sessionId), records[0].snapshot_id);
    assert.equal(repo.getLatestSnapshotForBase(sessionId), records[total - 1].snapshot_id);
    // 强制关键帧（base=null）
    const forced = repo.commitSnapshot(sessionId, state, null);
    assert.equal(forced.is_keyframe, true);
    assert.equal(forced.base_snapshot_id, null);
    // 不存在的 base → 自动退化为关键帧
    const missingBase = repo.commitSnapshot(sessionId, state, 'snap_missing');
    assert.equal(missingBase.is_keyframe, true);
    // 缺失快照报错
    assert.throws(() => repo.getSnapshotState('snap_missing'));
  } finally {
    repo.close();
  }
});

interface SessionFixture {
  repo: SqliteRepo;
  tree: ChatTree;
  sessionId: string;
  snap0: string;
  state0: GlobalSnapshot;
  swipeId: string;
}

function settledTurn(
  fixture: SessionFixture,
  parentTurnId: number | null,
  userText: string,
  assistantText: string,
  previousSnapshotId: string,
  previousState: GlobalSnapshot,
): { turn: TurnNode; swipeId: string; snapshotId: string; state: GlobalSnapshot } {
  const { repo, tree, sessionId } = fixture;
  const turn = tree.appendTurn(sessionId, {
    parent_turn_id: parentTurnId,
    channel: 'face_to_face',
    location_id: 'place_blue_cafe',
    target_char_ids: ['char_lin'],
    user_text: userText,
  });
  const swipe = tree.appendSwipe(sessionId, turn.turn_id, {
    assistant_text: assistantText,
    elapsed_minutes: 5,
    snapshot_before_id: previousSnapshotId,
  });
  const state = cloneJson(previousState);
  state.turn_id = turn.turn_id;
  state.world.time_minutes = previousState.world.time_minutes + turn.turn_id * 5;
  state.characters.char_lin.relationship.attributes.trust += turn.turn_id;
  const snap = repo.commitSnapshot(sessionId, state, previousSnapshotId);
  repo.updateSwipeBranch(swipe.swipe_id, {
    snapshot_after_id: snap.snapshot_id,
    elapsed_minutes: 5,
    assistant_text: assistantText,
  });
  repo.updateSessionState(sessionId, state, {
    active_turn_id: turn.turn_id,
    active_swipe_id: swipe.swipe_id,
  });
  return { turn, swipeId: swipe.swipe_id, snapshotId: snap.snapshot_id, state };
}

function setupSession(sessionId: string): SessionFixture {
  const repo = new SqliteRepo(':memory:');
  const tree = new ChatTree(repo);
  const state0 = makeSnapshot({ session_id: sessionId, turn_id: 0 });
  const snap0 = repo.commitSnapshot(sessionId, state0, null);
  repo.createSession(makeSessionRecord(sessionId, state0));
  return { repo, tree, sessionId, snap0: snap0.snapshot_id, state0, swipeId: '' };
}

test('ChatTree：追加楼层与 Swipe、活跃路径、历史回溯', () => {
  const f = setupSession('s_tree');
  try {
    const { tree, repo, sessionId, state0, snap0 } = f;
    assert.deepEqual(tree.getActivePath(sessionId), []);
    assert.equal(tree.getCurrentSnapshotId(sessionId), snap0);

    const t1 = settledTurn(f, null, '你好。', '傍晚好。', snap0, state0);
    assert.equal(t1.turn.turn_id, 1);
    assert.equal(t1.turn.active_swipe_index, 0);
    assert.equal(repo.requireSession(sessionId).active_turn_id, 1);
    assert.equal(repo.requireSession(sessionId).active_swipe_id, t1.swipeId);
    assert.equal(tree.getCurrentSnapshotId(sessionId), t1.snapshotId);

    const t2 = settledTurn(f, 1, '今天忙吗？', '还在改方案。', t1.snapshotId, t1.state);
    assert.equal(t2.turn.turn_id, 2);
    assert.deepEqual(tree.getActivePath(sessionId).map((t) => t.turn_id), [1, 2]);

    const history = tree.buildHistory(sessionId);
    assert.deepEqual(
      history.map((m) => `${m.role}:${m.content}`),
      ['user:你好。', 'assistant:傍晚好。', 'user:今天忙吗？', 'assistant:还在改方案。'],
    );
    // 未结算分支（assistant_text 为空）在历史中只保留 user
    const t3 = tree.appendTurn(sessionId, {
      parent_turn_id: 2,
      channel: 'face_to_face',
      location_id: 'place_blue_cafe',
      target_char_ids: ['char_lin'],
      user_text: '等我一下',
    });
    tree.appendSwipe(sessionId, t3.turn_id, {
      assistant_text: '',
      snapshot_before_id: t2.snapshotId,
    });
    const hist2 = tree.buildHistory(sessionId);
    assert.equal(hist2[hist2.length - 1].role, 'user');
    assert.equal(hist2[hist2.length - 1].content, '等我一下');
    assert.equal(tree.getCurrentSnapshotId(sessionId), t2.snapshotId);
  } finally {
    f.repo.close();
  }
});

test('ChatTree：Swipe 重抽与左右切换会恢复各自的 snapshot_after', () => {
  const f = setupSession('s_swipe');
  try {
    const { tree, repo, sessionId, state0, snap0 } = f;
    const t1 = settledTurn(f, null, '你好。', '版本A', snap0, state0);
    // 同一楼层追加第二个分支（重抽）：snapshot_before 相同，但结算出不同状态
    const swipeB = tree.appendSwipe(sessionId, t1.turn.turn_id, {
      assistant_text: '版本B',
      elapsed_minutes: 7,
      snapshot_before_id: snap0,
    });
    const stateB = cloneJson(state0);
    stateB.turn_id = 1;
    stateB.characters.char_lin.relationship.attributes.trust = 99;
    stateB.world.time_minutes = 900;
    const snapB = repo.commitSnapshot(sessionId, stateB, snap0);
    repo.updateSwipeBranch(swipeB.swipe_id, { snapshot_after_id: snapB.snapshot_id, elapsed_minutes: 7 });
    repo.updateSessionState(sessionId, stateB, { active_turn_id: 1, active_swipe_id: swipeB.swipe_id });

    assert.equal(tree.getSwipes(sessionId, 1).length, 2);
    assert.equal(tree.requireTurn(sessionId, 1).active_swipe_index, 1);
    assert.equal(tree.getCurrentSnapshotId(sessionId), snapB.snapshot_id);

    // 左右切换
    const back = tree.switchSwipe(sessionId, 1, 0);
    assert.equal(back.swipe_index, 0);
    assert.equal(back.snapshot_id, t1.snapshotId);
    assert.equal(repo.requireSession(sessionId).current_state.characters.char_lin.relationship.attributes.trust, 16 + 1);
    assert.equal(repo.requireSession(sessionId).current_state.world.time_minutes, state0.world.time_minutes + 5);
    assert.equal(tree.requireTurn(sessionId, 1).active_swipe_index, 0);
    assert.equal(tree.buildHistory(sessionId)[1].content, '版本A');

    const forward = tree.switchSwipe(sessionId, 1, 1);
    assert.equal(forward.swipe_id, swipeB.swipe_id);
    assert.equal(repo.requireSession(sessionId).current_state.characters.char_lin.relationship.attributes.trust, 99);
    assert.equal(tree.buildHistory(sessionId)[1].content, '版本B');
    assert.equal(tree.getCurrentSnapshotId(sessionId), snapB.snapshot_id);
    assert.equal(repo.getLedger(sessionId).length, 0);
  } finally {
    f.repo.close();
  }
});

test('ChatTree：未结算分支不能切换；回滚可从历史分叉；删楼模式删除后代', () => {
  const f = setupSession('s_rollback');
  try {
    const { tree, repo, sessionId, state0, snap0 } = f;
    const t1 = settledTurn(f, null, '第一层', '回复一', snap0, state0);
    const t2 = settledTurn(f, 1, '第二层', '回复二', t1.snapshotId, t1.state);
    const t3 = settledTurn(f, 2, '第三层', '回复三', t2.snapshotId, t2.state);

    // 未结算分支
    const pending = tree.appendSwipe(sessionId, 2, {
      assistant_text: '还没结算',
      snapshot_before_id: t2.snapshotId,
    });
    assert.throws(() => tree.switchSwipe(sessionId, 2, pending.swipe_index), /尚未结算/);
    // 切回已结算分支
    tree.switchSwipe(sessionId, 2, 0);

    // 回滚到第二层：恢复第二层快照，第三层保留为冷分支
    const rolled = tree.rollbackToTurn(sessionId, 2);
    assert.equal(rolled.active_turn_id, 2);
    assert.equal(rolled.snapshot_id, t2.snapshotId);
    assert.equal(repo.requireSession(sessionId).current_state.characters.char_lin.relationship.attributes.trust, t2.state.characters.char_lin.relationship.attributes.trust);
    assert.deepEqual(tree.getActivePath(sessionId).map((t) => t.turn_id), [1, 2]);
    assert.ok(tree.getTurn(sessionId, 3), '默认回滚应保留冷分支');
    assert.equal(tree.getSwipes(sessionId, 3).length, 1);

    // 从第二层分叉出新楼层
    const t4 = settledTurn(f, 2, '换个话题', '好呀。', t2.snapshotId, t2.state);
    assert.equal(t4.turn.turn_id, 4);
    assert.deepEqual(tree.getActivePath(sessionId).map((t) => t.turn_id), [1, 2, 4]);
    assert.deepEqual(
      tree.buildHistory(sessionId).map((m) => m.content),
      ['第一层', '回复一', '第二层', '回复二', '换个话题', '好呀。'],
    );
    assert.ok(tree.getTurn(sessionId, 3));

    // 删楼模式：回滚到第一层并删除所有后代（包括 2、3、4）
    const deleted = tree.rollbackToTurn(sessionId, 1, { delete_descendants: true });
    assert.equal(deleted.active_turn_id, 1);
    assert.equal(deleted.snapshot_id, t1.snapshotId);
    assert.deepEqual(tree.getActivePath(sessionId).map((t) => t.turn_id), [1]);
    assert.equal(tree.getTurn(sessionId, 2), null);
    assert.equal(tree.getTurn(sessionId, 3), null);
    assert.equal(tree.getTurn(sessionId, 4), null);
    assert.equal(repo.getSwipesForTurn(sessionId, 2).length, 0);
    assert.equal(tree.buildHistory(sessionId).length, 2);
    assert.throws(() => tree.rollbackToTurn(sessionId, 2), /楼层不存在/);
    assert.throws(() => tree.appendTurn(sessionId, {
      parent_turn_id: 99,
      channel: 'phone',
      location_id: 'place_blue_cafe',
      target_char_ids: [],
      user_text: 'x',
    }));
    // 物理删除楼层后，turn_id 取当前最大 id + 1（被删 id 可能复用，仅删楼模式如此）
    const t5 = tree.appendTurn(sessionId, {
      parent_turn_id: 1,
      channel: 'phone',
      location_id: 'place_blue_cafe',
      target_char_ids: ['char_lin'],
      user_text: '新楼层',
    });
    assert.ok(t5.turn_id > 1);
    // appendTurn 只创建楼层，等回复分支 appendSwipe 时才移动活跃指针
    assert.ok(tree.getTurn(sessionId, t5.turn_id));
    assert.equal(tree.getActivePath(sessionId).length, 1);
  } finally {
    f.repo.close();
  }
});
