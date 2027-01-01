// STYLERECNORMOPT: differential parity for the optimized side-form cache in
// style-record-v2-normalize.mjs. Covers the numeric cache key, the inlined
// scalar fast paths of v2SideValueSnapshotEqual, the literal clone shape in
// cloneNormalizedV2Style and the deep-frozen WeakSet memo, by comparing the
// observable cache hit/miss behavior against a frozen copy of the baseline
// snapshot/equality logic across random nested structures, NaN/-0/undefined
// /null, key order, prototypes, typed arrays, sparse holes, shared references,
// cycles, depth limits, in-place mutation of non-frozen inputs and clone
// mutation isolation.
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  STYLE_RECORD_V2_SCHEMA_REV_V2,
  STYLE_V2_REV2_FLAG,
  STYLE_V2_REV2_WORD,
  encodeStyleRecordV2,
} from '../../src/air-contracts/style-record-v2.mjs';
import {
  SIDE_TABLE_REF_WORD,
  STYLE_V2_PAINT_WORD,
} from '../../src/air-contracts/style-side-tables-core.mjs';
import {
  normalizeStyleRecordV2Only,
  styleV2MetaOf,
} from '../../src/air-runtime/style-record-v2-normalize.mjs';

function f32Word(value) {
  const buffer = new ArrayBuffer(4);
  new Float32Array(buffer)[0] = value;
  return new Uint32Array(buffer)[0] >>> 0;
}

function sideRow(fontSize = 16) {
  const row = encodeStyleRecordV2({ fontSize, opacity: 0.75 });
  row[STYLE_V2_PAINT_WORD.BACKGROUND_COLOR_R] = f32Word(0.1);
  row[STYLE_V2_PAINT_WORD.COLOR_R] = f32Word(0.9);
  row[SIDE_TABLE_REF_WORD.textExtras] = 1;
  return row;
}

function familyTables(extra, secondFamily = 'Verdana, sans-serif') {
  return {
    textExtras: [{ fontFamilyId: 1, ...(extra === undefined ? {} : { extra }) }],
    fontFamilies: ['Arial, sans-serif', secondFamily],
  };
}

function deepFreeze(value) {
  if (value === null || typeof value !== 'object') return value;
  for (const key of Object.keys(value)) deepFreeze(value[key]);
  return Object.freeze(value);
}

// Frozen baseline copy of the pre-optimization snapshot/equality logic
// (v2SideValueSnapshot + v2SideValueSnapshotEqual + slow fallback).
const UNSUPPORTED = Symbol('baselineUnsupported');

function baselineSnapshot(value, depth, stack) {
  if (depth > 32) return UNSUPPORTED;
  if (value === null || value === undefined) return value;
  const t = typeof value;
  if (t === 'number' || t === 'string' || t === 'boolean') return value;
  if (t !== 'object') return UNSUPPORTED;
  for (let i = 0; i < depth; i += 1) {
    if (stack[i] === value) return UNSUPPORTED;
  }
  if (Array.isArray(value)) {
    stack[depth] = value;
    const length = value.length;
    const items = new Array(length);
    for (let i = 0; i < length; i += 1) {
      const item = baselineSnapshot(value[i], depth + 1, stack);
      if (item === UNSUPPORTED) return UNSUPPORTED;
      items[i] = item;
    }
    return { kind: 0, items };
  }
  if (ArrayBuffer.isView(value)) {
    if (typeof value.length !== 'number') return UNSUPPORTED;
    const length = value.length;
    const items = new Array(length);
    for (let i = 0; i < length; i += 1) items[i] = value[i];
    return {
      kind: 1,
      ctor: value.constructor && typeof value.constructor.name === 'string' ? value.constructor.name : '',
      items,
    };
  }
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) return UNSUPPORTED;
  stack[depth] = value;
  const keys = Object.keys(value);
  const length = keys.length;
  const values = new Array(length);
  for (let i = 0; i < length; i += 1) {
    const item = baselineSnapshot(value[keys[i]], depth + 1, stack);
    if (item === UNSUPPORTED) return UNSUPPORTED;
    values[i] = item;
  }
  return { kind: 2, keys, values };
}

function baselineEqual(value, snapshot, depth) {
  if (snapshot === UNSUPPORTED) return false;
  if (snapshot === null || snapshot === undefined || typeof snapshot !== 'object') {
    return Object.is(value, snapshot);
  }
  const kind = snapshot.kind;
  if (kind === 0) {
    if (!Array.isArray(value)) return false;
    const items = snapshot.items;
    if (value.length !== items.length) return false;
    for (let i = 0; i < items.length; i += 1) {
      if (!baselineEqual(value[i], items[i], depth + 1)) return false;
    }
    return true;
  }
  if (kind === 2) {
    if (value === null || typeof value !== 'object' || Array.isArray(value) || ArrayBuffer.isView(value)) return false;
    const proto = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) return false;
    const keys = snapshot.keys;
    const values = snapshot.values;
    const length = keys.length;
    let i = 0;
    for (const key in value) {
      if (i >= length || key !== keys[i] || !Object.prototype.hasOwnProperty.call(value, key)) {
        return baselineEqualSlow(value, snapshot, depth);
      }
      if (!baselineEqual(value[key], values[i], depth + 1)) return false;
      i += 1;
    }
    return i === length;
  }
  if (kind === 1) {
    if (!ArrayBuffer.isView(value) || typeof value.length !== 'number') return false;
    const ctor = value.constructor && typeof value.constructor.name === 'string' ? value.constructor.name : '';
    const items = snapshot.items;
    if (ctor !== snapshot.ctor || value.length !== items.length) return false;
    for (let i = 0; i < items.length; i += 1) {
      if (!Object.is(value[i], items[i])) return false;
    }
    return true;
  }
  return false;
}

function baselineEqualSlow(value, snapshot, depth) {
  const keys = snapshot.keys;
  const values = snapshot.values;
  let count = 0;
  for (const key in value) {
    if (Object.prototype.hasOwnProperty.call(value, key)) count += 1;
  }
  if (count !== keys.length) return false;
  for (let i = 0; i < keys.length; i += 1) {
    const key = keys[i];
    if (!Object.prototype.hasOwnProperty.call(value, key)) return false;
    if (!baselineEqual(value[key], values[i], depth + 1)) return false;
  }
  return true;
}

// Deterministic PRNG so failures are reproducible.
function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function pick(rnd, list) {
  return list[Math.floor(rnd() * list.length)];
}

function randomKey(rnd, pool, index) {
  if (pool.length > 0 && rnd() < 0.35) return pick(rnd, pool);
  return `k${index}_${Math.floor(rnd() * 1000)}`;
}

// Random nested plain structures covering scalars, containers, typed arrays,
// null-prototype objects, sparse holes and shared references.
function randomValue(rnd, depth, shared) {
  const roll = rnd();
  if (depth > 4 || roll < 0.38) {
    return pick(rnd, [
      0, -0, 1, -1, 1.5, NaN, true, false, '', 'x', 'Arial', null, undefined,
    ]);
  }
  if (roll < 0.5 && shared.ref !== undefined && shared.ref !== null) return shared.ref;
  if (roll < 0.68) {
    const len = Math.floor(rnd() * 4);
    const items = new Array(len);
    for (let i = 0; i < len; i += 1) {
      if (rnd() < 0.12) continue; // sparse hole
      items[i] = randomValue(rnd, depth + 1, shared);
    }
    if (shared.ref === undefined && rnd() < 0.5) shared.ref = items;
    return items;
  }
  if (roll < 0.78) {
    const Ctor = pick(rnd, [Float32Array, Float64Array, Uint8Array, Int16Array, Uint32Array]);
    const len = Math.floor(rnd() * 5);
    const arr = new Ctor(len);
    for (let i = 0; i < len; i += 1) {
      arr[i] = Ctor === Float32Array || Ctor === Float64Array
        ? pick(rnd, [0, -0, 1.5, NaN, -2.25])
        : pick(rnd, [0, 1, 2, 200]);
    }
    return arr;
  }
  const keysCount = Math.floor(rnd() * 5);
  const obj = rnd() < 0.15 ? Object.create(null) : {};
  const keyPool = shared.keyPool;
  for (let i = 0; i < keysCount; i += 1) {
    const key = randomKey(rnd, keyPool, i);
    keyPool.push(key);
    obj[key] = randomValue(rnd, depth + 1, shared);
  }
  if (shared.ref === undefined && rnd() < 0.4) shared.ref = obj;
  return obj;
}

// Deep clone that preserves -0, NaN, undefined values, undefined vs missing
// keys, sparse holes, typed arrays and null prototypes.
function cloneValue(value, depth = 0, seen = new Map()) {
  if (value === null || typeof value !== 'object') return value;
  if (depth > 40) return value;
  if (seen.has(value)) return seen.get(value);
  if (Array.isArray(value)) {
    const out = new Array(value.length);
    seen.set(value, out);
    for (let i = 0; i < value.length; i += 1) {
      if (i in value) out[i] = cloneValue(value[i], depth + 1, seen);
    }
    return out;
  }
  if (ArrayBuffer.isView(value)) {
    return new value.constructor(value);
  }
  const out = Object.getPrototypeOf(value) === null ? Object.create(null) : {};
  seen.set(value, out);
  for (const key of Object.keys(value)) out[key] = cloneValue(value[key], depth + 1, seen);
  return out;
}

function mutateLeaf(value, mutate, depth = 0) {
  if (value === null || typeof value !== 'object' || depth > 12) return mutate(value);
  if (Array.isArray(value)) {
    if (value.length === 0) {
      value.push(mutate(0));
      return value;
    }
    const index = Math.floor(mutate(0.5) * 1);
    void index;
    const at = 0;
    value[at] = mutateLeaf(value[at], mutate, depth + 1);
    return value;
  }
  if (ArrayBuffer.isView(value)) {
    if (value.length === 0) return value;
    value[0] = value[0] === 1 ? 2 : 1;
    return value;
  }
  const keys = Object.keys(value);
  if (keys.length === 0) {
    value.added = mutate(0);
    return value;
  }
  const key = keys[Math.floor(mutate(0.4) * keys.length) % keys.length];
  value[key] = mutateLeaf(value[key], mutate, depth + 1);
  return value;
}

test('side-form cache hit/miss matches baseline equality over random nested structures', () => {
  const rnd = mulberry32(0x8740c0de);
  let cases = 0;
  let hits = 0;
  let misses = 0;
  let unsupported = 0;

  const rowFor = (extra) => (extra === undefined ? { fontFamilyId: 1 } : { fontFamilyId: 1, extra });
  for (let c = 0; c < 150; c += 1) {
    const words = sideRow(16 + (c % 40));
    const shared = { keyPool: [] };
    const origExtra = randomValue(rnd, 0, shared);
    const tables = { textExtras: [rowFor(origExtra)], fontFamilies: ['Arial, sans-serif', 'Verdana, sans-serif'] };

    const first = normalizeStyleRecordV2Only({ words, tables });
    assert.equal(first.fontFamily, 'Arial');
    let currentMeta = styleV2MetaOf(first);
    let currentSnapshot = baselineSnapshot(rowFor(origExtra), 0, []);
    assert.notEqual(currentSnapshot, UNSUPPORTED, 'generated original must be snapshottable');

    for (let v = 0; v < 8; v += 1) {
      const variant = v < 4 ? cloneValue(origExtra) : mutateLeaf(cloneValue(origExtra), (x) => {
        if (typeof x === 'number') return x === 1 ? 2 : 1;
        if (typeof x === 'string') return `${x}!`;
        return x === null ? undefined : null;
      });
      const row = rowFor(variant);
      tables.textExtras[0] = row;
      const result = normalizeStyleRecordV2Only({ words, tables });
      const meta = styleV2MetaOf(result);
      const variantSnapshot = baselineSnapshot(row, 0, []);
      if (variantSnapshot === UNSUPPORTED) {
        unsupported += 1;
        misses += 1;
        assert.notEqual(meta, currentMeta, 'unsupported variant must not reuse a cached entry');
        assert.deepStrictEqual(result, first);
        continue;
      }
      const equal = baselineEqual(row, currentSnapshot, 0);
      if (equal) {
        hits += 1;
        assert.equal(meta, currentMeta, `expected cache hit at case ${c} variant ${v}`);
      } else {
        misses += 1;
        assert.notEqual(meta, currentMeta, `expected cache miss at case ${c} variant ${v}`);
        currentMeta = meta;
        currentSnapshot = variantSnapshot;
      }
      assert.deepStrictEqual(result, first, 'ignored extras must not alter the normalized style');
    }
    cases += 1;
  }
  assert.equal(cases, 150);
  assert.ok(hits > 0 && misses > 0, `exercise both paths (hits=${hits}, misses=${misses}, unsupported=${unsupported})`);
});

test('scalar edge semantics: NaN, -0/+0, undefined vs missing, holes, key order and prototypes', () => {
  const words = sideRow(20);
  const tables = familyTables({ a: 1, b: 2 });

  const first = normalizeStyleRecordV2Only({ words, tables });
  const meta0 = styleV2MetaOf(first);

  // Same values with a reordered key insertion order: key insertion order is
  // NOT part of equality (the snapshot's key list is matched by name via the
  // baseline's slow key-count path), so the reordered object hits the entry.
  tables.textExtras[0] = { fontFamilyId: 1, extra: { b: 2, a: 1 } };
  assert.equal(styleV2MetaOf(normalizeStyleRecordV2Only({ words, tables })), meta0,
    'key insertion order is not part of equality: the reordered object still hits the entry');
  const reordered = normalizeStyleRecordV2Only({ words, tables });
  const reorderedMeta = styleV2MetaOf(reordered);
  assert.equal(reorderedMeta, meta0, 'reordered keys share the same cached entry');
  assert.deepStrictEqual(reordered, first);

  // Added key misses; removed key misses back to the stored entry's order
  // only when content matches a stored snapshot.
  tables.textExtras[0] = { fontFamilyId: 1, extra: { a: 1, b: 2, c: 3 } };
  const added = normalizeStyleRecordV2Only({ words, tables });
  const addedMeta = styleV2MetaOf(added);
  assert.notEqual(addedMeta, meta0, 'extra key must miss');
  assert.deepStrictEqual(added, first);
  tables.textExtras[0] = { fontFamilyId: 1, extra: { a: 1, b: 2 } };
  const restored = normalizeStyleRecordV2Only({ words, tables });
  const restoredMeta = styleV2MetaOf(restored);
  assert.notEqual(restoredMeta, addedMeta, 'the added-key variant replaced the slot, so restoring misses');
  assert.deepStrictEqual(restored, first);
  assert.equal(styleV2MetaOf(normalizeStyleRecordV2Only({ words, tables })), restoredMeta,
    'restored content hits its newly stored entry');

  // -0 and +0 are distinct snapshot values (Object.is semantics)
  tables.textExtras[0] = { fontFamilyId: 1, extra: { z: -0 } };
  const negZero = normalizeStyleRecordV2Only({ words, tables });
  const negZeroMeta = styleV2MetaOf(negZero);
  assert.equal(styleV2MetaOf(normalizeStyleRecordV2Only({ words, tables })), negZeroMeta, '-0 hits its own entry');
  tables.textExtras[0] = { fontFamilyId: 1, extra: { z: 0 } };
  const posZero = normalizeStyleRecordV2Only({ words, tables });
  const posZeroMeta = styleV2MetaOf(posZero);
  assert.notEqual(posZeroMeta, negZeroMeta, '-0 must not equal +0');
  assert.equal(styleV2MetaOf(normalizeStyleRecordV2Only({ words, tables })), posZeroMeta, '+0 hits its own entry');

  // NaN === NaN under Object.is; both must hit
  tables.textExtras[0] = { fontFamilyId: 1, extra: { nan: NaN, list: [1, NaN, -0] } };
  const nanFirst = normalizeStyleRecordV2Only({ words, tables });
  const nanMeta = styleV2MetaOf(nanFirst);
  const nanAgain = normalizeStyleRecordV2Only({ words, tables });
  assert.equal(styleV2MetaOf(nanAgain), nanMeta, 'NaN fields compare equal');
  tables.textExtras[0] = { fontFamilyId: 1, extra: { nan: NaN, list: [1, NaN, 0] } };
  assert.notEqual(styleV2MetaOf(normalizeStyleRecordV2Only({ words, tables })), nanMeta, 'nested -0 vs 0 differs');

  // Missing key vs undefined value: absent key is not equal to present undefined
  tables.textExtras[0] = { fontFamilyId: 1, extra: { a: undefined } };
  const undefFirst = normalizeStyleRecordV2Only({ words, tables });
  const undefMeta = styleV2MetaOf(undefFirst);
  assert.equal(styleV2MetaOf(normalizeStyleRecordV2Only({ words, tables })), undefMeta, 'undefined value hits its entry');
  tables.textExtras[0] = { fontFamilyId: 1, extra: {} };
  const emptyFirst = normalizeStyleRecordV2Only({ words, tables });
  assert.notEqual(styleV2MetaOf(emptyFirst), undefMeta, 'missing key differs from present undefined');
  assert.equal(styleV2MetaOf(normalizeStyleRecordV2Only({ words, tables })), styleV2MetaOf(emptyFirst),
    'empty object hits its own entry');
  tables.textExtras[0] = { fontFamilyId: 1, extra: { a: undefined } };
  assert.notEqual(styleV2MetaOf(normalizeStyleRecordV2Only({ words, tables })), undefMeta,
    'the slot now holds the empty-object entry, so {a: undefined} misses again');
  assert.equal(styleV2MetaOf(normalizeStyleRecordV2Only({ words, tables })),
    styleV2MetaOf(normalizeStyleRecordV2Only({ words, tables })),
    'after the miss the new entry is stable');

  // Sparse array hole vs explicit undefined compare equal (index access yields undefined)
  tables.textExtras[0] = { fontFamilyId: 1, extra: { h: new Array(2) } };
  const holeMeta = styleV2MetaOf(normalizeStyleRecordV2Only({ words, tables }));
  tables.textExtras[0] = { fontFamilyId: 1, extra: { h: [undefined, undefined] } };
  assert.equal(styleV2MetaOf(normalizeStyleRecordV2Only({ words, tables })), holeMeta,
    'baseline snapshots arrays by index so holes equal explicit undefined');

  // Typed arrays: NaN equals NaN, -0 differs from +0, constructor name matters
  tables.textExtras[0] = { fontFamilyId: 1, extra: { t: new Float32Array([1.5, NaN, -0]) } };
  const typedMeta = styleV2MetaOf(normalizeStyleRecordV2Only({ words, tables }));
  tables.textExtras[0] = { fontFamilyId: 1, extra: { t: new Float32Array([1.5, NaN, -0]) } };
  assert.equal(styleV2MetaOf(normalizeStyleRecordV2Only({ words, tables })), typedMeta, 'typed arrays compare by value');
  tables.textExtras[0] = { fontFamilyId: 1, extra: { t: new Float32Array([1.5, NaN, 0]) } };
  assert.notEqual(styleV2MetaOf(normalizeStyleRecordV2Only({ words, tables })), typedMeta, 'typed -0 differs from 0');
  tables.textExtras[0] = { fontFamilyId: 1, extra: { t: new Float64Array([1.5, NaN, 0]) } };
  assert.notEqual(styleV2MetaOf(normalizeStyleRecordV2Only({ words, tables })), typedMeta, 'typed constructor differs');

  // Null-prototype objects are supported; plain object vs null-proto still compares equal
  tables.textExtras[0] = { fontFamilyId: 1, extra: { p: Object.assign(Object.create(null), { x: 1 }) } };
  const nullProtoMeta = styleV2MetaOf(normalizeStyleRecordV2Only({ words, tables }));
  tables.textExtras[0] = { fontFamilyId: 1, extra: { p: { x: 1 } } };
  assert.equal(styleV2MetaOf(normalizeStyleRecordV2Only({ words, tables })), nullProtoMeta,
    'plain and null-prototype objects share snapshot equality');

  // Extra own key misses; class instances / functions / symbols / bigints are unsupported (never cached)
  tables.textExtras[0] = { fontFamilyId: 1, extra: { x: 1 } };
  const plainMeta = styleV2MetaOf(normalizeStyleRecordV2Only({ words, tables }));
  tables.textExtras[0] = { fontFamilyId: 1, extra: { x: 1, y: 2 } };
  assert.notEqual(styleV2MetaOf(normalizeStyleRecordV2Only({ words, tables })), plainMeta);
  class Custom { constructor() { this.x = 1; } }
  for (const bad of [new Custom(), () => 1, Symbol('s'), 10n]) {
    tables.textExtras[0] = { fontFamilyId: 1, extra: { v: bad } };
    const a = normalizeStyleRecordV2Only({ words, tables });
    const b = normalizeStyleRecordV2Only({ words, tables });
    assert.notEqual(styleV2MetaOf(b), styleV2MetaOf(a), 'unsupported values must never be cached');
    assert.deepStrictEqual(a, first);
  }
});

test('cycles and shared references keep baseline cache behaviour', () => {
  const words = sideRow(24);
  const tables = familyTables(undefined);

  // Self-referencing row: baseline snapshot is unsupported -> never cached,
  // every call misses but decodes correctly.
  const selfRow = { fontFamilyId: 1 };
  selfRow.self = selfRow;
  tables.textExtras = [selfRow];
  const first = normalizeStyleRecordV2Only({ words, tables });
  assert.equal(first.fontFamily, 'Arial');
  const second = normalizeStyleRecordV2Only({ words, tables });
  assert.notEqual(styleV2MetaOf(second), styleV2MetaOf(first), 'cyclic rows are never cached');
  assert.deepStrictEqual(second, first);
  selfRow.fontFamilyId = 2;
  assert.equal(normalizeStyleRecordV2Only({ words, tables }).fontFamily, 'Verdana', 'cyclic rows must not serve stale styles');

  // Mutual cycle a <-> b is also unsupported
  const a = { fontFamilyId: 1 };
  const b = { a, c: a };
  a.b = b;
  a.d = b;
  tables.textExtras = [a];
  const cyc = normalizeStyleRecordV2Only({ words, tables });
  assert.equal(cyc.fontFamily, 'Arial');
  assert.notEqual(styleV2MetaOf(normalizeStyleRecordV2Only({ words, tables })), styleV2MetaOf(cyc));

  // Shared non-cyclic references are snapshotted without false cycle cuts and
  // stay invalidated by in-place edits through either path.
  const shared = { k: 1 };
  tables.textExtras = [{ fontFamilyId: 1, extra: { left: shared, right: shared } }];
  const s1 = normalizeStyleRecordV2Only({ words, tables });
  const s1Meta = styleV2MetaOf(s1);
  assert.equal(styleV2MetaOf(normalizeStyleRecordV2Only({ words, tables })), s1Meta, 'shared refs hit');
  shared.k = 2;
  const s2 = normalizeStyleRecordV2Only({ words, tables });
  assert.notEqual(styleV2MetaOf(s2), s1Meta, 'shared ref edit invalidates');
  shared.k = 1;
  assert.notEqual(styleV2MetaOf(normalizeStyleRecordV2Only({ words, tables })), styleV2MetaOf(s2));
});

test('depth limit beyond 32 stays uncached and decodes correctly', () => {
  const words = sideRow(28);
  const tables = familyTables(undefined);
  let deep = { leaf: 1 };
  for (let i = 0; i < 40; i += 1) deep = { down: deep };
  tables.textExtras = [{ fontFamilyId: 1, extra: deep }];
  const first = normalizeStyleRecordV2Only({ words, tables });
  assert.equal(first.fontFamily, 'Arial');
  const second = normalizeStyleRecordV2Only({ words, tables });
  assert.notEqual(styleV2MetaOf(second), styleV2MetaOf(first), 'depth>32 is unsupported and not cached');
  assert.deepStrictEqual(second, first);
});

test('decode-relevant in-place edits invalidate and restoring restores the style', () => {
  const words = sideRow(32);
  const rows = [{ fontFamilyId: 1 }];
  const tables = { textExtras: rows, fontFamilies: ['Arial, sans-serif', 'Verdana, sans-serif'] };
  const first = normalizeStyleRecordV2Only({ words, tables });
  const firstMeta = styleV2MetaOf(first);
  assert.equal(first.fontFamily, 'Arial');
  assert.equal(styleV2MetaOf(normalizeStyleRecordV2Only({ words, tables })), firstMeta);

  rows[0].fontFamilyId = 2;
  const changed = normalizeStyleRecordV2Only({ words, tables });
  assert.equal(changed.fontFamily, 'Verdana');
  assert.notEqual(styleV2MetaOf(changed), firstMeta);

  rows[0].fontFamilyId = 1;
  const restored = normalizeStyleRecordV2Only({ words, tables });
  assert.equal(restored.fontFamily, 'Arial');
  assert.notEqual(styleV2MetaOf(restored), styleV2MetaOf(changed));
  assert.equal(styleV2MetaOf(normalizeStyleRecordV2Only({ words, tables })), styleV2MetaOf(restored));
});

test('frozen side rows hit by reference and never serve stale content', () => {
  const words = sideRow(36);
  const frozenRow = deepFreeze({ fontFamilyId: 1, extra: { nan: NaN, neg: -0, list: [1, 2] } });
  const tables = deepFreeze({
    textExtras: [frozenRow],
    fontFamilies: ['Arial, sans-serif', 'Verdana, sans-serif'],
  });
  const first = normalizeStyleRecordV2Only({ words, tables });
  const second = normalizeStyleRecordV2Only({ words, tables });
  assert.equal(styleV2MetaOf(second), styleV2MetaOf(first), 'same deeply frozen row reference hits');
  assert.notEqual(second, first, 'hit still returns a fresh top-level style');
  assert.deepStrictEqual(second, first);

  const mutableTables = { textExtras: [frozenRow], fontFamilies: ['Arial, sans-serif', 'Verdana, sans-serif'] };
  normalizeStyleRecordV2Only({ words, tables: mutableTables });
  mutableTables.textExtras[0] = deepFreeze({ fontFamilyId: 2 });
  const replaced = normalizeStyleRecordV2Only({ words, tables: mutableTables });
  assert.equal(replaced.fontFamily, 'Verdana', 'replaced frozen row invalidates');
  mutableTables.textExtras[0] = deepFreeze({ fontFamilyId: 1 });
  const restored = normalizeStyleRecordV2Only({ words, tables: mutableTables });
  assert.equal(restored.fontFamily, 'Arial');

  // Frozen accessor rows must not be treated as deeply frozen data
  let familyId = 1;
  const getterRow = Object.freeze({
    get fontFamilyId() {
      return familyId;
    },
  });
  const accessorTables = { textExtras: [getterRow], fontFamilies: ['Arial, sans-serif', 'Verdana, sans-serif'] };
  assert.equal(normalizeStyleRecordV2Only({ words, tables: accessorTables }).fontFamily, 'Arial');
  familyId = 2;
  assert.equal(normalizeStyleRecordV2Only({ words, tables: accessorTables }).fontFamily, 'Verdana',
    'frozen getter row still content-compares');
});

test('clone mutation isolation and key-order parity with uncached output', () => {
  const words = sideRow(40);
  const tables = familyTables({ nested: { deep: [1, 2] } });
  tables.fontFamilies = ['"Times New Roman", Georgia, serif', 'Verdana, sans-serif'];
  tables.textExtras[0].fontVariantNumericMask = 18;
  const first = normalizeStyleRecordV2Only({ words, tables });
  const hit = normalizeStyleRecordV2Only({ words, tables });
  assert.notEqual(hit, first, 'cache hit returns a fresh top-level object');
  assert.deepStrictEqual(Object.keys(hit), Object.keys(first), 'clone keeps the exact template key order');
  assert.deepStrictEqual(hit, first);

  const freshWords = new Uint32Array(words);
  const fresh = normalizeStyleRecordV2Only({ words: freshWords, tables });
  assert.equal(styleV2MetaOf(fresh), styleV2MetaOf(hit), 'a different word array with equal words hits by content');
  assert.notEqual(fresh, hit, 'a cache hit still returns a fresh top-level style');
  assert.deepStrictEqual(fresh, first);

  const mutableArrays = [
    'bgColor', 'color', 'borderColor', 'borderWidths', 'radius', 'paddingWidths',
    'textShadowRef', 'filter', 'backdropFilter', 'fontFamilyList', 'fontVariantNumeric',
  ];
  const a = normalizeStyleRecordV2Only({ words, tables });
  for (const key of mutableArrays) {
    assert.notEqual(a[key], first[key], `${key} must be copied per call`);
    if (Array.isArray(a[key]) && a[key].length > 0) {
      if (typeof a[key][0] === 'number') a[key][0] = -999;
      else a[key].push('Poisoned');
    }
  }
  a.bgColor[0] = -999;
  a.color[0] = -999;
  a.borderColor[0] = -999;
  a.borderWidths[0] = -999;
  a.radius[0] = -999;
  a.paddingWidths[0] = -999;
  a.fontSize = 999;
  a.fontFamily = 'Poisoned';
  a.display = 999;
  a.radiusPercent = 42;
  const b = normalizeStyleRecordV2Only({ words, tables });
  assert.deepStrictEqual(b, first, 'caller mutations never leak into the cached template');
  assert.notEqual(b.fontFamilyList, a.fontFamilyList);
  assert.equal(b.fontSize, 40);
  assert.equal(b.radiusPercent, undefined);
  assert.deepStrictEqual(b.fontFamilyList, ['Times New Roman', 'Georgia', 'serif']);

  // Optional rev2 fields keep their key order in clones too
  const rev2Words = sideRow(44);
  rev2Words[0] = STYLE_RECORD_V2_SCHEMA_REV_V2;
  rev2Words[STYLE_V2_REV2_WORD.EXTRAS_FLAGS] = STYLE_V2_REV2_FLAG.OUTLINE_WIDTH_PRESENT_BIT
    | (4 << STYLE_V2_REV2_FLAG.OUTLINE_STYLE_SHIFT)
    | (5 << STYLE_V2_REV2_FLAG.RADIUS_PERCENT_SHIFT);
  const rev2Tables = familyTables(undefined);
  const rev2First = normalizeStyleRecordV2Only({ words: rev2Words, tables: rev2Tables });
  const rev2Hit = normalizeStyleRecordV2Only({ words: rev2Words, tables: rev2Tables });
  assert.equal(rev2First.radiusPercent, 5);
  assert.equal(rev2First.outlineStyle, 'solid');
  assert.equal(rev2First.outlineWidthPresent, true);
  assert.deepStrictEqual(Object.keys(rev2Hit), Object.keys(rev2First));
  assert.deepStrictEqual(rev2Hit, rev2First);
  assert.notEqual(rev2Hit, rev2First);
});

test('numeric side-form key does not alias across gradientRegistrySize, words or refBox', () => {
  const words = sideRow(48);
  const tablesA = familyTables(undefined, 'Verdana, sans-serif');
  const first = normalizeStyleRecordV2Only({ words, tables: tablesA });
  const firstMeta = styleV2MetaOf(first);
  // same words + same tables hits
  assert.equal(styleV2MetaOf(normalizeStyleRecordV2Only({ words, tables: tablesA })), firstMeta);

  // gradientRegistrySize (gradLen) for a rev2 row with textGradient participates in the key
  const rev2 = sideRow(52);
  rev2[0] = STYLE_RECORD_V2_SCHEMA_REV_V2;
  rev2[STYLE_V2_REV2_WORD.EXTRAS_FLAGS] = STYLE_V2_REV2_FLAG.TEXT_GRADIENT_BIT;
  rev2[STYLE_V2_REV2_WORD.EXTRAS_REF] = 1;
  const gradientRow = (angle) => ({
    kind: 1,
    angle: { unit: 1, value: angle },
    stops: [{ color: [1, 0, 0, 1], offset: { unit: 0 } }],
  });
  const gradTables = { gradients: [gradientRow(90)], textExtras: [{ fontFamilyId: 1 }], fontFamilies: ['Arial, sans-serif'] };
  const g1 = normalizeStyleRecordV2Only({ words: rev2, tables: gradTables });
  const g1Meta = styleV2MetaOf(g1);
  gradTables.gradients.push(gradientRow(180));
  const g2 = normalizeStyleRecordV2Only({ words: rev2, tables: gradTables });
  assert.notEqual(styleV2MetaOf(g2), g1Meta, 'gradLen change must miss the cache key');
  assert.equal(g2.textGradient.angle, 90);
  assert.equal(styleV2MetaOf(normalizeStyleRecordV2Only({ words: rev2, tables: gradTables })), styleV2MetaOf(g2));

  // Slightly different words never alias
  const other = new Uint32Array(words);
  other[STYLE_V2_PAINT_WORD.COLOR_R] = f32Word(0.25);
  const otherResult = normalizeStyleRecordV2Only({ words: other, tables: tablesA });
  assert.notEqual(styleV2MetaOf(otherResult), firstMeta);
  assert.equal(otherResult.color[0], Math.fround(0.25));

  // Cache bound stays correct beyond 1024 side-form entries
  for (let i = 0; i < 1100; i += 1) {
    const sized = sideRow(100 + i);
    const r = normalizeStyleRecordV2Only({ words: sized, tables: tablesA });
    assert.equal(r.fontSize, 100 + i);
    assert.equal(r.fontFamily, 'Arial');
  }
  const tail = sideRow(100 + 1099);
  assert.equal(normalizeStyleRecordV2Only({ words: tail, tables: tablesA }).fontSize, 1199);
});
