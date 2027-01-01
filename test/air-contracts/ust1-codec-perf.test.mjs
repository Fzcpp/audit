import test from 'node:test';
import assert from 'node:assert/strict';

import {
  UST1_GRID_AUTO_FLOW_DENSE,
  UST1_GRID_AUTO_FLOW_ROW,
  UST1_GRID_EXT_AUTO_COLUMNS,
  UST1_GRID_EXT_AUTO_ROWS,
  UST1_GRID_EXT_PLACEMENT,
  UST1_GRID_FLAG_EXPLICIT,
  UST1_GRID_LINE_INTEGER,
  UST1_GRID_LINE_NAMED,
  UST1_GRID_LINE_SPAN,
  UST1_GRID_LINE_SPAN_NAMED,
  UST1_FLAG_CANONICAL_SORTED_ROWS,
  UST1_FLAG_HAS_STRING_POOL,
  UST1_HEADER_WORDS,
  UST1_TABLE_DIR_ENTRY_WORDS,
  UST1_TABLE_DIR_OFFSET_WORDS,
  decodeUst1,
  decodeUst1Clearable,
  encodeUst1,
  validateUst1,
} from '../../src/air-contracts/ust1-codec.mjs';
import {
  SIDE_TABLE_KIND,
  SIDE_V2_ANIMATION_DIRECTION,
  SIDE_V2_ANIMATION_ENTRY_KIND,
  SIDE_V2_BG_ATTACHMENT,
  SIDE_V2_BG_CLIP,
  SIDE_V2_BG_LAYER_KIND,
  SIDE_V2_BG_ORIGIN,
  SIDE_V2_BG_REPEAT,
  SIDE_V2_BG_SIZE_KIND,
  SIDE_V2_BORDER_COLLAPSE,
  SIDE_V2_CAPTION_SIDE,
  SIDE_V2_CLIP_KIND,
  SIDE_V2_EASING_KEYWORD,
  SIDE_V2_EASING_KIND,
  SIDE_V2_EMPTY_CELLS,
  SIDE_V2_FILL_MODE,
  SIDE_V2_FILL_RULE,
  SIDE_V2_FILTER_KIND,
  SIDE_V2_FONT_STYLE,
  SIDE_V2_FONT_VARIANT_NUMERIC_BITS,
  SIDE_V2_GRADIENT_KIND,
  SIDE_V2_GRADIENT_SHAPE,
  SIDE_V2_GRID_AXIS,
  SIDE_V2_GRID_REPEAT_KIND,
  SIDE_V2_GRID_TRACK_KIND,
  SIDE_V2_ITERATION_KIND,
  SIDE_V2_OBJECT_FIT,
  SIDE_V2_OVERFLOW_WRAP,
  SIDE_V2_PLAY_STATE,
  SIDE_V2_POSITION_KEYWORD,
  SIDE_V2_SHADOW_TARGET,
  SIDE_V2_STEPS_POSITION,
  SIDE_V2_TABLE_LAYOUT,
  SIDE_V2_UNIT,
  SIDE_V2_WHITE_SPACE,
  SIDE_V2_WORD_BREAK,
  createSideTables,
} from '../../src/air-contracts/style-side-tables-core.mjs';

const LONG_ASCII = `${'a'.repeat(4999)}z`;
const LONG_MULTIBYTE = `${'é'.repeat(4999)}ü`;
const MIXED_ASCII = 'the-quick-brown-fox-jumps-over-the-lazy-dog-0123456789-abcdefghijklmnopqrstuvwxyz';

const STRINGS = [
  'res://hero.png',
  'Inter',
  'Mono',
  'fadeIn',
  'opacity',
  'main',
  'sidebar',
  'content',
  'emoji-😀-🚀',
  '中文-日本語-한국어',
  'café-Ω-€',
  MIXED_ASCII,
  LONG_ASCII,
  LONG_MULTIBYTE,
  'ñ',
];

const S_RES_HERO = 1;
const S_INTER = 2;
const S_FADEIN = 4;
const S_OPACITY = 5;
const S_MAIN = 6;
const S_SIDEBAR = 7;
const S_CONTENT = 8;
const S_EMOJI = 9;
const S_CJK = 10;
const S_LATIN1 = 11;

const len = (value, unit, pxTerm) => (pxTerm === undefined ? { value, unit } : { value, unit, pxTerm });
const unsetLen = () => len(0, 0);
const color = (r, g, b, a) => [r, g, b, a];
const axisUnset = () => ({ kind: 0, keyword: 0, unit: 0, value: 0 });
const axisKeyword = (keyword) => ({ kind: 1, keyword, unit: 0, value: 0 });
const axisLength = (value, unit) => ({ kind: 2, keyword: 0, unit, value });
const radiusLength = (value, unit) => ({ kind: 1, keyword: 0, unit, value });
const radiusKeyword = (keyword) => ({ kind: 2, keyword, unit: 0, value: 0 });

function trackNode(overrides = {}) {
  return {
    kind: SIDE_V2_GRID_TRACK_KIND.length,
    unit: SIDE_V2_UNIT.px,
    value: 120,
    countKind: 0,
    count: 0,
    min: null,
    max: null,
    fitValue: null,
    tracks: [],
    nameIds: [],
    ...overrides,
  };
}

function richFixture() {
  const tables = createSideTables();
  tables.gradients.push({
    kind: SIDE_V2_GRADIENT_KIND.linear,
    angle: len(90, 1),
    center: { x: len(50, 2), y: len(50, 2) },
    end: { x: unsetLen(), y: unsetLen() },
    shape: 0,
    sizeKind: 0,
    sizeX: len(80, 2),
    sizeY: unsetLen(),
    stops: [
      { offset: len(0, 2), color: color(1, 0, 0, 1) },
      { offset: len(50, 2), color: color(0, 1, 0, 0.5) },
      { offset: len(100, 2), color: color(0, 0, 1, 1) },
    ],
  });
  tables.shadows.push({
    target: SIDE_V2_SHADOW_TARGET.box,
    layers: [
      { offsetX: 2, offsetY: 3, blur: 5, spread: 1, color: color(0, 0, 0, 0.25), inset: false },
      { offsetX: -1, offsetY: 0, blur: 0, spread: 0, color: color(1, 1, 1, 1), inset: true },
    ],
  });
  tables.transforms.push({
    matrix: [1, 0, 0, 1, 10, 20],
    originX: len(50, 2),
    originY: len(50, 2),
    originZ: unsetLen(),
    translatePercentX: 12.5,
    translatePercentY: -0.25,
    translatePercentCrossX: 0.5,
    translatePercentCrossY: -0.125,
    perspective: unsetLen(),
  });
  tables.clipShapes.push({
    kind: SIDE_V2_CLIP_KIND.polygon,
    fillRule: SIDE_V2_FILL_RULE.evenodd,
    points: [
      { x: len(0, 1), y: len(0, 1) },
      { x: len(100, 1), y: len(0, 1) },
      { x: len(50, 2), y: len(80, 2) },
    ],
    insetTop: unsetLen(),
    insetRight: unsetLen(),
    insetBottom: unsetLen(),
    insetLeft: unsetLen(),
    roundHorizontal: [len(4, 1), len(2, 1), len(4, 1), len(2, 1)],
    roundVertical: [len(4, 1), len(4, 1), len(4, 1), len(4, 1)],
    radius: axisUnset(),
    radiusX: radiusKeyword(1),
    radiusY: radiusLength(25, 2),
    positionX: axisKeyword(SIDE_V2_POSITION_KEYWORD.center),
    positionY: axisLength(40, 1),
    refBoxX: 0,
    refBoxY: 0,
    refBoxW: 200,
    refBoxH: 100,
  });
  tables.filters.push({
    steps: [
      { kind: SIDE_V2_FILTER_KIND.blur, value: 4, resourceId: 0, shadowRef: 0, offsetX: 0, offsetY: 0, blur: 0, color: color(0, 0, 0, 0) },
      { kind: SIDE_V2_FILTER_KIND.url, value: 0, resourceId: S_RES_HERO, shadowRef: 0, offsetX: 2, offsetY: 2, blur: 3, color: color(0, 0, 0, 0.5) },
    ],
  });
  tables.backdropFilters.push({
    steps: [
      { kind: SIDE_V2_FILTER_KIND.sepia, value: 0.5, resourceId: 0, shadowRef: 0, offsetX: 0, offsetY: 0, blur: 0, color: color(0, 0, 0, 0) },
    ],
  });
  tables.backgroundLayers.push({
    layers: [
      {
        kind: SIDE_V2_BG_LAYER_KIND.gradient,
        color: color(0, 0, 0, 0),
        gradientRef: 1,
        imageRef: 0,
        sizeKind: SIDE_V2_BG_SIZE_KIND.cover,
        sizeX: unsetLen(),
        sizeY: unsetLen(),
        positionX: axisKeyword(SIDE_V2_POSITION_KEYWORD.center),
        positionY: axisLength(10, 1),
        repeatX: SIDE_V2_BG_REPEAT.noRepeat,
        repeatY: SIDE_V2_BG_REPEAT.repeat,
        clip: SIDE_V2_BG_CLIP.paddingBox,
        origin: SIDE_V2_BG_ORIGIN.borderBox,
        attachment: SIDE_V2_BG_ATTACHMENT.scroll,
      },
      {
        kind: SIDE_V2_BG_LAYER_KIND.image,
        color: color(0.125, 0.25, 0.375, 1),
        gradientRef: 0,
        imageRef: 2,
        sizeKind: SIDE_V2_BG_SIZE_KIND.explicit,
        sizeX: len(100, 1),
        sizeY: len(50, 2),
        positionX: axisKeyword(SIDE_V2_POSITION_KEYWORD.center),
        positionY: axisLength(10, 1),
        repeatX: SIDE_V2_BG_REPEAT.noRepeat,
        repeatY: SIDE_V2_BG_REPEAT.noRepeat,
        clip: SIDE_V2_BG_CLIP.borderBox,
        origin: SIDE_V2_BG_ORIGIN.paddingBox,
        attachment: SIDE_V2_BG_ATTACHMENT.fixed,
      },
    ],
  });
  tables.gridTracks.push({
    axis: SIDE_V2_GRID_AXIS.columns,
    tracks: [
      trackNode({ value: 120 }),
      trackNode({
        kind: SIDE_V2_GRID_TRACK_KIND.lineNames,
        unit: 0,
        value: 0,
        nameIds: [S_MAIN, S_SIDEBAR],
      }),
      trackNode({
        kind: SIDE_V2_GRID_TRACK_KIND.minmax,
        unit: 0,
        value: 0,
        min: trackNode({ value: 100 }),
        max: trackNode({ kind: SIDE_V2_GRID_TRACK_KIND.fr, unit: 0, value: 1 }),
      }),
      trackNode({
        kind: SIDE_V2_GRID_TRACK_KIND.repeat,
        unit: 0,
        value: 0,
        countKind: SIDE_V2_GRID_REPEAT_KIND.integer,
        count: 3,
        tracks: [
          trackNode({ value: 40 }),
          trackNode({ kind: SIDE_V2_GRID_TRACK_KIND.fr, unit: 0, value: 2 }),
        ],
      }),
      trackNode({
        kind: SIDE_V2_GRID_TRACK_KIND.fitContent,
        unit: 0,
        value: 0,
        fitValue: trackNode({ value: 200 }),
      }),
    ],
    autoFlow: UST1_GRID_AUTO_FLOW_ROW | UST1_GRID_AUTO_FLOW_DENSE,
    columnStart: { kind: UST1_GRID_LINE_INTEGER, value: 2, name: 0 },
    columnEnd: { kind: UST1_GRID_LINE_SPAN, value: 3, name: 0 },
    rowStart: { kind: UST1_GRID_LINE_NAMED, value: 1, name: S_MAIN },
    rowEnd: { kind: UST1_GRID_LINE_SPAN_NAMED, value: 2, name: S_SIDEBAR },
    flags: UST1_GRID_FLAG_EXPLICIT,
    autoColumns: [trackNode({ value: 64 })],
    autoRows: [trackNode({ kind: SIDE_V2_GRID_TRACK_KIND.fr, unit: 0, value: 1 })],
  });
  tables.gridTracks.push({
    axis: SIDE_V2_GRID_AXIS.both,
    tracks: [
      trackNode({ value: 100 }),
      trackNode({
        kind: SIDE_V2_GRID_TRACK_KIND.lineNames,
        unit: 0,
        value: 0,
        nameIds: [S_CONTENT],
      }),
    ],
    columnTracks: [trackNode({ value: 100 }), trackNode({ value: 60 })],
    rowTracks: [
      trackNode({ value: 40 }),
      trackNode({
        kind: SIDE_V2_GRID_TRACK_KIND.lineNames,
        unit: 0,
        value: 0,
        nameIds: [S_EMOJI],
      }),
    ],
  });
  tables.animations.push({
    entries: [
      {
        entryKind: SIDE_V2_ANIMATION_ENTRY_KIND.animation,
        keyframesRef: S_FADEIN,
        propertyId: 0,
        duration: 1.5,
        delay: 0.25,
        easingKind: SIDE_V2_EASING_KIND.cubicBezier,
        easingKeyword: 0,
        bezierX1: 0.25,
        bezierY1: 0.125,
        bezierX2: 0.25,
        bezierY2: 1,
        stepsCount: 0,
        stepsPosition: 0,
        iterationKind: SIDE_V2_ITERATION_KIND.finite,
        iterationCount: 3,
        direction: SIDE_V2_ANIMATION_DIRECTION.alternate,
        fillMode: SIDE_V2_FILL_MODE.both,
        playState: SIDE_V2_PLAY_STATE.running,
        easingStops: [],
      },
      {
        entryKind: SIDE_V2_ANIMATION_ENTRY_KIND.transition,
        keyframesRef: 0,
        propertyId: S_OPACITY,
        duration: 0.3125,
        delay: 0,
        easingKind: SIDE_V2_EASING_KIND.linearStops,
        easingKeyword: 0,
        bezierX1: 0,
        bezierY1: 0,
        bezierX2: 0,
        bezierY2: 0,
        stepsCount: 0,
        stepsPosition: 0,
        iterationKind: 0,
        iterationCount: 0,
        direction: 0,
        fillMode: 0,
        playState: 0,
        easingStops: [0, 0, 0.5, 2, 1, 1],
      },
    ],
  });
  tables.textExtras.push({
    hasTextStroke: true,
    textStrokeWidth: 1.5,
    textStrokeColor: color(1, 1, 1, 1),
    hasTextFillColor: false,
    textFillColor: color(0, 0, 0, 0),
    fontVariantNumericMask: SIDE_V2_FONT_VARIANT_NUMERIC_BITS.tabularNums
      | SIDE_V2_FONT_VARIANT_NUMERIC_BITS.ordinal,
    fontFamilyId: S_INTER,
    fontStyle: SIDE_V2_FONT_STYLE.italic,
    whiteSpace: SIDE_V2_WHITE_SPACE['pre-wrap'],
    wordBreak: SIDE_V2_WORD_BREAK.breakAll,
    overflowWrap: SIDE_V2_OVERFLOW_WRAP.anywhere,
    flexBasisKind: 3,
    flexBasisValue: 30,
    flexBasisPxTerm: 4,
    fontChainId: S_CJK,
  });
  tables.tableStyles.push({
    tableLayout: SIDE_V2_TABLE_LAYOUT.fixed,
    borderCollapse: SIDE_V2_BORDER_COLLAPSE.collapse,
    borderSpacingX: len(4, 1),
    borderSpacingY: len(1, 3),
    borderSpacingCount: 2,
    captionSide: SIDE_V2_CAPTION_SIDE.bottom,
    emptyCells: SIDE_V2_EMPTY_CELLS.hide,
  });
  tables.images.push({
    resourceId: S_RES_HERO,
    intrinsicWidth: 640,
    intrinsicHeight: 480,
    objectFit: SIDE_V2_OBJECT_FIT.cover,
    objectPositionX: axisKeyword(SIDE_V2_POSITION_KEYWORD.center),
    objectPositionY: axisLength(25, 2),
  });
  tables.images.push({
    resourceId: S_LATIN1,
    intrinsicWidth: 320,
    intrinsicHeight: 200,
    objectFit: SIDE_V2_OBJECT_FIT.contain,
    objectPositionX: axisLength(10, 1),
    objectPositionY: axisKeyword(SIDE_V2_POSITION_KEYWORD.center),
  });
  return { tables, strings: STRINGS.slice(), styleCount: 9 };
}

function bytesToWords(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const words = new Array(bytes.byteLength / 4);
  for (let i = 0; i < words.length; i += 1) words[i] = view.getUint32(i * 4, true);
  return words;
}

function wordsToBytes(words) {
  const out = new Uint8Array(words.length * 4);
  const view = new DataView(out.buffer);
  for (let i = 0; i < words.length; i += 1) view.setUint32(i * 4, words[i] >>> 0, true);
  return out;
}

function fnv1a32(bytes) {
  let hash = 0x811c9dc5;
  for (let i = 0; i < bytes.length; i += 1) {
    const b = (i >= 56 && i < 60) ? 0 : bytes[i];
    hash = Math.imul(hash ^ b, 0x01000193) >>> 0;
  }
  return hash >>> 0;
}

function withChecksum(bytes) {
  const copy = new Uint8Array(bytes);
  const view = new DataView(copy.buffer, copy.byteOffset, copy.byteLength);
  view.setUint32(14 * 4, fnv1a32(copy), true);
  return copy;
}

function mutateWords(bytes, mutate) {
  const words = bytesToWords(bytes);
  mutate(words);
  return withChecksum(wordsToBytes(words));
}

function expectDecodeError(bytes, pattern) {
  assert.throws(
    () => decodeUst1(bytes),
    (err) => {
      assert.ok(err instanceof RangeError || err instanceof TypeError, `unexpected error class: ${err}`);
      if (pattern) assert.match(err.message, pattern);
      return true;
    },
  );
}

function bytesEqual(a, b) {
  assert.equal(a.length, b.length, 'byte lengths differ');
  for (let i = 0; i < a.length; i += 1) assert.equal(a[i], b[i], `byte ${i} differs`);
}

test('M466 rich stream with string pool, gridTracks and extension fields round-trips', () => {
  const doc = richFixture();
  const bytes = encodeUst1(doc);
  const decoded = decodeUst1(bytes);
  assert.equal(decoded.styleCount, 9);
  assert.equal(decoded.header.flags, UST1_FLAG_HAS_STRING_POOL);
  assert.equal(decoded.header.stringCount, STRINGS.length);
  assert.deepEqual(decoded.strings, STRINGS);
  assert.deepEqual(decoded.tables, doc.tables);
  bytesEqual(encodeUst1(decoded), bytes);

  const grid = decoded.tables.gridTracks[0];
  assert.equal(grid.autoFlow, UST1_GRID_AUTO_FLOW_ROW | UST1_GRID_AUTO_FLOW_DENSE);
  assert.deepEqual(grid.columnStart, { kind: UST1_GRID_LINE_INTEGER, value: 2, name: 0 });
  assert.deepEqual(grid.rowStart, { kind: UST1_GRID_LINE_NAMED, value: 1, name: S_MAIN });
  assert.deepEqual(grid.rowEnd, { kind: UST1_GRID_LINE_SPAN_NAMED, value: 2, name: S_SIDEBAR });
  assert.deepEqual(grid.tracks[1].nameIds, [S_MAIN, S_SIDEBAR]);
  assert.equal(grid.tracks[2].min.value, 100);
  assert.equal(grid.tracks[3].tracks[1].value, 2);
  assert.equal(grid.tracks[4].fitValue.value, 200);
  assert.equal(decoded.tables.textExtras[0].fontChainId, S_CJK);
  assert.equal(decoded.directory[7].fieldMaskLo,
    UST1_GRID_EXT_AUTO_COLUMNS | UST1_GRID_EXT_AUTO_ROWS | UST1_GRID_EXT_PLACEMENT | 0x01 | 0x04);
});

test('M466 canonical stream decode/re-encode is byte stable and remaps unicode strings', () => {
  const doc = richFixture();
  const bytes = encodeUst1(doc, { canonical: true });
  const decoded = decodeUst1(bytes);
  assert.equal(decoded.header.flags, UST1_FLAG_CANONICAL_SORTED_ROWS | UST1_FLAG_HAS_STRING_POOL);
  assert.deepEqual(decoded.strings.slice().sort(), STRINGS.slice().sort());
  bytesEqual(encodeUst1(decoded, { canonical: true }), bytes);
  assert.deepEqual(decodeUst1(encodeUst1(decoded, { canonical: true })), decoded);
  const grid = decoded.tables.gridTracks[0];
  assert.ok(grid.rowStart.name >= 1 && grid.rowStart.name <= STRINGS.length);
  assert.ok(grid.tracks[1].nameIds.every((id) => id >= 1 && id <= STRINGS.length));
});

test('M466 decode accepts unaligned and offset Uint8Array views and ArrayBuffer input', () => {
  const bytes = encodeUst1(richFixture());
  const decoded = decodeUst1(bytes);

  const padded4 = new Uint8Array(bytes.length + 8);
  padded4.set(bytes, 4);
  assert.deepEqual(decodeUst1(padded4.subarray(4, 4 + bytes.length)), decoded);

  const padded1 = new Uint8Array(bytes.length + 5);
  padded1.set(bytes, 1);
  assert.deepEqual(decodeUst1(padded1.subarray(1, 1 + bytes.length)), decoded);

  const arrayBuffer = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
  assert.deepEqual(decodeUst1(arrayBuffer), decoded);
  assert.deepEqual(decodeUst1Clearable(bytes), decoded);
  assert.deepEqual(validateUst1(bytes).decoded, decoded);
});

test('M466 repeated/interleaved decodes are deterministic and do not alias or mutate input', () => {
  const bytesA = encodeUst1(richFixture());
  const docB = richFixture();
  docB.strings = ['other-a', 'other-b', 'other-c'];
  docB.tables = createSideTables();
  docB.tables.images.push({
    resourceId: 1,
    intrinsicWidth: 10,
    intrinsicHeight: 20,
    objectFit: SIDE_V2_OBJECT_FIT.fill,
    objectPositionX: axisUnset(),
    objectPositionY: axisUnset(),
  });
  const bytesB = encodeUst1(docB);
  const snapshotA = bytesA.slice();
  const snapshotB = bytesB.slice();
  const firstA = decodeUst1(bytesA);
  const firstB = decodeUst1(bytesB);
  for (let i = 0; i < 40; i += 1) {
    assert.deepEqual(decodeUst1(bytesA), firstA);
    assert.deepEqual(decodeUst1(bytesB), firstB);
  }
  bytesEqual(bytesA, snapshotA);
  bytesEqual(bytesB, snapshotB);

  // Mutating a decoded result must not leak into later decodes.
  firstA.strings.push('mutated');
  firstA.tables.gridTracks[0].tracks[0].nameIds.push(999);
  firstA.tables.gridTracks[0].rowStart.kind = 9;
  firstA.tables.textExtras[0].textStrokeColor[0] = 42;
  firstA.tables.images[0].objectPositionY.value = 99;
  const again = decodeUst1(bytesA);
  assert.equal(again.strings.length, STRINGS.length);
  assert.equal(again.tables.gridTracks[0].tracks[0].nameIds.length, 0);
  assert.equal(again.tables.gridTracks[0].rowStart.kind, UST1_GRID_LINE_NAMED);
  assert.deepEqual(again.tables.textExtras[0].textStrokeColor, [1, 1, 1, 1]);
  assert.equal(again.tables.images[0].objectPositionY.value, 25);
});

test('M466 long and multibyte pool strings decode exactly across chunk boundaries', () => {
  const tables = createSideTables();
  tables.images.push({
    resourceId: 1,
    intrinsicWidth: 1,
    intrinsicHeight: 1,
    objectFit: SIDE_V2_OBJECT_FIT.fill,
    objectPositionX: axisUnset(),
    objectPositionY: axisUnset(),
  });
  const strings = [
    LONG_ASCII,
    LONG_MULTIBYTE,
    'x',
    '😀',
    'é'.repeat(4095),
    'é'.repeat(4096),
    'é'.repeat(4097),
    'a'.repeat(4096),
  ];
  const bytes = encodeUst1({ tables, strings, styleCount: 0 });
  const decoded = decodeUst1(bytes);
  assert.deepEqual(decoded.strings, strings);
  bytesEqual(encodeUst1(decoded), bytes);
});

test('M466 duplicate rows are still rejected fail-closed', () => {
  const tables = createSideTables();
  const row = {
    resourceId: 1,
    intrinsicWidth: 640,
    intrinsicHeight: 480,
    objectFit: SIDE_V2_OBJECT_FIT.cover,
    objectPositionX: axisKeyword(SIDE_V2_POSITION_KEYWORD.center),
    objectPositionY: axisLength(25, 2),
  };
  tables.images.push(row);
  tables.images.push({ ...row, intrinsicWidth: 100, intrinsicHeight: 50, resourceId: 2 });
  const strings = ['a', 'b'];
  const bytes = encodeUst1({ tables, strings });
  const words = bytesToWords(bytes);
  const dirBase = UST1_TABLE_DIR_OFFSET_WORDS + SIDE_TABLE_KIND.indexOf('images') * UST1_TABLE_DIR_ENTRY_WORDS;
  const rowCount = words[dirBase + 4];
  assert.equal(rowCount, 2);
  const rowsStart = words[dirBase + 5];
  const rowLen = 14;
  assert.equal(words[dirBase + 5], rowsStart);
  const mutated = mutateWords(bytes, (w) => {
    for (let i = 0; i < rowLen; i += 1) w[rowsStart + rowLen + i] = w[rowsStart + i];
  });
  expectDecodeError(mutated, /table 11 row 1 duplicates an earlier row/);
  // A stream with genuinely distinct rows still decodes.
  assert.equal(decodeUst1(bytes).tables.images.length, 2);
});

test('M466 canonical row ordering is still enforced after hash dedup', () => {
  const tables = createSideTables();
  tables.images.push({
    resourceId: 1,
    intrinsicWidth: 640,
    intrinsicHeight: 480,
    objectFit: SIDE_V2_OBJECT_FIT.cover,
    objectPositionX: axisKeyword(SIDE_V2_POSITION_KEYWORD.center),
    objectPositionY: axisLength(25, 2),
  });
  tables.images.push({
    resourceId: 2,
    intrinsicWidth: 320,
    intrinsicHeight: 200,
    objectFit: SIDE_V2_OBJECT_FIT.contain,
    objectPositionX: axisLength(10, 1),
    objectPositionY: axisKeyword(SIDE_V2_POSITION_KEYWORD.center),
  });
  const bytes = encodeUst1({ tables, strings: ['a', 'b'] }, { canonical: true });
  const words = bytesToWords(bytes);
  const dirBase = UST1_TABLE_DIR_OFFSET_WORDS + SIDE_TABLE_KIND.indexOf('images') * UST1_TABLE_DIR_ENTRY_WORDS;
  const rowsStart = words[dirBase + 5];
  const rowLen = 14;
  const swapped = mutateWords(bytes, (w) => {
    for (let i = 0; i < rowLen; i += 1) {
      const a = w[rowsStart + i];
      const b = w[rowsStart + rowLen + i];
      w[rowsStart + i] = b;
      w[rowsStart + rowLen + i] = a;
    }
  });
  expectDecodeError(swapped, /table 11 row 1 is not in canonical ascending order/);
});

test('M466 string pool validation stays fail-closed for offsets, padding, duplicates and UTF-8', () => {
  const tables = createSideTables();
  const strings = ['aa', 'bb'];
  const bytes = encodeUst1({ tables, strings });
  const words = bytesToWords(bytes);
  const stringCount = words[8];
  const poolOffset = words[9];
  assert.equal(stringCount, 2);
  assert.equal(words[poolOffset], 0);
  const dataStart = poolOffset + stringCount + 1;

  expectDecodeError(
    mutateWords(bytes, (w) => { w[poolOffset] = 1; }),
    /string offset entry 0 is not monotonic/,
  );
  expectDecodeError(
    mutateWords(bytes, (w) => { w[poolOffset + 1] = 0x7fffffff; }),
    /string offset entry 1 is out of bounds/,
  );
  expectDecodeError(
    mutateWords(bytes, (w) => { w[dataStart] = 0x61616161; }),
    /string 1 is a duplicate/,
  );
  expectDecodeError(
    mutateWords(bytes, (w) => { w[dataStart] = 0x6262ff00; }),
    /string 0 is not valid UTF-8/,
  );

  const padded = encodeUst1({ tables, strings: ['abc'] });
  const pwords = bytesToWords(padded);
  const pDataStart = pwords[9] + pwords[8] + 1;
  expectDecodeError(
    mutateWords(padded, (w) => { w[pDataStart] = (w[pDataStart] & 0x00ffffff) | 0x01000000; }),
    /string pool padding is non-zero/,
  );
  assert.deepEqual(decodeUst1(padded).strings, ['abc']);
});

test('M466 canonical string ordering is enforced on pool bytes', () => {
  const tables = createSideTables();
  const bytes = encodeUst1({ tables, strings: ['aa', 'bb'] }, { canonical: true });
  const words = bytesToWords(bytes);
  const dataStart = words[9] + words[8] + 1;
  const swapped = mutateWords(bytes, (w) => {
    const word = w[dataStart];
    const b0 = word & 0xff;
    const b1 = (word >>> 8) & 0xff;
    const b2 = (word >>> 16) & 0xff;
    const b3 = (word >>> 24) & 0xff;
    w[dataStart] = (b2 | (b3 << 8) | (b0 << 16) | (b1 << 24)) >>> 0;
  });
  expectDecodeError(swapped, /string 1 is not in canonical ascending order/);
});
