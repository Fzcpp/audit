import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import {
  SIDE_V2_GRADIENT_KIND,
  createSideTables,
} from '../../src/air-contracts/style-side-tables-core.mjs';
import { encodeUst1 } from '../../src/air-contracts/ust1-codec.mjs';
import {
  STYLE_KERNEL_SCX1_HEADER_BYTES,
  STYLE_KERNEL_SCX1_ROW_BYTES,
  STYLE_KERNEL_SCX1_STRIDE_U32,
  STYLE_KERNEL_SCR1_ENTRY_BYTES,
  STYLE_KERNEL_SCR1_HEADER_BYTES,
  STYLE_KERNEL_SCT1_HEADER_BYTES,
  STYLE_KERNEL_SCT1_ROW_BYTES,
  STYLE_KERNEL_SST1_STRING_POOL_COUNT,
  STYLE_KERNEL_SST1_VERSION,
  STYLE_KERNEL_SIDE_TABLE_COUNT,
  decodeSct1ContentTable,
  decodeSideTables,
  decodeStyleCustomPropsTable,
  decodeStyleExtrasTable,
} from '../../src/air-contracts/style-side-tables-kernel-codec.mjs';

async function loadCodecHooks(names) {
  const moduleUrl = new URL('../../src/air-contracts/style-side-tables-kernel-codec.mjs', import.meta.url);
  let source = readFileSync(moduleUrl, 'utf8');
  source = source.replace(
    /from\s+(['"])(\.{1,2}\/[^'"]+)\1/g,
    (_, quote, specifier) => `from ${quote}${new URL(specifier, moduleUrl).href}${quote}`,
  );
  source += `\nexport const __hooks = { ${names.join(', ')} };\n`;
  const dataUrl = `data:text/javascript;base64,${Buffer.from(source, 'utf8').toString('base64')}`;
  return (await import(dataUrl)).__hooks;
}

const hooks = await loadCodecHooks([
  'freezeSideCodecTemplate',
  'SIDE_CODEC_FREEZE_DONE',
  'sideCodecHashBytes',
  'sideCodecBytesEqual',
  'memoizeSideCodec',
  'SIDE_CODEC_MEMO_CONTENT_LIMIT',
  'decodeSst1SideTablesUncached',
  'decodeUst1SideTablesUncached',
  'decodeSct1ContentTableUncached',
  'decodeStyleExtrasTableUncached',
  'decodeStyleCustomPropsTableUncached',
]);

function len(value, unit) {
  return { value, unit };
}

function gradientRow(overrides = {}) {
  return {
    kind: SIDE_V2_GRADIENT_KIND.linear,
    angle: len(90, 1),
    center: { x: len(50, 2), y: len(50, 2) },
    end: { x: len(0, 0), y: len(0, 0) },
    shape: 0,
    sizeKind: 0,
    sizeX: len(0, 0),
    sizeY: len(0, 0),
    stops: [
      { offset: len(0, 2), color: [1, 0, 0, 1] },
      { offset: len(100, 2), color: [0, 0, 1, 1] },
    ],
    ...overrides,
  };
}

function ust1Fixture(rows = 4) {
  const tables = createSideTables();
  for (let i = 0; i < rows; i += 1) {
    tables.gradients.push(gradientRow({ angle: len(90 + i, 1) }));
  }
  tables.shadows.push({
    target: 1,
    layers: [{ offsetX: 1, offsetY: 2, blur: 3, spread: 0, color: [0, 0, 0, 0.5], inset: false }],
  });
  return encodeUst1({ tables, strings: [], styleCount: rows }, { canonical: false });
}

function sst1Fixture() {
  const poolCountOffset = 4 + 4 + 4 + STYLE_KERNEL_SIDE_TABLE_COUNT * 4;
  const bytes = new Uint8Array(poolCountOffset + 4 + STYLE_KERNEL_SST1_STRING_POOL_COUNT * 4);
  bytes.set([0x53, 0x53, 0x54, 0x31], 0);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  view.setUint32(4, STYLE_KERNEL_SST1_VERSION, true);
  view.setUint32(8, STYLE_KERNEL_SIDE_TABLE_COUNT, true);
  view.setUint32(poolCountOffset, STYLE_KERNEL_SST1_STRING_POOL_COUNT, true);
  return bytes;
}

function sct1Fixture(textChar) {
  const poolBytes = 4 + 1;
  const bytes = new Uint8Array(STYLE_KERNEL_SCT1_HEADER_BYTES + poolBytes + STYLE_KERNEL_SCT1_ROW_BYTES);
  bytes.set([0x53, 0x43, 0x54, 0x31], 0);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  view.setUint32(4, 1, true);
  view.setUint32(8, 1, true);
  view.setUint32(12, 1, true);
  view.setUint32(16, poolBytes, true);
  view.setUint32(20, 0, true);
  view.setUint32(STYLE_KERNEL_SCT1_HEADER_BYTES, 1, true);
  bytes[STYLE_KERNEL_SCT1_HEADER_BYTES + 4] = textChar;
  const rowOffset = STYLE_KERNEL_SCT1_HEADER_BYTES + poolBytes;
  view.setUint32(rowOffset, 1, true);
  view.setUint32(rowOffset + 4, 1, true);
  view.setUint32(rowOffset + 8, 1, true);
  view.setUint32(rowOffset + 12, 0, true);
  return bytes;
}

function scx1Fixture(wordSpacingValue) {
  const bytes = new Uint8Array(STYLE_KERNEL_SCX1_HEADER_BYTES + STYLE_KERNEL_SCX1_ROW_BYTES);
  bytes.set([0x53, 0x43, 0x58, 0x31], 0);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  view.setUint32(4, 1, true);
  view.setUint32(8, 1, true);
  view.setUint32(12, 0, true);
  view.setUint32(16, 0, true);
  view.setUint32(20, 0, true);
  view.setFloat32(STYLE_KERNEL_SCX1_HEADER_BYTES + 6 * 4, wordSpacingValue, true);
  view.setUint32(STYLE_KERNEL_SCX1_HEADER_BYTES + (STYLE_KERNEL_SCX1_STRIDE_U32 - 1) * 4, 0, true);
  return bytes;
}

function scr1Fixture(valueText) {
  const poolBytes = (4 + 3) + (4 + valueText.length);
  const bytes = new Uint8Array(STYLE_KERNEL_SCR1_HEADER_BYTES + STYLE_KERNEL_SCR1_ENTRY_BYTES + poolBytes);
  bytes.set([0x53, 0x43, 0x52, 0x31], 0);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  view.setUint32(4, 1, true);
  view.setUint32(8, 1, true);
  view.setUint32(12, 2, true);
  view.setUint32(16, poolBytes, true);
  view.setUint32(STYLE_KERNEL_SCR1_HEADER_BYTES, 0, true);
  view.setUint32(STYLE_KERNEL_SCR1_HEADER_BYTES + 4, 1, true);
  view.setUint32(STYLE_KERNEL_SCR1_HEADER_BYTES + 8, 2, true);
  let offset = STYLE_KERNEL_SCR1_HEADER_BYTES + STYLE_KERNEL_SCR1_ENTRY_BYTES;
  view.setUint32(offset, 3, true);
  offset += 4;
  bytes.set([0x2d, 0x2d, 0x78], offset);
  offset += 3;
  view.setUint32(offset, valueText.length, true);
  offset += 4;
  for (let i = 0; i < valueText.length; i += 1) bytes[offset + i] = valueText.charCodeAt(i);
  return bytes;
}

function assertAllReachableFrozen(root) {
  const seen = new Set();
  const stack = [root];
  while (stack.length > 0) {
    const value = stack.pop();
    if (value === null || typeof value !== 'object' || seen.has(value)) continue;
    seen.add(value);
    assert.equal(Object.isFrozen(value), true, 'every reachable object/array must be frozen');
    assert.equal(hooks.SIDE_CODEC_FREEZE_DONE.has(value), true, 'every reachable object/array must be in SIDE_CODEC_FREEZE_DONE');
    if (Array.isArray(value)) {
      for (let i = 0; i < value.length; i += 1) stack.push(value[i]);
    } else {
      for (const key of Object.keys(value)) stack.push(value[key]);
    }
  }
  return seen.size;
}

test('freezeSideCodecTemplate: deep nested arrays/objects are deeply frozen and registered in DONE', () => {
  const leaf = { color: [1, 0.5, 0.25, 1], meta: { tags: ['a', 'b'] } };
  const root = {
    version: 1,
    rows: [leaf, { child: { list: [[1, 2], [3, 4]] } }],
    strings: ['--x', 'red'],
  };
  const returned = hooks.freezeSideCodecTemplate(root);
  assert.equal(returned, root, 'returns the original root reference');
  assert.ok(assertAllReachableFrozen(root) >= 10);
  assert.equal(hooks.SIDE_CODEC_FREEZE_DONE.has(leaf.color), true);

  let getterHits = 0;
  const lazyChild = { value: 1 };
  const lazyTree = {
    get lazyChild() {
      getterHits += 1;
      return lazyChild;
    },
  };
  hooks.freezeSideCodecTemplate(lazyTree);
  assert.equal(getterHits, 1, 'first freeze traverses getter properties');
  assert.equal(Object.isFrozen(lazyChild), true, 'getter value was frozen on first pass');
  hooks.freezeSideCodecTemplate(lazyTree);
  assert.equal(getterHits, 1, 'already-DONE root short-circuits before reading getters or keys');
});

test('freezeSideCodecTemplate: cyclic and heavily shared graphs terminate and freeze all reachable nodes', () => {
  const shared = { leaf: { values: [1, 2, 3] } };
  const a = { name: 'a', shared };
  const b = { name: 'b', shared };
  a.next = b;
  b.prev = a;
  b.self = b;
  shared.owner = a;
  const root = { left: a, right: b, list: [a, b, shared, shared] };

  assert.doesNotThrow(() => hooks.freezeSideCodecTemplate(root));
  assert.ok(assertAllReachableFrozen(root) >= 6);
  assert.equal(root.left.shared, root.right.shared);

  let cursor = { depth: 0 };
  const chainRoot = cursor;
  for (let i = 1; i < 2000; i += 1) {
    cursor.child = { depth: i, back: chainRoot };
    cursor = cursor.child;
  }
  assert.doesNotThrow(() => hooks.freezeSideCodecTemplate(chainRoot));
  assert.equal(Object.isFrozen(cursor), true, 'deepest node of 2000-link chain is frozen');
  assert.equal(hooks.SIDE_CODEC_FREEZE_DONE.has(cursor), true);
});

test('freezeSideCodecTemplate: primitives pass through and partial failure never marks unfinished ancestors DONE', () => {
  for (const primitive of [null, undefined, 0, -1, NaN, 'text', true, false, Symbol('s'), 10n]) {
    assert.equal(hooks.freezeSideCodecTemplate(primitive), primitive);
  }

  let throwNow = true;
  const unvisitedSubtree = { branch: { leaf: { v: 42 } } };
  const earlySibling = { ok: [1, 2, 3] };
  const root = {
    early: earlySibling,
    get exploding() {
      if (throwNow) throw new Error('getter failed mid-freeze');
      return unvisitedSubtree;
    },
    tail: { unreachable: { v: 7 } },
  };

  assert.throws(() => hooks.freezeSideCodecTemplate(root), /getter failed mid-freeze/);
  assert.equal(Object.isFrozen(earlySibling), true, 'already visited siblings were frozen');
  assert.equal(hooks.SIDE_CODEC_FREEZE_DONE.has(root), false, 'root with aborted subtree must NOT be marked DONE');
  assert.equal(hooks.SIDE_CODEC_FREEZE_DONE.has(unvisitedSubtree), false, 'unvisited subtree must NOT be in DONE');
  assert.equal(Object.isFrozen(unvisitedSubtree.branch), false, 'unvisited subtree stays unfrozen');
  assert.equal(Object.isFrozen(root.tail.unreachable), false, 'tail after throwing getter was never visited');

  throwNow = false;
  assert.doesNotThrow(() => hooks.freezeSideCodecTemplate(root));
  assertAllReachableFrozen(root);
  assert.equal(Object.isFrozen(unvisitedSubtree.branch.leaf), true, 'retry reaches previously skipped subtree');
  assert.equal(Object.isFrozen(root.tail.unreachable), true, 'retry reaches tail after throwing getter');
});

test('decoded side codec templates match uncached baseline decode and are deeply frozen / shared on memo hit', () => {
  const cases = [
    {
      bytes: ust1Fixture(5),
      decode: decodeSideTables,
      uncached: hooks.decodeUst1SideTablesUncached,
    },
    {
      bytes: sst1Fixture(),
      decode: decodeSideTables,
      uncached: hooks.decodeSst1SideTablesUncached,
    },
    {
      bytes: sct1Fixture(0x61),
      decode: decodeSct1ContentTable,
      uncached: hooks.decodeSct1ContentTableUncached,
    },
    {
      bytes: scx1Fixture(1.5),
      decode: decodeStyleExtrasTable,
      uncached: hooks.decodeStyleExtrasTableUncached,
    },
    {
      bytes: scr1Fixture('red'),
      decode: decodeStyleCustomPropsTable,
      uncached: hooks.decodeStyleCustomPropsTableUncached,
    },
  ];

  for (const { bytes, decode, uncached } of cases) {
    const expected = uncached(bytes.slice());
    const first = decode(bytes);
    const second = decode(bytes.slice());
    assert.deepStrictEqual(first, expected);
    assert.deepStrictEqual(second, expected);

    if (Array.isArray(first)) {
      assert.ok(first.every((item) => item === null || typeof item !== 'object' || Object.isFrozen(item)));
    }
  }

  const ustBytes = ust1Fixture(6);
  const baselineFrozen = ust1Fixture(6);
  const memoTemplateFirst = hooks.decodeUst1SideTablesUncached(baselineFrozen);
  hooks.freezeSideCodecTemplate(memoTemplateFirst);
  assertAllReachableFrozen(memoTemplateFirst);
  assert.deepStrictEqual(decodeSideTables(ustBytes), memoTemplateFirst);

  const scxFirst = decodeStyleExtrasTable(scx1Fixture(2.5));
  const scxSecond = decodeStyleExtrasTable(scx1Fixture(2.5));
  assert.equal(scxSecond.rows, scxFirst.rows, 'cache hit returns the same frozen rows template');
  assert.equal(scxSecond.rows[0], scxFirst.rows[0], 'cache hit returns the same frozen row objects');
  assert.equal(scxSecond.strings, scxFirst.strings, 'cache hit returns the same frozen strings template');
  assert.equal(Object.isFrozen(scxSecond.rows), true);
  assert.equal(Object.isFrozen(scxSecond.rows[0]), true);
  assert.equal(Object.isFrozen(scxSecond.strings), true);
  scxFirst.version = 999;
  assert.equal(scxSecond.version, 1);

  const scrFirst = decodeStyleCustomPropsTable(scr1Fixture('blue'), 1);
  const scrSecond = decodeStyleCustomPropsTable(scr1Fixture('blue'), 1);
  assert.equal(scrSecond.strings, scrFirst.strings, 'SCR1 cache hit reuses frozen strings template');
  assert.equal(scrSecond.entries, scrFirst.entries, 'SCR1 cache hit reuses frozen entries template');
  assert.equal(Object.isFrozen(scrSecond.strings), true);
  assert.equal(Object.isFrozen(scrSecond.entries), true);
  assert.notEqual(scrSecond.byRow, scrFirst.byRow, 'mutable byRow maps stay per-call isolated');
  assert.deepStrictEqual(scrSecond.byRow, scrFirst.byRow);
});

test('memoizeSideCodec: cache hits skip compute and return the same frozen template; FIFO evicts only oldest entries', () => {
  let computeCalls = 0;
  const templatesSeen = [];
  const compute = () => {
    computeCalls += 1;
    return { call: computeCalls, nested: { values: [computeCalls, 2] } };
  };
  const cloneIdentity = (value) => {
    templatesSeen.push(value);
    return { wrapped: value };
  };
  const limit = hooks.SIDE_CODEC_MEMO_CONTENT_LIMIT;
  assert.ok(Number.isInteger(limit) && limit >= 16, 'memo limit is a sane positive integer');

  const inputs = Array.from({ length: limit + 2 }, (_, i) => {
    const b = new Uint8Array(8);
    new DataView(b.buffer).setUint32(0, 0x4649464f, true);
    new DataView(b.buffer).setUint32(4, i, true);
    return b;
  });

  const kind = 'm950-fifo-proof';
  const firstOut = hooks.memoizeSideCodec(kind, inputs[0], '', compute, cloneIdentity);
  assert.equal(computeCalls, 1);
  assert.equal(Object.isFrozen(templatesSeen[0]), true);
  assert.equal(Object.isFrozen(templatesSeen[0].nested.values), true);

  for (let i = 1; i < limit; i += 1) {
    hooks.memoizeSideCodec(kind, inputs[i], '', compute, cloneIdentity);
  }
  assert.equal(computeCalls, limit);

  const hitOut = hooks.memoizeSideCodec(kind, inputs[0].slice(), '', compute, cloneIdentity);
  assert.equal(computeCalls, limit, 'hit for input 0 after filling capacity does not recompute');
  assert.equal(hitOut.wrapped, firstOut.wrapped, 'hit returns the exact same cached frozen template object');
  assert.deepStrictEqual(hitOut, firstOut);

  hooks.memoizeSideCodec(kind, inputs[limit], '', compute, cloneIdentity);
  assert.equal(computeCalls, limit + 1, 'overflow inserts one new entry');

  hooks.memoizeSideCodec(kind, inputs[1], '', compute, cloneIdentity);
  assert.equal(computeCalls, limit + 1, 'evicting oldest (input 0) keeps input 1 cached instead of clearing everything');

  hooks.memoizeSideCodec(kind, inputs[0], '', compute, cloneIdentity);
  assert.equal(computeCalls, limit + 2, 'oldest FIFO entry (input 0) was the one evicted');
});

test('memoizeSideCodec and SCT1 memo never confuse hash collisions with equal byteLength', () => {
  const collisionA = Uint8Array.from([83, 67, 84, 49, 1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 14, 0, 0, 0, 0, 0, 0, 0, 10, 0, 0, 0, 109, 57, 107, 102, 117, 57, 119, 106, 105, 57, 1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0]);
  const collisionB = Uint8Array.from([83, 67, 84, 49, 1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 14, 0, 0, 0, 0, 0, 0, 0, 10, 0, 0, 0, 50, 120, 119, 55, 109, 112, 107, 102, 54, 120, 1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0]);

  assert.equal(collisionA.byteLength, collisionB.byteLength);
  assert.equal(hooks.sideCodecHashBytes(collisionA), hooks.sideCodecHashBytes(collisionB), 'fixtures genuinely collide on sideCodecHashBytes');
  assert.equal(hooks.sideCodecBytesEqual(collisionA, collisionB), false, 'byte comparison distinguishes colliding buffers');

  const uncachedA = hooks.decodeSct1ContentTableUncached(collisionA.slice());
  const uncachedB = hooks.decodeSct1ContentTableUncached(collisionB.slice());
  assert.notDeepStrictEqual(uncachedA, uncachedB);

  for (let round = 0; round < 3; round += 1) {
    assert.deepStrictEqual(decodeSct1ContentTable(collisionA.slice()), uncachedA);
    assert.deepStrictEqual(decodeSct1ContentTable(collisionB.slice()), uncachedB);
  }

  let calls = 0;
  const cloneValue = (v) => ({ ...v });
  const outA1 = hooks.memoizeSideCodec('m950-collision', collisionA, '', () => ({ tag: ++calls, text: 'A' }), cloneValue);
  const outB1 = hooks.memoizeSideCodec('m950-collision', collisionB, '', () => ({ tag: ++calls, text: 'B' }), cloneValue);
  const outA2 = hooks.memoizeSideCodec('m950-collision', collisionA.slice(), '', () => ({ tag: ++calls, text: 'wrong-A' }), cloneValue);
  const outB2 = hooks.memoizeSideCodec('m950-collision', collisionB.slice(), '', () => ({ tag: ++calls, text: 'wrong-B' }), cloneValue);
  assert.equal(calls, 2, 'each distinct byte content computed once despite hash collision');
  assert.deepStrictEqual(outA1, outA2);
  assert.deepStrictEqual(outB1, outB2);
  assert.equal(outA1.text, 'A');
  assert.equal(outB1.text, 'B');
});

test('memoizeSideCodec still rejects mutated input bytes and preserves variant separation', () => {
  const bytes = sct1Fixture(0x61);
  const first = decodeSct1ContentTable(bytes);
  assert.equal(first.rows[0].text, 'a');
  bytes[STYLE_KERNEL_SCT1_HEADER_BYTES + 4] = 0x62;
  const second = decodeSct1ContentTable(bytes);
  assert.equal(second.rows[0].text, 'b');
  assert.deepStrictEqual(second, decodeSct1ContentTable(bytes.slice()));

  let scrCalls = 0;
  const raw = scr1Fixture('red');
  const v1 = hooks.memoizeSideCodec('scr1', raw, 'variant-a', () => {
    scrCalls += 1;
    return hooks.decodeStyleCustomPropsTableUncached(raw, 1);
  }, (t) => ({ strings: t.strings, entries: t.entries }));
  const v2 = hooks.memoizeSideCodec('scr1', raw, 'variant-b', () => {
    scrCalls += 1;
    return hooks.decodeStyleCustomPropsTableUncached(raw, undefined);
  }, (t) => ({ strings: t.strings, entries: t.entries }));
  assert.equal(scrCalls, 2, 'different variants miss each other and compute separately');
  const expected1 = hooks.decodeStyleCustomPropsTableUncached(raw, 1);
  const expected2 = hooks.decodeStyleCustomPropsTableUncached(raw, undefined);
  assert.deepStrictEqual(v1, { strings: expected1.strings, entries: expected1.entries });
  assert.deepStrictEqual(v2, { strings: expected2.strings, entries: expected2.entries });
});
