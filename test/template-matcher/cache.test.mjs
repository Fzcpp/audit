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
