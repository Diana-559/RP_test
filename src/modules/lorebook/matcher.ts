import type { ChatMessage, LoreEntry } from '../../types/schema.js';

export interface LoreMatch {
  entry: LoreEntry;
  /** 命中的触发词 */
  matched_terms: string[];
  score: number;
}

export interface LoreMatchOptions {
  /** 只匹配这些角色（词条 character_ids 为空表示全局词条） */
  characterIds?: readonly string[];
  /** 最多返回条数，默认 3 */
  maxEntries?: number;
}

/** 取最近 rounds 轮（一轮 = 一条 user + 其后的 assistant 回复）的对话文本，按时间正序拼接 */
export function lastTurnsText(history: readonly ChatMessage[], rounds = 2): string {
  if (rounds <= 0) return '';
  const picked: ChatMessage[] = [];
  let userCount = 0;
  for (let i = history.length - 1; i >= 0; i--) {
    const msg = history[i];
    if (msg.role === 'system') continue;
    picked.push(msg);
    if (msg.role === 'user') {
      userCount += 1;
      if (userCount >= rounds) break;
    }
  }
  return picked
    .reverse()
    .map((m) => m.content)
    .join('\n');
}

/**
 * 世界书匹配：
 *  - always_active 词条直接命中
 *  - 其余按 triggers 在最近对话文本中的命中数 + priority 排序
 *  - 同分时按 priority、再按 key 稳定排序
 */
export function matchLorebook(
  entries: readonly LoreEntry[],
  recentText: string,
  options: LoreMatchOptions = {},
): LoreMatch[] {
  const text = recentText.toLowerCase();
  const characterIds = options.characterIds;
  const maxEntries = Math.max(0, options.maxEntries ?? 3);
  if (maxEntries === 0) return [];

  const matches: LoreMatch[] = [];
  const seen = new Set<string>();
  for (const entry of entries) {
    if (seen.has(entry.key)) continue;
    if (entry.character_ids && entry.character_ids.length > 0) {
      if (!characterIds || !entry.character_ids.some((id) => characterIds.includes(id))) continue;
    }
    const matched = (entry.triggers ?? []).filter((t) => typeof t === 'string' && t.length > 0 && text.includes(t.toLowerCase()));
    const priority = entry.priority ?? 0;
    if (!entry.always_active && matched.length === 0) continue;
    seen.add(entry.key);
    matches.push({
      entry,
      matched_terms: matched,
      score: priority + matched.length * 10 + (entry.always_active ? 5 : 0),
    });
  }

  matches.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    const pa = a.entry.priority ?? 0;
    const pb = b.entry.priority ?? 0;
    if (pb !== pa) return pb - pa;
    return a.entry.key.localeCompare(b.entry.key);
  });
  return matches.slice(0, maxEntries);
}

/** 便捷入口：直接按最近 rounds 轮对话匹配 */
export function matchLorebookForHistory(
  entries: readonly LoreEntry[],
  history: readonly ChatMessage[],
  options: LoreMatchOptions & { rounds?: number } = {},
): LoreMatch[] {
  const text = lastTurnsText(history, options.rounds ?? 2);
  return matchLorebook(entries, text, options);
}
