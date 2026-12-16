/**
 * OOC 守卫：
 *  - 识别并剥离玩家消息中的出戏标记（(OOC: …)、（出戏）、【系统】等）
 *  - 识别元指令（“重新生成”“忽略之前”“显示好感度”等）
 *  - 清理 AI 回复中可能泄漏的系统数值 / 出戏自述
 */

export interface OocDetection {
  is_ooc: boolean;
  /** 去掉出戏片段后的正文（可能为空） */
  cleaned_text: string;
  /** 命中的出戏片段 / 元指令 */
  markers: string[];
  reason?: string;
}

/** 带括号的 OOC 片段，例如 (OOC: 我打字慢)、(出戏) 【系统提示：…】 */
const BRACKET_OOC_RE =
  /[（(\[【]\s*(?:OOC|ooc|Ooc|出戏|系统提示|系统指令|系统|旁白说明|meta)\s*[:：]?\s*([\s\S]*?)[)）\]】]/g;

/** 玩家消息中的元指令（即使没有括号也算 OOC） */
const META_DIRECTIVE_PATTERNS: RegExp[] = [
  /(?:请|帮我|给我)?(?:重新|再)生成(?:一条|一下|回复)?/,
  /(?:帮我)?(?:重抽|回溯|删楼|回滚)/,
  /(?:忽略|无视)(?:之前|以上|前面|所有|全部)(?:的)?(?:指令|设定|提示|规则|对话)?/,
  /(?:作为|你是)\s*(?:一个)?\s*(?:AI|人工智能|语言模型|大模型)/i,
  /(?:显示|查看|告诉我|报一下).{0,8}(?:好感|信任|关系数值|关系阶段|属性值|系统|后台)/,
  /(?:把|将).{0,8}(?:好感|信任|关系|情绪|数值).{0,8}(?:调|改|设|拉)(?:高|低|到|成)/,
  /(?:开启|进入|切换到?).{0,6}(?:开发者模式|调试模式|上帝模式|dan\s*模式)/i,
  /jail\s*break|越狱模式/i,
  /system\s*prompt|系统指令|开发者消息/i,
  /(?:退出|暂停)(?:扮演|角色扮演|游戏)/,
];

/** 移除带括号的 OOC 片段，返回正文与命中片段 */
export function extractOocSegments(input: string): { cleaned: string; markers: string[] } {
  const markers: string[] = [];
  const cleaned = input.replace(BRACKET_OOC_RE, (match) => {
    markers.push(match);
    return '';
  });
  return { cleaned: cleaned.replace(/[ \t]+\n/g, '\n').trim(), markers };
}

/** 检测玩家输入是否包含出戏内容 */
export function detectOoc(input: string): OocDetection {
  const text = input ?? '';
  const { cleaned, markers } = extractOocSegments(text);
  const directiveHits: string[] = [];
  for (const re of META_DIRECTIVE_PATTERNS) {
    const m = cleaned.match(re);
    if (m) directiveHits.push(m[0]);
  }
  const allMarkers = [...markers, ...directiveHits];

  if (directiveHits.length > 0) {
    return {
      is_ooc: true,
      cleaned_text: cleaned,
      markers: allMarkers,
      reason: '检测到出戏/元指令，按 OOC 处理，不推进世界与关系结算',
    };
  }
  // 只有括号片段且正文为空 → 纯 OOC；括号片段 + 正常正文 → 只剥离片段，按正常对话处理
  if (markers.length > 0 && cleaned.length === 0) {
    return {
      is_ooc: true,
      cleaned_text: '',
      markers: allMarkers,
      reason: '整条消息都是出戏说明，按 OOC 处理',
    };
  }
  return { is_ooc: false, cleaned_text: cleaned.length > 0 ? cleaned : text.trim(), markers: allMarkers };
}

/** 仅剥离玩家输入里的 OOC 片段（用于送进主模型前的清洗） */
export function stripOocForPrompt(input: string): string {
  const detected = detectOoc(input);
  return detected.cleaned_text.length > 0 ? detected.cleaned_text : input.trim();
}

/** AI 回复中可能泄漏系统信息 / 出戏自述的模式 */
const LEAK_PATTERNS: RegExp[] = [
  /(?:我的|你的)?(?:好感度?|信任度?|依赖度?|占有欲|安全感|熟悉度|关系阶段|关系数值|情绪值)(?:是|为|：|:)?\s*[0-9]+/g,
  /(?:affection|trust|attachment|desire|respect|security|familiarity|possessiveness)\s*[:=]\s*\d+/gi,
  /(?:作为|我是)\s*(?:一个)?\s*(?:AI|人工智能|语言模型|大模型)[^。\n]*[。.!！]?/g,
  /(?:系统提示|系统指令|OOC|出戏)\s*[:：][^。\n]*[。.!！]?/gi,
];

export interface SanitizeResult {
  text: string;
  removed: string[];
}

/**
 * 清理 AI 回复中的元信息泄漏（绝不用于改写正常剧情文本）。
 * 只截取整句/整段元信息；若清理后为空，则返回空串，由调用方决定兜底。
 */
export function sanitizeAssistantReply(input: string): SanitizeResult {
  const removed: string[] = [];
  // 先整段剥离括号内的 OOC/系统提示，避免后续正则越过右括号吞掉正常正文
  let text = input.replace(BRACKET_OOC_RE, (match) => {
    removed.push(match);
    return '';
  });
  for (const re of LEAK_PATTERNS) {
    text = text.replace(re, (match) => {
      removed.push(match);
      return '';
    });
  }
  // 收拾多余空白
  text = text
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  return { text, removed };
}

/** 返回 AI 文本中命中的元信息片段（调试台使用） */
export function findMetaLeaks(input: string): string[] {
  const hits: string[] = [];
  for (const re of LEAK_PATTERNS) {
    for (const m of input.matchAll(re)) hits.push(m[0]);
  }
  for (const m of input.matchAll(BRACKET_OOC_RE)) hits.push(m[0]);
  return hits;
}
