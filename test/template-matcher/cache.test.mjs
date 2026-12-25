import test from 'node:test';
import assert from 'node:assert/strict';

import {
  DEFAULT_MAX_ENTRIES,
  createMatchCache,
  normalizeMatchCacheKey,
} from '../../src/template-matcher/cache.mjs';

test('createMatchCache 默认容量 4096、初始 stats 全零、同值输入命中同一结果引用', () => {
  const cache = createMatchCache();
  assert.equal(cache.maxEntries, DEFAULT_MAX_ENTRIES);
  assert.equal(DEFAULT_MAX_ENTRIES, 4096);
  assert.deepEqual(cache.stats(), { hits: 0, misses: 0, evictions: 0, size: 0 });

  const valueObj = { matched: true, tier: 2, matchTier: 'exactComponent' };
  const ret = cache.set('cs_abc|v1', valueObj);
  assert.strictEqual(ret, valueObj);

  const got = cache.get('cs_abc|v1');
  assert.strictEqual(got, valueObj);
  assert.strictEqual(cache.get('cs_abc|v1'), valueObj);
  assert.equal(cache.stats().hits, 2);
  assert.equal(cache.stats().misses, 0);
  assert.equal(cache.stats().size, 1);

  assert.equal(cache.get('missing-key'), undefined);
  assert.equal(cache.stats().misses, 1);
});

test('LRU 容量满时按最久未访问淘汰、get 命中刷新顺序、set 覆盖已有 key 不触发驱逐', () => {
  const cache = createMatchCache({ maxEntries: 3 });
  cache.set('a', { id: 'a' });
  cache.set('b', { id: 'b' });
  cache.set('c', { id: 'c' });
  assert.deepEqual(cache.stats(), { hits: 0, misses: 0, evictions: 0, size: 3 });

  const aHit = cache.get('a');
  assert.equal(aHit.id, 'a');
  assert.equal(cache.stats().hits, 1);
  assert.equal(cache.stats().size, 3);

  cache.set('d', { id: 'd' });
  assert.equal(cache.stats().evictions, 1);
  assert.equal(cache.stats().size, 3);
  assert.equal(cache.get('b'), undefined, 'b 是最久未访问项，应被驱逐');
  assert.equal(cache.stats().misses, 1);
  assert.equal(cache.get('a').id, 'a');
  assert.equal(cache.get('c').id, 'c');
  assert.equal(cache.get('d').id, 'd');
  assert.equal(cache.stats().evictions, 1);

  cache.set('a', { id: 'a-updated' });
  assert.equal(cache.get('a').id, 'a-updated');
  assert.equal(cache.stats().size, 3);
  assert.equal(cache.stats().evictions, 1, '覆盖已有 key 不增加 evictions');

  cache.set('e', { id: 'e' });
  assert.equal(cache.get('c'), undefined, 'a 刚被 set 刷新，c 最久未访问被淘汰');
  assert.equal(cache.get('a').id, 'a-updated');
  assert.equal(cache.get('d').id, 'd');
  assert.equal(cache.get('e').id, 'e');
  assert.equal(cache.stats().size, 3);
});

test('maxEntries 边界：1 时每次新键都驱逐上一键，非法 maxEntries 抛 RangeError', () => {
  const single = createMatchCache({ maxEntries: 1 });
  single.set('k1', 1);
  assert.equal(single.get('k1'), 1);
  single.set('k2', 2);
  assert.deepEqual(single.stats(), { hits: 1, misses: 0, evictions: 1, size: 1 });
  assert.equal(single.get('k1'), undefined);
  assert.equal(single.get('k2'), 2);

  for (const bad of [0, -1, 1.5, NaN, Infinity, '10', null]) {
    assert.throws(() => createMatchCache({ maxEntries: bad }), RangeError);
  }

  const big = createMatchCache();
  for (let i = 0; i < 10000; i += 1) big.set(`key-${i}`, i);
  assert.equal(big.stats().size, 4096);
  assert.equal(big.stats().evictions, 10000 - 4096);
  assert.equal(big.get('key-0'), undefined);
  assert.equal(big.get('key-9999'), 9999);
});

test('对象形态节点/样式键走 WeakMap：按对象引用命中同一结果、不占 LRU Map 容量、不触发 Map 驱逐', () => {
  const cache = createMatchCache({ maxEntries: 2 });
  const styleKey1 = { color: '#fff', fontSize: 12 };
  const styleKey2 = { color: '#000', fontSize: 14 };
  const v1 = { styleId: 101 };
  const v2 = { styleId: 102 };

  cache.set(styleKey1, v1);
  cache.set(styleKey2, v2);
  assert.strictEqual(cache.get(styleKey1), v1);
  assert.strictEqual(cache.get(styleKey2), v2);
  assert.equal(cache.stats().size, 0, 'WeakMap 项不占用 Map LRU 容量');
  assert.equal(cache.stats().evictions, 0);

  cache.set('str-a', 'A');
  cache.set('str-b', 'B');
  cache.set('str-c', 'C');
  assert.equal(cache.stats().size, 2);
  assert.equal(cache.stats().evictions, 1);
  assert.strictEqual(cache.get(styleKey1), v1, 'Map 驱逐不影响存活对象键的 WeakMap 项');

  assert.equal(cache.delete(styleKey2), true);
  assert.equal(cache.get(styleKey2), undefined);
  assert.equal(cache.has(styleKey1), true);

  cache.clear();
  assert.deepEqual(cache.stats(), { hits: 0, misses: 0, evictions: 0, size: 0 });
  assert.equal(cache.get(styleKey1), undefined);
});

test('normalizeMatchCacheKey 对键顺序不同的同值对象生成相同规范化字符串', () => {
  const k1 = { b: [1, 2], a: { y: true, x: 's' } };
  const k2 = { a: { x: 's', y: true }, b: [1, 2] };
  assert.equal(normalizeMatchCacheKey(k1), normalizeMatchCacheKey(k2));
  assert.notEqual(normalizeMatchCacheKey({ a: 1 }), normalizeMatchCacheKey({ a: 2 }));
});
test('M131 对抗回归：原始类型键按类型区分不碰撞（number/string/boolean/null/bigint/symbol）', () => {
  const cache = createMatchCache();
  cache.set(1, 'number-1');
  assert.equal(cache.get('1'), undefined, "数值键 1 不得与字符串键 '1' 碰撞");
  cache.set('1', 'string-1');
  assert.equal(cache.get(1), 'number-1');
  assert.equal(cache.get('1'), 'string-1');

  const cBool = createMatchCache();
  cBool.set(true, 'bool-true');
  assert.equal(cBool.get('true'), undefined);
  cBool.set(false, 'bool-false');
  assert.equal(cBool.get(true), 'bool-true');
  assert.equal(cBool.get(false), 'bool-false');

  const cNull = createMatchCache();
  cNull.set(null, 'null-val');
  assert.equal(cNull.get('null'), undefined);
  assert.equal(cNull.get(null), 'null-val');

  const cBig = createMatchCache();
  cBig.set(1n, 'bigint-1');
  assert.equal(cBig.get(1), undefined, 'bigint 键不得与 number 键碰撞');
  assert.equal(cBig.get(1n), 'bigint-1');

  const s1 = Symbol('k');
  const s2 = Symbol('k');
  const cSym = createMatchCache({ maxEntries: 2 });
  cSym.set(s1, 'sym1');
  cSym.set(s2, 'sym2');
  assert.equal(cSym.get(s1), 'sym1');
  assert.equal(cSym.get(s2), 'sym2', '不同 Symbol 实例不得碰撞（同描述也不等同）');
  assert.equal(cSym.stats().size, 0, 'Symbol 键不占 LRU Map 容量');

  assert.notEqual(normalizeMatchCacheKey(1), normalizeMatchCacheKey('1'));
  assert.notEqual(normalizeMatchCacheKey(1), normalizeMatchCacheKey(1n));
  assert.notEqual(normalizeMatchCacheKey(null), normalizeMatchCacheKey('null'));
  assert.notEqual(normalizeMatchCacheKey(true), normalizeMatchCacheKey('true'));
});

test('M131 对抗回归：嵌套非有限数/-0/Date/RegExp/符号键不碰撞', () => {
  assert.notEqual(normalizeMatchCacheKey({ x: NaN }), normalizeMatchCacheKey({ x: null }));
  assert.notEqual(normalizeMatchCacheKey({ x: Infinity }), normalizeMatchCacheKey({ x: null }));
  assert.notEqual(normalizeMatchCacheKey({ x: -Infinity }), normalizeMatchCacheKey({ x: Infinity }));
  assert.notEqual(normalizeMatchCacheKey({ x: -0 }), normalizeMatchCacheKey({ x: 0 }));
  assert.notEqual(normalizeMatchCacheKey({ d: new Date(0) }), normalizeMatchCacheKey({ d: new Date(1000) }));
  assert.notEqual(normalizeMatchCacheKey({ d: new Date(0) }), normalizeMatchCacheKey({ d: {} }));
  assert.notEqual(normalizeMatchCacheKey({ r: /a/g }), normalizeMatchCacheKey({ r: /a/i }));
  assert.notEqual(normalizeMatchCacheKey({ r: /a/g }), normalizeMatchCacheKey({ r: {} }));
  const symKey = Symbol('variant');
  assert.notEqual(
    normalizeMatchCacheKey({ a: 1, [symKey]: 'x' }),
    normalizeMatchCacheKey({ a: 1 }),
    '符号键属性不得被静默忽略',
  );
  assert.equal(
    normalizeMatchCacheKey({ s: new Set([1, 2]) }),
    normalizeMatchCacheKey({ s: new Set([2, 1]) }),
    'Set 插入序无关保持（同值集合同键）',
  );
  assert.equal(
    normalizeMatchCacheKey({ m: new Map([['a', 1], ['b', 2]]) }),
    normalizeMatchCacheKey({ m: new Map([['b', 2], ['a', 1]]) }),
    'Map 插入序无关保持（同值映射同键）',
  );

  const viaNormalize = createMatchCache({ normalizeKey: (k) => k });
  viaNormalize.set({ x: NaN }, 'nan-val');
  assert.equal(viaNormalize.get({ x: Infinity }), undefined, 'normalizeKey 路径同样区分 NaN/Infinity');
  assert.equal(viaNormalize.get({ x: NaN }), 'nan-val');
});

test('M200 补强：has() 不刷新 LRU 使用顺序（仅 get/set 刷新）', () => {
  const cache = createMatchCache({ maxEntries: 3 });
  cache.set('a', 'A');
  cache.set('b', 'B');
  cache.set('c', 'C');
  assert.equal(cache.has('a'), true);
  cache.set('d', 'D');
  assert.equal(cache.has('a'), false, 'has() 未刷新顺序时 a 仍是最久未访问项，应被驱逐');
  assert.equal(cache.has('b'), true);
  assert.deepEqual(cache.stats(), { hits: 0, misses: 0, evictions: 1, size: 3 });
});

test('M200 补强：normalizeKey 返回对象时按规范化结构同键；循环键经 normalizeKey 诚实抛 TypeError', () => {
  const byId = createMatchCache({ normalizeKey: (k) => ({ id: k.id }) });
  byId.set({ id: 7, tag: 'x' }, 'V2');
  assert.equal(byId.get({ tag: 'y', id: 7 }), 'V2', 'normalizeKey 归一后的对象应按结构同键命中');

  const identity = createMatchCache({ normalizeKey: (k) => k });
  const circular = {};
  circular.self = circular;
  assert.throws(() => identity.set(circular, 1), TypeError);
});
