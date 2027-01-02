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
import {
  SIDE_V2_BG_LAYER_KIND,
  SIDE_V2_FILTER_KIND,
  SIDE_V2_FONT_STYLE,
  SIDE_V2_GRADIENT_KIND,
  SIDE_V2_UNIT as SIDE_UNIT,
  SIDE_TABLE_REF_WORD,
  STYLE_V2_PAINT_WORD,
} from '../../src/air-contracts/style-side-tables-core.mjs';
import {
  normalizeStyleRecordV2Only,
  parseFontFamilyList,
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

test('parseFontFamilyList cache stays correct beyond its 2048-entry bound and fails closed on invalid CSS', () => {
  for (let i = 0; i < 2100; i += 1) {
    assert.deepEqual(parseFontFamilyList(`Family${i}, serif`), [`Family${i}`, 'serif']);
  }
  assert.deepEqual(parseFontFamilyList('Family0, serif'), ['Family0', 'serif']);
  assert.deepEqual(parseFontFamilyList('Family2099, serif'), ['Family2099', 'serif']);
  let fallbackCalls = 0;
  assert.throws(
    () => {
      try {
        return parseFontFamilyList('Family 0, serif');
      } catch (error) {
        if (error && error.code === 'AIR_FONT_STACK_INVALID_CSS_VALUE') throw error;
        fallbackCalls += 1;
        return ['Family 0', 'serif'];
      }
    },
    (error) => Boolean(error)
      && error.name === 'FontStackError'
      && error.code === 'AIR_FONT_STACK_INVALID_CSS_VALUE',
  );
  assert.equal(fallbackCalls, 0, 'lenient font-family fallback path must never be invoked');
});

test('normalizeStyleRecordV2Only memoizes side-ref-free rows and returns a fresh top-level style', () => {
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

test('normalizeStyleRecordV2Only invalidates when a referenced side-row field is mutated in place', () => {
  const row = baseRow();
  row[SIDE_TABLE_REF_WORD.textExtras] = 1;
  const textExtras = { fontFamilyId: 1 };
  const tables = {
    textExtras: [textExtras],
    fontFamilies: ['Arial, sans-serif', 'Verdana, sans-serif'],
  };
  const first = normalizeStyleRecordV2Only({ words: row, tables });
  assert.equal(first.fontFamily, 'Arial');
  assert.equal(first.fontFamilyCss, 'Arial, sans-serif');

  textExtras.fontFamilyId = 2;
  const second = normalizeStyleRecordV2Only({ words: row, tables });
  assert.equal(second.fontFamily, 'Verdana', 'in-place textExtras.fontFamilyId change must invalidate');
  assert.equal(second.fontFamilyCss, 'Verdana, sans-serif');
  assert.deepEqual(second.fontFamilyList, ['Verdana', 'sans-serif']);

  const cacheHit = normalizeStyleRecordV2Only({ words: row, tables });
  assert.equal(cacheHit.fontFamily, 'Verdana', 'cache hit after the change still returns the new value');
  assert.notEqual(cacheHit, second, 'cache hit still returns a fresh top-level object');
});

test('normalizeStyleRecordV2Only invalidates when a resources pool element is replaced at the same length', () => {
  const row = baseRow();
  row[SIDE_TABLE_REF_WORD.filters] = 1;
  const tables = {
    filters: [{ steps: [{ kind: SIDE_V2_FILTER_KIND.url, resourceId: 1 }] }],
    resources: ['u1.png', 'u2.png'],
  };
  const first = normalizeStyleRecordV2Only({ words: row, tables });
  assert.deepEqual(first.filter, [{ type: 'url', url: 'u1.png' }]);

  tables.resources[0] = 'u1-changed.png';
  const second = normalizeStyleRecordV2Only({ words: row, tables });
  assert.deepEqual(second.filter, [{ type: 'url', url: 'u1-changed.png' }],
    'same-length resources pool replacement must invalidate filter url');

  const cacheHit = normalizeStyleRecordV2Only({ words: row, tables });
  assert.deepEqual(cacheHit.filter, [{ type: 'url', url: 'u1-changed.png' }]);
  assert.notEqual(cacheHit.filter, second.filter, 'filter array is copied per call');
});

test('normalizeStyleRecordV2Only invalidates when an images row object is replaced (backgroundLayers)', () => {
  const row = baseRow();
  row[SIDE_TABLE_REF_WORD.backgroundLayers] = 1;
  const tables = {
    backgroundLayers: [{ layers: [{ kind: SIDE_V2_BG_LAYER_KIND.image, imageRef: 1 }] }],
    images: [{ resourceId: 1 }],
    resources: ['a.png', 'b.png'],
  };
  const first = normalizeStyleRecordV2Only({ words: row, tables });
  assert.deepEqual(styleV2MetaOf(first).backgroundLayers.layers, [{ type: 'url', url: 'a.png' }]);

  tables.images[0] = { resourceId: 2 };
  const second = normalizeStyleRecordV2Only({ words: row, tables });
  assert.deepEqual(styleV2MetaOf(second).backgroundLayers.layers, [{ type: 'url', url: 'b.png' }],
    'replaced images pool element must invalidate backgroundLayers url');

  tables.images[0].resourceId = 1;
  const third = normalizeStyleRecordV2Only({ words: row, tables });
  assert.deepEqual(styleV2MetaOf(third).backgroundLayers.layers, [{ type: 'url', url: 'a.png' }],
    'in-place images row field change must invalidate backgroundLayers url');
});

test('normalizeStyleRecordV2Only invalidates when a gradients pool element is replaced at the same length', () => {
  const row = baseRow();
  row[SIDE_TABLE_REF_WORD.backgroundLayers] = 1;
  const gradientRow = (angle) => ({
    kind: SIDE_V2_GRADIENT_KIND.linear,
    angle: { unit: 1, value: angle },
    stops: [{ color: [1, 0, 0, 1], offset: { unit: SIDE_UNIT.unset } }],
  });
  const tables = {
    backgroundLayers: [{ layers: [{ kind: SIDE_V2_BG_LAYER_KIND.gradient, gradientRef: 1 }] }],
    gradients: [gradientRow(90), gradientRow(180)],
  };
  const first = normalizeStyleRecordV2Only({ words: row, tables });
  const firstLayers = styleV2MetaOf(first).backgroundLayers.layers;
  assert.equal(firstLayers[0].type, 'gradient');
  assert.equal(firstLayers[0].gradient.angle, 90);

  tables.gradients[0] = gradientRow(45);
  const second = normalizeStyleRecordV2Only({ words: row, tables });
  assert.equal(styleV2MetaOf(second).backgroundLayers.layers[0].gradient.angle, 45,
    'same-length gradients pool replacement must invalidate backgroundLayers gradient');

  tables.gradients[0].angle.value = 30;
  const third = normalizeStyleRecordV2Only({ words: row, tables });
  assert.equal(styleV2MetaOf(third).backgroundLayers.layers[0].gradient.angle, 30,
    'in-place gradient row field change must invalidate backgroundLayers gradient');
});

test('normalizeStyleRecordV2Only returns fresh small arrays so nested mutation cannot poison the cache', () => {
  const row = baseRow();
  const first = normalizeStyleRecordV2Only({ words: row, tables: null });
  first.bgColor[0] = 0.99;
  first.radius[0] = 77;
  first.borderWidths[0] = 55;
  first.paddingWidths[0] = 33;
  const second = normalizeStyleRecordV2Only({ words: row, tables: null });
  assert.equal(second.bgColor[0], Math.fround(0.1), 'bgColor array must be copied per call');
  assert.equal(second.radius[0], 3, 'radius array must be copied per call');
  assert.equal(second.borderWidths[0], 0, 'borderWidths array must be copied per call');
  assert.equal(second.paddingWidths[0], 0, 'paddingWidths array must be copied per call');
  assert.notEqual(second.bgColor, first.bgColor);
  assert.notEqual(second.radius, first.radius);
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

test('normalizeStyleRecordV2Only fails closed with cause on hostile side-row getters and never caches errors', () => {
  const row = baseRow();
  row[SIDE_TABLE_REF_WORD.textExtras] = 1;
  const sentinel = new Error('hostile textExtras fontStyle getter');
  const hostileRow = { fontFamilyId: 1 };
  Object.defineProperty(hostileRow, 'fontStyle', {
    enumerable: true,
    configurable: true,
    get() {
      throw sentinel;
    },
  });
  const tables = { textExtras: [hostileRow], fontFamilies: ['Arial, sans-serif'] };
  assert.throws(
    () => normalizeStyleRecordV2Only({ words: row, tables }),
    (error) => Boolean(error)
      && error.name === 'StyleRecordV2NormalizeError'
      && error.code === 'INVALID_TEXT_EXTRAS_ROW'
      && error.cause === sentinel,
  );
  Object.defineProperty(hostileRow, 'fontStyle', { value: SIDE_V2_FONT_STYLE.italic, enumerable: true, configurable: true });
  const recovered = normalizeStyleRecordV2Only({ words: row, tables });
  assert.equal(recovered.fontStyle, 'italic');
  assert.equal(recovered.fontFamily, 'Arial');
});
