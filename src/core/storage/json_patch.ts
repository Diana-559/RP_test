import type { JsonPatchOperation } from '../../types/schema.js';

/**
 * 轻量 JSON Patch（RFC6902 子集）：add / remove / replace。
 * 用于快照之间的增量存储。只处理纯 JSON 数据，不引入第三方依赖。
 */

export function escapePointerToken(token: string): string {
  return token.replace(/~/g, '~0').replace(/\//g, '~1');
}

export function unescapePointerToken(token: string): string {
  return token.replace(/~1/g, '/').replace(/~0/g, '~');
}

function tokensOf(path: string): string[] {
  if (path === '') return [];
  if (!path.startsWith('/')) throw new Error(`非法 JSON Pointer: ${path}`);
  return path.slice(1).split('/').map(unescapePointerToken);
}

function pointerOf(tokens: string[]): string {
  return tokens.length === 0 ? '' : '/' + tokens.map(escapePointerToken).join('/');
}

function isContainer(value: unknown): value is Record<string, unknown> | unknown[] {
  return typeof value === 'object' && value !== null;
}

function deepEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== typeof b) return false;
  if (Array.isArray(a) && Array.isArray(b)) {
    if (a.length !== b.length) return false;
    return a.every((item, i) => deepEqual(item, b[i]));
  }
  if (isContainer(a) && isContainer(b) && !Array.isArray(a) && !Array.isArray(b)) {
    const ak = Object.keys(a);
    const bk = Object.keys(b);
    if (ak.length !== bk.length) return false;
    return ak.every((k) => Object.prototype.hasOwnProperty.call(b, k) && deepEqual(a[k], (b as Record<string, unknown>)[k]));
  }
  return false;
}

function cloneDeep<T>(value: T): T {
  if (Array.isArray(value)) return value.map((v) => cloneDeep(v)) as unknown as T;
  if (isContainer(value)) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) out[k] = cloneDeep(v);
    return out as T;
  }
  return value;
}

function diffValue(prev: unknown, next: unknown, pathTokens: string[], ops: JsonPatchOperation[]): void {
  if (deepEqual(prev, next)) return;

  // 顶层或类型不同：整体替换
  if (!isContainer(prev) || !isContainer(next)) {
    ops.push({ op: 'replace', path: pointerOf(pathTokens), value: cloneDeep(next) });
    return;
  }

  if (Array.isArray(prev) && Array.isArray(next)) {
    const common = Math.min(prev.length, next.length);
    for (let i = 0; i < common; i++) {
      diffValue(prev[i], next[i], [...pathTokens, String(i)], ops);
    }
    if (next.length > prev.length) {
      for (let i = common; i < next.length; i++) {
        ops.push({ op: 'add', path: pointerOf([...pathTokens, String(i)]), value: cloneDeep(next[i]) });
      }
    } else if (next.length < prev.length) {
      // 从尾部往前删，避免索引位移
      for (let i = prev.length - 1; i >= next.length; i--) {
        ops.push({ op: 'remove', path: pointerOf([...pathTokens, String(i)]) });
      }
    }
    return;
  }

  if (!Array.isArray(prev) && !Array.isArray(next)) {
    const prevKeys = Object.keys(prev);
    const nextKeys = Object.keys(next);
    for (const key of prevKeys) {
      if (!Object.prototype.hasOwnProperty.call(next, key)) {
        ops.push({ op: 'remove', path: pointerOf([...pathTokens, key]) });
      }
    }
    for (const key of nextKeys) {
      if (!Object.prototype.hasOwnProperty.call(prev, key)) {
        ops.push({ op: 'add', path: pointerOf([...pathTokens, key]), value: cloneDeep(next[key]) });
      } else {
        diffValue(prev[key], next[key], [...pathTokens, key], ops);
      }
    }
    return;
  }

  // 数组 ↔ 对象：整体替换
  ops.push({ op: 'replace', path: pointerOf(pathTokens), value: cloneDeep(next) });
}

/** 生成把 prev 变为 next 的 JSON Patch 操作列表。 */
export function generateJsonPatch(prev: unknown, next: unknown): JsonPatchOperation[] {
  const ops: JsonPatchOperation[] = [];
  if (deepEqual(prev, next)) return ops;
  if (!isContainer(prev) || !isContainer(next)) {
    ops.push({ op: 'replace', path: '', value: cloneDeep(next) });
    return ops;
  }
  diffValue(prev, next, [], ops);
  return ops;
}

function resolveParent(root: unknown, tokens: string[]): { parent: unknown; key: string } {
  let current: unknown = root;
  for (let i = 0; i < tokens.length - 1; i++) {
    const token = tokens[i];
    if (Array.isArray(current)) {
      const idx = Number(token);
      if (!Number.isInteger(idx) || idx < 0 || idx >= current.length) {
        throw new Error(`JSON Patch 路径越界: ${tokens.join('/')}`);
      }
      current = current[idx];
    } else if (isContainer(current)) {
      if (!(token in current)) throw new Error(`JSON Patch 路径不存在: ${tokens.join('/')}`);
      current = (current as Record<string, unknown>)[token];
    } else {
      throw new Error(`JSON Patch 路径类型错误: ${tokens.join('/')}`);
    }
  }
  if (!isContainer(current)) throw new Error(`JSON Patch 父节点不是容器: ${tokens.join('/')}`);
  return { parent: current, key: tokens[tokens.length - 1] ?? '' };
}

function setAt(root: unknown, tokens: string[], value: unknown, mode: 'add' | 'replace'): unknown {
  if (tokens.length === 0) {
    if (mode === 'replace') return cloneDeep(value);
    return cloneDeep(value);
  }
  const { parent, key } = resolveParent(root, tokens);
  if (Array.isArray(parent)) {
    if (key === '-') {
      if (mode === 'replace') throw new Error('replace 不能使用 "-" 索引');
      parent.push(cloneDeep(value));
      return root;
    }
    const idx = Number(key);
    if (!Number.isInteger(idx) || idx < 0) throw new Error(`JSON Patch 数组索引非法: ${key}`);
    if (mode === 'add') {
      if (idx > parent.length) throw new Error(`JSON Patch 数组 add 越界: ${idx}`);
      parent.splice(idx, 0, cloneDeep(value));
    } else {
      if (idx >= parent.length) throw new Error(`JSON Patch 数组 replace 越界: ${idx}`);
      parent[idx] = cloneDeep(value);
    }
    return root;
  }
  const obj = parent as Record<string, unknown>;
  if (mode === 'replace' && !Object.prototype.hasOwnProperty.call(obj, key)) {
    throw new Error(`JSON Patch replace 目标不存在: ${key}`);
  }
  obj[key] = cloneDeep(value);
  return root;
}

function removeAt(root: unknown, tokens: string[]): unknown {
  if (tokens.length === 0) throw new Error('JSON Patch 不能删除根节点');
  const { parent, key } = resolveParent(root, tokens);
  if (Array.isArray(parent)) {
    const idx = Number(key);
    if (!Number.isInteger(idx) || idx < 0 || idx >= parent.length) {
      throw new Error(`JSON Patch remove 越界: ${key}`);
    }
    parent.splice(idx, 1);
    return root;
  }
  const obj = parent as Record<string, unknown>;
  if (!Object.prototype.hasOwnProperty.call(obj, key)) {
    throw new Error(`JSON Patch remove 目标不存在: ${key}`);
  }
  delete obj[key];
  return root;
}

/** 应用 JSON Patch（不修改入参 base，返回新对象）。 */
export function applyJsonPatch<T>(base: T, operations: readonly JsonPatchOperation[]): T {
  let result: unknown = cloneDeep(base);
  for (const op of operations) {
    const tokens = tokensOf(op.path);
    switch (op.op) {
      case 'add':
        result = setAt(result, tokens, op.value, 'add');
        break;
      case 'replace':
        result = setAt(result, tokens, op.value, 'replace');
        break;
      case 'remove':
        result = removeAt(result, tokens);
        break;
      default: {
        const exhaustive: never = op.op;
        throw new Error(`不支持的 JSON Patch 操作: ${String(exhaustive)}`);
      }
    }
  }
  return result as T;
}
