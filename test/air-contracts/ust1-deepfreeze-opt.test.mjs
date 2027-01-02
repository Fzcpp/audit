import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

import {
  decodeUst1FrozenShared,
  encodeUst1,
} from '../../src/air-contracts/ust1-codec.mjs';

async function loadDeepFreeze() {
  const absoluteUrl = new URL('../../src/air-contracts/ust1-codec.mjs', import.meta.url);
  let source = readFileSync(absoluteUrl, 'utf8');
  assert.equal(/from\s+['"]node:/.test(source), false, 'ust1-codec must not import node: builtins');
  source = source.replace(
    /from\s+(['"])(\.{1,2}\/[^'"]+)\1/g,
    (_, quote, specifier) => `from ${quote}${new URL(specifier, absoluteUrl).href}${quote}`,
  );
  source += '\nexport const __hooks = { deepFreezeUst1 };\n';
  const dataUrl = `data:text/javascript;base64,${Buffer.from(source, 'utf8').toString('base64')}`;
  const mod = await import(dataUrl);
  return mod.__hooks.deepFreezeUst1;
}

function assertDeepFrozen(value, label, seen = new WeakSet()) {
  if (value === null || typeof value !== 'object' || seen.has(value)) return;
  seen.add(value);
  assert.equal(Object.isFrozen(value), true, `${label}: must be frozen`);
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) assertDeepFrozen(value[i], `${label}[${i}]`, seen);
  } else {
    for (const key of Object.keys(value)) assertDeepFrozen(value[key], `${label}.${key}`, seen);
  }
}

function emptyTables() {
  return {
    gradients: [],
    shadows: [],
    transforms: [],
    clipShapes: [],
    filters: [],
    backdropFilters: [],
    backgroundLayers: [],
    gridTracks: [],
    animations: [],
    textExtras: [],
    tableStyles: [],
    images: [],
  };
}

test('deepFreezeUst1 is idempotent and returns the exact root after an O(1) repeat hit', async () => {
  const deepFreezeUst1 = await loadDeepFreeze();
  const tree = {
    a: [1, { b: 2, c: [3, { d: 4 }] }],
    obj: { x: { y: { z: null } } },
  };
  assert.equal(deepFreezeUst1(tree), tree);
  assertDeepFrozen(tree, 'tree');
  for (let i = 0; i < 500; i += 1) {
    assert.equal(deepFreezeUst1(tree), tree);
  }
  // Every internal node individually hits the proven-frozen memo too.
  assert.equal(deepFreezeUst1(tree.a[1].c[1]), tree.a[1].c[1]);
  assert.equal(deepFreezeUst1(null), null);
  assert.equal(deepFreezeUst1(3), 3);
  assert.equal(deepFreezeUst1('s'), 's');
});

test('deepFreezeUst1 does not treat a shallow-frozen root as fully frozen (partial mixed graph)', async () => {
  const deepFreezeUst1 = await loadDeepFreeze();
  const deepLeaf = { v: 1, arr: [{ w: 2 }] };
  const mid = { leaf: deepLeaf };
  const root = Object.freeze({ mid, sibling: { s: 3 } });
  assert.equal(Object.isFrozen(root), true);
  assert.equal(Object.isFrozen(mid), false);
  assert.equal(Object.isFrozen(deepLeaf), false);
  assert.equal(Object.isFrozen(deepLeaf.arr[0]), false);

  assert.equal(deepFreezeUst1(root), root);
  assertDeepFrozen(root, 'mixed graph');
  assert.equal(Object.isFrozen(mid), true);
  assert.equal(Object.isFrozen(deepLeaf), true);
  assert.equal(Object.isFrozen(deepLeaf.arr), true);
  assert.equal(Object.isFrozen(deepLeaf.arr[0]), true);
  assert.equal(Object.isFrozen(root.sibling), true);

  // A second, deeper shallow-frozen island must still be reached through a
  // frozen-but-unproven intermediate node.
  const shallowIsland = Object.freeze({ inner: Object.freeze({ hidden: Object.freeze([{ q: 1 }]) }) });
  const outer = Object.freeze({ island: shallowIsland });
  assert.equal(Object.isFrozen(shallowIsland.inner), true);
  assert.equal(Object.isFrozen(shallowIsland.inner.hidden[0]), false);
  deepFreezeUst1(outer);
  assert.equal(Object.isFrozen(shallowIsland.inner.hidden[0]), true);
  assertDeepFrozen(outer, 'outer');
});

test('deepFreezeUst1 handles shared subgraphs and cycles without stack overflow', async () => {
  const deepFreezeUst1 = await loadDeepFreeze();
  const shared = { tag: 'shared', list: [{ n: 1 }] };
  const a = { shared, other: shared };
  const b = { back: a, again: shared };
  a.b = b;
  b.self = b;
  deepFreezeUst1(a);
  assertDeepFrozen(a, 'cycle');
  assert.equal(a.b.back, a);
  assert.equal(b.self, b);
  assert.equal(deepFreezeUst1(shared), shared);

  // Deep chain + deep array nesting must not blow the call stack.
  const depth = 20000;
  let root = { leaf: true };
  for (let i = 0; i < depth; i += 1) root = { next: root };
  assert.equal(deepFreezeUst1(root), root);
  let cursor = root;
  let count = 0;
  while (cursor && typeof cursor === 'object' && 'next' in cursor) {
    assert.equal(Object.isFrozen(cursor), true);
    cursor = cursor.next;
    count += 1;
  }
  assert.equal(count, depth);
  assert.equal(Object.isFrozen(cursor), true);

  let deepArr = [1];
  for (let i = 0; i < 5000; i += 1) deepArr = [deepArr];
  deepFreezeUst1(deepArr);
  let arrCursor = deepArr;
  for (let i = 0; i < 5000; i += 1) {
    assert.equal(Object.isFrozen(arrCursor), true);
    arrCursor = arrCursor[0];
  }
  assert.equal(Object.isFrozen(arrCursor), true);
});

test('deepFreezeUst1 does not memoize a partial walk interrupted by a throwing getter', async () => {
  const deepFreezeUst1 = await loadDeepFreeze();
  const hidden = { deep: { ok: true } };
  const unvisitedChild = { deep: { ok: true } };
  let shouldThrow = true;
  const root = { first: hidden, second: unvisitedChild };
  Object.defineProperty(root, 'boom', {
    enumerable: true,
    configurable: true,
    get() {
      if (shouldThrow) throw new Error('boom');
      return hidden;
    },
  });
  assert.throws(() => deepFreezeUst1(root), /boom/);
  assert.equal(Object.isFrozen(root), true, 'root is frozen before the abort');

  // The interrupted walk must not poison the memo: a retry must still reach
  // and freeze every node, including children not visited before the throw.
  shouldThrow = false;
  assert.equal(deepFreezeUst1(root), root);
  assertDeepFrozen(root, 'root after throw');
  assert.equal(Object.isFrozen(hidden), true);
  assert.equal(Object.isFrozen(hidden.deep), true);
  assert.equal(Object.isFrozen(unvisitedChild), true);
  assert.equal(Object.isFrozen(unvisitedChild.deep), true);
  assert.equal(Object.isFrozen(root.boom), true);
});

test('decodeUst1FrozenShared returns a deep-frozen shared payload whose repeat hit keeps identity', async () => {
  const stream = encodeUst1({
    tables: emptyTables(),
    strings: ['deep-freeze-opt-a', 'deep-freeze-opt-b'],
    styleCount: 3,
  });
  const first = decodeUst1FrozenShared(stream);
  assertDeepFrozen(first, 'shared payload');
  assert.deepEqual(first.strings, ['deep-freeze-opt-a', 'deep-freeze-opt-b']);
  assert.equal(first.styleCount, 3);
  const second = decodeUst1FrozenShared(stream.slice());
  assert.equal(second, first);
  assertDeepFrozen(second, 'shared payload repeat');
});
