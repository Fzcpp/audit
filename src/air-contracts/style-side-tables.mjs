/**
 * StyleRecord v2 typed side tables: schema, validators and binary codec.
 *
 * Blueprint: `docs/ARCHITECTURE-NO-COMPROMISE.md` section 3.2.1. Every value
 * that cannot live in the fixed 128-word StyleRecord v2 (`style-record-v2.mjs`,
 * Rust `typed_style_v2` in `crates/audit-layout-kernel/src/style.rs`) is
 * interned here as a typed row in one of 12 side tables, addressed from a
 * record ref word by a 1-based u32 id (id 0 = none, matching the Rust ref
 * slots at words 108..119). Rows carry numbers, booleans and enum codes only:
 * colors are `[r, g, b, a]` f32 channels in 0..1, lengths are
 * `{ value, unit }` pairs with a unit enum code, angles are
 * `{ value, unit }` pairs with an angle-unit code, and every name-like datum
 * (keyframe name, image/resource url, font family, CSS property name, grid
 * line name) is a u32 interned id where 0 means none. There are no CSS source
 * strings anywhere in a row.
 *
 * The 12 tables, in binary order (table index = Rust ref word - 108):
 *   gradients, shadows, transforms, clipShapes, filters, backdropFilters,
 *   backgroundLayers, gridTracks, animations, textExtras, tableStyles, images
 *
 * `flexExtras` is deliberately NOT a side table: flex-basis, align-self /
 * align-content, order, justify-self, aspect-ratio, vertical-align and the
 * other flex-adjacent values are record-slot preferred and already live in
 * the 128-word StyleRecord v2 layout words (see `FLEX_EXTRAS_RECORD_FIELDS`).
 * Only data that needs a variable-length or nested typed payload gets a
 * side-table row.
 *
 * Ref-word alignment: Rust `typed_style_v2` pre-assigns all twelve ref words
 * 108..119. The JS `STYLE_V2_SIDE_REF` table in rev 0 allocates names for
 * the first seven (words 108..114) and leaves `fontFamilyTableId` null
 * (unallocated). `SIDE_TABLE_REF_WORD` therefore maps every kind to its Rust
 * word, while `SIDE_TABLE_REF_FIELD` maps only the seven JS-allocated kinds
 * to their `STYLE_V2_SIDE_REF` field name (the rest are null until a schema
 * rev bump allocates JS names). `buildStyleRecordV2WithSideRefs` packs ids
 * into a record on either naming scheme; a nonzero `fontFamilyTableId` is
 * rejected because rev 0 has no word for it.
 *
 * Domain shapes mirror `side-records.mjs` validators (shadow layers, filter
 * chains, clip-path symbolics, grid tracks, animation/transition records,
 * text-stroke, table style, background layers) re-expressed in typed numeric
 * form, so both contracts describe the same producer information. Timing
 * keywords, directions, fill modes, table enums and friends are enum codes
 * whose numeric values are pinned by the exported code tables below.
 *
 * Binary format (`encodeSideTablesV2`, little-endian, 4-byte aligned):
 *   word 0: magic "ASV2" (0x32565341)
 *   word 1: format version (SIDE_TABLES_V2_VERSION = 1)
 *   word 2: table count (SIDE_TABLE_KIND.length = 12)
 *   then, per table in SIDE_TABLE_KIND order:
 *     u32 row count, followed by each row encoded field-by-field in schema
 *     order. Every primitive (u32/i32/f32/bool/enum) is one word, a length or
 *     angle is two words (unit code, f32 value), a color is four f32 words,
 *     and every variable-length child array is a u32 element count followed
 *     by the elements. The stream ends exactly at the last row: trailing
 *     words are rejected by the decoder.
 *
 * Determinism: encoding is a pure function of the logical rows. The default
 * encoding preserves row order (row index + 1 is the public id, so default
 * encoding never reorders). `canonicalizeSideTables` deduplicates rows by
 * canonical encoded content and sorts each table by encoded row bytes;
 * `encodeSideTablesV2(tables, { canonical: true })` encodes that normalized
 * form, giving byte-identical output for the same logical set in any
 * insertion order. Ids taken from a canonicalized table are only valid for
 * that canonical table.
 *
 * Decoders-side safety: `decodeSideTablesV2` validates every count against
 * the remaining word count before allocating, rejects non-finite f32
 * payloads, unknown enum codes and trailing data, and validates every
 * decoded row before returning. Collectors (`collectSideRowErrors`,
 * `collectSideTablesErrors`) never throw, including on revoked proxies,
 * throwing getters and cyclic structures; the strict entry points
 * (`validateSideRow`, `addSideRow`, encoders) throw TypeError for shape
 * problems and RangeError for out-of-range values.
 *
 * This module is a pure JS leaf for browser and WeChat mini-game bundles:
 * zero host imports, zero DOM dependency, zero host encoding globals.
 */

import {
  STYLE_RECORD_V2_STRIDE_WORDS,
  STYLE_V2_ENUM,
  STYLE_V2_SIDE_REF,
  encodeStyleRecordV2,
} from './style-record-v2.mjs';

export const SIDE_TABLES_V2_MAGIC_WORD = 0x32565341;
export const SIDE_TABLES_V2_VERSION = 1;
export const SIDE_TABLE_NONE_ID = 0;
export const SIDE_TABLES_V2_MAX_ROWS_PER_TABLE = 1048576;
export const SIDE_TABLES_V2_MAX_CHILDREN = 4096;
export const SIDE_TABLES_V2_MAX_TRACK_DEPTH = 8;

/** The 12 blueprint side tables, in binary (and Rust ref word) order. */
export const SIDE_TABLE_KIND = Object.freeze([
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

/**
 * Fields that stay in StyleRecord v2 record slots instead of a side table
 * (blueprint section 3.2.1: flexExtras is record-slot preferred). This list
 * is documentation only; the words themselves are owned by
 * `style-record-v2.mjs` (`STYLE_V2_WORD`) and the Rust layout decoder.
 */
export const FLEX_EXTRAS_RECORD_FIELDS = Object.freeze([
  'flexBasis',
  'flexGrow',
  'flexShrink',
  'flexDirection',
  'flexWrap',
  'order',
  'justifyContent',
  'alignItems',
  'alignSelf',
  'alignContent',
  'justifyItems',
  'justifySelf',
  'aspectRatio',
  'verticalAlign',
  'float',
  'clear',
  'textOverflow',
  'textDecoration',
  'objectFit',
  'objectPosition',
]);

/** Kind -> table index in the binary stream (0..11). */
export const SIDE_TABLE_INDEX = Object.freeze(
  Object.fromEntries(SIDE_TABLE_KIND.map((kind, index) => [kind, index])),
);

/** Kind -> Rust `typed_style_v2` ref word (108..119), 0 = none semantics. */
export const SIDE_TABLE_REF_WORD = Object.freeze(
  Object.fromEntries(SIDE_TABLE_KIND.map((kind, index) => [kind, 108 + index])),
);

/**
 * Kind -> JS `STYLE_V2_SIDE_REF` field name, or null when rev 0 has not
 * allocated a JS name for the Rust word yet (words 115..119).
 */
const REF_FIELD_BY_KIND = Object.freeze({
  gradients: 'gradientTableId',
  shadows: 'shadowTableId',
  transforms: 'transformTableId',
  clipShapes: 'clipShapeId',
  filters: 'filterChainId',
  backdropFilters: 'backdropFilterChainId',
  backgroundLayers: 'backgroundLayersId',
  gridTracks: null,
  animations: null,
  textExtras: null,
  tableStyles: null,
  images: null,
});
export const SIDE_TABLE_REF_FIELD = REF_FIELD_BY_KIND;

// ---- Enum code tables (row fields carry these codes, never keywords) ----

/** Length unit codes, aligned with `STYLE_V2_UNIT` in style-record-v2.mjs. */
export const SIDE_V2_UNIT = Object.freeze({
  unset: 0,
  px: 1,
  percent: 2,
  em: 3,
  rem: 4,
  vw: 5,
  vh: 6,
  autoKeyword: 7,
});

/** Angle unit codes for gradient angles and hue-rotate values. */
export const SIDE_V2_ANGLE_UNIT = Object.freeze({
  unset: 0,
  deg: 1,
  rad: 2,
  grad: 3,
  turn: 4,
});

export const SIDE_V2_GRADIENT_KIND = Object.freeze({
  linear: 1,
  radial: 2,
  conic: 3,
  repeatingLinear: 4,
  repeatingRadial: 5,
  repeatingConic: 6,
});

export const SIDE_V2_GRADIENT_SHAPE = Object.freeze({
  unset: 0,
  circle: 1,
  ellipse: 2,
});

export const SIDE_V2_GRADIENT_SIZE = Object.freeze({
  unset: 0,
  closestSide: 1,
  farthestSide: 2,
  closestCorner: 3,
  farthestCorner: 4,
  explicit: 5,
});

export const SIDE_V2_SHADOW_TARGET = Object.freeze({
  box: 1,
  text: 2,
});

export const SIDE_V2_CLIP_KIND = Object.freeze({
  polygon: 1,
  inset: 2,
  circle: 3,
  ellipse: 4,
  rect: 5,
  xywh: 6,
});

export const SIDE_V2_FILL_RULE = Object.freeze({
  unset: 0,
  nonzero: 1,
  evenodd: 2,
});

export const SIDE_V2_CLIP_RADIUS_KEYWORD = Object.freeze({
  closestSide: 1,
  farthestSide: 2,
  closestCorner: 3,
  farthestCorner: 4,
});

/** Position-axis keywords (shared by clip position, bg position, object position). */
export const SIDE_V2_POSITION_KEYWORD = Object.freeze({
  left: 1,
  right: 2,
  top: 3,
  bottom: 4,
  center: 5,
});

export const SIDE_V2_FILTER_KIND = Object.freeze({
  blur: 1,
  brightness: 2,
  contrast: 3,
  grayscale: 4,
  invert: 5,
  opacity: 6,
  saturate: 7,
  sepia: 8,
  hueRotate: 9,
  url: 10,
  dropShadow: 11,
});

export const SIDE_V2_BG_LAYER_KIND = Object.freeze({
  color: 1,
  gradient: 2,
  image: 3,
  text: 4,
});

export const SIDE_V2_BG_SIZE_KIND = Object.freeze({
  unset: 0,
  auto: 1,
  cover: 2,
  contain: 3,
  explicit: 4,
});

export const SIDE_V2_BG_REPEAT = Object.freeze({
  unset: 0,
  repeat: 1,
  noRepeat: 2,
  space: 3,
  round: 4,
});

export const SIDE_V2_BG_CLIP = Object.freeze({
  unset: 0,
  borderBox: 1,
  paddingBox: 2,
  contentBox: 3,
  text: 4,
});

export const SIDE_V2_BG_ORIGIN = Object.freeze({
  unset: 0,
  borderBox: 1,
  paddingBox: 2,
  contentBox: 3,
});

export const SIDE_V2_BG_ATTACHMENT = Object.freeze({
  unset: 0,
  scroll: 1,
  fixed: 2,
  local: 3,
});

export const SIDE_V2_GRID_AXIS = Object.freeze({
  columns: 1,
  rows: 2,
});

export const SIDE_V2_GRID_TRACK_KIND = Object.freeze({
  auto: 1,
  length: 2,
  fr: 3,
  minContent: 4,
  maxContent: 5,
  minmax: 6,
  fitContent: 7,
  repeat: 8,
  lineNames: 9,
});

export const SIDE_V2_GRID_REPEAT_KIND = Object.freeze({
  unset: 0,
  integer: 1,
  autoFill: 2,
  autoFit: 3,
});

export const SIDE_V2_ANIMATION_ENTRY_KIND = Object.freeze({
  animation: 1,
  transition: 2,
});

export const SIDE_V2_EASING_KIND = Object.freeze({
  unset: 0,
  keyword: 1,
  cubicBezier: 2,
  steps: 3,
  linearStops: 4,
});

/** Easing keyword codes (linear/ease family from side-records timing keywords). 0 = unset. */
export const SIDE_V2_EASING_KEYWORD = Object.freeze({
  unset: 0,
  linear: 1,
  ease: 2,
  easeIn: 3,
  easeOut: 4,
  easeInOut: 5,
  stepStart: 6,
  stepEnd: 7,
});

export const SIDE_V2_STEPS_POSITION = Object.freeze({
  unset: 0,
  jumpStart: 1,
  jumpEnd: 2,
  jumpNone: 3,
  jumpBoth: 4,
  start: 5,
  end: 6,
});

export const SIDE_V2_ITERATION_KIND = Object.freeze({
  unset: 0,
  finite: 1,
  infinite: 2,
});

export const SIDE_V2_ANIMATION_DIRECTION = Object.freeze({
  unset: 0,
  normal: 1,
  reverse: 2,
  alternate: 3,
  alternateReverse: 4,
});

export const SIDE_V2_FILL_MODE = Object.freeze({
  unset: 0,
  none: 1,
  forwards: 2,
  backwards: 3,
  both: 4,
});

export const SIDE_V2_PLAY_STATE = Object.freeze({
  unset: 0,
  running: 1,
  paused: 2,
});

/** Bit codes for the font-variant-numeric keyword mask in textExtras. */
export const SIDE_V2_FONT_VARIANT_NUMERIC_BITS = Object.freeze({
  normal: 1,
  liningNums: 2,
  oldstyleNums: 4,
  proportionalNums: 8,
  tabularNums: 16,
  diagonalFractions: 32,
  stackedFractions: 64,
  ordinal: 128,
  slashedZero: 256,
});

export const SIDE_V2_FONT_STYLE = Object.freeze({
  unset: 0,
  normal: 1,
  italic: 2,
  oblique: 3,
});

/** Codes aligned with `STYLE_V2_ENUM.whiteSpace` in style-record-v2.mjs. */
export const SIDE_V2_WHITE_SPACE = STYLE_V2_ENUM.whiteSpace;

export const SIDE_V2_WORD_BREAK = Object.freeze({
  unset: 0,
  normal: 1,
  breakAll: 2,
  keepAll: 3,
  breakWord: 4,
});

export const SIDE_V2_OVERFLOW_WRAP = Object.freeze({
  unset: 0,
  normal: 1,
  breakWord: 2,
  anywhere: 3,
});

export const SIDE_V2_TABLE_LAYOUT = Object.freeze({
  unset: 0,
  auto: 1,
  fixed: 2,
});

export const SIDE_V2_BORDER_COLLAPSE = Object.freeze({
  unset: 0,
  separate: 1,
  collapse: 2,
});

export const SIDE_V2_CAPTION_SIDE = Object.freeze({
  unset: 0,
  top: 1,
  bottom: 2,
});

export const SIDE_V2_EMPTY_CELLS = Object.freeze({
  unset: 0,
  show: 1,
  hide: 2,
});

export const SIDE_V2_OBJECT_FIT = Object.freeze({
  unset: 0,
  fill: 1,
  contain: 2,
  cover: 3,
  none: 4,
  scaleDown: 5,
});

// ---- Shared sub-shapes (canonical JS forms; all fields always present) ----
// length:      { value: f32, unit: SIDE_V2_UNIT code }   (unit 0 = unset, value 0)
// angle:       { value: f32, unit: SIDE_V2_ANGLE_UNIT code }
// color:       [r, g, b, a] f32 channels in 0..1
// lengthPair:  { x: length, y: length }
// axisPosition:{ kind: 0 unset | 1 keyword | 2 length, keyword, unit, value }
// radius:      { kind: 0 unset | 1 length | 2 keyword, keyword, unit, value }
//   keyword-kind axes/radii carry unit 0 and value 0; length-kind carry
//   keyword 0; unset carries all zeros. Validators enforce this consistency.

const LENGTH_FIELDS = Object.freeze(['value', 'unit']);
const AXIS_FIELDS = Object.freeze(['kind', 'keyword', 'unit', 'value']);
const LENGTH_PAIR_FIELDS = Object.freeze(['x', 'y']);

/**
 * Single schema object for every side table. `fields` lists top-level row
 * fields in binary order; `arrays` lists variable-length child arrays with
 * their bounds and element fields. Field types: u32, i32, f32, bool, enum,
 * color, length, angle, lengthPair, axisPosition, radius, f32[] (fixed or
 * variable by context), length[], trackNode, trackNode[], u32[].
 */
export const SIDE_TABLES_V2_SCHEMA = Object.freeze({
  gradients: Object.freeze({
    tableIndex: 0,
    refWord: 108,
    refField: 'gradientTableId',
    fields: Object.freeze([
      Object.freeze({ name: 'kind', type: 'enum' }),
      Object.freeze({ name: 'angle', type: 'angle' }),
      Object.freeze({ name: 'center', type: 'lengthPair' }),
      Object.freeze({ name: 'end', type: 'lengthPair' }),
      Object.freeze({ name: 'shape', type: 'enum' }),
      Object.freeze({ name: 'sizeKind', type: 'enum' }),
      Object.freeze({ name: 'sizeX', type: 'length' }),
      Object.freeze({ name: 'sizeY', type: 'length' }),
      Object.freeze({ name: 'stops', type: 'array<gradientStop>' }),
    ]),
    arrays: Object.freeze([
      Object.freeze({
        name: 'stops',
        min: 1,
        max: 4096,
        elementFields: Object.freeze([
          Object.freeze({ name: 'offset', type: 'length' }),
          Object.freeze({ name: 'color', type: 'color' }),
        ]),
      }),
    ]),
  }),
  shadows: Object.freeze({
    tableIndex: 1,
    refWord: 109,
    refField: 'shadowTableId',
    fields: Object.freeze([
      Object.freeze({ name: 'target', type: 'enum' }),
      Object.freeze({ name: 'layers', type: 'array<shadowLayer>' }),
    ]),
    arrays: Object.freeze([
      Object.freeze({
        name: 'layers',
        min: 1,
        max: 4096,
        elementFields: Object.freeze([
          Object.freeze({ name: 'offsetX', type: 'f32' }),
          Object.freeze({ name: 'offsetY', type: 'f32' }),
          Object.freeze({ name: 'blur', type: 'f32' }),
          Object.freeze({ name: 'spread', type: 'f32' }),
          Object.freeze({ name: 'color', type: 'color' }),
          Object.freeze({ name: 'inset', type: 'bool' }),
        ]),
      }),
    ]),
  }),
  transforms: Object.freeze({
    tableIndex: 2,
    refWord: 110,
    refField: 'transformTableId',
    fields: Object.freeze([
      Object.freeze({ name: 'matrix', type: 'f32[6]' }),
      Object.freeze({ name: 'originX', type: 'length' }),
      Object.freeze({ name: 'originY', type: 'length' }),
      Object.freeze({ name: 'originZ', type: 'length' }),
      Object.freeze({ name: 'translatePercentX', type: 'f32' }),
      Object.freeze({ name: 'translatePercentY', type: 'f32' }),
      Object.freeze({ name: 'perspective', type: 'length' }),
    ]),
    arrays: Object.freeze([]),
  }),
  clipShapes: Object.freeze({
    tableIndex: 3,
    refWord: 111,
    refField: 'clipShapeId',
    fields: Object.freeze([
      Object.freeze({ name: 'kind', type: 'enum' }),
      Object.freeze({ name: 'fillRule', type: 'enum' }),
      Object.freeze({ name: 'points', type: 'array<clipPoint>' }),
      Object.freeze({ name: 'insetTop', type: 'length' }),
      Object.freeze({ name: 'insetRight', type: 'length' }),
      Object.freeze({ name: 'insetBottom', type: 'length' }),
      Object.freeze({ name: 'insetLeft', type: 'length' }),
      Object.freeze({ name: 'roundHorizontal', type: 'length[]' }),
      Object.freeze({ name: 'roundVertical', type: 'length[]' }),
      Object.freeze({ name: 'radius', type: 'radius' }),
      Object.freeze({ name: 'radiusX', type: 'radius' }),
      Object.freeze({ name: 'radiusY', type: 'radius' }),
      Object.freeze({ name: 'positionX', type: 'axisPosition' }),
      Object.freeze({ name: 'positionY', type: 'axisPosition' }),
      Object.freeze({ name: 'refBoxX', type: 'f32' }),
      Object.freeze({ name: 'refBoxY', type: 'f32' }),
      Object.freeze({ name: 'refBoxW', type: 'f32' }),
      Object.freeze({ name: 'refBoxH', type: 'f32' }),
    ]),
    arrays: Object.freeze([
      Object.freeze({
        name: 'points',
        min: 0,
        max: 4096,
        elementFields: Object.freeze([
          Object.freeze({ name: 'x', type: 'length' }),
          Object.freeze({ name: 'y', type: 'length' }),
        ]),
      }),
      Object.freeze({
        name: 'roundHorizontal',
        min: 0,
        max: 4,
        elementFields: Object.freeze([]),
      }),
      Object.freeze({
        name: 'roundVertical',
        min: 0,
        max: 4,
        elementFields: Object.freeze([]),
      }),
    ]),
  }),
  filters: Object.freeze({
    tableIndex: 4,
    refWord: 112,
    refField: 'filterChainId',
    fields: Object.freeze([
      Object.freeze({ name: 'steps', type: 'array<filterStep>' }),
    ]),
    arrays: Object.freeze([
      Object.freeze({
        name: 'steps',
        min: 1,
        max: 4096,
        elementFields: Object.freeze([
          Object.freeze({ name: 'kind', type: 'enum' }),
          Object.freeze({ name: 'value', type: 'f32' }),
          Object.freeze({ name: 'resourceId', type: 'u32' }),
          Object.freeze({ name: 'shadowRef', type: 'u32' }),
          Object.freeze({ name: 'offsetX', type: 'f32' }),
          Object.freeze({ name: 'offsetY', type: 'f32' }),
          Object.freeze({ name: 'blur', type: 'f32' }),
          Object.freeze({ name: 'color', type: 'color' }),
        ]),
      }),
    ]),
  }),
  backdropFilters: Object.freeze({
    tableIndex: 5,
    refWord: 113,
    refField: 'backdropFilterChainId',
    fields: Object.freeze([
      Object.freeze({ name: 'steps', type: 'array<filterStep>' }),
    ]),
    arrays: Object.freeze([
      Object.freeze({
        name: 'steps',
        min: 1,
        max: 4096,
        elementFields: Object.freeze([
          Object.freeze({ name: 'kind', type: 'enum' }),
          Object.freeze({ name: 'value', type: 'f32' }),
          Object.freeze({ name: 'resourceId', type: 'u32' }),
          Object.freeze({ name: 'shadowRef', type: 'u32' }),
          Object.freeze({ name: 'offsetX', type: 'f32' }),
          Object.freeze({ name: 'offsetY', type: 'f32' }),
          Object.freeze({ name: 'blur', type: 'f32' }),
          Object.freeze({ name: 'color', type: 'color' }),
        ]),
      }),
    ]),
  }),
  backgroundLayers: Object.freeze({
    tableIndex: 6,
    refWord: 114,
    refField: 'backgroundLayersId',
    fields: Object.freeze([
      Object.freeze({ name: 'layers', type: 'array<backgroundLayer>' }),
    ]),
    arrays: Object.freeze([
      Object.freeze({
        name: 'layers',
        min: 1,
        max: 4096,
        elementFields: Object.freeze([
          Object.freeze({ name: 'kind', type: 'enum' }),
          Object.freeze({ name: 'color', type: 'color' }),
          Object.freeze({ name: 'gradientRef', type: 'u32' }),
          Object.freeze({ name: 'imageRef', type: 'u32' }),
          Object.freeze({ name: 'sizeKind', type: 'enum' }),
          Object.freeze({ name: 'sizeX', type: 'length' }),
          Object.freeze({ name: 'sizeY', type: 'length' }),
          Object.freeze({ name: 'positionX', type: 'axisPosition' }),
          Object.freeze({ name: 'positionY', type: 'axisPosition' }),
          Object.freeze({ name: 'repeatX', type: 'enum' }),
          Object.freeze({ name: 'repeatY', type: 'enum' }),
          Object.freeze({ name: 'clip', type: 'enum' }),
          Object.freeze({ name: 'origin', type: 'enum' }),
          Object.freeze({ name: 'attachment', type: 'enum' }),
        ]),
      }),
    ]),
  }),
  gridTracks: Object.freeze({
    tableIndex: 7,
    refWord: 115,
    refField: null,
    fields: Object.freeze([
      Object.freeze({ name: 'axis', type: 'enum' }),
      Object.freeze({ name: 'tracks', type: 'array<trackNode>' }),
    ]),
    arrays: Object.freeze([
      Object.freeze({
        name: 'tracks',
        min: 1,
        max: 4096,
        elementFields: Object.freeze([
          Object.freeze({ name: 'kind', type: 'enum' }),
          Object.freeze({ name: 'unit', type: 'u32' }),
          Object.freeze({ name: 'value', type: 'f32' }),
          Object.freeze({ name: 'countKind', type: 'enum' }),
          Object.freeze({ name: 'count', type: 'u32' }),
          Object.freeze({ name: 'min', type: 'trackNode|null' }),
          Object.freeze({ name: 'max', type: 'trackNode|null' }),
          Object.freeze({ name: 'fitValue', type: 'trackNode|null' }),
          Object.freeze({ name: 'tracks', type: 'trackNode[]' }),
          Object.freeze({ name: 'nameIds', type: 'u32[]' }),
        ]),
      }),
    ]),
  }),
  animations: Object.freeze({
    tableIndex: 8,
    refWord: 116,
    refField: null,
    fields: Object.freeze([
      Object.freeze({ name: 'entries', type: 'array<animationEntry>' }),
    ]),
    arrays: Object.freeze([
      Object.freeze({
        name: 'entries',
        min: 1,
        max: 4096,
        elementFields: Object.freeze([
          Object.freeze({ name: 'entryKind', type: 'enum' }),
          Object.freeze({ name: 'keyframesRef', type: 'u32' }),
          Object.freeze({ name: 'propertyId', type: 'u32' }),
          Object.freeze({ name: 'duration', type: 'f32' }),
          Object.freeze({ name: 'delay', type: 'f32' }),
          Object.freeze({ name: 'easingKind', type: 'enum' }),
          Object.freeze({ name: 'easingKeyword', type: 'enum' }),
          Object.freeze({ name: 'bezierX1', type: 'f32' }),
          Object.freeze({ name: 'bezierY1', type: 'f32' }),
          Object.freeze({ name: 'bezierX2', type: 'f32' }),
          Object.freeze({ name: 'bezierY2', type: 'f32' }),
          Object.freeze({ name: 'stepsCount', type: 'u32' }),
          Object.freeze({ name: 'stepsPosition', type: 'enum' }),
          Object.freeze({ name: 'iterationKind', type: 'enum' }),
          Object.freeze({ name: 'iterationCount', type: 'f32' }),
          Object.freeze({ name: 'direction', type: 'enum' }),
          Object.freeze({ name: 'fillMode', type: 'enum' }),
          Object.freeze({ name: 'playState', type: 'enum' }),
          Object.freeze({ name: 'easingStops', type: 'f32[]' }),
        ]),
      }),
    ]),
  }),
  textExtras: Object.freeze({
    tableIndex: 9,
    refWord: 117,
    refField: null,
    fields: Object.freeze([
      Object.freeze({ name: 'hasTextStroke', type: 'bool' }),
      Object.freeze({ name: 'textStrokeWidth', type: 'f32' }),
      Object.freeze({ name: 'textStrokeColor', type: 'color' }),
      Object.freeze({ name: 'hasTextFillColor', type: 'bool' }),
      Object.freeze({ name: 'textFillColor', type: 'color' }),
      Object.freeze({ name: 'fontVariantNumericMask', type: 'u32' }),
      Object.freeze({ name: 'fontFamilyId', type: 'u32' }),
      Object.freeze({ name: 'fontStyle', type: 'enum' }),
      Object.freeze({ name: 'whiteSpace', type: 'enum' }),
      Object.freeze({ name: 'wordBreak', type: 'enum' }),
      Object.freeze({ name: 'overflowWrap', type: 'enum' }),
    ]),
    arrays: Object.freeze([]),
  }),
  tableStyles: Object.freeze({
    tableIndex: 10,
    refWord: 118,
    refField: null,
    fields: Object.freeze([
      Object.freeze({ name: 'tableLayout', type: 'enum' }),
      Object.freeze({ name: 'borderCollapse', type: 'enum' }),
      Object.freeze({ name: 'borderSpacingX', type: 'length' }),
      Object.freeze({ name: 'borderSpacingY', type: 'length' }),
      Object.freeze({ name: 'borderSpacingCount', type: 'u32' }),
      Object.freeze({ name: 'captionSide', type: 'enum' }),
      Object.freeze({ name: 'emptyCells', type: 'enum' }),
    ]),
    arrays: Object.freeze([]),
  }),
  images: Object.freeze({
    tableIndex: 11,
    refWord: 119,
    refField: null,
    fields: Object.freeze([
      Object.freeze({ name: 'resourceId', type: 'u32' }),
      Object.freeze({ name: 'intrinsicWidth', type: 'f32' }),
      Object.freeze({ name: 'intrinsicHeight', type: 'f32' }),
      Object.freeze({ name: 'objectFit', type: 'enum' }),
      Object.freeze({ name: 'objectPositionX', type: 'axisPosition' }),
      Object.freeze({ name: 'objectPositionY', type: 'axisPosition' }),
    ]),
    arrays: Object.freeze([]),
  }),
});

// ---------------------------------------------------------------------------
// Safe hostile-input reads (collectors never throw)
// ---------------------------------------------------------------------------

const OWN = Object.prototype.hasOwnProperty;
const OBJECT_PROTO = Object.prototype;
const U32_MAX = 4294967295;
const I32_MIN = -2147483648;
const I32_MAX = 2147483647;

function isPlainRecord(value) {
  if (value === null || typeof value !== 'object') return false;
  try {
    const proto = Object.getPrototypeOf(value);
    return proto === OBJECT_PROTO || proto === null;
  } catch {
    return false;
  }
}

function safeIsArray(value) {
  try {
    return Array.isArray(value);
  } catch {
    return false;
  }
}

function safeGet(obj, key) {
  try {
    return { ok: true, value: obj[key] };
  } catch {
    return { ok: false, value: undefined };
  }
}

function safeOwnKeys(obj) {
  try {
    return Object.keys(obj);
  } catch {
    return null;
  }
}

function safeArrayLength(value) {
  const res = safeGet(value, 'length');
  if (!res.ok || !Number.isInteger(res.value) || res.value < 0) return -1;
  return res.value;
}

function describeValue(value) {
  if (value === null) return 'null';
  const type = typeof value;
  if (type === 'undefined' || type === 'boolean' || type === 'number' || type === 'bigint') {
    return String(value);
  }
  if (type === 'string') {
    const clipped = value.length > 48 ? `${value.slice(0, 48)}...` : value;
    return JSON.stringify(clipped);
  }
  if (type === 'symbol') return 'symbol';
  if (type === 'function') return 'function';
  if (safeIsArray(value)) return 'array';
  return 'object';
}

function isFiniteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value);
}

function isU32Code(value) {
  return Number.isInteger(value) && value >= 0 && value <= U32_MAX;
}

function isEnumCode(value, table) {
  return Number.isInteger(value) && value >= 0 && tableValuesOf(table).has(value);
}

const tableValueCache = new WeakMap();
function tableValuesOf(table) {
  let cached = tableValueCache.get(table);
  if (cached === undefined) {
    cached = new Set(Object.values(table));
    tableValueCache.set(table, cached);
  }
  return cached;
}

function checkUnknownFields(record, allowed, label, errors) {
  const keys = safeOwnKeys(record);
  if (keys === null) {
    errors.push(`${label} fields could not be inspected`);
    return;
  }
  for (const key of keys) {
    if (!allowed.includes(key)) errors.push(`${label}.${key} is not a declared field`);
  }
}

function readField(record, field, label, errors) {
  const res = safeGet(record, field);
  if (!res.ok) {
    errors.push(`${label}.${field} could not be read`);
    return { ok: false, value: undefined };
  }
  return { ok: true, value: res.value };
}

// ---------------------------------------------------------------------------
// Row validators (collectors). Each pushes structured string errors.
// ---------------------------------------------------------------------------

function validateFinite(record, field, label, errors, rule) {
  const res = readField(record, field, label, errors);
  if (!res.ok) return;
  const value = res.value;
  if (!isFiniteNumber(value)) {
    errors.push(`${label}.${field} must be a finite number, got ${describeValue(value)}`);
    return;
  }
  if (rule) rule(value, `${label}.${field}`, errors);
}

function validateU32(record, field, label, errors) {
  const res = readField(record, field, label, errors);
  if (!res.ok) return;
  if (!isU32Code(res.value)) {
    errors.push(`${label}.${field} must be a u32 integer, got ${describeValue(res.value)}`);
  }
}

function validateBool(record, field, label, errors) {
  const res = readField(record, field, label, errors);
  if (!res.ok) return;
  if (typeof res.value !== 'boolean') {
    errors.push(`${label}.${field} must be a boolean, got ${describeValue(res.value)}`);
  }
}

function validateEnum(record, field, label, errors, table) {
  const res = readField(record, field, label, errors);
  if (!res.ok) return;
  if (!isEnumCode(res.value, table)) {
    errors.push(`${label}.${field} must be a known enum code, got ${describeValue(res.value)}`);
  }
}

function validateColorValue(value, label, errors) {
  if (!safeIsArray(value)) {
    errors.push(`${label} must be an [r, g, b, a] color array, got ${describeValue(value)}`);
    return;
  }
  const length = safeArrayLength(value);
  if (length !== 4) {
    errors.push(`${label} must contain exactly 4 channels, got length ${length}`);
    return;
  }
  for (let i = 0; i < 4; i += 1) {
    const ch = safeGet(value, i);
    if (!ch.ok) {
      errors.push(`${label}[${i}] could not be read`);
    } else if (!isFiniteNumber(ch.value) || ch.value < 0 || ch.value > 1) {
      errors.push(`${label}[${i}] must be a finite number in [0, 1], got ${describeValue(ch.value)}`);
    }
  }
}

function validateColor(record, field, label, errors) {
  const res = readField(record, field, label, errors);
  if (!res.ok) return;
  validateColorValue(res.value, `${label}.${field}`, errors);
}

function validateLengthValue(value, label, errors, unitTable) {
  const table = unitTable === 'angle' ? SIDE_V2_ANGLE_UNIT : SIDE_V2_UNIT;
  if (!isPlainRecord(value)) {
    errors.push(`${label} must be a plain { value, unit } length, got ${describeValue(value)}`);
    return;
  }
  checkUnknownFields(value, LENGTH_FIELDS, label, errors);
  const unitRes = readField(value, 'unit', label, errors);
  const valueRes = readField(value, 'value', label, errors);
  let unit = null;
  if (unitRes.ok) {
    if (!isEnumCode(unitRes.value, table)) {
      errors.push(`${label}.unit must be a known unit code, got ${describeValue(unitRes.value)}`);
    } else {
      unit = unitRes.value;
    }
  }
  if (valueRes.ok) {
    if (!isFiniteNumber(valueRes.value)) {
      errors.push(`${label}.value must be a finite number, got ${describeValue(valueRes.value)}`);
    } else if (unit !== null && unit === 0 && valueRes.value !== 0) {
      errors.push(`${label}.value must be 0 when unit is unset (0)`);
    }
  }
}

function validateLength(record, field, label, errors) {
  const res = readField(record, field, label, errors);
  if (!res.ok) return;
  validateLengthValue(res.value, `${label}.${field}`, errors, 'length');
}

function validateAngle(record, field, label, errors) {
  const res = readField(record, field, label, errors);
  if (!res.ok) return;
  validateLengthValue(res.value, `${label}.${field}`, errors, 'angle');
}

function validateLengthPair(record, field, label, errors) {
  const pairLabel = `${label}.${field}`;
  const res = readField(record, field, label, errors);
  if (!res.ok) return;
  if (!isPlainRecord(res.value)) {
    errors.push(`${pairLabel} must be a plain { x, y } length pair, got ${describeValue(res.value)}`);
    return;
  }
  checkUnknownFields(res.value, LENGTH_PAIR_FIELDS, pairLabel, errors);
  for (const axis of LENGTH_PAIR_FIELDS) {
    const axisRes = readField(res.value, axis, pairLabel, errors);
    if (axisRes.ok) validateLengthValue(axisRes.value, `${pairLabel}.${axis}`, errors, 'length');
  }
}

function validateAxisValue(value, label, errors) {
  if (!isPlainRecord(value)) {
    errors.push(`${label} must be a plain { kind, keyword, unit, value } axis position, got ${describeValue(value)}`);
    return;
  }
  checkUnknownFields(value, AXIS_FIELDS, label, errors);
  const kindRes = readField(value, 'kind', label, errors);
  const keywordRes = readField(value, 'keyword', label, errors);
  const unitRes = readField(value, 'unit', label, errors);
  const valueRes = readField(value, 'value', label, errors);
  let kind = null;
  if (kindRes.ok) {
    if (!Number.isInteger(kindRes.value) || kindRes.value < 0 || kindRes.value > 2) {
      errors.push(`${label}.kind must be 0 (unset), 1 (keyword) or 2 (length), got ${describeValue(kindRes.value)}`);
    } else {
      kind = kindRes.value;
    }
  }
  if (keywordRes.ok && !isEnumCode(keywordRes.value, SIDE_V2_POSITION_KEYWORD) && keywordRes.value !== 0) {
    errors.push(`${label}.keyword must be 0 or a known position keyword code, got ${describeValue(keywordRes.value)}`);
  }
  if (unitRes.ok && !isEnumCode(unitRes.value, SIDE_V2_UNIT) && unitRes.value !== 0) {
    errors.push(`${label}.unit must be a known length unit code, got ${describeValue(unitRes.value)}`);
  }
  if (valueRes.ok && !isFiniteNumber(valueRes.value)) {
    errors.push(`${label}.value must be a finite number, got ${describeValue(valueRes.value)}`);
  }
  if (kind !== null && keywordRes.ok && unitRes.ok && valueRes.ok) {
    if (kind === 0 && (keywordRes.value !== 0 || unitRes.value !== 0 || valueRes.value !== 0)) {
      errors.push(`${label} unset axis must carry keyword 0, unit 0 and value 0`);
    } else if (kind === 1 && !(keywordRes.value >= 1 && unitRes.value === 0 && valueRes.value === 0)) {
      errors.push(`${label} keyword axis must carry a keyword code with unit 0 and value 0`);
    } else if (kind === 2 && !(keywordRes.value === 0 && unitRes.value >= 1)) {
      errors.push(`${label} length axis must carry keyword 0 and a length unit code`);
    }
  }
}

function validateAxis(record, field, label, errors) {
  const res = readField(record, field, label, errors);
  if (!res.ok) return;
  validateAxisValue(res.value, `${label}.${field}`, errors);
}

function validateRadiusValue(value, label, errors) {
  if (!isPlainRecord(value)) {
    errors.push(`${label} must be a plain { kind, keyword, unit, value } radius, got ${describeValue(value)}`);
    return;
  }
  checkUnknownFields(value, AXIS_FIELDS, label, errors);
  const kindRes = readField(value, 'kind', label, errors);
  const keywordRes = readField(value, 'keyword', label, errors);
  const unitRes = readField(value, 'unit', label, errors);
  const valueRes = readField(value, 'value', label, errors);
  if (keywordRes.ok && !isEnumCode(keywordRes.value, SIDE_V2_CLIP_RADIUS_KEYWORD) && keywordRes.value !== 0) {
    errors.push(`${label}.keyword must be 0 or a known radius keyword code, got ${describeValue(keywordRes.value)}`);
  }
  if (unitRes.ok && !isEnumCode(unitRes.value, SIDE_V2_UNIT) && unitRes.value !== 0) {
    errors.push(`${label}.unit must be a known length unit code, got ${describeValue(unitRes.value)}`);
  }
  if (valueRes.ok) {
    if (!isFiniteNumber(valueRes.value)) {
      errors.push(`${label}.value must be a finite number, got ${describeValue(valueRes.value)}`);
    } else if (valueRes.value < 0) {
      errors.push(`${label}.value must be non-negative for radius lengths`);
    }
  }
  if (!kindRes.ok) return;
  const kind = kindRes.value;
  if (!Number.isInteger(kind) || kind < 0 || kind > 2) {
    errors.push(`${label}.kind must be 0 (unset), 1 (length) or 2 (keyword), got ${describeValue(kind)}`);
    return;
  }
  if (keywordRes.ok && unitRes.ok && valueRes.ok) {
    if (kind === 0 && (keywordRes.value !== 0 || unitRes.value !== 0 || valueRes.value !== 0)) {
      errors.push(`${label} unset radius must carry keyword 0, unit 0 and value 0`);
    } else if (kind === 1 && !(keywordRes.value === 0 && unitRes.value >= 1)) {
      errors.push(`${label} length radius must carry keyword 0 and a length unit code`);
    } else if (kind === 2 && !(keywordRes.value >= 1 && unitRes.value === 0 && valueRes.value === 0)) {
      errors.push(`${label} keyword radius must carry a keyword code with unit 0 and value 0`);
    }
  }
}

function validateRadius(record, field, label, errors) {
  const res = readField(record, field, label, errors);
  if (!res.ok) return;
  validateRadiusValue(res.value, `${label}.${field}`, errors);
}

function readChildArray(record, field, label, errors, min, max) {
  const res = readField(record, field, label, errors);
  if (!res.ok) return null;
  const fieldLabel = `${label}.${field}`;
  if (!safeIsArray(res.value)) {
    errors.push(`${fieldLabel} must be an array, got ${describeValue(res.value)}`);
    return null;
  }
  const length = safeArrayLength(res.value);
  if (length < 0) {
    errors.push(`${fieldLabel} length could not be read`);
    return null;
  }
  if (length < min) {
    errors.push(`${fieldLabel} must contain at least ${min} entries, got ${length}`);
    return null;
  }
  if (length > max) {
    errors.push(`${fieldLabel} has ${length} entries, exceeding the supported limit ${max}`);
    return null;
  }
  return { list: res.value, length, fieldLabel };
}

function validateGradientStop(stop, label, errors) {
  if (!isPlainRecord(stop)) {
    errors.push(`${label} must be a plain gradient stop object, got ${describeValue(stop)}`);
    return;
  }
  checkUnknownFields(stop, ['offset', 'color'], label, errors);
  validateLength(stop, 'offset', label, errors);
  validateColor(stop, 'color', label, errors);
}

function validateGradientsRow(row, label, errors) {
  validateEnum(row, 'kind', label, errors, SIDE_V2_GRADIENT_KIND);
  validateAngle(row, 'angle', label, errors);
  validateLengthPair(row, 'center', label, errors);
  validateLengthPair(row, 'end', label, errors);
  validateEnum(row, 'shape', label, errors, SIDE_V2_GRADIENT_SHAPE);
  validateEnum(row, 'sizeKind', label, errors, SIDE_V2_GRADIENT_SIZE);
  validateLength(row, 'sizeX', label, errors);
  validateLength(row, 'sizeY', label, errors);
  const sizeKindRes = safeGet(row, 'sizeKind');
  if (sizeKindRes.ok && sizeKindRes.value === SIDE_V2_GRADIENT_SIZE.explicit) {
    validateLengthValue(readField(row, 'sizeX', label, errors).value, `${label}.sizeX`, errors, 'length');
  }
  const stops = readChildArray(row, 'stops', label, errors, 1, 4096);
  if (stops) {
    for (let i = 0; i < stops.length; i += 1) {
      const entry = safeGet(stops.list, i);
      if (!entry.ok) {
        errors.push(`${stops.fieldLabel}[${i}] could not be read`);
        continue;
      }
      validateGradientStop(entry.value, `${stops.fieldLabel}[${i}]`, errors);
    }
  }
}

function validateShadowLayer(layer, label, errors) {
  if (!isPlainRecord(layer)) {
    errors.push(`${label} must be a plain shadow layer object, got ${describeValue(layer)}`);
    return;
  }
  checkUnknownFields(layer, ['offsetX', 'offsetY', 'blur', 'spread', 'color', 'inset'], label, errors);
  validateFinite(layer, 'offsetX', label, errors);
  validateFinite(layer, 'offsetY', label, errors);
  validateFinite(layer, 'blur', label, errors, (v, fieldLabel, errs) => {
    if (v < 0) errs.push(`${fieldLabel} must be non-negative for shadow blur`);
  });
  validateFinite(layer, 'spread', label, errors);
  validateColor(layer, 'color', label, errors);
  validateBool(layer, 'inset', label, errors);
}

function validateShadowsRow(row, label, errors) {
  validateEnum(row, 'target', label, errors, SIDE_V2_SHADOW_TARGET);
  const layers = readChildArray(row, 'layers', label, errors, 1, 4096);
  if (layers) {
    for (let i = 0; i < layers.length; i += 1) {
      const entry = safeGet(layers.list, i);
      if (!entry.ok) {
        errors.push(`${layers.fieldLabel}[${i}] could not be read`);
        continue;
      }
      validateShadowLayer(entry.value, `${layers.fieldLabel}[${i}]`, errors);
    }
  }
}

function validateTransformsRow(row, label, errors) {
  const matrixRes = readField(row, 'matrix', label, errors);
  if (matrixRes.ok) {
    const matrixLabel = `${label}.matrix`;
    if (!safeIsArray(matrixRes.value)) {
      errors.push(`${matrixLabel} must be a 6-number array, got ${describeValue(matrixRes.value)}`);
    } else {
      const length = safeArrayLength(matrixRes.value);
      if (length !== 6) {
        errors.push(`${matrixLabel} must contain exactly 6 numbers, got length ${length}`);
      } else {
        for (let i = 0; i < 6; i += 1) {
          const entry = safeGet(matrixRes.value, i);
          if (!entry.ok) errors.push(`${matrixLabel}[${i}] could not be read`);
          else if (!isFiniteNumber(entry.value)) {
            errors.push(`${matrixLabel}[${i}] must be a finite number, got ${describeValue(entry.value)}`);
          }
        }
      }
    }
  }
  validateLength(row, 'originX', label, errors);
  validateLength(row, 'originY', label, errors);
  validateLength(row, 'originZ', label, errors);
  validateFinite(row, 'translatePercentX', label, errors);
  validateFinite(row, 'translatePercentY', label, errors);
  validateLength(row, 'perspective', label, errors);
}

function validateClipShapesRow(row, label, errors) {
  validateEnum(row, 'kind', label, errors, SIDE_V2_CLIP_KIND);
  validateEnum(row, 'fillRule', label, errors, SIDE_V2_FILL_RULE);
  const kindRes = safeGet(row, 'kind');
  const kind = kindRes.ok ? kindRes.value : null;

  const points = readChildArray(row, 'points', label, errors, 0, 4096);
  if (points) {
    for (let i = 0; i < points.length; i += 1) {
      const pointLabel = `${points.fieldLabel}[${i}]`;
      const entry = safeGet(points.list, i);
      if (!entry.ok) {
        errors.push(`${pointLabel} could not be read`);
        continue;
      }
      const point = entry.value;
      if (!isPlainRecord(point)) {
        errors.push(`${pointLabel} must be a plain { x, y } point, got ${describeValue(point)}`);
        continue;
      }
      checkUnknownFields(point, LENGTH_PAIR_FIELDS, pointLabel, errors);
      for (const axis of LENGTH_PAIR_FIELDS) {
        const axisRes = readField(point, axis, pointLabel, errors);
        if (axisRes.ok) validateLengthValue(axisRes.value, `${pointLabel}.${axis}`, errors, 'length');
      }
    }
    if (kind === SIDE_V2_CLIP_KIND.polygon && points.length < 3) {
      errors.push(`${points.fieldLabel} must contain at least 3 points for polygon, got ${points.length}`);
    }
    if (kind !== null && kind !== SIDE_V2_CLIP_KIND.polygon && points.length > 0) {
      errors.push(`${points.fieldLabel} must be empty unless kind is polygon`);
    }
  }

  for (const field of ['insetTop', 'insetRight', 'insetBottom', 'insetLeft']) {
    validateLength(row, field, label, errors);
  }

  for (const field of ['roundHorizontal', 'roundVertical']) {
    const fieldLabel = `${label}.${field}`;
    const res = readField(row, field, label, errors);
    if (!res.ok) continue;
    if (!safeIsArray(res.value)) {
      errors.push(`${fieldLabel} must be an array of 0 or 4 radii, got ${describeValue(res.value)}`);
      continue;
    }
    const length = safeArrayLength(res.value);
    if (length !== 0 && length !== 4) {
      errors.push(`${fieldLabel} must contain 0 or exactly 4 radii, got ${length}`);
      continue;
    }
    for (let i = 0; i < length; i += 1) {
      const entry = safeGet(res.value, i);
      if (!entry.ok) {
        errors.push(`${fieldLabel}[${i}] could not be read`);
        continue;
      }
      validateLengthValue(entry.value, `${fieldLabel}[${i}]`, errors, 'length');
      const len = entry.value;
      if (isPlainRecord(len)) {
        const v = safeGet(len, 'value');
        if (v.ok && isFiniteNumber(v.value) && v.value < 0) {
          errors.push(`${fieldLabel}[${i}].value must be non-negative for clip radii`);
        }
      }
    }
  }

  validateRadius(row, 'radius', label, errors);
  validateRadius(row, 'radiusX', label, errors);
  validateRadius(row, 'radiusY', label, errors);
  validateAxis(row, 'positionX', label, errors);
  validateAxis(row, 'positionY', label, errors);
  validateFinite(row, 'refBoxX', label, errors);
  validateFinite(row, 'refBoxY', label, errors);
  validateFinite(row, 'refBoxW', label, errors, (v, fieldLabel, errs) => {
    if (!(v > 0)) errs.push(`${fieldLabel} must be > 0 for the clip reference box`);
  });
  validateFinite(row, 'refBoxH', label, errors, (v, fieldLabel, errs) => {
    if (!(v > 0)) errs.push(`${fieldLabel} must be > 0 for the clip reference box`);
  });
}

const FILTER_VALUE_KINDS = new Set([
  SIDE_V2_FILTER_KIND.blur,
  SIDE_V2_FILTER_KIND.brightness,
  SIDE_V2_FILTER_KIND.contrast,
  SIDE_V2_FILTER_KIND.grayscale,
  SIDE_V2_FILTER_KIND.invert,
  SIDE_V2_FILTER_KIND.opacity,
  SIDE_V2_FILTER_KIND.saturate,
  SIDE_V2_FILTER_KIND.sepia,
  SIDE_V2_FILTER_KIND.hueRotate,
]);
const FILTER_CLAMPED_KINDS = new Set([
  SIDE_V2_FILTER_KIND.grayscale,
  SIDE_V2_FILTER_KIND.invert,
  SIDE_V2_FILTER_KIND.opacity,
  SIDE_V2_FILTER_KIND.sepia,
]);

function validateFilterStep(step, label, errors) {
  if (!isPlainRecord(step)) {
    errors.push(`${label} must be a plain filter step object, got ${describeValue(step)}`);
    return;
  }
  checkUnknownFields(
    step,
    ['kind', 'value', 'resourceId', 'shadowRef', 'offsetX', 'offsetY', 'blur', 'color'],
    label,
    errors,
  );
  validateEnum(step, 'kind', label, errors, SIDE_V2_FILTER_KIND);
  validateFinite(step, 'value', label, errors);
  validateU32(step, 'resourceId', label, errors);
  validateU32(step, 'shadowRef', label, errors);
  validateFinite(step, 'offsetX', label, errors);
  validateFinite(step, 'offsetY', label, errors);
  validateFinite(step, 'blur', label, errors);
  validateColor(step, 'color', label, errors);

  const kindRes = safeGet(step, 'kind');
  const valueRes = safeGet(step, 'value');
  const resourceRes = safeGet(step, 'resourceId');
  const shadowRes = safeGet(step, 'shadowRef');
  const blurRes = safeGet(step, 'blur');
  if (!kindRes.ok || !Number.isInteger(kindRes.value)) return;
  const kind = kindRes.value;

  if (FILTER_VALUE_KINDS.has(kind)) {
    if (resourceRes.ok && resourceRes.value !== 0) {
      errors.push(`${label}.resourceId must be 0 unless kind is url`);
    }
    if (shadowRes.ok && shadowRes.value !== 0) {
      errors.push(`${label}.shadowRef must be 0 unless kind is drop-shadow`);
    }
    if (valueRes.ok && isFiniteNumber(valueRes.value)) {
      if (kind === SIDE_V2_FILTER_KIND.blur && valueRes.value < 0) {
        errors.push(`${label}.value must be non-negative for blur steps`);
      }
      if (kind !== SIDE_V2_FILTER_KIND.hueRotate && valueRes.value < 0) {
        errors.push(`${label}.value must be non-negative for adjust steps`);
      }
      if (FILTER_CLAMPED_KINDS.has(kind) && valueRes.value > 1) {
        errors.push(`${label}.value must be clamped to [0, 1] for this filter kind`);
      }
    }
  } else if (kind === SIDE_V2_FILTER_KIND.url) {
    if (resourceRes.ok && isU32Code(resourceRes.value) && resourceRes.value === 0) {
      errors.push(`${label}.resourceId must be a nonzero interned id for url steps`);
    }
    if (shadowRes.ok && shadowRes.value !== 0) {
      errors.push(`${label}.shadowRef must be 0 unless kind is drop-shadow`);
    }
  } else if (kind === SIDE_V2_FILTER_KIND.dropShadow) {
    if (resourceRes.ok && resourceRes.value !== 0) {
      errors.push(`${label}.resourceId must be 0 unless kind is url`);
    }
    if (blurRes.ok && isFiniteNumber(blurRes.value) && blurRes.value < 0) {
      errors.push(`${label}.blur must be non-negative for drop-shadow steps`);
    }
  }
}

function validateFilterRow(row, label, errors) {
  const steps = readChildArray(row, 'steps', label, errors, 1, 4096);
  if (steps) {
    for (let i = 0; i < steps.length; i += 1) {
      const entry = safeGet(steps.list, i);
      if (!entry.ok) {
        errors.push(`${steps.fieldLabel}[${i}] could not be read`);
        continue;
      }
      validateFilterStep(entry.value, `${steps.fieldLabel}[${i}]`, errors);
    }
  }
}

function validateBackgroundLayer(layer, label, errors) {
  if (!isPlainRecord(layer)) {
    errors.push(`${label} must be a plain background layer object, got ${describeValue(layer)}`);
    return;
  }
  checkUnknownFields(
    layer,
    ['kind', 'color', 'gradientRef', 'imageRef', 'sizeKind', 'sizeX', 'sizeY', 'positionX', 'positionY', 'repeatX', 'repeatY', 'clip', 'origin', 'attachment'],
    label,
    errors,
  );
  validateEnum(layer, 'kind', label, errors, SIDE_V2_BG_LAYER_KIND);
  validateColor(layer, 'color', label, errors);
  validateU32(layer, 'gradientRef', label, errors);
  validateU32(layer, 'imageRef', label, errors);
  validateEnum(layer, 'sizeKind', label, errors, SIDE_V2_BG_SIZE_KIND);
  validateLength(layer, 'sizeX', label, errors);
  validateLength(layer, 'sizeY', label, errors);
  validateAxis(layer, 'positionX', label, errors);
  validateAxis(layer, 'positionY', label, errors);
  validateEnum(layer, 'repeatX', label, errors, SIDE_V2_BG_REPEAT);
  validateEnum(layer, 'repeatY', label, errors, SIDE_V2_BG_REPEAT);
  validateEnum(layer, 'clip', label, errors, SIDE_V2_BG_CLIP);
  validateEnum(layer, 'origin', label, errors, SIDE_V2_BG_ORIGIN);
  validateEnum(layer, 'attachment', label, errors, SIDE_V2_BG_ATTACHMENT);

  const kindRes = safeGet(layer, 'kind');
  const gradRes = safeGet(layer, 'gradientRef');
  const imageRes = safeGet(layer, 'imageRef');
  if (kindRes.ok && Number.isInteger(kindRes.value)) {
    if (kindRes.value === SIDE_V2_BG_LAYER_KIND.gradient) {
      if (gradRes.ok && isU32Code(gradRes.value) && gradRes.value === 0) {
        errors.push(`${label}.gradientRef must be a nonzero gradients-table id for gradient layers`);
      }
      if (imageRes.ok && imageRes.value !== 0) {
        errors.push(`${label}.imageRef must be 0 for gradient layers`);
      }
    } else if (kindRes.value === SIDE_V2_BG_LAYER_KIND.image) {
      if (imageRes.ok && isU32Code(imageRes.value) && imageRes.value === 0) {
        errors.push(`${label}.imageRef must be a nonzero images-table id for image layers`);
      }
      if (gradRes.ok && gradRes.value !== 0) {
        errors.push(`${label}.gradientRef must be 0 for image layers`);
      }
    } else {
      if (gradRes.ok && gradRes.value !== 0) {
        errors.push(`${label}.gradientRef must be 0 unless kind is gradient`);
      }
      if (imageRes.ok && imageRes.value !== 0) {
        errors.push(`${label}.imageRef must be 0 unless kind is image`);
      }
    }
  }
  const sizeRes = safeGet(layer, 'sizeKind');
  if (sizeRes.ok && sizeRes.value === SIDE_V2_BG_SIZE_KIND.cover
    || sizeRes.ok && sizeRes.value === SIDE_V2_BG_SIZE_KIND.contain) {
    for (const field of ['sizeX', 'sizeY']) {
      const len = readField(layer, field, label, errors);
      if (len.ok && isPlainRecord(len.value)) {
        const unit = safeGet(len.value, 'unit');
        const val = safeGet(len.value, 'value');
        if (unit.ok && val.ok && (unit.value !== 0 || val.value !== 0)) {
          errors.push(`${label}.${field} must be unset when sizeKind is cover/contain`);
        }
      }
    }
  }
}

function validateBackgroundLayersRow(row, label, errors) {
  const layers = readChildArray(row, 'layers', label, errors, 1, 4096);
  if (layers) {
    for (let i = 0; i < layers.length; i += 1) {
      const entry = safeGet(layers.list, i);
      if (!entry.ok) {
        errors.push(`${layers.fieldLabel}[${i}] could not be read`);
        continue;
      }
      validateBackgroundLayer(entry.value, `${layers.fieldLabel}[${i}]`, errors);
    }
  }
}

// Grid track nodes nest via min/max/fitValue/tracks; ancestors + depth guard.

function validateTrackNode(track, label, errors, depth, ancestors) {
  if (depth > SIDE_TABLES_V2_MAX_TRACK_DEPTH) {
    errors.push(`${label} exceeds maximum track nesting depth ${SIDE_TABLES_V2_MAX_TRACK_DEPTH}`);
    return;
  }
  if (!isPlainRecord(track)) {
    errors.push(`${label} must be a plain track node object, got ${describeValue(track)}`);
    return;
  }
  if (ancestors.has(track)) {
    errors.push(`${label} is a cyclic track reference`);
    return;
  }
  ancestors.add(track);
  try {
    checkUnknownFields(
      track,
      ['kind', 'unit', 'value', 'countKind', 'count', 'min', 'max', 'fitValue', 'tracks', 'nameIds'],
      label,
      errors,
    );
    validateEnum(track, 'kind', label, errors, SIDE_V2_GRID_TRACK_KIND);
    validateEnum(track, 'countKind', label, errors, SIDE_V2_GRID_REPEAT_KIND);

    const unitRes = readField(track, 'unit', label, errors);
    if (unitRes.ok && !isEnumCode(unitRes.value, SIDE_V2_UNIT) && unitRes.value !== 0) {
      errors.push(`${label}.unit must be a known length unit code or 0, got ${describeValue(unitRes.value)}`);
    }
    validateFinite(track, 'value', label, errors);
    validateU32(track, 'count', label, errors);

    const kindRes = safeGet(track, 'kind');
    const kind = kindRes.ok && Number.isInteger(kindRes.value) ? kindRes.value : null;
    const valueRes = safeGet(track, 'value');
    const countRes = safeGet(track, 'count');
    const countKindRes = safeGet(track, 'countKind');

    const isSimple = kind === SIDE_V2_GRID_TRACK_KIND.auto
      || kind === SIDE_V2_GRID_TRACK_KIND.minContent
      || kind === SIDE_V2_GRID_TRACK_KIND.maxContent;
    const isLength = kind === SIDE_V2_GRID_TRACK_KIND.length;
    const isFr = kind === SIDE_V2_GRID_TRACK_KIND.fr;
    const isMinmax = kind === SIDE_V2_GRID_TRACK_KIND.minmax;
    const isFit = kind === SIDE_V2_GRID_TRACK_KIND.fitContent;
    const isRepeat = kind === SIDE_V2_GRID_TRACK_KIND.repeat;
    const isLineNames = kind === SIDE_V2_GRID_TRACK_KIND.lineNames;

    if (kind !== null) {
      if (isLength) {
        if (unitRes.ok && unitRes.value === 0) {
          errors.push(`${label}.unit must be a nonzero length unit code for length tracks`);
        }
        if (valueRes.ok && isFiniteNumber(valueRes.value) && valueRes.value < 0) {
          errors.push(`${label}.value must be non-negative for length tracks`);
        }
      } else if (isFr) {
        if (unitRes.ok && unitRes.value !== 0) {
          errors.push(`${label}.unit must be 0 for fr tracks`);
        }
        if (valueRes.ok && isFiniteNumber(valueRes.value) && valueRes.value < 0) {
          errors.push(`${label}.value must be non-negative for fr tracks`);
        }
      } else if (isSimple || isLineNames) {
        if (unitRes.ok && unitRes.value !== 0) {
          errors.push(`${label}.unit must be 0 for this track kind`);
        }
        if (valueRes.ok && valueRes.value !== 0) {
          errors.push(`${label}.value must be 0 for this track kind`);
        }
      } else if (isMinmax || isFit) {
        if (unitRes.ok && unitRes.value !== 0) {
          errors.push(`${label}.unit must be 0 for this track kind`);
        }
        if (valueRes.ok && valueRes.value !== 0) {
          errors.push(`${label}.value must be 0 for this track kind`);
        }
      } else if (isRepeat) {
        if (unitRes.ok && unitRes.value !== 0) {
          errors.push(`${label}.unit must be 0 for repeat tracks`);
        }
        if (valueRes.ok && valueRes.value !== 0) {
          errors.push(`${label}.value must be 0 for repeat tracks`);
        }
        if (countKindRes.ok && countKindRes.value === SIDE_V2_GRID_REPEAT_KIND.integer) {
          if (countRes.ok && !(isU32Code(countRes.value) && countRes.value >= 1)) {
            errors.push(`${label}.count must be an integer >= 1 for integer repeats`);
          }
        } else if (countKindRes.ok
          && (countKindRes.value === SIDE_V2_GRID_REPEAT_KIND.autoFill
            || countKindRes.value === SIDE_V2_GRID_REPEAT_KIND.autoFit)) {
          if (countRes.ok && countRes.value !== 0) {
            errors.push(`${label}.count must be 0 for auto-fill/auto-fit repeats`);
          }
        } else if (countKindRes.ok && countKindRes.value === SIDE_V2_GRID_REPEAT_KIND.unset) {
          errors.push(`${label}.countKind must name the repeat form for repeat tracks`);
        }
      }
      if (!isRepeat && countKindRes.ok && countKindRes.value !== 0) {
        errors.push(`${label}.countKind must be 0 unless kind is repeat`);
      }
      if (!isRepeat && countRes.ok && countRes.value !== 0) {
        errors.push(`${label}.count must be 0 unless kind is repeat`);
      }
    }

    const nullableNodes = ['min', 'max', 'fitValue'];
    for (const field of nullableNodes) {
      const res = readField(track, field, label, errors);
      if (!res.ok) continue;
      const expected = (field === 'fitValue' && isFit) || (isMinmax && (field === 'min' || field === 'max'));
      if (res.value === null) {
        if (expected) errors.push(`${label}.${field} must be a track node for this kind`);
        continue;
      }
      if (!expected) {
        errors.push(`${label}.${field} must be null for this track kind`);
        continue;
      }
      validateTrackNode(res.value, `${label}.${field}`, errors, depth + 1, ancestors);
      if (field === 'fitValue' && isPlainRecord(res.value)) {
        const childKind = safeGet(res.value, 'kind');
        if (!childKind.ok || childKind.value !== SIDE_V2_GRID_TRACK_KIND.length) {
          errors.push(`${label}.fitValue must be a length track`);
        }
      }
      if (field === 'min' && isMinmax && isPlainRecord(res.value)) {
        const childKind = safeGet(res.value, 'kind');
        if (childKind.ok && childKind.value === SIDE_V2_GRID_TRACK_KIND.fr) {
          errors.push(`${label}.min must not be an fr track`);
        }
        if (childKind.ok && (childKind.value === SIDE_V2_GRID_TRACK_KIND.minmax
          || childKind.value === SIDE_V2_GRID_TRACK_KIND.fitContent
          || childKind.value === SIDE_V2_GRID_TRACK_KIND.repeat
          || childKind.value === SIDE_V2_GRID_TRACK_KIND.lineNames)) {
          errors.push(`${label}.min must not be a ${describeValue(childKind.value)} track`);
        }
      }
      if (field === 'max' && isMinmax && isPlainRecord(res.value)) {
        const childKind = safeGet(res.value, 'kind');
        if (childKind.ok && (childKind.value === SIDE_V2_GRID_TRACK_KIND.minmax
          || childKind.value === SIDE_V2_GRID_TRACK_KIND.fitContent
          || childKind.value === SIDE_V2_GRID_TRACK_KIND.repeat
          || childKind.value === SIDE_V2_GRID_TRACK_KIND.lineNames)) {
          errors.push(`${label}.max must not be a ${describeValue(childKind.value)} track`);
        }
      }
    }

    const tracksRes = readField(track, 'tracks', label, errors);
    if (tracksRes.ok) {
      const tracksLabel = `${label}.tracks`;
      if (!safeIsArray(tracksRes.value)) {
        errors.push(`${tracksLabel} must be an array, got ${describeValue(tracksRes.value)}`);
      } else {
        const length = safeArrayLength(tracksRes.value);
        if (length < 0) {
          errors.push(`${tracksLabel} length could not be read`);
        } else if (length > SIDE_TABLES_V2_MAX_CHILDREN) {
          errors.push(`${tracksLabel} has ${length} entries, exceeding the supported limit ${SIDE_TABLES_V2_MAX_CHILDREN}`);
        } else if (isRepeat && length === 0) {
          errors.push(`${tracksLabel} must be non-empty for repeat tracks`);
        } else if (!isRepeat && length > 0) {
          errors.push(`${tracksLabel} must be empty unless kind is repeat`);
        } else {
          for (let i = 0; i < length; i += 1) {
            const entry = safeGet(tracksRes.value, i);
            if (!entry.ok) {
              errors.push(`${tracksLabel}[${i}] could not be read`);
              continue;
            }
            validateTrackNode(entry.value, `${tracksLabel}[${i}]`, errors, depth + 1, ancestors);
          }
        }
      }
    }

    const namesRes = readField(track, 'nameIds', label, errors);
    if (namesRes.ok) {
      const namesLabel = `${label}.nameIds`;
      if (!safeIsArray(namesRes.value)) {
        errors.push(`${namesLabel} must be an array of u32 interned ids, got ${describeValue(namesRes.value)}`);
      } else {
        const length = safeArrayLength(namesRes.value);
        if (length < 0) {
          errors.push(`${namesLabel} length could not be read`);
        } else if (length > SIDE_TABLES_V2_MAX_CHILDREN) {
          errors.push(`${namesLabel} has ${length} entries, exceeding the supported limit ${SIDE_TABLES_V2_MAX_CHILDREN}`);
        } else if (isLineNames && length === 0) {
          errors.push(`${namesLabel} must be non-empty for line-names tracks`);
        } else if (!isLineNames && length > 0) {
          errors.push(`${namesLabel} must be empty unless kind is line-names`);
        } else {
          for (let i = 0; i < length; i += 1) {
            const entry = safeGet(namesRes.value, i);
            if (!entry.ok) errors.push(`${namesLabel}[${i}] could not be read`);
            else if (!isU32Code(entry.value)) {
              errors.push(`${namesLabel}[${i}] must be a u32 integer, got ${describeValue(entry.value)}`);
            }
          }
        }
      }
    }
  } finally {
    ancestors.delete(track);
  }
}

function validateGridTracksRow(row, label, errors) {
  validateEnum(row, 'axis', label, errors, SIDE_V2_GRID_AXIS);
  const tracks = readChildArray(row, 'tracks', label, errors, 1, 4096);
  if (tracks) {
    const ancestors = new Set();
    for (let i = 0; i < tracks.length; i += 1) {
      const entry = safeGet(tracks.list, i);
      if (!entry.ok) {
        errors.push(`${tracks.fieldLabel}[${i}] could not be read`);
        continue;
      }
      validateTrackNode(entry.value, `${tracks.fieldLabel}[${i}]`, errors, 1, ancestors);
    }
  }
}

function validateEasingStops(entry, label, errors) {
  const stopsRes = safeGet(entry, 'easingStops');
  const kindRes = safeGet(entry, 'easingKind');
  if (!stopsRes.ok) {
    errors.push(`${label}.easingStops could not be read`);
    return;
  }
  const kind = kindRes.ok ? kindRes.value : null;
  const stopsLabel = `${label}.easingStops`;
  if (!safeIsArray(stopsRes.value)) {
    errors.push(`${stopsLabel} must be an array, got ${describeValue(stopsRes.value)}`);
    return;
  }
  const length = safeArrayLength(stopsRes.value);
  if (length < 0) {
    errors.push(`${stopsLabel} length could not be read`);
    return;
  }
  if (length > SIDE_TABLES_V2_MAX_CHILDREN) {
    errors.push(`${stopsLabel} has ${length} entries, exceeding the supported limit ${SIDE_TABLES_V2_MAX_CHILDREN}`);
    return;
  }
  if (kind === SIDE_V2_EASING_KIND.linearStops) {
    if (length < 4 || length % 2 !== 0) {
      errors.push(`${stopsLabel} must hold at least 2 offset/value pairs for linearStops easing`);
      return;
    }
  } else if (length > 0) {
    errors.push(`${stopsLabel} must be empty unless easingKind is linearStops`);
    return;
  }
  let previous = null;
  for (let i = 0; i < length; i += 1) {
    const ch = safeGet(stopsRes.value, i);
    if (!ch.ok) {
      errors.push(`${stopsLabel}[${i}] could not be read`);
      continue;
    }
    if (!isFiniteNumber(ch.value)) {
      errors.push(`${stopsLabel}[${i}] must be a finite number, got ${describeValue(ch.value)}`);
      continue;
    }
    if (i % 2 === 0) {
      if (ch.value < 0 || ch.value > 1) {
        errors.push(`${stopsLabel}[${i}] offset must be in [0, 1]`);
      }
      if (previous !== null && ch.value < previous) {
        errors.push(`${stopsLabel} offsets must be non-decreasing`);
      }
      previous = ch.value;
    }
  }
}

function validateAnimationEntry(entry, label, errors) {
  if (!isPlainRecord(entry)) {
    errors.push(`${label} must be a plain animation entry object, got ${describeValue(entry)}`);
    return;
  }
  checkUnknownFields(
    entry,
    ['entryKind', 'keyframesRef', 'propertyId', 'duration', 'delay', 'easingKind', 'easingKeyword', 'bezierX1', 'bezierY1', 'bezierX2', 'bezierY2', 'stepsCount', 'stepsPosition', 'iterationKind', 'iterationCount', 'direction', 'fillMode', 'playState', 'easingStops'],
    label,
    errors,
  );
  validateEnum(entry, 'entryKind', label, errors, SIDE_V2_ANIMATION_ENTRY_KIND);
  validateU32(entry, 'keyframesRef', label, errors);
  validateU32(entry, 'propertyId', label, errors);
  validateFinite(entry, 'duration', label, errors, (v, fieldLabel, errs) => {
    if (v < 0) errs.push(`${fieldLabel} must be non-negative (seconds)`);
  });
  validateFinite(entry, 'delay', label, errors);
  validateEnum(entry, 'easingKind', label, errors, SIDE_V2_EASING_KIND);
  validateEnum(entry, 'easingKeyword', label, errors, SIDE_V2_EASING_KEYWORD);
  validateFinite(entry, 'bezierX1', label, errors);
  validateFinite(entry, 'bezierY1', label, errors);
  validateFinite(entry, 'bezierX2', label, errors);
  validateFinite(entry, 'bezierY2', label, errors);
  validateU32(entry, 'stepsCount', label, errors);
  validateEnum(entry, 'stepsPosition', label, errors, SIDE_V2_STEPS_POSITION);
  validateEnum(entry, 'iterationKind', label, errors, SIDE_V2_ITERATION_KIND);
  validateFinite(entry, 'iterationCount', label, errors);
  validateEnum(entry, 'direction', label, errors, SIDE_V2_ANIMATION_DIRECTION);
  validateEnum(entry, 'fillMode', label, errors, SIDE_V2_FILL_MODE);
  validateEnum(entry, 'playState', label, errors, SIDE_V2_PLAY_STATE);
  validateEasingStops(entry, label, errors);

  const entryKindRes = safeGet(entry, 'entryKind');
  const easingKindRes = safeGet(entry, 'easingKind');
  const keywordRes = safeGet(entry, 'easingKeyword');
  const keyframesRes = safeGet(entry, 'keyframesRef');
  const propertyRes = safeGet(entry, 'propertyId');
  const iterationKindRes = safeGet(entry, 'iterationKind');
  const iterationCountRes = safeGet(entry, 'iterationCount');
  const stepsCountRes = safeGet(entry, 'stepsCount');
  const stepsPosRes = safeGet(entry, 'stepsPosition');
  const x1 = safeGet(entry, 'bezierX1');
  const x2 = safeGet(entry, 'bezierX2');

  if (entryKindRes.ok && Number.isInteger(entryKindRes.value)) {
    if (entryKindRes.value === SIDE_V2_ANIMATION_ENTRY_KIND.animation) {
      if (keyframesRes.ok && isU32Code(keyframesRes.value) && keyframesRes.value === 0) {
        errors.push(`${label}.keyframesRef must be a nonzero interned id for animation entries`);
      }
      if (propertyRes.ok && propertyRes.value !== 0) {
        errors.push(`${label}.propertyId must be 0 for animation entries`);
      }
    } else if (entryKindRes.value === SIDE_V2_ANIMATION_ENTRY_KIND.transition) {
      if (propertyRes.ok && isU32Code(propertyRes.value) && propertyRes.value === 0) {
        errors.push(`${label}.propertyId must be a nonzero interned id for transition entries`);
      }
      if (keyframesRes.ok && keyframesRes.value !== 0) {
        errors.push(`${label}.keyframesRef must be 0 for transition entries`);
      }
      if (iterationKindRes.ok && iterationKindRes.value !== 0) {
        errors.push(`${label}.iterationKind must be 0 for transition entries`);
      }
      if (iterationCountRes.ok && iterationCountRes.value !== 0) {
        errors.push(`${label}.iterationCount must be 0 for transition entries`);
      }
      if (stepsCountRes.ok && stepsCountRes.value !== 0) {
        errors.push(`${label}.stepsCount must be 0 for transition entries`);
      }
    }
  }

  if (easingKindRes.ok && Number.isInteger(easingKindRes.value)) {
    const easingKind = easingKindRes.value;
    if (easingKind === SIDE_V2_EASING_KIND.keyword) {
      if (keywordRes.ok && keywordRes.value === 0) {
        errors.push(`${label}.easingKeyword must be nonzero when easingKind is keyword`);
      }
    } else if (keywordRes.ok && keywordRes.value !== 0) {
      errors.push(`${label}.easingKeyword must be 0 unless easingKind is keyword`);
    }
    if (easingKind === SIDE_V2_EASING_KIND.cubicBezier) {
      if (x1.ok && isFiniteNumber(x1.value) && (x1.value < 0 || x1.value > 1)) {
        errors.push(`${label}.bezierX1 must be in [0, 1]`);
      }
      if (x2.ok && isFiniteNumber(x2.value) && (x2.value < 0 || x2.value > 1)) {
        errors.push(`${label}.bezierX2 must be in [0, 1]`);
      }
    } else {
      for (const field of ['bezierX1', 'bezierY1', 'bezierX2', 'bezierY2']) {
        const res = safeGet(entry, field);
        if (res.ok && res.value !== 0) {
          errors.push(`${label}.${field} must be 0 unless easingKind is cubicBezier`);
        }
      }
    }
    if (easingKind === SIDE_V2_EASING_KIND.steps) {
      if (stepsCountRes.ok && !(isU32Code(stepsCountRes.value) && stepsCountRes.value >= 1)) {
        errors.push(`${label}.stepsCount must be an integer >= 1 for steps easing`);
      }
      if (stepsPosRes.ok && stepsPosRes.value === SIDE_V2_STEPS_POSITION.jumpNone
        && stepsCountRes.ok && stepsCountRes.value < 2) {
        errors.push(`${label}.stepsCount must be >= 2 when stepsPosition is jumpNone`);
      }
    } else {
      if (stepsCountRes.ok && stepsCountRes.value !== 0) {
        errors.push(`${label}.stepsCount must be 0 unless easingKind is steps`);
      }
      if (stepsPosRes.ok && stepsPosRes.value !== 0) {
        errors.push(`${label}.stepsPosition must be 0 unless easingKind is steps`);
      }
    }
  }

  if (iterationKindRes.ok && iterationKindRes.value === SIDE_V2_ITERATION_KIND.finite) {
    if (iterationCountRes.ok && !(isFiniteNumber(iterationCountRes.value) && iterationCountRes.value > 0)) {
      errors.push(`${label}.iterationCount must be a positive finite number for finite iteration`);
    }
  } else if (iterationKindRes.ok && iterationKindRes.value === SIDE_V2_ITERATION_KIND.infinite) {
    if (iterationCountRes.ok && iterationCountRes.value !== 0) {
      errors.push(`${label}.iterationCount must be 0 when iterationKind is infinite`);
    }
  } else if (iterationKindRes.ok && iterationKindRes.value === SIDE_V2_ITERATION_KIND.unset) {
    if (iterationCountRes.ok && iterationCountRes.value !== 0) {
      errors.push(`${label}.iterationCount must be 0 when iterationKind is unset`);
    }
  }
}

function validateAnimationsRow(row, label, errors) {
  const entries = readChildArray(row, 'entries', label, errors, 1, 4096);
  if (entries) {
    for (let i = 0; i < entries.length; i += 1) {
      const entry = safeGet(entries.list, i);
      if (!entry.ok) {
        errors.push(`${entries.fieldLabel}[${i}] could not be read`);
        continue;
      }
      validateAnimationEntry(entry.value, `${entries.fieldLabel}[${i}]`, errors);
    }
  }
}

function validateTextExtrasRow(row, label, errors) {
  validateBool(row, 'hasTextStroke', label, errors);
  validateFinite(row, 'textStrokeWidth', label, errors, (v, fieldLabel, errs) => {
    if (v < 0) errs.push(`${fieldLabel} must be non-negative (px)`);
  });
  validateColor(row, 'textStrokeColor', label, errors);
  validateBool(row, 'hasTextFillColor', label, errors);
  validateColor(row, 'textFillColor', label, errors);
  validateU32(row, 'fontVariantNumericMask', label, errors);
  validateU32(row, 'fontFamilyId', label, errors);
  validateEnum(row, 'fontStyle', label, errors, SIDE_V2_FONT_STYLE);
  validateEnum(row, 'whiteSpace', label, errors, SIDE_V2_WHITE_SPACE);
  validateEnum(row, 'wordBreak', label, errors, SIDE_V2_WORD_BREAK);
  validateEnum(row, 'overflowWrap', label, errors, SIDE_V2_OVERFLOW_WRAP);

  const maskRes = safeGet(row, 'fontVariantNumericMask');
  if (maskRes.ok && isU32Code(maskRes.value)) {
    const mask = maskRes.value;
    const knownMask = 0
      | SIDE_V2_FONT_VARIANT_NUMERIC_BITS.normal
      | SIDE_V2_FONT_VARIANT_NUMERIC_BITS.liningNums
      | SIDE_V2_FONT_VARIANT_NUMERIC_BITS.oldstyleNums
      | SIDE_V2_FONT_VARIANT_NUMERIC_BITS.proportionalNums
      | SIDE_V2_FONT_VARIANT_NUMERIC_BITS.tabularNums
      | SIDE_V2_FONT_VARIANT_NUMERIC_BITS.diagonalFractions
      | SIDE_V2_FONT_VARIANT_NUMERIC_BITS.stackedFractions
      | SIDE_V2_FONT_VARIANT_NUMERIC_BITS.ordinal
      | SIDE_V2_FONT_VARIANT_NUMERIC_BITS.slashedZero;
    if ((mask & ~knownMask) !== 0) {
      errors.push(`${label}.fontVariantNumericMask sets unknown bits`);
    }
    const has = (bit) => (mask & bit) !== 0;
    if (has(SIDE_V2_FONT_VARIANT_NUMERIC_BITS.normal) && mask !== SIDE_V2_FONT_VARIANT_NUMERIC_BITS.normal) {
      errors.push(`${label}.fontVariantNumericMask 'normal' cannot be combined with other keywords`);
    }
    if (has(SIDE_V2_FONT_VARIANT_NUMERIC_BITS.liningNums) && has(SIDE_V2_FONT_VARIANT_NUMERIC_BITS.oldstyleNums)) {
      errors.push(`${label}.fontVariantNumericMask conflicting lining-nums/oldstyle-nums`);
    }
    if (has(SIDE_V2_FONT_VARIANT_NUMERIC_BITS.proportionalNums) && has(SIDE_V2_FONT_VARIANT_NUMERIC_BITS.tabularNums)) {
      errors.push(`${label}.fontVariantNumericMask conflicting proportional-nums/tabular-nums`);
    }
    if (has(SIDE_V2_FONT_VARIANT_NUMERIC_BITS.diagonalFractions) && has(SIDE_V2_FONT_VARIANT_NUMERIC_BITS.stackedFractions)) {
      errors.push(`${label}.fontVariantNumericMask conflicting diagonal-fractions/stacked-fractions`);
    }
  }
}

function validateTableStylesRow(row, label, errors) {
  validateEnum(row, 'tableLayout', label, errors, SIDE_V2_TABLE_LAYOUT);
  validateEnum(row, 'borderCollapse', label, errors, SIDE_V2_BORDER_COLLAPSE);
  validateLength(row, 'borderSpacingX', label, errors);
  validateLength(row, 'borderSpacingY', label, errors);
  validateU32(row, 'borderSpacingCount', label, errors);
  validateEnum(row, 'captionSide', label, errors, SIDE_V2_CAPTION_SIDE);
  validateEnum(row, 'emptyCells', label, errors, SIDE_V2_EMPTY_CELLS);

  const countRes = safeGet(row, 'borderSpacingCount');
  if (countRes.ok && isU32Code(countRes.value)) {
    if (countRes.value > 2) {
      errors.push(`${label}.borderSpacingCount must be 0, 1 or 2`);
    }
    for (const field of ['borderSpacingX', 'borderSpacingY']) {
      const lenRes = safeGet(row, field);
      if (!lenRes.ok || !isPlainRecord(lenRes.value)) continue;
      const unitRes = safeGet(lenRes.value, 'unit');
      const valueRes = safeGet(lenRes.value, 'value');
      if (!unitRes.ok || !valueRes.ok) continue;
      if (countRes.value === 0 && (unitRes.value !== 0 || valueRes.value !== 0)) {
        errors.push(`${label}.${field} must be unset when borderSpacingCount is 0`);
      }
      if ((countRes.value === 1 || countRes.value === 2)
        && isFiniteNumber(valueRes.value) && valueRes.value < 0) {
        errors.push(`${label}.${field}.value must be non-negative for border spacing`);
      }
      if (unitRes.value === SIDE_V2_UNIT.percent) {
        errors.push(`${label}.${field}.unit must not be percent for border spacing`);
      }
    }
    if (countRes.value === 1) {
      const yRes = safeGet(row, 'borderSpacingY');
      if (yRes.ok && isPlainRecord(yRes.value)) {
        const unitRes = safeGet(yRes.value, 'unit');
        const valueRes = safeGet(yRes.value, 'value');
        if (unitRes.ok && valueRes.ok && (unitRes.value !== 0 || valueRes.value !== 0)) {
          errors.push(`${label}.borderSpacingY must be unset when borderSpacingCount is 1`);
        }
      }
    }
  }
}

function validateImagesRow(row, label, errors) {
  validateU32(row, 'resourceId', label, errors);
  validateFinite(row, 'intrinsicWidth', label, errors, (v, fieldLabel, errs) => {
    if (v < 0) errs.push(`${fieldLabel} must be non-negative`);
  });
  validateFinite(row, 'intrinsicHeight', label, errors, (v, fieldLabel, errs) => {
    if (v < 0) errs.push(`${fieldLabel} must be non-negative`);
  });
  validateEnum(row, 'objectFit', label, errors, SIDE_V2_OBJECT_FIT);
  validateAxis(row, 'objectPositionX', label, errors);
  validateAxis(row, 'objectPositionY', label, errors);
}

const ROW_FIELDS_BY_KIND = Object.freeze({
  gradients: Object.freeze(['kind', 'angle', 'center', 'end', 'shape', 'sizeKind', 'sizeX', 'sizeY', 'stops']),
  shadows: Object.freeze(['target', 'layers']),
  transforms: Object.freeze(['matrix', 'originX', 'originY', 'originZ', 'translatePercentX', 'translatePercentY', 'perspective']),
  clipShapes: Object.freeze(['kind', 'fillRule', 'points', 'insetTop', 'insetRight', 'insetBottom', 'insetLeft', 'roundHorizontal', 'roundVertical', 'radius', 'radiusX', 'radiusY', 'positionX', 'positionY', 'refBoxX', 'refBoxY', 'refBoxW', 'refBoxH']),
  filters: Object.freeze(['steps']),
  backdropFilters: Object.freeze(['steps']),
  backgroundLayers: Object.freeze(['layers']),
  gridTracks: Object.freeze(['axis', 'tracks']),
  animations: Object.freeze(['entries']),
  textExtras: Object.freeze(['hasTextStroke', 'textStrokeWidth', 'textStrokeColor', 'hasTextFillColor', 'textFillColor', 'fontVariantNumericMask', 'fontFamilyId', 'fontStyle', 'whiteSpace', 'wordBreak', 'overflowWrap']),
  tableStyles: Object.freeze(['tableLayout', 'borderCollapse', 'borderSpacingX', 'borderSpacingY', 'borderSpacingCount', 'captionSide', 'emptyCells']),
  images: Object.freeze(['resourceId', 'intrinsicWidth', 'intrinsicHeight', 'objectFit', 'objectPositionX', 'objectPositionY']),
});

const ROW_VALIDATORS = Object.freeze({
  gradients: validateGradientsRow,
  shadows: validateShadowsRow,
  transforms: validateTransformsRow,
  clipShapes: validateClipShapesRow,
  filters: validateFilterRow,
  backdropFilters: validateFilterRow,
  backgroundLayers: validateBackgroundLayersRow,
  gridTracks: validateGridTracksRow,
  animations: validateAnimationsRow,
  textExtras: validateTextExtrasRow,
  tableStyles: validateTableStylesRow,
  images: validateImagesRow,
});

function isKnownTableKind(tableKind) {
  return typeof tableKind === 'string' && OWN.call(SIDE_TABLE_INDEX, tableKind);
}

/**
 * Collect structured validation errors for one typed side-table row without
 * throwing, even on hostile input (revoked proxies, throwing getters,
 * cyclic track nodes). Returns an array of human-readable error strings;
 * an empty array means the row is valid.
 *
 * @param {*} tableKind one of SIDE_TABLE_KIND
 * @param {*} row candidate row object
 * @returns {string[]} structured errors (empty when valid)
 */
export function collectSideRowErrors(tableKind, row) {
  try {
    const errors = [];
    if (!isKnownTableKind(tableKind)) {
      return [`unknown side table kind ${describeValue(tableKind)}`];
    }
    const label = `${tableKind} row`;
    if (!isPlainRecord(row)) {
      return [`${label} must be a plain object, got ${describeValue(row)}`];
    }
    checkUnknownFields(row, ROW_FIELDS_BY_KIND[tableKind], label, errors);
    ROW_VALIDATORS[tableKind](row, label, errors);
    return errors;
  } catch {
    return [`${String(tableKind)} row: hostile input could not be validated`];
  }
}

/**
 * Strictly validate one typed side-table row. Throws TypeError for shape
 * problems and RangeError for out-of-range values (the collected error text
 * decides the class: enum/code/range wording maps to RangeError).
 *
 * @param {*} tableKind one of SIDE_TABLE_KIND
 * @param {*} row candidate row object
 * @returns {true}
 */
function isRangeErrorText(text) {
  if (/unknown side table kind|must be a plain|must be an array|is not a declared field|could not be read|could not be inspected|got (null|undefined|true|false|object|array|symbol|function|"[^"]*")/.test(text)) {
    return false;
  }
  return /must be|exactly|at least|exceeding|non-negative|non-decreasing|in \[0, 1\]|unknown|conflicting|cannot|must not|must contain|must carry|must hold|must name|unset|cyclic|exceeds/.test(text);
}

export function validateSideRow(tableKind, row) {
  const errors = collectSideRowErrors(tableKind, row);
  if (errors.length > 0) {
    const first = errors[0];
    throw isRangeErrorText(first)
      ? new RangeError(`validateSideRow(${String(tableKind)}): ${first}`)
      : new TypeError(`validateSideRow(${String(tableKind)}): ${first}`);
  }
  return true;
}

/**
 * Create an empty side-tables container: one fresh array per table kind.
 * Rows appended with `addSideRow` are stored as canonical deep copies, so
 * later mutation of the caller's row object cannot corrupt the table.
 *
 * @returns {object} tables object keyed by SIDE_TABLE_KIND
 */
export function createSideTables() {
  const tables = {};
  for (const kind of SIDE_TABLE_KIND) tables[kind] = [];
  return tables;
}

function collectTablesErrorsInner(tables) {
  const errors = [];
  if (!isPlainRecord(tables)) {
    return [`side tables must be a plain object, got ${describeValue(tables)}`];
  }
  checkUnknownFields(tables, SIDE_TABLE_KIND, 'side tables', errors);
  for (const kind of SIDE_TABLE_KIND) {
    const res = readField(tables, kind, 'side tables', errors);
    if (!res.ok) continue;
    const tableLabel = `side tables.${kind}`;
    if (!safeIsArray(res.value)) {
      errors.push(`${tableLabel} must be an array of rows, got ${describeValue(res.value)}`);
      continue;
    }
    const length = safeArrayLength(res.value);
    if (length < 0) {
      errors.push(`${tableLabel} length could not be read`);
      continue;
    }
    if (length > SIDE_TABLES_V2_MAX_ROWS_PER_TABLE) {
      errors.push(`${tableLabel} has ${length} rows, exceeding the supported limit ${SIDE_TABLES_V2_MAX_ROWS_PER_TABLE}`);
      continue;
    }
    for (let i = 0; i < length; i += 1) {
      const entry = safeGet(res.value, i);
      if (!entry.ok) {
        errors.push(`${tableLabel}[${i}] could not be read`);
        continue;
      }
      const rowErrors = collectSideRowErrors(kind, entry.value);
      for (const e of rowErrors) errors.push(`${tableLabel}[${i}]: ${e}`);
    }
  }
  return errors;
}

/**
 * Collect structured validation errors for a whole side-tables container
 * without throwing, even on hostile input. An empty result means every
 * present table is an array of valid rows.
 *
 * @param {*} tables candidate container from createSideTables()
 * @returns {string[]} structured errors (empty when valid)
 */
export function collectSideTablesErrors(tables) {
  try {
    return collectTablesErrorsInner(tables);
  } catch {
    return ['side tables: hostile input could not be validated'];
  }
}

// ---------------------------------------------------------------------------
// Canonical cloning, deduplication and id allocation
// ---------------------------------------------------------------------------

function cloneRowValue(value, depth) {
  if (depth > 32) {
    throw new TypeError('cloneSideRow: row exceeds maximum nesting depth');
  }
  if (value === null || typeof value !== 'object') {
    return value === 0 ? 0 : value;
  }
  if (Array.isArray(value)) {
    const out = new Array(value.length);
    for (let i = 0; i < value.length; i += 1) {
      out[i] = cloneRowValue(value[i], depth + 1);
    }
    return out;
  }
  const out = {};
  for (const key of Object.keys(value)) {
    out[key] = cloneRowValue(value[key], depth + 1);
  }
  return out;
}

/**
 * Deep-clone a validated side-table row into plain canonical JS objects and
 * arrays (numbers copied as-is, `-0` normalized to `+0`). The clone shares
 * no references with the input.
 */
export function cloneSideRow(row) {
  return cloneRowValue(row, 0);
}

// ---------------------------------------------------------------------------
// Binary codec (little-endian u32 words, 4-byte aligned)
// ---------------------------------------------------------------------------

const f32Scratch = new Float32Array(1);
const u32Scratch = new Uint32Array(f32Scratch.buffer);

function f32Word(value, label) {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new TypeError(`encodeSideTablesV2: ${label} must be a finite number`);
  }
  const rounded = Math.fround(value);
  if (!Number.isFinite(rounded)) {
    throw new RangeError(`encodeSideTablesV2: ${label} value ${value} overflows f32`);
  }
  f32Scratch[0] = rounded === 0 ? 0 : rounded;
  return u32Scratch[0];
}

function bitsToF32(bits) {
  u32Scratch[0] = bits >>> 0;
  return f32Scratch[0];
}

function pushLength(words, len) {
  words.push(len.unit >>> 0);
  words.push(f32Word(len.value, 'length.value'));
}

function pushColor(words, color) {
  for (let i = 0; i < 4; i += 1) words.push(f32Word(color[i], 'color'));
}

function pushAxis(words, axis) {
  words.push(axis.kind >>> 0);
  words.push(axis.keyword >>> 0);
  words.push(axis.unit >>> 0);
  words.push(f32Word(axis.value, 'axis.value'));
}

function pushTrackNode(words, track) {
  words.push(track.kind >>> 0);
  words.push(track.unit >>> 0);
  words.push(f32Word(track.value, 'track.value'));
  words.push(track.countKind >>> 0);
  words.push(track.count >>> 0);
  for (const field of ['min', 'max', 'fitValue']) {
    const child = track[field];
    words.push(child === null ? 0 : 1);
    if (child !== null) pushTrackNode(words, child);
  }
  words.push(track.tracks.length >>> 0);
  for (const child of track.tracks) pushTrackNode(words, child);
  words.push(track.nameIds.length >>> 0);
  for (const id of track.nameIds) words.push(id >>> 0);
}

function pushFilterStep(words, step) {
  words.push(step.kind >>> 0);
  words.push(f32Word(step.value, 'filterStep.value'));
  words.push(step.resourceId >>> 0);
  words.push(step.shadowRef >>> 0);
  words.push(f32Word(step.offsetX, 'filterStep.offsetX'));
  words.push(f32Word(step.offsetY, 'filterStep.offsetY'));
  words.push(f32Word(step.blur, 'filterStep.blur'));
  pushColor(words, step.color);
}

function pushBackgroundLayer(words, layer) {
  words.push(layer.kind >>> 0);
  pushColor(words, layer.color);
  words.push(layer.gradientRef >>> 0);
  words.push(layer.imageRef >>> 0);
  words.push(layer.sizeKind >>> 0);
  pushLength(words, layer.sizeX);
  pushLength(words, layer.sizeY);
  pushAxis(words, layer.positionX);
  pushAxis(words, layer.positionY);
  words.push(layer.repeatX >>> 0);
  words.push(layer.repeatY >>> 0);
  words.push(layer.clip >>> 0);
  words.push(layer.origin >>> 0);
  words.push(layer.attachment >>> 0);
}

function pushAnimationEntry(words, entry) {
  words.push(entry.entryKind >>> 0);
  words.push(entry.keyframesRef >>> 0);
  words.push(entry.propertyId >>> 0);
  words.push(f32Word(entry.duration, 'animationEntry.duration'));
  words.push(f32Word(entry.delay, 'animationEntry.delay'));
  words.push(entry.easingKind >>> 0);
  words.push(entry.easingKeyword >>> 0);
  words.push(f32Word(entry.bezierX1, 'animationEntry.bezierX1'));
  words.push(f32Word(entry.bezierY1, 'animationEntry.bezierY1'));
  words.push(f32Word(entry.bezierX2, 'animationEntry.bezierX2'));
  words.push(f32Word(entry.bezierY2, 'animationEntry.bezierY2'));
  words.push(entry.stepsCount >>> 0);
  words.push(entry.stepsPosition >>> 0);
  words.push(entry.iterationKind >>> 0);
  words.push(f32Word(entry.iterationCount, 'animationEntry.iterationCount'));
  words.push(entry.direction >>> 0);
  words.push(entry.fillMode >>> 0);
  words.push(entry.playState >>> 0);
  words.push(entry.easingStops.length >>> 0);
  for (const stop of entry.easingStops) words.push(f32Word(stop, 'animationEntry.easingStops'));
}

function encodeRowWords(tableKind, row) {
  validateSideRow(tableKind, row);
  const words = [];
  switch (tableKind) {
    case 'gradients': {
      words.push(row.kind >>> 0);
      pushLength(words, row.angle);
      pushLength(words, row.center.x);
      pushLength(words, row.center.y);
      pushLength(words, row.end.x);
      pushLength(words, row.end.y);
      words.push(row.shape >>> 0);
      words.push(row.sizeKind >>> 0);
      pushLength(words, row.sizeX);
      pushLength(words, row.sizeY);
      words.push(row.stops.length >>> 0);
      for (const stop of row.stops) {
        pushLength(words, stop.offset);
        pushColor(words, stop.color);
      }
      break;
    }
    case 'shadows': {
      words.push(row.target >>> 0);
      words.push(row.layers.length >>> 0);
      for (const layer of row.layers) {
        words.push(f32Word(layer.offsetX, 'shadowLayer.offsetX'));
        words.push(f32Word(layer.offsetY, 'shadowLayer.offsetY'));
        words.push(f32Word(layer.blur, 'shadowLayer.blur'));
        words.push(f32Word(layer.spread, 'shadowLayer.spread'));
        pushColor(words, layer.color);
        words.push(layer.inset ? 1 : 0);
      }
      break;
    }
    case 'transforms': {
      for (const value of row.matrix) words.push(f32Word(value, 'transform.matrix'));
      pushLength(words, row.originX);
      pushLength(words, row.originY);
      pushLength(words, row.originZ);
      words.push(f32Word(row.translatePercentX, 'transform.translatePercentX'));
      words.push(f32Word(row.translatePercentY, 'transform.translatePercentY'));
      pushLength(words, row.perspective);
      break;
    }
    case 'clipShapes': {
      words.push(row.kind >>> 0);
      words.push(row.fillRule >>> 0);
      words.push(row.points.length >>> 0);
      for (const point of row.points) {
        pushLength(words, point.x);
        pushLength(words, point.y);
      }
      pushLength(words, row.insetTop);
      pushLength(words, row.insetRight);
      pushLength(words, row.insetBottom);
      pushLength(words, row.insetLeft);
      words.push(row.roundHorizontal.length >>> 0);
      for (const len of row.roundHorizontal) pushLength(words, len);
      words.push(row.roundVertical.length >>> 0);
      for (const len of row.roundVertical) pushLength(words, len);
      pushAxis(words, row.radius);
      pushAxis(words, row.radiusX);
      pushAxis(words, row.radiusY);
      pushAxis(words, row.positionX);
      pushAxis(words, row.positionY);
      words.push(f32Word(row.refBoxX, 'clipShape.refBoxX'));
      words.push(f32Word(row.refBoxY, 'clipShape.refBoxY'));
      words.push(f32Word(row.refBoxW, 'clipShape.refBoxW'));
      words.push(f32Word(row.refBoxH, 'clipShape.refBoxH'));
      break;
    }
    case 'filters':
    case 'backdropFilters': {
      words.push(row.steps.length >>> 0);
      for (const step of row.steps) pushFilterStep(words, step);
      break;
    }
    case 'backgroundLayers': {
      words.push(row.layers.length >>> 0);
      for (const layer of row.layers) pushBackgroundLayer(words, layer);
      break;
    }
    case 'gridTracks': {
      words.push(row.axis >>> 0);
      words.push(row.tracks.length >>> 0);
      for (const track of row.tracks) pushTrackNode(words, track);
      break;
    }
    case 'animations': {
      words.push(row.entries.length >>> 0);
      for (const entry of row.entries) pushAnimationEntry(words, entry);
      break;
    }
    case 'textExtras': {
      words.push(row.hasTextStroke ? 1 : 0);
      words.push(f32Word(row.textStrokeWidth, 'textExtras.textStrokeWidth'));
      pushColor(words, row.textStrokeColor);
      words.push(row.hasTextFillColor ? 1 : 0);
      pushColor(words, row.textFillColor);
      words.push(row.fontVariantNumericMask >>> 0);
      words.push(row.fontFamilyId >>> 0);
      words.push(row.fontStyle >>> 0);
      words.push(row.whiteSpace >>> 0);
      words.push(row.wordBreak >>> 0);
      words.push(row.overflowWrap >>> 0);
      break;
    }
    case 'tableStyles': {
      words.push(row.tableLayout >>> 0);
      words.push(row.borderCollapse >>> 0);
      pushLength(words, row.borderSpacingX);
      pushLength(words, row.borderSpacingY);
      words.push(row.borderSpacingCount >>> 0);
      words.push(row.captionSide >>> 0);
      words.push(row.emptyCells >>> 0);
      break;
    }
    case 'images': {
      words.push(row.resourceId >>> 0);
      words.push(f32Word(row.intrinsicWidth, 'image.intrinsicWidth'));
      words.push(f32Word(row.intrinsicHeight, 'image.intrinsicHeight'));
      words.push(row.objectFit >>> 0);
      pushAxis(words, row.objectPositionX);
      pushAxis(words, row.objectPositionY);
      break;
    }
    default:
      throw new TypeError(`encodeSideTablesV2: unknown side table kind ${describeValue(tableKind)}`);
  }
  return words;
}

function rowKey(tableKind, row) {
  return encodeRowWords(tableKind, row).join(',');
}

function wordsToBytes(words) {
  const out = new Uint8Array(words.length * 4);
  const view = new DataView(out.buffer);
  for (let i = 0; i < words.length; i += 1) {
    view.setUint32(i * 4, words[i] >>> 0, true);
  }
  return out;
}

function compareByteArrays(a, b) {
  const len = Math.min(a.length, b.length);
  for (let i = 0; i < len; i += 1) {
    if (a[i] !== b[i]) return a[i] - b[i];
  }
  return a.length - b.length;
}

/**
 * Validate `row`, deduplicate it against the existing rows of `tables`
 * (by canonical encoded content), append a canonical deep copy when new,
 * and return the stable 1-based u32 id (id 0 is reserved for none, matching
 * the StyleRecord v2 ref-word convention). Equal rows always return the
 * same id within one tables container.
 *
 * @param {object} tables container from createSideTables()
 * @param {*} tableKind one of SIDE_TABLE_KIND
 * @param {*} row typed row object (validated strictly)
 * @returns {number} 1-based u32 id
 */
export function addSideRow(tables, tableKind, row) {
  if (!isKnownTableKind(tableKind)) {
    throw new TypeError(`addSideRow: unknown side table kind ${describeValue(tableKind)}`);
  }
  let table;
  try {
    if (tables === null || typeof tables !== 'object') {
      throw new TypeError('addSideRow: tables must be a side-tables container object');
    }
    table = tables[tableKind];
  } catch (err) {
    if (err instanceof TypeError) throw err;
    throw new TypeError('addSideRow: tables could not be read');
  }
  if (!Array.isArray(table)) {
    throw new TypeError(`addSideRow: tables.${tableKind} must be an array created by createSideTables()`);
  }
  const key = rowKey(tableKind, row);
  for (let i = 0; i < table.length; i += 1) {
    if (rowKey(tableKind, table[i]) === key) return i + 1;
  }
  if (table.length >= SIDE_TABLES_V2_MAX_ROWS_PER_TABLE) {
    throw new RangeError(`addSideRow: tables.${tableKind} already holds the maximum ${SIDE_TABLES_V2_MAX_ROWS_PER_TABLE} rows`);
  }
  table.push(cloneSideRow(row));
  return table.length;
}

/**
 * Return a normalized deep copy of `tables`: each table deduplicated by
 * canonical encoded content and sorted by encoded row bytes. Two containers
 * holding the same logical rows in different insertion orders canonicalize
 * to identical containers (and identical encodings).
 *
 * @param {object} tables container from createSideTables()
 * @returns {object} new canonical tables container (inputs not mutated)
 */
export function canonicalizeSideTables(tables) {
  const errors = collectSideTablesErrors(tables);
  if (errors.length > 0) {
    throw new RangeError(`canonicalizeSideTables: ${errors[0]}`);
  }
  const out = createSideTables();
  for (const kind of SIDE_TABLE_KIND) {
    const seen = new Map();
    for (const row of tables[kind]) {
      const bytes = wordsToBytes(encodeRowWords(kind, row));
      let key = '';
      for (let i = 0; i < bytes.length; i += 1) key += String.fromCharCode(bytes[i]);
      if (!seen.has(key)) seen.set(key, { row: cloneSideRow(row), bytes });
    }
    const unique = Array.from(seen.values());
    unique.sort((a, b) => compareByteArrays(a.bytes, b.bytes));
    out[kind] = unique.map((entry) => entry.row);
  }
  return out;
}

/**
 * Encode a side-tables container into canonical little-endian bytes:
 * header words (magic "ASV2", version, table count), then per table a u32
 * row count followed by each row in schema field order. Identical logical
 * containers encode byte-identically; with `{ canonical: true }` the
 * container is canonicalized first (deduplicated + sorted), so insertion
 * order of equal rows does not affect the bytes.
 *
 * @param {object} tables container from createSideTables()
 * @param {{ canonical?: boolean }} [options]
 * @returns {Uint8Array}
 */
export function encodeSideTablesV2(tables, options) {
  const canonical = options !== null && typeof options === 'object' && options.canonical === true;
  const source = canonical ? canonicalizeSideTables(tables) : tables;
  const errors = collectSideTablesErrors(source);
  if (errors.length > 0) {
    const first = errors[0];
    throw isRangeErrorText(first)
      ? new RangeError(`encodeSideTablesV2: ${first}`)
      : new TypeError(`encodeSideTablesV2: ${first}`);
  }
  const words = [SIDE_TABLES_V2_MAGIC_WORD >>> 0, SIDE_TABLES_V2_VERSION >>> 0, SIDE_TABLE_KIND.length >>> 0];
  for (const kind of SIDE_TABLE_KIND) {
    const rows = source[kind];
    words.push(rows.length >>> 0);
    for (const row of rows) {
      for (const word of encodeRowWords(kind, row)) words.push(word);
    }
  }
  return wordsToBytes(words);
}

// ---------------------------------------------------------------------------
// Strict decoder: every count is bounds-checked against the remaining byte
// length before any allocation driven by it.
// ---------------------------------------------------------------------------

function makeReader(bytes) {
  let buffer;
  let byteOffset = 0;
  let byteLength = 0;
  if (bytes instanceof Uint8Array) {
    buffer = bytes.buffer;
    byteOffset = bytes.byteOffset;
    byteLength = bytes.byteLength;
  } else if (bytes instanceof ArrayBuffer) {
    buffer = bytes;
    byteOffset = 0;
    byteLength = bytes.byteLength;
  } else {
    throw new TypeError('decodeSideTablesV2: expected a Uint8Array or ArrayBuffer');
  }
  if (byteLength % 4 !== 0) {
    throw new RangeError('decodeSideTablesV2: byte length must be a multiple of 4 (word aligned)');
  }
  return {
    view: new DataView(buffer, byteOffset, byteLength),
    byteLength,
    wordCursor: 0,
    totalWords: byteLength / 4,
  };
}

function remainingWords(reader) {
  return reader.totalWords - reader.wordCursor;
}

function needWords(reader, count, what) {
  if (count > remainingWords(reader)) {
    throw new RangeError(`decodeSideTablesV2: truncated stream while reading ${what}`);
  }
}

function readWord(reader, what) {
  needWords(reader, 1, what);
  const value = reader.view.getUint32(reader.wordCursor * 4, true);
  reader.wordCursor += 1;
  return value >>> 0;
}

function readF32(reader, what) {
  const bits = readWord(reader, what);
  const value = bitsToF32(bits);
  if (!Number.isFinite(value)) {
    throw new RangeError(`decodeSideTablesV2: non-finite f32 payload while reading ${what}`);
  }
  return value === 0 ? 0 : value;
}

function readBool(reader, what) {
  const value = readWord(reader, what);
  if (value === 0) return false;
  if (value === 1) return true;
  throw new RangeError(`decodeSideTablesV2: invalid bool word ${value} while reading ${what}`);
}

function readEnum(reader, table, what, allowZero) {
  const value = readWord(reader, what);
  if (value === 0 && allowZero) return 0;
  if (!tableValuesOf(table).has(value)) {
    throw new RangeError(`decodeSideTablesV2: unknown enum code ${value} while reading ${what}`);
  }
  return value;
}

function readCount(reader, max, what) {
  const value = readWord(reader, what);
  if (value > max) {
    throw new RangeError(`decodeSideTablesV2: ${what} count ${value} exceeds the supported limit ${max}`);
  }
  if (value > remainingWords(reader)) {
    throw new RangeError(`decodeSideTablesV2: ${what} count ${value} exceeds the remaining stream`);
  }
  return value;
}

function readLength(reader, what, unitTable) {
  const table = unitTable === 'angle' ? SIDE_V2_ANGLE_UNIT : SIDE_V2_UNIT;
  const unit = readEnum(reader, table, `${what}.unit`, true);
  const value = readF32(reader, `${what}.value`);
  return { value, unit };
}

function readColor(reader, what) {
  return [
    readF32(reader, `${what}[0]`),
    readF32(reader, `${what}[1]`),
    readF32(reader, `${what}[2]`),
    readF32(reader, `${what}[3]`),
  ];
}

function readAxis(reader, what, keywordTable) {
  const kind = readWord(reader, `${what}.kind`);
  if (kind > 2) {
    throw new RangeError(`decodeSideTablesV2: unknown axis kind ${kind} while reading ${what}`);
  }
  const keyword = readEnum(reader, keywordTable, `${what}.keyword`, true);
  const unit = readEnum(reader, SIDE_V2_UNIT, `${what}.unit`, true);
  const value = readF32(reader, `${what}.value`);
  return { kind, keyword, unit, value };
}

function readTrackNode(reader, what, depth) {
  if (depth > SIDE_TABLES_V2_MAX_TRACK_DEPTH) {
    throw new RangeError(`decodeSideTablesV2: track nesting exceeds depth ${SIDE_TABLES_V2_MAX_TRACK_DEPTH} at ${what}`);
  }
  needWords(reader, 5, what);
  const kind = readEnum(reader, SIDE_V2_GRID_TRACK_KIND, `${what}.kind`, false);
  const unit = readEnum(reader, SIDE_V2_UNIT, `${what}.unit`, true);
  const value = readF32(reader, `${what}.value`);
  const countKind = readEnum(reader, SIDE_V2_GRID_REPEAT_KIND, `${what}.countKind`, true);
  const count = readWord(reader, `${what}.count`);
  const node = { kind, unit, value, countKind, count, min: null, max: null, fitValue: null, tracks: [], nameIds: [] };
  for (const field of ['min', 'max', 'fitValue']) {
    const present = readWord(reader, `${what}.${field}Present`);
    if (present === 1) {
      node[field] = readTrackNode(reader, `${what}.${field}`, depth + 1);
    } else if (present !== 0) {
      throw new RangeError(`decodeSideTablesV2: invalid presence word ${present} while reading ${what}.${field}`);
    }
  }
  const trackCount = readCount(reader, SIDE_TABLES_V2_MAX_CHILDREN, `${what}.tracks`);
  for (let i = 0; i < trackCount; i += 1) {
    node.tracks.push(readTrackNode(reader, `${what}.tracks[${i}]`, depth + 1));
  }
  const nameCount = readCount(reader, SIDE_TABLES_V2_MAX_CHILDREN, `${what}.nameIds`);
  for (let i = 0; i < nameCount; i += 1) {
    node.nameIds.push(readWord(reader, `${what}.nameIds[${i}]`));
  }
  return node;
}

function readFilterStep(reader, what) {
  const kind = readEnum(reader, SIDE_V2_FILTER_KIND, `${what}.kind`, false);
  const value = readF32(reader, `${what}.value`);
  const resourceId = readWord(reader, `${what}.resourceId`);
  const shadowRef = readWord(reader, `${what}.shadowRef`);
  const offsetX = readF32(reader, `${what}.offsetX`);
  const offsetY = readF32(reader, `${what}.offsetY`);
  const blur = readF32(reader, `${what}.blur`);
  const color = readColor(reader, `${what}.color`);
  return { kind, value, resourceId, shadowRef, offsetX, offsetY, blur, color };
}

function readBackgroundLayer(reader, what) {
  const kind = readEnum(reader, SIDE_V2_BG_LAYER_KIND, `${what}.kind`, false);
  const color = readColor(reader, `${what}.color`);
  const gradientRef = readWord(reader, `${what}.gradientRef`);
  const imageRef = readWord(reader, `${what}.imageRef`);
  const sizeKind = readEnum(reader, SIDE_V2_BG_SIZE_KIND, `${what}.sizeKind`, true);
  const sizeX = readLength(reader, `${what}.sizeX`, 'length');
  const sizeY = readLength(reader, `${what}.sizeY`, 'length');
  const positionX = readAxis(reader, `${what}.positionX`, SIDE_V2_POSITION_KEYWORD);
  const positionY = readAxis(reader, `${what}.positionY`, SIDE_V2_POSITION_KEYWORD);
  const repeatX = readEnum(reader, SIDE_V2_BG_REPEAT, `${what}.repeatX`, true);
  const repeatY = readEnum(reader, SIDE_V2_BG_REPEAT, `${what}.repeatY`, true);
  const clip = readEnum(reader, SIDE_V2_BG_CLIP, `${what}.clip`, true);
  const origin = readEnum(reader, SIDE_V2_BG_ORIGIN, `${what}.origin`, true);
  const attachment = readEnum(reader, SIDE_V2_BG_ATTACHMENT, `${what}.attachment`, true);
  return { kind, color, gradientRef, imageRef, sizeKind, sizeX, sizeY, positionX, positionY, repeatX, repeatY, clip, origin, attachment };
}

function readAnimationEntry(reader, what) {
  const entryKind = readEnum(reader, SIDE_V2_ANIMATION_ENTRY_KIND, `${what}.entryKind`, false);
  const keyframesRef = readWord(reader, `${what}.keyframesRef`);
  const propertyId = readWord(reader, `${what}.propertyId`);
  const duration = readF32(reader, `${what}.duration`);
  const delay = readF32(reader, `${what}.delay`);
  const easingKind = readEnum(reader, SIDE_V2_EASING_KIND, `${what}.easingKind`, true);
  const easingKeyword = readEnum(reader, SIDE_V2_EASING_KEYWORD, `${what}.easingKeyword`, true);
  const bezierX1 = readF32(reader, `${what}.bezierX1`);
  const bezierY1 = readF32(reader, `${what}.bezierY1`);
  const bezierX2 = readF32(reader, `${what}.bezierX2`);
  const bezierY2 = readF32(reader, `${what}.bezierY2`);
  const stepsCount = readWord(reader, `${what}.stepsCount`);
  const stepsPosition = readEnum(reader, SIDE_V2_STEPS_POSITION, `${what}.stepsPosition`, true);
  const iterationKind = readEnum(reader, SIDE_V2_ITERATION_KIND, `${what}.iterationKind`, true);
  const iterationCount = readF32(reader, `${what}.iterationCount`);
  const direction = readEnum(reader, SIDE_V2_ANIMATION_DIRECTION, `${what}.direction`, true);
  const fillMode = readEnum(reader, SIDE_V2_FILL_MODE, `${what}.fillMode`, true);
  const playState = readEnum(reader, SIDE_V2_PLAY_STATE, `${what}.playState`, true);
  const stopCount = readCount(reader, SIDE_TABLES_V2_MAX_CHILDREN, `${what}.easingStops`);
  const easingStops = [];
  for (let i = 0; i < stopCount; i += 1) {
    easingStops.push(readF32(reader, `${what}.easingStops[${i}]`));
  }
  return {
    entryKind, keyframesRef, propertyId, duration, delay, easingKind, easingKeyword,
    bezierX1, bezierY1, bezierX2, bezierY2, stepsCount, stepsPosition, iterationKind,
    iterationCount, direction, fillMode, playState, easingStops,
  };
}

function readRow(reader, tableKind, what) {
  switch (tableKind) {
    case 'gradients': {
      const kind = readEnum(reader, SIDE_V2_GRADIENT_KIND, `${what}.kind`, false);
      const angle = readLength(reader, `${what}.angle`, 'angle');
      const centerX = readLength(reader, `${what}.center.x`, 'length');
      const centerY = readLength(reader, `${what}.center.y`, 'length');
      const endX = readLength(reader, `${what}.end.x`, 'length');
      const endY = readLength(reader, `${what}.end.y`, 'length');
      const shape = readEnum(reader, SIDE_V2_GRADIENT_SHAPE, `${what}.shape`, true);
      const sizeKind = readEnum(reader, SIDE_V2_GRADIENT_SIZE, `${what}.sizeKind`, true);
      const sizeX = readLength(reader, `${what}.sizeX`, 'length');
      const sizeY = readLength(reader, `${what}.sizeY`, 'length');
      const stopCount = readCount(reader, 4096, `${what}.stops`);
      const stops = [];
      for (let i = 0; i < stopCount; i += 1) {
        stops.push({
          offset: readLength(reader, `${what}.stops[${i}].offset`, 'length'),
          color: readColor(reader, `${what}.stops[${i}].color`),
        });
      }
      return { kind, angle, center: { x: centerX, y: centerY }, end: { x: endX, y: endY }, shape, sizeKind, sizeX, sizeY, stops };
    }
    case 'shadows': {
      const target = readEnum(reader, SIDE_V2_SHADOW_TARGET, `${what}.target`, false);
      const layerCount = readCount(reader, 4096, `${what}.layers`);
      const layers = [];
      for (let i = 0; i < layerCount; i += 1) {
        const layerWhat = `${what}.layers[${i}]`;
        layers.push({
          offsetX: readF32(reader, `${layerWhat}.offsetX`),
          offsetY: readF32(reader, `${layerWhat}.offsetY`),
          blur: readF32(reader, `${layerWhat}.blur`),
          spread: readF32(reader, `${layerWhat}.spread`),
          color: readColor(reader, `${layerWhat}.color`),
          inset: readBool(reader, `${layerWhat}.inset`),
        });
      }
      return { target, layers };
    }
    case 'transforms': {
      const matrix = [];
      for (let i = 0; i < 6; i += 1) matrix.push(readF32(reader, `${what}.matrix[${i}]`));
      const originX = readLength(reader, `${what}.originX`, 'length');
      const originY = readLength(reader, `${what}.originY`, 'length');
      const originZ = readLength(reader, `${what}.originZ`, 'length');
      const translatePercentX = readF32(reader, `${what}.translatePercentX`);
      const translatePercentY = readF32(reader, `${what}.translatePercentY`);
      const perspective = readLength(reader, `${what}.perspective`, 'length');
      return { matrix, originX, originY, originZ, translatePercentX, translatePercentY, perspective };
    }
    case 'clipShapes': {
      const kind = readEnum(reader, SIDE_V2_CLIP_KIND, `${what}.kind`, false);
      const fillRule = readEnum(reader, SIDE_V2_FILL_RULE, `${what}.fillRule`, true);
      const pointCount = readCount(reader, 4096, `${what}.points`);
      const points = [];
      for (let i = 0; i < pointCount; i += 1) {
        points.push({
          x: readLength(reader, `${what}.points[${i}].x`, 'length'),
          y: readLength(reader, `${what}.points[${i}].y`, 'length'),
        });
      }
      const insetTop = readLength(reader, `${what}.insetTop`, 'length');
      const insetRight = readLength(reader, `${what}.insetRight`, 'length');
      const insetBottom = readLength(reader, `${what}.insetBottom`, 'length');
      const insetLeft = readLength(reader, `${what}.insetLeft`, 'length');
      const roundHCount = readCount(reader, 4, `${what}.roundHorizontal`);
      const roundHorizontal = [];
      for (let i = 0; i < roundHCount; i += 1) {
        roundHorizontal.push(readLength(reader, `${what}.roundHorizontal[${i}]`, 'length'));
      }
      const roundVCount = readCount(reader, 4, `${what}.roundVertical`);
      const roundVertical = [];
      for (let i = 0; i < roundVCount; i += 1) {
        roundVertical.push(readLength(reader, `${what}.roundVertical[${i}]`, 'length'));
      }
      const radius = readAxis(reader, `${what}.radius`, SIDE_V2_CLIP_RADIUS_KEYWORD);
      const radiusX = readAxis(reader, `${what}.radiusX`, SIDE_V2_CLIP_RADIUS_KEYWORD);
      const radiusY = readAxis(reader, `${what}.radiusY`, SIDE_V2_CLIP_RADIUS_KEYWORD);
      const positionX = readAxis(reader, `${what}.positionX`, SIDE_V2_POSITION_KEYWORD);
      const positionY = readAxis(reader, `${what}.positionY`, SIDE_V2_POSITION_KEYWORD);
      const refBoxX = readF32(reader, `${what}.refBoxX`);
      const refBoxY = readF32(reader, `${what}.refBoxY`);
      const refBoxW = readF32(reader, `${what}.refBoxW`);
      const refBoxH = readF32(reader, `${what}.refBoxH`);
      return {
        kind, fillRule, points, insetTop, insetRight, insetBottom, insetLeft,
        roundHorizontal, roundVertical, radius, radiusX, radiusY, positionX, positionY,
        refBoxX, refBoxY, refBoxW, refBoxH,
      };
    }
    case 'filters':
    case 'backdropFilters': {
      const stepCount = readCount(reader, 4096, `${what}.steps`);
      const steps = [];
      for (let i = 0; i < stepCount; i += 1) {
        steps.push(readFilterStep(reader, `${what}.steps[${i}]`));
      }
      return { steps };
    }
    case 'backgroundLayers': {
      const layerCount = readCount(reader, 4096, `${what}.layers`);
      const layers = [];
      for (let i = 0; i < layerCount; i += 1) {
        layers.push(readBackgroundLayer(reader, `${what}.layers[${i}]`));
      }
      return { layers };
    }
    case 'gridTracks': {
      const axis = readEnum(reader, SIDE_V2_GRID_AXIS, `${what}.axis`, false);
      const trackCount = readCount(reader, 4096, `${what}.tracks`);
      const tracks = [];
      for (let i = 0; i < trackCount; i += 1) {
        tracks.push(readTrackNode(reader, `${what}.tracks[${i}]`, 1));
      }
      return { axis, tracks };
    }
    case 'animations': {
      const entryCount = readCount(reader, 4096, `${what}.entries`);
      const entries = [];
      for (let i = 0; i < entryCount; i += 1) {
        entries.push(readAnimationEntry(reader, `${what}.entries[${i}]`));
      }
      return { entries };
    }
    case 'textExtras': {
      const hasTextStroke = readBool(reader, `${what}.hasTextStroke`);
      const textStrokeWidth = readF32(reader, `${what}.textStrokeWidth`);
      const textStrokeColor = readColor(reader, `${what}.textStrokeColor`);
      const hasTextFillColor = readBool(reader, `${what}.hasTextFillColor`);
      const textFillColor = readColor(reader, `${what}.textFillColor`);
      const fontVariantNumericMask = readWord(reader, `${what}.fontVariantNumericMask`);
      const fontFamilyId = readWord(reader, `${what}.fontFamilyId`);
      const fontStyle = readEnum(reader, SIDE_V2_FONT_STYLE, `${what}.fontStyle`, true);
      const whiteSpace = readEnum(reader, SIDE_V2_WHITE_SPACE, `${what}.whiteSpace`, true);
      const wordBreak = readEnum(reader, SIDE_V2_WORD_BREAK, `${what}.wordBreak`, true);
      const overflowWrap = readEnum(reader, SIDE_V2_OVERFLOW_WRAP, `${what}.overflowWrap`, true);
      return {
        hasTextStroke, textStrokeWidth, textStrokeColor, hasTextFillColor, textFillColor,
        fontVariantNumericMask, fontFamilyId, fontStyle, whiteSpace, wordBreak, overflowWrap,
      };
    }
    case 'tableStyles': {
      const tableLayout = readEnum(reader, SIDE_V2_TABLE_LAYOUT, `${what}.tableLayout`, true);
      const borderCollapse = readEnum(reader, SIDE_V2_BORDER_COLLAPSE, `${what}.borderCollapse`, true);
      const borderSpacingX = readLength(reader, `${what}.borderSpacingX`, 'length');
      const borderSpacingY = readLength(reader, `${what}.borderSpacingY`, 'length');
      const borderSpacingCount = readWord(reader, `${what}.borderSpacingCount`);
      const captionSide = readEnum(reader, SIDE_V2_CAPTION_SIDE, `${what}.captionSide`, true);
      const emptyCells = readEnum(reader, SIDE_V2_EMPTY_CELLS, `${what}.emptyCells`, true);
      return { tableLayout, borderCollapse, borderSpacingX, borderSpacingY, borderSpacingCount, captionSide, emptyCells };
    }
    case 'images': {
      const resourceId = readWord(reader, `${what}.resourceId`);
      const intrinsicWidth = readF32(reader, `${what}.intrinsicWidth`);
      const intrinsicHeight = readF32(reader, `${what}.intrinsicHeight`);
      const objectFit = readEnum(reader, SIDE_V2_OBJECT_FIT, `${what}.objectFit`, true);
      const objectPositionX = readAxis(reader, `${what}.objectPositionX`, SIDE_V2_POSITION_KEYWORD);
      const objectPositionY = readAxis(reader, `${what}.objectPositionY`, SIDE_V2_POSITION_KEYWORD);
      return { resourceId, intrinsicWidth, intrinsicHeight, objectFit, objectPositionX, objectPositionY };
    }
    default:
      throw new TypeError(`decodeSideTablesV2: unknown side table kind ${describeValue(tableKind)}`);
  }
}

/**
 * Decode canonical side-table bytes back into a tables container. Strict:
 * rejects truncated headers and rows, bad magic/version/table count,
 * counts exceeding the remaining stream (checked before allocation),
 * non-finite f32 payloads, unknown enum codes, invalid row semantics and
 * trailing garbage. Every rejection is a RangeError (or TypeError for a
 * non-byte input type); decoded output is row-validated before return.
 *
 * @param {Uint8Array|ArrayBuffer} bytes encoded by encodeSideTablesV2
 * @returns {object} tables container from createSideTables()
 */
export function decodeSideTablesV2(bytes) {
  const reader = makeReader(bytes);
  if (reader.totalWords < 3) {
    throw new RangeError('decodeSideTablesV2: truncated header');
  }
  const magic = readWord(reader, 'header.magic');
  if (magic !== (SIDE_TABLES_V2_MAGIC_WORD >>> 0)) {
    throw new RangeError('decodeSideTablesV2: bad magic (expected "ASV2")');
  }
  const version = readWord(reader, 'header.version');
  if (version !== SIDE_TABLES_V2_VERSION) {
    throw new RangeError(`decodeSideTablesV2: unsupported version ${version}`);
  }
  const tableCount = readWord(reader, 'header.tableCount');
  if (tableCount !== SIDE_TABLE_KIND.length) {
    throw new RangeError(`decodeSideTablesV2: unsupported table count ${tableCount}`);
  }
  const tables = createSideTables();
  for (const kind of SIDE_TABLE_KIND) {
    const rowCount = readCount(reader, SIDE_TABLES_V2_MAX_ROWS_PER_TABLE, `${kind} row count`);
    const rows = [];
    for (let i = 0; i < rowCount; i += 1) {
      rows.push(readRow(reader, kind, `${kind}[${rowCount === 0 ? i : i}]`));
    }
    tables[kind] = rows;
  }
  if (reader.wordCursor !== reader.totalWords) {
    throw new RangeError('decodeSideTablesV2: trailing garbage after the last table');
  }
  const errors = collectSideTablesErrors(tables);
  if (errors.length > 0) {
    throw new RangeError(`decodeSideTablesV2: decoded tables failed validation: ${errors[0]}`);
  }
  return tables;
}

// ---------------------------------------------------------------------------
// StyleRecord v2 ref-word packing
// ---------------------------------------------------------------------------

const KIND_BY_REF_FIELD = Object.freeze(
  Object.fromEntries(
    Object.entries(REF_FIELD_BY_KIND)
      .filter(([, field]) => field !== null)
      .map(([kind, field]) => [field, kind]),
  ),
);

/**
 * Encode one StyleRecord v2 with side-table ids packed into the ref words.
 *
 * `fields` is the ordinary typed field object for `encodeStyleRecordV2`.
 * `sideRefs` maps either a table kind (`gradients`, `shadows`, ...) or its
 * allocated `STYLE_V2_SIDE_REF` field name (`gradientTableId`, ...) to the
 * 1-based u32 id returned by `addSideRow` (0 = none). Kinds whose Rust ref
 * word (115..119) has no rev-0 JS field name may still be addressed by kind;
 * `fontFamilyTableId` has no rev-0 word at all, so a nonzero value is a
 * RangeError. Unknown keys are TypeErrors; duplicate alias+kind entries
 * must agree.
 *
 * @param {object} [fields] style fields for encodeStyleRecordV2
 * @param {object} [sideRefs] kind/field-name -> u32 side-table id
 * @returns {Uint32Array} 128-word StyleRecord v2
 */
export function buildStyleRecordV2WithSideRefs(fields, sideRefs) {
  const recordFields = fields === undefined ? {} : fields;
  const refs = sideRefs === undefined ? {} : sideRefs;
  if (!isPlainRecord(refs)) {
    throw new TypeError('buildStyleRecordV2WithSideRefs: sideRefs must be a plain object');
  }
  const resolved = new Map();
  for (const key of Object.keys(refs)) {
    let kind = null;
    if (isKnownTableKind(key)) {
      kind = key;
    } else if (OWN.call(KIND_BY_REF_FIELD, key)) {
      kind = KIND_BY_REF_FIELD[key];
    } else if (key === 'fontFamilyTableId') {
      const value = refs[key];
      if (typeof value !== 'number') {
        throw new TypeError('buildStyleRecordV2WithSideRefs: fontFamilyTableId must be a u32 id');
      }
      if (!Number.isInteger(value) || value < 0 || value > U32_MAX) {
        throw new RangeError('buildStyleRecordV2WithSideRefs: fontFamilyTableId must be a u32 id');
      }
      if (value !== 0) {
        throw new RangeError('buildStyleRecordV2WithSideRefs: fontFamilyTableId has no rev-0 ref word (STYLE_V2_SIDE_REF.fontFamilyTableId is null)');
      }
      continue;
    } else {
      throw new TypeError(`buildStyleRecordV2WithSideRefs: unknown side ref "${key}"`);
    }
    const value = refs[key];
    if (typeof value !== 'number') {
      throw new TypeError(`buildStyleRecordV2WithSideRefs: ${key} must be a u32 id`);
    }
    if (!Number.isInteger(value) || value < 0 || value > U32_MAX) {
      throw new RangeError(`buildStyleRecordV2WithSideRefs: ${key} must be a u32 id`);
    }
    if (resolved.has(kind) && resolved.get(kind) !== value) {
      throw new TypeError(`buildStyleRecordV2WithSideRefs: conflicting ids for table "${kind}"`);
    }
    resolved.set(kind, value);
  }
  const record = encodeStyleRecordV2(recordFields);
  for (const [kind, value] of resolved) {
    record[SIDE_TABLE_REF_WORD[kind]] = value >>> 0;
  }
  return record;
}
