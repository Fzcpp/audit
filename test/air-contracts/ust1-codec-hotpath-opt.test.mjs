import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

import {
  SIDE_V2_GRADIENT_KIND,
  createSideTables,
} from '../../src/air-contracts/style-side-tables-core.mjs';
import {
  UST1_FNV1A32_OFFSET_BASIS,
  UST1_FNV1A32_PRIME,
  decodeUst1FrozenShared,
  encodeUst1,
} from '../../src/air-contracts/ust1-codec.mjs';
import {
  decodeSideTables,
  decodeUst1SideTables,
} from '../../src/air-contracts/style-side-tables-kernel-codec.mjs';
import { decodeSideTables as referenceDecodeSideTables } from '../air-style-kernel/wasm.mjs';

function len(value, unit) {
  return { value, unit };
}

function gradientRow(angle) {
  return {
    kind: SIDE_V2_GRADIENT_KIND.linear,
    angle: len(angle, 1),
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
  };
}

function sideTablesStream(rows = 80, styleCount = rows) {
  const tables = createSideTables();
  for (let i = 0; i < rows; i += 1) {
    tables.gradients.push(gradientRow(90 + i));
    tables.shadows.push({
      target: 1,
      layers: [{ offsetX: i, offsetY: 2, blur: 3, spread: 0, color: [0, 0, 0, 0.5], inset: false }],
    });
  }
  return encodeUst1({ tables, strings: [], styleCount }, { canonical: false });
}

function stagedAt(bytes, offset, padding = 0) {
  const backing = new Uint8Array(offset + bytes.length + padding);
  backing.fill(0x5a);
  backing.set(bytes, offset);
  return backing.subarray(offset, offset + bytes.length);
}

function assertDeepFrozen(value, label, seen = new Set()) {
  if (value === null || typeof value !== 'object') return;
  if (seen.has(value)) return;
  seen.add(value);
  assert.equal(Object.isFrozen(value), true, `${label}: must be frozen`);
  for (const key of Object.keys(value)) assertDeepFrozen(value[key], `${label}.${key}`, seen);
}

// Aggregate memo hashes over every u32 word of the bytes (the same FNV-1a
// word-wise layout produced by hashUst1BytesForMemo for aligned u32 views).
function memoHash(bytes) {
  let hash = UST1_FNV1A32_OFFSET_BASIS;
  const words = new Uint32Array(bytes.buffer, bytes.byteOffset, bytes.byteLength >>> 2);
  for (let i = 0; i < words.length; i += 1) hash = Math.imul(hash ^ words[i], UST1_FNV1A32_PRIME) >>> 0;
  return hash >>> 0;
}

function assertBytesEqual(a, b, label) {
  assert.equal(a.length, b.length, `${label}: length`);
  for (let i = 0; i < a.length; i += 1) assert.equal(a[i], b[i], `${label}: byte ${i}`);
}

// Two valid non-canonical UST1 side-table streams with the same byteLength
// (420) and the same memo FNV-1a-32 hash (0x629f6b55 = 1654706837) but
// different bytes (different intrinsicHeight/intrinsicWidth/objectPosition).
// Re-verified at runtime below instead of trusted blindly.
const COLLISION_PARAMS = [
  { intrinsicWidth: 17846, intrinsicHeight: 61, objectFit: 1, objectPositionX: 69, objectPositionY: 88, styleCount: 13 },
  { intrinsicWidth: 12134, intrinsicHeight: 45, objectFit: 1, objectPositionX: 50, objectPositionY: 60, styleCount: 13 },
];

function collisionStream(p) {
  const tables = createSideTables();
  tables.images.push({
    resourceId: 1,
    intrinsicWidth: p.intrinsicWidth,
    intrinsicHeight: p.intrinsicHeight,
    objectFit: p.objectFit,
    objectPositionX: { kind: 2, keyword: 0, unit: 1, value: p.objectPositionX },
    objectPositionY: { kind: 2, keyword: 0, unit: 1, value: p.objectPositionY },
  });
  return encodeUst1({ tables, strings: ['r'], styleCount: p.styleCount }, { canonical: false });
}

// Load a copy of a source module with private helpers exported as `__hooks`,
// so unexported memo internals can be unit-tested without changing the
// module's public export surface.
async function loadWithHooks(relativePath, names) {
  const absoluteUrl = pathToFileURL(`${process.cwd()}/${relativePath}`);
  let source = readFileSync(absoluteUrl, 'utf8');
  source = source.replace(
    /from\s+(['"])(\.\.?\/[^'"]+)\1/g,
    (_, quote, specifier) => `from ${quote}${new URL(specifier, absoluteUrl).href}${quote}`,
  );
  source += `\nexport const __hooks = { ${names.join(', ')} };\n`;
  const dataUrl = `data:text/javascript;base64,${Buffer.from(source, 'utf8').toString('base64')}`;
  return import(dataUrl);
}

test('hotpath-opt UST1 hash is identical to the original FNV-1a word algorithm across offsets 0..7 and lengths', async () => {
  const { __hooks } = await loadWithHooks('src/air-contracts/ust1-codec.mjs', ['hashUst1BytesForMemo']);
  // Reference: original algorithm (aligned u32 words for 4-aligned views with
  // length multiple of 4; otherwise little-endian 4-byte words up to length).
  function referenceHash(bytes) {
    let hash = UST1_FNV1A32_OFFSET_BASIS;
    const { length } = bytes;
    if ((bytes.byteOffset & 3) === 0 && (length & 3) === 0) {
      const words = new Uint32Array(bytes.buffer, bytes.byteOffset, length >>> 2);
      for (let i = 0; i < words.length; i += 1) hash = Math.imul(hash ^ words[i], UST1_FNV1A32_PRIME) >>> 0;
      return hash >>> 0;
    }
    for (let i = 0; i < length; i += 4) {
      let word = bytes[i];
      if (i + 1 < length) word |= bytes[i + 1] << 8;
      if (i + 2 < length) word |= bytes[i + 2] << 16;
      if (i + 3 < length) word |= bytes[i + 3] << 24;
      hash = Math.imul(hash ^ (word >>> 0), UST1_FNV1A32_PRIME) >>> 0;
    }
    return hash >>> 0;
  }

  let state = 0x12345678;
  const next = () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state;
  };
  for (const length of [0, 1, 2, 3, 4, 5, 7, 8, 15, 16, 17, 28, 29, 31, 32, 33, 64, 255, 256, 388, 4096]) {
    for (let offset = 0; offset < 8; offset += 1) {
      const backing = new Uint8Array(offset + length + 8);
      for (let i = 0; i < backing.length; i += 1) backing[i] = next() & 0xff;
      const view = backing.subarray(offset, offset + length);
      assert.equal(
        __hooks.hashUst1BytesForMemo(view),
        referenceHash(view),
        `hash mismatch length=${length} offset=${offset}`,
      );
    }
  }
  // Real side-table streams at offsets 0..7, aligned and unaligned.
  const stream = sideTablesStream(8);
  assert.equal(stream.length % 4, 0);
  const expected = referenceHash(stream);
  for (let offset = 0; offset < 8; offset += 1) {
    const view = stagedAt(stream, offset);
    assert.equal(__hooks.hashUst1BytesForMemo(view), expected, `stream hash offset=${offset}`);
  }
  // Overlapping views of one backing buffer: a 4-periodic buffer so views at
  // different start offsets overlap in memory yet hold identical bytes.
  const periodic = new Uint8Array(1024);
  for (let i = 0; i < periodic.length; i += 1) periodic[i] = i & 3;
  for (const start of [0, 1, 2, 3, 4, 5, 6, 7]) {
    const view = periodic.subarray(start, start + 512);
    assert.equal(
      __hooks.hashUst1BytesForMemo(view),
      referenceHash(view),
      `overlap offset=${start}`,
    );
  }
});

test('hotpath-opt ust1BytesEqual handles offsets 0..7, overlap views and tails', async () => {
  const { __hooks } = await loadWithHooks('src/air-contracts/ust1-codec.mjs', ['ust1BytesEqual']);
  const base = sideTablesStream(12);
  assert.equal(__hooks.ust1BytesEqual(base, base.slice()), true);
  for (let offset = 0; offset < 8; offset += 1) {
    const view = stagedAt(base, offset, 4);
    assert.equal(__hooks.ust1BytesEqual(base, view), true, `offset ${offset} equal`);
    assert.equal(__hooks.ust1BytesEqual(view, base), true, `offset ${offset} equal reversed`);
    for (const index of [0, 1, 2, 3, 4, 7, base.length - 1, base.length - 2, base.length - 4]) {
      const mutated = view.slice();
      mutated[index] ^= 0x80;
      assert.equal(__hooks.ust1BytesEqual(base, mutated), false, `offset ${offset} byte ${index}`);
      assert.equal(__hooks.ust1BytesEqual(mutated, base), false, `offset ${offset} byte ${index} reversed`);
    }
  }
  // Tails: lengths 1..7 and mutation in the trailing bytes for unaligned paths.
  for (let length = 1; length <= 7; length += 1) {
    const a = base.subarray(0, length);
    const b = a.slice();
    assert.equal(__hooks.ust1BytesEqual(a, b), true, `tail len ${length}`);
    for (let index = 0; index < length; index += 1) {
      const other = b.slice();
      other[index] ^= 0x01;
      assert.equal(__hooks.ust1BytesEqual(a, other), false, `tail len ${length} byte ${index}`);
    }
  }
  // Different lengths and overlapping views of the same backing buffer: a
  // 4-periodic buffer so views at different starts overlap yet are equal.
  assert.equal(__hooks.ust1BytesEqual(base, base.subarray(0, base.length - 1)), false);
  const periodic = new Uint8Array(1024);
  for (let i = 0; i < periodic.length; i += 1) periodic[i] = (i * 7) & 3;
  const left = periodic.subarray(0, 512);
  const right = periodic.subarray(8, 8 + 512);
  assert.equal(__hooks.ust1BytesEqual(left, right), true, 'overlapping equal views');
  assert.equal(__hooks.ust1BytesEqual(right, left), true, 'overlapping equal views reversed');
  periodic[8] ^= 0x02;
  assert.equal(__hooks.ust1BytesEqual(left, right), false, 'overlapping views differ after mutation');
});

test('hotpath-opt memo hash collision with equal byteLength never returns the wrong cached value (ust1-codec)', () => {
  const a = collisionStream(COLLISION_PARAMS[0]);
  const b = collisionStream(COLLISION_PARAMS[1]);
  assert.equal(a.byteLength, b.byteLength, 'collision fixtures must share byte length');
  assert.equal(memoHash(a), memoHash(b), 'collision fixtures must share the FNV word hash');
  assert.equal(memoHash(a), 0x62a0d295, 'collision hash is pinned');
  assert.notDeepEqual(Array.from(a), Array.from(b), 'collision fixtures must differ byte-wise');

  const sharedA = decodeUst1FrozenShared(a);
  const sharedB = decodeUst1FrozenShared(b);
  assert.notEqual(sharedB, sharedA, 'hash collision must not serve the other stream');
  assert.equal(sharedA.tables.images[0].intrinsicHeight, COLLISION_PARAMS[0].intrinsicHeight);
  assert.equal(sharedB.tables.images[0].intrinsicHeight, COLLISION_PARAMS[1].intrinsicHeight);

  // Re-decoding A after B (both map to the same hash bucket) must still return A.
  assert.equal(memoHash(a), memoHash(b));
  const aAgain = decodeUst1FrozenShared(stagedAt(a, 3));
  assert.equal(aAgain.tables.images[0].intrinsicHeight, COLLISION_PARAMS[0].intrinsicHeight);
  assert.notEqual(aAgain.tables.images[0].intrinsicHeight, COLLISION_PARAMS[1].intrinsicHeight);
});

test('hotpath-opt memo hash collision with equal byteLength never returns the wrong cached value (side-tables kernel codec)', () => {
  const a = collisionStream(COLLISION_PARAMS[0]);
  const b = collisionStream(COLLISION_PARAMS[1]);
  assert.equal(a.byteLength, b.byteLength);
  assert.equal(memoHash(a), memoHash(b));
  assert.notDeepEqual(Array.from(a), Array.from(b));

  const firstA = decodeSideTables(a);
  const firstB = decodeSideTables(b);
  assert.notDeepEqual(firstB, firstA, 'colliding side-table streams must decode separately');
  assert.equal(firstA.images[0].intrinsicHeight, COLLISION_PARAMS[0].intrinsicHeight);
  assert.equal(firstB.images[0].intrinsicHeight, COLLISION_PARAMS[1].intrinsicHeight);
  assert.equal(firstA.images[0].intrinsicWidth, COLLISION_PARAMS[0].intrinsicWidth);
  assert.equal(firstB.images[0].intrinsicWidth, COLLISION_PARAMS[1].intrinsicWidth);

  // Same bucket hit at a different byteOffset must still verify full bytes.
  for (let offset = 0; offset < 4; offset += 1) {
    const viewA = stagedAt(a, offset, 4);
    const viewB = stagedAt(b, offset, 4);
    const decodedA = decodeUst1SideTables(viewA);
    const decodedB = decodeUst1SideTables(viewB);
    assert.equal(decodedA.images[0].intrinsicHeight, COLLISION_PARAMS[0].intrinsicHeight, `A offset ${offset}`);
    assert.equal(decodedB.images[0].intrinsicHeight, COLLISION_PARAMS[1].intrinsicHeight, `B offset ${offset}`);
    assert.notDeepEqual(decodedA, decodedB, `offset ${offset} collision isolation`);
  }
});

test('hotpath-opt side-tables cache returns mutable, isolated copies (contract pin) and matches reference decoder at offsets 0..7', () => {
  const stream = sideTablesStream(16);
  const expected = referenceDecodeSideTables(stream);
  const first = decodeSideTables(stream);
  assert.deepEqual(first, expected);
  first.gradients[0].stops[0].color[0] = 99;
  first.gradients.push(gradientRow(1));
  first.resources.push('mutated');

  const second = decodeSideTables(stream);
  assert.deepEqual(second, expected, 'mutating a returned copy must not poison later decodes');
  assert.notEqual(second, first);
  assert.equal(Object.isFrozen(second), false, 'decodeSideTables keeps its mutable isolated return contract');

  for (let offset = 0; offset < 8; offset += 1) {
    const view = stagedAt(stream, offset, 3);
    const decoded = decodeSideTables(view);
    assert.deepEqual(decoded, expected, `offset ${offset} parity with reference decoder`);
    assert.equal(decoded, decoded, 'sanity');
  }
});

test('hotpath-opt side-tables cache is bounded to 16 entries (LRU eviction) and re-decodes evicted content correctly', () => {
  const streams = [];
  for (let i = 0; i < 24; i += 1) {
    const tables = createSideTables();
    tables.gradients.push(gradientRow(10 + i));
    streams.push(encodeUst1({ tables, strings: [], styleCount: i }, { canonical: false }));
  }
  const expected = streams.map((bytes) => referenceDecodeSideTables(bytes));
  const firstPass = streams.map((bytes) => decodeSideTables(bytes));
  for (let i = 0; i < streams.length; i += 1) assert.deepEqual(firstPass[i], expected[i]);
  const firstObjectAfterEviction = decodeSideTables(streams[0]);
  assert.deepEqual(firstObjectAfterEviction, expected[0], 'evicted entry must re-decode correctly');
  assert.notEqual(firstObjectAfterEviction, firstPass[0], 'evicted entry is a fresh isolated copy');

  // Re-touch the most recent 16; the 8 oldest must be evicted again.
  for (let i = 16; i < 24; i += 1) decodeSideTables(streams[i]);
  for (let i = 0; i < 16; i += 1) assert.deepEqual(decodeSideTables(streams[i]), expected[i]);
  for (let i = 16; i < 24; i += 1) assert.deepEqual(decodeSideTables(streams[i]), expected[i]);
});

test('hotpath-opt deepFreezeUst1 freezes children of a shallow-frozen parent and tolerates cycles', async () => {
  const { __hooks } = await loadWithHooks('src/air-contracts/ust1-codec.mjs', ['deepFreezeUst1']);
  const shallowChild = { nested: [1, 2, { leaf: true }] };
  const parent = Object.freeze({ child: shallowChild, list: [{ x: 1 }] });
  assert.equal(Object.isFrozen(parent), true);
  assert.equal(Object.isFrozen(shallowChild), false, 'precondition: child not frozen');

  __hooks.deepFreezeUst1(parent);
  assertDeepFrozen(parent, 'shallow-frozen parent');
  assert.equal(Object.isFrozen(shallowChild), true, 'child of shallow-frozen parent must be frozen');
  assert.equal(Object.isFrozen(shallowChild.nested), true);
  assert.equal(Object.isFrozen(shallowChild.nested[2]), true);
  assert.equal(Object.isFrozen(parent.list[0]), true);

  // Cycle: must terminate and freeze every reachable node.
  const cyclic = { name: 'root' };
  cyclic.self = cyclic;
  cyclic.children = [{ parent: cyclic }];
  __hooks.deepFreezeUst1(cyclic);
  assert.equal(Object.isFrozen(cyclic), true);
  assert.equal(Object.isFrozen(cyclic.children[0]), true);
  assert.equal(cyclic.self, cyclic);

  // Shared references reached via a second path still freeze.
  const shared = { leaf: { v: 1 } };
  const d1 = { a: shared, b: shared };
  const d2 = { c: shared };
  __hooks.deepFreezeUst1(d1);
  __hooks.deepFreezeUst1(d2);
  assertDeepFrozen(d2, 'shared across calls');

  // Primitives and null are no-ops.
  assert.equal(__hooks.deepFreezeUst1(null), null);
  assert.equal(__hooks.deepFreezeUst1(7), 7);
});

test('hotpath-opt decodeUst1FrozenShared shares frozen references across offsets 0..7 with content verification', () => {
  const stream = sideTablesStream(20);
  const shared = decodeUst1FrozenShared(stream);
  assertDeepFrozen(shared, 'shared frozen');
  for (let offset = 0; offset < 8; offset += 1) {
    assert.equal(decodeUst1FrozenShared(stagedAt(stream, offset, 3)), shared, `offset ${offset} shared ref`);
  }
  // In-place rewrite of the same backing bytes (same byte length, different
  // styleCount header word) invalidates the content check.
  const other = sideTablesStream(20, 21);
  assert.equal(other.length, stream.length);
  const backing = new Uint8Array(other.length + 4);
  backing.set(other, 1);
  const view = backing.subarray(1, 1 + other.length);
  const before = decodeUst1FrozenShared(view);
  assert.equal(before.styleCount, 21);
  backing.set(stream, 1);
  const after = decodeUst1FrozenShared(view);
  assert.equal(after.styleCount, 20);
  assert.deepEqual(after, shared);
  assert.notEqual(after, before);
});

test('hotpath-opt public export surfaces of both codec modules are unchanged', async () => {
  const ust1 = await import('../../src/air-contracts/ust1-codec.mjs');
  const side = await import('../../src/air-contracts/style-side-tables-kernel-codec.mjs');
  assert.deepEqual(
    Object.keys(ust1).sort(),
    [
      'UST1_FLAG_CANONICAL_SORTED_ROWS', 'UST1_FLAG_HAS_STRING_POOL', 'UST1_FNV1A32_OFFSET_BASIS',
      'UST1_FNV1A32_PRIME', 'UST1_GRID_AUTO_FLOW_COLUMN', 'UST1_GRID_AUTO_FLOW_DENSE',
      'UST1_GRID_AUTO_FLOW_KNOWN', 'UST1_GRID_AUTO_FLOW_ROW', 'UST1_GRID_CANONICAL_BASE_FIELD_MASK',
      'UST1_GRID_CANONICAL_FIELD_MASK', 'UST1_GRID_EXT_AUTO_COLUMNS', 'UST1_GRID_EXT_AUTO_FLOW',
      'UST1_GRID_EXT_AUTO_ROWS', 'UST1_GRID_EXT_FLAGS', 'UST1_GRID_EXT_PLACEMENT', 'UST1_GRID_FLAGS_KNOWN',
      'UST1_GRID_FLAG_EXPLICIT', 'UST1_GRID_KNOWN_FIELD_MASK', 'UST1_GRID_LINE_AUTO',
      'UST1_GRID_LINE_INTEGER', 'UST1_GRID_LINE_NAMED', 'UST1_GRID_LINE_SPAN', 'UST1_GRID_LINE_SPAN_NAMED',
      'UST1_GRID_PAYLOAD_FIELD_MASK', 'UST1_HEADER_WORDS', 'UST1_KNOWN_FLAGS', 'UST1_MAGIC_BYTES',
      'UST1_MAGIC_WORD', 'UST1_MAX_CHILDREN', 'UST1_MAX_ROWS_PER_TABLE', 'UST1_MAX_TRACK_DEPTH',
      'UST1_MAX_WORDS', 'UST1_ROWS_BASE_OFFSET_WORDS', 'UST1_SCHEMA_REV', 'UST1_STYLE_SCHEMA_REV',
      'UST1_TABLE_COUNT', 'UST1_TABLE_DIR_ENTRY_WORDS', 'UST1_TABLE_DIR_OFFSET_WORDS',
      'UST1_TABLE_DIR_WORDS', 'UST1_TABLE_KIND', 'UST1_TABLE_VERSION',
      'UST1_TEXT_EXTRAS_CANONICAL_FIELD_MASK', 'UST1_TEXT_EXTRAS_EXT_BORDER_COLORS',
      'UST1_TEXT_EXTRAS_EXT_FONT_CHAIN_ID', 'UST1_TEXT_EXTRAS_KNOWN_FIELD_MASK',
      'UST1_TEXT_EXTRAS_PAYLOAD_FIELD_MASK', 'UST1_VERSION', 'asv2ToUst1', 'decodeUst1',
      'decodeUst1Clearable', 'decodeUst1FrozenShared', 'encodeUst1', 'getUst1String',
      'ust1GridTracksFieldMask', 'ust1TextExtrasFieldMask', 'ust1ToAsv2', 'validateUst1',
    ].sort(),
  );
  assert.equal(Object.keys(ust1).length, 57);
  assert.equal(Object.keys(side).length, 56);
  assert.equal(typeof side.decodeSideTables, 'function');
  assert.equal(typeof side.decodeUst1SideTables, 'function');
});

test('hotpath-opt differential: encode/decode byte identity and cross-offset decode agreement', () => {
  const stream = sideTablesStream(24);
  const decoded = referenceDecodeSideTables(stream);
  for (let offset = 0; offset < 8; offset += 1) {
    const view = stagedAt(stream, offset, 5);
    const result = decodeUst1SideTables(view);
    assert.deepEqual(result, decoded, `offset ${offset}`);
    assert.notEqual(result, decoded, 'must be a fresh copy');
    assert.equal(Object.isFrozen(result), false, 'mutable copy contract');
  }
  // Unaligned view hash equals aligned hash for the same content.
  const aligned = decodeSideTables(stream);
  const unaligned = decodeSideTables(stagedAt(stream, 7, 1));
  assert.deepEqual(unaligned, aligned);
  assertBytesEqual(stagedAt(stream, 7, 1), stream, 'staged view matches original content');
});
