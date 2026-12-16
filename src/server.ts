import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { SqliteRepo } from './core/storage/sqlite_repo.js';
import { FileAssetProvider } from './core/assets/asset_provider.js';
import { GameKernel, KernelError } from './core/kernel/kernel.js';
import { ChatTree } from './core/chat_tree/tree.js';
import {
  MockGateway,
  OpenAiCompatibleGateway,
} from './core/llm_gateway/gateway.js';
import type { KernelEvent, LlmGateway } from './types/schema.js';
import { refreshCharacterSlice } from './modules/npc_autonomy/engine.js';

const ROOT = process.env.RP_ROOT
  ? path.resolve(process.env.RP_ROOT)
  : path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const UI_DIR = path.join(ROOT, 'src', 'ui');
const DATA_DIR = path.join(ROOT, 'data');
const DB_PATH = process.env.RP_DB_PATH ?? path.join(DATA_DIR, 'rp.sqlite');
const PORT = Number(process.env.RP_PORT ?? 8787);
const HOST = process.env.RP_HOST ?? '127.0.0.1';

interface LlmInfo {
  provider: string;
  model: string | null;
  base_url?: string;
}

function createGateway(): { gateway: LlmGateway; info: LlmInfo } {
  const provider = (
    process.env.RP_LLM_PROVIDER ?? (process.env.RP_LLM_BASE_URL ? 'openai' : 'mock')
  ).toLowerCase();
  if (provider === 'openai') {
    const base_url = process.env.RP_LLM_BASE_URL ?? '';
    const model = process.env.RP_LLM_MODEL ?? '';
    if (base_url && model) {
      return {
        gateway: new OpenAiCompatibleGateway({
          base_url,
          api_key: process.env.RP_LLM_API_KEY,
          model,
          extraction_model: process.env.RP_LLM_EXTRACTION_MODEL || undefined,
          timeout_ms: Number(process.env.RP_LLM_TIMEOUT_MS ?? 180000),
        }),
        info: { provider: 'openai', model, base_url },
      };
    }
    console.warn('[rp] RP_LLM_PROVIDER=openai 但缺少 RP_LLM_BASE_URL / RP_LLM_MODEL，已回退到离线 MockGateway');
  }
  const delay = Number(process.env.RP_MOCK_DELAY_MS ?? 20);
  return {
    gateway: new MockGateway({ chunkDelayMs: Number.isFinite(delay) && delay > 0 ? delay : 0 }),
    info: { provider: 'mock', model: 'mock-rp-v1' },
  };
}

function statusForError(err: unknown): number {
  if (err instanceof KernelError) return 400;
  const msg = err instanceof Error ? err.message : String(err);
  if (/不存在|找不到|无法读取/.test(msg)) return 404;
  if (/不能为空|不合法|缺少|非法/.test(msg)) return 400;
  return 500;
}

function sendJson(res: http.ServerResponse, status: number, payload: unknown): void {
  if (res.writableEnded) return;
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store',
  });
  res.end(body);
}

function jsonError(err: unknown): { error: string; code?: string } {
  if (err instanceof KernelError) return { error: err.message, code: err.code };
  return { error: err instanceof Error ? err.message : String(err) };
}

async function readJsonBody<T>(req: http.IncomingMessage): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let raw = '';
    let size = 0;
    req.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > 1_000_000) {
        reject(new Error('请求体过大'));
        req.destroy();
        return;
      }
      raw += chunk.toString('utf8');
    });
    req.on('end', () => {
      if (!raw.trim()) {
        resolve({} as T);
        return;
      }
      try {
        resolve(JSON.parse(raw) as T);
      } catch {
        reject(new Error('请求体不是合法 JSON'));
      }
    });
    req.on('error', reject);
  });
}

const CONTENT_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

const STATIC_FILES: Record<string, string> = {
  '/': 'index.html',
  '/index.html': 'index.html',
  '/app.js': 'app.js',
  '/style.css': 'style.css',
};

function serveStatic(req: http.IncomingMessage, res: http.ServerResponse, pathname: string): void {
  const rel = STATIC_FILES[pathname];
  if (!rel) {
    sendJson(res, 404, { error: 'Not found' });
    return;
  }
  const filePath = path.join(UI_DIR, rel);
  let content: Buffer;
  try {
    content = fs.readFileSync(filePath);
  } catch {
    sendJson(res, 404, { error: `静态文件不存在: ${rel}` });
    return;
  }
  res.writeHead(200, {
    'content-type': CONTENT_TYPES[path.extname(rel)] ?? 'application/octet-stream',
    'content-length': content.length,
    'cache-control': 'no-cache',
  });
  if (req.method === 'HEAD') res.end();
  else res.end(content);
}

function cloneJson<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

async function writeNdjsonReply(
  res: http.ServerResponse,
  meta: Record<string, unknown>,
  stream: AsyncIterable<string>,
  completion: Promise<{ swipe_id: string; assistant_text: string }>,
  settlement: Promise<{
    status: string;
    elapsed_minutes: number;
    snapshot_after_id: string | null;
    error?: string;
  }>,
): Promise<void> {
  res.writeHead(200, {
    'content-type': 'application/x-ndjson; charset=utf-8',
    'cache-control': 'no-store',
    'x-accel-buffering': 'no',
    connection: 'keep-alive',
  });
  const write = (event: Record<string, unknown>): void => {
    if (!res.writableEnded) res.write(`${JSON.stringify(event)}\n`);
  };
  write({ type: 'meta', ...meta });
  try {
    for await (const chunk of stream) {
      write({ type: 'delta', text: chunk });
    }
    const comp = await completion;
    write({ type: 'completion', swipe_id: comp.swipe_id, assistant_text: comp.assistant_text });
    const settle = await settlement;
    write({
      type: 'settlement',
      status: settle.status,
      elapsed_minutes: settle.elapsed_minutes,
      snapshot_after_id: settle.snapshot_after_id,
      error: settle.error ?? null,
    });
    write({ type: 'done', status: settle.status });
  } catch (err) {
    write({ type: 'error', error: err instanceof Error ? err.message : String(err) });
  } finally {
    res.end();
  }
}

async function main(): Promise<void> {
  fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });
  const repo = new SqliteRepo(DB_PATH);
  const assets = new FileAssetProvider(path.join(DATA_DIR, 'worlds'), path.join(DATA_DIR, 'cards'));
  const { gateway, info: llmInfo } = createGateway();
  const tree = new ChatTree(repo);

  const sseClients = new Set<http.ServerResponse>();
  const broadcast = (event: KernelEvent): void => {
    const data = `data: ${JSON.stringify(event)}\n\n`;
    for (const client of [...sseClients]) {
      try {
        client.write(data);
      } catch {
        sseClients.delete(client);
      }
    }
  };
  const heartbeat = setInterval(() => {
    for (const client of [...sseClients]) {
      try {
        client.write(': ping\n\n');
      } catch {
        sseClients.delete(client);
      }
    }
  }, 25000);
  heartbeat.unref?.();

  const kernel = new GameKernel({
    repo,
    assets,
    gateway,
    listeners: [broadcast],
  });

  async function handleApi(req: http.IncomingMessage, res: http.ServerResponse, url: URL): Promise<void> {
    const method = req.method ?? 'GET';
    const pathname = url.pathname;

    // ---- SSE 事件流 ----
    if (pathname === '/api/events' && method === 'GET') {
      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache',
        connection: 'keep-alive',
        'x-accel-buffering': 'no',
      });
      res.write(': connected\n\n');
      sseClients.add(res);
      req.on('close', () => {
        sseClients.delete(res);
      });
      return;
    }

    if (pathname === '/api/health' && method === 'GET') {
      sendJson(res, 200, { ok: true, llm: llmInfo, time: Date.now() });
      return;
    }

    if (pathname === '/api/catalog' && method === 'GET') {
      const worlds = assets.listWorlds().map((w) => ({
        ...w,
        cards: assets.listPlayableCards(w.world_id),
      }));
      sendJson(res, 200, { worlds, llm: llmInfo });
      return;
    }

    if (pathname === '/api/sessions' && method === 'GET') {
      const sessions = repo.listSessions().map((s) => ({
        session_id: s.session_id,
        world_id: s.world_id,
        updated_at: s.updated_at,
        day: s.current_state.world.day,
        time_minutes: s.current_state.world.time_minutes,
        weekday: s.current_state.world.weekday,
        location_id: s.current_state.world.player_location_id,
        character_ids: Object.keys(s.current_state.characters),
        turn_count: repo.getTurnNodes(s.session_id).length,
      }));
      sendJson(res, 200, { sessions });
      return;
    }

    if (pathname === '/api/sessions' && method === 'POST') {
      const body = await readJsonBody<{ worldId?: string; world_id?: string; charIds?: string[]; character_ids?: string[] }>(req);
      const worldId = body.worldId ?? body.world_id;
      const charIds = body.charIds ?? body.character_ids ?? [];
      if (!worldId) throw new KernelError('缺少 worldId', 'BAD_REQUEST');
      if (!Array.isArray(charIds) || charIds.length === 0) throw new KernelError('至少需要选择一个角色', 'NO_CHARACTERS');
      const created = kernel.createSession(worldId, charIds);
      sendJson(res, 201, { session_id: created.session_id, snapshot_id: created.snapshot_id });
      return;
    }

    const sessionMatch = pathname.match(/^\/api\/session\/([^/]+)(\/.*)?$/);
    if (!sessionMatch) {
      sendJson(res, 404, { error: `未知接口: ${method} ${pathname}` });
      return;
    }
    const sessionId = decodeURIComponent(sessionMatch[1]);
    const rest = sessionMatch[2] ?? '';

    if (rest === '' && method === 'DELETE') {
      repo.deleteSession(sessionId);
      sendJson(res, 200, { ok: true });
      return;
    }

    if (rest === '/dashboard' && method === 'GET') {
      sendJson(res, 200, kernel.getDashboardState(sessionId));
      return;
    }

    if (rest === '/chat' && method === 'GET') {
      const session = repo.requireSession(sessionId);
      const activePath = tree.getActivePath(sessionId);
      const messages = activePath.map((turn) => ({
        turn_id: turn.turn_id,
        parent_turn_id: turn.parent_turn_id,
        channel: turn.channel,
        location_id: turn.location_id,
        target_char_ids: turn.target_char_ids,
        user_text: turn.user_text,
        is_ooc: turn.is_ooc,
        active_swipe_index: turn.active_swipe_index,
        created_at: turn.created_at,
        swipes: repo.getSwipesForTurn(sessionId, turn.turn_id).map((s) => ({
          swipe_id: s.swipe_id,
          swipe_index: s.swipe_index,
          assistant_text: s.assistant_text,
          elapsed_minutes: s.elapsed_minutes,
          snapshot_after_id: s.snapshot_after_id,
        })),
      }));
      sendJson(res, 200, {
        session_id: sessionId,
        active_turn_id: session.active_turn_id,
        active_swipe_id: session.active_swipe_id,
        pending_settlements: kernel.getPendingCount(sessionId),
        messages,
      });
      return;
    }

    if (rest === '/map' && method === 'GET') {
      const state = cloneJson(kernel.getCurrentSnapshotState(sessionId));
      const worldId = state.world.world_id;
      const loaded = assets.loadAssets(worldId, Object.keys(state.characters).sort());
      for (const charState of Object.values(state.characters)) {
        const card = loaded.cards[charState.character_id];
        if (card) refreshCharacterSlice(state.world, charState, card, loaded.map);
      }
      const map = loaded.map;
      const districts = loaded.world.districts.map((d) => ({
        id: d.id,
        name: d.name,
        description: d.description ?? '',
        places: loaded.world.places
          .filter((p) => p.district_id === d.id)
          .map((p) => {
            const walk = map.findRoute(state.world.player_location_id, p.id, 'walk');
            const transit = map.findRoute(state.world.player_location_id, p.id, 'transit');
            const enter = map.canEnter(p.id, state.world, state.characters);
            return {
              id: p.id,
              name: p.name,
              description: p.description,
              atmosphere: p.atmosphere ?? '',
              privacy: p.privacy,
              open: map.isPlaceOpen(p, state.world.time_minutes),
              open_hours_label: map.openHoursLabel(p.id),
              allowed: enter.allowed,
              reason: enter.reason ?? null,
              walk_minutes: walk.found ? walk.minutes : null,
              transit_minutes: transit.found ? transit.minutes : null,
              zones: (p.zones ?? []).map((z) => {
                const zEnter = map.canEnter(z.id, state.world, state.characters);
                return {
                  id: z.id,
                  name: z.name,
                  description: z.description ?? '',
                  allowed: zEnter.allowed,
                  reason: zEnter.reason ?? null,
                };
              }),
            };
          }),
      }));
      const characters = Object.values(state.characters).map((cs) => {
        const locationId = cs.activity_slice?.location_id ?? cs.location_id ?? '';
        return {
          character_id: cs.character_id,
          name: loaded.cards[cs.character_id]?.name ?? cs.character_id,
          location_id: locationId,
          location_name: map.getName(locationId),
          availability: cs.activity_slice?.availability ?? cs.availability,
          activity: cs.activity_slice?.activity ?? '',
        };
      });
      sendJson(res, 200, {
        session_id: sessionId,
        world: { id: loaded.world.world_id, name: loaded.world.name, description: loaded.world.description ?? '' },
        world_state: state.world,
        player_location_id: state.world.player_location_id,
        districts,
        characters,
      });
      return;
    }

    if (rest === '/debug' && method === 'GET') {
      const session = repo.requireSession(sessionId);
      const state = kernel.getCurrentSnapshotState(sessionId);
      const turns = repo.getTurnNodes(sessionId);
      const swipes: Record<string, unknown> = {};
      for (const turn of turns) swipes[String(turn.turn_id)] = repo.getSwipesForTurn(sessionId, turn.turn_id);
      const snapshots = repo.getSnapshots(sessionId).map((s) => ({
        snapshot_id: s.snapshot_id,
        is_keyframe: s.is_keyframe,
        base_snapshot_id: s.base_snapshot_id,
        created_at: s.created_at,
        payload_size: JSON.stringify(s.payload).length,
      }));
      const prompt = session.active_swipe_id ? kernel.getPromptDebug(session.active_swipe_id) : null;
      sendJson(res, 200, {
        session_id: sessionId,
        world_id: session.world_id,
        current_snapshot_id: session.current_snapshot_id,
        active_turn_id: session.active_turn_id,
        active_swipe_id: session.active_swipe_id,
        pending_settlements: kernel.getPendingCount(sessionId),
        world: state.world,
        player: state.player,
        characters: state.characters,
        memories: state.memories,
        promises: state.promises,
        world_flags: state.world_flags,
        last_lore_keys: state.last_lore_keys,
        turns,
        swipes,
        ledger: repo.getLedger(sessionId, { limit: 500 }),
        snapshots,
        prompt,
        prompt_swipe_id: session.active_swipe_id,
      });
      return;
    }

    const characterMatch = rest.match(/^\/character\/([^/]+)$/);
    if (characterMatch && method === 'GET') {
      const charId = decodeURIComponent(characterMatch[1]);
      sendJson(res, 200, kernel.inspectCharacter(sessionId, charId));
      return;
    }

    if (rest === '/move' && method === 'POST') {
      const body = await readJsonBody<{ location_id?: string; locationId?: string; mode?: string }>(req);
      const target = body.location_id ?? body.locationId;
      if (!target) throw new KernelError('缺少 location_id', 'BAD_REQUEST');
      const mode = body.mode === 'transit' ? 'transit' : 'walk';
      sendJson(res, 200, kernel.movePlayer(sessionId, target, mode));
      return;
    }

    if (rest === '/advance' && method === 'POST') {
      const body = await readJsonBody<{ minutes?: number; preset?: string }>(req);
      if (typeof body.preset === 'string' && body.preset.length > 0) {
        sendJson(res, 200, kernel.advanceTime(sessionId, body.preset as never));
      } else if (typeof body.minutes === 'number') {
        sendJson(res, 200, kernel.advanceTime(sessionId, body.minutes));
      } else {
        throw new KernelError('需要 minutes 或 preset', 'BAD_REQUEST');
      }
      return;
    }

    if (rest === '/message' && method === 'POST') {
      const body = await readJsonBody<{ text?: string; channel?: string; target_character_ids?: string[] }>(req);
      const channel = body.channel === 'phone' ? 'phone' : 'face_to_face';
      const result = await kernel.sendMessage(sessionId, {
        text: body.text ?? '',
        channel,
        target_character_ids: Array.isArray(body.target_character_ids) ? body.target_character_ids : undefined,
      });
      const { stream, completion, settlement, ...meta } = result;
      await writeNdjsonReply(res, meta as unknown as Record<string, unknown>, stream, completion, settlement);
      return;
    }

    const swipeMatch = rest.match(/^\/turn\/(\d+)\/swipe$/);
    if (swipeMatch && method === 'POST') {
      const turnId = Number(swipeMatch[1]);
      const result = await kernel.swipeReply(sessionId, turnId);
      const { stream, completion, settlement, ...meta } = result;
      await writeNdjsonReply(res, meta as unknown as Record<string, unknown>, stream, completion, settlement);
      return;
    }

    const switchMatch = rest.match(/^\/turn\/(\d+)\/switch$/);
    if (switchMatch && method === 'POST') {
      const turnId = Number(switchMatch[1]);
      const body = await readJsonBody<{ index?: number; swipe_index?: number }>(req);
      const index = body.index ?? body.swipe_index;
      if (typeof index !== 'number') throw new KernelError('缺少 index', 'BAD_REQUEST');
      sendJson(res, 200, kernel.switchSwipe(sessionId, turnId, index));
      return;
    }

    if (rest === '/rollback' && method === 'POST') {
      const body = await readJsonBody<{ turn_id?: number; turnId?: number; delete_descendants?: boolean; deleteDescendants?: boolean }>(req);
      const turnId = body.turn_id ?? body.turnId;
      if (typeof turnId !== 'number') throw new KernelError('缺少 turn_id', 'BAD_REQUEST');
      const result = kernel.rollbackToTurn(sessionId, turnId, {
        delete_descendants: body.delete_descendants ?? body.deleteDescendants ?? false,
      });
      sendJson(res, 200, result);
      return;
    }

    sendJson(res, 404, { error: `未知接口: ${method} ${pathname}` });
  }

  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`);
    const method = req.method ?? 'GET';
    if (url.pathname.startsWith('/api/')) {
      void handleApi(req, res, url).catch((err: unknown) => {
        if (!res.headersSent) {
          sendJson(res, statusForError(err), jsonError(err));
        } else {
          try {
            res.end();
          } catch {
            // ignore
          }
        }
      });
      return;
    }
    if (method === 'GET' || method === 'HEAD') {
      serveStatic(req, res, url.pathname);
      return;
    }
    sendJson(res, 405, { error: 'Method Not Allowed' });
  });

  await new Promise<void>((resolve) => {
    server.listen(PORT, HOST, () => resolve());
  });
  console.log(`[rp] 潮汐湾 RP 世界已启动: http://${HOST}:${PORT}`);
  console.log(`[rp] SQLite: ${DB_PATH}`);
  console.log(`[rp] LLM: ${llmInfo.provider}${llmInfo.model ? ` (${llmInfo.model})` : ''}`);
  if (llmInfo.provider === 'mock') {
    console.log('[rp] 当前为离线 MockGateway 演示模式；设置 RP_LLM_PROVIDER=openai、RP_LLM_BASE_URL、RP_LLM_API_KEY、RP_LLM_MODEL 可使用真实模型。');
  }

  const shutdown = (): void => {
    console.log('\n[rp] 正在关闭…');
    clearInterval(heartbeat);
    for (const client of sseClients) {
      try {
        client.end();
      } catch {
        // ignore
      }
    }
    server.close(() => {
      try {
        repo.close();
      } catch {
        // ignore
      }
      process.exit(0);
    });
    setTimeout(() => process.exit(0), 1500).unref();
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

main().catch((err) => {
  console.error('[rp] 启动失败:', err);
  process.exit(1);
});
