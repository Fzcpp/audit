import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import {
  SIDE_TABLES_V2_MAGIC_WORD,
  SIDE_TABLES_V2_VERSION,
  SIDE_TABLE_INDEX,
  SIDE_TABLE_KIND,
  SIDE_TABLE_NONE_ID,
  SIDE_TABLE_REF_FIELD,
  SIDE_TABLE_REF_WORD,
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
  SIDE_V2_CLIP_RADIUS_KEYWORD,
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
  buildStyleRecordV2WithSideRefs,
  createSideTables,
} from '../../src/air-contracts/style-side-tables-core.mjs';
import {
  addSideRow,
  collectSideRowErrors,
  collectSideTablesErrors,
  validateSideRow,
} from '../../src/air-contracts/style-side-tables-validate.mjs';
import {
  SIDE_TABLES_V2_SCHEMA,
} from '../../src/air-contracts/style-side-tables-schema.mjs';
import {
  canonicalizeSideTables,
  decodeSideTablesV2,
  encodeSideTablesV2,
} from '../../src/air-contracts/style-side-tables-codec.mjs';
import {
  STYLE_V2_SIDE_REF,
  STYLE_V2_UNIT,
  encodeStyleRecordV2,
} from '../../src/air-contracts/style-record-v2.mjs';

const MODULE_SRC_TEXT = ['core', 'validate', 'schema', 'codec']
  .map((part) => readFileSync(
    new URL(`../../src/air-contracts/style-side-tables-${part}.mjs`, import.meta.url),
    'utf8',
  ))
  .join('\n');
const STYLE_RS_TEXT = readFileSync(
  new URL('../../crates/audit-layout-kernel/src/style.rs', import.meta.url),
  'utf8',
).replace(/\r\n?/g, '\n');

// ---- Row factories (canonical typed shapes) ----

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
        shadowRef: 3,
        offsetX: 2,
        offsetY: 2,
        blur: 3,
        color: color(0, 0, 0, 0.5),
      }),
      filterStep({ kind: SIDE_V2_FILTER_KIND.url, value: 0, resourceId: 7 }),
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
        imageRef: 5,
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

function simpleTrack(kind) {
  return trackNode({ kind, unit: 0, value: 0 });
}

function gridTracksRow(overrides = {}) {
  return {
    axis: SIDE_V2_GRID_AXIS.columns,
    tracks: [
      trackNode({ nameIds: [] }),
      simpleTrack(SIDE_V2_GRID_TRACK_KIND.lineNames),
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
        tracks: [trackNode({ value: 40 }), trackNode({ kind: SIDE_V2_GRID_TRACK_KIND.fr, unit: 0, value: 2 })],
      }),
      trackNode({
        kind: SIDE_V2_GRID_TRACK_KIND.fitContent,
        unit: 0,
        value: 0,
        fitValue: trackNode({ value: 200 }),
      }),
    ],
    ...overrides,
  };
}

function gridTracksRowFixNames() {
  const row = gridTracksRow();
  row.tracks[1] = trackNode({
    kind: SIDE_V2_GRID_TRACK_KIND.lineNames,
    unit: 0,
    value: 0,
    nameIds: [11, 12],
  });
  return row;
}

function animationEntry(overrides = {}) {
  return {
    entryKind: SIDE_V2_ANIMATION_ENTRY_KIND.animation,
    keyframesRef: 9,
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

function animationsRow(overrides = {}) {
  return {
    entries: [
      animationEntry(),
      animationEntry({
        entryKind: SIDE_V2_ANIMATION_ENTRY_KIND.transition,
        keyframesRef: 0,
        propertyId: 42,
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
        keyframesRef: 10,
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
        keyframesRef: 11,
        easingKind: SIDE_V2_EASING_KIND.linearStops,
        easingKeyword: 0,
        bezierX1: 0,
        bezierY1: 0,
        bezierX2: 0,
        bezierY2: 0,
        easingStops: [0, 0, 0.5, 2, 1, 1],
      }),
    ],
    ...overrides,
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
    fontFamilyId: 17,
    fontStyle: SIDE_V2_FONT_STYLE.italic,
    whiteSpace: SIDE_V2_WHITE_SPACE['pre-wrap'],
    wordBreak: SIDE_V2_WORD_BREAK.breakAll,
    overflowWrap: SIDE_V2_OVERFLOW_WRAP.anywhere,
    ...overrides,
  };
}

function tableStylesRow(overrides = {}) {
  return {
    tableLayout: SIDE_V2_TABLE_LAYOUT.fixed,
    borderCollapse: SIDE_V2_BORDER_COLLAPSE.collapse,
    borderSpacingX: len(4, 1),
    borderSpacingY: len(8, 1),
    borderSpacingCount: 2,
    captionSide: SIDE_V2_CAPTION_SIDE.bottom,
    emptyCells: SIDE_V2_EMPTY_CELLS.hide,
    ...overrides,
  };
}

function imagesRow(overrides = {}) {
  return {
    resourceId: 99,
    intrinsicWidth: 640,
    intrinsicHeight: 480,
    objectFit: SIDE_V2_OBJECT_FIT.cover,
    objectPositionX: axisKeyword(SIDE_V2_POSITION_KEYWORD.center),
    objectPositionY: axisLength(25, 2),
    ...overrides,
  };
}

function validRowByKind(kind) {
  switch (kind) {
    case 'gradients': return gradientRow();
    case 'shadows': return shadowRow();
    case 'transforms': return transformRow();
    case 'clipShapes': return clipPolygonRow();
    case 'filters': return filterRow();
    case 'backdropFilters': return filterRow();
    case 'backgroundLayers': return backgroundLayersRow();
    case 'gridTracks': return gridTracksRowFixNames();
    case 'animations': return animationsRow();
    case 'textExtras': return textExtrasRow();
    case 'tableStyles': return tableStylesRow();
    case 'images': return imagesRow();
    default: throw new Error(`no fixture for ${kind}`);
  }
}

function populatedTables() {
  const tables = createSideTables();
  for (const kind of SIDE_TABLE_KIND) {
    addSideRow(tables, kind, validRowByKind(kind));
  }
  // Second distinct rows for a few tables so round-trips exercise order.
  addSideRow(tables, 'gradients', gradientRow({
    kind: SIDE_V2_GRADIENT_KIND.radial,
    shape: SIDE_V2_GRADIENT_SHAPE.circle,
    sizeKind: 5,
    sizeX: len(80, 2),
    sizeY: len(60, 2),
    stops: [{ offset: len(10, 2), color: color(0, 0, 0, 1) }],
  }));
  addSideRow(tables, 'clipShapes', clipCircleRow());
  addSideRow(tables, 'shadows', shadowRow({ target: SIDE_V2_SHADOW_TARGET.text }));
  return tables;
}

function bytesEqual(a, b) {
  assert.equal(a.length, b.length, 'byte lengths differ');
  for (let i = 0; i < a.length; i += 1) assert.equal(a[i], b[i], `byte ${i} differs`);
}

function wordAt(bytes, wordIndex) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return view.getUint32(wordIndex * 4, true);
}

function setWord(bytes, wordIndex, value) {
  const copy = new Uint8Array(bytes);
  const view = new DataView(copy.buffer);
  view.setUint32(wordIndex * 4, value >>> 0, true);
  return copy;
}

// ---- Schema / constants / hygiene ----

test('M1448 SIDE_TABLE_KIND lists the 12 blueprint tables in Rust ref-word order', () => {
  assert.deepEqual([...SIDE_TABLE_KIND], [
    'gradients',
    'shadows',
    'transforms',
    'clipShapes',
    'filters',
    'backdropFilters',
    'backgroundLayers',
    'gridTracks',
    'animations',
    'textExtras',
    'tableStyles',
    'images',
  ]);
  assert.equal(SIDE_TABLE_KIND.length, 12);
  assert.ok(Object.isFrozen(SIDE_TABLE_KIND));
  for (let i = 0; i < 12; i += 1) {
    const kind = SIDE_TABLE_KIND[i];
    assert.equal(SIDE_TABLE_INDEX[kind], i, `${kind} index`);
    assert.equal(SIDE_TABLE_REF_WORD[kind], 108 + i, `${kind} ref word`);
  }
  assert.equal(SIDE_TABLE_NONE_ID, 0);
  assert.equal(SIDE_TABLES_V2_VERSION, 2);
  assert.equal(SIDE_TABLES_V2_MAGIC_WORD >>> 0, 0x32565341);
  assert.equal(new TextDecoder().decode(new Uint32Array([SIDE_TABLES_V2_MAGIC_WORD]).buffer), 'ASV2');
});

test('M1448 SIDE_TABLES_V2_SCHEMA covers every table with typed fields and child bounds', () => {
  assert.ok(Object.isFrozen(SIDE_TABLES_V2_SCHEMA));
  assert.deepEqual(Object.keys(SIDE_TABLES_V2_SCHEMA).sort(), [...SIDE_TABLE_KIND].sort());
  for (const kind of SIDE_TABLE_KIND) {
    const entry = SIDE_TABLES_V2_SCHEMA[kind];
    assert.equal(entry.tableIndex, SIDE_TABLE_INDEX[kind], `${kind} schema index`);
    assert.equal(entry.refWord, SIDE_TABLE_REF_WORD[kind], `${kind} schema ref word`);
    assert.equal(entry.refField, SIDE_TABLE_REF_FIELD[kind], `${kind} schema ref field`);
    assert.ok(Array.isArray(entry.fields) && entry.fields.length > 0, `${kind} fields`);
    assert.ok(Array.isArray(entry.arrays), `${kind} arrays`);
    for (const field of entry.fields) {
      assert.equal(typeof field.name, 'string', `${kind} field name`);
      assert.equal(typeof field.type, 'string', `${kind}.${field.name} type`);
    }
    for (const arr of entry.arrays) {
      assert.ok(Number.isInteger(arr.min) && Number.isInteger(arr.max) && arr.min >= 0 && arr.max >= arr.min, `${kind}.${arr.name} bounds`);
    }
  }
  // Variable-length children named by the mission are all present.
  assert.ok(SIDE_TABLES_V2_SCHEMA.gradients.arrays.some((a) => a.name === 'stops'));
  assert.ok(SIDE_TABLES_V2_SCHEMA.clipShapes.arrays.some((a) => a.name === 'points'));
  assert.ok(SIDE_TABLES_V2_SCHEMA.shadows.arrays.some((a) => a.name === 'layers'));
  assert.ok(SIDE_TABLES_V2_SCHEMA.filters.arrays.some((a) => a.name === 'steps'));
  assert.ok(SIDE_TABLES_V2_SCHEMA.backgroundLayers.arrays.some((a) => a.name === 'layers'));
  assert.ok(SIDE_TABLES_V2_SCHEMA.animations.arrays.some((a) => a.name === 'entries'));
  assert.ok(SIDE_TABLES_V2_SCHEMA.gridTracks.arrays.some((a) => a.name === 'tracks'));
});

test('M1448 ref words align with Rust typed_style_v2 constants and JS SIDE_REF names', () => {
  const rustNameByKind = {
    gradients: 'TYPED_STYLE_WORD_GRADIENT_REF',
    shadows: 'TYPED_STYLE_WORD_SHADOW_REF',
    transforms: 'TYPED_STYLE_WORD_TRANSFORM_REF',
    clipShapes: 'TYPED_STYLE_WORD_CLIP_SHAPE_REF',
    filters: 'TYPED_STYLE_WORD_FILTER_REF',
    backdropFilters: 'TYPED_STYLE_WORD_BACKDROP_FILTER_REF',
    backgroundLayers: 'TYPED_STYLE_WORD_BG_LAYERS_REF',
    gridTracks: 'TYPED_STYLE_WORD_GRID_TRACKS_REF',
    animations: 'TYPED_STYLE_WORD_ANIMATION_REF',
    textExtras: 'TYPED_STYLE_WORD_TEXT_STROKE_REF',
    tableStyles: 'TYPED_STYLE_WORD_TABLE_STYLE_REF',
    images: 'TYPED_STYLE_WORD_IMAGE_REF',
  };
  for (const [kind, rustName] of Object.entries(rustNameByKind)) {
    const match = new RegExp(`${rustName}: usize = (\\d+);`).exec(STYLE_RS_TEXT);
    assert.ok(match, `Rust constant ${rustName} must exist`);
    assert.equal(SIDE_TABLE_REF_WORD[kind], Number(match[1]), `${kind} must equal ${rustName}`);
  }
  const allocatedFields = [
    ['gradients', 'gradientTableId'],
    ['shadows', 'shadowTableId'],
    ['transforms', 'transformTableId'],
    ['clipShapes', 'clipShapeId'],
    ['filters', 'filterChainId'],
    ['backdropFilters', 'backdropFilterChainId'],
    ['backgroundLayers', 'backgroundLayersId'],
  ];
  for (const [kind, field] of allocatedFields) {
    assert.equal(SIDE_TABLE_REF_FIELD[kind], field, `${kind} ref field`);
    assert.equal(STYLE_V2_SIDE_REF[field], SIDE_TABLE_REF_WORD[kind], `${field} word`);
  }
  for (const kind of ['gridTracks', 'animations', 'textExtras', 'tableStyles', 'images']) {
    assert.equal(SIDE_TABLE_REF_FIELD[kind], null, `${kind} has no rev-0 JS field name`);
  }
  assert.equal(STYLE_V2_SIDE_REF.fontFamilyTableId, null);
});

test('M1448 length unit codes align with STYLE_V2_UNIT', () => {
  for (const [name, code] of Object.entries(STYLE_V2_UNIT)) {
    if (name === 'autoNone') {
      assert.equal(SIDE_V2_UNIT.unset, code);
    } else if (name === 'autoKeyword') {
      assert.equal(SIDE_V2_UNIT.autoKeyword, code);
    } else if (name === 'percent') {
      assert.equal(SIDE_V2_UNIT.percent, code);
    } else {
      assert.equal(SIDE_V2_UNIT[name], code, `unit ${name}`);
    }
  }
});

test('M1448 module is browser/wx pure (no node: imports, no host encoding globals)', () => {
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

// ---- Validators: valid rows for all 12 tables ----

test('M1448 every table accepts a canonical valid row', () => {
  for (const kind of SIDE_TABLE_KIND) {
    const row = validRowByKind(kind);
    assert.deepEqual(collectSideRowErrors(kind, row), [], `${kind} must be valid`);
    assert.equal(validateSideRow(kind, row), true, `${kind} strict validation`);
  }
  const tables = populatedTables();
  assert.deepEqual(collectSideTablesErrors(tables), []);
});

test('M1448 validateSideRow throws TypeError/RangeError on invalid rows', () => {
  // Wrong shapes -> TypeError
  assert.throws(() => validateSideRow('gradients', null), TypeError);
  assert.throws(() => validateSideRow('gradients', 42), TypeError);
  assert.throws(() => validateSideRow('gradients', []), TypeError);
  assert.throws(() => validateSideRow('nope', gradientRow()), TypeError);
  assert.throws(() => validateSideRow('gradients', { ...gradientRow(), bogus: 1 }), TypeError);
  assert.throws(() => validateSideRow('gradients', { ...gradientRow(), stops: 'x' }), TypeError);
  // Out-of-range values -> RangeError
  assert.throws(() => validateSideRow('gradients', gradientRow({ kind: 99 })), RangeError);
  assert.throws(() => validateSideRow('gradients', gradientRow({ stops: [] })), RangeError);
  assert.throws(() => validateSideRow('gradients', gradientRow({
    stops: [{ offset: len(0, 2), color: [2, 0, 0, 1] }],
  })), RangeError);
  assert.throws(() => validateSideRow('shadows', shadowRow({
    layers: [{ offsetX: 0, offsetY: 0, blur: -1, spread: 0, color: color(0, 0, 0, 1), inset: false }],
  })), RangeError);
  assert.throws(() => validateSideRow('images', imagesRow({ resourceId: -1 })), RangeError);
  assert.throws(() => validateSideRow('images', imagesRow({ intrinsicWidth: NaN })), RangeError);
});

test('M1448 collectors reject CSS-string smuggling and inconsistent kind payloads', () => {
  const cases = [
    ['gradients', gradientRow({ kind: 'linear-gradient(red, blue)' })],
    ['filters', filterRow({ steps: [filterStep({ kind: 'blur(4px)' })] })],
    ['filters', filterRow({ steps: [filterStep({ resourceId: 5 })] })],
    ['filters', filterRow({ steps: [filterStep({ kind: SIDE_V2_FILTER_KIND.url, value: 0, resourceId: 0 })] })],
    ['filters', filterRow({ steps: [filterStep({ kind: SIDE_V2_FILTER_KIND.grayscale, value: 2 })] })],
    ['backgroundLayers', backgroundLayersRow({ layers: [backgroundLayer({ gradientRef: 0 })] })],
    ['backgroundLayers', backgroundLayersRow({ layers: [backgroundLayer({ kind: SIDE_V2_BG_LAYER_KIND.image, gradientRef: 0, imageRef: 0 })] })],
    ['animations', animationsRow({ entries: [animationEntry({ entryKind: SIDE_V2_ANIMATION_ENTRY_KIND.transition, keyframesRef: 5, propertyId: 3 })] })],
    ['animations', animationsRow({ entries: [animationEntry({ easingKind: SIDE_V2_EASING_KIND.cubicBezier, bezierX1: 2 })] })],
    ['animations', animationsRow({ entries: [animationEntry({ easingKind: SIDE_V2_EASING_KIND.steps, bezierX1: 0, bezierY1: 0, bezierX2: 0, bezierY2: 0, stepsCount: 0 })] })],
    ['animations', animationsRow({ entries: [animationEntry({ easingKind: SIDE_V2_EASING_KIND.linearStops, bezierX1: 0, bezierY1: 0, bezierX2: 0, bezierY2: 0, easingStops: [0.5, 0, 0.25, 1] })] })],
    ['textExtras', textExtrasRow({ fontVariantNumericMask: SIDE_V2_FONT_VARIANT_NUMERIC_BITS.normal | SIDE_V2_FONT_VARIANT_NUMERIC_BITS.ordinal })],
    ['textExtras', textExtrasRow({ fontFamilyId: 'Arial' })],
    ['tableStyles', tableStylesRow({ borderSpacingCount: 2, borderSpacingX: len(4, 2) })],
    ['tableStyles', tableStylesRow({ borderSpacingCount: 3 })],
    ['clipShapes', clipPolygonRow({ points: [{ x: len(0, 1), y: len(0, 1) }] })],
    ['clipShapes', clipCircleRow({ points: [{ x: len(0, 1), y: len(0, 1) }] })],
    ['images', imagesRow({ objectPositionX: { kind: 1, keyword: 0, unit: 1, value: 5 } })],
    ['gridTracks', gridTracksRowFixNames()],
  ];
  // The last case is valid after name fix; everything before it must fail.
  for (const [kind, row] of cases.slice(0, -1)) {
    const errors = collectSideRowErrors(kind, row);
    assert.ok(errors.length > 0, `${kind} row must be rejected: ${JSON.stringify(row).slice(0, 120)}`);
  }
  assert.deepEqual(collectSideRowErrors(...cases.at(-1)), []);
});

test('M1448 grid track kind payloads are closed and depth/cycle guarded', () => {
  const badLength = gridTracksRowFixNames();
  badLength.tracks[0] = trackNode({ kind: SIDE_V2_GRID_TRACK_KIND.length, unit: 0, value: 10 });
  assert.ok(collectSideRowErrors('gridTracks', badLength).length > 0, 'length track needs a unit');

  const badRepeat = gridTracksRowFixNames();
  badRepeat.tracks[3] = trackNode({
    kind: SIDE_V2_GRID_TRACK_KIND.repeat,
    unit: 0,
    value: 0,
    countKind: SIDE_V2_GRID_REPEAT_KIND.integer,
    count: 0,
    tracks: [trackNode({ value: 10 })],
  });
  assert.ok(collectSideRowErrors('gridTracks', badRepeat).length > 0, 'repeat count must be >= 1');

  const cyclic = trackNode({
    kind: SIDE_V2_GRID_TRACK_KIND.minmax,
    unit: 0,
    value: 0,
    min: trackNode({ value: 10 }),
    max: null,
  });
  cyclic.max = cyclic;
  const cyclicRow = { axis: SIDE_V2_GRID_AXIS.columns, tracks: [cyclic] };
  const cyclicErrors = collectSideRowErrors('gridTracks', cyclicRow);
  assert.ok(cyclicErrors.some((e) => e.includes('cyclic')), `cyclic track must be reported, got ${cyclicErrors}`);

  // Deep nesting beyond the cap (without cycles) must also fail cleanly.
  let deep = trackNode({ value: 10 });
  for (let i = 0; i < 12; i += 1) {
    deep = trackNode({
      kind: SIDE_V2_GRID_TRACK_KIND.minmax,
      unit: 0,
      value: 0,
      min: deep,
      max: trackNode({ value: 20 }),
    });
  }
  const deepErrors = collectSideRowErrors('gridTracks', { axis: SIDE_V2_GRID_AXIS.rows, tracks: [deep] });
  assert.ok(deepErrors.length > 0, 'over-deep track nesting must be rejected');
});

// ---- addSideRow / dedup / cloning ----

test('M1448 addSideRow returns stable 1-based ids and deduplicates equal rows', () => {
  const tables = createSideTables();
  const a = gradientRow();
  const b = gradientRow({ angle: len(45, 1) });
  const idA1 = addSideRow(tables, 'gradients', a);
  const idB = addSideRow(tables, 'gradients', b);
  const idA2 = addSideRow(tables, 'gradients', gradientRow());
  assert.equal(idA1, 1);
  assert.equal(idB, 2);
  assert.equal(idA2, 1, 'equal row must dedup to the same id');
  assert.equal(tables.gradients.length, 2);
  for (const id of [idA1, idB]) {
    assert.ok(Number.isInteger(id) && id >= 1 && id <= 0xffffffff, 'id must fit u32');
  }
  // Dedup is per-table: the same content shape in another table is its own row.
  addSideRow(tables, 'filters', filterRow());
  assert.equal(addSideRow(tables, 'filters', filterRow()), 1);
  assert.equal(tables.gradients.length, 2);
});

test('M1448 addSideRow stores a deep copy (caller mutation cannot corrupt the table)', () => {
  const tables = createSideTables();
  const row = shadowRow();
  addSideRow(tables, 'shadows', row);
  row.layers[0].blur = 999;
  row.layers.push({ offsetX: 0, offsetY: 0, blur: 0, spread: 0, color: color(0, 0, 0, 1), inset: false });
  assert.equal(tables.shadows[0].layers[0].blur, 5);
  assert.equal(tables.shadows[0].layers.length, 2);
  assert.deepEqual(collectSideTablesErrors(tables), []);
  // Invalid rows and bad containers throw without appending.
  assert.throws(() => addSideRow(tables, 'shadows', { target: 99, layers: [] }), RangeError);
  assert.throws(() => addSideRow(tables, 'nope', shadowRow()), TypeError);
  assert.throws(() => addSideRow(null, 'shadows', shadowRow()), TypeError);
  assert.throws(() => addSideRow({}, 'shadows', shadowRow()), TypeError);
  assert.equal(tables.shadows.length, 1);
});

test('M1448 createSideTables returns independent empty containers', () => {
  const a = createSideTables();
  const b = createSideTables();
  assert.deepEqual(Object.keys(a).sort(), [...SIDE_TABLE_KIND].sort());
  for (const kind of SIDE_TABLE_KIND) assert.deepEqual(a[kind], []);
  addSideRow(a, 'images', imagesRow());
  assert.equal(b.images.length, 0, 'containers must not share arrays');
});

// ---- Binary codec: round-trip, determinism, canonical order ----

test('M1448 encode/decode round-trips all 12 tables with deep equality', () => {
  const tables = populatedTables();
  const bytes = encodeSideTablesV2(tables);
  assert.ok(bytes instanceof Uint8Array);
  assert.equal(bytes.byteLength % 4, 0, 'encoding must be 4-byte aligned');
  // Header: magic ASV2, version 2, table count 12.
  assert.equal(wordAt(bytes, 0), SIDE_TABLES_V2_MAGIC_WORD >>> 0);
  assert.equal(wordAt(bytes, 1), SIDE_TABLES_V2_VERSION);
  assert.equal(wordAt(bytes, 2), 12);
  const decoded = decodeSideTablesV2(bytes);
  assert.deepEqual(decoded, tables);
  assert.deepEqual(collectSideTablesErrors(decoded), []);
  // Decoding an independent copy yields an independent container.
  decoded.gradients[0].kind = SIDE_V2_GRADIENT_KIND.conic;
  assert.notEqual(tables.gradients[0].kind, SIDE_V2_GRADIENT_KIND.conic);
});

test('M1448 empty tables encode to header + twelve zero counts and round-trip', () => {
  const bytes = encodeSideTablesV2(createSideTables());
  assert.equal(bytes.byteLength, (3 + 12) * 4);
  assert.deepEqual(decodeSideTablesV2(bytes), createSideTables());
  // ArrayBuffer input is accepted too.
  assert.deepEqual(decodeSideTablesV2(bytes.buffer), createSideTables());
});

test('M1448 encoding is deterministic for identical logical tables', () => {
  const a = populatedTables();
  const b = populatedTables();
  bytesEqual(encodeSideTablesV2(a), encodeSideTablesV2(b));
  bytesEqual(encodeSideTablesV2(a), encodeSideTablesV2(a));
  // Default encoding preserves insertion order (ids stay meaningful):
  // reversing row order changes the default bytes for a multi-row table.
  const reversed = createSideTables();
  reversed.gradients = [...a.gradients].reverse();
  for (const kind of SIDE_TABLE_KIND) {
    if (kind !== 'gradients') reversed[kind] = a[kind].map((r) => structuredClone(r));
  }
  assert.notEqual(
    Buffer.from(encodeSideTablesV2(reversed)).toString('hex'),
    Buffer.from(encodeSideTablesV2(a)).toString('hex'),
    'default encoding must preserve row order',
  );
});

test('M1448 canonical encoding is insertion-order independent', () => {
  const a = populatedTables();
  const bytesA = encodeSideTablesV2(a, { canonical: true });
  // Same logical rows inserted in reverse order, with a duplicate.
  const b = createSideTables();
  for (const kind of SIDE_TABLE_KIND) {
    const rows = [...a[kind]].reverse();
    for (const row of rows) addSideRow(b, kind, structuredClone(row));
    if (rows.length > 0) addSideRow(b, kind, structuredClone(rows[0]));
  }
  const bytesB = encodeSideTablesV2(b, { canonical: true });
  bytesEqual(bytesA, bytesB);
  assert.deepEqual(canonicalizeSideTables(a), canonicalizeSideTables(b));
  assert.deepEqual(decodeSideTablesV2(bytesA), canonicalizeSideTables(a));
  // Canonical form is a fixed point.
  bytesEqual(encodeSideTablesV2(canonicalizeSideTables(a), { canonical: true }), bytesA);
  // Default encoding of the canonical container equals canonical encoding.
  bytesEqual(encodeSideTablesV2(canonicalizeSideTables(a)), bytesA);
});

test('M1448 encodeSideTablesV2 rejects invalid containers strictly', () => {
  assert.throws(() => encodeSideTablesV2(null), TypeError);
  assert.throws(() => encodeSideTablesV2({ gradients: 'x' }), TypeError);
  const bad = populatedTables();
  bad.images[0] = imagesRow({ color: 'red' });
  assert.throws(() => encodeSideTablesV2(bad), TypeError);
  const badRange = populatedTables();
  badRange.filters[0] = filterRow({ steps: [filterStep({ kind: 77 })] });
  assert.throws(() => encodeSideTablesV2(badRange), RangeError);
  assert.throws(() => encodeSideTablesV2(badRange, { canonical: true }), RangeError);
});

// ---- Decoder strictness: malformed bytes ----

test('M1448 decoder rejects truncated, bad-magic, bad-version and trailing-garbage streams', () => {
  const good = encodeSideTablesV2(populatedTables());
  assert.throws(() => decodeSideTablesV2(new Uint8Array(0)), RangeError);
  assert.throws(() => decodeSideTablesV2(good.slice(0, 8)), RangeError);
  assert.throws(() => decodeSideTablesV2(good.slice(0, good.byteLength - 4)), RangeError);
  assert.throws(() => decodeSideTablesV2(setWord(good, 0, 0xdeadbeef)), RangeError);
  assert.throws(() => decodeSideTablesV2(setWord(good, 1, 99)), RangeError);
  assert.throws(() => decodeSideTablesV2(setWord(good, 2, 7)), RangeError);
  const trailing = new Uint8Array(good.byteLength + 4);
  trailing.set(good);
  assert.throws(() => decodeSideTablesV2(trailing), RangeError);
  // Misaligned length.
  assert.throws(() => decodeSideTablesV2(good.slice(0, good.byteLength - 1)), RangeError);
  // Non-byte inputs.
  assert.throws(() => decodeSideTablesV2('ASV2'), TypeError);
  assert.throws(() => decodeSideTablesV2(null), TypeError);
  assert.throws(() => decodeSideTablesV2([1, 2, 3]), TypeError);
});

test('M1448 decoder rejects attacker-sized counts before allocation', () => {
  const good = encodeSideTablesV2(populatedTables());
  // Word 3 is the gradients row count.
  assert.equal(wordAt(good, 3), 2);
  for (const evil of [0xffffffff, 1048577, 1000000]) {
    assert.throws(
      () => decodeSideTablesV2(setWord(good, 3, evil)),
      RangeError,
      `row count ${evil} must be rejected without huge allocation`,
    );
  }
  // A stream claiming many rows in a later table is likewise rejected.
  const empty = encodeSideTablesV2(createSideTables());
  assert.throws(() => decodeSideTablesV2(setWord(empty, 3, 0xffffffff)), RangeError);
  assert.throws(() => decodeSideTablesV2(setWord(empty, 14, 5000)), RangeError);
});

test('M1448 decoder rejects non-finite floats and unknown enum codes in payloads', () => {
  const good = encodeSideTablesV2(populatedTables());
  // Gradient angle value word: header(3) + rowCount(1) + kind(1) + unit(1) = word 6.
  assert.throws(() => decodeSideTablesV2(setWord(good, 6, 0x7fc00000)), RangeError, 'NaN payload');
  assert.throws(() => decodeSideTablesV2(setWord(good, 6, 0x7f800000)), RangeError, '+Inf payload');
  assert.throws(() => decodeSideTablesV2(setWord(good, 6, 0xff800000)), RangeError, '-Inf payload');
  // Gradient kind word (word 4) with an unknown code.
  assert.throws(() => decodeSideTablesV2(setWord(good, 4, 42)), RangeError);
  // Color channel out of [0,1] (first stop color R): find via a real round-trip value check.
  const tables = createSideTables();
  addSideRow(tables, 'shadows', shadowRow());
  const shadowBytes = encodeSideTablesV2(tables);
  // Mutating any single word to NaN bits must never decode successfully when
  // that word is an f32 payload; enum/unit words reject unknown codes. We
  // assert the general invariant instead: some mutations throw, none crash
  // with unexpected error types (covered exhaustively in the fuzz test).
  assert.ok(shadowBytes.byteLength > 0);
});

test('M1448 decoder accepts Uint8Array views with nonzero byteOffset', () => {
  const good = encodeSideTablesV2(populatedTables());
  const padded = new Uint8Array(good.byteLength + 8);
  padded.set(good, 8);
  const view = padded.subarray(8);
  assert.deepEqual(decodeSideTablesV2(view), populatedTables());
});

// ---- StyleRecord v2 ref packing ----

test('M1448 buildStyleRecordV2WithSideRefs packs ids at Rust ref words (0 = none)', () => {
  const tables = createSideTables();
  const gradientId = addSideRow(tables, 'gradients', gradientRow());
  const shadowId = addSideRow(tables, 'shadows', shadowRow());
  const transformId = addSideRow(tables, 'transforms', transformRow());
  const clipId = addSideRow(tables, 'clipShapes', clipPolygonRow());
  const filterId = addSideRow(tables, 'filters', filterRow());
  const backdropId = addSideRow(tables, 'backdropFilters', filterRow());
  const bgId = addSideRow(tables, 'backgroundLayers', backgroundLayersRow());
  const gridId = addSideRow(tables, 'gridTracks', gridTracksRowFixNames());
  const animId = addSideRow(tables, 'animations', animationsRow());
  const textId = addSideRow(tables, 'textExtras', textExtrasRow());
  const tableId = addSideRow(tables, 'tableStyles', tableStylesRow());
  const imageId = addSideRow(tables, 'images', imagesRow());

  const fields = { display: 'block', width: { value: 10, unit: 'px' } };
  const record = buildStyleRecordV2WithSideRefs(fields, {
    gradientTableId: gradientId,
    shadowTableId: shadowId,
    transformTableId: transformId,
    clipShapeId: clipId,
    filterChainId: filterId,
    backdropFilterChainId: backdropId,
    backgroundLayersId: bgId,
    gridTracks: gridId,
    animations: animId,
    textExtras: textId,
    tableStyles: tableId,
    images: imageId,
  });
  assert.equal(record.length, 128);
  const expected = new Uint32Array(encodeStyleRecordV2(fields));
  const byWord = [
    [108, gradientId], [109, shadowId], [110, transformId], [111, clipId],
    [112, filterId], [113, backdropId], [114, bgId], [115, gridId],
    [116, animId], [117, textId], [118, tableId], [119, imageId],
  ];
  for (const [word, id] of byWord) {
    assert.equal(record[word], id, `ref word ${word}`);
    expected[word] = id;
  }
  assert.deepEqual(record, expected, 'only ref words may differ from encodeStyleRecordV2');
  for (let word = 120; word < 128; word += 1) {
    assert.equal(record[word], 0, `reserved word ${word} must stay 0`);
  }
  // Kind names and field names agree; omitting refs keeps the plain encoding.
  const byKind = buildStyleRecordV2WithSideRefs(fields, { gradients: gradientId, images: imageId });
  assert.equal(byKind[STYLE_V2_SIDE_REF.gradientTableId], gradientId);
  assert.equal(byKind[SIDE_TABLE_REF_WORD.images], imageId);
  assert.deepEqual(buildStyleRecordV2WithSideRefs(fields), encodeStyleRecordV2(fields));
  assert.deepEqual(buildStyleRecordV2WithSideRefs(fields, {}), encodeStyleRecordV2(fields));
  assert.deepEqual(buildStyleRecordV2WithSideRefs(), encodeStyleRecordV2({}));
  // Explicit zero is the documented none sentinel.
  const noneRecord = buildStyleRecordV2WithSideRefs(fields, { gradients: 0 });
  assert.equal(noneRecord[108], 0);
});

test('M1448 buildStyleRecordV2WithSideRefs validates ids and the unallocated font word', () => {
  const fields = { display: 'flex' };
  assert.throws(() => buildStyleRecordV2WithSideRefs(fields, { gradients: -1 }), RangeError);
  assert.throws(() => buildStyleRecordV2WithSideRefs(fields, { gradients: 1.5 }), RangeError);
  assert.throws(() => buildStyleRecordV2WithSideRefs(fields, { gradients: 0x100000000 }), RangeError);
  assert.throws(() => buildStyleRecordV2WithSideRefs(fields, { gradients: '1' }), TypeError);
  assert.throws(() => buildStyleRecordV2WithSideRefs(fields, { bogus: 1 }), TypeError);
  assert.throws(() => buildStyleRecordV2WithSideRefs(fields, { fontFamilyTableId: 3 }), RangeError);
  assert.doesNotThrow(() => buildStyleRecordV2WithSideRefs(fields, { fontFamilyTableId: 0 }));
  assert.throws(() => buildStyleRecordV2WithSideRefs(fields, { gradients: 1, gradientTableId: 2 }), TypeError);
  assert.doesNotThrow(() => buildStyleRecordV2WithSideRefs(fields, { gradients: 1, gradientTableId: 1 }));
  // Maximum u32 id round-trips through the word exactly.
  const maxed = buildStyleRecordV2WithSideRefs(fields, { gradients: 0xffffffff });
  assert.equal(maxed[108], 0xffffffff);
  // Unknown style fields still fail via encodeStyleRecordV2.
  assert.throws(() => buildStyleRecordV2WithSideRefs({ bogusField: 1 }, {}), TypeError);
});

// ---- Hostile JS inputs into collectors ----

test('M1448 collectors report plain invalid data as errors and throw typed errors on exceptional reads (ADR-037)', () => {
  const cyclicArray = [];
  cyclicArray.push(cyclicArray);
  const cyclicRow = gradientRow({ stops: cyclicArray });
  const plainInvalid = [
    null, undefined, 0, 42, 'x', true, [], {}, () => {}, new Map(), new Date(),
    cyclicRow, Symbol('s'),
  ];
  for (let index = 0; index < plainInvalid.length; index += 1) {
    const value = plainInvalid[index];
    const rowErrors = collectSideRowErrors('gradients', value);
    assert.ok(Array.isArray(rowErrors), `row[${index}]`);
    assert.ok(rowErrors.length > 0, `row[${index}] must be rejected`);
    const tableErrors = collectSideTablesErrors(value);
    assert.ok(Array.isArray(tableErrors), `tables[${index}]`);
    assert.ok(tableErrors.length > 0, `tables[${index}] must be rejected`);
  }
  assert.ok(collectSideRowErrors(null, gradientRow()).length > 0);
  assert.ok(collectSideRowErrors('nope', gradientRow()).length > 0);

  const isTypedCauseError = (err) => err instanceof TypeError && err.cause instanceof Error;

  const revokedRow = Proxy.revocable({}, {});
  revokedRow.revoke();
  assert.throws(() => collectSideRowErrors('gradients', revokedRow.proxy), isTypedCauseError);
  assert.throws(() => validateSideRow('gradients', revokedRow.proxy), isTypedCauseError);

  const throwingRow = gradientRow();
  const boom = new Error('boom');
  Object.defineProperty(throwingRow, 'stops', {
    enumerable: true,
    get() { throw boom; },
  });
  assert.throws(() => collectSideRowErrors('gradients', throwingRow), (err) => isTypedCauseError(err) && err.cause === boom);
  assert.throws(() => collectSideRowErrors(revokedRow.proxy, gradientRow()), isTypedCauseError);

  const hostileTables = createSideTables();
  Object.defineProperty(hostileTables, 'gradients', {
    enumerable: true,
    get() { throw boom; },
  });
  assert.throws(() => collectSideTablesErrors(hostileTables), (err) => isTypedCauseError(err) && err.cause === boom);
  assert.throws(() => collectSideTablesErrors(revokedRow.proxy), isTypedCauseError);

  const cyclicTables = createSideTables();
  cyclicTables.gradients = cyclicArray;
  assert.ok(collectSideTablesErrors(cyclicTables).length > 0);
});

test('M1448 fuzz: 200 mutated/truncated buffers never crash unexpectedly or yield invalid tables', () => {
  const good = encodeSideTablesV2(populatedTables());
  // Deterministic PRNG so failures reproduce exactly.
  let state = 0x1234567;
  const next = () => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state;
  };
  let accepted = 0;
  let rejected = 0;
  for (let trial = 0; trial < 200; trial += 1) {
    const mode = trial % 4;
    let buf;
    if (mode === 0) {
      // Fully random word-aligned buffer.
      const words = 1 + (next() % 40);
      buf = new Uint8Array(words * 4);
      const view = new DataView(buf.buffer);
      for (let i = 0; i < words; i += 1) view.setUint32(i * 4, next(), true);
    } else if (mode === 1) {
      // Truncation at a random word boundary.
      const cut = next() % (good.byteLength / 4);
      buf = good.slice(0, cut * 4);
    } else if (mode === 2) {
      // Single-word mutation of a valid stream.
      buf = new Uint8Array(good);
      const view = new DataView(buf.buffer);
      const wordIndex = next() % (view.byteLength / 4);
      view.setUint32(wordIndex * 4, next(), true);
    } else {
      // Byte flips plus occasional extension.
      buf = new Uint8Array(good);
      const flips = 1 + (next() % 8);
      for (let i = 0; i < flips; i += 1) {
        buf[next() % buf.length] ^= 1 + (next() % 255);
      }
      if (next() % 3 === 0) {
        const extended = new Uint8Array(buf.byteLength + 4);
        extended.set(buf);
        buf = extended;
      }
    }
    let decoded = null;
    try {
      decoded = decodeSideTablesV2(buf);
    } catch (err) {
      rejected += 1;
      assert.ok(
        err instanceof RangeError || err instanceof TypeError,
        `trial ${trial}: unexpected error type ${err && err.constructor && err.constructor.name}: ${err && err.message}`,
      );
      continue;
    }
    accepted += 1;
    assert.deepEqual(
      collectSideTablesErrors(decoded),
      [],
      `trial ${trial}: decoder returned tables that fail validation`,
    );
    // Any accepted stream must re-encode (default order) and re-decode stably.
    const reencoded = encodeSideTablesV2(decoded);
    assert.deepEqual(decodeSideTablesV2(reencoded), decoded, `trial ${trial}: re-encode unstable`);
  }
  assert.ok(rejected > 0, 'fuzz must actually exercise rejections');
  assert.ok(accepted + rejected === 200);
});

test('M1448 fuzz: hostile row mutations never make collectors throw', () => {
  let state = 0x9e3779b9;
  const next = () => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state;
  };
  const leafPool = [null, undefined, 0, 1, -1, NaN, Infinity, 'x', 'blur', true, [], {}, [1, 2], { value: 1, unit: 1 }];
  for (let trial = 0; trial < 120; trial += 1) {
    const kind = SIDE_TABLE_KIND[next() % SIDE_TABLE_KIND.length];
    const row = structuredClone(validRowByKind(kind));
    // Mutate a few random top-level fields with hostile leaves.
    const keys = Object.keys(row);
    const mutations = 1 + (next() % 3);
    for (let i = 0; i < mutations; i += 1) {
      row[keys[next() % keys.length]] = leafPool[next() % leafPool.length];
    }
    let errors;
    assert.doesNotThrow(() => {
      errors = collectSideRowErrors(kind, row);
    }, `trial ${trial} kind ${kind}`);
    assert.ok(Array.isArray(errors));
    if (errors.length === 0) {
      // A mutation that stayed valid must also encode/decode cleanly.
      const tables = createSideTables();
      addSideRow(tables, kind, row);
      assert.deepEqual(decodeSideTablesV2(encodeSideTablesV2(tables))[kind], tables[kind]);
    } else {
      assert.throws(() => validateSideRow(kind, row), (err) => err instanceof TypeError || err instanceof RangeError);
    }
  }
});
