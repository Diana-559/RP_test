import type {
  ChatMessage,
  EmotionSuggestion,
  ExtractionEvent,
  ExtractionResult,
  FlagCandidate,
  LlmGateway,
  LlmRequestOptions,
  MemoryCandidate,
  PromiseUpdate,
} from '../../types/schema.js';
import { emptyExtraction } from '../../types/schema.js';
import { RELATIONSHIP_EVENT_RULES } from '../../modules/relationship/engine.js';
import { clamp } from '../../utils/seeded_rng.js';

/* ══════════════════════════════ 抽取提示词 ══════════════════════════════ */

const EVENT_LIST_TEXT = Object.values(RELATIONSHIP_EVENT_RULES)
  .map((rule) => `- ${rule.type}（${rule.label}）`)
  .join('\n');

export const EXTRACTION_SYSTEM_PROMPT = `你是 RP 游戏的后置抽取器。你只负责把玩家与角色这一轮互动整理成结构化 JSON，不做角色扮演，不输出解释或 Markdown。
只输出一个 JSON 对象，字段如下：
{
  "is_ooc": boolean,
  "elapsed_minutes": number,
  "events": [ { "type": "事件类型", "importance": 0.5~2.0, "confidence": 0~1, "reason": "简短原因", "evidence_quote": "对话原文里的证据片段" } ],
  "emotion_suggestion": { "primary": "情绪键", "secondary": "情绪键或 null", "intensity": 0~100, "duration_turns": 整数 } 或 null,
  "memory_candidate": { "summary": "值得长期记住的一句话", "tags": ["标签"], "emotional_weight": 1~5 } 或 null,
  "promise_updates": [ { "action": "create|fulfill|cancel|break", "promise_id": "可选", "content": "承诺内容", "made_by": "player|character", "target_day_offset": 0, "target_time_minutes": 900, "duration_minutes": 60, "target_location_id": "可选" } ],
  "flag_candidates": [ { "flag": "剧情标记", "confidence": 0~1, "reason": "原因" } ]
}
事件类型只能从以下白名单里选（没有合适的事件就给空数组，不要硬凑）：
${EVENT_LIST_TEXT}
规则：
- 仅依据【对话记录】里的证据判断；没有证据就不要输出事件。
- 不要输出任何属性数值变化；具体数值由规则引擎计算。
- 如果玩家的消息是出戏发言或元指令，is_ooc 为 true 且其余字段保持空数组/null。
- elapsed_minutes 是这轮互动在游戏世界里大致消耗的分钟数（0~240 的整数），不是现实时间。
- emotion 可用键：happy, shy, angry, disappointed, anxious, jealous, excited, sad, hurt, moved, embarrassed, calm, lonely, conflicted。
- promise_updates 仅在对话里明确约定/完成/取消/违背承诺时输出；target_day_offset 以“今天”为 0。
- 只输出 JSON，不要代码块围栏，不要任何前后缀文字。`;

export interface ExtractionPromptInput {
  userText: string;
  assistantText: string;
  characterName: string;
  contextSummary: string;
}

export function buildExtractionMessages(input: ExtractionPromptInput): ChatMessage[] {
  return [
    { role: 'system', content: EXTRACTION_SYSTEM_PROMPT },
    {
      role: 'user',
      content: `【当前上下文】\n${input.contextSummary}\n【对话记录】\n玩家：${input.userText}\n${input.characterName}：${input.assistantText}\n\n请根据以上对话输出 JSON。`,
    },
  ];
}

/* ══════════════════════════════ JSON 抽取解析与降级 ══════════════════════════════ */

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function num(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

function str(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function strArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  return value.filter((v): v is string => typeof v === 'string');
}

/** 把任意 JSON 值规整成合法的 ExtractionResult（字段缺失/类型错误时安全降级） */
export function normalizeExtraction(raw: unknown): ExtractionResult {
  if (!isRecord(raw)) return emptyExtraction(false);
  const base = emptyExtraction(raw.is_ooc === true);
  const elapsed = clamp(Math.round(num(raw.elapsed_minutes, 0)), 0, 1440 * 7);
  base.elapsed_minutes = elapsed;

  if (Array.isArray(raw.events)) {
    const events: ExtractionEvent[] = [];
    for (const item of raw.events) {
      if (!isRecord(item) || typeof item.type !== 'string' || item.type.length === 0) continue;
      const event: ExtractionEvent = {
        type: item.type,
        importance: clamp(num(item.importance, 1), 0.5, 2.0),
        confidence: clamp(num(item.confidence, 0.7), 0, 1),
      };
      const reason = str(item.reason);
      if (reason !== undefined) event.reason = reason;
      const quote = str(item.evidence_quote);
      if (quote !== undefined) event.evidence_quote = quote;
      events.push(event);
    }
    base.events = events;
  }

  if (isRecord(raw.emotion_suggestion)) {
    const e = raw.emotion_suggestion;
    const primary = str(e.primary)?.trim();
    if (primary) {
      const suggestion: EmotionSuggestion = {
        primary,
        intensity: clamp(num(e.intensity, 40), 0, 100),
      };
      if (typeof e.secondary === 'string' && e.secondary.trim().length > 0) suggestion.secondary = e.secondary.trim();
      if (typeof e.secondary === 'string' || e.secondary === null) suggestion.secondary = suggestion.secondary ?? null;
      if (typeof e.duration_turns === 'number' && Number.isFinite(e.duration_turns)) {
        suggestion.duration_turns = Math.max(1, Math.round(e.duration_turns));
      }
      if (typeof e.confidence === 'number' && Number.isFinite(e.confidence)) suggestion.confidence = clamp(e.confidence, 0, 1);
      base.emotion_suggestion = suggestion;
    }
  }

  if (isRecord(raw.memory_candidate)) {
    const m = raw.memory_candidate;
    const summary = str(m.summary)?.trim();
    if (summary) {
      const candidate: MemoryCandidate = {
        summary,
        tags: strArray(m.tags) ?? [],
        emotional_weight: clamp(num(m.emotional_weight, 2), 1, 5),
      };
      const loc = str(m.location_id);
      if (loc !== undefined) candidate.location_id = loc;
      base.memory_candidate = candidate;
    }
  }

  if (Array.isArray(raw.promise_updates)) {
    const updates: PromiseUpdate[] = [];
    for (const item of raw.promise_updates) {
      if (!isRecord(item)) continue;
      const action = item.action;
      if (action !== 'create' && action !== 'fulfill' && action !== 'cancel' && action !== 'break') continue;
      const update: PromiseUpdate = { action };
      if (typeof item.promise_id === 'string') update.promise_id = item.promise_id;
      if (typeof item.content === 'string') update.content = item.content;
      if (item.made_by === 'player' || item.made_by === 'character') update.made_by = item.made_by;
      if (typeof item.character_id === 'string') update.character_id = item.character_id;
      if (typeof item.target_day_offset === 'number' && Number.isFinite(item.target_day_offset)) {
        update.target_day_offset = Math.round(item.target_day_offset);
      }
      if (typeof item.target_time_minutes === 'number' && Number.isFinite(item.target_time_minutes)) {
        update.target_time_minutes = Math.round(item.target_time_minutes);
      }
      if (typeof item.duration_minutes === 'number' && Number.isFinite(item.duration_minutes)) {
        update.duration_minutes = Math.max(15, Math.round(item.duration_minutes));
      }
      if (typeof item.target_location_id === 'string' || item.target_location_id === null) {
        update.target_location_id = item.target_location_id;
      }
      updates.push(update);
    }
    base.promise_updates = updates;
  }

  if (Array.isArray(raw.flag_candidates)) {
    const flags: FlagCandidate[] = [];
    for (const item of raw.flag_candidates) {
      if (isRecord(item) && typeof item.flag === 'string' && item.flag.trim().length > 0) {
        const flag: FlagCandidate = { flag: item.flag.trim() };
        if (typeof item.confidence === 'number' && Number.isFinite(item.confidence)) flag.confidence = clamp(item.confidence, 0, 1);
        if (typeof item.reason === 'string') flag.reason = item.reason;
        flags.push(flag);
      }
    }
    base.flag_candidates = flags;
  }

  return base;
}

/** 从模型输出中提取 JSON；容忍代码块围栏与前后说明文字；解析失败返回 null */
export function parseExtractionJson(raw: string): ExtractionResult | null {
  if (typeof raw !== 'string') return null;
  let text = raw.trim();
  if (text.length === 0) return null;
  text = text.replace(/^\uFEFF/, '');
  // 去掉 ```json ... ``` 围栏
  const fence = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fence) text = fence[1].trim();
  const tryParse = (s: string): ExtractionResult | null => {
    try {
      return normalizeExtraction(JSON.parse(s));
    } catch {
      return null;
    }
  };
  const direct = tryParse(text);
  if (direct) return direct;
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start >= 0 && end > start) {
    return tryParse(text.slice(start, end + 1));
  }
  return null;
}

/* ══════════════════════════════ OpenAI 兼容网关 ══════════════════════════════ */

export interface OpenAiCompatibleGatewayConfig {
  /** 例如 https://api.openai.com/v1 或 http://127.0.0.1:11434/v1 */
  base_url: string;
  api_key?: string;
  model: string;
  /** 抽取使用的模型；缺省与主模型相同 */
  extraction_model?: string;
  temperature?: number;
  max_tokens?: number;
  timeout_ms?: number;
  extraction_timeout_ms?: number;
}

function combineSignals(timeoutMs: number, external?: AbortSignal): AbortSignal {
  const timeout = AbortSignal.timeout(Math.max(1000, timeoutMs));
  return external ? AbortSignal.any([external, timeout]) : timeout;
}

function chatCompletionsUrl(baseUrl: string): string {
  const base = baseUrl.replace(/\/+$/, '');
  return base.endsWith('/chat/completions') ? base : `${base}/chat/completions`;
}

function messageContent(data: unknown): string {
  if (!isRecord(data) || !Array.isArray(data.choices)) return '';
  const choice = data.choices[0];
  if (!isRecord(choice)) return '';
  if (isRecord(choice.message)) {
    const content = choice.message.content;
    if (typeof content === 'string') return content;
    // 某些兼容实现会把 content 拆成数组 [{type:'text', text:'...'}]
    if (Array.isArray(content)) {
      return content
        .map((part) => (isRecord(part) ? str(part.text) ?? '' : ''))
        .join('');
    }
  }
  if (typeof choice.text === 'string') return choice.text;
  return '';
}

/**
 * OpenAI 兼容（/chat/completions）流式网关。
 *  - streamChat：SSE 增量文本；服务端忽略 stream 字段时自动降级为一次性解析 JSON
 *  - complete：非流式补全
 *  - extract：调用抽取提示词并解析 JSON，任何解析/调用失败都返回安全空结果（降级）
 */
export class OpenAiCompatibleGateway implements LlmGateway {
  constructor(private readonly config: OpenAiCompatibleGatewayConfig) {
    if (!config.base_url) throw new Error('LLM base_url 不能为空');
    if (!config.model) throw new Error('LLM model 不能为空');
  }

  private headers(): Record<string, string> {
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (this.config.api_key) headers.Authorization = `Bearer ${this.config.api_key}`;
    return headers;
  }

  private async requestBody(messages: ChatMessage[], stream: boolean, options: LlmRequestOptions | undefined, model: string, temperature: number): Promise<Response> {
    const body: Record<string, unknown> = {
      model,
      messages: messages.map((m) => ({ role: m.role, content: m.content })),
      stream,
      temperature: options?.temperature ?? temperature,
    };
    if (options?.max_tokens !== undefined) body.max_tokens = options.max_tokens;
    else if (this.config.max_tokens !== undefined) body.max_tokens = this.config.max_tokens;

    const signal = combineSignals(this.config.timeout_ms ?? (stream ? 180000 : 60000), options?.signal);
    const res = await fetch(chatCompletionsUrl(this.config.base_url), {
      method: 'POST',
      headers: this.headers(),
      body: JSON.stringify(body),
      signal,
    });
    if (!res.ok) {
      let detail = '';
      try {
        detail = (await res.text()).slice(0, 500);
      } catch {
        // ignore
      }
      throw new Error(`LLM 请求失败: HTTP ${res.status}${detail ? ` - ${detail}` : ''}`);
    }
    return res;
  }

  async *streamChat(messages: ChatMessage[], options?: LlmRequestOptions): AsyncIterable<string> {
    const res = await this.requestBody(messages, true, options, this.config.model, this.config.temperature ?? 0.85);
    const contentType = res.headers.get('content-type') ?? '';
    if (!contentType.includes('text/event-stream') || !res.body) {
      // 兼容服务端忽略 stream 的情况
      const data = (await res.json()) as unknown;
      const content = messageContent(data);
      if (content) yield content;
      return;
    }

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let finished = false;

    const handleLine = (line: string): string | null => {
      const trimmed = line.trim();
      if (!trimmed.startsWith('data:')) return null;
      const payload = trimmed.slice(5).trim();
      if (payload === '' || payload === '[DONE]') {
        if (payload === '[DONE]') finished = true;
        return null;
      }
      try {
        const json = JSON.parse(payload) as unknown;
        if (!isRecord(json) || !Array.isArray(json.choices)) return null;
        const choice = json.choices[0];
        if (!isRecord(choice)) return null;
        const delta = isRecord(choice.delta) ? choice.delta : isRecord(choice.message) ? choice.message : {};
        const content = delta.content;
        if (typeof content === 'string' && content.length > 0) return content;
        return null;
      } catch {
        // 非 JSON 的 keep-alive 行直接忽略
        return null;
      }
    };

    try {
      while (!finished) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let newlineIndex = buffer.indexOf('\n');
        while (newlineIndex >= 0) {
          const line = buffer.slice(0, newlineIndex).replace(/\r$/, '');
          buffer = buffer.slice(newlineIndex + 1);
          const content = handleLine(line);
          if (content) yield content;
          if (finished) break;
          newlineIndex = buffer.indexOf('\n');
        }
      }
      if (!finished && buffer.trim().length > 0) {
        const content = handleLine(buffer);
        if (content) yield content;
      }
    } finally {
      try {
        await reader.cancel();
      } catch {
        // ignore
      }
    }
  }

  async complete(messages: ChatMessage[], options?: LlmRequestOptions): Promise<string> {
    const res = await this.requestBody(messages, false, options, this.config.model, this.config.temperature ?? 0.85);
    const data = (await res.json()) as unknown;
    return messageContent(data);
  }

  async extract(messages: ChatMessage[], options?: LlmRequestOptions): Promise<ExtractionResult> {
    try {
      const res = await this.requestBody(
        messages,
        false,
        { ...options, temperature: 0 },
        this.config.extraction_model ?? this.config.model,
        0,
      );
      const data = (await res.json()) as unknown;
      const content = messageContent(data);
      const parsed = parseExtractionJson(content);
      return parsed ?? emptyExtraction(false);
    } catch {
      // JSON 抽取降级：失败时不阻塞主流程，返回空抽取结果
      return emptyExtraction(false);
    }
  }
}

/* ══════════════════════════════ 离线 Mock 网关（演示/测试） ══════════════════════════════ */

export interface MockGatewayOptions {
  /** 每个分片之间的延迟（毫秒），默认 0；演示时可设 20~40 */
  chunkDelayMs?: number;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function extractCharacterName(messages: ChatMessage[]): string {
  for (const m of messages) {
    if (m.role !== 'system') continue;
    const match = m.content.match(/你是「([^」]+)」/);
    if (match) return match[1];
  }
  return '角色';
}

function lastUserMessage(messages: ChatMessage[]): string {
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].role === 'user') return messages[i].content;
  }
  return '';
}

function mockReply(name: string, messages: ChatMessage[], userText: string): string {
  const systemText = messages
    .filter((m) => m.role === 'system')
    .map((m) => m.content)
    .join('\n');
  const isPhone = systemText.includes('通道：手机');
  const busy = systemText.includes('回复偏简短、略显忙碌');
  const text = userText.trim();

  let core: string;
  if (/你好|嗨|hi\b|hello/i.test(text)) core = '嗯，我在。';
  else if (/对不起|抱歉/.test(text)) core = '……没关系，我知道你不是故意的。';
  else if (/方案|竞标|图纸|设计/.test(text)) core = '你也觉得这里还能再改改？我正卡在这一步。';
  else if (/拿铁|咖啡|喝点|奶茶/.test(text)) core = '这家的海盐焦糖拿铁还不错，你要不要也来一杯？';
  else if (/累|休息|辛苦/.test(text)) core = '有一点，不过快弄完了。你先别担心我。';
  else if (/喜欢|想你|约|见面/.test(text)) core = '……你突然这么说，我一时不知道怎么接。';
  else if (/[?？]/.test(text)) core = '让我想想……你说得有道理，不过我还需要一点时间。';
  else core = '我在听，你继续说。';

  if (isPhone) {
    return busy ? `${core.slice(0, 8)}…晚点回你。` : core;
  }
  return `${name}停下手里的动作，抬眼看向你：“${core}”`;
}

function mockExtractionFromMessages(messages: ChatMessage[]): ExtractionResult {
  const full = lastUserMessage(messages);
  const marker = '【对话记录】';
  const idx = full.indexOf(marker);
  const dialog = idx >= 0 ? full.slice(idx + marker.length) : full;
  const playerLine = dialog.split('\n').find((l) => l.trim().startsWith('玩家：'));
  const playerText = playerLine ? playerLine.trim().slice('玩家：'.length).trim() : dialog.trim();

  const base = emptyExtraction(false);
  base.elapsed_minutes = 5;

  const events: ExtractionEvent[] = [];
  if (/别急|陪你|安慰|辛苦|加油|担心|太累|累了/.test(playerText)) {
    events.push({
      type: 'emotional_support',
      importance: 1.2,
      confidence: 0.85,
      reason: '玩家耐心倾听并给予安慰',
      evidence_quote: playerText.slice(0, 80),
    });
  }
  if (/对不起|抱歉/.test(playerText)) {
    events.push({ type: 'apology', importance: 1.0, confidence: 0.8, reason: '玩家主动道歉', evidence_quote: playerText.slice(0, 80) });
  }
  if (/喜欢|想你|心动|抱抱/.test(playerText)) {
    events.push({ type: 'romantic_interaction', importance: 1.0, confidence: 0.8, reason: '带有浪漫意味的互动', evidence_quote: playerText.slice(0, 80) });
  }
  if (/谢谢|记得/.test(playerText)) {
    events.push({ type: 'remember_preference', importance: 1.0, confidence: 0.75, reason: '玩家记得并表达谢意', evidence_quote: playerText.slice(0, 80) });
  }
  base.events = events;

  if (/对不起|抱歉/.test(playerText)) {
    base.emotion_suggestion = { primary: 'moved', intensity: 35, duration_turns: 2 };
  } else if (/喜欢|想你|心动/.test(playerText)) {
    base.emotion_suggestion = { primary: 'shy', intensity: 40, duration_turns: 2 };
  } else if (/谢谢/.test(playerText)) {
    base.emotion_suggestion = { primary: 'happy', intensity: 25, duration_turns: 2 };
  }

  if (playerText.length >= 4) {
    base.memory_candidate = {
      summary: `玩家说：「${playerText.slice(0, 60)}」`,
      tags: [],
      emotional_weight: 2,
    };
  }

  if (/说好了|约好|答应|明天.{0,6}一起/.test(playerText)) {
    base.promise_updates = [
      {
        action: 'create',
        content: playerText.slice(0, 40),
        made_by: 'player',
        target_day_offset: 1,
        target_time_minutes: 900,
        duration_minutes: 60,
      },
    ];
  }
  return base;
}

/**
 * 离线演示用网关：不访问网络，生成简单的示例回复与关键词抽取。
 * 用于没有配置 LLM API Key 时跑通 UI 与完整游戏循环；正式游玩请使用 OpenAiCompatibleGateway。
 */
export class MockGateway implements LlmGateway {
  constructor(private readonly options: MockGatewayOptions = {}) {}

  async *streamChat(messages: ChatMessage[], options?: LlmRequestOptions): AsyncIterable<string> {
    const name = extractCharacterName(messages);
    const userText = lastUserMessage(messages);
    const systemText = messages
      .filter((m) => m.role === 'system')
      .map((m) => m.content)
      .join('\n');

    let reply: string;
    if (systemText.includes('出戏助手')) {
      reply = '（系统提示）收到，这不影响剧情。我们继续吧。';
    } else if (systemText.includes('后置抽取器')) {
      reply = JSON.stringify(mockExtractionFromMessages(messages));
    } else {
      reply = mockReply(name, messages, userText);
    }

    // 按字符切片，模拟流式
    const chunks: string[] = [];
    for (let i = 0; i < reply.length; i += 6) chunks.push(reply.slice(i, i + 6));
    for (const chunk of chunks) {
      if (options?.signal?.aborted) throw new Error('请求已取消');
      if (this.options.chunkDelayMs && this.options.chunkDelayMs > 0) await sleep(this.options.chunkDelayMs);
      yield chunk;
    }
  }

  async complete(messages: ChatMessage[]): Promise<string> {
    let out = '';
    for await (const chunk of this.streamChat(messages)) out += chunk;
    return out;
  }

  async extract(messages: ChatMessage[], options?: LlmRequestOptions): Promise<ExtractionResult> {
    try {
      // 流式输出仍可解析；直接用同一份提示词
      let out = '';
      for await (const chunk of this.streamChat(messages, options)) out += chunk;
      return parseExtractionJson(out) ?? mockExtractionFromMessages(messages);
    } catch {
      return mockExtractionFromMessages(messages);
    }
  }
}
