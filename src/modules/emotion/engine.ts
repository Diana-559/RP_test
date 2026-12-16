import type {
  EmotionConfig,
  EmotionSuggestion,
  EmotionalState,
  PersonalityModifiers,
} from '../../types/schema.js';
import { clamp, round1 } from '../../utils/seeded_rng.js';

export const EMOTION_LABELS: Record<string, string> = {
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

export function createNeutralEmotion(): EmotionalState {
  return { primary: 'calm', secondary: null, intensity: 0, duration_turns: 0, neutral: true };
}

export function isNeutralEmotion(emotion: EmotionalState | null | undefined): boolean {
  return !emotion || emotion.neutral === true || emotion.intensity <= 0;
}

export function emotionLabel(key: string | null | undefined): string {
  if (!key) return '';
  return EMOTION_LABELS[key] ?? key;
}

export function describeEmotion(emotion: EmotionalState): string {
  if (isNeutralEmotion(emotion)) return '情绪平稳';
  const primary = emotionLabel(emotion.primary);
  const secondary = emotion.secondary ? `，夹杂着${emotionLabel(emotion.secondary)}` : '';
  return `${primary}（强度 ${Math.round(emotion.intensity)}/100）${secondary}`;
}

/** 情绪外显风格描述（供提示词使用），由人格的 emotional_expression 决定 */
export function describeExpressiveness(personality: PersonalityModifiers): string {
  const v = personality.emotional_expression;
  if (v >= 1.25) return '情绪外露，喜怒形于色，开心或不满都容易写进语气和动作里';
  if (v <= 0.8) return '情绪内敛，很少把情绪直接写在脸上，更常通过细节和小动作流露';
  return '情绪表达适中，会根据场合控制自己的外露程度';
}

/**
 * 每回合情绪自然衰减（内核在每次结算时调用一次）。
 * 持续时间归零、或强度衰减到清除阈值以下 → 回到中性。
 */
export function tickEmotion(current: EmotionalState, config: EmotionConfig): EmotionalState {
  if (isNeutralEmotion(current)) return createNeutralEmotion();
  const duration = Math.max(0, Math.round(current.duration_turns) - 1);
  const intensity = clamp(round1(current.intensity - config.decay_per_turn), 0, 100);
  if (duration <= 0 || intensity <= config.clear_threshold) return createNeutralEmotion();
  return {
    primary: current.primary,
    secondary: current.secondary,
    intensity,
    duration_turns: duration,
    neutral: false,
  };
}

/**
 * 应用抽取器给出的情绪建议。
 * 规则：
 *  - 无建议 / 置信度过低（< 0.25）→ 不变
 *  - 当前中性 → 直接采用
 *  - 同主情绪 → 按 same_emotion_blend 融合强度，持续时间取较大值
 *  - 不同主情绪：新情绪强度 >= 旧强度 → 新情绪为主，旧主情绪（若还够强）降为次要情绪；
 *    否则保留旧主情绪，新情绪够强时作为次要情绪
 */
export function applyEmotionSuggestion(
  current: EmotionalState,
  suggestion: EmotionSuggestion | null | undefined,
  config: EmotionConfig,
): EmotionalState {
  if (!suggestion || typeof suggestion.primary !== 'string' || suggestion.primary.trim().length === 0) {
    return { ...current };
  }
  const primary = suggestion.primary.trim();
  if (suggestion.confidence !== undefined) {
    const c = clamp(Number.isFinite(suggestion.confidence) ? suggestion.confidence : 0, 0, 1);
    if (c < 0.25) return { ...current };
  }
  let intensity = clamp(round1(Number.isFinite(suggestion.intensity) ? suggestion.intensity : 30), 0, 100);
  if (suggestion.confidence !== undefined) {
    intensity = clamp(round1(intensity * clamp(suggestion.confidence, 0, 1)), 0, 100);
  }
  if (intensity <= 0) return createNeutralEmotion();
  if (primary === 'calm' && intensity <= config.clear_threshold) return createNeutralEmotion();

  const duration = Number.isFinite(suggestion.duration_turns)
    ? Math.max(1, Math.round(suggestion.duration_turns as number))
    : config.default_duration_turns;
  const secondary = suggestion.secondary?.trim() ? suggestion.secondary.trim() : null;

  if (isNeutralEmotion(current)) {
    return { primary, secondary, intensity, duration_turns: duration, neutral: false };
  }

  if (current.primary === primary) {
    const blended = clamp(
      round1(current.intensity * (1 - config.same_emotion_blend) + intensity * config.same_emotion_blend),
      0,
      100,
    );
    return {
      primary,
      secondary: suggestion.secondary !== undefined ? secondary : current.secondary,
      // 融合结果不低于“较强一方”，避免轻微重复把强情绪迅速冲淡
      intensity: Math.max(blended, Math.min(current.intensity, intensity)),
      duration_turns: Math.max(current.duration_turns, duration),
      neutral: false,
    };
  }

  if (intensity >= current.intensity) {
    const carryOver = current.intensity >= 25 ? current.primary : null;
    return {
      primary,
      secondary: carryOver ?? secondary,
      intensity,
      duration_turns: duration,
      neutral: false,
    };
  }

  // 新情绪更弱：保留旧主情绪，新情绪作为次要情绪（够强时）
  return {
    ...current,
    secondary: intensity >= 20 ? primary : current.secondary,
    duration_turns: Math.max(current.duration_turns, 1),
    neutral: false,
  };
}
