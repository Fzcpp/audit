import test from 'node:test';
import assert from 'node:assert/strict';

import {
  STYLE_V2_WORD,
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

function deepFreeze(value, seen = new Set()) {
  if (value === null || typeof value !== 'object' || seen.has(value)) return value;
  seen.add(value);
  for (const key of Reflect.ownKeys(value)) {
    const desc = Object.getOwnPropertyDescriptor(value, key);
    if (desc && 'value' in desc) deepFreeze(desc.value, seen);
  }
  return Object.freeze(value);
}

// Counts property reads on an unfrozen child target through a transparent
// proxy: a reference fast-path hit (proven deeply frozen root) skips
// v2SideValueSnapshotEqual completely and performs 0 reads on the child,
// whereas a snapshot deep compare walks into the child and reads its keys.
function makeReadProbe(target, counter) {
  return new Proxy(target, {
    get(t, key, receiver) {
      counter.reads += 1;
      return Reflect.get(t, key, receiver);
    },
  });
}

test('graph with one unfrozen nested object is not marked deeply frozen (repeated snapshot compare)', () => {
  const words = sideRow(16);
  const leafTarget = { offset: 10, tag: 'leaf' };
  const counter = { reads: 0 };
  const leafProbe = makeReadProbe(leafTarget, counter);
  const root = Object.freeze({ fontFamilyId: 1, payload: leafProbe });
  assert.equal(Object.isFrozen(root), true);
  assert.equal(Object.isFrozen(leafTarget), false);

  const tables = {
    textExtras: [root],
    fontFamilies: ['Arial, sans-serif', 'Verdana, sans-serif'],
  };

  const first = normalizeStyleRecordV2Only({ words, tables });
  assert.equal(first.fontFamily, 'Arial');

  counter.reads = 0;
  const second = normalizeStyleRecordV2Only({ words, tables });
  assert.deepStrictEqual(second, first);
  assert.ok(counter.reads > 0,
    'unfrozen nested descendant must force deep snapshot compare instead of reference skip');
  const afterSecond = counter.reads;

  const third = normalizeStyleRecordV2Only({ words, tables });
  assert.deepStrictEqual(third, first);
  assert.ok(counter.reads > afterSecond, 'every lookup keeps content-comparing an unproven root');
});

test('freezing the unfrozen nested object proves graph frozen on the next store and lookup', () => {
  const leafTarget = { unit: 1, value: 12 };
  const counter = { reads: 0 };
  const leafProbe = makeReadProbe(leafTarget, counter);
  const child = { nested: leafProbe, list: [1, 2] };
  const root = Object.freeze({ fontFamilyId: 1, child });
  Object.freeze(child.list);
  Object.freeze(child);

  const tables = {
    textExtras: [root],
    fontFamilies: ['Arial, sans-serif', 'Verdana, sans-serif'],
  };

  const wordsBefore = sideRow(18);
  normalizeStyleRecordV2Only({ words: wordsBefore, tables });
  counter.reads = 0;
  normalizeStyleRecordV2Only({ words: wordsBefore, tables });
  assert.ok(counter.reads > 0, 'before freezing leafTarget, root is not reference-skipped');

  Object.freeze(leafTarget);
  assert.equal(Object.isFrozen(leafTarget), true);
  assert.equal(Object.isFrozen(child), true);
  assert.equal(Object.isFrozen(root), true);

  const wordsAfter = sideRow(19);
  const storedFrozen = normalizeStyleRecordV2Only({ words: wordsAfter, tables });
  assert.equal(storedFrozen.fontSize, 19);
  counter.reads = 0;
  const hitFrozen = normalizeStyleRecordV2Only({ words: wordsAfter, tables });
  assert.deepStrictEqual(hitFrozen, storedFrozen);
  assert.notEqual(hitFrozen, storedFrozen, 'reference hit still returns a fresh top-level object');
  assert.notEqual(hitFrozen.bgColor, storedFrozen.bgColor);
  assert.equal(counter.reads, 0, 'fully frozen graph now skips snapshot deep compare by reference');
});

test('proven deeply frozen root stays proven across later top-level checks', () => {
  const innerTarget = [7, 8, 9];
  let ownKeysReads = 0;
  const innerProbe = new Proxy(innerTarget, {
    ownKeys(t) {
      ownKeysReads += 1;
      return Reflect.ownKeys(t);
    },
  });
  const root = { fontFamilyId: 1, extra: { inner: innerProbe, arr: [1, 2, 3] } };
  deepFreeze(root);
  assert.equal(Object.isFrozen(root), true);
  assert.equal(Object.isFrozen(innerTarget), true);

  const tables = {
    textExtras: [root],
    fontFamilies: ['Arial, sans-serif', 'Verdana, sans-serif'],
  };

  const words0 = sideRow(30);
  const first = normalizeStyleRecordV2Only({ words: words0, tables });
  assert.ok(ownKeysReads > 0, 'first proof walks the frozen graph');
  ownKeysReads = 0;

  for (let i = 0; i < 3; i += 1) {
    const hit = normalizeStyleRecordV2Only({ words: words0, tables });
    assert.deepStrictEqual(hit, first);
    assert.equal(styleV2MetaOf(hit), styleV2MetaOf(first));
  }
  assert.equal(ownKeysReads, 0, 'reference hits do not re-traverse proven frozen graph');

  for (let i = 0; i < 4; i += 1) {
    const freshWords = sideRow(40 + i);
    const freshResult = normalizeStyleRecordV2Only({ words: freshWords, tables });
    assert.equal(freshResult.fontSize, 40 + i);
  }
  assert.equal(ownKeysReads, 0, 'WeakSet root proof stays cached across subsequent store checks');

  tables.textExtras = [deepFreeze({ fontFamilyId: 2, extra: { inner: [7, 8, 9], arr: [1, 2, 3] } })];
  const replaced = normalizeStyleRecordV2Only({ words: words0, tables });
  assert.equal(replaced.fontFamily, 'Verdana', 'replacing frozen row reference still invalidates');
});

test('frozen getter and frozen array accessor index are never treated as plain data proof', () => {
  let familyId = 1;
  const getterRow = Object.freeze({
    get fontFamilyId() { return familyId; },
  });
  const words = sideRow(50);
  const tables = { textExtras: [getterRow], fontFamilies: ['Arial, sans-serif', 'Verdana, sans-serif'] };
  assert.equal(normalizeStyleRecordV2Only({ words, tables }).fontFamily, 'Arial');
  familyId = 2;
  assert.equal(normalizeStyleRecordV2Only({ words, tables }).fontFamily, 'Verdana',
    'frozen getter row must still content-compare');

  const counter = { reads: 0 };
  const accessorArr = [1, 2];
  Object.defineProperty(accessorArr, '0', {
    get() { return 1; },
    enumerable: true,
    configurable: true,
  });
  Object.freeze(accessorArr);
  const arrProbe = makeReadProbe(accessorArr, counter);
  const holder = Object.freeze({ fontFamilyId: 1, list: arrProbe });
  const tables2 = { textExtras: [holder], fontFamilies: ['Arial, sans-serif'] };
  normalizeStyleRecordV2Only({ words, tables: tables2 });
  counter.reads = 0;
  normalizeStyleRecordV2Only({ words, tables: tables2 });
  assert.ok(counter.reads > 0, 'accessor element on frozen array is never proven deeply frozen');
});

test('non-plain objects, empty typed arrays, functions, symbols and cycles never poison frozen proof', () => {
  const words = sideRow(52);
  class Box { constructor() { this.x = 1; } }
  const cycleA = { fontFamilyId: 1 };
  const cycleB = { fontFamilyId: 1, a: cycleA };
  cycleA.b = cycleB;
  Object.freeze(cycleA);
  Object.freeze(cycleB);

  const candidates = [
    Object.freeze(new Float32Array(0)),
    Object.freeze(new Box()),
    Object.freeze(() => 1),
    Symbol('s'),
    10n,
    cycleA,
  ];
  for (const candidate of candidates) {
    const tables = {
      textExtras: [Object.freeze({ fontFamilyId: 1, payload: candidate })],
      fontFamilies: ['Arial, sans-serif', 'Verdana, sans-serif'],
    };
    const a = normalizeStyleRecordV2Only({ words, tables });
    const b = normalizeStyleRecordV2Only({ words, tables });
    assert.deepStrictEqual(b, a, 'unsupported/cyclic payloads still decode identically');
    if (ArrayBuffer.isView(candidate)) {
      assert.equal(styleV2MetaOf(a), styleV2MetaOf(b),
        'row itself is plain data and snapshot compare still hits cache for equal content');
    } else {
      assert.notEqual(styleV2MetaOf(a), styleV2MetaOf(b),
        'snapshot-unsupported or cyclic payload is never memoized');
    }
  }
});

test('snapshot equality parity for NaN, -0/+0, typed arrays, prototypes, key order and holes', () => {
  const words = sideRow(26);

  const row1 = { fontFamilyId: 1, extra: { v: -0 } };
  const t1 = { textExtras: [row1], fontFamilies: ['Arial, sans-serif'] };
  const m1 = styleV2MetaOf(normalizeStyleRecordV2Only({ words, tables: t1 }));
  assert.equal(styleV2MetaOf(normalizeStyleRecordV2Only({ words, tables: t1 })), m1);
  row1.extra.v = 0;
  assert.notEqual(styleV2MetaOf(normalizeStyleRecordV2Only({ words, tables: t1 })), m1, '-0 vs +0 invalidates');

  const row2 = { fontFamilyId: 1, extra: { v: NaN } };
  const t2 = { textExtras: [row2], fontFamilies: ['Arial, sans-serif'] };
  const n1 = styleV2MetaOf(normalizeStyleRecordV2Only({ words, tables: t2 }));
  assert.equal(styleV2MetaOf(normalizeStyleRecordV2Only({ words, tables: t2 })), n1, 'NaN equals NaN');

  const row3 = { fontFamilyId: 1, extra: { v: new Float32Array([1.5, NaN, -0]) } };
  const t3 = { textExtras: [row3], fontFamilies: ['Arial, sans-serif'] };
  const k1 = styleV2MetaOf(normalizeStyleRecordV2Only({ words, tables: t3 }));
  row3.extra.v = new Float32Array([1.5, NaN, -0]);
  assert.equal(styleV2MetaOf(normalizeStyleRecordV2Only({ words, tables: t3 })), k1, 'equal typed arrays hit');
  row3.extra.v = new Float32Array([1.5, NaN, 0]);
  const k2 = styleV2MetaOf(normalizeStyleRecordV2Only({ words, tables: t3 }));
  assert.notEqual(k2, k1, 'typed -0 vs +0 invalidates');
  row3.extra.v = new Float64Array([1.5, NaN, -0]);
  assert.notEqual(styleV2MetaOf(normalizeStyleRecordV2Only({ words, tables: t3 })), k2, 'ctor change invalidates');

  const row4 = { fontFamilyId: 1, extra: { v: Object.assign(Object.create(null), { x: 1, y: 2 }) } };
  const t4 = { textExtras: [row4], fontFamilies: ['Arial, sans-serif'] };
  const p1 = styleV2MetaOf(normalizeStyleRecordV2Only({ words, tables: t4 }));
  row4.extra.v = { y: 2, x: 1 };
  assert.equal(styleV2MetaOf(normalizeStyleRecordV2Only({ words, tables: t4 })), p1,
    'null-proto and reordered plain object keys compare equal via slow path');
  row4.extra.v = { x: 1, y: 2, z: 3 };
  assert.notEqual(styleV2MetaOf(normalizeStyleRecordV2Only({ words, tables: t4 })), p1, 'extra key invalidates');

  const row5 = { fontFamilyId: 1, extra: { v: [1, , 3] } };
  const t5 = { textExtras: [row5], fontFamilies: ['Arial, sans-serif'] };
  const h1 = styleV2MetaOf(normalizeStyleRecordV2Only({ words, tables: t5 }));
  row5.extra.v = [1, undefined, 3];
  assert.equal(styleV2MetaOf(normalizeStyleRecordV2Only({ words, tables: t5 })), h1, 'sparse hole equals undefined');

  const row6 = { fontFamilyId: 1, extra: { v: { x: 1 } } };
  const t6 = { textExtras: [row6], fontFamilies: ['Arial, sans-serif'] };
  normalizeStyleRecordV2Only({ words, tables: t6 });
  row6.extra.v = Object.create({ inheritedKey: 1 }, { own: { value: 2, enumerable: true } });
  const u1 = styleV2MetaOf(normalizeStyleRecordV2Only({ words, tables: t6 }));
  const u2 = styleV2MetaOf(normalizeStyleRecordV2Only({ words, tables: t6 }));
  assert.notEqual(u2, u1, 'custom prototype object is unsupported for snapshot memo');
});

test('cloneNormalizedV2Style keeps fresh top-level object and copied small arrays', () => {
  const words = sideRow(28);
  words[STYLE_V2_WORD.OPACITY_VALUE] = f32Word(0.5);
  const frozenRow = deepFreeze({ fontFamilyId: 1, list: [1, 2, 3] });
  const tables = { textExtras: [frozenRow], fontFamilies: ['Arial, sans-serif'] };
  const a = normalizeStyleRecordV2Only({ words, tables });
  const b = normalizeStyleRecordV2Only({ words, tables });
  assert.notEqual(a, b);
  assert.equal(styleV2MetaOf(a), styleV2MetaOf(b));
  assert.deepStrictEqual(a, b);
  assert.deepStrictEqual(Object.keys(a), Object.keys(b));
  for (const key of ['bgColor', 'color', 'borderColor', 'borderWidths', 'radius', 'paddingWidths']) {
    assert.notEqual(a[key], b[key], `${key} must be a fresh array per call`);
  }
  a.bgColor[0] = 99;
  a.fontSize = 999;
  const c = normalizeStyleRecordV2Only({ words, tables });
  assert.deepStrictEqual(c, b, 'caller mutation of returned style must never leak into cached template');
});
