/**
 * StyleRecord v2 typed side-table schema: the single declarative table
 * describing every row shape (fields in binary order + child-array
 * bounds). Consumed by the validator and documentation/tests; the
 * runtime emitter never imports it (row shapes are built directly).
 * Split out of style-side-tables.mjs for the wx bundle budget (Phase B).
 */

/**
 * Single schema object for every side table. `fields` lists top-level row
 * fields in binary order; `arrays` lists variable-length child arrays with
 * their bounds and element fields. Field types: u32, i32, f32, bool, enum,
 * color, length, angle, lengthPair, axisPosition, radius, gridLine, f32[]
 * (fixed or variable by context), length[], trackNode, trackNode[], u32[].
 *
 * Side-ref word ownership (M255, words 108..119): render-paint words consumed
 * by the render-plan kernel — or failed closed there with a `FEATURE_*` code —
 * are 108 gradients, 109 shadows, 110 transforms, 111 clipShapes, 112 filters,
 * 113 backdropFilters, 114 backgroundLayers, 117 textExtras and 119 images.
 * Host-owned words are 115 gridTracks, 116 animations (after host sampling)
 * and 118 tableStyles: the adapter staging normalizer strips/ignores them
 * before kernel staging while their rows stay in the host side-tables
 * container. The normalizer must never zero or drop a render-paint word; an
 * unsupported render-paint word fails closed through its kernel feature code
 * (word - 108 + 1, e.g. word 119 -> FEATURE_IMAGES 12). Word 119 images rows
 * are paint-relevant only: emitted for a real single image url, non-default
 * `object-fit` (not `fill`) or non-default `object-position` (not `50% 50%` /
 * center); see `SIDE_TABLE_RENDER_PAINT_WORDS` /
 * `SIDE_TABLE_HOST_OWNED_WORDS` in `style-side-tables-core.mjs`.
 *
 * M224 ASV2 layout note: gridTracks rows unconditionally encode the UST1
 * gridTracks extension after the base fields (autoFlow u32, four GridLines
 * of [kind, value, name], flags u32, autoColumns track list, autoRows track
 * list). The ASV2 version word stays 2 (no version bump): pre-M224 v2
 * streams that carry gridTracks rows fail closed on decode, and the
 * regenerated golden corpus is the only pinned v2 gridTracks byte source.
 */
const TRACK_NODE_ELEMENT_FIELDS = Object.freeze([
  Object.freeze({ name: 'kind', type: 'enum' }),
  Object.freeze({ name: 'unit', type: 'u32' }),
  Object.freeze({ name: 'value', type: 'f32' }),
  Object.freeze({ name: 'pxTerm', type: 'f32' }),
  Object.freeze({ name: 'countKind', type: 'enum' }),
  Object.freeze({ name: 'count', type: 'u32' }),
  Object.freeze({ name: 'min', type: 'trackNode|null' }),
  Object.freeze({ name: 'max', type: 'trackNode|null' }),
  Object.freeze({ name: 'fitValue', type: 'trackNode|null' }),
  Object.freeze({ name: 'tracks', type: 'trackNode[]' }),
  Object.freeze({ name: 'nameIds', type: 'u32[]' }),
]);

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
      Object.freeze({ name: 'boxLayers', type: 'u32' }),
      Object.freeze({ name: 'textLayers', type: 'u32' }),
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
      Object.freeze({ name: 'translatePercentCrossX', type: 'f32' }),
      Object.freeze({ name: 'translatePercentCrossY', type: 'f32' }),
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
    refWord: 115, // host-owned word: adapter kernel staging strips/ignores it
    refField: null,
    fields: Object.freeze([
      Object.freeze({ name: 'axis', type: 'enum' }),
      Object.freeze({ name: 'tracks', type: 'array<trackNode>' }),
      Object.freeze({ name: 'columnTracks', type: 'array<trackNode>' }),
      Object.freeze({ name: 'rowTracks', type: 'array<trackNode>' }),
      Object.freeze({ name: 'autoFlow', type: 'u32' }),
      Object.freeze({ name: 'columnStart', type: 'gridLine' }),
      Object.freeze({ name: 'columnEnd', type: 'gridLine' }),
      Object.freeze({ name: 'rowStart', type: 'gridLine' }),
      Object.freeze({ name: 'rowEnd', type: 'gridLine' }),
      Object.freeze({ name: 'flags', type: 'u32' }),
      Object.freeze({ name: 'autoColumns', type: 'array<trackNode>' }),
      Object.freeze({ name: 'autoRows', type: 'array<trackNode>' }),
    ]),
    arrays: Object.freeze([
      Object.freeze({
        name: 'tracks',
        min: 1,
        max: 4096,
        elementFields: TRACK_NODE_ELEMENT_FIELDS,
      }),
      Object.freeze({
        name: 'columnTracks',
        min: 0,
        max: 4096,
        elementFields: TRACK_NODE_ELEMENT_FIELDS,
      }),
      Object.freeze({
        name: 'rowTracks',
        min: 0,
        max: 4096,
        elementFields: TRACK_NODE_ELEMENT_FIELDS,
      }),
      Object.freeze({
        name: 'autoColumns',
        min: 0,
        max: 4096,
        elementFields: TRACK_NODE_ELEMENT_FIELDS,
      }),
      Object.freeze({
        name: 'autoRows',
        min: 0,
        max: 4096,
        elementFields: TRACK_NODE_ELEMENT_FIELDS,
      }),
    ]),
  }),
  animations: Object.freeze({
    tableIndex: 8,
    refWord: 116, // host-owned word (host sampling): adapter kernel staging strips/ignores it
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
      Object.freeze({ name: 'flexBasisKind', type: 'enum' }),
      Object.freeze({ name: 'flexBasisValue', type: 'f32' }),
      Object.freeze({ name: 'flexBasisPxTerm', type: 'f32' }),
    ]),
    arrays: Object.freeze([]),
  }),
  tableStyles: Object.freeze({
    tableIndex: 10,
    refWord: 118, // host-owned word: adapter kernel staging strips/ignores it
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
    refWord: 119, // render-paint word (emitted only when paint-relevant; kernel feature 12)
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
