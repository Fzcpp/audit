// STYLENORMOPT: hot-path decode/normalize regression pins for
// style-record-v2-normalize.mjs. Asserts typical v2 row output values,
// repeat-call determinism, caller-mutation isolation (no shared mutable
// returns) and boundary/fail-closed inputs.
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  STYLE_V2_KIND,
  STYLE_V2_UNIT,
  STYLE_V2_WORD,
  encodeStyleRecordV2,
} from '../../src/air-contracts/style-record-v2.mjs';
import {
  SIDE_TABLE_REF_WORD,
  SIDE_V2_ANGLE_UNIT,
  SIDE_V2_AXIS_KIND,
  SIDE_V2_BG_LAYER_KIND,
  SIDE_V2_CLIP_KIND,
  SIDE_V2_FILTER_KIND,
  SIDE_V2_FONT_STYLE,
  SIDE_V2_GRADIENT_KIND,
  SIDE_V2_OBJECT_FIT,
  SIDE_V2_OVERFLOW_WRAP,
  SIDE_V2_POSITION_KEYWORD,
  SIDE_V2_SHADOW_TARGET,
  SIDE_V2_UNIT as SIDE_UNIT,
  SIDE_V2_WORD_BREAK,
  STYLE_V2_PAINT_WORD,
} from '../../src/air-contracts/style-side-tables-core.mjs';
import {
  clipPathFromV2Row,
  normalizeColor4,
  normalizeStyleRecordV2Only,
  readV2F32,
  styleV2MetaOf,
  v2AxisToken,
  v2ColorObjectFromRow,
  v2ImagesRowDecoded,
  v2LengthTokenFromRow,
  v2TextExtrasRowDecoded,
  v2TransformRecordFromRow,
} from '../../src/air-runtime/style-record-v2-normalize.mjs';

function f32Word(value) {
  const buffer = new ArrayBuffer(4);
  new Float32Array(buffer)[0] = value;
  return new Uint32Array(buffer)[0] >>> 0;
}

function baseRow() {
  const row = encodeStyleRecordV2({});
  row[STYLE_V2_WORD.DISPLAY] = 2;
  row[STYLE_V2_WORD.WIDTH_UNIT] = STYLE_V2_UNIT.px;
  row[STYLE_V2_WORD.WIDTH_VALUE] = f32Word(100);
  row[STYLE_V2_WORD.MARGIN_TOP_UNIT] = STYLE_V2_UNIT.px;
  row[STYLE_V2_WORD.MARGIN_TOP_VALUE] = f32Word(10);
  row[STYLE_V2_WORD.PADDING_TOP_UNIT] = STYLE_V2_UNIT.px;
  row[STYLE_V2_WORD.PADDING_TOP_VALUE] = f32Word(4);
  row[STYLE_V2_WORD.PADDING_RIGHT_UNIT] = STYLE_V2_UNIT.px;
  row[STYLE_V2_WORD.PADDING_RIGHT_VALUE] = f32Word(8);
  row[STYLE_V2_WORD.PADDING_BOTTOM_UNIT] = STYLE_V2_UNIT.px;
  row[STYLE_V2_WORD.PADDING_BOTTOM_VALUE] = f32Word(12);
  row[STYLE_V2_WORD.PADDING_LEFT_UNIT] = STYLE_V2_UNIT.px;
  row[STYLE_V2_WORD.PADDING_LEFT_VALUE] = f32Word(16);
  row[STYLE_V2_WORD.BORDER_TOP_WIDTH_UNIT] = STYLE_V2_UNIT.px;
  row[STYLE_V2_WORD.BORDER_TOP_WIDTH_VALUE] = f32Word(1);
  row[STYLE_V2_WORD.FONT_SIZE_KIND] = STYLE_V2_KIND.scalar.value;
  row[STYLE_V2_WORD.FONT_SIZE_VALUE] = f32Word(16);
  row[STYLE_V2_WORD.OPACITY_KIND] = STYLE_V2_KIND.scalar.value;
  row[STYLE_V2_WORD.OPACITY_VALUE] = f32Word(0.75);
  row[STYLE_V2_WORD.LINE_HEIGHT_KIND] = STYLE_V2_KIND.lineHeight.unitless;
  row[STYLE_V2_WORD.LINE_HEIGHT_VALUE] = f32Word(1.5);
  row[STYLE_V2_WORD.Z_INDEX_KIND] = STYLE_V2_KIND.zIndex.integer;
  row[STYLE_V2_WORD.Z_INDEX_VALUE] = 5;
  row[STYLE_V2_PAINT_WORD.BACKGROUND_COLOR_R] = f32Word(0.1);
  row[STYLE_V2_PAINT_WORD.BACKGROUND_COLOR_G] = f32Word(0.2);
  row[STYLE_V2_PAINT_WORD.BACKGROUND_COLOR_B] = f32Word(0.3);
  row[STYLE_V2_PAINT_WORD.BACKGROUND_COLOR_A] = f32Word(1);
  row[STYLE_V2_PAINT_WORD.COLOR_R] = f32Word(0.9);
  row[STYLE_V2_PAINT_WORD.COLOR_G] = f32Word(0.8);
  row[STYLE_V2_PAINT_WORD.COLOR_B] = f32Word(0.7);
  row[STYLE_V2_PAINT_WORD.COLOR_A] = f32Word(1);
  row[STYLE_V2_PAINT_WORD.BORDER_RADIUS_TOP_LEFT] = f32Word(3);
  row[STYLE_V2_PAINT_WORD.BORDER_RADIUS_TOP_RIGHT] = f32Word(4);
  row[STYLE_V2_PAINT_WORD.BORDER_RADIUS_BOTTOM_RIGHT] = f32Word(5);
  row[STYLE_V2_PAINT_WORD.BORDER_RADIUS_BOTTOM_LEFT] = f32Word(6);
  row[STYLE_V2_PAINT_WORD.LETTER_SPACING] = f32Word(2);
  row[STYLE_V2_PAINT_WORD.FONT_WEIGHT] = f32Word(600);
  return row;
}

function makeTables() {
  return {
    textExtras: [{
      fontFamilyId: 1,
      fontStyle: SIDE_V2_FONT_STYLE.italic,
      wordBreak: SIDE_V2_WORD_BREAK.breakAll,
      overflowWrap: SIDE_V2_OVERFLOW_WRAP.anywhere,
      hasTextStroke: true,
      textStrokeWidth: 1,
      textStrokeColor: [0, 0, 0, 1],
      hasTextFillColor: true,
      textFillColor: [1, 1, 1, 1],
      fontVariantNumericMask: 2 | 16,
    }],
    fontFamilies: ['"Times New Roman", Georgia, serif'],
    shadows: [{
      target: SIDE_V2_SHADOW_TARGET.box,
      layers: [{ offsetX: 0, offsetY: 2, blur: 4, spread: 0, color: [0, 0, 0, 0.5], inset: false }],
    }],
    transforms: [{
      matrix: [1, 0, 0, 1, 0, 0],
      originX: { unit: SIDE_UNIT.percent, value: 50 },
      originY: { unit: SIDE_UNIT.percent, value: 50 },
      originZ: { unit: SIDE_UNIT.px, value: 0 },
    }],
    gradients: [{
      kind: SIDE_V2_GRADIENT_KIND.linear,
      angle: { unit: SIDE_V2_ANGLE_UNIT.deg, value: 90 },
      stops: [{ color: [1, 0, 0, 1], offset: { unit: SIDE_UNIT.percent, value: 0 } }],
    }],
    backgroundLayers: [{
      layers: [{ kind: SIDE_V2_BG_LAYER_KIND.gradient, gradientRef: 1 }],
    }],
    images: [{
      objectFit: SIDE_V2_OBJECT_FIT.cover,
      objectPositionX: { kind: SIDE_V2_AXIS_KIND.keyword, keyword: SIDE_V2_POSITION_KEYWORD.center },
      objectPositionY: { kind: SIDE_V2_AXIS_KIND.keyword, keyword: SIDE_V2_POSITION_KEYWORD.center },
      resourceId: 1,
    }],
    resources: ['img/hero.png'],
    filters: [{
      steps: [
        { kind: SIDE_V2_FILTER_KIND.blur, value: 4 },
        { kind: SIDE_V2_FILTER_KIND.dropShadow, offsetX: 1, offsetY: 2, blur: 3, color: [0, 0, 0, 0.5] },
        { kind: SIDE_V2_FILTER_KIND.url, resourceId: 1 },
      ],
    }],
    backdropFilters: [{ steps: [{ kind: SIDE_V2_FILTER_KIND.blur, value: 2 }] }],
    keyframes: ['spin'],
    properties: ['opacity'],
  };
}

function sideRow() {
  const row = baseRow();
  row[SIDE_TABLE_REF_WORD.textExtras] = 1;
  row[SIDE_TABLE_REF_WORD.shadows] = 1;
  row[SIDE_TABLE_REF_WORD.transforms] = 1;
  row[SIDE_TABLE_REF_WORD.gradients] = 1;
  row[SIDE_TABLE_REF_WORD.backgroundLayers] = 1;
  row[SIDE_TABLE_REF_WORD.filters] = 1;
  row[SIDE_TABLE_REF_WORD.backdropFilters] = 1;
  row[SIDE_TABLE_REF_WORD.images] = 1;
  return row;
}

test('typical v2 row decodes to the expected normalized literal fields', () => {
  const style = normalizeStyleRecordV2Only({ words: baseRow(), tables: null });
  assert.equal(style.display, 1);
  assert.equal(style.fontSize, 16);
  assert.equal(style.opacity, 0.75);
  assert.equal(style.lineHeight, 24);
  assert.equal(style.zIndex, 5);
  assert.equal(style.letterSpacing, 2);
  assert.equal(style.fontWeight, 600);
  assert.equal(style.borderWidth, 1);
  assert.deepEqual(style.borderWidths, [1, 0, 0, 0]);
  assert.deepEqual(style.paddingWidths, [4, 8, 12, 16]);
  assert.deepEqual(style.radius, [3, 4, 5, 6]);
  assert.deepEqual(style.bgColor, [Math.fround(0.1), Math.fround(0.2), Math.fround(0.3), 1]);
  assert.deepEqual(style.color, [Math.fround(0.9), Math.fround(0.8), Math.fround(0.7), 1]);
  assert.deepEqual(style.borderColor, [0, 0, 0, 0]);
  assert.equal(style.mixBlendMode, 'normal');
  assert.equal(style.isolation, 'auto');
  assert.equal(style.textAlign, 'left');
  assert.equal(style.whiteSpace, 'normal');
  assert.equal(style.fontStyle, 'normal');
  assert.equal(style.fontFamily, null);
  assert.equal(style.fontFamilyList, null);
  assert.deepEqual(style.filter, []);
  assert.deepEqual(style.backdropFilter, []);
  assert.deepEqual(style.textShadowRef, []);
  assert.equal(style.clipPath, null);
  assert.equal(style.backgroundClip, null);
});

test('side-table row decodes to the expected literal meta and normalized fields', () => {
  const style = normalizeStyleRecordV2Only({ words: sideRow(), tables: makeTables() });
  assert.equal(style.fontFamily, 'Times New Roman');
  assert.deepEqual(style.fontFamilyList, ['Times New Roman', 'Georgia', 'serif']);
  assert.equal(style.fontFamilyCss, 'Times New Roman, Georgia, serif');
  assert.equal(style.fontStyle, 'italic');
  assert.equal(style.wordBreak, 'break-all');
  assert.equal(style.overflowWrap, 'anywhere');
  assert.deepEqual(style.textStroke, { width: 1, color: [0, 0, 0, 1] });
  assert.deepEqual(style.textFillColor, [1, 1, 1, 1]);
  assert.deepEqual(style.fontVariantNumeric, ['lining-nums', 'tabular-nums']);
  assert.deepEqual(style.objectFit, 'cover');
  assert.equal(style.objectPosition, 'center center');
  assert.equal(style.bgImageResId, 0);
  assert.deepEqual(style.transformOrigin, { x: '50%', y: '50%', z: '0px' });
  assert.deepEqual(style.filter, [
    { type: 'blur', value: 4 },
    { type: 'drop-shadow', offsetX: 1, offsetY: 2, blur: 3, color: { r: 0, g: 0, b: 0, a: 0.5 } },
    { type: 'url', url: 'img/hero.png' },
  ]);
  assert.deepEqual(style.backdropFilter, [{ type: 'blur', value: 2 }]);
  assert.equal(style.backdropBlur, 2);

  const meta = styleV2MetaOf(style);
  assert.equal(meta.shadow.available, true);
  assert.equal(meta.shadow.boxLayers.length, 1);
  assert.deepEqual(meta.transform.record, [1, 0, 0, 1, 0, 0]);
  assert.equal(meta.gradient.raw.angle, 90);
  assert.deepEqual(meta.gradient.raw.stops, [
    { color: { r: 1, g: 0, b: 0, a: 1 }, position: 0 },
  ]);
  assert.deepEqual(meta.backgroundLayers.layers, [
    { type: 'gradient', gradient: meta.gradient.raw },
  ]);
  assert.deepEqual(meta.image, { available: true, url: 'img/hero.png' });
  assert.equal(meta.animationStyle, null);
});

test('repeated decodes are deterministic and never alias mutable return values', () => {
  const row = sideRow();
  const tables = makeTables();
  const first = normalizeStyleRecordV2Only({ words: row, tables });
  const second = normalizeStyleRecordV2Only({ words: row, tables });
  assert.notEqual(second, first);
  assert.deepStrictEqual(second, first);
  assert.notEqual(second.bgColor, first.bgColor);
  assert.notEqual(second.radius, first.radius);
  assert.notEqual(second.paddingWidths, first.paddingWidths);
  assert.notEqual(second.borderWidths, first.borderWidths);
  assert.notEqual(second.fontFamilyList, first.fontFamilyList);
  assert.notEqual(second.filter, first.filter);
  assert.notEqual(second.backdropFilter, first.backdropFilter);

  first.bgColor[0] = 0.99;
  first.radius[0] = 77;
  first.paddingWidths[0] = 55;
  first.fontFamilyList.push('Hacked');
  first.filter.push({ type: 'blur', value: 99 });
  const third = normalizeStyleRecordV2Only({ words: row, tables });
  assert.equal(third.bgColor[0], Math.fround(0.1));
  assert.equal(third.radius[0], 3);
  assert.equal(third.paddingWidths[0], 4);
  assert.deepEqual(third.fontFamilyList, ['Times New Roman', 'Georgia', 'serif']);
  assert.equal(third.filter.length, 3);
  assert.deepStrictEqual(third, second);

  const plainRow = baseRow();
  const plainFirst = normalizeStyleRecordV2Only({ words: plainRow, tables: null });
  const plainSecond = normalizeStyleRecordV2Only({ words: plainRow, tables: null });
  assert.deepStrictEqual(plainSecond, plainFirst);
  plainFirst.color[0] = 0.5;
  plainFirst.textShadowRef.push({});
  const plainThird = normalizeStyleRecordV2Only({ words: plainRow, tables: null });
  assert.equal(plainThird.color[0], Math.fround(0.9));
  assert.deepEqual(plainThird.textShadowRef, []);
});

test('side-row content edits with identical word/row ids are never served stale', () => {
  const row = sideRow();
  const tables = makeTables();
  const first = normalizeStyleRecordV2Only({ words: row, tables });
  assert.equal(first.fontFamily, 'Times New Roman');
  assert.deepEqual(first.filter[2], { type: 'url', url: 'img/hero.png' });

  tables.fontFamilies[0] = 'Verdana, sans-serif';
  tables.filters[0].steps[0].value = 8;
  const second = normalizeStyleRecordV2Only({ words: row, tables });
  assert.equal(second.fontFamily, 'Verdana');
  assert.equal(second.filter[0].value, 8);
  assert.deepStrictEqual(second, normalizeStyleRecordV2Only({ words: row, tables }));
});

test('boundary inputs stay deterministic and fail closed with typed errors', () => {
  const empty = encodeStyleRecordV2({});
  const style = normalizeStyleRecordV2Only({ words: empty, tables: null });
  assert.equal(style.display, 1);
  assert.equal(style.fontSize, 16);
  assert.equal(style.opacity, 1);
  assert.equal(style.lineHeight, 0);
  assert.equal(style.zIndex, 0);
  assert.deepEqual(style.radius, [0, 0, 0, 0]);
  assert.deepEqual(style.paddingWidths, [0, 0, 0, 0]);
  assert.deepStrictEqual(normalizeStyleRecordV2Only({ words: empty, tables: null }), style);

  const badRev = new Uint32Array(128);
  badRev[STYLE_V2_WORD.SCHEMA_REV] = 9;
  assert.throws(
    () => normalizeStyleRecordV2Only({ words: badRev, tables: null }),
    (error) => error.code === 'INVALID_STYLE_RECORD_V2',
  );
  const zeroRow = new Uint32Array(128);
  const zeroStyle = normalizeStyleRecordV2Only({ words: zeroRow, tables: null });
  assert.equal(zeroStyle.display, 1);
  assert.equal(zeroStyle.fontSize, 16);
  assert.deepStrictEqual(normalizeStyleRecordV2Only({ words: zeroRow, tables: null }), zeroStyle);
  assert.throws(
    () => normalizeStyleRecordV2Only({ words: new Uint32Array(127), tables: null }),
    (error) => error.code === 'INVALID_WORDS',
  );
  assert.throws(
    () => normalizeStyleRecordV2Only(null),
    (error) => error.code === 'INVALID_WORDS',
  );

  const badUnit = baseRow();
  badUnit[STYLE_V2_WORD.PADDING_TOP_UNIT] = STYLE_V2_UNIT.percent;
  assert.throws(
    () => normalizeStyleRecordV2Only({ words: badUnit, tables: null }),
    (error) => error.code === 'UNSUPPORTED_LENGTH_UNIT',
  );

  const sideRef = baseRow();
  sideRef[SIDE_TABLE_REF_WORD.textExtras] = 1;
  assert.throws(
    () => normalizeStyleRecordV2Only({ words: sideRef, tables: null }),
    (error) => error.code === 'MISSING_SIDE_TABLES',
  );

  const row = baseRow();
  assert.equal(readV2F32(row, STYLE_V2_PAINT_WORD.BACKGROUND_COLOR_R), Math.fround(0.1));
  const nanRow = new Uint32Array(128);
  nanRow[89] = 0x7fc00000;
  assert.ok(Number.isNaN(readV2F32(nanRow, 89)));
  assert.equal(readV2F32(new Uint32Array(128), 89), 0);
});

test('hot decode helpers keep their exact edge behavior without shared mutable returns', () => {
  const c1 = normalizeColor4([0.1, 0.2, 0.3, 1], null);
  const c2 = normalizeColor4([0.1, 0.2, 0.3, 1], null);
  assert.deepEqual(c1, [0.1, 0.2, 0.3, 1]);
  assert.notEqual(c1, c2);
  assert.deepEqual(normalizeColor4([-1, 2, 0.5], null), [0, 1, 0.5, 1]);
  assert.deepEqual(normalizeColor4({ r: 0.2, g: 0.3, b: 0.4, alpha: 0.5 }, null), [0.2, 0.3, 0.4, 0.5]);
  assert.deepEqual(normalizeColor4({ R: 0.4, G: 0.5, B: 0.6, A: 0.7 }, null), [0.4, 0.5, 0.6, 0.7]);
  assert.equal(normalizeColor4([1, 2], null), null);
  assert.equal(normalizeColor4([NaN, 0, 0, 1], null), null);
  const fallback = [0, 0, 0, 1];
  const fromFallback = normalizeColor4(null, fallback);
  assert.deepEqual(fromFallback, fallback);
  assert.notEqual(fromFallback, fallback);

  assert.deepEqual(v2ColorObjectFromRow([0.1, 0.2, 0.3, 0.4]), { r: 0.1, g: 0.2, b: 0.3, a: 0.4 });
  assert.deepEqual(v2ColorObjectFromRow({ r: 0.5, g: 0.6, b: 0.7, a: 0.8 }), { r: 0.5, g: 0.6, b: 0.7, a: 0.8 });
  assert.deepEqual(v2ColorObjectFromRow({ r: 0.5, g: 0.6, b: 0.7 }), { r: 0.5, g: 0.6, b: 0.7, a: 1 });
  assert.equal(v2ColorObjectFromRow(null), null);
  assert.equal(v2ColorObjectFromRow([1, 2]), null);
  assert.equal(v2ColorObjectFromRow({ r: NaN, g: 0, b: 0 }), null);

  assert.equal(v2LengthTokenFromRow({ unit: SIDE_UNIT.px, value: 12 }), '12px');
  assert.equal(v2LengthTokenFromRow({ unit: SIDE_UNIT.percent, value: 50 }), '50%');
  assert.equal(v2LengthTokenFromRow({ unit: SIDE_UNIT.px, value: 0 }), '0px');
  assert.equal(v2LengthTokenFromRow({ unit: SIDE_UNIT.unset, value: 10 }), null);
  assert.equal(v2LengthTokenFromRow({ unit: 99, value: 1 }), undefined);

  const center = { kind: SIDE_V2_AXIS_KIND.keyword, keyword: SIDE_V2_POSITION_KEYWORD.center };
  assert.equal(v2AxisToken(center), 'center');
  assert.equal(v2AxisToken({ kind: SIDE_V2_AXIS_KIND.length, unit: SIDE_UNIT.px, value: 8 }), '8px');
  assert.equal(v2AxisToken({ kind: SIDE_V2_AXIS_KIND.edgeOffset, keyword: SIDE_V2_POSITION_KEYWORD.right, unit: SIDE_UNIT.px, value: 8 }), 'right 8px');
  assert.equal(v2AxisToken({ kind: SIDE_V2_AXIS_KIND.unset }), null);

  assert.deepEqual(v2ImagesRowDecoded({ objectFit: SIDE_V2_OBJECT_FIT.scaleDown }), { fit: 'scale-down', position: null });
  assert.deepEqual(v2ImagesRowDecoded({}), { fit: null, position: null });
  assert.equal(v2ImagesRowDecoded({ objectFit: 99 }), null);
  assert.equal(v2ImagesRowDecoded(null), null);

  assert.deepEqual(v2TextExtrasRowDecoded({
    fontStyle: SIDE_V2_FONT_STYLE.oblique,
    wordBreak: SIDE_V2_WORD_BREAK.keepAll,
    overflowWrap: SIDE_V2_OVERFLOW_WRAP.breakWord,
    fontVariantNumericMask: 1,
  }), {
    fontStyle: 'oblique',
    whiteSpace: null,
    wordBreak: 'keep-all',
    overflowWrap: 'break-word',
    textStroke: null,
    textFillColor: null,
    fontVariantNumeric: null,
  });
  assert.deepEqual(v2TextExtrasRowDecoded({}), {
    fontStyle: null,
    whiteSpace: null,
    wordBreak: null,
    overflowWrap: null,
    textStroke: null,
    textFillColor: null,
    fontVariantNumeric: null,
  });
  assert.equal(v2TextExtrasRowDecoded({ fontStyle: 99 }), null);
  assert.equal(v2TextExtrasRowDecoded({ hasTextStroke: true, textStrokeWidth: 1, textStrokeColor: [0, 0, 0, 0] }), null);
  assert.equal(v2TextExtrasRowDecoded(null), null);

  assert.deepEqual(v2TransformRecordFromRow({ matrix: [1, 0, 0, 1, 0, 0] }), [1, 0, 0, 1, 0, 0]);
  assert.deepEqual(
    v2TransformRecordFromRow({ matrix: [1, 0, 0, 1, 0, 0], translatePercentX: 10, translatePercentY: 20, translatePercentCrossX: 30, translatePercentCrossY: 40 }),
    { matrix: [1, 0, 0, 1, 0, 0], pctW: [10, 40], pctH: [30, 20] },
  );
  assert.equal(v2TransformRecordFromRow({ matrix: [1, 0, 0] }), undefined);
  assert.equal(v2TransformRecordFromRow({ matrix: [1, NaN, 0, 1, 0, 0] }), undefined);

  const polygon = {
    kind: SIDE_V2_CLIP_KIND.polygon,
    fillRule: 2,
    points: [
      { x: { unit: SIDE_UNIT.percent, value: 0 }, y: { unit: SIDE_UNIT.percent, value: 0 } },
      { x: { unit: SIDE_UNIT.percent, value: 100 }, y: { unit: SIDE_UNIT.percent, value: 0 } },
      { x: { unit: SIDE_UNIT.percent, value: 50 }, y: { unit: SIDE_UNIT.percent, value: 100 } },
    ],
  };
  const clipA = clipPathFromV2Row(polygon, 'content-box');
  const clipB = clipPathFromV2Row(polygon, 'content-box');
  assert.deepEqual(clipA, {
    type: 'polygon',
    fillRule: 'evenodd',
    points: [
      { x: { type: 'length', value: 0, unit: '%' }, y: { type: 'length', value: 0, unit: '%' } },
      { x: { type: 'length', value: 100, unit: '%' }, y: { type: 'length', value: 0, unit: '%' } },
      { x: { type: 'length', value: 50, unit: '%' }, y: { type: 'length', value: 100, unit: '%' } },
    ],
  });
  assert.equal(clipA.refBox, 'content-box');
  assert.notEqual(clipA, clipB);
  assert.notEqual(clipA.points, clipB.points);
  assert.equal(clipPathFromV2Row(null, 'border-box'), undefined);
  assert.equal(clipPathFromV2Row({ kind: SIDE_V2_CLIP_KIND.polygon, points: [] }, 'border-box'), undefined);
});
