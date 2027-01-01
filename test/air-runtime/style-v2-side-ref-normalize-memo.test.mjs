// V2NORMMEMO: bounded FIFO memoization for normalizeStyleRecordV2Only rows
// that reference side tables. A cache hit is only accepted after a full
// content compare (word snapshot + every referenced side-row snapshot +
// resolved interner values + refBox + gradientRegistrySize), so an in-place
// side-table row edit or gradients-pool length change can never serve a
// stale normalized style, and callers always get a fresh copy.
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  STYLE_RECORD_V2_SCHEMA_REV_V2,
  STYLE_V2_REV2_FLAG,
  STYLE_V2_REV2_WORD,
  encodeStyleRecordV2,
} from '../../src/air-contracts/style-record-v2.mjs';
import {
  SIDE_V2_FILTER_KIND,
  SIDE_V2_GRADIENT_KIND,
  SIDE_V2_UNIT as SIDE_UNIT,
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

function baseRow() {
  const row = encodeStyleRecordV2({ fontSize: 16, opacity: 0.75 });
  row[STYLE_V2_PAINT_WORD.BACKGROUND_COLOR_R] = f32Word(0.1);
  row[STYLE_V2_PAINT_WORD.BACKGROUND_COLOR_G] = f32Word(0.2);
  row[STYLE_V2_PAINT_WORD.BACKGROUND_COLOR_B] = f32Word(0.3);
  row[STYLE_V2_PAINT_WORD.BACKGROUND_COLOR_A] = f32Word(1);
  row[STYLE_V2_PAINT_WORD.COLOR_R] = f32Word(0.9);
  row[STYLE_V2_PAINT_WORD.COLOR_G] = f32Word(0.8);
  row[STYLE_V2_PAINT_WORD.COLOR_B] = f32Word(0.7);
  row[STYLE_V2_PAINT_WORD.COLOR_A] = f32Word(1);
  return row;
}

function gradientRow(angle) {
  return {
    kind: SIDE_V2_GRADIENT_KIND.linear,
    angle: { unit: 1, value: angle },
    stops: [{ color: [1, 0, 0, 1], offset: { unit: SIDE_UNIT.unset } }],
  };
}

test('side-ref rows return deep-equal but freshly copied styles on repeat calls', () => {
  const row = baseRow();
  row[SIDE_TABLE_REF_WORD.textExtras] = 1;
  row[SIDE_TABLE_REF_WORD.backgroundLayers] = 1;
  const tables = {
    textExtras: [{ fontFamilyId: 1 }],
    fontFamilies: ['"Times New Roman", Georgia, serif'],
    backgroundLayers: [{ layers: [{ kind: 2, gradientRef: 1 }] }],
    gradients: [gradientRow(90)],
  };
  const first = normalizeStyleRecordV2Only({ words: row, tables });
  const second = normalizeStyleRecordV2Only({ words: row, tables });
  assert.deepStrictEqual(second, first, 'repeat calls must be deep-equal');
  assert.notEqual(second, first, 'each call returns a fresh top-level object');
  assert.notEqual(second.color, first.color, 'color array must be freshly copied');
  assert.notEqual(second.fontFamilyList, first.fontFamilyList, 'fontFamilyList must be freshly copied');
  assert.notEqual(second.radius, first.radius, 'radius array must be freshly copied');

  first.color[0] = 0.99;
  first.fontFamilyList.push('Hacked');
  first.fontFamily = 'Poisoned';
  const third = normalizeStyleRecordV2Only({ words: row, tables });
  assert.equal(third.color[0], Math.fround(0.9), 'caller mutation must not poison cached color');
  assert.deepStrictEqual(third.fontFamilyList, ['Times New Roman', 'Georgia', 'serif']);
  assert.equal(third.fontFamily, 'Times New Roman');
  assert.deepStrictEqual(third, second);
});

test('in-place side-table row edits invalidate the memo immediately and restoring restores the style', () => {
  const row = baseRow();
  row[SIDE_TABLE_REF_WORD.textExtras] = 1;
  const textExtrasRow = { fontFamilyId: 1 };
  const tables = {
    textExtras: [textExtrasRow],
    fontFamilies: ['Arial, sans-serif', 'Verdana, sans-serif'],
  };
  const first = normalizeStyleRecordV2Only({ words: row, tables });
  assert.equal(first.fontFamily, 'Arial');
  assert.equal(first.fontFamilyCss, 'Arial, sans-serif');
  const second = normalizeStyleRecordV2Only({ words: row, tables });
  assert.deepStrictEqual(second, first);

  textExtrasRow.fontFamilyId = 2;
  const third = normalizeStyleRecordV2Only({ words: row, tables });
  assert.equal(third.fontFamily, 'Verdana', 'in-place row edit must invalidate the cache');
  assert.equal(third.fontFamilyCss, 'Verdana, sans-serif');
  assert.deepStrictEqual(third.fontFamilyList, ['Verdana', 'sans-serif']);

  tables.fontFamilies[1] = 'Tahoma, serif';
  const fourth = normalizeStyleRecordV2Only({ words: row, tables });
  assert.equal(fourth.fontFamily, 'Tahoma', 'in-place interner pool edit must invalidate the cache');
  assert.equal(fourth.fontFamilyCss, 'Tahoma, serif');

  tables.fontFamilies[1] = 'Verdana, sans-serif';
  textExtrasRow.fontFamilyId = 1;
  const restored = normalizeStyleRecordV2Only({ words: row, tables });
  assert.deepStrictEqual(restored, first, 'restoring the row must restore the original style');
});

test('gradients pool length changes are validated for rev2 textGradient rows', () => {
  const row = baseRow();
  row[0] = STYLE_RECORD_V2_SCHEMA_REV_V2;
  row[STYLE_V2_REV2_WORD.EXTRAS_FLAGS] = STYLE_V2_REV2_FLAG.TEXT_GRADIENT_BIT;
  row[STYLE_V2_REV2_WORD.EXTRAS_REF] = 1;
  const tables = { gradients: [gradientRow(90)] };
  const first = normalizeStyleRecordV2Only({ words: row, tables });
  assert.equal(first.textGradient.type, 'linear');
  assert.equal(first.textGradient.angle, 90);

  const second = normalizeStyleRecordV2Only({ words: row, tables });
  assert.deepStrictEqual(second, first);
  assert.notEqual(second, first, 'cache hit still returns a fresh top-level object');

  tables.gradients.push(gradientRow(180));
  const third = normalizeStyleRecordV2Only({ words: row, tables });
  assert.equal(third.textGradient.angle, 90, 'pool growth keeps the referenced gradient');

  tables.gradients[0] = gradientRow(45);
  const fourth = normalizeStyleRecordV2Only({ words: row, tables });
  assert.equal(fourth.textGradient.angle, 45, 'in-place gradient row replacement must invalidate');

  tables.gradients.length = 0;
  assert.throws(
    () => normalizeStyleRecordV2Only({ words: row, tables }),
    (error) => Boolean(error) && error.code === 'INVALID_STYLE_RECORD_V2',
    'shrinking the gradients pool below the ref must fail closed',
  );
});

test('cache verification does not trust the hash alone (collision safety)', () => {
  const rowA = baseRow();
  rowA[SIDE_TABLE_REF_WORD.filters] = 1;
  const rowB = new Uint32Array(rowA);
  rowB[STYLE_V2_PAINT_WORD.COLOR_R] = f32Word(0.25);
  rowB[STYLE_V2_PAINT_WORD.COLOR_G] = f32Word(0.5);

  const tables = {
    filters: [{ steps: [{ kind: SIDE_V2_FILTER_KIND.blur, value: 3 }] }],
  };
  const first = normalizeStyleRecordV2Only({ words: rowA, tables });
  const second = normalizeStyleRecordV2Only({ words: rowB, tables });
  assert.notEqual(second.color[0], first.color[0], 'different row words must never alias a cached style');
  assert.equal(second.color[0], Math.fround(0.25));
  assert.equal(second.color[1], Math.fround(0.5));

  const backToA = normalizeStyleRecordV2Only({ words: rowA, tables });
  assert.deepStrictEqual(backToA, first, 'original row must still hit its own exact entry');

  const rowSameWords = new Uint32Array(rowA);
  const sameWordsResult = normalizeStyleRecordV2Only({ words: rowSameWords, tables });
  assert.deepStrictEqual(sameWordsResult, first, 'equal words in a different array must return the same style');
  assert.notEqual(sameWordsResult, backToA, 'still a fresh top-level copy');

  const tablesEdited = {
    filters: [{ steps: [{ kind: SIDE_V2_FILTER_KIND.blur, value: 9 }] }],
  };
  const edited = normalizeStyleRecordV2Only({ words: rowA, tables: tablesEdited });
  assert.deepStrictEqual(edited.filter, [{ type: 'blur', value: 9 }],
    'same ref id and same words with a changed row must miss the cache');
  assert.deepStrictEqual(backToA.filter, [{ type: 'blur', value: 3 }]);
});

test('side-ref cache keeps nested meta fresh and does not cache failures', () => {
  const row = baseRow();
  row[SIDE_TABLE_REF_WORD.backgroundLayers] = 1;
  const tables = {
    backgroundLayers: [{ layers: [{ kind: 2, gradientRef: 1 }] }],
    gradients: [gradientRow(90)],
  };
  const first = normalizeStyleRecordV2Only({ words: row, tables });
  const meta = styleV2MetaOf(first);
  assert.equal(meta.backgroundLayers.layers[0].gradient.angle, 90);

  tables.gradients[0].angle.value = 135;
  const second = normalizeStyleRecordV2Only({ words: row, tables });
  assert.equal(styleV2MetaOf(second).backgroundLayers.layers[0].gradient.angle, 135,
    'in-place gradient row field edit must invalidate backgroundLayers meta');

  assert.throws(
    () => normalizeStyleRecordV2Only({ words: row, tables: null }),
    (error) => Boolean(error) && error.code === 'MISSING_SIDE_TABLES',
    'invalid call must fail closed even after a cached success',
  );
});
