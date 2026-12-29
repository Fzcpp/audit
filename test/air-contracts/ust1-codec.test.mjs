import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import {
  UST1_FNV1A32_OFFSET_BASIS,
  UST1_FNV1A32_PRIME,
  UST1_FLAG_CANONICAL_SORTED_ROWS,
  UST1_FLAG_HAS_STRING_POOL,
  UST1_GRID_AUTO_FLOW_COLUMN,
  UST1_GRID_AUTO_FLOW_DENSE,
  UST1_GRID_AUTO_FLOW_KNOWN,
  UST1_GRID_AUTO_FLOW_ROW,
  UST1_GRID_CANONICAL_FIELD_MASK,
  UST1_GRID_EXT_AREA,
  UST1_GRID_EXT_AUTO_FLOW,
  UST1_GRID_EXT_FLAGS,
  UST1_GRID_EXT_PLACEMENT,
  UST1_GRID_EXT_TEMPLATE_AREAS,
  UST1_GRID_FLAG_EXPLICIT,
  UST1_GRID_FLAG_TEMPLATE_AREAS_PRESENT,
  UST1_GRID_FLAGS_KNOWN,
  UST1_GRID_KNOWN_FIELD_MASK,
  UST1_GRID_LINE_AUTO,
  UST1_GRID_LINE_INTEGER,
  UST1_GRID_LINE_NAMED,
  UST1_GRID_LINE_SPAN,
  UST1_GRID_LINE_SPAN_NAMED,
  UST1_HEADER_WORDS,
  UST1_KNOWN_FLAGS,
  UST1_MAGIC_BYTES,
  UST1_MAGIC_WORD,
  UST1_MAX_CHILDREN,
  UST1_MAX_ROWS_PER_TABLE,
  UST1_MAX_TRACK_DEPTH,
  UST1_MAX_WORDS,
  UST1_ROWS_BASE_OFFSET_WORDS,
  UST1_SCHEMA_REV,
  UST1_STYLE_SCHEMA_REV,
  UST1_TABLE_COUNT,
  UST1_TABLE_DIR_ENTRY_WORDS,
  UST1_TABLE_DIR_OFFSET_WORDS,
  UST1_TABLE_DIR_WORDS,
  UST1_TABLE_KIND,
  UST1_TABLE_VERSION,
  UST1_TEXT_EXTRAS_CANONICAL_FIELD_MASK,
  UST1_TEXT_EXTRAS_EXT_FONT_CHAIN_ID,
  UST1_TEXT_EXTRAS_KNOWN_FIELD_MASK,
  UST1_VERSION,
  asv2ToUst1,
  decodeUst1,
  decodeUst1Clearable,
  encodeUst1,
  getUst1String,
  ust1ToAsv2,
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
  cloneSideRow,
  createSideTables,
} from '../../src/air-contracts/style-side-tables-core.mjs';
import {
  collectSideRowErrors,
  collectSideTablesErrors,
} from '../../src/air-contracts/style-side-tables-validate.mjs';
import { decodeSideTablesV2, encodeSideTablesV2 } from '../../src/air-contracts/style-side-tables-codec.mjs';
import { SIDE_TABLES_V2_SCHEMA } from '../../src/air-contracts/style-side-tables-schema.mjs';

const MODULE_SRC_TEXT = readFileSync(
  new URL('../../src/air-contracts/ust1-codec.mjs', import.meta.url),
  'utf8',
);
const IMG_POS_X = SIDE_TABLES_V2_SCHEMA.images.fields[4].name;
const IMG_POS_Y = SIDE_TABLES_V2_SCHEMA.images.fields[5].name;

// ---- Fixture row builders (valid under ASV2 and UST1 schema) ----

const len = (value, unit) => ({ value, unit });
const unsetLen = () => len(0, 0);
const color = (r, g, b, a) => [r, g, b, a];
const axisKeyword = (keyword) => ({ kind: 1, keyword, unit: 0, value: 0 });
const axisLength = (value, unit) => ({ kind: 2, keyword: 0, unit, value });
const axisUnset = () => ({ kind: 0, keyword: 0, unit: 0, value: 0 });
const radiusLength = (value, unit) => ({ kind: 1, keyword: 0, unit, value });
const radiusKeyword = (keyword) => ({ kind: 2, keyword, unit: 0, value: 0 });

function gradientRow(overrides = {}) {
  return {
    kind: SIDE_V2_GRADIENT_KIND.linear,
    angle: len(90, 1),
    center: { x: len(50, 2), y: len(50, 2) },
    end: { x: unsetLen(), y: unsetLen() },
    shape: 0,
    sizeKind: 0,
    sizeX: unsetLen(),
    sizeY: unsetLen(),
    stops: [
      { offset: len(0, 2), color: color(1, 0, 0, 1) },
      { offset: len(50, 2), color: color(0, 1, 0, 0.5) },
      { offset: len(100, 2), color: color(0, 0, 1, 1) },
    ],
    ...overrides,
  };
}

function shadowRow(overrides = {}) {
  return {
    target: SIDE_V2_SHADOW_TARGET.box,
    layers: [
      { offsetX: 2, offsetY: 3, blur: 5, spread: 1, color: color(0, 0, 0, 0.25), inset: false },
      { offsetX: -1, offsetY: 0, blur: 0, spread: 0, color: color(1, 1, 1, 1), inset: true },
    ],
    ...overrides,
  };
}

function transformRow(overrides = {}) {
  return {
    matrix: [1, 0, 0, 1, 10, 20],
    originX: len(50, 2),
    originY: len(50, 2),
    originZ: unsetLen(),
    translatePercentX: 0,
    translatePercentY: 0,
    perspective: unsetLen(),
    ...overrides,
  };
}

function clipPolygonRow(overrides = {}) {
  return {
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
    roundHorizontal: [],
    roundVertical: [],
    radius: axisUnset(),
    radiusX: axisUnset(),
    radiusY: axisUnset(),
    positionX: axisUnset(),
    positionY: axisUnset(),
    refBoxX: 0,
    refBoxY: 0,
    refBoxW: 200,
    refBoxH: 100,
    ...overrides,
  };
}

function clipCircleRow(overrides = {}) {
  return clipPolygonRow({
    kind: SIDE_V2_CLIP_KIND.circle,
    fillRule: 0,
    points: [],
    radius: radiusLength(25, 2),
    radiusX: radiusKeyword(1),
    positionX: axisKeyword(SIDE_V2_POSITION_KEYWORD.center),
    positionY: axisLength(40, 1),
    ...overrides,
  });
}

function filterStep(overrides = {}) {
  return {
    kind: SIDE_V2_FILTER_KIND.blur,
    value: 4,
    resourceId: 0,
    shadowRef: 0,
    offsetX: 0,
    offsetY: 0,
    blur: 0,
    color: color(0, 0, 0, 0),
    ...overrides,
  };
}

function filterRow(overrides = {}) {
  return {
    steps: [
      filterStep(),
      filterStep({ kind: SIDE_V2_FILTER_KIND.brightness, value: 1.25 }),
      filterStep({ kind: SIDE_V2_FILTER_KIND.hueRotate, value: 45 }),
      filterStep({
        kind: SIDE_V2_FILTER_KIND.dropShadow,
        value: 0,
        shadowRef: 2,
        offsetX: 2,
        offsetY: 2,
        blur: 3,
        color: color(0, 0, 0, 0.5),
      }),
      filterStep({ kind: SIDE_V2_FILTER_KIND.url, value: 0, resourceId: 5 }),
    ],
    ...overrides,
  };
}

function backgroundLayer(overrides = {}) {
  return {
    kind: SIDE_V2_BG_LAYER_KIND.gradient,
    color: color(0, 0, 0, 0),
    gradientRef: 2,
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
    ...overrides,
  };
}

function backgroundLayersRow(overrides = {}) {
  return {
    layers: [
      backgroundLayer(),
      backgroundLayer({
        kind: SIDE_V2_BG_LAYER_KIND.image,
        gradientRef: 0,
        imageRef: 1,
        sizeKind: SIDE_V2_BG_SIZE_KIND.explicit,
        sizeX: len(100, 1),
        sizeY: len(50, 2),
      }),
      backgroundLayer({
        kind: SIDE_V2_BG_LAYER_KIND.color,
        color: color(0.125, 0.25, 0.375, 1),
        gradientRef: 0,
        imageRef: 0,
        sizeKind: 0,
      }),
    ],
    ...overrides,
  };
}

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

function gridTracksRowA() {
  return {
    axis: SIDE_V2_GRID_AXIS.columns,
    tracks: [
      trackNode({ value: 120 }),
      trackNode({
        kind: SIDE_V2_GRID_TRACK_KIND.lineNames,
        unit: 0,
        value: 0,
        nameIds: [1, 2],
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
  };
}

function gridTracksRowB() {
  return {
    axis: SIDE_V2_GRID_AXIS.both,
    tracks: [trackNode({ value: 100 })],
    columnTracks: [trackNode({ value: 100 })],
    rowTracks: [
      trackNode({
        kind: SIDE_V2_GRID_TRACK_KIND.lineNames,
        unit: 0,
        value: 0,
        nameIds: [3],
      }),
    ],
  };
}

function animationEntry(overrides = {}) {
  return {
    entryKind: SIDE_V2_ANIMATION_ENTRY_KIND.animation,
    keyframesRef: 1,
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
    ...overrides,
  };
}

function animationsRow() {
  return {
    entries: [
      animationEntry(),
      animationEntry({
        entryKind: SIDE_V2_ANIMATION_ENTRY_KIND.transition,
        keyframesRef: 0,
        propertyId: 1,
        duration: 0.3125,
        delay: 0,
        easingKind: SIDE_V2_EASING_KIND.keyword,
        easingKeyword: SIDE_V2_EASING_KEYWORD.easeInOut,
        bezierX1: 0,
        bezierY1: 0,
        bezierX2: 0,
        bezierY2: 0,
        iterationKind: 0,
        iterationCount: 0,
        direction: 0,
        fillMode: 0,
        playState: 0,
      }),
      animationEntry({
        keyframesRef: 2,
        easingKind: SIDE_V2_EASING_KIND.steps,
        easingKeyword: 0,
        bezierX1: 0,
        bezierY1: 0,
        bezierX2: 0,
        bezierY2: 0,
        stepsCount: 4,
        stepsPosition: SIDE_V2_STEPS_POSITION.jumpEnd,
        iterationKind: SIDE_V2_ITERATION_KIND.infinite,
        iterationCount: 0,
      }),
      animationEntry({
        keyframesRef: 1,
        easingKind: SIDE_V2_EASING_KIND.linearStops,
        easingKeyword: 0,
        bezierX1: 0,
        bezierY1: 0,
        bezierX2: 0,
        bezierY2: 0,
        easingStops: [0, 0, 0.5, 2, 1, 1],
      }),
    ],
  };
}

function textExtrasRow(overrides = {}) {
  return {
    hasTextStroke: true,
    textStrokeWidth: 1.5,
    textStrokeColor: color(1, 1, 1, 1),
    hasTextFillColor: false,
    textFillColor: color(0, 0, 0, 0),
    fontVariantNumericMask: SIDE_V2_FONT_VARIANT_NUMERIC_BITS.tabularNums
      | SIDE_V2_FONT_VARIANT_NUMERIC_BITS.ordinal,
    fontFamilyId: 1,
    fontStyle: SIDE_V2_FONT_STYLE.italic,
    whiteSpace: SIDE_V2_WHITE_SPACE['pre-wrap'],
    wordBreak: SIDE_V2_WORD_BREAK.breakAll,
    overflowWrap: SIDE_V2_OVERFLOW_WRAP.anywhere,
    flexBasisKind: 3,
    flexBasisValue: 30,
    flexBasisPxTerm: 4,
    ...overrides,
  };
}

function tableStylesRow(overrides = {}) {
  return {
    tableLayout: SIDE_V2_TABLE_LAYOUT.fixed,
    borderCollapse: SIDE_V2_BORDER_COLLAPSE.collapse,
    borderSpacingX: len(4, 1),
    borderSpacingY: len(1, 3),
    borderSpacingCount: 2,
    captionSide: SIDE_V2_CAPTION_SIDE.bottom,
    emptyCells: SIDE_V2_EMPTY_CELLS.hide,
    ...overrides,
  };
}

function imagesRow(overrides = {}) {
  return {
    resourceId: 1,
    intrinsicWidth: 640,
    intrinsicHeight: 480,
    objectFit: SIDE_V2_OBJECT_FIT.cover,
    [IMG_POS_X]: axisKeyword(SIDE_V2_POSITION_KEYWORD.center),
    [IMG_POS_Y]: axisLength(25, 2),
    ...overrides,
  };
}

function asv2FixtureTables() {
  const tables = createSideTables();
  tables.gradients.push(gradientRow());
  tables.gradients.push(gradientRow({
    kind: SIDE_V2_GRADIENT_KIND.radial,
    shape: SIDE_V2_GRADIENT_SHAPE.circle,
    sizeKind: 5,
    sizeX: len(80, 2),
    sizeY: len(60, 2),
    stops: [{ offset: len(10, 2), color: color(0, 0, 0, 1) }],
  }));
  tables.shadows.push(shadowRow());
  tables.shadows.push(shadowRow({ target: SIDE_V2_SHADOW_TARGET.text }));
  tables.shadows.push(shadowRow({
    target: SIDE_V2_SHADOW_TARGET.combined,
    boxLayers: 1,
    textLayers: 1,
  }));
  tables.transforms.push(transformRow());
  tables.transforms.push(transformRow({
    matrix: [2, 0, 0, 2, -5, 7.5],
    translatePercentX: 12.5,
    translatePercentY: -0.25,
    translatePercentCrossX: 0.5,
    translatePercentCrossY: -0.125,
  }));
  tables.clipShapes.push(clipPolygonRow());
  tables.clipShapes.push(clipCircleRow());
  tables.filters.push(filterRow());
  tables.backdropFilters.push({
    steps: [
      filterStep({ kind: SIDE_V2_FILTER_KIND.sepia, value: 0.5 }),
      filterStep({ kind: SIDE_V2_FILTER_KIND.blur, value: 2 }),
    ],
  });
  tables.backgroundLayers.push(backgroundLayersRow());
  tables.backgroundLayers.push({
    layers: [backgroundLayer({
      kind: SIDE_V2_BG_LAYER_KIND.image,
      gradientRef: 0,
      imageRef: 2,
      sizeKind: SIDE_V2_BG_SIZE_KIND.contain,
    })],
  });
  tables.gridTracks.push(gridTracksRowA());
  tables.gridTracks.push(gridTracksRowB());
  tables.animations.push(animationsRow());
  tables.textExtras.push(textExtrasRow());
  tables.tableStyles.push(tableStylesRow());
  tables.images.push(imagesRow());
  tables.images.push(imagesRow({
    resourceId: 2,
    intrinsicWidth: 320,
    intrinsicHeight: 200,
    objectFit: SIDE_V2_OBJECT_FIT.contain,
  }));
  return tables;
}

const FIXTURE_STRINGS = [
  'res://hero.png',
  'res://bg.jpg',
  'res://icon.svg',
  'res://shadow.png',
  'res://filter.png',
  'Inter',
  'Mono',
  'fadeIn',
  'slideUp',
  'opacity',
  'transform',
  'main',
  'sidebar',
  'content',
];

const ASV2_POOLS = {
  resources: [undefined, 'res://hero.png', 'res://bg.jpg', 'res://icon.svg', 'res://shadow.png', 'res://filter.png'],
  fontFamilies: [undefined, 'Inter', 'Mono'],
  keyframes: [undefined, 'fadeIn', 'slideUp'],
  properties: [undefined, 'opacity', 'transform'],
  gridLineNames: [undefined, 'main', 'sidebar', 'content'],
};

const FONT_BASE = 5;
const KEYFRAME_BASE = 7;
const PROPERTY_BASE = 9;
const GRID_NAME_BASE = 11;

function mapTrackStrings(track, fn) {
  track.nameIds = track.nameIds.map(fn);
  if (track.min !== null) mapTrackStrings(track.min, fn);
  if (track.max !== null) mapTrackStrings(track.max, fn);
  if (track.fitValue !== null) mapTrackStrings(track.fitValue, fn);
  for (const child of track.tracks) mapTrackStrings(child, fn);
}

function toUst1StringsTables(asv2Tables) {
  const t = createSideTables();
  for (const kind of SIDE_TABLE_KIND) t[kind] = asv2Tables[kind].map((row) => cloneSideRow(row));
  for (const row of t.filters) {
    for (const step of row.steps) step.resourceId = step.resourceId === 0 ? 0 : step.resourceId;
  }
  for (const row of t.textExtras) {
    row.fontFamilyId = row.fontFamilyId === 0 ? 0 : FONT_BASE + row.fontFamilyId;
  }
  for (const row of t.animations) {
    for (const entry of row.entries) {
      entry.keyframesRef = entry.keyframesRef === 0 ? 0 : KEYFRAME_BASE + entry.keyframesRef;
      entry.propertyId = entry.propertyId === 0 ? 0 : PROPERTY_BASE + entry.propertyId;
    }
  }
  for (const row of t.gridTracks) {
    const fn = (id) => GRID_NAME_BASE + id;
    for (const node of row.tracks) mapTrackStrings(node, fn);
    if (Array.isArray(row.columnTracks)) {
      for (const node of row.columnTracks) mapTrackStrings(node, fn);
    }
    if (Array.isArray(row.rowTracks)) {
      for (const node of row.rowTracks) mapTrackStrings(node, fn);
    }
  }
  return t;
}

function ust1FixtureDocument() {
  return {
    tables: toUst1StringsTables(asv2FixtureTables()),
    strings: FIXTURE_STRINGS.slice(),
    styleCount: 7,
  };
}

const EMPTY_TABLES = Object.freeze({
  gradients: [],
  shadows: [],
  transforms: [],
  clipShapes: [],
  filters: [],
  backdropFilters: [],
  backgroundLayers: [],
  gridTracks: [],
  animations: [],
  textExtras: [],
  tableStyles: [],
  images: [],
});

function emptyTables() {
  const out = {};
  for (const kind of SIDE_TABLE_KIND) out[kind] = [];
  return out;
}

function bytesEqual(a, b) {
  assert.equal(a.length, b.length, 'byte lengths differ');
  for (let i = 0; i < a.length; i += 1) assert.equal(a[i], b[i], `byte ${i} differs`);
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
  if (copy.length >= 60) {
    const view = new DataView(copy.buffer, copy.byteOffset, copy.byteLength);
    view.setUint32(14 * 4, fnv1a32(copy), true);
  }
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

function expectEncodeError(input, options, pattern) {
  assert.throws(
    () => encodeUst1(input, options),
    (err) => {
      assert.ok(err instanceof RangeError || err instanceof TypeError, `unexpected error class: ${err}`);
      if (pattern) assert.match(err.message, pattern);
      return true;
    },
  );
}

// ---- Constants / module hygiene ----

test('M135 UST1 constants mirror the M112 / audit-ust1 wire spec', () => {
  assert.equal(UST1_MAGIC_WORD, 0x31545355);
  assert.deepEqual([...UST1_MAGIC_BYTES], [0x55, 0x53, 0x54, 0x31]);
  assert.equal(UST1_VERSION, 1);
  assert.equal(UST1_SCHEMA_REV, 1);
  assert.equal(UST1_STYLE_SCHEMA_REV, 1);
  assert.equal(UST1_TABLE_COUNT, 12);
  assert.equal(UST1_HEADER_WORDS, 16);
  assert.equal(UST1_TABLE_DIR_OFFSET_WORDS, 16);
  assert.equal(UST1_TABLE_DIR_ENTRY_WORDS, 6);
  assert.equal(UST1_TABLE_DIR_WORDS, 72);
  assert.equal(UST1_ROWS_BASE_OFFSET_WORDS, 88);
  assert.equal(UST1_TABLE_VERSION, 1);
  assert.equal(UST1_MAX_ROWS_PER_TABLE, 1048576);
  assert.equal(UST1_MAX_CHILDREN, 4096);
  assert.equal(UST1_MAX_TRACK_DEPTH, 8);
  assert.equal(UST1_MAX_WORDS, 16 * 1024 * 1024);
  assert.equal(UST1_FLAG_CANONICAL_SORTED_ROWS, 1);
  assert.equal(UST1_FLAG_HAS_STRING_POOL, 2);
  assert.equal(UST1_KNOWN_FLAGS, 3);
  assert.equal(UST1_GRID_EXT_AUTO_FLOW, 1);
  assert.equal(UST1_GRID_EXT_PLACEMENT, 2);
  assert.equal(UST1_GRID_EXT_TEMPLATE_AREAS, 4);
  assert.equal(UST1_GRID_EXT_AREA, 8);
  assert.equal(UST1_GRID_EXT_FLAGS, 16);
  assert.equal(UST1_GRID_KNOWN_FIELD_MASK, 0x1f);
  assert.equal(UST1_GRID_CANONICAL_FIELD_MASK, 0x1f);
  assert.equal(UST1_TEXT_EXTRAS_EXT_FONT_CHAIN_ID, 1);
  assert.equal(UST1_TEXT_EXTRAS_KNOWN_FIELD_MASK, 1);
  assert.equal(UST1_TEXT_EXTRAS_CANONICAL_FIELD_MASK, 1);
  assert.equal(UST1_GRID_AUTO_FLOW_ROW, 1);
  assert.equal(UST1_GRID_AUTO_FLOW_COLUMN, 2);
  assert.equal(UST1_GRID_AUTO_FLOW_DENSE, 4);
  assert.equal(UST1_GRID_AUTO_FLOW_KNOWN, 7);
  assert.equal(UST1_GRID_FLAG_EXPLICIT, 1);
  assert.equal(UST1_GRID_FLAG_TEMPLATE_AREAS_PRESENT, 2);
  assert.equal(UST1_GRID_FLAGS_KNOWN, 3);
  assert.deepEqual([
    UST1_GRID_LINE_AUTO,
    UST1_GRID_LINE_INTEGER,
    UST1_GRID_LINE_SPAN,
    UST1_GRID_LINE_NAMED,
    UST1_GRID_LINE_SPAN_NAMED,
  ], [0, 1, 2, 3, 4]);
  assert.equal(UST1_FNV1A32_OFFSET_BASIS, 0x811c9dc5);
  assert.equal(UST1_FNV1A32_PRIME, 0x01000193);
  assert.deepEqual([...UST1_TABLE_KIND], [...SIDE_TABLE_KIND]);
});

test('M135 module is browser/wx pure (no node: imports, no host globals)', () => {
  assert.equal(/\bfrom\s+['"]node:/.test(MODULE_SRC_TEXT), false, 'must not import node: modules');
  assert.equal(MODULE_SRC_TEXT.includes('node:'), false, 'must not mention node: specifiers');
  assert.equal(/\brequire\s*\(/.test(MODULE_SRC_TEXT), false, 'must not require()');
  assert.equal(/\bprocess\b/.test(MODULE_SRC_TEXT), false, 'must not touch process');
  assert.equal(/\bBuffer\b/.test(MODULE_SRC_TEXT), false, 'must not touch Buffer');
  assert.equal(MODULE_SRC_TEXT.includes('TextEncoder'), false, 'must not use TextEncoder');
  assert.equal(MODULE_SRC_TEXT.includes('TextDecoder'), false, 'must not use TextDecoder');
  assert.equal(/\bdocument\b/.test(MODULE_SRC_TEXT), false, 'must not touch DOM document');
  assert.equal(/\bwindow\b/.test(MODULE_SRC_TEXT), false, 'must not touch window');
});

test('M135 fixture rows pass the existing ASV2 validators', () => {
  const tables = asv2FixtureTables();
  assert.deepEqual(collectSideTablesErrors(tables), []);
  for (const kind of SIDE_TABLE_KIND) {
    for (const row of tables[kind]) {
      assert.deepEqual(collectSideRowErrors(kind, row), [], `${kind} fixture row`);
    }
  }
  const ust1Doc = ust1FixtureDocument();
  assert.deepEqual(collectSideTablesErrors(ust1Doc.tables), []);
});

// ---- Empty stream semantics ----

test('M135 empty side tables encode to header + 12 empty tables and round-trip', () => {
  const bytes = encodeUst1(emptyTables());
  assert.equal(bytes.length, (UST1_HEADER_WORDS + UST1_TABLE_DIR_WORDS) * 4);
  const words = bytesToWords(bytes);
  assert.equal(words[0], UST1_MAGIC_WORD);
  assert.equal(words[1], UST1_VERSION);
  assert.equal(words[2], UST1_SCHEMA_REV);
  assert.equal(words[3], UST1_STYLE_SCHEMA_REV);
  assert.equal(words[4], 0);
  assert.equal(words[5], 88);
  assert.equal(words[6], 0);
  assert.equal(words[7], 12);
  assert.equal(words[8], 0);
  assert.equal(words[9], 0);
  assert.equal(words[10], 0);
  assert.equal(words[11], 16);
  assert.equal(words[12], 72);
  assert.equal(words[13], 0);
  assert.equal(words[15], 0);
  assert.equal(words[14], fnv1a32(bytes));
  const decoded = decodeUst1(bytes);
  assert.equal(decoded.header.totalWords, 88);
  assert.equal(decoded.header.stringCount, 0);
  assert.equal(decoded.header.flags, 0);
  assert.equal(decoded.styleCount, 0);
  assert.deepEqual(decoded.strings, []);
  for (let i = 0; i < 12; i += 1) {
    assert.deepEqual(decoded.directory[i], {
      kind: i,
      tableVersion: 1,
      fieldMaskLo: i === 7 ? 0x1f : (i === 9 ? 0x01 : 0),
      fieldMaskHi: 0,
      rowCount: 0,
      rowsOffsetWords: 88,
    });
    assert.deepEqual(decoded.tables[SIDE_TABLE_KIND[i]], []);
  }
  const canonical = encodeUst1(emptyTables(), { canonical: true });
  const cdec = decodeUst1(canonical);
  assert.equal(cdec.header.flags, UST1_FLAG_CANONICAL_SORTED_ROWS);
  assert.equal(cdec.directory[7].fieldMaskLo, UST1_GRID_CANONICAL_FIELD_MASK);
  assert.equal(cdec.directory[9].fieldMaskLo, UST1_TEXT_EXTRAS_CANONICAL_FIELD_MASK);
});

test('M135 empty stream clear semantics vs malformed/truncated', () => {
  assert.equal(decodeUst1Clearable(new Uint8Array(0)), null);
  assert.equal(decodeUst1Clearable(new ArrayBuffer(0)), null);
  assert.throws(() => decodeUst1(new Uint8Array(0)), /empty UST1 stream/);
  assert.throws(() => decodeUst1(new Uint8Array(3)), /not a multiple of 4/);
  assert.throws(() => decodeUst1(new Uint8Array(64)), /bad UST1 magic/);
  assert.throws(() => decodeUst1('not bytes'), /expected a Uint8Array or ArrayBuffer/);
  assert.throws(() => decodeUst1Clearable('not bytes'), /expected a Uint8Array or ArrayBuffer/);
  const valid = encodeUst1(emptyTables());
  assert.deepEqual(decodeUst1Clearable(valid), decodeUst1(valid));
  // 16-word header-only stream claiming totalWords=16 passes header/checksum
  // but cannot hold the 72-word directory.
  const headerOnly = mutateWords(valid.slice(0, 64), (w) => {
    w[5] = 16;
  });
  expectDecodeError(headerOnly, /truncated UST1 table directory/);
});

// ---- Full round-trip across all 12 tables ----

test('M135 encode/decode round-trips all 12 tables with deep equality and byte stability', () => {
  const doc = ust1FixtureDocument();
  const bytes = encodeUst1(doc);
  const decoded = decodeUst1(bytes);
  assert.equal(decoded.styleCount, 7);
  assert.deepEqual(decoded.strings, FIXTURE_STRINGS);
  assert.deepEqual(decoded.tables, doc.tables);
  const reencoded = encodeUst1(decoded);
  bytesEqual(reencoded, bytes);
  // uint8 view with a nonzero byteOffset decodes identically.
  const padded = new Uint8Array(bytes.length + 8);
  padded.set(bytes, 4);
  assert.deepEqual(decodeUst1(padded.subarray(4, 4 + bytes.length)), decoded);
  // every header field checks out.
  assert.equal(decoded.header.magic, UST1_MAGIC_WORD);
  assert.equal(decoded.header.version, 1);
  assert.equal(decoded.header.schemaRev, 1);
  assert.equal(decoded.header.styleSchemaRev, 1);
  assert.equal(decoded.header.flags, UST1_FLAG_HAS_STRING_POOL);
  assert.equal(decoded.header.tableCount, 12);
  assert.equal(decoded.header.stringCount, FIXTURE_STRINGS.length);
  assert.equal(decoded.header.tableDirOffsetWords, 16);
  assert.equal(decoded.header.tableDirWordCount, 72);
  assert.equal(decoded.header.checksum32, fnv1a32(bytes));
  assert.equal(decoded.header.totalWords, bytes.length / 4);
  for (let i = 0; i < 12; i += 1) {
    assert.equal(decoded.directory[i].kind, i);
    assert.equal(decoded.directory[i].tableVersion, 1);
    assert.equal(decoded.directory[i].fieldMaskHi, 0);
    const expectedMask = i === 7 ? 0x1f : (i === 9 ? 0x01 : 0);
    assert.equal(decoded.directory[i].fieldMaskLo, expectedMask);
    assert.equal(decoded.directory[i].rowCount, doc.tables[SIDE_TABLE_KIND[i]].length);
  }
});

test('M135 encoding is deterministic for identical inputs and accepts decoded documents', () => {
  const a = encodeUst1(ust1FixtureDocument());
  const b = encodeUst1(ust1FixtureDocument());
  bytesEqual(a, b);
  const decoded = decodeUst1(a);
  bytesEqual(encodeUst1(decoded), a);
  assert.deepEqual(decodeUst1(encodeUst1(EMPTY_TABLES, { strings: [] })).tables, emptyTables());
  const docFormOptions = decodeUst1(encodeUst1({ tables: emptyTables() }, { strings: ['x'], styleCount: 4 }));
  assert.deepEqual(docFormOptions.strings, ['x']);
  assert.equal(docFormOptions.styleCount, 4);
  assert.equal(docFormOptions.header.styleCount, 4);
  assert.throws(() => encodeUst1(EMPTY_TABLES, { canonical: 'yes' }), /options\.canonical must be a boolean/);
  assert.throws(() => encodeUst1(EMPTY_TABLES, 5), /options must be a plain object/);
});

test('M135 non-canonical encoding preserves row order and pool order', () => {
  const doc = ust1FixtureDocument();
  const reversed = {
    tables: { ...doc.tables },
    strings: doc.strings.slice().reverse(),
    styleCount: doc.styleCount,
  };
  for (const kind of SIDE_TABLE_KIND) reversed.tables[kind] = doc.tables[kind].slice().reverse();
  const a = encodeUst1(doc);
  const b = encodeUst1(reversed);
  const da = decodeUst1(a);
  const db = decodeUst1(b);
  assert.deepEqual(da.strings, FIXTURE_STRINGS);
  assert.deepEqual(db.strings, FIXTURE_STRINGS.slice().reverse());
  for (const kind of SIDE_TABLE_KIND) {
    assert.deepEqual(db.tables[kind], da.tables[kind].slice().reverse());
  }
});

test('M135 canonical encoding is insertion-order independent and sorts strings by UTF-8 bytes', () => {
  const doc = ust1FixtureDocument();
  const reordered = {
    tables: { ...doc.tables },
    strings: doc.strings.slice(),
    styleCount: doc.styleCount,
  };
  // Reverse rows of tables whose row ids are not referenced by other rows;
  // referenced target tables keep their ids so the logical document is equal.
  for (const kind of SIDE_TABLE_KIND) {
    if (kind === 'gradients' || kind === 'images' || kind === 'shadows') continue;
    reordered.tables[kind] = doc.tables[kind].slice().reverse();
  }
  const c1 = encodeUst1(doc, { canonical: true });
  const c2 = encodeUst1(reordered, { canonical: true });
  bytesEqual(c1, c2);
  // Reordering the string pool alone canonicalizes to identical bytes too.
  const poolOrderA = { tables: { ...emptyTables(), transforms: [transformRow()] }, strings: ['zz', 'aa', 'mm'] };
  const poolOrderB = { tables: { ...emptyTables(), transforms: [transformRow()] }, strings: ['mm', 'zz', 'aa'] };
  const pa = encodeUst1(poolOrderA, { canonical: true });
  const pb = encodeUst1(poolOrderB, { canonical: true });
  bytesEqual(pa, pb);
  assert.deepEqual(decodeUst1(pa).strings, ['aa', 'mm', 'zz']);
  const decoded = decodeUst1(c1);
  assert.equal(decoded.header.flags, UST1_FLAG_CANONICAL_SORTED_ROWS | UST1_FLAG_HAS_STRING_POOL);
  for (let i = 0; i < 12; i += 1) {
    const expected = i === 7 ? 0x1f : (i === 9 ? 0x01 : 0);
    assert.equal(decoded.directory[i].fieldMaskLo, expected);
  }
  for (let i = 1; i < decoded.strings.length; i += 1) {
    assert.ok(Buffer.compare(Buffer.from(decoded.strings[i - 1]), Buffer.from(decoded.strings[i])) < 0);
  }
  // UTF-8 byte ordering differs from JS UTF-16 code-unit order:
  // U+E000 (EE 80 80) sorts before U+1F600 (F0 9F 98 80), while JS string
  // ordering puts the surrogate-pair emoji first.
  const utf8OrderDoc = {
    tables: { ...emptyTables(), images: [imagesRow({ resourceId: 1 })] },
    strings: ['\u{1F600}', '\uE000'],
  };
  const utf8Bytes = encodeUst1(utf8OrderDoc, { canonical: true });
  assert.deepEqual(decodeUst1(utf8Bytes).strings, ['\uE000', '\u{1F600}']);
  assert.ok('\u{1F600}' < '\uE000', 'JS default order really is different');
});

test('M135 canonical encoding dedups rows and remaps cross-table and string references', () => {
  const tables = emptyTables();
  const grad = gradientRow();
  tables.gradients.push(cloneSideRow(grad), cloneSideRow(grad), gradientRow({
    kind: SIDE_V2_GRADIENT_KIND.radial,
    shape: SIDE_V2_GRADIENT_SHAPE.circle,
    sizeKind: 5,
    sizeX: len(80, 2),
    sizeY: len(60, 2),
    stops: [{ offset: len(10, 2), color: color(0, 0, 0, 1) }],
  }));
  tables.shadows.push(shadowRow(), shadowRow({ target: SIDE_V2_SHADOW_TARGET.text }), shadowRow({ target: SIDE_V2_SHADOW_TARGET.text }));
  tables.images.push(imagesRow({ resourceId: 1 }), imagesRow({ resourceId: 1 }));
  tables.backgroundLayers.push({
    layers: [
      backgroundLayer({ kind: SIDE_V2_BG_LAYER_KIND.gradient, gradientRef: 1, imageRef: 0 }),
      backgroundLayer({ kind: SIDE_V2_BG_LAYER_KIND.image, gradientRef: 0, imageRef: 2 }),
    ],
  });
  tables.filters.push(filterRow({
    steps: [
      filterStep({ kind: SIDE_V2_FILTER_KIND.dropShadow, value: 0, shadowRef: 3, blur: 2 }),
    ],
  }));
  const strings = ['b', 'a', 'a'];
  const bytes = encodeUst1({ tables, strings }, { canonical: true });
  const decoded = decodeUst1(bytes);
  assert.deepEqual(decoded.strings, ['a', 'b']);
  assert.equal(decoded.tables.gradients.length, 2);
  const gradientRows = decoded.tables.gradients;
  const layers = decoded.tables.backgroundLayers[0].layers;
  assert.ok(layers[0].gradientRef >= 1 && layers[0].gradientRef <= gradientRows.length);
  const target = gradientRows[layers[0].gradientRef - 1];
  assert.equal(target.kind, SIDE_V2_GRADIENT_KIND.linear, 'gradientRef must follow the deduped/sorted gradient rows');
  assert.equal(layers[1].imageRef, 1);
  assert.equal(decoded.tables.images.length, 1);
  assert.equal(decoded.tables.images[0].resourceId, 2);
  assert.equal(decoded.tables.shadows.length, 2);
  const shadowStep = decoded.tables.filters[0].steps[0];
  assert.equal(shadowStep.shadowRef, 2);
  assert.equal(decoded.tables.shadows[shadowStep.shadowRef - 1].target, SIDE_V2_SHADOW_TARGET.text);
  // refs to the deduped duplicate rows resolve to the same kept row
  const t2 = emptyTables();
  t2.gradients.push(cloneSideRow(grad), cloneSideRow(grad));
  t2.backgroundLayers.push({ layers: [backgroundLayer({ gradientRef: 1, imageRef: 0 }), backgroundLayer({ kind: SIDE_V2_BG_LAYER_KIND.color, gradientRef: 0, imageRef: 0 })] });
  const d2 = decodeUst1(encodeUst1({ tables: t2 }, { canonical: true }));
  assert.equal(d2.tables.backgroundLayers[0].layers[0].gradientRef, 1);
  assert.equal(d2.tables.backgroundLayers[0].layers[1].gradientRef, 0);
});

// ---- UTF-8 and -0 handling ----

test('M135 string pool round-trips multibyte UTF-8 (CJK, 4-byte emoji) and allows an empty string', () => {
  const tables = emptyTables();
  tables.images.push(imagesRow({ resourceId: 1 }));
  tables.textExtras.push(textExtrasRow({ fontFamilyId: 2 }));
  const strings = ['', '图片/背景.png', '字体😀', '😀'];
  const bytes = encodeUst1({ tables, strings });
  const decoded = decodeUst1(bytes);
  assert.deepEqual(decoded.strings, strings);
  assert.equal(getUst1String(decoded, 1), '');
  assert.equal(getUst1String(decoded, 2), '图片/背景.png');
  assert.equal(getUst1String(decoded, 3), '字体😀');
  assert.equal(getUst1String(decoded, 4), '😀');
  const poolOffset = decoded.header.stringPoolOffsetWords;
  const totalBytes = strings.reduce((sum, s) => sum + Buffer.byteLength(s, 'utf8'), 0);
  assert.equal(decoded.header.stringPoolWordCount, 5 + Math.ceil(totalBytes / 4));
  assert.ok(poolOffset > 88);
  const canonical = decodeUst1(encodeUst1({ tables, strings }, { canonical: true }));
  const expectedSorted = [...strings].sort((a, b) => Buffer.compare(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8')));
  assert.deepEqual(canonical.strings, expectedSorted);
  bytesEqual(encodeUst1(canonical, { canonical: true }), encodeUst1({ tables, strings }, { canonical: true }));
});

test('M135 loner surrogate strings are rejected on encode', () => {
  for (const bad of ['\uD800', 'x\uDC00y', '\uDBFF\u0041']) {
    assert.throws(() => encodeUst1({ tables: emptyTables(), strings: [bad] }), /lone UTF-16 surrogate/);
  }
});

test('M135 -0 f32 normalization: encode normalizes, non-canonical decode normalizes, canonical rejects -0 bits', () => {
  const tables = emptyTables();
  tables.transforms.push(transformRow({ matrix: [-0, -0, 0, 1, 2, 3] }));
  const negZero = encodeUst1({ tables });
  const posTables = emptyTables();
  posTables.transforms.push(transformRow({ matrix: [0, 0, 0, 1, 2, 3] }));
  const posZero = encodeUst1({ tables: posTables });
  bytesEqual(negZero, posZero);
  const decoded = decodeUst1(negZero);
  assert.equal(decoded.tables.transforms[0].matrix[0], 0);
  assert.equal(Object.is(decoded.tables.transforms[0].matrix[0], -0), false);
  // Patch a real f32 word to 0x80000000 (-0 bits).
  const transformsOffset = bytesToWords(negZero)[16 + 2 * 6 + 5];
  const patched = mutateWords(negZero, (w) => {
    w[transformsOffset] = 0x80000000;
  });
  const ok = decodeUst1(patched);
  assert.equal(Object.is(ok.tables.transforms[0].matrix[0], -0), false);
  // Same -0 bit pattern in a canonical stream is rejected.
  const canonical = encodeUst1({ tables: posTables }, { canonical: true });
  const cwords = bytesToWords(canonical);
  const cOffset = cwords[16 + 2 * 6 + 5];
  const cPatched = mutateWords(canonical, (w) => {
    w[cOffset] = 0x80000000;
  });
  expectDecodeError(cPatched, /negative zero f32 in canonical stream/);
});

// ---- UST1 extension fields: gridTracks ----

function gridBaseRow(overrides = {}) {
  return { axis: SIDE_V2_GRID_AXIS.columns, tracks: [trackNode()], ...overrides };
}

test('M135 gridTracks extension fields round-trip with explicit flags semantics', () => {
  const tables = emptyTables();
  const extRow = gridBaseRow({
    tracks: [trackNode({ kind: SIDE_V2_GRID_TRACK_KIND.lineNames, unit: 0, value: 0, nameIds: [1] })],
    autoFlow: UST1_GRID_AUTO_FLOW_ROW | UST1_GRID_AUTO_FLOW_DENSE,
    columnStart: { kind: UST1_GRID_LINE_INTEGER, value: 2, name: 0 },
    columnEnd: { kind: UST1_GRID_LINE_SPAN, value: 3, name: 0 },
    rowStart: { kind: UST1_GRID_LINE_NAMED, value: 1, name: 1 },
    rowEnd: { kind: UST1_GRID_LINE_SPAN_NAMED, value: 2, name: 2 },
    templateAreas: 3,
    area: 2,
  });
  tables.gridTracks.push(extRow);
  const strings = ['main', 'area-a', 'template-rows'];
  const bytes = encodeUst1({ tables, strings });
  const decoded = decodeUst1(bytes);
  const row = decoded.tables.gridTracks[0];
  assert.equal(decoded.directory[7].fieldMaskLo, 0x1f);
  assert.equal(row.autoFlow, 5);
  assert.deepEqual(row.columnStart, { kind: 1, value: 2, name: 0 });
  assert.deepEqual(row.columnEnd, { kind: 2, value: 3, name: 0 });
  assert.deepEqual(row.rowStart, { kind: 3, value: 1, name: 1 });
  assert.deepEqual(row.rowEnd, { kind: 4, value: 2, name: 2 });
  assert.equal(row.templateAreas, 3);
  assert.equal(row.area, 2);
  assert.equal(row.flags, UST1_GRID_FLAG_EXPLICIT | UST1_GRID_FLAG_TEMPLATE_AREAS_PRESENT);
  assert.equal(decoded.directory[7].fieldMaskLo, UST1_GRID_CANONICAL_FIELD_MASK);
  bytesEqual(encodeUst1(decoded), bytes);
  // canonical string remap follows the extension StringIds too
  const canonical = decodeUst1(encodeUst1({ tables, strings }, { canonical: true }));
  assert.deepEqual(canonical.strings, ['area-a', 'main', 'template-rows']);
  const crow = canonical.tables.gridTracks[0];
  assert.equal(crow.tracks[0].nameIds[0], 2);
  assert.equal(crow.rowStart.name, 2);
  assert.equal(crow.rowEnd.name, 1);
  assert.equal(crow.templateAreas, 3);
  assert.equal(crow.area, 1);
  assert.equal(crow.flags, 3);
});

test('M135 gridTracks absent vs explicit-empty flags are preserved', () => {
  // 1. No extension keys -> decoded row keeps the plain base shape.
  {
    const tables = emptyTables();
    tables.gridTracks.push(gridBaseRow());
    const decoded = decodeUst1(encodeUst1({ tables }));
    const row = decoded.tables.gridTracks[0];
    assert.deepEqual(Object.keys(row).sort(), ['axis', 'tracks']);
    assert.equal('flags' in row, false);
    assert.equal('autoFlow' in row, false);
  }
  // 2. explicit=1 with all-default payload -> explicit empty grid data.
  {
    const tables = emptyTables();
    tables.gridTracks.push(gridBaseRow({ flags: UST1_GRID_FLAG_EXPLICIT }));
    const bytes = encodeUst1({ tables });
    const decoded = decodeUst1(bytes);
    const row = decoded.tables.gridTracks[0];
    assert.equal(row.flags, UST1_GRID_FLAG_EXPLICIT);
    assert.equal(row.autoFlow, 0);
    assert.deepEqual(row.columnStart, { kind: 0, value: 0, name: 0 });
    assert.deepEqual(row.columnEnd, { kind: 0, value: 0, name: 0 });
    assert.deepEqual(row.rowStart, { kind: 0, value: 0, name: 0 });
    assert.deepEqual(row.rowEnd, { kind: 0, value: 0, name: 0 });
    assert.equal(row.templateAreas, 0);
    assert.equal(row.area, 0);
    bytesEqual(encodeUst1(decoded), bytes);
  }
  // 3. templateAreas: 0 explicitly present -> templateAreasPresent + explicit.
  {
    const tables = emptyTables();
    tables.gridTracks.push(gridBaseRow({ templateAreas: 0 }));
    const decoded = decodeUst1(encodeUst1({ tables }));
    const row = decoded.tables.gridTracks[0];
    assert.equal(row.templateAreas, 0);
    assert.equal(row.flags, UST1_GRID_FLAG_EXPLICIT | UST1_GRID_FLAG_TEMPLATE_AREAS_PRESENT);
  }
  // 4. autoFlow only -> explicit set automatically, present bit clear.
  {
    const tables = emptyTables();
    tables.gridTracks.push(gridBaseRow({ autoFlow: UST1_GRID_AUTO_FLOW_COLUMN }));
    const decoded = decodeUst1(encodeUst1({ tables }));
    const row = decoded.tables.gridTracks[0];
    assert.equal(row.autoFlow, UST1_GRID_AUTO_FLOW_COLUMN);
    assert.equal(row.flags, UST1_GRID_FLAG_EXPLICIT);
  }
  // 5. Valid autoFlow combinations round-trip.
  for (const value of [
    UST1_GRID_AUTO_FLOW_ROW,
    UST1_GRID_AUTO_FLOW_COLUMN,
    UST1_GRID_AUTO_FLOW_ROW | UST1_GRID_AUTO_FLOW_DENSE,
    UST1_GRID_AUTO_FLOW_COLUMN | UST1_GRID_AUTO_FLOW_DENSE,
  ]) {
    const tables = emptyTables();
    tables.gridTracks.push(gridBaseRow({ autoFlow: value }));
    const decoded = decodeUst1(encodeUst1({ tables }));
    assert.equal(decoded.tables.gridTracks[0].autoFlow, value);
  }
});

test('M135 gridTracks extension validation rejects hostile payloads fail-closed', () => {
  const cases = [
    [{ autoFlow: 3 }, /gridTracks\.autoFlow/],
    [{ autoFlow: 7 }, /gridTracks\.autoFlow/],
    [{ autoFlow: 8 }, /gridTracks\.autoFlow/],
    [{ columnStart: { kind: 0, value: 1, name: 0 } }, /gridTracks\.columnStart/],
    [{ columnStart: { kind: 9, value: 0, name: 0 } }, /gridTracks\.columnStart/],
    [{ columnEnd: { kind: 2, value: 0, name: 0 } }, /gridTracks\.columnEnd/],
    [{ rowStart: { kind: 3, value: 1, name: 0 } }, /gridTracks\.rowStart/],
    [{ rowEnd: { kind: 4, value: 0, name: 0 } }, /gridTracks\.rowEnd/],
    [{ rowStart: { kind: 1, value: 1, name: 1 } }, /gridTracks\.rowStart/],
    [{ flags: 4 }, /gridTracks\.flags/],
    [{ flags: 1, templateAreas: 1 }, /gridTracks\.templateAreas/],
    [{ autoFlow: 1, flags: 0 }, /gridTracks\.flags/],
    [{ flags: 2 }, /gridTracks\.flags/],
    [{ area: 1, flags: 0 }, /gridTracks\.flags/],
  ];
  for (const [ext, pattern] of cases) {
    const tables = emptyTables();
    tables.gridTracks.push(gridBaseRow(ext));
    expectEncodeError({ tables, strings: ['s'] }, undefined, pattern);
  }
  // Out-of-range StringId in a named line / templateAreas / area.
  {
    const tables = emptyTables();
    tables.gridTracks.push(gridBaseRow({
      rowStart: { kind: 3, value: 1, name: 2 },
      flags: 1,
    }));
    expectEncodeError({ tables, strings: ['only-one'] }, undefined, /rowStart/);
  }
  {
    const tables = emptyTables();
    tables.gridTracks.push(gridBaseRow({
      rowStart: { kind: 3, value: 1, name: 1 },
      flags: 1,
    }));
    expectEncodeError({ tables, strings: [] }, undefined, /rowStart/);
  }
  {
    const tables = emptyTables();
    tables.gridTracks.push(gridBaseRow({ templateAreas: 2, flags: 3 }));
    expectEncodeError({ tables, strings: ['only-one'] }, undefined, /templateAreas/);
  }
  {
    const tables = emptyTables();
    tables.gridTracks.push(gridBaseRow({ area: 2, flags: 1 }));
    expectEncodeError({ tables, strings: ['only-one'] }, undefined, /gridTracks\.area/);
  }
  // Unknown fields on the row / line object.
  {
    const tables = emptyTables();
    tables.gridTracks.push(gridBaseRow({ bogusExt: 1 }));
    expectEncodeError({ tables }, undefined, /unknown field/);
  }
  {
    const tables = emptyTables();
    tables.gridTracks.push(gridBaseRow({ rowStart: { kind: 0, value: 0, name: 0, extra: 1 } }));
    expectEncodeError({ tables }, undefined, /unknown field/);
  }
});

// ---- UST1 extension fields: textExtras.fontChainId ----

test('M135 textExtras fontChainId extension round-trips and absent stays zero', () => {
  {
    const tables = emptyTables();
    tables.textExtras.push(textExtrasRow({ fontFamilyId: 1, fontChainId: 42 }));
    const bytes = encodeUst1({ tables, strings: ['Inter'] });
    const decoded = decodeUst1(bytes);
    assert.equal(decoded.directory[9].fieldMaskLo, 0x01);
    assert.equal(decoded.tables.textExtras[0].fontChainId, 42);
    assert.equal(decoded.tables.textExtras[0].fontFamilyId, 1);
    bytesEqual(encodeUst1(decoded), bytes);
    const canonical = decodeUst1(encodeUst1({ tables, strings: ['Inter'] }, { canonical: true }));
    assert.equal(canonical.tables.textExtras[0].fontChainId, 42);
    assert.equal(canonical.directory[9].fieldMaskLo, 0x01);
  }
  {
    const tables = emptyTables();
    tables.textExtras.push(textExtrasRow({ fontFamilyId: 0 }));
    const bytes = encodeUst1({ tables });
    const decoded = decodeUst1(bytes);
    assert.equal(decoded.directory[9].fieldMaskLo, 0x01);
    assert.equal('fontChainId' in decoded.tables.textExtras[0], false);
    assert.equal('flexBasisKind' in decoded.tables.textExtras[0], true);
    // explicit 0 is indistinguishable from absent on the semantic decode
    const tablesZero = emptyTables();
    tablesZero.textExtras.push(textExtrasRow({ fontFamilyId: 0, fontChainId: 0 }));
    bytesEqual(encodeUst1({ tables: tablesZero }), bytes);
  }
  {
    const tables = emptyTables();
    tables.textExtras.push(textExtrasRow({ fontFamilyId: 0, fontChainId: -1 }));
    expectEncodeError({ tables }, undefined, /fontChainId must be a u32/);
  }
  {
    const tables = emptyTables();
    tables.textExtras.push(textExtrasRow({ fontFamilyId: 0, fontChainId: 1.5 }));
    expectEncodeError({ tables }, undefined, /fontChainId must be a u32/);
  }
});

// ---- Subset field masks (non-canonical compatibility) ----

function splitWords(bytes) {
  return bytesToWords(bytes);
}

test('M135 non-canonical streams accept subset table field masks; canonical streams require canonical masks', () => {
  const doc = { tables: emptyTables(), strings: [] };
  doc.tables.gridTracks.push(gridBaseRow());
  doc.tables.textExtras.push(textExtrasRow({ fontFamilyId: 0 }));
  const fullBytes = encodeUst1(doc);
  const words = splitWords(fullBytes);
  const gridOffset = words[16 + 7 * 6 + 5];
  const textOffset = words[16 + 9 * 6 + 5];
  const gridExtWords = 16; // full grid mask 0x1f: 1 + 12 + 1 + 1 + 1
  const gridBase = words.slice(gridOffset, textOffset - gridExtWords);
  const textBase = words.slice(textOffset, words.length - 1);
  assert.equal(words.length - textOffset, 21);
  const newDir = words.slice(16, 88).slice();
  newDir[7 * 6 + 2] = 0; // gridTracks fieldMaskLo = 0
  newDir[9 * 6 + 2] = 0; // textExtras fieldMaskLo = 0
  const rows = gridBase.concat(textBase);
  const total = 88 + rows.length;
  const rebuilt = new Array(total);
  for (let i = 0; i < 16; i += 1) rebuilt[i] = words[i];
  rebuilt[4] = 0;
  rebuilt[5] = total;
  rebuilt[8] = 0;
  rebuilt[9] = 0;
  rebuilt[10] = 0;
  rebuilt[14] = 0;
  let pos = 16;
  let cursor = 88;
  for (let k = 0; k < 12; k += 1) {
    const entry = newDir.slice(k * 6, k * 6 + 6);
    entry[5] = cursor;
    if (k === 7) cursor += gridBase.length;
    else if (k === 9) cursor += textBase.length;
    for (const w of entry) rebuilt[pos++] = w;
  }
  for (const w of rows) rebuilt[pos++] = w;
  const subsetBytes = withChecksum(wordsToBytes(rebuilt));
  const decoded = decodeUst1(subsetBytes);
  assert.equal(decoded.directory[7].fieldMaskLo, 0);
  assert.equal(decoded.directory[9].fieldMaskLo, 0);
  assert.deepEqual(decoded.tables.gridTracks[0], decodeUst1(fullBytes).tables.gridTracks[0]);
  const textRow = decoded.tables.textExtras[0];
  assert.equal('fontChainId' in textRow, false);
  // Same subset stream with the canonical flag set is rejected.
  const canonicalFlagged = mutateWords(subsetBytes, (w) => {
    w[4] |= UST1_FLAG_CANONICAL_SORTED_ROWS;
  });
  expectDecodeError(canonicalFlagged, /field mask .* is not canonical/);
});

// ---- Strict validation / encode negatives ----

function rowDoc(kind, row, strings) {
  const tables = emptyTables();
  tables[kind].push(row);
  return { tables, strings: strings || [] };
}

function withExtraTables(doc, extra) {
  for (const [kind, rows] of Object.entries(extra)) {
    doc.tables[kind] = rows;
  }
  return doc;
}

test('M135 encode rejects malformed structural inputs and row shapes', () => {
  assert.throws(() => encodeUst1(null), /input must be a plain object/);
  assert.throws(() => encodeUst1([]), /input must be a plain object/);
  const missing = emptyTables();
  delete missing.images;
  assert.throws(() => encodeUst1(missing), /tables\.images is required/);
  const unknownTable = { ...emptyTables(), bogus: [] };
  assert.throws(() => encodeUst1(unknownTable), /unknown field/);
  assert.throws(() => encodeUst1({ ...emptyTables(), images: {} }), /tables\.images must be an array/);
  assert.throws(() => encodeUst1(rowDoc('gradients', 'row')), /must be a plain object/);
  assert.throws(() => encodeUst1(rowDoc('gradients', { ...gradientRow(), extra: 1 })), /unknown field/);
  const noAngle = gradientRow();
  delete noAngle.angle;
  assert.throws(() => encodeUst1(rowDoc('gradients', noAngle)), /angle is required/);
  assert.throws(() => encodeUst1(rowDoc('gradients', { ...gradientRow(), kind: '1' })), /must be a u32 integer/);
  assert.throws(() => encodeUst1(rowDoc('tableStyles', { ...tableStylesRow(), borderSpacingCount: -1 })), /must be a u32 integer/);
  assert.throws(() => encodeUst1({ tables: emptyTables(), strings: 'nope' }), /strings must be an array/);
  assert.throws(() => encodeUst1({ tables: emptyTables(), strings: [1] }), /strings\[0\] must be a string/);
  assert.throws(() => encodeUst1({ tables: emptyTables(), styleCount: -1 }), /styleCount must be a u32/);
  assert.throws(() => encodeUst1({ tables: emptyTables(), styleCount: 1.5 }), /styleCount must be a u32/);
  assert.throws(() => encodeUst1(rowDoc('textExtras', { ...textExtrasRow(), hasTextStroke: 1 })), /must be a boolean/);
  assert.throws(() => encodeUst1(rowDoc('textExtras', { ...textExtrasRow(), textStrokeColor: [1, 1, 1] })), /exactly 4 color channels/);
  assert.throws(() => encodeUst1(rowDoc('transforms', { ...transformRow(), matrix: [1, 2] })), /matrix must have 6/);
  assert.throws(() => encodeUst1(rowDoc('gradients', { ...gradientRow(), angle: { value: NaN, unit: 1 } })), /must be a finite number/);
  assert.throws(() => encodeUst1(rowDoc('gradients', { ...gradientRow(), angle: { value: 1e40, unit: 1 } })), /overflows f32/);
});

test('M135 encode validation: gradients/shadows/transforms/clipShapes', () => {
  const cases = [
    ['gradients', gradientRow({ kind: 0 }), /gradients\.kind/],
    ['gradients', gradientRow({ stops: [] }), /gradients\.stops/],
    ['gradients', gradientRow({ angle: len(1, 5) }), /gradients\.angle/],
    ['gradients', gradientRow({ angle: { value: 1, unit: 1, pxTerm: 1 } }), /gradients\.angle/],
    ['gradients', gradientRow({ center: { x: len(1, 0), y: len(0, 0) } }), /gradients\.centerX/],
    ['gradients', gradientRow({ stops: [{ offset: len(0, 2), color: [2, 0, 0, 1] }] }), /color/],
    ['shadows', shadowRow({ target: 0 }), /shadows\.target/],
    ['shadows', shadowRow({ layers: [] }), /shadows\.layers/],
    ['shadows', shadowRow({ layers: [{ offsetX: 0, offsetY: 0, blur: -1, spread: 0, color: [0, 0, 0, 1], inset: false }] }), /shadows\.blur/],
    ['shadows', shadowRow({ target: SIDE_V2_SHADOW_TARGET.combined, boxLayers: 1, textLayers: 1, layers: [shadowRow().layers[0]] }), /shadows\.boxLayers/],
    ['shadows', shadowRow({ target: SIDE_V2_SHADOW_TARGET.combined, boxLayers: 0, textLayers: 0 }), /shadows\.boxLayers/],
    ['shadows', shadowRow({ boxLayers: 1 }), /shadows\.boxLayers/],
    ['shadows', shadowRow({ layers: [{ offsetX: 0, offsetY: 0, blur: 0, spread: 0, color: [0, 0, 0, 1], inset: 1 }] }), /must be a boolean/],
    ['transforms', transformRow({ matrix: [1, 2] }), /matrix must have 6/],
    ['transforms', transformRow({ originZ: len(1, 0) }), /transforms\.originZ/],
    ['transforms', transformRow({ translatePercentX: Infinity }), /finite number/],
    ['clipShapes', clipPolygonRow({ points: clipPolygonRow().points.slice(0, 2) }), /clipShapes\.points/],
    ['clipShapes', clipCircleRow({ points: clipPolygonRow().points.slice(0, 1) }), /clipShapes\.points/],
    ['clipShapes', clipPolygonRow({ roundHorizontal: [len(1, 1), len(1, 1), len(1, 1)] }), /clipShapes\.roundHorizontal/],
    ['clipShapes', clipPolygonRow({ roundHorizontal: [len(-1, 1), len(1, 1), len(1, 1), len(1, 1)] }), /clipShapes\.roundHorizontal/],
    ['clipShapes', clipCircleRow({ radius: { kind: 3, keyword: 0, unit: 0, value: 0 } }), /clipShapes\.radius/],
    ['clipShapes', clipCircleRow({ radius: radiusLength(-1, 1) }), /clipShapes\.radius/],
    ['clipShapes', clipCircleRow({ radius: { kind: 2, keyword: 1, unit: 1, value: 0 } }), /clipShapes\.radius/],
    ['clipShapes', clipPolygonRow({ refBoxW: 0 }), /clipShapes\.refBox/],
    ['clipShapes', clipPolygonRow({ points: [{ x: len(1, 0), y: len(0, 1) }, { x: len(0, 1), y: len(0, 1) }, { x: len(0, 1), y: len(0, 1) }] }), /clipShapes\.point\.x/],
  ];
  for (const [kind, row, pattern] of cases) {
    expectEncodeError(rowDoc(kind, row), undefined, pattern);
  }
});

test('M135 encode validation: filters/backgroundLayers/gridTracks/animations', () => {
  const filterCases = [
    ['filters', filterRow({ steps: [] }), /filters\.steps/],
    ['filters', filterRow({ steps: [filterStep({ kind: SIDE_V2_FILTER_KIND.url, resourceId: 0 })] }), /filters\.resourceId/],
    ['filters', filterRow({ steps: [filterStep({ kind: SIDE_V2_FILTER_KIND.url, resourceId: 2 })] }), /filters\.resourceId/],
    ['filters', filterRow({ steps: [filterStep({ kind: SIDE_V2_FILTER_KIND.dropShadow, value: 0, resourceId: 1, blur: 0 })] }), /filters\.resourceId/],
    ['filters', filterRow({ steps: [filterStep({ kind: SIDE_V2_FILTER_KIND.dropShadow, value: 0, blur: -1 })] }), /filters\.blur/],
    ['filters', filterRow({ steps: [filterStep({ kind: SIDE_V2_FILTER_KIND.blur, value: -1 })] }), /filters\.value/],
    ['filters', filterRow({ steps: [filterStep({ kind: SIDE_V2_FILTER_KIND.opacity, value: 1.5 })] }), /filters\.value/],
    ['backdropFilters', { steps: [] }, /filters\.steps/],
  ];
  for (const [kind, row, pattern] of filterCases) {
    expectEncodeError(rowDoc(kind, row, ['s']), undefined, pattern);
  }

  expectEncodeError(rowDoc('backgroundLayers', { layers: [] }), undefined, /backgroundLayers\.layers/);
  expectEncodeError(rowDoc('backgroundLayers', backgroundLayersRow({
    layers: [backgroundLayer({ gradientRef: 0 })],
  })), undefined, /gradientRef/);
  expectEncodeError(withExtraTables(rowDoc('backgroundLayers', backgroundLayersRow({
    layers: [backgroundLayer({ kind: SIDE_V2_BG_LAYER_KIND.gradient, gradientRef: 1, imageRef: 1 })],
  })), { gradients: [gradientRow()], images: [imagesRow()] }), undefined, /gradientRef/);
  expectEncodeError(rowDoc('backgroundLayers', backgroundLayersRow({
    layers: [backgroundLayer({ kind: SIDE_V2_BG_LAYER_KIND.image, gradientRef: 0, imageRef: 0 })],
  })), undefined, /imageRef/);
  expectEncodeError(withExtraTables(rowDoc('backgroundLayers', backgroundLayersRow({
    layers: [backgroundLayer({ kind: SIDE_V2_BG_LAYER_KIND.color, gradientRef: 1, imageRef: 0 })],
  })), { gradients: [gradientRow()] }), undefined, /refs/);
  expectEncodeError(rowDoc('backgroundLayers', backgroundLayersRow({
    layers: [backgroundLayer({ kind: SIDE_V2_BG_LAYER_KIND.color, gradientRef: 0, imageRef: 0, sizeKind: SIDE_V2_BG_SIZE_KIND.cover, sizeX: len(10, 1) })],
  })), undefined, /backgroundLayers\.size/);
  expectEncodeError(rowDoc('backgroundLayers', backgroundLayersRow({
    layers: [backgroundLayer({ kind: SIDE_V2_BG_LAYER_KIND.color, gradientRef: 0, imageRef: 0, positionX: { kind: 4, keyword: 0, unit: 0, value: 0 } })],
  })), undefined, /positionX/);

  expectEncodeError(rowDoc('gridTracks', gridBaseRow({ tracks: [] })), undefined, /gridTracks\.tracks/);
  expectEncodeError(rowDoc('gridTracks', gridBaseRow({ axis: 0 })), undefined, /gridTracks\.axis/);
  expectEncodeError(rowDoc('gridTracks', { axis: SIDE_V2_GRID_AXIS.both, tracks: [trackNode()], columnTracks: [], rowTracks: [] }), undefined, /gridTracks\.columnTracks/);
  expectEncodeError(rowDoc('gridTracks', { axis: SIDE_V2_GRID_AXIS.both, tracks: [], columnTracks: [trackNode()], rowTracks: [trackNode()] }), undefined, /gridTracks\.tracks/);
  expectEncodeError(rowDoc('gridTracks', gridBaseRow({ tracks: [trackNode({ kind: 0 })] })), undefined, /invalid enum code 0/);
  expectEncodeError(rowDoc('gridTracks', gridBaseRow({ tracks: [trackNode({ unit: 0 })] })), undefined, /gridTracks\.tracks/);
  expectEncodeError(rowDoc('gridTracks', gridBaseRow({ tracks: [trackNode({ value: -1 })] })), undefined, /gridTracks\.tracks/);
  expectEncodeError(rowDoc('gridTracks', gridBaseRow({ tracks: [trackNode({ kind: SIDE_V2_GRID_TRACK_KIND.fr, unit: 1, value: 1 })] })), undefined, /gridTracks\.tracks/);
  expectEncodeError(rowDoc('gridTracks', gridBaseRow({ tracks: [trackNode({ kind: SIDE_V2_GRID_TRACK_KIND.repeat, unit: 0, value: 0 })] })), undefined, /gridTracks\.tracks/);
  expectEncodeError(rowDoc('gridTracks', gridBaseRow({ tracks: [trackNode({ kind: SIDE_V2_GRID_TRACK_KIND.repeat, unit: 0, value: 0, countKind: 1, count: 0, tracks: [trackNode()] })] })), undefined, /gridTracks\.tracks/);
  expectEncodeError(rowDoc('gridTracks', gridBaseRow({ tracks: [trackNode({ countKind: 1 })] })), undefined, /gridTracks\.tracks/);
  expectEncodeError(rowDoc('gridTracks', gridBaseRow({ tracks: [trackNode({ kind: SIDE_V2_GRID_TRACK_KIND.fitContent, unit: 0, value: 0 })] })), undefined, /gridTracks\.tracks/);
  expectEncodeError(rowDoc('gridTracks', gridBaseRow({ tracks: [trackNode({ kind: SIDE_V2_GRID_TRACK_KIND.fitContent, unit: 0, value: 0, fitValue: trackNode({ kind: SIDE_V2_GRID_TRACK_KIND.fr, unit: 0, value: 1 }) })] })), undefined, /gridTracks\.tracks/);
  expectEncodeError(rowDoc('gridTracks', gridBaseRow({ tracks: [trackNode({ kind: SIDE_V2_GRID_TRACK_KIND.minmax, unit: 0, value: 0, min: trackNode({ kind: SIDE_V2_GRID_TRACK_KIND.fr, unit: 0, value: 1 }), max: trackNode() })] })), undefined, /gridTracks\.tracks/);
  expectEncodeError(rowDoc('gridTracks', gridBaseRow({ tracks: [trackNode({ kind: SIDE_V2_GRID_TRACK_KIND.lineNames, unit: 0, value: 0, nameIds: [0] })] }), ['s']), undefined, /reference 0 out of range/);
  expectEncodeError(rowDoc('gridTracks', gridBaseRow({ tracks: [trackNode({ kind: SIDE_V2_GRID_TRACK_KIND.lineNames, unit: 0, value: 0, nameIds: [] })] })), undefined, /gridTracks\.tracks/);
  expectEncodeError(rowDoc('gridTracks', gridBaseRow({ tracks: [trackNode({ nameIds: [1] })] }), ['s']), undefined, /gridTracks\.tracks/);
  // Track nesting depth > 8.
  let deep = trackNode({ value: 10 });
  for (let i = 0; i < 8; i += 1) {
    deep = trackNode({
      kind: SIDE_V2_GRID_TRACK_KIND.repeat,
      unit: 0,
      value: 0,
      countKind: SIDE_V2_GRID_REPEAT_KIND.integer,
      count: 1,
      tracks: [deep],
    });
  }
  expectEncodeError(rowDoc('gridTracks', gridBaseRow({ tracks: [deep] })), undefined, /exceeds limit 8/);

  expectEncodeError(rowDoc('animations', { entries: [] }, ['s']), undefined, /animations\.entries/);
  expectEncodeError(rowDoc('animations', { entries: [animationEntry({ entryKind: 0 })] }, ['s']), undefined, /animations\.entryKind/);
  expectEncodeError(rowDoc('animations', { entries: [animationEntry({ propertyId: 1 })] }, ['s']), undefined, /animations\.propertyId/);
  expectEncodeError(rowDoc('animations', { entries: [animationEntry({ entryKind: SIDE_V2_ANIMATION_ENTRY_KIND.transition, keyframesRef: 0, propertyId: 0 })] }, ['s']), undefined, /animations\.propertyId/);
  expectEncodeError(rowDoc('animations', { entries: [animationEntry({ entryKind: SIDE_V2_ANIMATION_ENTRY_KIND.transition, keyframesRef: 1, propertyId: 1 })] }, ['s']), undefined, /animations\.keyframesRef/);
  expectEncodeError(rowDoc('animations', { entries: [animationEntry({ entryKind: SIDE_V2_ANIMATION_ENTRY_KIND.transition, keyframesRef: 0, propertyId: 1, iterationKind: 1, iterationCount: 1 })] }, ['s']), undefined, /animations\.iteration/);
  expectEncodeError(rowDoc('animations', { entries: [animationEntry({ duration: -1 })] }, ['s']), undefined, /animations\.duration/);
  expectEncodeError(rowDoc('animations', { entries: [animationEntry({ easingKind: 2, easingKeyword: 0, bezierX1: 1.5 })] }, ['s']), undefined, /animations\.bezier/);
  expectEncodeError(rowDoc('animations', { entries: [animationEntry({ easingKind: 1, easingKeyword: 0 })] }, ['s']), undefined, /animations\.easingKeyword/);
  expectEncodeError(rowDoc('animations', { entries: [animationEntry({ easingKind: 3, easingKeyword: 0, stepsCount: 0 })] }, ['s']), undefined, /animations\.stepsCount/);
  expectEncodeError(rowDoc('animations', { entries: [animationEntry({ easingKind: 3, easingKeyword: 0, stepsCount: 1, stepsPosition: 3 })] }, ['s']), undefined, /animations\.stepsCount/);
  expectEncodeError(rowDoc('animations', { entries: [animationEntry({ easingKind: 0, easingKeyword: 1 })] }, ['s']), undefined, /animations\.easing/);
  expectEncodeError(rowDoc('animations', { entries: [animationEntry({ easingKind: 4, easingKeyword: 0, bezierX1: 0, bezierY1: 0, bezierX2: 0, bezierY2: 0, easingStops: [0, 0] })] }, ['s']), undefined, /animations\.easingStops/);
  expectEncodeError(rowDoc('animations', { entries: [animationEntry({ easingKind: 4, easingKeyword: 0, bezierX1: 0, bezierY1: 0, bezierX2: 0, bezierY2: 0, easingStops: [0.8, 0, 0.2, 1] })] }, ['s']), undefined, /animations\.easingStops/);
  expectEncodeError(rowDoc('animations', { entries: [animationEntry({ easingKind: 0, easingKeyword: 0, bezierX1: 0.5 })] }, ['s']), undefined, /animations\.bezier/);
  expectEncodeError(rowDoc('animations', { entries: [animationEntry({ iterationKind: 1, iterationCount: 0 })] }, ['s']), undefined, /animations\.iterationCount/);
  expectEncodeError(rowDoc('animations', { entries: [animationEntry({ iterationKind: 2, iterationCount: 1 })] }, ['s']), undefined, /animations\.iterationCount/);
});

test('M135 encode validation: textExtras/tableStyles/images and reference bounds', () => {
  expectEncodeError(rowDoc('textExtras', textExtrasRow({ fontFamilyId: 0, fontVariantNumericMask: 1 | 2 })), undefined, /fontVariantNumericMask/);
  expectEncodeError(rowDoc('textExtras', textExtrasRow({ fontFamilyId: 0, fontVariantNumericMask: 2 | 4 })), undefined, /fontVariantNumericMask/);
  expectEncodeError(rowDoc('textExtras', textExtrasRow({ fontFamilyId: 0, fontVariantNumericMask: 0x200 })), undefined, /fontVariantNumericMask/);
  expectEncodeError(rowDoc('textExtras', textExtrasRow({ fontFamilyId: 0, textStrokeWidth: -1 })), undefined, /textStrokeWidth/);
  expectEncodeError(rowDoc('textExtras', textExtrasRow({ fontFamilyId: 0, flexBasisKind: 1, flexBasisPxTerm: 1 })), undefined, /flexBasisPxTerm/);
  expectEncodeError(rowDoc('textExtras', textExtrasRow({ fontFamilyId: 0, whiteSpace: 7 })), undefined, /textExtras\.whiteSpace/);

  expectEncodeError(rowDoc('tableStyles', tableStylesRow({ borderSpacingCount: 3 })), undefined, /borderSpacingCount/);
  expectEncodeError(rowDoc('tableStyles', tableStylesRow({ borderSpacingX: len(1, 2), borderSpacingCount: 2 })), undefined, /tableStyles\.borderSpacing/);
  expectEncodeError(rowDoc('tableStyles', tableStylesRow({ borderSpacingCount: 0 })), undefined, /tableStyles\.borderSpacing/);
  expectEncodeError(rowDoc('tableStyles', tableStylesRow({ borderSpacingCount: 1 })), undefined, /borderSpacingY/);
  expectEncodeError(rowDoc('tableStyles', tableStylesRow({ borderSpacingX: len(-1, 1), borderSpacingCount: 2 })), undefined, /tableStyles\.borderSpacing/);

  expectEncodeError(rowDoc('images', imagesRow({ resourceId: 5 }), ['s']), undefined, /images\.resourceId/);
  expectEncodeError(rowDoc('images', imagesRow({ resourceId: 0, intrinsicWidth: -1 })), undefined, /images\.intrinsic/);
  expectEncodeError(rowDoc('images', imagesRow({ resourceId: 0, objectFit: 6 })), undefined, /images\.objectFit/);
  expectEncodeError(rowDoc('images', imagesRow({ resourceId: 0, [IMG_POS_X]: { kind: 4, keyword: 0, unit: 0, value: 0 } })), undefined, /images\.objectPositionX/);

  expectEncodeError(rowDoc('filters', filterRow({ steps: [filterStep({ kind: SIDE_V2_FILTER_KIND.url, resourceId: 2 })] }), ['a']), undefined, /filters\.resourceId/);
  expectEncodeError(rowDoc('animations', { entries: [animationEntry({ entryKind: SIDE_V2_ANIMATION_ENTRY_KIND.transition, keyframesRef: 0, propertyId: 2, iterationKind: 0, iterationCount: 0, easingKind: 1, easingKeyword: 2 })] }, ['a']), undefined, /animations\.propertyId/);
  expectEncodeError(rowDoc('gridTracks', gridBaseRow({ tracks: [trackNode({ kind: SIDE_V2_GRID_TRACK_KIND.lineNames, unit: 0, value: 0, nameIds: [2] })] }), ['a']), undefined, /reference 2 out of range/);
  expectEncodeError(withExtraTables(rowDoc('backgroundLayers', backgroundLayersRow({
    layers: [backgroundLayer({ gradientRef: 2 })],
  })), { gradients: [gradientRow()] }), undefined, /backgroundLayers\.gradientRef/);
  expectEncodeError(withExtraTables(rowDoc('backgroundLayers', backgroundLayersRow({
    layers: [backgroundLayer({ kind: SIDE_V2_BG_LAYER_KIND.image, gradientRef: 0, imageRef: 2 })],
  })), { images: [imagesRow()] }), undefined, /backgroundLayers\.imageRef/);
  expectEncodeError(withExtraTables(rowDoc('filters', filterRow({
    steps: [filterStep({ kind: SIDE_V2_FILTER_KIND.dropShadow, value: 0, shadowRef: 2, blur: 0 })],
  })), { shadows: [shadowRow()] }), undefined, /filters\.shadowRef/);
});

test('M135 duplicate strings/rows are rejected non-canonically and deduped canonically', () => {
  expectEncodeError({ tables: emptyTables(), strings: ['a', 'a'] }, undefined, /string 1 is a duplicate/);
  expectEncodeError({ tables: emptyTables(), strings: ['', ''] }, undefined, /string 1 is a duplicate/);
  const t = emptyTables();
  t.transforms.push(transformRow(), transformRow());
  expectEncodeError({ tables: t }, undefined, /duplicates an earlier row/);
  const canonical = encodeUst1({ tables: t, strings: ['b', 'b', 'a'] }, { canonical: true });
  const decoded = decodeUst1(canonical);
  assert.equal(decoded.tables.transforms.length, 1);
  assert.deepEqual(decoded.strings, ['a', 'b']);
  const emptyCanonical = decodeUst1(encodeUst1({ tables: emptyTables(), strings: ['', ''] }, { canonical: true }));
  assert.deepEqual(emptyCanonical.strings, ['']);
});

// ---- Corruption / strict decode matrix ----

test('M135 decoder rejects header corruption fail-closed', () => {
  const base = encodeUst1(ust1FixtureDocument());
  const empty = encodeUst1(emptyTables());
  const canonical = encodeUst1(ust1FixtureDocument(), { canonical: true });
  const expect = (bytes, pattern) => expectDecodeError(bytes, pattern);

  expect(mutateWords(base, (w) => { w[0] = 0x31545356; }), /bad UST1 magic/);
  expect(mutateWords(base, (w) => { w[1] = 2; }), /unsupported UST1 version 2/);
  expect(mutateWords(base, (w) => { w[2] = 2; }), /unsupported UST1 schemaRev 2/);
  expect(mutateWords(base, (w) => { w[3] = 0; }), /unsupported UST1 styleSchemaRev 0/);
  expect(mutateWords(base, (w) => { w[4] |= 0x80; }), /unknown UST1 flags/);
  expect(mutateWords(base, (w) => { w[13] = 1; }), /reserved header word 13 is non-zero/);
  expect(mutateWords(base, (w) => { w[15] = 1; }), /reserved header word 15 is non-zero/);
  expect(mutateWords(base, (w) => { w[5] = w[5] + 1; }), /header totalWords .* does not match actual/);
  expect(mutateWords(base, (w) => { w[5] = UST1_MAX_WORDS + 1; }), /exceeds maximum/);
  expect(mutateWords(base, (w) => { w[7] = 11; }), /unsupported tableCount 11/);
  expect(mutateWords(base, (w) => { w[11] = 17; }), /unsupported tableDirOffsetWords/);
  expect(mutateWords(base, (w) => { w[12] = 71; }), /unsupported tableDirWordCount/);
  // checksum mismatch: flip a payload byte without recomputing
  const badChecksum = new Uint8Array(base);
  badChecksum[badChecksum.length - 1] ^= 0x01;
  expect(badChecksum, /checksum mismatch/);
  // pool flag mismatches
  expect(mutateWords(base, (w) => { w[4] &= ~UST1_FLAG_HAS_STRING_POOL; }), /string pool flag\/fields are inconsistent/);
  expect(mutateWords(base, (w) => { w[8] = 0; }), /string pool flag\/fields are inconsistent/);
  expect(mutateWords(base, (w) => { w[9] = 0; }), /string pool flag\/fields are inconsistent/);
  expect(mutateWords(base, (w) => { w[10] = 0; }), /string pool flag\/fields are inconsistent/);
  expect(mutateWords(empty, (w) => { w[4] |= UST1_FLAG_HAS_STRING_POOL; }), /string pool flag\/fields are inconsistent/);
  expect(mutateWords(empty, (w) => { w[8] = 1; }), /string pool flag\/fields are inconsistent/);
  // table directory
  expect(mutateWords(base, (w) => { w[16 + 3 * 6] = 9; }), /table directory entry 3 has unexpected kind 9/);
  expect(mutateWords(base, (w) => { w[16 + 2 * 6 + 1] = 2; }), /table 2 has unsupported version 2/);
  expect(mutateWords(base, (w) => { w[16 + 7 * 6 + 2] = 0x3f; }), /table 7 field mask .* has unknown bits/);
  expect(mutateWords(base, (w) => { w[16 + 7 * 6 + 3] = 1; }), /table 7 field mask .* has unknown bits/);
  expect(mutateWords(base, (w) => { w[16 + 2 * 6 + 2] = 1; }), /table 2 field mask .* has unknown bits/);
  expect(mutateWords(base, (w) => { w[16 + 1 * 6 + 2] = 1; }), /table 1 field mask .* has unknown bits/);
  expect(mutateWords(canonical, (w) => { w[16 + 7 * 6 + 2] = 0x0f; }), /table 7 field mask .* is not canonical/);
  expect(mutateWords(canonical, (w) => { w[16 + 9 * 6 + 2] = 0; }), /table 9 field mask .* is not canonical/);
  expect(mutateWords(base, (w) => { w[16 + 7 * 6 + 4] = UST1_MAX_ROWS_PER_TABLE + 1; }), /table 7 row count .* exceeds limit/);
  expect(mutateWords(base, (w) => { w[16 + 0 * 6 + 4] = 100000; }), /cannot fit remaining words/);
  expect(mutateWords(base, (w) => { w[16 + 1 * 6 + 5] += 1; }), /rowsOffsetWords .* != expected/);
  // row count too small vs directory offsets
  expect(mutateWords(base, (w) => { w[16 + 0 * 6 + 4] = 1; }), /rowsOffsetWords .* != expected|row .* duplicates|truncated/);
});

test('M135 decoder rejects string pool corruption fail-closed', () => {
  const base = encodeUst1(ust1FixtureDocument());
  const words = bytesToWords(base);
  const poolOffset = words[9];
  const poolWords = words[10];
  const stringCount = words[8];
  const expect = (bytes, pattern) => expectDecodeError(bytes, pattern);

  expect(mutateWords(base, (w) => { w[9] = poolOffset + 1; }), /string pool offset .* != expected/);
  expect(mutateWords(base, (w) => { w[10] = poolWords + 1; }), /string pool size .* exceeds available/);
  expect(mutateWords(base, (w) => { w[8] = poolWords + 1; }), new RegExp(`stringCount ${poolWords + 1} does not fit pool words ${poolWords}`));
  expect(mutateWords(base, (w) => { w[poolOffset] = 1; }), /string offset entry 0 is not monotonic/);
  expect(mutateWords(base, (w) => { w[poolOffset + 2] = w[poolOffset + 1] - 1; }), /string offset entry 2 is not monotonic/);
  expect(mutateWords(base, (w) => { w[poolOffset + 1] = 5000; }), /string offset entry 1 is out of bounds/);
  expect(mutateWords(base, (w) => { w[poolOffset + 14] = w[poolOffset + 13]; }), /exceeds limit 3 at stringPool\.padding/);

  // Non-zero padding byte ("abc" + "de" = 5 bytes -> 3 zero pad bytes).
  const padBytes = encodeUst1({ tables: emptyTables(), strings: ['abc', 'de'] });
  const padPatched = new Uint8Array(padBytes);
  padPatched[padPatched.length - 1] = 0x01;
  expect(withChecksum(padPatched), /string pool padding is non-zero/);

  // Invalid UTF-8 byte inside the first string.
  const byteAreaStart = (poolOffset + stringCount + 1) * 4;
  const invalidUtf8 = new Uint8Array(base);
  invalidUtf8[byteAreaStart] = 0xff;
  expect(withChecksum(invalidUtf8), /string 0 is not valid UTF-8/);

  // Duplicate string: copy string 0 ("res://hero.png", 14 bytes) over string 2
  // ("res://icon.svg", also 14 bytes).
  const offsets = [];
  for (let i = 0; i < stringCount + 1; i += 1) offsets.push(words[poolOffset + i]);
  const dup = new Uint8Array(base);
  const len0 = offsets[1] - offsets[0];
  const len2 = offsets[3] - offsets[2];
  assert.equal(len0, len2);
  for (let i = 0; i < len0; i += 1) {
    dup[byteAreaStart + offsets[2] + i] = dup[byteAreaStart + offsets[0] + i];
  }
  expect(withChecksum(dup), /string 2 is a duplicate/);

  // Truncated pool bytes without header fix -> totalWords mismatch; with fixed
  // header -> pool size exceeds available.
  const sliced = new Uint8Array(base.slice(0, base.length - 4));
  expect(sliced, /header totalWords .* does not match actual/);
  const slicedWords = bytesToWords(sliced);
  slicedWords[5] = slicedWords.length;
  const slicedFixed = withChecksum(wordsToBytes(slicedWords));
  expect(slicedFixed, /string pool size .* exceeds available/);
});

test('M135 decoder rejects canonical ordering and duplicate-row violations', () => {
  const base = encodeUst1(ust1FixtureDocument());
  const canonicalBytes = encodeUst1(ust1FixtureDocument(), { canonical: true });
  const baseWords = bytesToWords(base);
  const transformsOffset = baseWords[16 + 2 * 6 + 5];
  const transformsRowWords = 22;
  assert.equal(baseWords[16 + 3 * 6 + 5] - transformsOffset, transformsRowWords * 2);

  // Duplicate rows are rejected even when the canonical flag is clear.
  const dupRows = mutateWords(base, (w) => {
    for (let i = 0; i < transformsRowWords; i += 1) {
      w[transformsOffset + transformsRowWords + i] = w[transformsOffset + i];
    }
  });
  expectDecodeError(dupRows, /table 2 row 1 duplicates an earlier row/);

  // Canonical streams require strictly ascending rows.
  const cWords = bytesToWords(canonicalBytes);
  const cTransformsOffset = cWords[16 + 2 * 6 + 5];
  assert.equal(cWords[16 + 3 * 6 + 5] - cTransformsOffset, transformsRowWords * 2);
  const swappedRows = mutateWords(canonicalBytes, (w) => {
    const first = w.slice(cTransformsOffset, cTransformsOffset + transformsRowWords);
    const second = w.slice(cTransformsOffset + transformsRowWords, cTransformsOffset + transformsRowWords * 2);
    for (let i = 0; i < transformsRowWords; i += 1) {
      w[cTransformsOffset + i] = second[i];
      w[cTransformsOffset + transformsRowWords + i] = first[i];
    }
  });
  expectDecodeError(swappedRows, /table 2 row .* is not in canonical ascending order/);

  // Canonical streams require strictly ascending strings.
  const cPoolOffset = cWords[9];
  const cStrings = decodeUst1(canonicalBytes).strings;
  let swapIndex = -1;
  for (let i = 0; i + 1 < cStrings.length; i += 1) {
    if (Buffer.byteLength(cStrings[i], 'utf8') === Buffer.byteLength(cStrings[i + 1], 'utf8')) {
      swapIndex = i;
      break;
    }
  }
  assert.ok(swapIndex >= 0, 'fixture canonical strings must include an equal-length adjacent pair');
  const cByteAreaStart = (cPoolOffset + cStrings.length + 1) * 4;
  const offA = cWords[cPoolOffset + swapIndex];
  const offB = cWords[cPoolOffset + swapIndex + 1];
  const offC = cWords[cPoolOffset + swapIndex + 2];
  const stringLen = offB - offA;
  assert.equal(offC - offB, stringLen);
  const swappedStrings = new Uint8Array(canonicalBytes);
  for (let i = 0; i < stringLen; i += 1) {
    const a = swappedStrings[cByteAreaStart + offA + i];
    swappedStrings[cByteAreaStart + offA + i] = swappedStrings[cByteAreaStart + offB + i];
    swappedStrings[cByteAreaStart + offB + i] = a;
  }
  expectDecodeError(withChecksum(swappedStrings), /string .* is not in canonical ascending order/);
});

test('M135 decoder rejects row payload corruption (types, enums, bounds, truncation)', () => {
  const base = encodeUst1(ust1FixtureDocument());
  const words = bytesToWords(base);
  const expect = (bytes, pattern) => expectDecodeError(bytes, pattern);

  // Non-finite f32 in transforms.matrix[0].
  expect(mutateWords(base, (w) => {
    w[words[16 + 2 * 6 + 5]] = 0x7fc00000;
  }), /non-finite f32 at transforms\.matrix/);

  // Invalid bool word in textExtras.hasTextStroke.
  expect(mutateWords(base, (w) => {
    w[words[16 + 9 * 6 + 5]] = 2;
  }), /invalid bool word 2 at textExtras\.hasTextStroke/);

  // Invalid enum code in gradients.kind.
  expect(mutateWords(base, (w) => {
    w[words[16 + 0 * 6 + 5]] = 0;
  }), /invalid enum code 0 at gradients\.kind/);

  // StringId out of range in images.resourceId.
  expect(mutateWords(base, (w) => {
    w[words[16 + 11 * 6 + 5]] = 99;
  }), /reference 99 out of range \(limit 14\) at images\.resourceId/);

  // TableRef out of range in backgroundLayers.gradientRef (layer 0 word 6).
  expect(mutateWords(base, (w) => {
    w[words[16 + 6 * 6 + 5] + 6] = 3;
  }), /reference 3 out of range \(limit 2\) at backgroundLayers\.gradientRef/);

  // Truncated row payload.
  const oneRowBytes = encodeUst1(rowDoc('gradients', gradientRow()));
  const oneRowWords = bytesToWords(oneRowBytes);
  const truncatedWords = oneRowWords.slice(0, oneRowWords.length - 1);
  truncatedWords[5] = truncatedWords.length;
  expect(withChecksum(wordsToBytes(truncatedWords)), /truncated UST1 stream at gradients/);

  // Trailing words with and without a string pool.
  const withTrailing = words.concat([0]);
  withTrailing[5] = withTrailing.length;
  expect(withChecksum(wordsToBytes(withTrailing)), /trailing word\(s\) after the last section/);
  const emptyBytes = encodeUst1(emptyTables());
  const emptyTrailing = bytesToWords(emptyBytes).concat([0]);
  emptyTrailing[5] = emptyTrailing.length;
  expect(withChecksum(wordsToBytes(emptyTrailing)), /trailing word\(s\) after the last section/);

  // Canonical -0 and non-finite matrix values were covered above; also a
  // negative zero in a canonical bool-free f32 field.
  const canonical = encodeUst1(rowDoc('transforms', transformRow()), { canonical: true });
  const cWords = bytesToWords(canonical);
  const rowOffset = cWords[16 + 2 * 6 + 5];
  expectDecodeError(mutateWords(canonical, (w) => {
    w[rowOffset] = 0x80000000;
  }), /negative zero f32 in canonical stream at transforms\.matrix/);
});

test('M135 validateUst1 returns structured valid/invalid reports', () => {
  const good = encodeUst1(ust1FixtureDocument());
  const report = validateUst1(good);
  assert.equal(report.valid, true);
  assert.deepEqual(report.errors, []);
  assert.equal(report.header.magic, UST1_MAGIC_WORD);
  assert.equal(report.directory.length, 12);
  assert.deepEqual(report.decoded, decodeUst1(good));
  const bad = validateUst1(mutateWords(good, (w) => { w[0] = 0; }));
  assert.equal(bad.valid, false);
  assert.equal(bad.errors.length, 1);
  assert.match(bad.errors[0], /bad UST1 magic/);
  assert.equal(bad.header, null);
  assert.equal(bad.directory, null);
  assert.equal(bad.decoded, null);
  assert.equal(validateUst1(new Uint8Array(0)).valid, false);
  assert.equal(validateUst1('nope').valid, false);
});

test('M135 getUst1String resolves ids and rejects invalid inputs', () => {
  const decoded = decodeUst1(encodeUst1({ tables: emptyTables(), strings: ['a', ''] }));
  assert.equal(getUst1String(decoded, 0), null);
  assert.equal(getUst1String(decoded, 1), 'a');
  assert.equal(getUst1String(decoded, 2), '');
  assert.equal(getUst1String(decoded.strings, 1), 'a');
  assert.throws(() => getUst1String(decoded, 3), /out of range/);
  assert.throws(() => getUst1String(decoded, -1), /stringId must be a u32/);
  assert.throws(() => getUst1String(decoded, 1.5), /stringId must be a u32/);
  assert.throws(() => getUst1String(null, 1), /expected a strings array or decoded UST1/);
});

// ---- ASV2 <-> UST1 translator ----

function translateFixture() {
  const asv2Tables = asv2FixtureTables();
  assert.deepEqual(collectSideTablesErrors(asv2Tables), []);
  const asv2Bytes = encodeSideTablesV2(asv2Tables);
  const asv2Decoded = decodeSideTablesV2(asv2Bytes);
  assert.deepEqual(asv2Decoded, asv2Tables, 'fixture rows match ASV2 decoded shapes');
  const ust1Bytes = asv2ToUst1(asv2Bytes, { stringPools: ASV2_POOLS, styleCount: 9 });
  const ust1Decoded = decodeUst1(ust1Bytes);
  return { asv2Tables, asv2Bytes, asv2Decoded, ust1Bytes, ust1Decoded };
}

test('M135 ASV2 -> UST1 translator maps strings into a self-contained pool and round-trips', () => {
  const { asv2Tables, asv2Bytes, asv2Decoded, ust1Bytes, ust1Decoded } = translateFixture();
  assert.equal(ust1Decoded.styleCount, 9);
  assert.equal(ust1Decoded.header.flags & UST1_FLAG_HAS_STRING_POOL, UST1_FLAG_HAS_STRING_POOL);
  assert.equal(ust1Decoded.header.stringCount, 10);
  assert.deepEqual([...ust1Decoded.strings].sort(), [
    'Inter',
    'fadeIn',
    'main',
    'opacity',
    'res://bg.jpg',
    'res://filter.png',
    'res://hero.png',
    'sidebar',
    'slideUp',
    'content',
  ].sort());
  const strings = ust1Decoded.strings;
  assert.equal(getUst1String(strings, ust1Decoded.tables.images[0].resourceId), 'res://hero.png');
  assert.equal(getUst1String(strings, ust1Decoded.tables.images[1].resourceId), 'res://bg.jpg');
  const urlStep = ust1Decoded.tables.filters[0].steps.find((s) => s.kind === SIDE_V2_FILTER_KIND.url);
  assert.equal(getUst1String(strings, urlStep.resourceId), 'res://filter.png');
  assert.equal(getUst1String(strings, ust1Decoded.tables.textExtras[0].fontFamilyId), 'Inter');
  const entries = ust1Decoded.tables.animations[0].entries;
  assert.equal(getUst1String(strings, entries[0].keyframesRef), 'fadeIn');
  assert.equal(getUst1String(strings, entries[1].propertyId), 'opacity');
  assert.equal(getUst1String(strings, entries[2].keyframesRef), 'slideUp');
  const rowA = ust1Decoded.tables.gridTracks[0];
  assert.deepEqual(rowA.tracks[1].nameIds.map((id) => getUst1String(strings, id)), ['main', 'sidebar']);
  const rowB = ust1Decoded.tables.gridTracks[1];
  assert.deepEqual(rowB.rowTracks[0].nameIds.map((id) => getUst1String(strings, id)), ['content']);
  // Container input, bytes input and decoded-input reverse paths all agree.
  const fromContainer = asv2ToUst1(asv2Tables, { stringPools: ASV2_POOLS, styleCount: 9 });
  bytesEqual(fromContainer, ust1Bytes);
  const backFromDecoded = ust1ToAsv2(ust1Decoded, { stringPools: ASV2_POOLS });
  const backFromBytes = ust1ToAsv2(ust1Bytes, { stringPools: ASV2_POOLS });
  bytesEqual(backFromDecoded, backFromBytes);
  assert.deepEqual(decodeSideTablesV2(backFromBytes), asv2Decoded);
  // Non-string fields are untouched by the translation.
  assert.deepEqual(ust1Decoded.tables.clipShapes, asv2Decoded.clipShapes);
  assert.deepEqual(ust1Decoded.tables.transforms, asv2Decoded.transforms);
  assert.deepEqual(ust1Decoded.tables.tableStyles, asv2Decoded.tableStyles);
});

test('M135 translator handles shared strings across categories, Map/object pools and canonical mode', () => {
  const tables = emptyTables();
  tables.images.push(imagesRow({ resourceId: 1 }));
  tables.textExtras.push(textExtrasRow({ fontFamilyId: 2 }));
  tables.filters.push({
    steps: [filterStep({ kind: SIDE_V2_FILTER_KIND.url, value: 0, resourceId: 3 })],
  });
  const pools = {
    resources: [undefined, 'x', 'z', 'y'],
    fontFamilies: [undefined, 'q', 'x'],
  };
  const bytes = asv2ToUst1(tables, { stringPools: pools });
  const decoded = decodeUst1(bytes);
  // Pool ids follow first-use order across tables in kind order (filters,
  // textExtras, images), deduplicating shared strings across categories.
  assert.deepEqual(decoded.strings, ['y', 'x']);
  assert.equal(decoded.tables.images[0].resourceId, 2);
  assert.equal(decoded.tables.textExtras[0].fontFamilyId, 2);
  assert.equal(decoded.tables.filters[0].steps[0].resourceId, 1);
  const back = decodeSideTablesV2(ust1ToAsv2(decoded, { stringPools: pools }));
  assert.deepEqual(back, tables);
  // Same logical pools as Map / plain object produce identical bytes.
  const mapPools = {
    resources: new Map([[1, 'x'], [2, 'z'], [3, 'y']]),
    fontFamilies: new Map([[1, 'q'], [2, 'x']]),
  };
  const objPools = {
    resources: { 1: 'x', 2: 'z', 3: 'y' },
    fontFamilies: { 1: 'q', 2: 'x' },
  };
  bytesEqual(asv2ToUst1(tables, { stringPools: mapPools }), bytes);
  bytesEqual(asv2ToUst1(tables, { stringPools: objPools }), bytes);
  // Canonical translator equals canonical re-encode of the non-canonical decode.
  const canonical = asv2ToUst1(tables, { stringPools: pools, canonical: true });
  const canonicalFromDecoded = encodeUst1(decoded, { canonical: true });
  bytesEqual(canonical, canonicalFromDecoded);
  assert.equal(decodeUst1(canonical).header.flags, UST1_FLAG_CANONICAL_SORTED_ROWS | UST1_FLAG_HAS_STRING_POOL);
  const backCanonical = ust1ToAsv2(canonical, { stringPools: pools, canonical: true });
  bytesEqual(backCanonical, encodeSideTablesV2(decodeSideTablesV2(ust1ToAsv2(canonical, { stringPools: pools })), { canonical: true }));
});

test('M135 empty ASV2 <-> UST1 translation carries no string pool', () => {
  const emptyAsv2 = encodeSideTablesV2(emptyTables());
  const ust1 = asv2ToUst1(emptyAsv2);
  const decoded = decodeUst1(ust1);
  assert.equal(decoded.header.flags, 0);
  assert.equal(decoded.header.stringCount, 0);
  assert.deepEqual(decoded.strings, []);
  assert.deepEqual(decoded.tables, emptyTables());
  const back = ust1ToAsv2(ust1);
  assert.deepEqual(decodeSideTablesV2(back), emptyTables());
  // Rows with zero StringId fields need no pools at all.
  const zeroTables = emptyTables();
  zeroTables.images.push(imagesRow({ resourceId: 0 }));
  zeroTables.tableStyles.push(tableStylesRow());
  zeroTables.animations.push({ entries: [animationEntry({ keyframesRef: 0, easingKind: 0, bezierX1: 0, bezierY1: 0, bezierX2: 0, bezierY2: 0, iterationKind: 0, iterationCount: 0 })] });
  zeroTables.filters.push({ steps: [filterStep({ kind: SIDE_V2_FILTER_KIND.blur, value: 2 })] });
  const zeroUst1 = asv2ToUst1(encodeSideTablesV2(zeroTables));
  const zeroDecoded = decodeUst1(zeroUst1);
  assert.equal(zeroDecoded.header.flags, 0);
  assert.deepEqual(zeroDecoded.strings, []);
  assert.deepEqual(decodeSideTablesV2(ust1ToAsv2(zeroUst1)), zeroTables);
});

test('M135 translator rejects missing pools, unknown strings, extended UST1 rows and bad input', () => {
  const imgTables = emptyTables();
  imgTables.images.push(imagesRow({ resourceId: 2 }));
  assert.throws(() => asv2ToUst1(imgTables, {}), /stringPools\.resources is required for id 2/);
  assert.throws(() => asv2ToUst1(imgTables, { stringPools: { resources: [undefined, 'a'] } }), /stringPools\.resources\[2\] is not defined/);
  assert.throws(() => asv2ToUst1(imgTables, { stringPools: { resources: 5 } }), /must be an array, Map, or plain object/);
  assert.throws(() => asv2ToUst1(imgTables, { stringPools: { bogus: [] } }), /unknown stringPools category/);
  assert.throws(() => asv2ToUst1(imgTables, { stringPools: { resources: [undefined, 'a', 7] } }), /must be a string/);
  assert.throws(() => asv2ToUst1('nope'), /input must be ASV2 bytes/);
  const invalidTables = emptyTables();
  invalidTables.gradients.push(gradientRow({ kind: 0 }));
  assert.throws(() => asv2ToUst1(invalidTables), /invalid ASV2 tables/);

  // Reverse failures
  const decoded = decodeUst1(encodeUst1({ tables: imgTables, strings: ['a', 'b'] }));
  assert.throws(() => ust1ToAsv2(decoded, {}), /stringPools\.resources is required/);
  assert.throws(
    () => ust1ToAsv2(decoded, { stringPools: { resources: [undefined, 'a', 'other'] } }),
    /stringPools\.resources has no id for string "b"/,
  );
  assert.throws(
    () => ust1ToAsv2(decoded, { stringPools: { resources: [undefined, 'b', 'b'] } }),
    /stringPools\.resources maps "b" to multiple ids/,
  );
  assert.throws(() => ust1ToAsv2('nope'), /input must be UST1 bytes/);

  // UST1-only extension fields cannot round-trip to ASV2.
  const extTables = emptyTables();
  extTables.gridTracks.push(gridBaseRow({ flags: UST1_GRID_FLAG_EXPLICIT }));
  const extDecoded = decodeUst1(encodeUst1({ tables: extTables }));
  assert.throws(() => ust1ToAsv2(extDecoded), /gridTracks row 0 carries UST1 extended field/);
  const fontTables = emptyTables();
  fontTables.textExtras.push(textExtrasRow({ fontFamilyId: 0, fontChainId: 7 }));
  const fontDecoded = decodeUst1(encodeUst1({ tables: fontTables }));
  assert.throws(() => ust1ToAsv2(fontDecoded), /textExtras row 0 carries UST1 fontChainId/);
});

// ---- Hostile inputs and deterministic fuzz ----

test('M135 hostile encode inputs fail closed with TypeError/RangeError', () => {
  const throwingRow = gradientRow();
  Object.defineProperty(throwingRow, 'angle', {
    enumerable: true,
    get() {
      throw new Error('boom');
    },
  });
  assert.throws(
    () => encodeUst1(rowDoc('gradients', throwingRow)),
    (err) => err instanceof TypeError && /could not be read/.test(err.message),
  );
  const cyclicTrack = trackNode();
  cyclicTrack.tracks = [cyclicTrack];
  assert.throws(
    () => encodeUst1(rowDoc('gridTracks', gridBaseRow({ tracks: [cyclicTrack] }))),
    (err) => err instanceof RangeError && /exceeds maximum track nesting depth/.test(err.message),
  );
  const badTable = { ...emptyTables(), transcripts: [] };
  assert.throws(() => encodeUst1(badTable), /unknown field/);
  const revoked = Proxy.revocable({}, {});
  revoked.revoke();
  assert.throws(() => encodeUst1(revoked.proxy), (err) => err instanceof TypeError || err instanceof RangeError);
});

test('M135 fuzz: mutated UST1 buffers never crash or yield invalid output', () => {
  const seeds = [
    encodeUst1(ust1FixtureDocument()),
    encodeUst1(ust1FixtureDocument(), { canonical: true }),
    encodeUst1(emptyTables()),
    encodeUst1({ tables: emptyTables(), strings: ['abc', 'de', ''] }),
  ];
  let state = 0x12345678;
  const next = () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state;
  };
  let accepted = 0;
  let rejected = 0;
  for (let iter = 0; iter < 400; iter += 1) {
    const seed = seeds[next() % seeds.length];
    let buf = new Uint8Array(seed);
    const mode = next() % 4;
    if (mode === 0) {
      // flip one byte anywhere
      const idx = next() % buf.length;
      buf[idx] ^= (1 << (next() % 8)) & 0xff;
    } else if (mode === 1) {
      // overwrite one aligned word with a random u32
      const w = next() % (buf.length / 4);
      const view = new DataView(buf.buffer);
      view.setUint32(w * 4, next() >>> 0, true);
    } else if (mode === 2) {
      // truncate to a word boundary
      const keep = 4 * (1 + (next() % (buf.length / 4)));
      buf = buf.slice(0, keep);
    } else {
      // toggle a random header/directory word bit
      const w = next() % Math.min(88, buf.length / 4);
      const view = new DataView(buf.buffer);
      view.setUint32(w * 4, (view.getUint32(w * 4, true) ^ (1 << (next() % 32))) >>> 0, true);
    }
    if (next() % 2 === 0) {
      buf = withChecksum(buf);
    }
    const report = validateUst1(buf);
    if (report.valid) {
      accepted += 1;
      const decoded = decodeUst1(buf);
      assert.equal(decoded.header.magic, UST1_MAGIC_WORD);
      const canonical = (decoded.header.flags & UST1_FLAG_CANONICAL_SORTED_ROWS) !== 0;
      const reencoded = encodeUst1(decoded, { canonical });
      const again = decodeUst1(reencoded);
      assert.deepEqual(again.tables, decoded.tables);
      assert.deepEqual(again.strings, decoded.strings);
      assert.equal(again.styleCount, decoded.styleCount);
      if (canonical) bytesEqual(reencoded, buf);
    } else {
      rejected += 1;
      assert.equal(report.errors.length, 1);
      assert.throws(
        () => decodeUst1(buf),
        (err) => err instanceof RangeError || err instanceof TypeError,
      );
    }
  }
  assert.ok(rejected > 0);
  assert.ok(accepted > 0);
});
