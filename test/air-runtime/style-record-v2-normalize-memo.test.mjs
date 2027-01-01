// PERFSTYLENORM: bounded memoization for parseFontFamilyList and
// normalizeStyleRecordV2Only. Pins cache-hit behavior, fresh return values,
// and fail-closed invalidation when any row word, side-table row/pool or
// interner value changes (no stale normalized style may ever be served).
import test from 'node:test';
import assert from 'node:assert/strict';

import { BORDER_STYLE, VISIBILITY } from '../../src/air-contracts/style-contract.mjs';
import {
  STYLE_V2_UNIT,
  STYLE_V2_WORD,
  encodeStyleRecordV2,
} from '../../src/air-contracts/style-record-v2.mjs';
import { SIDE_TABLE_REF_WORD, STYLE_V2_PAINT_WORD } from '../../src/air-contracts/style-side-tables-core.mjs';
import {
  normalizeStyleRecordV2Only,
  parseFontFamilyList,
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
  row[STYLE_V2_PAINT_WORD.BORDER_RADIUS_TOP_LEFT] = f32Word(3);
  row[STYLE_V2_PAINT_WORD.LETTER_SPACING] = f32Word(2);
  return row;
}

test('parseFontFamilyList memoizes parsed names but returns a fresh mutable array per call', () => {
  const css = '"Times New Roman", Georgia, serif';
  const expected = ['Times New Roman', 'Georgia', 'serif'];
  const first = parseFontFamilyList(css);
  assert.deepEqual(first, expected);
  const second = parseFontFamilyList(css);
  assert.deepEqual(second, expected);
  assert.notEqual(second, first, 'cache hit must not alias the previous result array');
  second.push('Hacked');
  assert.deepEqual(parseFontFamilyList(css), expected, 'caller mutation must not poison the cache');
  assert.deepEqual(parseFontFamilyList('"Font, One", serif'), ['Font, One', 'serif']);
  assert.equal(parseFontFamilyList(''), null);
  assert.equal(parseFontFamilyList('   '), null);
  assert.equal(parseFontFamilyList(null), null);
  assert.equal(parseFontFamilyList(42), null);
});

test('parseFontFamilyList cache stays correct beyond its 2048-entry bound', () => {
  for (let i = 0; i < 2100; i += 1) {
    assert.deepEqual(parseFontFamilyList(`Family ${i}, serif`), [`Family ${i}`, 'serif']);
  }
  assert.deepEqual(parseFontFamilyList('Family 0, serif'), ['Family 0', 'serif']);
  assert.deepEqual(parseFontFamilyList('Family 2099, serif'), ['Family 2099', 'serif']);
});

test('normalizeStyleRecordV2Only memoizes per row and returns a fresh top-level style', () => {
  const row = baseRow();
  const first = normalizeStyleRecordV2Only({ words: row, tables: null });
  const second = normalizeStyleRecordV2Only({ words: row, tables: null });
  assert.notEqual(second, first, 'cached template must be shallow-copied per caller');
  assert.deepEqual(second.bgColor, first.bgColor);
  assert.equal(second.fontSize, 16);
  assert.equal(second.opacity, 0.75);
  assert.equal(second.radius[0], 3);
  assert.equal(second.letterSpacing, 2);
  assert.deepEqual(second.borderWidths, [0, 0, 0, 0]);

  first.display = 999;
  first.bgColor = [9, 9, 9, 9];
  first.radiusPercent = 42;
  const third = normalizeStyleRecordV2Only({ words: row, tables: null });
  assert.notEqual(third.bgColor[0], 9, 'top-level mutation must not leak into the cache');
  assert.equal(third.display, second.display);
  assert.equal(third.radiusPercent, undefined);
});

test('normalizeStyleRecordV2Only invalidates when any relevant row word changes in place', () => {
  const row = baseRow();
  const base = normalizeStyleRecordV2Only({ words: row, tables: null });
  assert.equal(base.fontSize, 16);
  assert.equal(base.opacity, 0.75);
  assert.equal(base.borderStyle, BORDER_STYLE.NONE);
  assert.equal(base.visibility, VISIBILITY.VISIBLE);
  assert.equal(base.paddingWidths[0], 0);
  assert.equal(base.bgColor[0], Math.fround(0.1));
  assert.equal(base.color[0], Math.fround(0.9));

  row[STYLE_V2_WORD.FONT_SIZE_VALUE] = f32Word(24);
  const sized = normalizeStyleRecordV2Only({ words: row, tables: null });
  assert.equal(sized.fontSize, 24, 'fontSize word change must invalidate');
  row[STYLE_V2_WORD.FONT_SIZE_VALUE] = f32Word(16);

  row[STYLE_V2_WORD.OPACITY_VALUE] = f32Word(0.25);
  const faded = normalizeStyleRecordV2Only({ words: row, tables: null });
  assert.equal(faded.opacity, 0.25, 'opacity word change must invalidate');
  row[STYLE_V2_WORD.OPACITY_VALUE] = f32Word(0.75);

  row[STYLE_V2_PAINT_WORD.BACKGROUND_COLOR_R] = f32Word(0.6);
  const recolored = normalizeStyleRecordV2Only({ words: row, tables: null });
  assert.equal(recolored.bgColor[0], Math.fround(0.6), 'paint color word change must invalidate');
  row[STYLE_V2_PAINT_WORD.BACKGROUND_COLOR_R] = f32Word(0.1);

  row[STYLE_V2_PAINT_WORD.BORDER_RADIUS_TOP_LEFT] = f32Word(11);
  const rounded = normalizeStyleRecordV2Only({ words: row, tables: null });
  assert.equal(rounded.radius[0], 11, 'radius word change must invalidate');
  row[STYLE_V2_PAINT_WORD.BORDER_RADIUS_TOP_LEFT] = f32Word(3);

  row[STYLE_V2_PAINT_WORD.LETTER_SPACING] = f32Word(5);
  const spaced = normalizeStyleRecordV2Only({ words: row, tables: null });
  assert.equal(spaced.letterSpacing, 5, 'letterSpacing word change must invalidate');
  row[STYLE_V2_PAINT_WORD.LETTER_SPACING] = f32Word(2);

  row[STYLE_V2_PAINT_WORD.BORDER_STYLE] = BORDER_STYLE.SOLID;
  const bordered = normalizeStyleRecordV2Only({ words: row, tables: null });
  assert.equal(bordered.borderStyle, BORDER_STYLE.SOLID, 'borderStyle word change must invalidate');
  row[STYLE_V2_PAINT_WORD.BORDER_STYLE] = BORDER_STYLE.NONE;

  row[STYLE_V2_PAINT_WORD.VISIBILITY] = VISIBILITY.HIDDEN;
  const hidden = normalizeStyleRecordV2Only({ words: row, tables: null });
  assert.equal(hidden.visibility, VISIBILITY.HIDDEN, 'visibility word change must invalidate');
  row[STYLE_V2_PAINT_WORD.VISIBILITY] = VISIBILITY.VISIBLE;

  row[STYLE_V2_WORD.PADDING_TOP_UNIT] = STYLE_V2_UNIT.px;
  row[STYLE_V2_WORD.PADDING_TOP_VALUE] = f32Word(7);
  const padded = normalizeStyleRecordV2Only({ words: row, tables: null });
  assert.equal(padded.paddingWidths[0], 7, 'padding unit/value word change must invalidate');
  row[STYLE_V2_WORD.PADDING_TOP_UNIT] = STYLE_V2_UNIT.autoNone;
  const unpadded = normalizeStyleRecordV2Only({ words: row, tables: null });
  assert.equal(unpadded.paddingWidths[0], 0, 'padding unit change must invalidate');

  const restored = normalizeStyleRecordV2Only({ words: row, tables: null });
  assert.equal(restored.fontSize, 16);
  assert.equal(restored.opacity, 0.75);
  assert.equal(restored.paddingWidths[0], 0);
});

test('normalizeStyleRecordV2Only invalidates on side-table row, pool and interner changes', () => {
  const row = baseRow();
  row[SIDE_TABLE_REF_WORD.textExtras] = 1;
  const textExtrasRow = { fontFamilyId: 1 };
  const tables = {
    textExtras: [textExtrasRow],
    fontFamilies: ['"Times New Roman", Georgia, serif'],
  };
  const first = normalizeStyleRecordV2Only({ words: row, tables });
  assert.equal(first.fontFamily, 'Times New Roman');
  assert.deepEqual(first.fontFamilyList, ['Times New Roman', 'Georgia', 'serif']);
  assert.equal(first.fontFamilyCss, 'Times New Roman, Georgia, serif');

  const second = normalizeStyleRecordV2Only({ words: row, tables });
  assert.deepEqual(second.fontFamilyList, first.fontFamilyList);
  assert.notEqual(second.fontFamilyList, first.fontFamilyList, 'fontFamilyList must be a fresh array per call');
  second.fontFamilyList.push('Hacked');
  assert.deepEqual(
    normalizeStyleRecordV2Only({ words: row, tables }).fontFamilyList,
    ['Times New Roman', 'Georgia', 'serif'],
    'mutating a returned fontFamilyList must not poison later calls',
  );

  tables.fontFamilies[0] = 'Arial, sans-serif';
  const reinterned = normalizeStyleRecordV2Only({ words: row, tables });
  assert.equal(reinterned.fontFamily, 'Arial', 'in-place interner pool change must invalidate');
  assert.equal(reinterned.fontFamilyCss, 'Arial, sans-serif');

  const nextTables = {
    textExtras: [{ fontFamilyId: 1 }],
    fontFamilies: ['Verdana, sans-serif'],
  };
  const replaced = normalizeStyleRecordV2Only({ words: row, tables: nextTables });
  assert.equal(replaced.fontFamily, 'Verdana', 'replaced side-table container must invalidate');

  row[SIDE_TABLE_REF_WORD.textExtras] = 0;
  const noExtras = normalizeStyleRecordV2Only({ words: row, tables: nextTables });
  assert.equal(noExtras.fontFamily, null);
  assert.equal(noExtras.fontFamilyList, null);

  row[SIDE_TABLE_REF_WORD.textExtras] = 1;
  const restored = normalizeStyleRecordV2Only({ words: row, tables: nextTables });
  assert.equal(restored.fontFamily, 'Verdana');
});

test('normalizeStyleRecordV2Only does not cache failures and stays correct past its content-cache bound', () => {
  const row = baseRow();
  row[SIDE_TABLE_REF_WORD.textExtras] = 1;
  assert.throws(
    () => normalizeStyleRecordV2Only({ words: row, tables: null }),
    (error) => Boolean(error) && error.code === 'MISSING_SIDE_TABLES',
    'missing side tables must fail closed',
  );
  const tables = {
    textExtras: [{ fontFamilyId: 1 }],
    fontFamilies: ['Verdana, sans-serif'],
  };
  const valid = normalizeStyleRecordV2Only({ words: row, tables });
  assert.equal(valid.fontFamily, 'Verdana');
  assert.throws(
    () => normalizeStyleRecordV2Only({ words: row, tables: null }),
    (error) => Boolean(error) && error.code === 'MISSING_SIDE_TABLES',
    'a prior success must not mask a later invalid call',
  );

  for (let i = 1; i <= 1100; i += 1) {
    const sized = encodeStyleRecordV2({ fontSize: i });
    assert.equal(normalizeStyleRecordV2Only({ words: sized, tables: null }).fontSize, i);
  }
  const firstSized = encodeStyleRecordV2({ fontSize: 1 });
  assert.equal(normalizeStyleRecordV2Only({ words: firstSized, tables: null }).fontSize, 1);
});
