import test from 'node:test';
import assert from 'node:assert/strict';

import {
  createMatchCache,
  normalizeMatchCacheKey,
} from '../../src/template-matcher/cache.mjs';

test('M1087 大批量插入按 LRU 顺序只淘汰最久未访问项，存活集精确', () => {
  const cache = createMatchCache({ maxEntries: 5 });
  for (let i = 0; i < 12; i += 1) cache.set(`k-${i}`, `v-${i}`);
  // 插入序 k-0..k-11，容量 5 时仅 k-7..k-11 存活（每多插一项淘汰最旧一项）。
  assert.equal(cache.stats().size, 5);
  assert.equal(cache.stats().evictions, 7);
  for (let i = 0; i < 7; i += 1) {
    assert.equal(cache.has(`k-${i}`), false, `k-${i} 应被淘汰`);
  }
  for (let i = 7; i < 12; i += 1) {
    assert.equal(cache.get(`k-${i}`), `v-${i}`, `k-${i} 应存活且值精确`);
  }
  // 全部是 get 命中刷新了使用顺序：按 k-7..k-11 顺序逐个 get 后，最久未访问应回到 k-7。
  cache.set('k-12', 'v-12');
  assert.equal(cache.has('k-7'), false, '逐个 get 命中后最久未访问仍是 k-7，应被淘汰');
  assert.equal(cache.get('k-12'), 'v-12');
  assert.equal(cache.stats().size, 5);
});

test('M1087 get 命中精确刷新淘汰对象：热点键在多轮洪峰下存活，冷键被淘汰', () => {
  const cache = createMatchCache({ maxEntries: 3 });
  cache.set('hot', 'HOT');
  cache.set('a', 'A');
  cache.set('b', 'B');
  assert.equal(cache.get('hot'), 'HOT');
  cache.set('c', 'C');
  assert.equal(cache.has('a'), false, 'a 最久未访问，应被淘汰');
  assert.equal(cache.get('hot'), 'HOT');
  cache.set('d', 'D');
  assert.equal(cache.has('b'), false, '此轮最久未访问应是 b');
  assert.equal(cache.get('hot'), 'HOT');
  cache.set('e', 'E');
  assert.equal(cache.has('c'), false, '此轮最久未访问应是 c');
  assert.equal(cache.get('hot'), 'HOT');
  assert.equal(cache.stats().size, 3);
  assert.equal(cache.stats().evictions, 3);
  assert.deepEqual(
    ['hot', 'a', 'b', 'c', 'd', 'e'].filter((k) => cache.has(k)),
    ['hot', 'd', 'e'],
  );
});

test('M1087 重复 set 同一键（含 normalizeKey 结构键）从不超出容量且总是返回最新值', () => {
  const cache = createMatchCache({ maxEntries: 2 });
  for (let i = 0; i < 50; i += 1) cache.set('only', i);
  assert.equal(cache.stats().size, 1);
  assert.equal(cache.stats().evictions, 0);
  assert.equal(cache.get('only'), 49);

  const byShape = createMatchCache({ normalizeKey: (k) => ({ id: k.id }) });
  byShape.set({ id: 1, tag: 'x' }, 'V1');
  for (let i = 0; i < 10; i += 1) byShape.set({ id: 1, tag: `t${i}` }, `Vn${i}`);
  assert.equal(byShape.stats().size, 1, '同一 normalizeKey 结构键重复 set 不应新增条目');
  assert.equal(byShape.get({ id: 1, tag: 'other' }), 'Vn9');
});

test('M1087 delete/clear 后陈旧值永不返回：get 为 undefined 且重新 set 只存新值', () => {
  const cache = createMatchCache({ maxEntries: 3 });
  const keyObj = { shape: 'cs_1' };
  cache.set(keyObj, 'stale-object');
  assert.equal(cache.get(keyObj), 'stale-object');
  assert.equal(cache.delete(keyObj), true);
  assert.equal(cache.get(keyObj), undefined, 'delete 后不得再返回旧值');
  cache.set(keyObj, 'fresh-object');
  assert.equal(cache.get(keyObj), 'fresh-object');

  cache.set('plain', 'stale-scan');
  assert.equal(cache.delete('plain'), true);
  cache.set('plain', 'fresh-scan');
  assert.equal(cache.get('plain'), 'fresh-scan');

  const sym = Symbol('victim');
  cache.set(sym, 'stale-sym');
  assert.equal(cache.get(sym), 'stale-sym');
  assert.equal(cache.delete(sym), true);
  assert.equal(cache.get(sym), undefined, 'Symbol 键 delete 后不得再返回旧值');
  cache.clear();
  assert.deepEqual(cache.stats(), { hits: 0, misses: 0, evictions: 0, size: 0 });
  assert.equal(cache.get(keyObj), undefined, 'clear 后对象键不得再返回旧值');
  assert.equal(cache.get(sym), undefined, 'clear 后 Symbol 键不得再返回旧值');
});

test('M1087 类型/分隔符/函数/符号/稀疏数组键永不碰撞：每键只返回自身精确值', () => {
  const cache = createMatchCache({ maxEntries: 64 });
  const pairs = [
    [1, 'num-1'],
    ['1', 'str-1'],
    [1n, 'bigint-1'],
    [true, 'bool-true'],
    ['true', 'str-true'],
    [null, 'null'],
    ['null', 'str-null'],
    [undefined, 'undefined'],
    [NaN, 'nan'],
    ['NaN', 'str-nan'],
  ];
  for (const [k, v] of pairs) cache.set(k, v);
  for (const [k, v] of pairs) assert.equal(cache.get(k), v, `键 ${String(k)} 必须返回自身值`);

  const structural = [
    [{ a: 1 }, { a: 1, cb: () => 1 }],
    [[1, 2], [1, 2, undefined]],
    [[,], [undefined]],
  ];
  for (const [left, right] of structural) {
    assert.notEqual(
      normalizeMatchCacheKey(left),
      normalizeMatchCacheKey(right),
      '结构不同（含函数属性/稀疏洞）不得生成相同键',
    );
  }
  const fnA = function cb() { return 1; };
  const fnB = function cb() { return 2; };
  assert.notEqual(
    normalizeMatchCacheKey({ a: 1, cb: fnA }),
    normalizeMatchCacheKey({ a: 1, cb: fnB }),
    '不同函数引用不得碰撞',
  );
  assert.equal(
    normalizeMatchCacheKey({ a: 1, cb: fnA }),
    normalizeMatchCacheKey({ a: 1, cb: fnA }),
    '同一函数引用属性应同键',
  );

  const symA = Symbol('k');
  const symB = Symbol('k');
  assert.notEqual(normalizeMatchCacheKey({ s: symA }), normalizeMatchCacheKey({ s: symB }));
  assert.equal(normalizeMatchCacheKey({ s: symA }), normalizeMatchCacheKey({ s: symA }));
  assert.equal(
    normalizeMatchCacheKey({ s: Symbol.for('shared') }),
    normalizeMatchCacheKey({ s: Symbol.for('shared') }),
    'Symbol.for 全局注册符号跨引用同键',
  );

  const byNorm = createMatchCache({ normalizeKey: (k) => k });
  byNorm.set({ x: NaN }, 'nan-val');
  assert.equal(byNorm.get({ x: null }), undefined);
  assert.equal(byNorm.get({ x: Infinity }), undefined);
  assert.equal(byNorm.get({ x: NaN }), 'nan-val');
});

test('M1087 Symbol 键洪峰下每键只返回自身值（弱键存储不串扰），注册符号跨引用同键', () => {
  const cache = createMatchCache({ maxEntries: 3 });
  const syms = [];
  for (let i = 0; i < 8; i += 1) {
    const s = Symbol(`v${i}`);
    syms.push(s);
    cache.set(s, i);
  }
  // 本地 Symbol 走 WeakMap 弱键存储：不占用 lruMap 容量、不产生 size/evictions，
  // 但每个存活符号键必须精确返回自身值，绝不串扰到邻键。
  assert.equal(cache.stats().size, 0);
  for (let i = 0; i < 8; i += 1) assert.equal(cache.get(syms[i]), i);
  const fresh = Symbol('v0');
  assert.equal(cache.get(fresh), undefined, '同描述的新 Symbol 实例不得命中旧值');

  // Symbol.for 全局注册符号无法作弱键，走同一 LRU Map 并按注册名同键。
  const bounded = createMatchCache({ maxEntries: 2 });
  bounded.set(Symbol.for('m1087.a'), 'A');
  bounded.set(Symbol.for('m1087.b'), 'B');
  bounded.set(Symbol.for('m1087.c'), 'C');
  assert.equal(bounded.stats().size, 2, '注册符号键受 maxEntries 约束');
  assert.equal(bounded.get(Symbol.for('m1087.a')), undefined, '最旧注册符号键应被淘汰');
  assert.equal(bounded.get(Symbol.for('m1087.c')), 'C');
});

test('M1087 对象键不占 LRU 容量但可被 delete/clear 精确失效，长寿引用不误伤字符串键', () => {
  const cache = createMatchCache({ maxEntries: 2 });
  const nodeA = { tagName: 'div' };
  const nodeB = { tagName: 'span' };
  cache.set(nodeA, 'A');
  cache.set(nodeB, 'B');
  for (let i = 0; i < 20; i += 1) cache.set(`scan-${i}`, i);
  assert.equal(cache.stats().size, 2);
  assert.equal(cache.get(nodeA), 'A', '对象键走弱引用存储，不受 Map 洪峰淘汰影响');
  assert.equal(cache.get(nodeB), 'B');
  assert.equal(cache.delete(nodeA), true);
  assert.equal(cache.get(nodeA), undefined);
  assert.equal(cache.get(nodeB), 'B', '删除一个对象键不影响另一对象键');
  cache.clear();
  assert.equal(cache.get(nodeB), undefined);
});

test('M1087 顶层裸符号按身份区分：同描述不同实例不碰撞，Symbol.for 按注册名同键', () => {
  const a = Symbol('k');
  const b = Symbol('k');
  assert.notEqual(normalizeMatchCacheKey(a), normalizeMatchCacheKey(b));
  assert.equal(normalizeMatchCacheKey(a), normalizeMatchCacheKey(a));
  assert.notEqual(normalizeMatchCacheKey(Symbol.iterator), normalizeMatchCacheKey(Symbol('Symbol.iterator')));
  assert.equal(normalizeMatchCacheKey(Symbol.for('shared')), normalizeMatchCacheKey(Symbol.for('shared')));
  const cache = createMatchCache({ normalizeKey: (k) => k.s });
  cache.set({ s: a }, 'A');
  assert.equal(cache.get({ s: a }), 'A');
  assert.equal(cache.get({ s: b }), undefined, '同描述不同符号实例不得串扰');
  assert.equal(cache.has({ s: b }), false);
  // 顶层本地符号键同描述不同实例同样不得串扰。
  const direct = createMatchCache({ maxEntries: 4 });
  direct.set(a, 'direct-A');
  assert.equal(direct.get(b), undefined);
  assert.equal(direct.get(a), 'direct-A');
});

test('M1087 确定性压力：等值结构键每键命中自身值且从不返回邻键值（无串扰）', () => {
  const cache = createMatchCache({ maxEntries: 200, normalizeKey: (k) => k });
  const entries = [];
  for (let i = 0; i < 120; i += 1) {
    const key = { id: i, shape: `cs_${i}`, flags: [i % 2 === 0, i] };
    entries.push([key, `value-${i}`]);
  }
  for (const [k, v] of entries) cache.set(k, v);
  assert.equal(cache.stats().size, 120);
  for (const [k, v] of entries) {
    // 以键序打乱的新对象读取，命中必须来自结构相等而非对象引用。
    const probe = { flags: k.flags.slice(), shape: k.shape, id: k.id };
    assert.equal(cache.get(probe), v, `结构键 ${k.id} 不得串扰到邻键值`);
  }
  // 邻近键不存在时必须 miss，不得返回最近插入值冒充。
  assert.equal(cache.get({ id: 9999, shape: 'cs_9999', flags: [true, 9999] }), undefined);
  assert.equal(cache.get({ id: '3', shape: 'cs_3', flags: [false, 3] }), undefined);
});
