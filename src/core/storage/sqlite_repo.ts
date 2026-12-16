import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import type {
  EventLedgerEntry,
  ExtractionResult,
  GlobalSnapshot,
  JsonPatchOperation,
  SessionRecord,
  SnapshotRecord,
  SwipeBranch,
  TurnNode,
} from '../../types/schema.js';
import { applyJsonPatch, generateJsonPatch } from './json_patch.js';

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS sessions (
  session_id        TEXT PRIMARY KEY,
  world_id          TEXT NOT NULL,
  active_turn_id    INTEGER,
  active_swipe_id   TEXT,
  current_snapshot_id TEXT,
  current_state_json TEXT NOT NULL,
  updated_at        INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS turn_nodes (
  session_id           TEXT NOT NULL,
  turn_id              INTEGER NOT NULL,
  parent_turn_id       INTEGER,
  channel              TEXT NOT NULL,
  location_id          TEXT NOT NULL,
  target_char_ids_json TEXT NOT NULL,
  user_text            TEXT NOT NULL,
  is_ooc               INTEGER NOT NULL DEFAULT 0,
  active_swipe_index   INTEGER NOT NULL DEFAULT 0,
  created_at           INTEGER NOT NULL,
  PRIMARY KEY (session_id, turn_id)
);

CREATE TABLE IF NOT EXISTS swipe_branches (
  swipe_id             TEXT PRIMARY KEY,
  session_id           TEXT NOT NULL,
  turn_id              INTEGER NOT NULL,
  swipe_index          INTEGER NOT NULL,
  assistant_text       TEXT NOT NULL,
  elapsed_minutes      INTEGER NOT NULL DEFAULT 0,
  extracted_json       TEXT,
  snapshot_before_id   TEXT NOT NULL,
  snapshot_after_id    TEXT
);

CREATE TABLE IF NOT EXISTS snapshots (
  snapshot_id       TEXT PRIMARY KEY,
  session_id        TEXT NOT NULL,
  is_keyframe       INTEGER NOT NULL,
  base_snapshot_id  TEXT,
  payload_json      TEXT NOT NULL,
  created_at        INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS event_ledger (
  ledger_id         TEXT PRIMARY KEY,
  session_id        TEXT NOT NULL,
  turn_id           INTEGER NOT NULL,
  swipe_id          TEXT NOT NULL,
  character_id      TEXT NOT NULL,
  event_type        TEXT NOT NULL,
  deltas_json       TEXT NOT NULL,
  evidence_quote    TEXT,
  world_abs_minutes INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_turn_nodes_session ON turn_nodes (session_id, turn_id);
CREATE INDEX IF NOT EXISTS idx_swipe_branches_turn ON swipe_branches (session_id, turn_id, swipe_index);
CREATE INDEX IF NOT EXISTS idx_snapshots_session ON snapshots (session_id, created_at);
CREATE INDEX IF NOT EXISTS idx_event_ledger_session ON event_ledger (session_id, character_id, turn_id);
`;

/** 每 10 次提交存 1 个关键帧（其余存 JSON Patch） */
export const KEYFRAME_INTERVAL = 10;

interface SessionRow {
  session_id: string;
  world_id: string;
  active_turn_id: number | null;
  active_swipe_id: string | null;
  current_snapshot_id: string | null;
  current_state_json: string;
  updated_at: number;
}

interface TurnRow {
  session_id: string;
  turn_id: number;
  parent_turn_id: number | null;
  channel: string;
  location_id: string;
  target_char_ids_json: string;
  user_text: string;
  is_ooc: number;
  active_swipe_index: number;
  created_at: number;
}

interface SwipeRow {
  swipe_id: string;
  session_id: string;
  turn_id: number;
  swipe_index: number;
  assistant_text: string;
  elapsed_minutes: number;
  extracted_json: string | null;
  snapshot_before_id: string;
  snapshot_after_id: string | null;
}

interface SnapshotRow {
  snapshot_id: string;
  session_id: string;
  is_keyframe: number;
  base_snapshot_id: string | null;
  payload_json: string;
  created_at: number;
}

interface LedgerRow {
  ledger_id: string;
  session_id: string;
  turn_id: number;
  swipe_id: string;
  character_id: string;
  event_type: string;
  deltas_json: string;
  evidence_quote: string | null;
  world_abs_minutes: number;
}

function mapSession(row: SessionRow): SessionRecord {
  return {
    session_id: row.session_id,
    world_id: row.world_id,
    active_turn_id: row.active_turn_id,
    active_swipe_id: row.active_swipe_id,
    current_state: JSON.parse(row.current_state_json) as GlobalSnapshot,
    current_snapshot_id: row.current_snapshot_id ?? null,
    updated_at: row.updated_at,
  };
}

function mapTurn(row: TurnRow): TurnNode {
  return {
    session_id: row.session_id,
    turn_id: row.turn_id,
    parent_turn_id: row.parent_turn_id,
    channel: row.channel as TurnNode['channel'],
    location_id: row.location_id,
    target_char_ids: JSON.parse(row.target_char_ids_json) as string[],
    user_text: row.user_text,
    is_ooc: row.is_ooc === 1,
    active_swipe_index: row.active_swipe_index,
    created_at: row.created_at,
  };
}

function mapSwipe(row: SwipeRow): SwipeBranch {
  return {
    swipe_id: row.swipe_id,
    session_id: row.session_id,
    turn_id: row.turn_id,
    swipe_index: row.swipe_index,
    assistant_text: row.assistant_text,
    elapsed_minutes: row.elapsed_minutes,
    extracted: row.extracted_json ? (JSON.parse(row.extracted_json) as ExtractionResult) : null,
    snapshot_before_id: row.snapshot_before_id,
    snapshot_after_id: row.snapshot_after_id,
  };
}

function mapLedger(row: LedgerRow): EventLedgerEntry {
  return {
    ledger_id: row.ledger_id,
    session_id: row.session_id,
    turn_id: row.turn_id,
    swipe_id: row.swipe_id,
    character_id: row.character_id,
    event_type: row.event_type,
    deltas: JSON.parse(row.deltas_json) as Record<string, number>,
    evidence_quote: row.evidence_quote,
    world_abs_minutes: row.world_abs_minutes,
  };
}

/**
 * 持久化仓储（基于 Node.js 内置 SQLite：node:sqlite）。
 * 严格使用蓝图第 5 节的 5 张表：sessions / turn_nodes / swipe_branches / snapshots / event_ledger。
 * 快照策略：首张为关键帧，之后每 10 次提交一个关键帧，中间存 RFC6902 子集补丁。
 */
export class SqliteRepo {
  private readonly db: DatabaseSync;
  private inTransaction = false;

  constructor(dbPath: string) {
    this.db = new DatabaseSync(dbPath);
    if (dbPath !== ':memory:') {
      this.db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;');
    }
    this.db.exec(SCHEMA_SQL);
    // 旧库迁移：为早期版本补上 current_snapshot_id 列
    const columns = this.db.prepare('PRAGMA table_info(sessions)').all() as unknown as Array<{ name: string }>;
    if (!columns.some((c) => c.name === 'current_snapshot_id')) {
      this.db.exec('ALTER TABLE sessions ADD COLUMN current_snapshot_id TEXT');
    }
  }

  close(): void {
    this.db.close();
  }

  /** 供测试/调试：当前数据库中的业务表名 */
  listTableNames(): string[] {
    const rows = this.db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
      .all() as unknown as Array<{ name: string }>;
    return rows.map((r) => r.name);
  }

  /** 简单事务包装（BEGIN IMMEDIATE / COMMIT / ROLLBACK） */
  transaction<T>(fn: () => T): T {
    if (this.inTransaction) return fn();
    this.inTransaction = true;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      this.db.exec('COMMIT');
      return result;
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    } finally {
      this.inTransaction = false;
    }
  }

  /* ───────────────────────────── sessions ───────────────────────────── */

  createSession(record: SessionRecord): void {
    this.db
      .prepare(
        `INSERT INTO sessions (session_id, world_id, active_turn_id, active_swipe_id, current_snapshot_id, current_state_json, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        record.session_id,
        record.world_id,
        record.active_turn_id,
        record.active_swipe_id,
        record.current_snapshot_id ?? null,
        JSON.stringify(record.current_state),
        record.updated_at,
      );
  }

  getSession(sessionId: string): SessionRecord | null {
    const row = this.db.prepare('SELECT * FROM sessions WHERE session_id = ?').get(sessionId) as unknown as SessionRow | undefined;
    return row ? mapSession(row) : null;
  }

  requireSession(sessionId: string): SessionRecord {
    const session = this.getSession(sessionId);
    if (!session) throw new Error(`存档会话不存在: ${sessionId}`);
    return session;
  }

  listSessions(): SessionRecord[] {
    const rows = this.db.prepare('SELECT * FROM sessions ORDER BY updated_at DESC').all() as unknown as SessionRow[];
    return rows.map(mapSession);
  }

  updateSessionPointers(sessionId: string, activeTurnId: number | null, activeSwipeId: string | null, updatedAt = Date.now()): void {
    this.db
      .prepare('UPDATE sessions SET active_turn_id = ?, active_swipe_id = ?, updated_at = ? WHERE session_id = ?')
      .run(activeTurnId, activeSwipeId, updatedAt, sessionId);
  }

  updateSessionState(
    sessionId: string,
    state: GlobalSnapshot,
    pointers?: { active_turn_id?: number | null; active_swipe_id?: string | null },
    updatedAt = Date.now(),
    snapshotId?: string | null,
  ): void {
    const session = this.requireSession(sessionId);
    this.db
      .prepare('UPDATE sessions SET active_turn_id = ?, active_swipe_id = ?, current_snapshot_id = ?, current_state_json = ?, updated_at = ? WHERE session_id = ?')
      .run(
        pointers?.active_turn_id !== undefined ? pointers.active_turn_id : session.active_turn_id,
        pointers?.active_swipe_id !== undefined ? pointers.active_swipe_id : session.active_swipe_id,
        snapshotId !== undefined ? snapshotId : session.current_snapshot_id,
        JSON.stringify(state),
        updatedAt,
        sessionId,
      );
  }

  deleteSession(sessionId: string): void {
    this.transaction(() => {
      this.db.prepare('DELETE FROM event_ledger WHERE session_id = ?').run(sessionId);
      this.db.prepare('DELETE FROM snapshots WHERE session_id = ?').run(sessionId);
      this.db.prepare('DELETE FROM swipe_branches WHERE session_id = ?').run(sessionId);
      this.db.prepare('DELETE FROM turn_nodes WHERE session_id = ?').run(sessionId);
      this.db.prepare('DELETE FROM sessions WHERE session_id = ?').run(sessionId);
    });
  }

  /* ───────────────────────────── turn_nodes ───────────────────────────── */

  insertTurnNode(node: TurnNode): void {
    this.db
      .prepare(
        `INSERT INTO turn_nodes
         (session_id, turn_id, parent_turn_id, channel, location_id, target_char_ids_json, user_text, is_ooc, active_swipe_index, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        node.session_id,
        node.turn_id,
        node.parent_turn_id,
        node.channel,
        node.location_id,
        JSON.stringify(node.target_char_ids),
        node.user_text,
        node.is_ooc ? 1 : 0,
        node.active_swipe_index,
        node.created_at,
      );
  }

  getTurnNode(sessionId: string, turnId: number): TurnNode | null {
    const row = this.db
      .prepare('SELECT * FROM turn_nodes WHERE session_id = ? AND turn_id = ?')
      .get(sessionId, turnId) as unknown as TurnRow | undefined;
    return row ? mapTurn(row) : null;
  }

  getTurnNodes(sessionId: string): TurnNode[] {
    const rows = this.db
      .prepare('SELECT * FROM turn_nodes WHERE session_id = ? ORDER BY turn_id ASC')
      .all(sessionId) as unknown as TurnRow[];
    return rows.map(mapTurn);
  }

  getMaxTurnId(sessionId: string): number {
    const row = this.db
      .prepare('SELECT MAX(turn_id) AS max_id FROM turn_nodes WHERE session_id = ?')
      .get(sessionId) as unknown as { max_id: number | null } | undefined;
    return row?.max_id ?? 0;
  }

  updateTurnNodeActiveSwipe(sessionId: string, turnId: number, activeSwipeIndex: number): void {
    this.db
      .prepare('UPDATE turn_nodes SET active_swipe_index = ? WHERE session_id = ? AND turn_id = ?')
      .run(activeSwipeIndex, sessionId, turnId);
  }

  deleteTurnNode(sessionId: string, turnId: number): void {
    this.db.prepare('DELETE FROM swipe_branches WHERE session_id = ? AND turn_id = ?').run(sessionId, turnId);
    this.db.prepare('DELETE FROM turn_nodes WHERE session_id = ? AND turn_id = ?').run(sessionId, turnId);
  }

  /* ───────────────────────────── swipe_branches ───────────────────────────── */

  insertSwipeBranch(branch: SwipeBranch): void {
    this.db
      .prepare(
        `INSERT INTO swipe_branches
         (swipe_id, session_id, turn_id, swipe_index, assistant_text, elapsed_minutes, extracted_json, snapshot_before_id, snapshot_after_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        branch.swipe_id,
        branch.session_id,
        branch.turn_id,
        branch.swipe_index,
        branch.assistant_text,
        branch.elapsed_minutes,
        branch.extracted ? JSON.stringify(branch.extracted) : null,
        branch.snapshot_before_id,
        branch.snapshot_after_id,
      );
  }

  getSwipeBranch(swipeId: string): SwipeBranch | null {
    const row = this.db.prepare('SELECT * FROM swipe_branches WHERE swipe_id = ?').get(swipeId) as unknown as SwipeRow | undefined;
    return row ? mapSwipe(row) : null;
  }

  getSwipesForTurn(sessionId: string, turnId: number): SwipeBranch[] {
    const rows = this.db
      .prepare('SELECT * FROM swipe_branches WHERE session_id = ? AND turn_id = ? ORDER BY swipe_index ASC')
      .all(sessionId, turnId) as unknown as SwipeRow[];
    return rows.map(mapSwipe);
  }

  getMaxSwipeIndex(sessionId: string, turnId: number): number {
    const row = this.db
      .prepare('SELECT MAX(swipe_index) AS max_idx FROM swipe_branches WHERE session_id = ? AND turn_id = ?')
      .get(sessionId, turnId) as unknown as { max_idx: number | null } | undefined;
    return row?.max_idx ?? -1;
  }

  updateSwipeBranch(
    swipeId: string,
    patch: Partial<Pick<SwipeBranch, 'assistant_text' | 'elapsed_minutes' | 'extracted' | 'snapshot_after_id'>>,
  ): void {
    const current = this.getSwipeBranch(swipeId);
    if (!current) throw new Error(`回复分支不存在: ${swipeId}`);
    this.db
      .prepare(
        `UPDATE swipe_branches
         SET assistant_text = ?, elapsed_minutes = ?, extracted_json = ?, snapshot_after_id = ?
         WHERE swipe_id = ?`,
      )
      .run(
        patch.assistant_text ?? current.assistant_text,
        patch.elapsed_minutes ?? current.elapsed_minutes,
        patch.extracted !== undefined ? JSON.stringify(patch.extracted) : current.extracted ? JSON.stringify(current.extracted) : null,
        patch.snapshot_after_id !== undefined ? patch.snapshot_after_id : current.snapshot_after_id,
        swipeId,
      );
  }

  deleteSwipeBranch(swipeId: string): void {
    this.db.prepare('DELETE FROM swipe_branches WHERE swipe_id = ?').run(swipeId);
  }

  /* ───────────────────────────── snapshots ───────────────────────────── */

  insertSnapshot(record: SnapshotRecord): void {
    this.db
      .prepare(
        `INSERT INTO snapshots (snapshot_id, session_id, is_keyframe, base_snapshot_id, payload_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(
        record.snapshot_id,
        record.session_id,
        record.is_keyframe ? 1 : 0,
        record.base_snapshot_id,
        JSON.stringify(record.payload),
        record.created_at,
      );
  }

  getSnapshot(snapshotId: string): SnapshotRecord | null {
    const row = this.db.prepare('SELECT * FROM snapshots WHERE snapshot_id = ?').get(snapshotId) as unknown as SnapshotRow | undefined;
    if (!row) return null;
    return {
      snapshot_id: row.snapshot_id,
      session_id: row.session_id,
      is_keyframe: row.is_keyframe === 1,
      base_snapshot_id: row.base_snapshot_id,
      payload: JSON.parse(row.payload_json) as JsonPatchOperation[] | GlobalSnapshot,
      created_at: row.created_at,
    };
  }

  getSnapshots(sessionId: string): SnapshotRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM snapshots WHERE session_id = ? ORDER BY rowid ASC')
      .all(sessionId) as unknown as SnapshotRow[];
    return rows.map((row) => ({
      snapshot_id: row.snapshot_id,
      session_id: row.session_id,
      is_keyframe: row.is_keyframe === 1,
      base_snapshot_id: row.base_snapshot_id,
      payload: JSON.parse(row.payload_json) as JsonPatchOperation[] | GlobalSnapshot,
      created_at: row.created_at,
    }));
  }

  /** 读取快照对应的完整状态：关键帧直接返回，补丁沿 base 链回溯后应用 */
  getSnapshotState(snapshotId: string): GlobalSnapshot {
    return this.resolveSnapshotState(snapshotId, new Set<string>());
  }

  private resolveSnapshotState(snapshotId: string, visiting: Set<string>): GlobalSnapshot {
    if (visiting.has(snapshotId)) throw new Error(`快照链存在循环: ${snapshotId}`);
    visiting.add(snapshotId);
    const record = this.getSnapshot(snapshotId);
    if (!record) throw new Error(`快照不存在: ${snapshotId}`);
    if (record.is_keyframe) {
      return record.payload as GlobalSnapshot;
    }
    if (!record.base_snapshot_id) throw new Error(`补丁快照缺少 base: ${snapshotId}`);
    const baseState = this.resolveSnapshotState(record.base_snapshot_id, visiting);
    return applyJsonPatch(baseState, record.payload as JsonPatchOperation[]);
  }

  getFirstSnapshotId(sessionId: string): string | null {
    const row = this.db
      .prepare('SELECT snapshot_id FROM snapshots WHERE session_id = ? ORDER BY rowid ASC LIMIT 1')
      .get(sessionId) as unknown as { snapshot_id: string } | undefined;
    return row?.snapshot_id ?? null;
  }

  getLatestSnapshotForBase(sessionId: string): string | null {
    const row = this.db
      .prepare('SELECT snapshot_id FROM snapshots WHERE session_id = ? ORDER BY rowid DESC LIMIT 1')
      .get(sessionId) as unknown as { snapshot_id: string } | undefined;
    return row?.snapshot_id ?? null;
  }

  /**
   * 提交新状态快照，自动按关键帧策略决定存关键帧还是 JSON Patch。
   * @param baseSnapshotId 相对哪个快照计算补丁；为 null 时强制关键帧
   */
  commitSnapshot(
    sessionId: string,
    state: GlobalSnapshot,
    baseSnapshotId: string | null,
    createdAt = Date.now(),
  ): SnapshotRecord {
    let isKeyframe = true;
    let baseState: GlobalSnapshot | null = null;

    if (baseSnapshotId) {
      const base = this.getSnapshot(baseSnapshotId);
      if (base) {
        baseState = this.getSnapshotState(baseSnapshotId);
        // 统计上一个关键帧之后已有多少次提交
        const kfRow = this.db
          .prepare("SELECT rowid AS rid FROM snapshots WHERE session_id = ? AND is_keyframe = 1 ORDER BY rowid DESC LIMIT 1")
          .get(sessionId) as unknown as { rid: number } | undefined;
        if (kfRow) {
          const cntRow = this.db
            .prepare('SELECT COUNT(*) AS cnt FROM snapshots WHERE session_id = ? AND rowid > ?')
            .get(sessionId, kfRow.rid) as unknown as { cnt: number };
          // 已有 KEYFRAME_INTERVAL - 1 个补丁后，本次改为关键帧
          isKeyframe = cntRow.cnt >= KEYFRAME_INTERVAL - 1;
        }
      }
    }

    const payload: JsonPatchOperation[] | GlobalSnapshot = isKeyframe || !baseState
      ? state
      : generateJsonPatch(baseState, state);

    const record: SnapshotRecord = {
      snapshot_id: `snap_${randomUUID()}`,
      session_id: sessionId,
      is_keyframe: isKeyframe || !baseState,
      base_snapshot_id: isKeyframe || !baseState ? null : baseSnapshotId,
      payload,
      created_at: createdAt,
    };
    this.insertSnapshot(record);
    return record;
  }

  /* ───────────────────────────── event_ledger ───────────────────────────── */

  appendLedger(entry: EventLedgerEntry): void {
    this.db
      .prepare(
        `INSERT INTO event_ledger
         (ledger_id, session_id, turn_id, swipe_id, character_id, event_type, deltas_json, evidence_quote, world_abs_minutes)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        entry.ledger_id,
        entry.session_id,
        entry.turn_id,
        entry.swipe_id,
        entry.character_id,
        entry.event_type,
        JSON.stringify(entry.deltas),
        entry.evidence_quote,
        entry.world_abs_minutes,
      );
  }

  getLedger(
    sessionId: string,
    filter: { characterId?: string; turnId?: number; limit?: number } = {},
  ): EventLedgerEntry[] {
    const clauses = ['session_id = ?'];
    const params: Array<string | number> = [sessionId];
    if (filter.characterId !== undefined) {
      clauses.push('character_id = ?');
      params.push(filter.characterId);
    }
    if (filter.turnId !== undefined) {
      clauses.push('turn_id = ?');
      params.push(filter.turnId);
    }
    const limit = Math.max(1, Math.min(filter.limit ?? 500, 5000));
    const rows = this.db
      .prepare(`SELECT * FROM event_ledger WHERE ${clauses.join(' AND ')} ORDER BY rowid ASC LIMIT ?`)
      .all(...params, limit) as unknown as LedgerRow[];
    return rows.map(mapLedger);
  }
}
