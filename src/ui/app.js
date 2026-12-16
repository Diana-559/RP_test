'use strict';

/* ══════════════════════════════ 常量 ══════════════════════════════ */

const WEEKDAYS = { mon: '周一', tue: '周二', wed: '周三', thu: '周四', fri: '周五', sat: '周六', sun: '周日' };
const PERIODS = { late_night: '深夜', early_morning: '清晨', morning: '上午', afternoon: '下午', evening: '傍晚', night: '夜晚' };
const WEATHERS = { sunny: '晴', cloudy: '多云', rainy: '雨', stormy: '暴风雨', foggy: '雾' };
const AVAIL = { available: '在线', busy: '忙碌', sleeping: '睡眠中', away: '不在' };
const AVAIL_FACE = { available: '有空', busy: '忙碌', sleeping: '睡着', away: '不在' };
const STAGES = {
  stranger: '陌生人',
  acquaintance: '初识',
  familiar: '熟人',
  friend: '朋友',
  close_friend: '亲密朋友',
  ambiguous: '暧昧',
  lover: '恋人',
  deep_intimacy: '深度亲密',
};
const ATTRIBUTES = {
  affection: '好感',
  trust: '信任',
  attachment: '依赖',
  desire: '欲望/吸引',
  respect: '尊重',
  security: '安全感',
  familiarity: '熟悉度',
  possessiveness: '占有欲',
};
const EMOTIONS = {
  calm: '平静',
  happy: '开心',
  shy: '害羞',
  angry: '生气',
  disappointed: '失望',
  anxious: '焦虑',
  jealous: '嫉妒',
  excited: '兴奋',
  sad: '难过',
  hurt: '受伤',
  moved: '感动',
  embarrassed: '尴尬',
  lonely: '孤独',
  conflicted: '纠结',
};
const PRIVACY = { public: '公共', semi_private: '半私密', private: '私密' };
const SLOT_LABELS = {
  system_rules: '系统规则',
  persona: '角色人设',
  world_slice: '世界切片',
  relationship: '关系与情绪',
  promises: '承诺与秘密',
  memories: '记忆',
  lorebook: '世界书',
  history: '对话历史',
};
const SOURCE_LABELS = {
  schedule_override: '约定覆盖',
  fixed_routine: '固定作息',
  random_activity: '随机行动',
  fallback_home: '保底休息',
};

/* ══════════════════════════════ 状态与工具 ══════════════════════════════ */

const state = {
  catalog: null,
  currentWorldId: null,
  sessionId: null,
  dashboard: null,
  chat: null,
  map: null,
  debug: null,
  channel: 'face_to_face',
  targetId: null,
  activeTab: 'map',
  busy: false,
  busyLabel: '',
  refreshTimer: null,
  toastTimer: null,
  eventSource: null,
};

function $(selector) {
  return document.querySelector(selector);
}

function esc(value) {
  return String(value ?? '').replace(/[&<>"']/g, (ch) => {
    switch (ch) {
      case '&':
        return '&amp;';
      case '<':
        return '&lt;';
      case '>':
        return '&gt;';
      case '"':
        return '&quot;';
      default:
        return '&#39;';
    }
  });
}

function formatTime(minutes) {
  const m = ((Math.round(Number(minutes) || 0) % 1440) + 1440) % 1440;
  return `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
}

function formatAbs(abs) {
  const value = Math.round(Number(abs) || 0);
  const day = Math.floor(value / 1440) + 1;
  const time = ((value % 1440) + 1440) % 1440;
  return `第 ${day} 天 ${formatTime(time)}`;
}

function toast(message, isError = false) {
  const el = $('#toast');
  if (!el) return;
  el.textContent = message;
  el.classList.toggle('error', isError);
  el.classList.remove('hidden');
  clearTimeout(state.toastTimer);
  state.toastTimer = setTimeout(() => el.classList.add('hidden'), isError ? 5200 : 3400);
}

function isSessionMissing(err) {
  return /存档会话不存在|会话不存在/.test(err && err.message ? err.message : String(err ?? ''));
}

async function api(url, options = {}) {
  const init = { ...options };
  if (init.body !== undefined) {
    init.headers = { 'content-type': 'application/json', ...(init.headers || {}) };
  }
  const res = await fetch(url, init);
  const text = await res.text();
  let data = {};
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      data = { error: text };
    }
  }
  if (!res.ok) {
    throw new Error(data.error || `请求失败（HTTP ${res.status}）`);
  }
  return data;
}

/** 读取后端 NDJSON 流式响应（meta / delta / completion / settlement / done / error） */
async function postStream(url, payload, onEvent) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
  });
  if (!res.ok) {
    const text = await res.text();
    let message = `请求失败（HTTP ${res.status}）`;
    try {
      const parsed = JSON.parse(text);
      if (parsed.error) message = parsed.error;
    } catch {
      if (text) message = text;
    }
    throw new Error(message);
  }
  if (!res.body) throw new Error('浏览器不支持流式响应');
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let index = buffer.indexOf('\n');
    while (index >= 0) {
      const line = buffer.slice(0, index).trim();
      buffer = buffer.slice(index + 1);
      if (line) {
        try {
          onEvent(JSON.parse(line));
        } catch {
          // 忽略无法解析的行
        }
      }
      index = buffer.indexOf('\n');
    }
  }
  buffer += decoder.decode();
  const tail = buffer.trim();
  if (tail) {
    try {
      onEvent(JSON.parse(tail));
    } catch {
      // ignore
    }
  }
}

/* ══════════════════════════════ 忙碌状态 ══════════════════════════════ */

function updatePendingBadge() {
  const badge = $('#pending-badge');
  if (!badge) return;
  const count = state.dashboard?.pending_settlements ?? 0;
  const show = state.busy || count > 0;
  badge.classList.toggle('hidden', !show);
  badge.textContent = state.busy ? state.busyLabel || '处理中…' : `结算中…(${count})`;
}

function setBusy(busy, label = '处理中…') {
  state.busy = busy;
  state.busyLabel = busy ? label : '';
  document.body.classList.toggle('is-busy', busy);
  updatePendingBadge();
  if (!busy) {
    renderTargets();
    updateSendButton();
  }
}

async function withBusy(label, fn) {
  if (state.busy) return;
  setBusy(true, label);
  try {
    await fn();
  } catch (err) {
    if (isSessionMissing(err)) {
      leaveToStart(true);
      toast('存档已不存在，已返回开始界面', true);
      return;
    }
    toast(err && err.message ? err.message : '操作失败', true);
  } finally {
    setBusy(false);
  }
}

/* ══════════════════════════════ 开始界面 ══════════════════════════════ */

function showStart() {
  $('#start-view').classList.remove('hidden');
  $('#game-view').classList.add('hidden');
}

function showGame() {
  $('#start-view').classList.add('hidden');
  $('#game-view').classList.remove('hidden');
}

function renderCatalog() {
  const worlds = state.catalog?.worlds ?? [];
  const select = $('#world-select');
  if (!select) return;
  select.innerHTML = worlds.map((w) => `<option value="${esc(w.world_id)}">${esc(w.name)}</option>`).join('');
  if (!state.currentWorldId || !worlds.some((w) => w.world_id === state.currentWorldId)) {
    state.currentWorldId = worlds[0]?.world_id ?? null;
  }
  if (state.currentWorldId) select.value = state.currentWorldId;
  renderWorldCards();
  const badge = $('#llm-badge');
  const llm = state.catalog?.llm;
  if (badge && llm) {
    badge.className = `llm-badge ${llm.provider === 'openai' ? 'openai' : 'mock'}`;
    badge.textContent =
      llm.provider === 'openai'
        ? `已接入模型：${llm.model ?? 'OpenAI 兼容接口'}`
        : '离线演示模式：MockGateway（固定示例回复 + 关键词抽取）';
  }
}

function renderWorldCards() {
  const world = state.catalog?.worlds?.find((w) => w.world_id === state.currentWorldId);
  const desc = $('#world-desc');
  if (desc) desc.textContent = world?.description ?? '';
  const options = world?.cards ?? [];
  const box = $('#card-options');
  if (!box) return;
  box.innerHTML = options.length
    ? options
        .map(
          (c) =>
            `<label class="card-option"><input type="checkbox" value="${esc(c.card_id)}" checked /><span>${esc(c.name)}</span><span class="muted small">${esc(c.card_id)}</span></label>`,
        )
        .join('')
    : '<div class="empty-tip">这个世界没有可用角色卡。</div>';
}

async function loadSessions() {
  const list = $('#session-list');
  if (!list) return;
  try {
    const data = await api('/api/sessions');
    const sessions = data.sessions ?? [];
    if (sessions.length === 0) {
      list.innerHTML = '<div class="empty-tip">还没有存档，先在左侧创建一局吧。</div>';
      return;
    }
    list.innerHTML = sessions
      .map((s) => {
        const world = state.catalog?.worlds?.find((w) => w.world_id === s.world_id);
        const names = (s.character_ids ?? [])
          .map((id) => world?.cards?.find((c) => c.card_id === id)?.name ?? id)
          .join('、');
        const updated = new Date(s.updated_at).toLocaleString();
        return `<div class="session-item">
          <div class="session-meta">
            <div class="session-title">${esc(world?.name ?? s.world_id)} · ${esc(names || '无角色')}</div>
            <div class="session-sub">第 ${s.day} 天 ${formatTime(s.time_minutes)} · ${s.turn_count} 层 · 更新 ${esc(updated)}</div>
          </div>
          <div class="session-actions">
            <button data-session-action="continue" data-session="${esc(s.session_id)}">继续</button>
            <button class="ghost" data-session-action="delete" data-session="${esc(s.session_id)}" title="删除存档">删除</button>
          </div>
        </div>`;
      })
      .join('');
  } catch (err) {
    list.innerHTML = `<div class="empty-tip">读取存档失败：${esc(err.message)}</div>`;
  }
}

async function createSession() {
  if (!state.currentWorldId) {
    toast('请选择世界', true);
    return;
  }
  const charIds = [...document.querySelectorAll('#card-options input[type=checkbox]:checked')].map((el) => el.value);
  if (charIds.length === 0) {
    toast('至少选择一个角色', true);
    return;
  }
  const btn = $('#create-session-btn');
  if (btn) btn.disabled = true;
  try {
    const created = await api('/api/sessions', {
      method: 'POST',
      body: JSON.stringify({ worldId: state.currentWorldId, charIds }),
    });
    localStorage.setItem('rp_session_id', created.session_id);
    await enterSession(created.session_id);
  } catch (err) {
    toast(`创建失败：${err.message}`, true);
  } finally {
    if (btn) btn.disabled = false;
  }
}

async function onSessionListClick(event) {
  const btn = event.target.closest('[data-session-action]');
  if (!btn) return;
  const id = btn.dataset.session;
  const action = btn.dataset.sessionAction;
  if (!id) return;
  if (action === 'continue') {
    btn.disabled = true;
    try {
      await enterSession(id);
    } catch (err) {
      toast(`继续游戏失败：${err.message}`, true);
      btn.disabled = false;
    }
    return;
  }
  if (action === 'delete') {
    if (!window.confirm('确定删除这个存档？删除后无法恢复。')) return;
    try {
      await api(`/api/session/${encodeURIComponent(id)}`, { method: 'DELETE' });
      if (state.sessionId === id) leaveToStart(true);
      await loadSessions();
      toast('存档已删除');
    } catch (err) {
      toast(`删除失败：${err.message}`, true);
    }
  }
}

function leaveToStart(clearSaved = false) {
  if (clearSaved) localStorage.removeItem('rp_session_id');
  state.sessionId = null;
  state.dashboard = null;
  state.chat = null;
  state.map = null;
  state.debug = null;
  state.channel = 'face_to_face';
  state.targetId = null;
  state.busy = false;
  state.busyLabel = '';
  document.body.classList.remove('is-busy');
  updatePendingBadge();
  showStart();
  void loadSessions();
}

/* ══════════════════════════════ 进入游戏与刷新 ══════════════════════════════ */

async function enterSession(sessionId) {
  state.sessionId = sessionId;
  localStorage.setItem('rp_session_id', sessionId);
  state.channel = 'face_to_face';
  state.targetId = null;
  state.activeTab = 'map';
  state.debug = null;
  state.chat = null;
  state.dashboard = null;
  state.map = null;
  showGame();
  document.querySelectorAll('#side-tabs .tab').forEach((b) => b.classList.toggle('active', b.dataset.tab === 'map'));
  for (const key of ['map', 'phone', 'debug']) {
    const el = $(`#tab-${key}`);
    if (el) el.classList.toggle('hidden', key !== 'map');
  }
  try {
    await refreshSessionData();
  } catch (err) {
    if (isSessionMissing(err)) {
      leaveToStart(true);
      throw new Error('存档不存在或已损坏');
    }
    throw err;
  }
}

async function refreshSessionData() {
  const sid = state.sessionId;
  if (!sid) return;
  const base = `/api/session/${encodeURIComponent(sid)}`;
  const tasks = [api(`${base}/dashboard`), api(`${base}/chat`), api(`${base}/map`)];
  const wantDebug = state.activeTab === 'debug';
  if (wantDebug) tasks.push(api(`${base}/debug`).catch(() => null));
  const [dashboard, chat, map, debug] = await Promise.all(tasks);
  if (state.sessionId !== sid) return;
  state.dashboard = dashboard;
  state.chat = chat;
  state.map = map;
  if (wantDebug && debug) state.debug = debug;
  renderAll();
}

function scheduleRefresh() {
  if (!state.sessionId || state.busy) return;
  clearTimeout(state.refreshTimer);
  state.refreshTimer = setTimeout(() => {
    refreshSessionData().catch((err) => {
      if (isSessionMissing(err)) leaveToStart(true);
    });
  }, 350);
}

function connectEvents() {
  try {
    state.eventSource = new EventSource('/api/events');
    state.eventSource.onmessage = (event) => {
      let data;
      try {
        data = JSON.parse(event.data);
      } catch {
        return;
      }
      if (!state.sessionId || data.session_id !== state.sessionId) return;
      if (data.type === 'STATE_SETTLED' || data.type === 'WORLD_TICK' || data.type === 'SWIPE_COMPLETED') {
        scheduleRefresh();
      }
    };
  } catch {
    // EventSource 不可用时依赖手动刷新
  }
}

async function loadDebug() {
  if (!state.sessionId) return;
  try {
    state.debug = await api(`/api/session/${encodeURIComponent(state.sessionId)}/debug`);
  } catch (err) {
    if (isSessionMissing(err)) {
      leaveToStart(true);
      return;
    }
    toast(`调试数据加载失败：${err.message}`, true);
  }
  renderDebug();
}

/* ══════════════════════════════ 渲染 ══════════════════════════════ */

function characterName(id) {
  const d = state.dashboard;
  const found = [...(d?.characters_here ?? []), ...(d?.phone_contacts ?? [])].find((c) => c.character_id === id);
  if (found) return found.name;
  const fromMap = state.map?.characters?.find((c) => c.character_id === id);
  if (fromMap) return fromMap.name;
  const worldId = state.dashboard?.world?.world_id ?? state.map?.world?.id;
  const world = state.catalog?.worlds?.find((w) => w.world_id === worldId);
  const card = world?.cards?.find((c) => c.card_id === id);
  return card?.name ?? id;
}

function locationName(id) {
  const m = state.map;
  if (!m || !id) return id || '未知地点';
  for (const d of m.districts) {
    if (d.id === id) return d.name;
    for (const p of d.places) {
      if (p.id === id) return p.name;
      for (const z of p.zones ?? []) {
        if (z.id === id) return z.name;
      }
    }
  }
  return id;
}

function renderAll() {
  renderTopbar();
  renderTargets();
  renderChat();
  renderMap();
  renderPhone();
  renderDebug();
}

function renderTopbar() {
  const d = state.dashboard;
  if (!d) return;
  const w = d.world;
  const clock = $('#world-clock');
  if (clock) {
    clock.textContent = `第 ${w.day} 天 · ${WEEKDAYS[w.weekday] ?? w.weekday} · ${formatTime(w.time_minutes)} · ${PERIODS[w.period] ?? w.period} · ${WEATHERS[w.weather] ?? w.weather}`;
  }
  const banner = $('#scene-banner');
  if (banner) {
    const here = d.characters_here.length ? ` · 同地：${d.characters_here.map((c) => c.name).join('、')}` : '';
    banner.textContent = `${d.world_name} · 你位于「${d.location.name}」${here}`;
  }
  updatePendingBadge();
}

function candidateCharacters() {
  const d = state.dashboard;
  if (!d) return [];
  return state.channel === 'face_to_face' ? d.characters_here : d.phone_contacts;
}

function renderTargets() {
  const d = state.dashboard;
  const select = $('#chat-target');
  if (!d || !select) return;
  const candidates = candidateCharacters();
  if (!candidates.some((c) => c.character_id === state.targetId)) {
    state.targetId = candidates[0]?.character_id ?? null;
  }
  select.innerHTML = candidates.length
    ? candidates
        .map(
          (c) =>
            `<option value="${esc(c.character_id)}" ${c.character_id === state.targetId ? 'selected' : ''}>${esc(c.name)} · ${esc(AVAIL[c.availability] ?? c.availability)}</option>`,
        )
        .join('')
    : '<option value="">（无）</option>';
  select.disabled = candidates.length === 0;

  document.querySelectorAll('#channel-switch .channel-btn').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.channel === state.channel);
  });

  const hint = $('#chat-hint');
  if (hint) {
    hint.classList.remove('warn');
    if (state.channel === 'face_to_face') {
      if (candidates.length > 0) {
        hint.textContent = `你正与 ${candidates.map((c) => c.name).join('、')} 同处一地（${d.location.name}）。`;
      } else {
        hint.textContent = '这里没有可以面对面交谈的角色。切换到「手机」给联系人发消息吧。';
        hint.classList.add('warn');
      }
    } else {
      const target = candidates.find((c) => c.character_id === state.targetId);
      if (!target) {
        hint.textContent = '没有可联系的联系人。';
        hint.classList.add('warn');
      } else if (target.availability === 'sleeping') {
        hint.textContent = `${target.name} 似乎已经睡着了，消息不会被立刻读到。`;
        hint.classList.add('warn');
      } else if (target.availability === 'busy') {
        hint.textContent = `${target.name} 正忙，回复可能会简短一些。`;
      } else {
        hint.textContent = `给 ${target.name} 发一条手机消息。${target.availability === 'away' ? '（对方暂时不在）' : ''}`;
      }
    }
  }
  updateSendButton();
}

function updateSendButton() {
  const btn = $('#send-btn');
  const input = $('#chat-input');
  if (!btn || !input) return;
  btn.disabled = !state.targetId || input.value.trim().length === 0;
}

function scrollChat() {
  const el = $('#chat-messages');
  if (el) el.scrollTop = el.scrollHeight;
}

function renderChat() {
  const container = $('#chat-messages');
  if (!container) return;
  const messages = state.chat?.messages ?? [];
  container.innerHTML = '';
  if (messages.length === 0) {
    const div = document.createElement('div');
    div.className = 'empty-chat';
    div.innerHTML =
      '<strong>故事从这里开始。</strong><br />在蓝鲸咖啡馆点一杯咖啡，和眼前的人说点什么吧。<br /><span class="muted">每轮回复都会异步结算时间、关系、情绪、记忆与承诺。</span>';
    container.append(div);
    return;
  }

  for (const turn of messages) {
    // ── 玩家消息
    const userRow = document.createElement('div');
    userRow.className = `msg-row user${turn.is_ooc ? ' ooc' : ''}`;
    const userMeta = document.createElement('div');
    userMeta.className = 'msg-meta';
    const who = document.createElement('span');
    who.textContent = '你';
    userMeta.append(who);
    const chan = document.createElement('span');
    chan.className = `tag${turn.channel === 'phone' ? ' phone' : ''}`;
    chan.textContent = turn.channel === 'phone' ? '手机' : '面对面';
    userMeta.append(chan);
    if (turn.is_ooc) {
      const ooc = document.createElement('span');
      ooc.className = 'tag ooc';
      ooc.textContent = 'OOC';
      userMeta.append(ooc);
    }
    const userBubble = document.createElement('div');
    userBubble.className = 'msg-bubble';
    userBubble.textContent = turn.user_text;
    userRow.append(userMeta, userBubble);
    container.append(userRow);

    // ── 角色回复（当前活跃 Swipe）
    const swipes = turn.swipes ?? [];
    let activeIdx = swipes.findIndex((s) => s.swipe_index === turn.active_swipe_index);
    if (activeIdx < 0) activeIdx = swipes.length - 1;
    const active = swipes[activeIdx];
    if (!active) {
      const pendingRow = document.createElement('div');
      pendingRow.className = 'msg-row assistant';
      const bubble = document.createElement('div');
      bubble.className = 'msg-bubble';
      bubble.textContent = '……（等待回复）';
      pendingRow.append(bubble);
      container.append(pendingRow);
      continue;
    }
    const aRow = document.createElement('div');
    aRow.className = 'msg-row assistant';
    const aMeta = document.createElement('div');
    aMeta.className = 'msg-meta';
    const nameSpan = document.createElement('span');
    nameSpan.textContent = (turn.target_char_ids ?? []).map(characterName).join('、') || '旁白';
    aMeta.append(nameSpan);
    if (active.elapsed_minutes > 0) {
      const elapsed = document.createElement('span');
      elapsed.textContent = `· 用时 ${active.elapsed_minutes} 分钟`;
      aMeta.append(elapsed);
    }
    const aBubble = document.createElement('div');
    aBubble.className = 'msg-bubble';
    aBubble.textContent = active.assistant_text || '……';
    aRow.append(aMeta, aBubble);

    const actions = document.createElement('div');
    actions.className = 'msg-actions';
    if (swipes.length > 1) {
      const prev = document.createElement('button');
      prev.className = 'mini-btn';
      prev.textContent = '◀';
      prev.title = '上一个版本';
      prev.disabled = activeIdx <= 0;
      prev.dataset.action = 'switch';
      prev.dataset.turn = String(turn.turn_id);
      prev.dataset.index = String(activeIdx > 0 ? swipes[activeIdx - 1].swipe_index : '');
      actions.append(prev);
      const pill = document.createElement('span');
      pill.className = 'version-pill';
      pill.textContent = `${activeIdx + 1}/${swipes.length}`;
      actions.append(pill);
      const next = document.createElement('button');
      next.className = 'mini-btn';
      next.textContent = '▶';
      next.title = '下一个版本';
      next.disabled = activeIdx >= swipes.length - 1;
      next.dataset.action = 'switch';
      next.dataset.turn = String(turn.turn_id);
      next.dataset.index = String(activeIdx < swipes.length - 1 ? swipes[activeIdx + 1].swipe_index : '');
      actions.append(next);
    }
    const redo = document.createElement('button');
    redo.className = 'mini-btn';
    redo.textContent = '重抽回复';
    redo.title = '回到这一轮发送前的状态，重新生成一个回复版本';
    redo.dataset.action = 'swipe';
    redo.dataset.turn = String(turn.turn_id);
    actions.append(redo);
    const rollback = document.createElement('button');
    rollback.className = 'mini-btn';
    rollback.textContent = '回滚到此楼';
    rollback.title = '恢复这一轮回复之后的状态；之后的楼层保留为冷分支（可在调试台查看）';
    rollback.dataset.action = 'rollback';
    rollback.dataset.turn = String(turn.turn_id);
    actions.append(rollback);
    aRow.append(actions);
    container.append(aRow);
  }
  scrollChat();
}

function appendTempExchange(userText) {
  const container = $('#chat-messages');
  if (!container) return { assistantTextEl: null };
  const empty = container.querySelector('.empty-chat');
  if (empty) empty.remove();

  const userRow = document.createElement('div');
  userRow.className = 'msg-row user';
  const userMeta = document.createElement('div');
  userMeta.className = 'msg-meta';
  userMeta.textContent = '你';
  const userBubble = document.createElement('div');
  userBubble.className = 'msg-bubble';
  userBubble.textContent = userText;
  userRow.append(userMeta, userBubble);

  const aRow = document.createElement('div');
  aRow.className = 'msg-row assistant';
  const aMeta = document.createElement('div');
  aMeta.className = 'msg-meta';
  aMeta.textContent = '对方正在组织语言…';
  const aBubble = document.createElement('div');
  aBubble.className = 'msg-bubble';
  aBubble.textContent = '……';
  aRow.append(aMeta, aBubble);

  container.append(userRow, aRow);
  scrollChat();
  return { assistantTextEl: aBubble, assistantRow: aRow };
}

function renderMap() {
  const container = $('#tab-map');
  if (!container) return;
  const m = state.map;
  if (!m) {
    container.innerHTML = '<div class="empty-tip">正在加载地图…</div>';
    return;
  }
  const playerLoc = m.player_location_id;
  let currentPlaceId = null;
  for (const d of m.districts) {
    for (const p of d.places) {
      if (p.id === playerLoc) currentPlaceId = p.id;
      for (const z of p.zones ?? []) {
        if (z.id === playerLoc) currentPlaceId = p.id;
      }
    }
  }

  let html = `<div class="section-title">世界地图 · ${esc(m.world.name)}</div>`;
  for (const d of m.districts) {
    html += `<div class="district"><div class="district-head"><h3>${esc(d.name)}</h3><p>${esc(d.description)}</p></div>`;
    for (const p of d.places) {
      const isHere = p.id === currentPlaceId;
      const charsHere = m.characters.filter(
        (c) => c.location_id === p.id || (p.zones ?? []).some((z) => z.id === c.location_id),
      );
      html += `<div class="place-card${isHere ? ' current' : ''}">`;
      html += `<div class="place-head"><span class="place-name">${esc(p.name)}</span>`;
      if (isHere) html += '<span class="tag" style="color:var(--accent);border-color:rgba(224,163,92,.5)">你在这里</span>';
      html += `<span class="tag">${esc(PRIVACY[p.privacy] ?? p.privacy)}</span>`;
      html += `<span class="tag">${esc(p.open_hours_label)}</span>`;
      html += `<span class="tag ${p.open ? 'status-open' : 'status-closed'}">${p.open ? '营业中' : '已打烊'}</span></div>`;
      html += `<div class="place-desc">${esc(p.description)}${p.atmosphere ? `<br /><span class="muted">${esc(p.atmosphere)}</span>` : ''}</div>`;
      if (!p.allowed && p.reason) html += `<div class="reason">${esc(p.reason)}</div>`;
      if (!isHere) {
        html += '<div class="place-actions">';
        html += `<button data-move="${esc(p.id)}" data-mode="walk" ${p.allowed && p.walk_minutes !== null ? '' : 'disabled'}>步行${p.walk_minutes !== null ? ` · ${p.walk_minutes} 分钟` : ''}</button>`;
        if (p.transit_minutes !== null) {
          html += `<button data-move="${esc(p.id)}" data-mode="transit" ${p.allowed ? '' : 'disabled'}>公交/车 · ${p.transit_minutes} 分钟</button>`;
        }
        html += '</div>';
      }
      if (charsHere.length > 0) {
        html += '<div class="char-chips">';
        for (const c of charsHere) {
          html += `<button class="char-chip" data-inspect-char="${esc(c.character_id)}" title="查看 ${esc(c.name)} 此刻在做什么">${esc(c.name)} · ${esc(AVAIL_FACE[c.availability] ?? c.availability)}</button>`;
        }
        html += '</div>';
      }
      if (isHere && (p.zones ?? []).length > 0) {
        html += '<div class="zone-list">';
        for (const z of p.zones) {
          const here = z.id === playerLoc;
          html += `<button class="zone-chip" data-move="${esc(z.id)}" data-mode="walk" ${z.allowed && !here ? '' : 'disabled'} title="${esc(z.reason || z.description || '')}">${esc(z.name)}${here ? '（你）' : ''}</button>`;
        }
        html += '</div>';
      }
      html += '</div>';
    }
    html += '</div>';
  }
  container.innerHTML = html;
}

function renderPhone() {
  const container = $('#tab-phone');
  if (!container) return;
  const d = state.dashboard;
  if (!d) {
    container.innerHTML = '<div class="empty-tip">正在加载…</div>';
    return;
  }
  let html = '<div class="section-title">联系人</div>';
  if (!d.phone_contacts.length) {
    html += '<div class="empty-tip">没有可联系的联系人。</div>';
  }
  for (const c of d.phone_contacts) {
    html += `<div class="contact-card">
      <div class="contact-main">
        <div class="contact-name">${esc(c.name)}</div>
        <div class="contact-sub">${esc(c.activity)}</div>
      </div>
      <div class="contact-side">
        <span class="avail ${esc(c.availability)}">${esc(AVAIL[c.availability] ?? c.availability)}</span>
        <button class="mini-btn" data-phone-target="${esc(c.character_id)}">发消息</button>
      </div>
    </div>`;
  }
  html += '<div class="section-title">进行中的承诺</div>';
  const promises = d.promises ?? [];
  if (promises.length === 0) {
    html += '<div class="empty-tip">暂时没有约定。</div>';
  }
  for (const p of promises) {
    const who = p.made_by === 'player' ? '你答应' : `${characterName(p.character_id)}答应`;
    html += `<div class="promise-item">
      <div>${esc(who)}：${esc(p.content)}</div>
      <div class="promise-when">第 ${p.target_day} 天 ${formatTime(p.target_time_minutes)}${p.target_location_id ? ` · ${esc(locationName(p.target_location_id))}` : ''}</div>
    </div>`;
  }
  container.innerHTML = html;
}

function attrGrid(attributes) {
  return `<div class="attr-grid">${Object.entries(ATTRIBUTES)
    .map(
      ([key, label]) =>
        `<div class="attr-row"><span>${esc(label)}</span><span class="v">${Number(attributes?.[key] ?? 0).toFixed(1)}</span></div>`,
    )
    .join('')}</div>`;
}

function renderDebug() {
  const container = $('#tab-debug');
  if (!container) return;
  const dbg = state.debug;
  if (!dbg) {
    container.innerHTML = '<div class="empty-tip">调试数据尚未加载，点击下方按钮或稍候。</div><button data-action="refresh-debug">刷新调试数据</button>';
    return;
  }
  const w = dbg.world;
  let html = '<div class="section-title">会话与快照</div>';
  html += `<div class="debug-block">
    <dl class="debug-kv">
      <dt>会话</dt><dd class="mono">${esc(dbg.session_id)}</dd>
      <dt>世界</dt><dd>${esc(dbg.world_id)}</dd>
      <dt>当前快照</dt><dd class="mono">${esc(dbg.current_snapshot_id ?? '—')}</dd>
      <dt>活跃楼层</dt><dd class="mono">${esc(String(dbg.active_turn_id))} / ${esc(String(dbg.active_swipe_id))}</dd>
      <dt>待结算</dt><dd>${esc(String(dbg.pending_settlements))}</dd>
      <dt>世界时间</dt><dd>第 ${w.day} 天 ${WEEKDAYS[w.weekday] ?? w.weekday} ${formatTime(w.time_minutes)} · ${esc(PERIODS[w.period] ?? w.period)} · ${esc(WEATHERS[w.weather] ?? w.weather)}</dd>
      <dt>玩家位置</dt><dd>${esc(locationName(w.player_location_id))}（${esc(w.player_location_id)}）</dd>
      <dt>世界标记</dt><dd>${Object.keys(dbg.world_flags ?? {}).length ? esc(JSON.stringify(dbg.world_flags)) : '—'}</dd>
      <dt>最近世界书</dt><dd>${dbg.last_lore_keys?.length ? dbg.last_lore_keys.map(esc).join('、') : '—'}</dd>
    </dl>
  </div>`;

  html += '<div class="section-title">角色状态（调试数值）</div>';
  for (const [id, cs] of Object.entries(dbg.characters ?? {})) {
    const slice = cs.activity_slice;
    const sliceText = slice
      ? `${locationName(slice.location_id)} · ${slice.activity} · ${AVAIL_FACE[slice.availability] ?? slice.availability} · ${SOURCE_LABELS[slice.source] ?? slice.source} · 有效至 ${formatAbs(slice.valid_until_abs_minutes)}`
      : '—';
    html += `<div class="debug-block">
      <h4>${esc(characterName(id))} <span class="mono">${esc(id)}</span></h4>
      <dl class="debug-kv">
        <dt>阶段</dt><dd>${esc(STAGES[cs.relationship.stage] ?? cs.relationship.stage)}（${esc(cs.relationship.stage)}）</dd>
        <dt>情绪</dt><dd>${esc(EMOTIONS[cs.emotion.primary] ?? cs.emotion.primary)} · 强度 ${cs.emotion.intensity} · 剩余 ${cs.emotion.duration_turns} 回合${cs.emotion.secondary ? ` · 次要 ${esc(EMOTIONS[cs.emotion.secondary] ?? cs.emotion.secondary)}` : ''}</dd>
        <dt>剧情标记</dt><dd>${cs.relationship.flags.length ? cs.relationship.flags.map(esc).join('、') : '—'}</dd>
        <dt>此刻</dt><dd>${esc(sliceText)}</dd>
        <dt>约定覆盖</dt><dd>${cs.schedule_overrides.length} 个${cs.schedule_overrides.length ? `：${cs.schedule_overrides.map((o) => `${esc(o.override_id)}@${esc(o.location_id)}`).join('，')}` : ''}</dd>
        <dt>秘密</dt><dd>${cs.secrets.map((s) => `${esc(s.secret_id)}=${esc(s.status)}`).join('，') || '—'}</dd>
        <dt>阶段防抖</dt><dd>候选 ${esc(cs.relationship.stage_state.candidate ?? '—')} · 连续 ${cs.relationship.stage_state.streak} · 降级计数 ${cs.relationship.stage_state.lower_streak}</dd>
      </dl>
      ${attrGrid(cs.relationship.attributes)}
    </div>`;
  }

  html += '<div class="section-title">承诺</div>';
  if ((dbg.promises ?? []).length === 0) {
    html += '<div class="empty-tip">没有承诺记录。</div>';
  } else {
    html += `<div class="debug-block"><table class="debug-table"><thead><tr><th>状态</th><th>角色</th><th>内容</th><th>目标</th></tr></thead><tbody>${dbg.promises
      .map(
        (p) =>
          `<tr><td>${esc(p.status)}</td><td>${esc(characterName(p.character_id))}</td><td>${esc(p.content)}</td><td>第 ${p.target_day} 天 ${formatTime(p.target_time_minutes)} @${esc(locationName(p.target_location_id))}</td></tr>`,
      )
      .join('')}</tbody></table></div>`;
  }

  html += '<div class="section-title">记忆</div>';
  if ((dbg.memories ?? []).length === 0) {
    html += '<div class="empty-tip">暂无记忆。</div>';
  } else {
    html += `<div class="debug-block"><table class="debug-table"><thead><tr><th>权重</th><th>摘要</th><th>标签</th><th>地点</th></tr></thead><tbody>${dbg.memories
      .map(
        (m) =>
          `<tr><td>${esc(String(m.emotional_weight))}</td><td>${esc(m.summary)}</td><td>${(m.tags ?? []).map(esc).join('、') || '—'}</td><td>${esc(m.location_id ? locationName(m.location_id) : '—')}</td></tr>`,
      )
      .join('')}</tbody></table></div>`;
  }

  html += `<div class="section-title">事件账本（${(dbg.ledger ?? []).length}）</div>`;
  if ((dbg.ledger ?? []).length === 0) {
    html += '<div class="empty-tip">还没有事件结算记录。</div>';
  } else {
    html += `<div class="debug-block"><table class="debug-table"><thead><tr><th>楼</th><th>角色</th><th>事件</th><th>变化</th><th>世界时间</th></tr></thead><tbody>${dbg.ledger
      .map(
        (l) =>
          `<tr><td>${l.turn_id}</td><td>${esc(characterName(l.character_id))}</td><td>${esc(l.event_type)}</td><td class="mono">${esc(JSON.stringify(l.deltas))}</td><td>${esc(formatAbs(l.world_abs_minutes))}</td></tr>`,
      )
      .join('')}</tbody></table></div>`;
  }

  html += `<div class="section-title">快照链（${(dbg.snapshots ?? []).length}）</div>`;
  if ((dbg.snapshots ?? []).length === 0) {
    html += '<div class="empty-tip">暂无快照。</div>';
  } else {
    html += `<div class="debug-block"><table class="debug-table"><thead><tr><th>类型</th><th>id</th><th>base</th><th>大小</th><th>创建时间</th></tr></thead><tbody>${dbg.snapshots
      .map(
        (s) =>
          `<tr><td>${s.is_keyframe ? '关键帧' : 'Patch'}</td><td class="mono">${esc(String(s.snapshot_id).slice(0, 14))}…</td><td class="mono">${esc(s.base_snapshot_id ? `${String(s.base_snapshot_id).slice(0, 12)}…` : '—')}</td><td>${s.payload_size}</td><td>${esc(new Date(s.created_at).toLocaleString())}</td></tr>`,
      )
      .join('')}</tbody></table></div>`;
  }

  html += '<div class="section-title">最近一次提示词</div>';
  if (dbg.prompt) {
    const p = dbg.prompt;
    html += `<div class="debug-block debug-prompt">
      <dl class="debug-kv"><dt>估算 Token</dt><dd>${p.total_tokens} / ${p.max_context_tokens}</dd><dt>裁剪槽位</dt><dd>${p.trimmed_slots.length ? p.trimmed_slots.map(esc).join('、') : '无'}</dd></dl>
      ${p.slot_reports
        .map(
          (slot) =>
            `<details ${slot.trimmed ? 'open' : ''}><summary>${esc(SLOT_LABELS[slot.key] ?? slot.key)} · ${slot.tokens}/${slot.budget_tokens} tok${slot.trimmed ? ' · 已裁剪' : ''}</summary><pre>${esc(slot.content)}</pre></details>`,
        )
        .join('')}
      <details><summary>完整 messages（${p.messages.length} 条）</summary><pre>${esc(p.messages.map((m) => `[${m.role}]\n${m.content}`).join('\n\n'))}</pre></details>
    </div>`;
  } else {
    html += '<div class="empty-tip">暂无提示词缓存（仅保留本次服务进程内生成的 swipe）。</div>';
  }
  html += '<button data-action="refresh-debug">刷新调试数据</button>';
  container.innerHTML = html;
}

/* ══════════════════════════════ 角色查看（Dialog） ══════════════════════════════ */

async function inspectCharacter(characterId) {
  if (state.busy) return;
  try {
    const data = await api(
      `/api/session/${encodeURIComponent(state.sessionId)}/character/${encodeURIComponent(characterId)}`,
    );
    renderInspect(data);
    const dialog = $('#inspect-dialog');
    if (dialog && !dialog.open) dialog.showModal();
  } catch (err) {
    if (isSessionMissing(err)) {
      leaveToStart(true);
      return;
    }
    toast(`查看角色失败：${err.message}`, true);
  }
}

function renderInspect(data) {
  const c = data.character;
  const rel = c.relationship;
  const title = $('#inspect-title');
  if (title) title.textContent = c.name;
  const body = $('#inspect-body');
  if (!body) return;
  let html = '';
  html += `<div class="inspect-block"><h4>此刻</h4><p>${esc(c.activity)}</p><p class="quote">${esc(c.scene_seed || '……')}</p><p>${esc(c.location_name)} · ${esc(AVAIL[c.availability] ?? c.availability)}</p></div>`;
  html += `<div class="inspect-block"><h4>所在地点</h4><p>${esc(data.location?.name ?? c.location_name)}：${esc(data.location?.description ?? '')}</p>${data.location?.atmosphere ? `<p>${esc(data.location.atmosphere)}</p>` : ''}</div>`;
  html += `<div class="inspect-block"><h4>距离与路线</h4><p>${
    data.distance_from_player === null || data.distance_from_player === undefined
      ? '目前无法到达。'
      : data.distance_from_player === 0
        ? '你们就在同一处。'
        : `步行约 ${data.distance_from_player} 分钟。`
  }${data.route && data.route.length ? ` 路线：${data.route.map(esc).join(' → ')}` : ''}</p></div>`;
  html += `<div class="inspect-block"><h4>关系 · ${esc(STAGES[rel.stage] ?? rel.stage)}</h4>${attrGrid(rel.attributes)}${
    rel.flags.length ? `<div class="pill-list">${rel.flags.map((f) => `<span class="pill">${esc(f)}</span>`).join('')}</div>` : ''
  }</div>`;
  html += `<div class="inspect-block"><h4>情绪</h4><p>${esc(EMOTIONS[c.emotion.primary] ?? c.emotion.primary)}（强度 ${c.emotion.intensity}/100，剩余 ${c.emotion.duration_turns} 回合）${
    c.emotion.secondary ? ` · 夹杂 ${esc(EMOTIONS[c.emotion.secondary] ?? c.emotion.secondary)}` : ''
  }</p></div>`;
  body.innerHTML = html;
}

/* ══════════════════════════════ 动作 ══════════════════════════════ */

async function handleSend(event) {
  event.preventDefault();
  if (state.busy) return;
  const input = $('#chat-input');
  const text = input ? input.value.trim() : '';
  if (!text) return;
  if (!state.targetId) {
    toast('请先选择对话对象', true);
    return;
  }
  if (input) input.value = '';
  updateSendButton();

  await withBusy('发送中…', async () => {
    const { assistantTextEl } = appendTempExchange(text);
    let streamed = '';
    let settlement = null;
    let streamError = null;
    try {
      await postStream(
        `/api/session/${encodeURIComponent(state.sessionId)}/message`,
        { text, channel: state.channel, target_character_ids: [state.targetId] },
        (ev) => {
          if (ev.type === 'delta') {
            streamed += ev.text;
            if (assistantTextEl) assistantTextEl.textContent = streamed;
            scrollChat();
          } else if (ev.type === 'completion') {
            if (assistantTextEl) assistantTextEl.textContent = ev.assistant_text;
            scrollChat();
          } else if (ev.type === 'settlement') {
            settlement = ev;
          } else if (ev.type === 'error') {
            streamError = ev.error;
          }
        },
      );
    } catch (err) {
      streamError = err.message;
    }
    if (streamError) toast(`生成失败：${streamError}`, true);
    else if (settlement && settlement.error) toast(`结算出错：${settlement.error}`, true);
    else if (settlement && settlement.elapsed_minutes > 0) toast(`世界时间推进了 ${settlement.elapsed_minutes} 分钟`);
    await refreshSessionData();
  });
}

function handleSwipe(turnId) {
  if (state.busy) return;
  void withBusy('重抽中…', async () => {
    let settlement = null;
    let streamError = null;
    try {
      await postStream(
        `/api/session/${encodeURIComponent(state.sessionId)}/turn/${encodeURIComponent(String(turnId))}/swipe`,
        {},
        (ev) => {
          if (ev.type === 'settlement') settlement = ev;
          else if (ev.type === 'error') streamError = ev.error;
        },
      );
    } catch (err) {
      streamError = err.message;
    }
    if (streamError) toast(`重抽失败：${streamError}`, true);
    else if (settlement && settlement.elapsed_minutes > 0) toast(`新版本已生成（世界时间 +${settlement.elapsed_minutes} 分钟）`);
    await refreshSessionData();
  });
}

function handleSwitchSwipe(turnId, index) {
  if (state.busy || Number.isNaN(index)) return;
  void withBusy('切换版本…', async () => {
    await api(
      `/api/session/${encodeURIComponent(state.sessionId)}/turn/${encodeURIComponent(String(turnId))}/switch`,
      { method: 'POST', body: JSON.stringify({ index }) },
    );
    await refreshSessionData();
  });
}

function handleRollback(turnId) {
  if (state.busy) return;
  void withBusy('回滚中…', async () => {
    await api(`/api/session/${encodeURIComponent(state.sessionId)}/rollback`, {
      method: 'POST',
      body: JSON.stringify({ turn_id: turnId }),
    });
    toast('已回到这一楼之后；后续楼层保留为冷分支');
    await refreshSessionData();
  });
}

function doMove(locationId, mode) {
  if (state.busy) return;
  void withBusy('移动中…', async () => {
    const res = await api(`/api/session/${encodeURIComponent(state.sessionId)}/move`, {
      method: 'POST',
      body: JSON.stringify({ location_id: locationId, mode }),
    });
    if (!res.ok) {
      toast(`无法前往：${res.reason ?? '未知原因'}`, true);
    } else {
      toast(`已到达「${res.location.name}」（${mode === 'transit' ? '公交/车' : '步行'} ${res.minutes} 分钟）`);
    }
    await refreshSessionData();
  });
}

function doAdvance() {
  if (state.busy) return;
  const preset = $('#wait-preset') ? $('#wait-preset').value : 'wait_15m';
  void withBusy('时间流逝中…', async () => {
    const res = await api(`/api/session/${encodeURIComponent(state.sessionId)}/advance`, {
      method: 'POST',
      body: JSON.stringify({ preset }),
    });
    const bits = [
      `世界时间推进了 ${res.elapsed.elapsedMinutes} 分钟`,
      `现在是第 ${res.world.day} 天 ${formatTime(res.world.time_minutes)}`,
    ];
    if (res.kept_promises && res.kept_promises.length) bits.push(`履行承诺 ${res.kept_promises.length} 条`);
    if (res.expired_promises && res.expired_promises.length) bits.push(`过期承诺 ${res.expired_promises.length} 条`);
    toast(bits.join(' · '));
    await refreshSessionData();
  });
}

function setActiveTab(tab) {
  state.activeTab = tab;
  document.querySelectorAll('#side-tabs .tab').forEach((b) => b.classList.toggle('active', b.dataset.tab === tab));
  for (const key of ['map', 'phone', 'debug']) {
    const el = $(`#tab-${key}`);
    if (el) el.classList.toggle('hidden', key !== tab);
  }
  if (tab === 'debug') void loadDebug();
}

/* ══════════════════════════════ 事件绑定 ══════════════════════════════ */

function onChatClick(event) {
  const btn = event.target.closest('[data-action]');
  if (!btn || state.busy) return;
  const turnId = Number(btn.dataset.turn);
  if (!Number.isFinite(turnId)) return;
  switch (btn.dataset.action) {
    case 'swipe':
      handleSwipe(turnId);
      break;
    case 'switch':
      if (btn.dataset.index) handleSwitchSwipe(turnId, Number(btn.dataset.index));
      break;
    case 'rollback':
      handleRollback(turnId);
      break;
    default:
      break;
  }
}

function onMapClick(event) {
  if (state.busy) return;
  const inspect = event.target.closest('[data-inspect-char]');
  if (inspect) {
    void inspectCharacter(inspect.dataset.inspectChar);
    return;
  }
  const move = event.target.closest('[data-move]');
  if (move && !move.disabled) {
    doMove(move.dataset.move, move.dataset.mode === 'transit' ? 'transit' : 'walk');
  }
}

function onPhoneClick(event) {
  if (state.busy) return;
  const btn = event.target.closest('[data-phone-target]');
  if (!btn) return;
  state.channel = 'phone';
  state.targetId = btn.dataset.phoneTarget;
  renderTargets();
  const input = $('#chat-input');
  if (input) input.focus();
}

function onDebugClick(event) {
  const btn = event.target.closest('[data-action="refresh-debug"]');
  if (btn) void loadDebug();
}

function bindEvents() {
  const worldSelect = $('#world-select');
  if (worldSelect) {
    worldSelect.addEventListener('change', () => {
      state.currentWorldId = worldSelect.value;
      renderWorldCards();
    });
  }
  const createBtn = $('#create-session-btn');
  if (createBtn) createBtn.addEventListener('click', createSession);
  const sessionList = $('#session-list');
  if (sessionList) sessionList.addEventListener('click', onSessionListClick);

  const backBtn = $('#back-btn');
  if (backBtn) backBtn.addEventListener('click', () => leaveToStart(true));
  const waitBtn = $('#wait-btn');
  if (waitBtn) waitBtn.addEventListener('click', doAdvance);
  const form = $('#chat-form');
  if (form) form.addEventListener('submit', handleSend);
  const input = $('#chat-input');
  if (input) {
    input.addEventListener('input', updateSendButton);
    input.addEventListener('keydown', (event) => {
      if (event.key === 'Enter' && !event.shiftKey) {
        event.preventDefault();
        if (!state.busy) form.requestSubmit();
      }
    });
  }
  const channelSwitch = $('#channel-switch');
  if (channelSwitch) {
    channelSwitch.addEventListener('click', (event) => {
      const btn = event.target.closest('[data-channel]');
      if (!btn || state.busy) return;
      state.channel = btn.dataset.channel === 'phone' ? 'phone' : 'face_to_face';
      state.targetId = null;
      renderTargets();
    });
  }
  const targetSelect = $('#chat-target');
  if (targetSelect) {
    targetSelect.addEventListener('change', () => {
      state.targetId = targetSelect.value || null;
      renderTargets();
    });
  }
  const tabs = $('#side-tabs');
  if (tabs) {
    tabs.addEventListener('click', (event) => {
      const btn = event.target.closest('[data-tab]');
      if (btn) setActiveTab(btn.dataset.tab);
    });
  }
  const chatMessages = $('#chat-messages');
  if (chatMessages) chatMessages.addEventListener('click', onChatClick);
  const mapTab = $('#tab-map');
  if (mapTab) mapTab.addEventListener('click', onMapClick);
  const phoneTab = $('#tab-phone');
  if (phoneTab) phoneTab.addEventListener('click', onPhoneClick);
  const debugTab = $('#tab-debug');
  if (debugTab) debugTab.addEventListener('click', onDebugClick);

  const inspectClose = $('#inspect-close');
  if (inspectClose) {
    inspectClose.addEventListener('click', () => {
      const dialog = $('#inspect-dialog');
      if (dialog) dialog.close();
    });
  }
  const inspectDialog = $('#inspect-dialog');
  if (inspectDialog) {
    inspectDialog.addEventListener('click', (event) => {
      if (event.target === inspectDialog) inspectDialog.close();
    });
  }
}

/* ══════════════════════════════ 启动 ══════════════════════════════ */

async function init() {
  bindEvents();
  connectEvents();
  try {
    state.catalog = await api('/api/catalog');
    renderCatalog();
  } catch (err) {
    toast(`加载世界目录失败：${err.message}`, true);
  }
  await loadSessions();
  const saved = localStorage.getItem('rp_session_id');
  if (saved) {
    try {
      await enterSession(saved);
      return;
    } catch (err) {
      localStorage.removeItem('rp_session_id');
      toast(`无法恢复上次存档：${err.message}`, true);
    }
  }
  showStart();
}

init();
