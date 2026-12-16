import type { DeepPartial } from '../../types/schema.js';

/**
 * 三层配置合并规则（GlobalDefaults → extends[0..N] → card.json）：
 *  - 普通对象：深度递归合并（Deep Merge）
 *  - 带唯一键的对象数组（如 fixed_routines 按 routine_id、custom_events 按 key）：
 *    同键深度合并（后层覆盖同名字段），新键追加，保留原顺序
 *  - 纯字符串数组（如 enabled_modules、triggers）与其他无唯一键数组：后者直接覆盖前者
 */

export const DEFAULT_IDENTITY_KEYS = [
  'routine_id',
  'key',
  'id',
  'activity_id',
  'secret_id',
  'promise_id',
  'memory_id',
  'override_id',
  'event_id',
] as const;

export interface MergeOptions {
  /** 可用于识别数组元素唯一键的字段名（按顺序尝试） */
  identityKeys?: readonly string[];
}

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/** 深拷贝普通 JSON 值（对象 / 数组 / 原始值），不保留函数与类实例。 */
export function cloneValue<T>(value: T): T {
  if (Array.isArray(value)) {
    return value.map((item) => cloneValue(item)) as unknown as T;
  }
  if (isPlainObject(value)) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = cloneValue(v);
    }
    return out as T;
  }
  return value;
}

function findIdentityKey(items: readonly unknown[], preferred: readonly string[]): string | null {
  if (items.length === 0) return null;
  if (!items.every(isPlainObject)) return null;
  for (const key of preferred) {
    if (items.every((item) => typeof (item as Record<string, unknown>)[key] === 'string' && (item as Record<string, unknown>)[key] !== '')) {
      return key;
    }
  }
  return null;
}

function mergeArrays(base: unknown[] | undefined, patch: unknown[], preferred: readonly string[]): unknown[] {
  if (!Array.isArray(base) || patch.length === 0) {
    return cloneValue(patch);
  }
  const patchKey = findIdentityKey(patch, preferred);
  const baseKey = findIdentityKey(base, preferred);
  const key = patchKey && baseKey && patchKey === baseKey ? patchKey : null;
  if (!key) {
    // 纯字符串数组 / 无唯一键数组：后者直接覆盖前者
    return cloneValue(patch);
  }

  const result = base.map((item) => cloneValue(item));
  const indexByKey = new Map<string, number>();
  result.forEach((item, i) => {
    if (isPlainObject(item) && typeof item[key] === 'string') indexByKey.set(item[key] as string, i);
  });

  for (const patchItem of patch) {
    if (!isPlainObject(patchItem) || typeof patchItem[key] !== 'string') {
      result.push(cloneValue(patchItem));
      continue;
    }
    const k = patchItem[key] as string;
    const existingIndex = indexByKey.get(k);
    if (existingIndex === undefined) {
      indexByKey.set(k, result.length);
      result.push(cloneValue(patchItem));
    } else {
      result[existingIndex] = mergeValue(result[existingIndex], patchItem, preferred);
    }
  }
  return result;
}

function mergeValue(base: unknown, patch: unknown, preferred: readonly string[]): unknown {
  if (patch === undefined) return cloneValue(base);
  if (Array.isArray(patch)) {
    return mergeArrays(Array.isArray(base) ? base : undefined, patch, preferred);
  }
  if (isPlainObject(patch)) {
    const baseObj = isPlainObject(base) ? base : {};
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(baseObj)) out[k] = cloneValue(v);
    for (const [k, v] of Object.entries(patch)) {
      out[k] = mergeValue(baseObj[k], v, preferred);
    }
    return out;
  }
  return patch;
}

/**
 * 将 patch 深度合并进 base，返回全新对象（不修改入参）。
 * 当 patch 中某字段为 undefined 时保留 base 的值。
 */
export function deepMerge<T>(base: T, patch: DeepPartial<T> | Partial<T> | undefined, options: MergeOptions = {}): T {
  const preferred = options.identityKeys ?? DEFAULT_IDENTITY_KEYS;
  return mergeValue(base, patch, preferred) as T;
}

/** 依次合并多个 patch（后者优先）。 */
export function mergeMany<T>(base: T, patches: Array<DeepPartial<T> | Partial<T> | undefined>, options: MergeOptions = {}): T {
  let result = cloneValue(base);
  for (const patch of patches) {
    if (patch === undefined) continue;
    result = deepMerge(result, patch, options);
  }
  return result;
}
