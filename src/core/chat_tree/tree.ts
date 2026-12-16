import { randomUUID } from 'node:crypto';
import type {
  Channel,
  ChatMessage,
  ExtractionResult,
  RollbackResult,
  SwipeBranch,
  SwitchSwipeResult,
  TurnNode,
} from '../../types/schema.js';
import type { SqliteRepo } from '../storage/sqlite_repo.js';

export interface AppendTurnInput {
  parent_turn_id?: number | null;
  channel: Channel;
  location_id: string;
  target_char_ids: string[];
  user_text: string;
  is_ooc?: boolean;
  created_at?: number;
}

export interface AppendSwipeInput {
  swipe_id?: string;
  swipe_index?: number;
  assistant_text: string;
  elapsed_minutes?: number;
  extracted?: ExtractionResult | null;
  snapshot_before_id: string;
  snapshot_after_id?: string | null;
}

export interface RollbackOptions {
  /** true = 删楼：连同目标楼层的所有后代分支一并删除；默认 false 仅移动活跃指针（保留冷分支） */
  delete_descendants?: boolean;
}

/**
 * 对话树：TurnNode 构成树，每个节点下挂 SwipeBranch 回复分支。
 * 所有“切换分支/回滚”都通过恢复对应 Swipe 的 snapshot_after 完成。
 */
export class ChatTree {
  constructor(private readonly repo: SqliteRepo) {}

  getTurn(sessionId: string, turnId: number): TurnNode | null {
    return this.repo.getTurnNode(sessionId, turnId);
  }

  requireTurn(sessionId: string, turnId: number): TurnNode {
    const turn = this.repo.getTurnNode(sessionId, turnId);
    if (!turn) throw new Error(`楼层不存在: ${sessionId}#${turnId}`);
    return turn;
  }

  getSwipes(sessionId: string, turnId: number): SwipeBranch[] {
    return this.repo.getSwipesForTurn(sessionId, turnId);
  }

  /** 当前活跃路径（根 → 活跃叶子） */
  getActivePath(sessionId: string): TurnNode[] {
    const session = this.repo.requireSession(sessionId);
    if (session.active_turn_id === null) return [];
    const byId = new Map<number, TurnNode>();
    for (const t of this.repo.getTurnNodes(sessionId)) byId.set(t.turn_id, t);
    const out: TurnNode[] = [];
    const seen = new Set<number>();
    let cur: number | null = session.active_turn_id;
    while (cur !== null) {
      if (seen.has(cur)) throw new Error('对话树存在环');
      seen.add(cur);
      const node = byId.get(cur);
      if (!node) break;
      out.push(node);
      cur = node.parent_turn_id;
    }
    return out.reverse();
  }

  nextTurnId(sessionId: string): number {
    return this.repo.getMaxTurnId(sessionId) + 1;
  }

  /** 追加一个楼层（玩家输入），返回带 turn_id 的节点；不移动活跃指针，appendSwipe 时才移动 */
  appendTurn(sessionId: string, input: AppendTurnInput): TurnNode {
    const parentTurnId = input.parent_turn_id ?? null;
    if (parentTurnId !== null) {
      const parent = this.repo.getTurnNode(sessionId, parentTurnId);
      if (!parent) throw new Error(`父楼层不存在: ${parentTurnId}`);
    }
    const turn: TurnNode = {
      session_id: sessionId,
      turn_id: this.nextTurnId(sessionId),
      parent_turn_id: parentTurnId,
      channel: input.channel,
      location_id: input.location_id,
      target_char_ids: [...input.target_char_ids],
      user_text: input.user_text,
      is_ooc: input.is_ooc ?? false,
      active_swipe_index: 0,
      created_at: input.created_at ?? Date.now(),
    };
    this.repo.insertTurnNode(turn);
    return turn;
  }

  /**
   * 追加回复分支并把它设为当前活跃分支（楼层 active_swipe_index 与 session 活跃指针同步更新）。
   * 注意：此时 snapshot_after 可能尚未生成（异步结算中），当前快照会回退到 snapshot_before。
   */
  appendSwipe(sessionId: string, turnId: number, input: AppendSwipeInput): SwipeBranch {
    const turn = this.requireTurn(sessionId, turnId);
    const existing = this.repo.getSwipesForTurn(sessionId, turnId);
    const swipeIndex = input.swipe_index ?? (existing.length ? Math.max(...existing.map((s) => s.swipe_index)) + 1 : 0);
    if (existing.some((s) => s.swipe_index === swipeIndex)) {
      throw new Error(`楼层 ${turnId} 已存在 swipe_index=${swipeIndex}`);
    }
    const branch: SwipeBranch = {
      swipe_id: input.swipe_id ?? `swipe_${randomUUID()}`,
      session_id: sessionId,
      turn_id: turnId,
      swipe_index: swipeIndex,
      assistant_text: input.assistant_text,
      elapsed_minutes: input.elapsed_minutes ?? 0,
      extracted: input.extracted ?? null,
      snapshot_before_id: input.snapshot_before_id,
      snapshot_after_id: input.snapshot_after_id ?? null,
    };
    this.repo.insertSwipeBranch(branch);
    this.repo.updateTurnNodeActiveSwipe(sessionId, turn.turn_id, swipeIndex);
    this.repo.updateSessionPointers(sessionId, turn.turn_id, branch.swipe_id);
    return branch;
  }

  /** 当前分支所对应的快照 id：优先活跃 Swipe 的 after，否则 before；再退化到最近有记录的祖先/首张快照 */
  getCurrentSnapshotId(sessionId: string): string | null {
    const session = this.repo.requireSession(sessionId);
    if (session.current_snapshot_id) return session.current_snapshot_id;
    let cur: number | null = session.active_turn_id;
    const byId = new Map<number, TurnNode>();
    for (const t of this.repo.getTurnNodes(sessionId)) byId.set(t.turn_id, t);
    while (cur !== null) {
      const turn = byId.get(cur);
      if (!turn) break;
      const swipes = this.repo.getSwipesForTurn(sessionId, turn.turn_id);
      const activeSwipe =
        swipes.find((s) => s.swipe_index === turn.active_swipe_index) ??
        swipes.find((s) => s.swipe_id === session.active_swipe_id) ??
        swipes[swipes.length - 1];
      if (activeSwipe) {
        return activeSwipe.snapshot_after_id ?? activeSwipe.snapshot_before_id;
      }
      cur = turn.parent_turn_id;
    }
    return this.repo.getFirstSnapshotId(sessionId);
  }

  /** 切换 swipe：恢复目标分支的 snapshot_after 为当前全局状态 */
  switchSwipe(sessionId: string, turnId: number, swipeIndex: number): SwitchSwipeResult {
    const turn = this.requireTurn(sessionId, turnId);
    const swipes = this.repo.getSwipesForTurn(sessionId, turnId);
    const target = swipes.find((s) => s.swipe_index === swipeIndex);
    if (!target) throw new Error(`楼层 ${turnId} 不存在 swipe_index=${swipeIndex}`);
    if (!target.snapshot_after_id) throw new Error('该回复分支尚未结算完成，暂时无法切换');
    const state = this.repo.getSnapshotState(target.snapshot_after_id);
    this.repo.transaction(() => {
      this.repo.updateTurnNodeActiveSwipe(sessionId, turnId, swipeIndex);
      this.repo.updateSessionState(sessionId, state, {
        active_turn_id: turn.turn_id,
        active_swipe_id: target.swipe_id,
      }, Date.now(), target.snapshot_after_id);
    });
    return {
      turn_id: turnId,
      swipe_index: swipeIndex,
      swipe_id: target.swipe_id,
      snapshot_id: target.snapshot_after_id,
      world: state.world,
    };
  }

  /**
   * 回滚到目标楼层：恢复该楼层当前活跃分支的 snapshot_after，并把活跃指针指向该楼层。
   * 后续楼层默认保留为冷分支（从历史分叉）；delete_descendants=true 时视为删楼，一并删除。
   */
  rollbackToTurn(sessionId: string, turnId: number, options: RollbackOptions = {}): RollbackResult {
    const turn = this.requireTurn(sessionId, turnId);
    const swipes = this.repo.getSwipesForTurn(sessionId, turnId);
    const activeSwipe =
      swipes.find((s) => s.swipe_index === turn.active_swipe_index) ?? swipes[swipes.length - 1];
    if (!activeSwipe) throw new Error(`楼层 ${turnId} 还没有回复分支，无法回滚`);
    if (!activeSwipe.snapshot_after_id) throw new Error('目标楼层的回复尚未结算完成，无法回滚');
    const state = this.repo.getSnapshotState(activeSwipe.snapshot_after_id);

    const deleted: number[] = [];
    this.repo.transaction(() => {
      if (options.delete_descendants) {
        const all = this.repo.getTurnNodes(sessionId);
        const children = new Map<number, number[]>();
        for (const t of all) {
          if (t.parent_turn_id !== null) {
            const arr = children.get(t.parent_turn_id) ?? [];
            arr.push(t.turn_id);
            children.set(t.parent_turn_id, arr);
          }
        }
        const stack = [...(children.get(turnId) ?? [])];
        const seen = new Set<number>();
        while (stack.length > 0) {
          const id = stack.pop()!;
          if (seen.has(id)) continue;
          seen.add(id);
          deleted.push(id);
          for (const child of children.get(id) ?? []) stack.push(child);
        }
        // 先删后代，再更新指针
        for (const id of deleted) this.repo.deleteTurnNode(sessionId, id);
      }
      this.repo.updateTurnNodeActiveSwipe(sessionId, turnId, activeSwipe.swipe_index);
      this.repo.updateSessionState(sessionId, state, {
        active_turn_id: turn.turn_id,
        active_swipe_id: activeSwipe.swipe_id,
      }, Date.now(), activeSwipe.snapshot_after_id);
    });

    return {
      active_turn_id: turnId,
      active_swipe_id: activeSwipe.swipe_id,
      snapshot_id: activeSwipe.snapshot_after_id,
      snapshot: state,
    };
  }

  /**
   * 沿活跃路径回溯的真实对话历史：每层一条 user + 当前活跃 Swipe 的 assistant（空文本跳过）。
   */
  buildHistory(sessionId: string): ChatMessage[] {
    const path = this.getActivePath(sessionId);
    const messages: ChatMessage[] = [];
    for (const turn of path) {
      messages.push({ role: 'user', content: turn.user_text });
      const swipes = this.repo.getSwipesForTurn(sessionId, turn.turn_id);
      const activeSwipe = swipes.find((s) => s.swipe_index === turn.active_swipe_index) ?? swipes[swipes.length - 1];
      const text = activeSwipe?.assistant_text ?? '';
      if (text.trim().length > 0) {
        messages.push({ role: 'assistant', content: text });
      }
    }
    return messages;
  }
}
