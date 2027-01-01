// STYLEV2NORMPERF: equivalence and boundary coverage for the targeted
// hot-path optimization in style-record-v2-normalize.mjs (side-row snapshot
// compare without per-node tag branch overhead or cycle-Set churn). The cached
// side-form path must stay behaviour-identical for plain objects, arrays,
// typed arrays, null-prototype objects, shared references, cycles and deep
// nesting, and cyclic input must never stack-overflow.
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
  SIDE_V2_GRADIENT_KIND,
  SIDE_V2_UNIT as SIDE_UNIT,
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

function sideRow() {
  const row = encodeStyleRecordV2({ fontSize: 16, opacity: 0.75 });
  row[STYLE_V2_PAINT_WORD.BACKGROUND_COLOR_R] = f32Word(0.1);
  row[STYLE_V2_PAINT_WORD.BACKGROUND_COLOR_G] = f32Word(0.2);
  row[STYLE_V2_PAINT_WORD.BACKGROUND_COLOR_B] = f32Word(0.3);
  row[STYLE_V2_PAINT_WORD.BACKGROUND_COLOR_A] = f32Word(1);
  row[STYLE_V2_PAINT_WORD.COLOR_R] = f32Word(0.9);
  row[STYLE_V2_PAINT_WORD.COLOR_G] = f32Word(0.8);
  row[STYLE_V2_PAINT_WORD.COLOR_B] = f32Word(0.7);
  row[STYLE_V2_PAINT_WORD.COLOR_A] = f32Word(1);
  row[SIDE_TABLE_REF_WORD.textExtras] = 1;
  return row;
}

function familyTables(extra) {
  return {
    textExtras: [{ fontFamilyId: 1, ...(extra || {}) }],
    fontFamilies: ['Arial, sans-serif', 'Verdana, sans-serif'],
  };
}

test('typed-array, nested plain and null-prototype extras keep cache hits exact across real edits', () => {
  const row = sideRow();
  const tables = familyTables({
    vec: new Float32Array([1.5, 2.5, 3.5]),
    nested: { list: [1, { deep: ['a', 'b'] }], flag: true, none: null },
    nullProto: Object.assign(Object.create(null), { x: 1, y: 'two' }),
  });
  const first = normalizeStyleRecordV2Only({ words: row, tables });
  assert.equal(first.fontFamily, 'Arial');
  assert.equal(first.fontFamilyCss, 'Arial, sans-serif');
  const second = normalizeStyleRecordV2Only({ words: row, tables });
  assert.deepStrictEqual(second, first);
  assert.notEqual(second, first, 'each call returns a fresh top-level style');
  assert.equal(styleV2MetaOf(second), styleV2MetaOf(first));

  tables.textExtras[0].vec[1] = 9.5;
  tables.textExtras[0].nested.list[1].deep[0] = 'z';
  tables.textExtras[0].nullProto.x = 2;
  const third = normalizeStyleRecordV2Only({ words: row, tables });
  assert.deepStrictEqual(third, first, 'extras that decoding ignores cannot alter the style output');

  tables.textExtras[0].fontFamilyId = 2;
  const fourth = normalizeStyleRecordV2Only({ words: row, tables });
  assert.equal(fourth.fontFamily, 'Verdana', 'a decoded edit still invalidates the entry');
  assert.equal(fourth.fontFamilyCss, 'Verdana, sans-serif');

  tables.textExtras[0].fontFamilyId = 1;
  const fifth = normalizeStyleRecordV2Only({ words: row, tables });
  assert.deepStrictEqual(fifth, first, 'restoring the row restores the original style');
});

test('object key insertion order and added or removed keys stay equivalent', () => {
  const row = sideRow();
  const tables = familyTables({ extra: { a: 1, b: 2 } });
  const first = normalizeStyleRecordV2Only({ words: row, tables });
  assert.equal(first.fontFamily, 'Arial');

  tables.textExtras[0].extra = { b: 2, a: 1 };
  const reordered = normalizeStyleRecordV2Only({ words: row, tables });
  assert.deepStrictEqual(reordered, first);

  tables.textExtras[0].extra = { b: 2, a: 1, c: 3 };
  const added = normalizeStyleRecordV2Only({ words: row, tables });
  assert.deepStrictEqual(added, first);

  tables.textExtras[0].extra = { a: 1 };
  const removed = normalizeStyleRecordV2Only({ words: row, tables });
  assert.deepStrictEqual(removed, first);

  tables.textExtras[0].fontFamilyId = 2;
  const changed = normalizeStyleRecordV2Only({ words: row, tables });
  assert.equal(changed.fontFamily, 'Verdana');
});

test('cyclic side-row references never stack-overflow and still normalize correctly', () => {
  const row = sideRow();
  const selfRow = { fontFamilyId: 1 };
  selfRow.self = selfRow;
  const tables = {
    textExtras: [selfRow],
    fontFamilies: ['Arial, sans-serif', 'Verdana, sans-serif'],
  };
  const first = normalizeStyleRecordV2Only({ words: row, tables });
  assert.equal(first.fontFamily, 'Arial');
  const second = normalizeStyleRecordV2Only({ words: row, tables });
  assert.deepStrictEqual(second, first);
  assert.notEqual(second, first);
  selfRow.fontFamilyId = 2;
  const third = normalizeStyleRecordV2Only({ words: row, tables });
  assert.equal(third.fontFamily, 'Verdana', 'cyclic rows must not serve stale styles');

  const a = { fontFamilyId: 1 };
  const b = { a, c: a };
  a.b = b;
  a.d = b;
  const cycTables = {
    textExtras: [a],
    fontFamilies: ['Arial, sans-serif', 'Verdana, sans-serif'],
  };
  const start = Date.now();
  const fourth = normalizeStyleRecordV2Only({ words: row, tables: cycTables });
  assert.equal(fourth.fontFamily, 'Arial');
  assert.ok(Date.now() - start < 5000, 'cycle cut must keep snapshot building bounded');
});

test('depth limit and unsupported value kinds fall back to fresh normalization without stale hits', () => {
  const row = sideRow();
  let deep = { leaf: 1 };
  for (let i = 0; i < 40; i += 1) deep = { down: deep };
  class Custom { constructor() { this.x = 1; } }
  const tables = familyTables({
    deep,
    instance: new Custom(),
    fn: () => 1,
    sym: Symbol('s'),
    big: 10n,
  });
  const first = normalizeStyleRecordV2Only({ words: row, tables });
  assert.equal(first.fontFamily, 'Arial');
  const second = normalizeStyleRecordV2Only({ words: row, tables });
  assert.deepStrictEqual(second, first);
  assert.notEqual(second, first);
  tables.textExtras[0].fontFamilyId = 2;
  const third = normalizeStyleRecordV2Only({ words: row, tables });
  assert.equal(third.fontFamily, 'Verdana', 'unsupported snapshots never cache stale values');
});

test('shared non-cyclic references are snapshotted without false cycle cuts', () => {
  const row = sideRow();
  const shared = { k: 1 };
  const tables = familyTables({ left: shared, right: shared });
  const first = normalizeStyleRecordV2Only({ words: row, tables });
  assert.equal(first.fontFamily, 'Arial');
  const second = normalizeStyleRecordV2Only({ words: row, tables });
  assert.deepStrictEqual(second, first);

  shared.k = 2;
  tables.textExtras[0].fontFamilyId = 2;
  const third = normalizeStyleRecordV2Only({ words: row, tables });
  assert.equal(third.fontFamily, 'Verdana');
  shared.k = 1;
  tables.textExtras[0].fontFamilyId = 1;
  const restored = normalizeStyleRecordV2Only({ words: row, tables });
  assert.deepStrictEqual(restored, first);
});

test('rev2 gradient pool dep snapshots stay equivalent with nested and typed fields', () => {
  const row = encodeStyleRecordV2({ fontSize: 16, opacity: 0.75 });
  row[0] = STYLE_RECORD_V2_SCHEMA_REV_V2;
  row[STYLE_V2_REV2_WORD.EXTRAS_FLAGS] = STYLE_V2_REV2_FLAG.TEXT_GRADIENT_BIT;
  row[STYLE_V2_REV2_WORD.EXTRAS_REF] = 1;
  const gradientRow = {
    kind: SIDE_V2_GRADIENT_KIND.linear,
    angle: { unit: 1, value: 90 },
    stops: [{ color: [1, 0, 0, 1], offset: { unit: SIDE_UNIT.unset } }],
    extra: new Float32Array([1, 2, 3]),
    nested: { layers: [{ deep: [1, 2] }] },
  };
  const tables = { gradients: [gradientRow] };
  const first = normalizeStyleRecordV2Only({ words: row, tables });
  assert.equal(first.textGradient.angle, 90);
  const second = normalizeStyleRecordV2Only({ words: row, tables });
  assert.deepStrictEqual(second, first);
  assert.notEqual(second, first);

  gradientRow.angle.value = 135;
  const third = normalizeStyleRecordV2Only({ words: row, tables });
  assert.equal(third.textGradient.angle, 135, 'nested gradient edit invalidates the dep snapshot');

  gradientRow.extra[2] = 99;
  gradientRow.angle.value = 90;
  const fourth = normalizeStyleRecordV2Only({ words: row, tables });
  assert.equal(fourth.textGradient.angle, 90);
  assert.deepStrictEqual(fourth, first);
});
