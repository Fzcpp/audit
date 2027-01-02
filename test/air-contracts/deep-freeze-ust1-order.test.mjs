import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

async function loadDeepFreeze() {
  const relativePath = 'src/air-contracts/ust1-codec.mjs';
  const absoluteUrl = pathToFileURL(`${process.cwd()}/${relativePath}`);
  let source = readFileSync(absoluteUrl, 'utf8');
  assert.equal(/from\s+['"]node:/.test(source), false, 'ust1-codec must not import node: builtins');
  source = source.replace(
    /from\s+(['"])(\.{1,2}\/[^'"]+)\1/g,
    (_, quote, specifier) => `from ${quote}${new URL(specifier, absoluteUrl).href}${quote}`,
  );
  source += '\nexport const __hooks = { deepFreezeUst1 };\n';
  const dataUrl = `data:text/javascript;base64,${Buffer.from(source, 'utf8').toString('base64')}`;
  const mod = await import(dataUrl);
  const original = await import('../../src/air-contracts/ust1-codec.mjs');
  const expectedExportKeys = Object.keys(original);
  assert.deepEqual(Object.keys(mod).filter((k) => k !== '__hooks').sort(), expectedExportKeys.sort());
  return mod.__hooks.deepFreezeUst1;
}

function assertDeepFrozen(value, seen = new WeakSet()) {
  if (value === null || typeof value !== 'object' || seen.has(value)) return;
  seen.add(value);
  assert.equal(Object.isFrozen(value), true, 'every reachable node must be frozen');
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) assertDeepFrozen(value[i], seen);
  } else {
    for (const key of Object.keys(value)) assertDeepFrozen(value[key], seen);
  }
}

test('deepFreezeUst1 memo hits are idempotent across shared nested trees for 1,000 repeat calls', async () => {
  const deepFreezeUst1 = await loadDeepFreeze();
  const sharedLeaf = { v: 42, tags: ['a', 'b', { c: [1, 2, 3] }] };
  const tree = {
    rootArr: [
      { left: sharedLeaf, right: { nested: [{ deep: [sharedLeaf, { k: 'v' }] }] } },
      { again: sharedLeaf },
    ],
    obj: { inner: { arr: [{ x: [sharedLeaf] }] } },
    primitives: [null, 0, 1, 'str', true, undefined],
  };

  const first = deepFreezeUst1(tree);
  assert.equal(first, tree);
  assertDeepFrozen(tree);
  assert.equal(Object.isFrozen(sharedLeaf.tags[2]), true);

  for (let i = 0; i < 1000; i += 1) {
    assert.equal(deepFreezeUst1(tree), tree);
    assert.equal(deepFreezeUst1(sharedLeaf), sharedLeaf);
    assert.equal(deepFreezeUst1(tree.rootArr[0].right.nested), tree.rootArr[0].right.nested);
  }
  assert.equal(deepFreezeUst1(null), null);
  assert.equal(deepFreezeUst1(7), 7);
  assert.equal(deepFreezeUst1('s'), 's');
});

test('deepFreezeUst1 still deep-freezes children of an externally shallow-frozen parent', async () => {
  const deepFreezeUst1 = await loadDeepFreeze();
  const parent = Object.freeze({ a: { b: 1, list: [{ c: 2 }] } });
  assert.equal(Object.isFrozen(parent), true);
  assert.equal(Object.isFrozen(parent.a), false);

  const result = deepFreezeUst1(parent);
  assert.equal(result, parent);
  assert.equal(Object.isFrozen(parent.a), true);
  assert.equal(Object.isFrozen(parent.a.list), true);
  assert.equal(Object.isFrozen(parent.a.list[0]), true);
  for (let i = 0; i < 1000; i += 1) {
    assert.equal(deepFreezeUst1(parent), parent);
  }
});

test('deepFreezeUst1 handles cyclic self-references and repeated calls return O(1) memo hit', async () => {
  const deepFreezeUst1 = await loadDeepFreeze();
  const cyc = { x: 1, child: { arr: [1, { y: 2 }] } };
  cyc.self = cyc;
  cyc.child.parent = cyc;

  const result = deepFreezeUst1(cyc);
  assert.equal(result, cyc);
  assertDeepFrozen(cyc);
  assert.equal(cyc.self, cyc);
  assert.equal(cyc.child.parent, cyc);

  for (let i = 0; i < 1000; i += 1) {
    assert.equal(deepFreezeUst1(cyc), cyc);
  }
});
