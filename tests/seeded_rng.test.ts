import test from 'node:test';
import assert from 'node:assert/strict';
import {
  hashSeed,
  createRng,
  makeRng,
  weightedPickWithSeed,
  pickDurationWithSeed,
  clamp,
  round1,
} from '../src/utils/seeded_rng.js';

test('hashSeed 对相同输入稳定，对不同输入敏感', () => {
  const a = hashSeed('session_1', 'char_lin', 3, 12);
  const b = hashSeed('session_1', 'char_lin', 3, 12);
  assert.equal(a, b);
  assert.equal(Number.isInteger(a), true);
  assert.ok(a >= 0 && a < 2 ** 32);
  assert.notEqual(hashSeed('session_1', 'char_lin', 3, 12), hashSeed('session_1', 'char_lin', 3, 13));
  assert.notEqual(hashSeed('a', 'b'), hashSeed('ab', ''));
  assert.notEqual(hashSeed('x', 1.5), hashSeed('x', 1.500001));
  // 分隔符注入不同结果
  assert.notEqual(hashSeed('a|b'), hashSeed('a', 'b'));
});

test('mulberry32 PRNG 可复现', () => {
  const seq1 = Array.from({ length: 20 }, () => createRng(12345).next());
  // 每次新建只取第一个值，必须全部相同
  assert.equal(new Set(seq1).size, 1);
  const rngA = createRng(12345);
  const rngB = createRng(12345);
  const a = Array.from({ length: 50 }, () => rngA.next());
  const b = Array.from({ length: 50 }, () => rngB.next());
  assert.deepEqual(a, b);
  assert.ok(a.every((v) => v >= 0 && v < 1));
  const c = Array.from({ length: 50 }, () => createRng(54321).next());
  assert.notDeepEqual(a, c);
});

test('int / pick / chance 的范围与边界', () => {
  const rng = createRng(7);
  for (let i = 0; i < 500; i++) {
    const n = rng.int(3, 8);
    assert.ok(Number.isInteger(n) && n >= 3 && n <= 8);
  }
  assert.equal(rng.int(4, 4), 4);
  // 反向参数也能处理
  const rev = createRng(9);
  for (let i = 0; i < 50; i++) {
    const n = rev.int(8, 3);
    assert.ok(n >= 3 && n <= 8);
  }
  assert.equal(rng.chance(0), false);
  assert.equal(rng.chance(1), true);
  assert.equal(rng.pick(['only']), 'only');
  assert.throws(() => rng.pick([]));
});

test('weightedPick / weightedPickWithSeed 确定性且忽略非正权重', () => {
  const candidates = [
    { id: 'a', weight: 1 },
    { id: 'b', weight: 0 },
    { id: 'c', weight: 3 },
  ];
  for (let seed = 0; seed < 100; seed++) {
    const first = weightedPickWithSeed(candidates, seed);
    const second = weightedPickWithSeed(candidates, seed);
    assert.equal(first?.id, second?.id);
    assert.notEqual(first?.id, 'b');
  }
  // 同一 seed 分布应覆盖全部有效候选
  const seen = new Set<string>();
  for (let seed = 0; seed < 300; seed++) {
    seen.add(weightedPickWithSeed(candidates, seed)!.id);
  }
  assert.deepEqual([...seen].sort(), ['a', 'c']);
  assert.equal(weightedPickWithSeed([{ id: 'x', weight: 0 }], 1), undefined);
  assert.equal(weightedPickWithSeed([], 1), undefined);

  const rng = createRng(42);
  const picked = rng.weightedPick(candidates, (c) => c.weight);
  assert.ok(picked && picked.id !== 'b');
  assert.equal(rng.weightedIndex([0, 0, 0]), -1);
});

test('pickDurationWithSeed 始终落在区间内且时长归整', () => {
  for (let seed = 0; seed < 200; seed++) {
    const d = pickDurationWithSeed([15, 45], seed);
    assert.ok(Number.isInteger(d) && d >= 15 && d <= 45);
  }
  const clampedMin = pickDurationWithSeed([-5, 3], 1);
  assert.ok(clampedMin >= 1 && clampedMin <= 3);
  assert.equal(pickDurationWithSeed([60, 20], 1) >= 20 && pickDurationWithSeed([60, 20], 1) <= 60, true);
});

test('fork 派生独立可复现', () => {
  const a = makeRng('session', 'lin', 1, 900).fork('weather');
  const b = makeRng('session', 'lin', 1, 900).fork('weather');
  assert.deepEqual(
    Array.from({ length: 10 }, () => a.next()),
    Array.from({ length: 10 }, () => b.next()),
  );
});

test('clamp 与 round1', () => {
  assert.equal(clamp(5, 0, 10), 5);
  assert.equal(clamp(-1, 0, 10), 0);
  assert.equal(clamp(11, 0, 10), 10);
  assert.equal(round1(1.25), 1.3);
  assert.equal(round1(1.24), 1.2);
  assert.equal(round1(-1.25), -1.2);
});
