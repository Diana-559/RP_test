/**
 * 确定性伪随机工具。
 * 随机行动抽签、天气流转、时间推进等必须使用这里提供的 seed 与 RNG，禁止直接调用 Math.random()。
 */

export type SeedPart = string | number | boolean | null | undefined;

function seedPartToString(part: SeedPart): string {
  if (part === null || part === undefined) return '';
  if (typeof part === 'number') {
    // 消除 -0 与浮点尾差，保证跨运行一致
    if (Object.is(part, -0)) return '0';
    return Number.isInteger(part) ? String(part) : part.toFixed(6);
  }
  return String(part);
}

/**
 * hashSeed(session_id, character_id, day, slot_index) 风格的多参数哈希。
 * FNV-1a 32 位 + 雪崩混合，结果为 [0, 2^32) 的无符号整数。
 */
export function hashSeed(...parts: SeedPart[]): number {
  const input = parts.map(seedPartToString).join('\u0001');
  let h = 0x811c9dc5 >>> 0;
  for (let i = 0; i < input.length; i++) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  // 雪崩混合，改善相邻 seed 的分布
  h ^= h >>> 16;
  h = Math.imul(h, 0x85ebca6b) >>> 0;
  h ^= h >>> 13;
  h = Math.imul(h, 0xc2b2ae35) >>> 0;
  h ^= h >>> 16;
  return h >>> 0;
}

export interface SeededRng {
  /** 下一个 [0, 1) 浮点数 */
  next(): number;
  /** [min, max] 闭区间整数 */
  int(min: number, max: number): number;
  /** [min, max) 浮点数 */
  float(min: number, max: number): number;
  /** 命中概率 p ∈ [0,1] */
  chance(p: number): boolean;
  /** 从非空数组中等概率取一个 */
  pick<T>(items: readonly T[]): T;
  /** 按权重取索引；权重 <=0 的候选被忽略；全部无效返回 -1 */
  weightedIndex(weights: readonly number[]): number;
  /** 按权重取一个元素；全部无效返回 undefined */
  weightedPick<T>(items: readonly T[], weightOf: (item: T) => number): T | undefined;
  /** 返回 [0,1) 的独立副本生成器（用于派生） */
  fork(salt: SeedPart): SeededRng;
}

/** mulberry32：小巧且足够稳定的 32 位 PRNG */
export function createRng(seed: number): SeededRng {
  let state = (seed >>> 0) || 0x9e3779b9;
  const next = (): number => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const rng: SeededRng = {
    next,
    int(min: number, max: number): number {
      const lo = Math.ceil(Math.min(min, max));
      const hi = Math.floor(Math.max(min, max));
      return lo + Math.floor(next() * (hi - lo + 1));
    },
    float(min: number, max: number): number {
      return min + next() * (max - min);
    },
    chance(p: number): boolean {
      if (p <= 0) return false;
      if (p >= 1) return true;
      return next() < p;
    },
    pick<T>(items: readonly T[]): T {
      if (items.length === 0) throw new Error('pick: 不能从空数组取值');
      return items[Math.min(items.length - 1, Math.floor(next() * items.length))];
    },
    weightedIndex(weights: readonly number[]): number {
      let total = 0;
      for (const w of weights) {
        if (Number.isFinite(w) && w > 0) total += w;
      }
      if (total <= 0) return -1;
      let roll = next() * total;
      for (let i = 0; i < weights.length; i++) {
        const w = weights[i];
        if (!Number.isFinite(w) || w <= 0) continue;
        roll -= w;
        if (roll < 0) return i;
      }
      // 浮点误差兜底：返回最后一个有效权重
      for (let i = weights.length - 1; i >= 0; i--) {
        if (weights[i] > 0) return i;
      }
      return -1;
    },
    weightedPick<T>(items: readonly T[], weightOf: (item: T) => number): T | undefined {
      if (items.length === 0) return undefined;
      const weights = items.map(weightOf);
      const idx = rng.weightedIndex(weights);
      return idx < 0 ? undefined : items[idx];
    },
    fork(salt: SeedPart): SeededRng {
      return createRng(hashSeed(seed, salt));
    },
  };
  return rng;
}

export function makeRng(...parts: SeedPart[]): SeededRng {
  return createRng(hashSeed(...parts));
}

/** 蓝图中的 weightedPickWithSeed：候选带 weight 字段，返回被选中的候选（无有效候选返回 undefined）。 */
export function weightedPickWithSeed<T extends { weight: number }>(
  candidates: readonly T[],
  seed: number,
): T | undefined {
  return createRng(seed).weightedPick(candidates, (c) => c.weight);
}

/** 蓝图中的 pickDurationWithSeed：在 [min, max] 闭区间内按 seed 取时长。 */
export function pickDurationWithSeed(range: [number, number], seed: number): number {
  const min = Math.max(1, Math.round(Math.min(range[0], range[1])));
  const max = Math.max(min, Math.round(Math.max(range[0], range[1])));
  return createRng(seed).int(min, max);
}

export function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

/** 四舍五入到 1 位小数（关系属性精度）。 */
export function round1(value: number): number {
  return Math.round(value * 10) / 10;
}
