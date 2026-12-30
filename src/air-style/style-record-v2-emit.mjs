/**
 * StyleRecord v2 emitter: resolver v1 output → 128 u32 words + typed side tables.
 *
 * Blueprint: `docs/ARCHITECTURE-NO-COMPROMISE.md` §3.2 / §3.2.1 / §7.3 Phase B
 * (migration rule 1: build the v2 golden from the current resolver output and
 * gate on "v2 decoded back to a JS object equals the v1 golden field by
 * field").
 *
 * Production path (Phase B runtime emission): `StyleResolver` builds a
 * computed-field bag (`createComputedFieldBag`) while it computes each cache
 * entry and calls `buildStyleRecordV2FromComputed` once per entry (see
 * `emitEntryStyleRecordV2` in `resolver.mjs`), caching the words on the
 * entry and stamping `node.styleRecordV2`; consumers read
 * `resolver.getStyleRecordV2(node)`, `resolver.getStyleRecordV2Error(node)`
 * and `resolver.getStyleRecordV2SideTables()` (or the `stylesV2` /
 * `sideTablesV2` resolve results). `emitStyleRecordV2ForNode` and
 * `buildStyleRecordV2FromResolved` below stay as the bridge / legacy oracle
 * entry (parity tests, stock-resolver emission): they normalize the legacy
 * 80-word record into the same bag shape and emit byte-identical words for
 * the same inputs. The legacy 80-word record and side getters stay
 * authoritative until the Phase C/D consumer switch; an
 * emitter-unrepresentable computed style is reported per-entry
 * (`styleRecordV2Error`), never by failing the v1 resolve.
 *
 * Pure ESM leaf (browser / WeChat mini-game safe): zero Node built-ins, zero
 * host globals, no DOM access, no host encoding globals.
 * It imports the read-only contracts (`style-record-v2.mjs`,
 * `style-side-tables.mjs`, `style-contract.mjs`) and the single parser module
 * (`values.mjs`) — never `resolver.mjs` (no circular import: the resolver
 * calls into this module, passing the resolved snapshot).
 *
 * What is emitted (all numeric — zero strings anywhere in words/side tables):
 *   - Words 0..85 (`STYLE_V2_WORD`): layout fields mapped from the frozen
 *     80-word legacy record (`STYLE_U32`) plus the structured side getters
 *     (`getMarginAuto` → margin unit tag 7 `auto`; `getFlexBasis` → flexBasis
 *     length slot; `getGridStyle` alignment words 69..72). `encodeStyleRecordV2`
 *     validates every field; `buildStyleRecordV2WithSideRefs` packs the ids.
 *   - Words 89..106 (Rust `TYPED_STYLE_WORD_*` paint/font f32 payloads): the
 *     legacy record's background/color/border-color RGBA, border-radius px,
 *     letter-spacing and font-weight f32 values, exactly as specified in
 *     `crates/audit-layout-kernel/src/style.rs` `typed_style_v2`. Rust's
 *     `style_from_typed_words` ignores the paint/font region for layout but
 *     declares these word indices/types; every emitted payload is a finite
 *     IEEE-754 f32 bit pattern (Rust rejects NaN/±Inf layout payloads; every
 *     emitted rev1 record is validated against the M136 rev1 grammar). Words
 *     86..88, 107 are the paint/font
 *     *enum* words (`BORDER_STYLE`/`VISIBILITY`/`POINTER_EVENTS`/
 *     `TEXT_TRANSFORM`): `typed_style_v2` declares them as enum words with no
 *     keyword table, so they carry the frozen legacy enum code from
 *     `style-contract.mjs` verbatim (same code as the v1 record slot) and
 *     decode back through `decodeStyleRecordV2Fields().paint.*Code`.
 *   - Words 108..119 (`SIDE_TABLE_REF_WORD`): 1-based u32 ids into the 12
 *     typed side tables (`style-side-tables.mjs`), 0 = none. Word 119
 *     (`images`) is paint-relevant only: emitted only when `object-fit` is
 *     not the CSS initial `fill`, when `object-position` is not the initial
 *     `50% 50%` (center) value, or when an actual single image resource url
 *     exists. Boxes that are `computedBox.relevant` only for shadows /
 *     transforms / clip-path / filters / text extras / animation keep word
 *     119 at 0 and intern no images row. Words 115 (gridTracks),
 *     116 (animations) and 118 (tableStyles) are host-owned and stripped by
 *     adapter kernel staging (see `style-side-tables-core.mjs`).
 *   - Word 0 = STYLE_RECORD_V2_SCHEMA_REV_V1 and words 120..125 carry the
 *     M112/M136/M141 rev1 extension derived from resolved values: word 120
 *     displayOverride (legacy display keyword -> STYLE_V2_REV1_DISPLAY_OVERRIDE),
 *     word 121 textOverflow (raw effective `text-overflow`: clip 1 / ellipsis 2,
 *     else unset), words 122/123 verticalAlign numeric unit + f32 value bits
 *     (raw effective `vertical-align`: px/%/em/rem/vw/vh, plain zero -> px 0),
 *     word 124 fontChainId placeholder 0, word 125 transformPctFlags (percentage
 *     translate coefficients of the transforms side row). Words 126..127 stay
 *     reserved-zero. Words 1..119 keep the exact rev0 layout/paint/ref words.
 *   - Schema rev 2 (M369 W3.5 S4b, opt-in via `resolved.extrasRev2`): word 0
 *     becomes STYLE_RECORD_V2_SCHEMA_REV_V2 (2), words 120..125 keep the exact
 *     rev1 payload, and words 126/127 carry the extras-only pack
 *     (`packStyleRecordV2Rev2Extras`): word 126 packs mixBlendMode code,
 *     isolation code, textDecoration line bits, selectionStyle flag,
 *     textGradient presence bit, per-corner radiusPercent mask, outline style
 *     code and outline width-present flag; word 127 is the 1-based gradients
 *     side-table row id of an explicit `text-gradient` declaration. A record
 *     whose extras pack is all zero stays byte-identical schema rev 1.
 *   - Schema rev 3 (M441): when the node's own effective `background-clip` is
 *     the single keyword `text`, word 126 bit 20
 *     (`STYLE_V2_REV3_FLAG.BACKGROUND_CLIP_TEXT_BIT`) is set and word 0 becomes
 *     STYLE_RECORD_V2_SCHEMA_REV_V3 (3); words 120..127 otherwise keep the
 *     rev 2 payload. Rows without bit 20 stay rev 1 / rev 2.
 *
 * Side tables built via `addSideRowRuntime` from
 * `style-side-tables-core.mjs` (deduplicated, canonical 1-based ids; rows
 * are built from already-validated resolver values, so the runtime path
 * skips the strict schema validator — `addSideRow` in the facade keeps
 * that strict contract for tests/tools):
 *   gradients, shadows, transforms, clipShapes, filters, backdropFilters,
 *   backgroundLayers, gridTracks, animations, textExtras, tableStyles, images.
 * Name-like data (image URLs, font families, keyframe names, transition
 * property names, grid line names) is interned to 1-based u32 ids in a
 * per-side-tables-container interner (kept outside the emitted artifacts).
 *
 * Math lengths (`calc()/min()/max()/clamp()`): the legacy record already folds
 * resolvable math into numeric px slots; remaining symbolic calc() lengths in
 * typed side rows (clip radii/coordinates, gradient stops, grid tracks,
 * transform-origin, background size/position) are evaluated once at this
 * emission boundary against the resolve context (font size / root font size
 * / viewport). Percentage-bearing math is decomposed exactly over the
 * non-negative percentage base domain (`decomposeAffinePercentCalc`): plain
 * calc() arithmetic, min()/max()/clamp() branches sharing one percentage
 * slope (e.g. `min(10% + 5px, 10% + 20px)`) and pure-percentage branches
 * (`min(20%, 50%)`, `clamp(10%, 20%, 30%)`) that stay affine in the base
 * emit a `percent` length when the px term is 0 or a `linear` length
 * (`value` = pct coefficient, `pxTerm` = constant px; consumers resolve the
 * pct against their reference axis). Genuinely piecewise percentage math
 * (`min(10%, 20px)`, `clamp(10%, 20px, 80%)`) needs the reference box at
 * layout time and stays fail-closed with a RangeError instead of emitting a
 * string; constraint math decompositions travel outside the record on the
 * resolver's typed `mathLengthDecomps` side channel, and `env()` stays on its
 * viewport-fixed path and `ch` lengths ride unit 9 (resolved against font
 * metrics at consumption). Percentage border-spacing is not a CSS length
 * (CSS Tables 3 §3.5.2.1: `<length [0,∞]>{1,2}`, percentages n/a): v1's
 * parser rejects it at cascade time and the rev-0 tableStyles schema forbids
 * percent/linear units there, so synthetic percentage snapshots stay
 * fail-closed with a RangeError.
 *
 * Single-ref-word completeness: one shadows row and one gridTracks row per
 * record suffice because combined rows exist — box+text shadows share a
 * `combined` row (boxLayers/textLayers split), and both grid template axes
 * share a `both` row (columnTracks/rowTracks). The gridTracks row also
 * carries the UST1 gridTracks extension fields (M207) when the resolver
 * gridStyle holds non-initial values: `autoFlow` (bitmask, initial `row`
 * omitted), placement lines `columnStart/columnEnd/rowStart/rowEnd`
 * (`GridLine` records, initial `auto` omitted, named line names interned in
 * the gridLineNames pool), `autoColumns`/`autoRows` track lists (initial
 * `[{type:'auto'}]` omitted) and `flags` explicit. Rows whose gridStyle is
 * all CSS-initial emit no extension fields. `templateAreas`/`area` are not
 * exposed by the v1 resolver gridStyle and no CSS producer exists, so the
 * dead wire fields were removed from the UST1/ASV2 schemas (unknown keys
 * fail closed). `flex-basis: content`,
 * `ch` and linear flex-basis ride the textExtras row
 * (`flexBasisKind` 1/2/3) because the frozen Rust layout unit tag stops at
 * `autoKeyword` (7). Unnamed animations emit `keyframesRef: 0`, transition
 * steps() carries its steps fields, rotated/sheared percentage translates
 * ride `translatePercentCrossX/Y`, edge+offset positions ride axis kind 3,
 * and table-internal displays (`table-row-group` etc., absent from the
 * frozen Rust display table) degrade to `block` in the layout word with
 * table semantics carried by the tableStyles row. `decodeStyleRecordV2Fields`
 * decodes back a pure numeric, string-free field view from the 128 words +
 * decoded side tables.
 */

import {
  STYLE_RECORD_V2_SCHEMA_REV_V1,
  STYLE_RECORD_V2_SCHEMA_REV_V2,
  STYLE_RECORD_V2_SCHEMA_REV_V3,
  STYLE_V2_ENUM,
  STYLE_V2_REV1_DISPLAY_OVERRIDE,
  STYLE_V2_REV1_TEXT_OVERFLOW,
  STYLE_V2_REV1_TRANSFORM_PCT,
  STYLE_V2_REV1_VERTICAL_ALIGN_UNIT,
  STYLE_V2_REV1_WORD,
  STYLE_V2_REV2_BLEND,
  STYLE_V2_REV2_BLEND_MAX,
  STYLE_V2_REV2_FLAG,
  STYLE_V2_REV2_ISOLATION,
  STYLE_V2_REV2_ISOLATION_MAX,
  STYLE_V2_REV2_OUTLINE_STYLE,
  STYLE_V2_REV2_OUTLINE_STYLE_MAX,
  STYLE_V2_REV2_RADIUS_CORNER,
  STYLE_V2_REV2_TEXT_DECORATION,
  STYLE_V2_REV2_WORD,
  STYLE_V2_REV3_FLAG,
  STYLE_V2_WORD,
  decodeStyleRecordV2Strict,
} from '../air-contracts/style-record-v2.mjs';
import {
  SIDE_TABLE_KIND,
  SIDE_TABLE_REF_WORD,
  SIDE_V2_ANGLE_UNIT,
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
  SIDE_V2_GRADIENT_SIZE,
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
  SIDE_V2_WORD_BREAK,
  SIDE_V2_AXIS_KIND,
  SIDE_V2_FLEX_BASIS_KIND,
  addSideRowRuntime,
  buildStyleRecordV2WithSideRefs,
  createSideTables,
} from '../air-contracts/style-side-tables-core.mjs';
import {
  ALIGN,
  AUX_NONE,
  BOX_SIZING,
  BORDER_STYLE,
  DISPLAY,
  FLEX_DIRECTION,
  FLEX_WRAP,
  JUSTIFY,
  OVERFLOW,
  POINTER_EVENTS,
  POSITION,
  STYLE_U32,
  TEXT_ALIGN,
  TEXT_TRANSFORM,
  UNIT,
  VISIBILITY,
  WHITE_SPACE,
  readStyleF32,
  readStyleI32,
  readStyleU32,
} from '../air-contracts/style-contract.mjs';
import {
  decomposeAffinePercentCalc,
  evaluateCalc,
  parseBackgroundPosition,
  parseBackgroundSize,
  parseGradient,
  parseLength,
  parseObjectPosition,
  splitTopLevel,
  splitValueTokens,
} from './values.mjs';

/**
 * Rust `typed_style_v2` paint/font word indices (`TYPED_STYLE_WORD_*` in
 * `crates/audit-layout-kernel/src/style.rs`). The JS layout encoder never
 * exposes these; the emitter layers the finite f32 paint payload words
 * (89..106) onto the layout record exactly at the Rust constant indices.
 * Enum words 86..88 and 107 have no keyword table in the merged contract.
 */
export const STYLE_V2_PAINT_WORD = Object.freeze({
  BORDER_STYLE: 86,
  VISIBILITY: 87,
  POINTER_EVENTS: 88,
  BACKGROUND_COLOR_R: 89,
  BACKGROUND_COLOR_G: 90,
  BACKGROUND_COLOR_B: 91,
  BACKGROUND_COLOR_A: 92,
  COLOR_R: 93,
  COLOR_G: 94,
  COLOR_B: 95,
  COLOR_A: 96,
  BORDER_COLOR_R: 97,
  BORDER_COLOR_G: 98,
  BORDER_COLOR_B: 99,
  BORDER_COLOR_A: 100,
  BORDER_RADIUS_TOP_LEFT: 101,
  BORDER_RADIUS_TOP_RIGHT: 102,
  BORDER_RADIUS_BOTTOM_RIGHT: 103,
  BORDER_RADIUS_BOTTOM_LEFT: 104,
  LETTER_SPACING: 105,
  FONT_WEIGHT: 106,
  TEXT_TRANSFORM: 107,
});

/** Reserved-zero word range (Rust `TYPED_STYLE_WORD_RESERVED_0..7`). */
export const STYLE_V2_RESERVED_WORDS = Object.freeze([120, 121, 122, 123, 124, 125, 126, 127]);

const OWN = Object.prototype.hasOwnProperty;

// ---------------------------------------------------------------------------
// Numeric helpers
// ---------------------------------------------------------------------------

const scratchF32 = new Float32Array(1);
const scratchU32 = new Uint32Array(scratchF32.buffer);

function f32Bits(value, label) {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new RangeError(`style-record-v2-emit: ${label} must be a finite number`);
  }
  const rounded = Math.fround(value);
  if (!Number.isFinite(rounded)) {
    throw new RangeError(`style-record-v2-emit: ${label} value ${value} overflows f32`);
  }
  scratchF32[0] = rounded === 0 ? 0 : rounded;
  return scratchU32[0];
}

function f32FromBits(bits) {
  scratchU32[0] = bits >>> 0;
  return scratchF32[0];
}

function finiteNumber(value, label) {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new RangeError(`style-record-v2-emit: ${label} must be a finite number`);
  }
  return value;
}

function clamp01(value, label) {
  const n = finiteNumber(value, label);
  if (n <= 0) return 0;
  if (n >= 1) return 1;
  return n;
}

function colorArray(color, label) {
  if (!color || typeof color !== 'object') {
    throw new TypeError(`style-record-v2-emit: ${label} must be an { r, g, b, a } color`);
  }
  return [
    clamp01(color.r, `${label}.r`),
    clamp01(color.g, `${label}.g`),
    clamp01(color.b, `${label}.b`),
    clamp01(color.a === undefined ? 1 : color.a, `${label}.a`),
  ];
}

function colorArrayFromTuple(tuple, label) {
  if (!Array.isArray(tuple) || tuple.length !== 4) {
    throw new TypeError(`style-record-v2-emit: ${label} must be an [r, g, b, a] color tuple`);
  }
  return [
    clamp01(tuple[0], `${label}[0]`),
    clamp01(tuple[1], `${label}[1]`),
    clamp01(tuple[2], `${label}[2]`),
    clamp01(tuple[3], `${label}[3]`),
  ];
}

// ---------------------------------------------------------------------------
// Side-table interners (per side-tables container, outside emitted artifacts)
// ---------------------------------------------------------------------------

const TABLES_STATE = new WeakMap();

function tablesState(tables) {
  let state = TABLES_STATE.get(tables);
  if (state === undefined) {
    state = {
      resources: new Map(),
      fontFamilies: new Map(),
      keyframes: new Map(),
      properties: new Map(),
      gridLineNames: new Map(),
    };
    TABLES_STATE.set(tables, state);
  }
  return state;
}

// Per side-tables container memo for `addSideRowRuntime` results. The
// contract interns a row by scanning every existing row and recomputing its
// canonical key each time (O(table rows) deep serialization per emission);
// the emitter emits the same handful of rows over and over, so it remembers
// row-key -> row id for the current table state. The memo validates the
// table array identity, its length and its last row before every hit, so
// rows appended or replaced through `addSideRowRuntime` / `addSideRow` (or a
// replaced table array) always invalidate it and the next lookup falls back
// to the contract's own scan. Row keys use the exact canonical form of
// `sideRowRuntimeKey` (type tags, sorted object keys, -0 normalized) so a
// memo hit is only ever returned for a row the contract itself would dedupe.
const ROW_INTERN_MEMO = new WeakMap();

function emitRowKeyString(value) {
  for (let i = 0; i < value.length; i += 1) {
    const c = value.charCodeAt(i);
    if (c < 0x20 || c === 0x22 || c === 0x5c || (c >= 0xd800 && c <= 0xdfff)) return JSON.stringify(value);
  }
  return '"' + value + '"';
}

function emitRowKey(value, depth) {
  if (depth > 32) return undefined;
  if (value === null) return 'n';
  const t = typeof value;
  if (t === 'number') return '#' + (value === 0 ? 0 : value);
  if (t === 'boolean') return value ? 't' : 'f';
  if (t === 'string') return 's' + emitRowKeyString(value);
  if (Array.isArray(value)) {
    let out = '[';
    for (let i = 0; i < value.length; i += 1) {
      const item = emitRowKey(value[i], depth + 1);
      if (item === undefined) return undefined;
      if (i > 0) out += ',';
      out += item;
    }
    return out + ']';
  }
  if (t === 'object') {
    const keys = Object.keys(value);
    if (keys.length > 1) keys.sort();
    let out = '{';
    for (let i = 0; i < keys.length; i += 1) {
      const item = emitRowKey(value[keys[i]], depth + 1);
      if (item === undefined) return undefined;
      if (i > 0) out += ',';
      out += emitRowKeyString(keys[i]) + ':' + item;
    }
    return out + '}';
  }
  return undefined;
}

function internSideRow(tables, tableKind, row) {
  if (tables === null || typeof tables !== 'object') return addSideRowRuntime(tables, tableKind, row);
  const table = tables[tableKind];
  if (!Array.isArray(table)) return addSideRowRuntime(tables, tableKind, row);
  const key = emitRowKey(row, 0);
  if (key === undefined) return addSideRowRuntime(tables, tableKind, row);
  let byKind = ROW_INTERN_MEMO.get(tables);
  if (byKind === undefined) {
    byKind = new Map();
    ROW_INTERN_MEMO.set(tables, byKind);
  }
  const lastRow = table.length > 0 ? table[table.length - 1] : null;
  let memo = byKind.get(tableKind);
  if (memo === undefined || memo.table !== table || memo.length !== table.length || memo.lastRow !== lastRow) {
    memo = { table, length: table.length, lastRow, ids: new Map() };
    byKind.set(tableKind, memo);
  }
  const hit = memo.ids.get(key);
  if (hit !== undefined) return hit;
  const id = addSideRowRuntime(tables, tableKind, row);
  memo.length = table.length;
  memo.lastRow = table.length > 0 ? table[table.length - 1] : null;
  memo.ids.set(key, id);
  return id;
}

/**
 * Return the live string→u32 interner attached to a side-tables container
 * (`createSideTables()`). Ids start at 1; 0 means none. The interner is
 * external to the emitted records and side tables (which carry ids only).
 *
 * @param {object} tables side-tables container
 * @returns {{resources:Map<string,number>, fontFamilies:Map<string,number>, keyframes:Map<string,number>, properties:Map<string,number>, gridLineNames:Map<string,number>}}
 */
export function getStyleRecordV2Interner(tables) {
  if (!tables || typeof tables !== 'object') {
    throw new TypeError('getStyleRecordV2Interner: tables must be a side-tables container');
  }
  return tablesState(tables);
}

function internId(map, value, label) {
  if (typeof value !== 'string' || value.length === 0) {
    throw new TypeError(`style-record-v2-emit: ${label} must be a non-empty string`);
  }
  const existing = map.get(value);
  if (existing !== undefined) return existing;
  const id = map.size + 1;
  map.set(value, id);
  return id;
}

// ---------------------------------------------------------------------------
// Emit context
// ---------------------------------------------------------------------------

function normalizeViewport(viewport) {
  const width = viewport && typeof viewport.width === 'number' && Number.isFinite(viewport.width) && viewport.width >= 0 ? viewport.width : 0;
  const height = viewport && typeof viewport.height === 'number' && Number.isFinite(viewport.height) && viewport.height >= 0 ? viewport.height : 0;
  return { width, height };
}

/**
 * Create an emission context: the shared side-tables container plus the
 * resolve viewport / symbolic clip reference box.
 *
 * @param {{tables?:object, viewport?:{width:number,height:number}, refBox?:{x:number,y:number,w:number,h:number}}} [options]
 * @returns {{tables:object, viewport:{width:number,height:number}, refBox:{x:number,y:number,w:number,h:number}}}
 */
export function createStyleRecordV2EmitContext(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const tables = opts.tables === undefined || opts.tables === null ? createSideTables() : opts.tables;
  const viewport = normalizeViewport(opts.viewport);
  const box = opts.refBox && typeof opts.refBox === 'object' ? opts.refBox : null;
  const refBox = box
    ? {
      x: finiteNumber(box.x === undefined ? 0 : box.x, 'refBox.x'),
      y: finiteNumber(box.y === undefined ? 0 : box.y, 'refBox.y'),
      w: finiteNumber(box.w, 'refBox.w'),
      h: finiteNumber(box.h, 'refBox.h'),
    }
    : {
      x: 0,
      y: 0,
      w: viewport.width > 0 ? viewport.width : 1,
      h: viewport.height > 0 ? viewport.height : 1,
    };
  if (!(refBox.w > 0) || !(refBox.h > 0)) {
    throw new RangeError('createStyleRecordV2EmitContext: refBox.w and refBox.h must be > 0');
  }
  return { tables, viewport, refBox };
}

// ---------------------------------------------------------------------------
// Legacy 80-word record enum tables (mirror style-contract.mjs numeric codes)
// ---------------------------------------------------------------------------

const LEGACY_DISPLAY = Object.freeze([
  'none', 'block', 'inline', 'inline-block', 'flex', 'inline-flex', 'grid', 'inline-grid',
  'contents', 'table', 'inline-table', 'table-row-group', 'table-header-group',
  'table-footer-group', 'table-row', 'table-cell', 'table-column-group', 'table-column',
  'table-caption',
]);
const LEGACY_POSITION = Object.freeze(['static', 'relative', 'absolute', 'fixed', 'sticky']);
const LEGACY_BOX_SIZING = Object.freeze(['content-box', 'border-box']);
const LEGACY_OVERFLOW = Object.freeze(['visible', 'hidden', 'scroll', 'auto', 'clip']);
const LEGACY_FLEX_DIRECTION = Object.freeze(['row', 'row-reverse', 'column', 'column-reverse']);
const LEGACY_FLEX_WRAP = Object.freeze(['nowrap', 'wrap', 'wrap-reverse']);
const LEGACY_ALIGN = Object.freeze(['stretch', 'flex-start', 'flex-end', 'center', 'baseline', 'start', 'end', 'normal']);
const LEGACY_JUSTIFY = Object.freeze(['flex-start', 'center', 'flex-end', 'space-between', 'space-around', 'space-evenly', 'normal']);
const LEGACY_TEXT_ALIGN = Object.freeze(['left', 'center', 'right', 'justify', 'start', 'end']);
const LEGACY_WHITE_SPACE = Object.freeze(['normal', 'nowrap', 'pre', 'pre-wrap', 'pre-line']);

function legacyEnumName(table, code, label) {
  const name = table[code];
  if (name === undefined) {
    throw new RangeError(`style-record-v2-emit: legacy ${label} code ${code} is out of range`);
  }
  return name;
}

// ---------------------------------------------------------------------------
// Schema rev 1 (M112/M136/M141) extension words 120..125
// ---------------------------------------------------------------------------

const REV1_VERTICAL_ALIGN_ZERO = /^[+-]?0+(?:\.0*)?$/;
const REV1_VERTICAL_ALIGN_NUMBER = /^([+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?)(px|%|em|rem|vw|vh)$/;

/** Rev1 word 120: legacy display keyword -> SIDE_DISPLAY code (1..21). */
function rev1DisplayOverrideCode(displayKeyword) {
  const code = STYLE_V2_REV1_DISPLAY_OVERRIDE[displayKeyword];
  if (code === undefined) {
    throw new RangeError(`style-record-v2-emit: display "${displayKeyword}" has no StyleRecord v2 rev1 displayOverride code`);
  }
  return code;
}

/** Rev1 word 121: raw effective `text-overflow`, clip -> 1 / ellipsis -> 2. */
function rev1TextOverflowCode(raw) {
  if (raw === undefined || raw === null) return 0;
  const text = String(raw).trim().toLowerCase();
  if (text === 'clip') return STYLE_V2_REV1_TEXT_OVERFLOW.clip;
  if (text === 'ellipsis') return STYLE_V2_REV1_TEXT_OVERFLOW.ellipsis;
  return 0;
}

/**
 * Rev1 words 122/123: numeric `vertical-align` only (mirrors the M141 Rust
 * `vertical_align_numeric` / M117 `sideVerticalAlignPayload`): plain zero ->
 * px 0; px/%/em/rem/vw/vh numbers; keywords / ch / calc() / invalid -> 0/0.
 */
function rev1VerticalAlignPayload(raw) {
  if (typeof raw !== 'string') return { unit: 0, valueBits: 0 };
  const text = raw.trim().replace(/\s*!important\s*$/i, '').trim().toLowerCase();
  if (!text) return { unit: 0, valueBits: 0 };
  if (REV1_VERTICAL_ALIGN_ZERO.test(text)) {
    return { unit: STYLE_V2_REV1_VERTICAL_ALIGN_UNIT.px, valueBits: 0 };
  }
  const match = REV1_VERTICAL_ALIGN_NUMBER.exec(text);
  if (match === null) return { unit: 0, valueBits: 0 };
  const unitKey = match[2] === '%' ? 'percent' : match[2];
  const unit = STYLE_V2_REV1_VERTICAL_ALIGN_UNIT[unitKey];
  const value = Number(match[1]);
  if (!Number.isFinite(value)) return { unit: 0, valueBits: 0 };
  const rounded = Math.fround(value);
  if (!Number.isFinite(rounded)) return { unit: 0, valueBits: 0 };
  return { unit, valueBits: f32Bits(rounded, 'verticalAlign') };
}

/**
 * Rev1 word 125: percentage translate coefficients of the transforms side row
 * (mirrors M141 `transform_pct_flags_from_row` and the M157 bridge reader).
 * Scale percentage flags have no representable field in the rev0 transforms
 * row and stay unset; a malformed row fails closed to 0.
 */
function rev1TransformPctFlagsFromRow(row) {
  if (!row || typeof row !== 'object') return 0;
  const matrix = row.matrix;
  if (!Array.isArray(matrix) || matrix.length !== 6) return 0;
  for (let i = 0; i < 6; i += 1) {
    if (!Number.isFinite(Number(matrix[i]))) return 0;
  }
  const readPct = (value) => {
    if (value === undefined || value === null) return 0;
    const n = Number(value);
    return Number.isFinite(n) ? n : NaN;
  };
  const tx = readPct(row.translatePercentX);
  const ty = readPct(row.translatePercentY);
  const cx = readPct(row.translatePercentCrossX);
  const cy = readPct(row.translatePercentCrossY);
  if (!Number.isFinite(tx) || !Number.isFinite(ty) || !Number.isFinite(cx) || !Number.isFinite(cy)) return 0;
  let flags = 0;
  if (tx !== 0 || cx !== 0) flags |= STYLE_V2_REV1_TRANSFORM_PCT.translateX;
  if (ty !== 0 || cy !== 0) flags |= STYLE_V2_REV1_TRANSFORM_PCT.translateY;
  return flags & STYLE_V2_REV1_TRANSFORM_PCT.mask;
}

// ---------------------------------------------------------------------------
// Schema rev 2 (M369 W3.5 S4b) extras-only slots (words 126/127)
// ---------------------------------------------------------------------------

const REV2_OUTLINE_STYLE_BY_KEYWORD = Object.freeze({
  auto: STYLE_V2_REV2_OUTLINE_STYLE.auto,
  dotted: STYLE_V2_REV2_OUTLINE_STYLE.dotted,
  dashed: STYLE_V2_REV2_OUTLINE_STYLE.dashed,
  solid: STYLE_V2_REV2_OUTLINE_STYLE.solid,
  double: STYLE_V2_REV2_OUTLINE_STYLE.double,
  groove: STYLE_V2_REV2_OUTLINE_STYLE.groove,
  ridge: STYLE_V2_REV2_OUTLINE_STYLE.ridge,
  inset: STYLE_V2_REV2_OUTLINE_STYLE.inset,
  outset: STYLE_V2_REV2_OUTLINE_STYLE.outset,
});
const REV2_OUTLINE_WIDTH_KEYWORDS = new Set(['thin', 'medium', 'thick']);
// `plus-lighter` (code 16) is a render-plan group keyword only; the style
// cascade validator accepts the 16 MIX_BLEND_MODE_KEYWORDS (codes 0..15).
const REV2_BLEND_EMITTABLE_MAX = STYLE_V2_REV2_BLEND_MAX - 1;

function rev2TrimToken(raw) {
  if (typeof raw !== 'string') return null;
  const text = raw.trim().replace(/\s*!important\s*$/i, '').trim().toLowerCase();
  return text === '' ? null : text;
}

/** Rev2 word 126 bits 0..4: mix-blend-mode keyword -> BLEND code (0..15). */
export function rev2MixBlendModeCode(raw) {
  const token = rev2TrimToken(raw);
  if (token === null) return 0;
  if (!Object.prototype.hasOwnProperty.call(STYLE_V2_REV2_BLEND, token)) return 0;
  const code = STYLE_V2_REV2_BLEND[token];
  if (typeof code !== 'number' || code > REV2_BLEND_EMITTABLE_MAX) return 0;
  return code;
}

/** Rev2 word 126 bits 5..6: `isolation: isolate` -> 1, auto/invalid -> 0. */
export function rev2IsolationCode(raw) {
  const token = rev2TrimToken(raw);
  if (token === 'isolate') return STYLE_V2_REV2_ISOLATION.isolate;
  return 0;
}

/** Rev2 word 126 bits 7..8: `underline` / `line-through` line bits. */
export function rev2TextDecorationBits(raw) {
  const token = rev2TrimToken(raw);
  if (token === null || token === 'none') return 0;
  const parts = token.split(/\s+/);
  if (parts.length < 1 || parts.length > 2) return 0;
  let bits = 0;
  for (const part of parts) {
    if (part === 'underline') {
      if ((bits & STYLE_V2_REV2_TEXT_DECORATION.underline) !== 0) return 0;
      bits |= STYLE_V2_REV2_TEXT_DECORATION.underline;
    } else if (part === 'line-through') {
      if ((bits & STYLE_V2_REV2_TEXT_DECORATION.lineThrough) !== 0) return 0;
      bits |= STYLE_V2_REV2_TEXT_DECORATION.lineThrough;
    } else {
      return 0;
    }
  }
  return bits;
}

/**
 * Rev2 word 126 bits 11..14: per-corner `%` presence mask. `corners` is the
 * four effective radius longhand strings `[tl, tr, br, bl]` (or an object
 * with those keys); any corner carrying a `%` term (including calc()) sets
 * its bit because the px radius words 101..104 cannot hold percentages.
 */
export function rev2RadiusPercentMask(corners) {
  if (corners === null || typeof corners !== 'object') return 0;
  const list = Array.isArray(corners)
    ? corners
    : [corners.topLeft, corners.topRight, corners.bottomRight, corners.bottomLeft];
  const bits = [
    STYLE_V2_REV2_RADIUS_CORNER.topLeft,
    STYLE_V2_REV2_RADIUS_CORNER.topRight,
    STYLE_V2_REV2_RADIUS_CORNER.bottomRight,
    STYLE_V2_REV2_RADIUS_CORNER.bottomLeft,
  ];
  let mask = 0;
  for (let i = 0; i < 4; i += 1) {
    const raw = list[i];
    if (typeof raw === 'string' && raw.includes('%')) mask |= bits[i];
  }
  return mask & STYLE_V2_REV2_RADIUS_CORNER.mask;
}

function rev2OutlineTokenWidth(token) {
  if (REV2_OUTLINE_WIDTH_KEYWORDS.has(token)) return true;
  const len = parseLength(token);
  if (len === null || len === undefined) return undefined;
  if (len.unit === 'px' && Number.isFinite(len.value)) return len.value > 0;
  return undefined;
}

function rev2OutlineFromRaw(extras) {
  let style = 0;
  let widthPresent = false;
  const shorthand = rev2TrimToken(extras.outline);
  if (shorthand !== null) {
    for (const tok of shorthand.split(/\s+/)) {
      if (tok === 'none' || tok === 'hidden') {
        style = 0;
        continue;
      }
      if (Object.prototype.hasOwnProperty.call(REV2_OUTLINE_STYLE_BY_KEYWORD, tok)) {
        style = REV2_OUTLINE_STYLE_BY_KEYWORD[tok];
        continue;
      }
      const width = rev2OutlineTokenWidth(tok);
      if (width !== undefined) widthPresent = width;
    }
  }
  const styleRaw = rev2TrimToken(extras.outlineStyle);
  if (styleRaw !== null) {
    if (Object.prototype.hasOwnProperty.call(REV2_OUTLINE_STYLE_BY_KEYWORD, styleRaw)) {
      style = REV2_OUTLINE_STYLE_BY_KEYWORD[styleRaw];
    } else {
      style = 0;
    }
  }
  const widthRaw = rev2TrimToken(extras.outlineWidth);
  if (widthRaw !== null) widthPresent = rev2OutlineTokenWidth(widthRaw) === true;
  if (style > STYLE_V2_REV2_OUTLINE_STYLE_MAX) style = 0;
  return { style, widthPresent };
}

/**
 * Pack the rev2/rev3 words 126/127 payload from raw effective extras-only
 * values (pure; no side-table access). `extras` shape:
 *   { mixBlendMode, isolation, textDecoration, selectionStyle, textGradient,
 *     radiusCorners: [tl, tr, br, bl], outline, outlineStyle, outlineWidth,
 *     backgroundClip }
 * Returns `{ flags, textGradientRef }`; `textGradientRef` is the caller's
 * 1-based gradients side-table row id (0 = none). Both zero means "no rev2
 * slots in use" and the record stays byte-identical schema rev 1. A single
 * keyword `background-clip: text` sets word 126 bit 20 (M441 rev 3).
 */
export function packStyleRecordV2Rev2Extras(extras, textGradientRef) {
  if (extras === null || typeof extras !== 'object' || Array.isArray(extras)) {
    return { flags: 0, textGradientRef: 0 };
  }
  const ref = Number.isInteger(textGradientRef) && textGradientRef > 0 ? textGradientRef : 0;
  const blend = rev2MixBlendModeCode(extras.mixBlendMode);
  const isolation = rev2IsolationCode(extras.isolation);
  const deco = rev2TextDecorationBits(extras.textDecoration);
  const radiusPercent = rev2RadiusPercentMask(extras.radiusCorners);
  const outline = rev2OutlineFromRaw(extras);
  let flags = 0;
  flags |= (blend & STYLE_V2_REV2_FLAG.MIX_BLEND_MASK) << STYLE_V2_REV2_FLAG.MIX_BLEND_SHIFT;
  flags |= (isolation & STYLE_V2_REV2_FLAG.ISOLATION_MASK) << STYLE_V2_REV2_FLAG.ISOLATION_SHIFT;
  flags |= (deco & STYLE_V2_REV2_FLAG.TEXT_DECORATION_MASK) << STYLE_V2_REV2_FLAG.TEXT_DECORATION_SHIFT;
  if (extras.selectionStyle === true) flags |= STYLE_V2_REV2_FLAG.SELECTION_STYLE_BIT;
  if (ref !== 0) flags |= STYLE_V2_REV2_FLAG.TEXT_GRADIENT_BIT;
  flags |= (radiusPercent & STYLE_V2_REV2_FLAG.RADIUS_PERCENT_MASK) << STYLE_V2_REV2_FLAG.RADIUS_PERCENT_SHIFT;
  flags |= (outline.style & STYLE_V2_REV2_FLAG.OUTLINE_STYLE_MASK) << STYLE_V2_REV2_FLAG.OUTLINE_STYLE_SHIFT;
  if (outline.widthPresent) flags |= STYLE_V2_REV2_FLAG.OUTLINE_WIDTH_PRESENT_BIT;
  if (rev3BackgroundClipText(extras.backgroundClip)) flags |= STYLE_V2_REV3_FLAG.BACKGROUND_CLIP_TEXT_BIT;
  return { flags: flags >>> 0, textGradientRef: ref };
}

function rev3BackgroundClipText(raw) {
  return typeof raw === 'string' && raw.trim().toLowerCase() === 'text';
}

/**
 * Snapshot the rev2 extras-only fields from a resolver effective map (the
 * same shape `buildStyleRecordV2FromResolved` reads). `selectionStyle` is
 * true only for a `::selection` pseudo row. Returns null when `effective`
 * does not expose `get` (no declarations to read).
 */
export function extrasRev2FromEffective(effective, selectionStyle) {
  if (!effective || typeof effective.get !== 'function') return null;
  return {
    mixBlendMode: effective.get('mix-blend-mode'),
    isolation: effective.get('isolation'),
    textDecoration: effective.get('text-decoration'),
    selectionStyle: selectionStyle === true,
    textGradient: effective.get('text-gradient'),
    radiusCorners: [
      effective.get('border-top-left-radius'),
      effective.get('border-top-right-radius'),
      effective.get('border-bottom-right-radius'),
      effective.get('border-bottom-left-radius'),
    ],
    outline: effective.get('outline'),
    outlineStyle: effective.get('outline-style'),
    outlineWidth: effective.get('outline-width'),
    backgroundClip: effective.get('background-clip'),
  };
}

export function recordCurrentColor(record) {
  return [
    readStyleF32(record, STYLE_U32.COLOR_R),
    readStyleF32(record, STYLE_U32.COLOR_G),
    readStyleF32(record, STYLE_U32.COLOR_B),
    readStyleF32(record, STYLE_U32.COLOR_A),
  ];
}

const LEGACY_LENGTH_SLOTS = Object.freeze([
  Object.freeze({ field: 'left', unitSlot: STYLE_U32.LEFT_U, allowAuto: true }),
  Object.freeze({ field: 'top', unitSlot: STYLE_U32.TOP_U, allowAuto: true }),
  Object.freeze({ field: 'right', unitSlot: STYLE_U32.RIGHT_U, allowAuto: true }),
  Object.freeze({ field: 'bottom', unitSlot: STYLE_U32.BOTTOM_U, allowAuto: true }),
  Object.freeze({ field: 'width', unitSlot: STYLE_U32.WIDTH_U, allowAuto: true }),
  Object.freeze({ field: 'height', unitSlot: STYLE_U32.HEIGHT_U, allowAuto: true }),
  Object.freeze({ field: 'minWidth', unitSlot: STYLE_U32.MIN_W_U, allowAuto: true }),
  Object.freeze({ field: 'maxWidth', unitSlot: STYLE_U32.MAX_W_U, allowAuto: false }),
  Object.freeze({ field: 'minHeight', unitSlot: STYLE_U32.MIN_H_U, allowAuto: true }),
  Object.freeze({ field: 'maxHeight', unitSlot: STYLE_U32.MAX_H_U, allowAuto: false }),
]);

const NO_MARGIN_AUTO = Object.freeze({ top: false, right: false, bottom: false, left: false });
const MARGIN_SLOTS = Object.freeze([
  Object.freeze({ field: 'marginTop', slot: STYLE_U32.MT, side: 'top' }),
  Object.freeze({ field: 'marginRight', slot: STYLE_U32.MR, side: 'right' }),
  Object.freeze({ field: 'marginBottom', slot: STYLE_U32.MB, side: 'bottom' }),
  Object.freeze({ field: 'marginLeft', slot: STYLE_U32.ML, side: 'left' }),
]);

function optionalEnumKeyword(enumTable, keyword, label) {
  if (keyword === undefined || keyword === null) return undefined;
  if (typeof keyword !== 'string' || !OWN.call(enumTable, keyword)) {
    throw new RangeError(`style-record-v2-emit: ${label} keyword "${String(keyword)}" has no rev-0 enum code`);
  }
  return keyword;
}

// ---------------------------------------------------------------------------
// Side-row primitives
// ---------------------------------------------------------------------------

function unsetLength() {
  return { value: 0, unit: SIDE_V2_UNIT.unset };
}

function lengthFromUnitEnum(value, unit) {
  switch (unit) {
    case 'px': return { value: finiteNumber(value, 'length'), unit: SIDE_V2_UNIT.px };
    case '%': return { value: finiteNumber(value, 'length'), unit: SIDE_V2_UNIT.percent };
    case 'em': return { value: finiteNumber(value, 'length'), unit: SIDE_V2_UNIT.em };
    case 'rem': return { value: finiteNumber(value, 'length'), unit: SIDE_V2_UNIT.rem };
    case 'vw': return { value: finiteNumber(value, 'length'), unit: SIDE_V2_UNIT.vw };
    case 'vh': return { value: finiteNumber(value, 'length'), unit: SIDE_V2_UNIT.vh };
    case 'ch': return { value: finiteNumber(value, 'length'), unit: SIDE_V2_UNIT.ch };
    default:
      throw new RangeError(`style-record-v2-emit: length unit "${String(unit)}" has no rev-0 unit code`);
  }
}

function calcContext(resolved, ctx) {
  const fontSize = typeof resolved.fontSize === 'number' && Number.isFinite(resolved.fontSize) ? resolved.fontSize : 16;
  const rootFontSize = typeof resolved.rootFontSize === 'number' && Number.isFinite(resolved.rootFontSize) ? resolved.rootFontSize : 16;
  return {
    parentFontSize: fontSize,
    rootFontSize,
    viewport: ctx.viewport,
    percentBase: ctx.viewport.width || 0,
  };
}

function resolveUnresolvedCalc(expression, resolved, ctx, label) {
  if (typeof expression !== 'string') {
    throw new RangeError(`style-record-v2-emit: ${label} calc expression missing`);
  }
  if (/%/.test(expression)) {
    throw new RangeError(`style-record-v2-emit: ${label} percentage calc() has no rev-0 numeric slot (${expression})`);
  }
  const result = evaluateCalc(expression, calcContext(resolved, ctx));
  if (!result || result.unit !== 'px' || !Number.isFinite(result.value)) {
    throw new RangeError(`style-record-v2-emit: ${label} calc() could not be resolved to px (${expression})`);
  }
  return result.value;
}

// Exact affine decomposition in the percent base (f(B) = pct * B / 100 + px)
// for calc()/min()/max()/clamp() expressions. Plain calc() is affine by
// construction; min/max/clamp stay affine when every branch shares one
// percentage slope or when every branch is a pure percentage on the
// non-negative base domain (clamp(10%, 20%, 30%) -> 20%, min(20%, 50%) ->
// 20%). Genuinely piecewise expressions (min(10%, 20px), clamp(10%, 20px,
// 80%)) need the reference box at layout time and fail closed (null); env()
// resolves through a viewport-fixed path instead of the percent base.
function decomposeLinearCalcLength(expression, resolved, ctx) {
  if (typeof expression !== 'string') return null;
  if (/(?:^|[^A-Za-z0-9_-])env\s*\(/i.test(expression)) return null;
  const decomp = decomposeAffinePercentCalc(expression, calcContext(resolved, ctx));
  if (decomp === null) return null;
  if (!Number.isFinite(decomp.pct) || !Number.isFinite(decomp.px)) return null;
  return { pct: decomp.pct, px: decomp.px };
}

function calcLengthOrLinear(expression, resolved, ctx, label) {
  if (typeof expression !== 'string') {
    throw new RangeError(`style-record-v2-emit: ${label} calc expression missing`);
  }
  if (/%/.test(expression)) {
    const decomp = decomposeLinearCalcLength(expression, resolved, ctx);
    if (decomp !== null) {
      if (decomp.pct !== 0 && decomp.px !== 0) {
        return {
          value: finiteNumber(decomp.pct, `${label}.pct`),
          unit: SIDE_V2_UNIT.linear,
          pxTerm: finiteNumber(decomp.px, `${label}.pxTerm`),
        };
      }
      if (decomp.pct !== 0) return { value: finiteNumber(decomp.pct, label), unit: SIDE_V2_UNIT.percent };
      return { value: finiteNumber(decomp.px, label), unit: SIDE_V2_UNIT.px };
    }
  }
  return { value: resolveUnresolvedCalc(expression, resolved, ctx, label), unit: SIDE_V2_UNIT.px };
}

/** Parse one CSS length token (px/%/em/rem/vw/vh/ch/calc) into a typed length row. */
function lengthFromCssToken(token, resolved, ctx, label) {
  const parsed = parseLength(token);
  if (!parsed) throw new RangeError(`style-record-v2-emit: ${label} token "${String(token)}" is not a length`);
  if (parsed.unit === 'calc') {
    return calcLengthOrLinear(parsed.expression, resolved, ctx, label);
  }
  if (parsed.unit === 'auto' || parsed.unit === 'none') {
    throw new RangeError(`style-record-v2-emit: ${label} unit "${parsed.unit}" has no rev-0 length code`);
  }
  return lengthFromUnitEnum(parsed.value, parsed.unit);
}

function lengthFromClipToken(token, resolved, ctx, label) {
  if (!token || typeof token !== 'object' || token.type !== 'length') {
    throw new TypeError(`style-record-v2-emit: ${label} must be a clip length token`);
  }
  if (token.unit === 'calc') {
    return calcLengthOrLinear(token.expression, resolved, ctx, label);
  }
  return lengthFromUnitEnum(token.value, token.unit);
}

function axisFromLength(len) {
  const axis = { kind: 2, keyword: 0, unit: len.unit, value: len.value };
  if (len.pxTerm !== undefined) axis.pxTerm = len.pxTerm;
  return axis;
}

function unsetAxis() {
  return { kind: 0, keyword: 0, unit: 0, value: 0 };
}

function unsetRadius() {
  return { kind: 0, keyword: 0, unit: 0, value: 0 };
}

function radiusFromItem(item, resolved, ctx, label) {
  if (!item) return unsetRadius();
  if (item.type === 'keyword') {
    const codes = {
      'closest-side': SIDE_V2_CLIP_RADIUS_KEYWORD.closestSide,
      'farthest-side': SIDE_V2_CLIP_RADIUS_KEYWORD.farthestSide,
      'closest-corner': SIDE_V2_CLIP_RADIUS_KEYWORD.closestCorner,
      'farthest-corner': SIDE_V2_CLIP_RADIUS_KEYWORD.farthestCorner,
    };
    const code = codes[item.value];
    if (code === undefined) throw new RangeError(`style-record-v2-emit: ${label} unknown radius keyword "${item.value}"`);
    return { kind: 2, keyword: code, unit: 0, value: 0 };
  }
  if (item.type === 'length') {
    const len = lengthFromClipToken(item, resolved, ctx, label);
    if (len.unit !== SIDE_V2_UNIT.linear && finiteNumber(len.value, `${label}.value`) < 0) {
      throw new RangeError(`style-record-v2-emit: ${label} radius must be non-negative`);
    }
    const radius = { kind: 1, keyword: 0, unit: len.unit, value: len.value };
    if (len.pxTerm !== undefined) radius.pxTerm = len.pxTerm;
    return radius;
  }
  throw new RangeError(`style-record-v2-emit: ${label} unsupported radius token type "${String(item.type)}"`);
}

const POSITION_KEYWORDS = Object.freeze({
  left: SIDE_V2_POSITION_KEYWORD.left,
  right: SIDE_V2_POSITION_KEYWORD.right,
  top: SIDE_V2_POSITION_KEYWORD.top,
  bottom: SIDE_V2_POSITION_KEYWORD.bottom,
  center: SIDE_V2_POSITION_KEYWORD.center,
});

function axisFromClipPosition(item, resolved, ctx, label) {
  if (!item) return unsetAxis();
  if (item.type === 'keyword') {
    const code = POSITION_KEYWORDS[item.value];
    if (code === undefined) throw new RangeError(`style-record-v2-emit: ${label} unknown position keyword "${item.value}"`);
    return { kind: 1, keyword: code, unit: 0, value: 0 };
  }
  if (item.type === 'length') {
    return axisFromLength(lengthFromClipToken(item, resolved, ctx, label));
  }
  if (item.type === 'offset') {
    const code = POSITION_KEYWORDS[item.keyword];
    if (code === undefined) throw new RangeError(`style-record-v2-emit: ${label} unknown position keyword "${item.keyword}"`);
    const len = lengthFromClipToken(item.offset, resolved, ctx, `${label}.offset`);
    const axis = { kind: SIDE_V2_AXIS_KIND.edgeOffset, keyword: code, unit: len.unit, value: len.value };
    if (len.pxTerm !== undefined) axis.pxTerm = len.pxTerm;
    return axis;
  }
  throw new RangeError(`style-record-v2-emit: ${label} unsupported position token type "${String(item.type)}"`);
}

// ---------------------------------------------------------------------------
// Gradients
// ---------------------------------------------------------------------------

function percentLength(value, label) {
  return { value: finiteNumber(value, label), unit: SIDE_V2_UNIT.percent };
}

function gradientCenterAxisLength(token, resolved, ctx, label) {
  const lower = String(token).trim().toLowerCase();
  if (lower === 'left' || lower === 'top') return percentLength(0, label);
  if (lower === 'right' || lower === 'bottom') return percentLength(100, label);
  if (lower === 'center') return percentLength(50, label);
  const parsed = parseLength(token);
  if (!parsed) {
    throw new RangeError(`style-record-v2-emit: ${label} gradient position token "${String(token)}" is invalid`);
  }
  if (parsed.unit === 'calc') {
    return calcLengthOrLinear(parsed.expression, resolved, ctx, label);
  }
  return lengthFromUnitEnum(parsed.value, parsed.unit);
}

function gradientCenterFromTokens(tokens, resolved, ctx, label) {
  if (tokens.length === 0) {
    return { x: percentLength(50, label), y: percentLength(50, label) };
  }
  if (tokens.length > 2) {
    throw new RangeError(`style-record-v2-emit: ${label} gradient position has ${tokens.length} tokens (expected 1-2)`);
  }
  // The single canonical CSS <position> parser (values.mjs) resolves the
  // horizontal/vertical axis order for 1-2 keyword/length tokens, including
  // vertical-first forms such as "top right" -> "right top", "top center" ->
  // "center top" and lone vertical keywords ("top" -> "center top").
  const canonical = parseObjectPosition(tokens.join(' '));
  if (canonical === null) {
    throw new RangeError(`style-record-v2-emit: ${label} gradient position "${tokens.join(' ')}" is invalid`);
  }
  const parts = splitValueTokens(canonical);
  if (parts.length !== 2) {
    throw new RangeError(`style-record-v2-emit: ${label} gradient position "${tokens.join(' ')}" did not normalize to two axes`);
  }
  return {
    x: gradientCenterAxisLength(parts[0], resolved, ctx, label),
    y: gradientCenterAxisLength(parts[1], resolved, ctx, label),
  };
}

function parseGradientDescriptor(descriptor, kindType, resolved, ctx) {
  const label = `${kindType} gradient descriptor`;
  const result = {
    center: { x: percentLength(50, label), y: percentLength(50, label) },
    shape: 0,
    sizeKind: SIDE_V2_GRADIENT_SIZE.unset,
    sizeX: unsetLength(),
    sizeY: unsetLength(),
  };
  if (descriptor === null || descriptor === undefined) {
    if (kindType === 'radial') {
      result.shape = SIDE_V2_GRADIENT_SHAPE.ellipse;
      result.sizeKind = SIDE_V2_GRADIENT_SIZE.farthestCorner;
    }
    return result;
  }
  if (typeof descriptor !== 'string' || !descriptor.trim()) {
    throw new RangeError(`style-record-v2-emit: ${label} must be a non-empty string or null`);
  }
  const tokens = splitValueTokens(descriptor.trim().toLowerCase());
  let before = tokens;
  let after = [];
  const atIndex = tokens.indexOf('at');
  if (atIndex !== -1) {
    before = tokens.slice(0, atIndex);
    after = tokens.slice(atIndex + 1);
  } else if (kindType === 'conic') {
    throw new RangeError(`style-record-v2-emit: conic gradient descriptor must be "at <position>" or null`);
  }
  result.center = gradientCenterFromTokens(after, resolved, ctx, label);
  if (kindType === 'conic') {
    if (before.length > 0) throw new RangeError('style-record-v2-emit: conic gradient descriptor has unexpected tokens before "at"');
    return result;
  }
  let shape = null;
  let sizeKind = SIDE_V2_GRADIENT_SIZE.unset;
  const explicit = [];
  const explicitIsPercent = [];
  for (const token of before) {
    const low = token.toLowerCase();
    if (low === 'circle') { shape = SIDE_V2_GRADIENT_SHAPE.circle; continue; }
    if (low === 'ellipse') { shape = SIDE_V2_GRADIENT_SHAPE.ellipse; continue; }
    if (low === 'closest-side') { sizeKind = SIDE_V2_GRADIENT_SIZE.closestSide; continue; }
    if (low === 'farthest-side') { sizeKind = SIDE_V2_GRADIENT_SIZE.farthestSide; continue; }
    if (low === 'closest-corner') { sizeKind = SIDE_V2_GRADIENT_SIZE.closestCorner; continue; }
    if (low === 'farthest-corner') { sizeKind = SIDE_V2_GRADIENT_SIZE.farthestCorner; continue; }
    const parsed = parseLength(token);
    if (!parsed) throw new RangeError(`style-record-v2-emit: ${label} unknown token "${token}"`);
    if (parsed.unit === 'calc') {
      explicit.push(calcLengthOrLinear(parsed.expression, resolved, ctx, label));
      explicitIsPercent.push(false);
    } else {
      explicit.push(lengthFromUnitEnum(parsed.value, parsed.unit));
      explicitIsPercent.push(parsed.unit === '%');
    }
  }
  if (explicit.length > 2) throw new RangeError(`style-record-v2-emit: ${label} has more than 2 explicit sizes`);
  if (shape === null) {
    // CSS Images 3 §3.2.1: with <ending-shape> omitted, a single <length>
    // size implies a circle; a single percentage or two sizes imply ellipse.
    shape = explicit.length === 1 && explicitIsPercent[0] === false
      ? SIDE_V2_GRADIENT_SHAPE.circle
      : SIDE_V2_GRADIENT_SHAPE.ellipse;
  }
  result.shape = shape;
  if (explicit.length > 0) {
    result.sizeKind = SIDE_V2_GRADIENT_SIZE.explicit;
    result.sizeX = explicit[0];
    result.sizeY = explicit.length === 2 ? explicit[1] : unsetLength();
  } else if (sizeKind === SIDE_V2_GRADIENT_SIZE.unset) {
    sizeKind = SIDE_V2_GRADIENT_SIZE.farthestCorner;
    result.sizeKind = sizeKind;
  } else {
    result.sizeKind = sizeKind;
  }
  return result;
}

function gradientStopOffset(stop, resolved, ctx, label) {
  if (typeof stop.position === 'number' && Number.isFinite(stop.position)) {
    return { value: stop.position * 100, unit: SIDE_V2_UNIT.percent };
  }
  if (stop.position !== null && stop.position !== undefined) {
    throw new RangeError(`style-record-v2-emit: ${label} stop position must be a number or null`);
  }
  if (stop.length && typeof stop.length === 'object') {
    const len = stop.length;
    if (len.unit === 'calc') {
      return calcLengthOrLinear(len.expression, resolved, ctx, label);
    }
    return lengthFromUnitEnum(len.value, len.unit);
  }
  return unsetLength();
}

function gradientRowFromParsed(gradient, resolved, ctx) {
  if (!gradient || typeof gradient !== 'object') {
    throw new TypeError('style-record-v2-emit: gradient must be a parsed gradient object');
  }
  const type = gradient.type;
  const repeating = gradient.repeating === true;
  let kind;
  if (type === 'linear') kind = repeating ? SIDE_V2_GRADIENT_KIND.repeatingLinear : SIDE_V2_GRADIENT_KIND.linear;
  else if (type === 'radial') kind = repeating ? SIDE_V2_GRADIENT_KIND.repeatingRadial : SIDE_V2_GRADIENT_KIND.radial;
  else if (type === 'conic') kind = repeating ? SIDE_V2_GRADIENT_KIND.repeatingConic : SIDE_V2_GRADIENT_KIND.conic;
  else throw new RangeError(`style-record-v2-emit: gradient type "${String(type)}" has no rev-0 kind`);

  let angle = { value: 0, unit: SIDE_V2_ANGLE_UNIT.unset };
  if (gradient.angle !== null && gradient.angle !== undefined) {
    if (typeof gradient.angle !== 'number' || !Number.isFinite(gradient.angle)) {
      throw new RangeError('style-record-v2-emit: gradient angle must be a finite number');
    }
    angle = { value: gradient.angle, unit: SIDE_V2_ANGLE_UNIT.deg };
  }
  let center = { x: unsetLength(), y: unsetLength() };
  let shape = SIDE_V2_GRADIENT_SHAPE.unset;
  let sizeKind = SIDE_V2_GRADIENT_SIZE.unset;
  let sizeX = unsetLength();
  let sizeY = unsetLength();
  if (type === 'linear') {
    if (gradient.descriptor !== undefined && gradient.descriptor !== null) {
      throw new RangeError('style-record-v2-emit: linear gradient carries an unexpected descriptor');
    }
  } else {
    const parsed = parseGradientDescriptor(gradient.descriptor, type, resolved, ctx);
    center = parsed.center;
    shape = parsed.shape;
    sizeKind = parsed.sizeKind;
    sizeX = parsed.sizeX;
    sizeY = parsed.sizeY;
  }
  if (!Array.isArray(gradient.stops) || gradient.stops.length === 0) {
    throw new RangeError('style-record-v2-emit: gradient must carry at least one stop');
  }
  const stops = gradient.stops.map((stop, index) => ({
    offset: gradientStopOffset(stop, resolved, ctx, `gradient stop ${index}`),
    color: colorArray(stop.color, `gradient stop ${index} color`),
  }));
  return {
    kind,
    angle,
    center,
    end: { x: unsetLength(), y: unsetLength() },
    shape,
    sizeKind,
    sizeX,
    sizeY,
    stops,
  };
}

// ---------------------------------------------------------------------------
// Shadows / transforms / clip-shapes / filters
// ---------------------------------------------------------------------------

function shadowLayerRow(layer, label) {
  if (!layer || typeof layer !== 'object') {
    throw new TypeError(`style-record-v2-emit: ${label} must be a shadow layer object`);
  }
  return {
    offsetX: finiteNumber(layer.offsetX, `${label}.offsetX`),
    offsetY: finiteNumber(layer.offsetY, `${label}.offsetY`),
    blur: finiteNumber(layer.blur, `${label}.blur`),
    spread: finiteNumber(layer.spread, `${label}.spread`),
    color: colorArray(layer.color, `${label}.color`),
    inset: layer.inset === true,
  };
}

function shadowsRowFromLayers(target, layers, label) {
  if (!Array.isArray(layers) || layers.length === 0) {
    throw new RangeError(`style-record-v2-emit: ${label} must contain at least one layer`);
  }
  return {
    target,
    boxLayers: 0,
    textLayers: 0,
    layers: layers.map((layer, index) => shadowLayerRow(layer, `${label}[${index}]`)),
  };
}

function combinedShadowsRow(boxLayers, textLayers) {
  return {
    target: SIDE_V2_SHADOW_TARGET.combined,
    boxLayers: boxLayers.length,
    textLayers: textLayers.length,
    layers: [
      ...boxLayers.map((layer, index) => shadowLayerRow(layer, `boxShadow[${index}]`)),
      ...textLayers.map((layer, index) => shadowLayerRow(layer, `textShadow[${index}]`)),
    ],
  };
}

function transformRowFromResolved(resolved, computedBox, ctx) {
  const record = resolved.transformRecord;
  const origin = computedBox && computedBox.relevant !== false && computedBox.transformOrigin
    ? computedBox.transformOrigin
    : null;
  if (record === null && origin === null) return null;
  let matrix;
  let translatePercentX = 0;
  let translatePercentY = 0;
  let translatePercentCrossX = 0;
  let translatePercentCrossY = 0;
  if (record !== null && record !== undefined) {
    if (Array.isArray(record) || ArrayBuffer.isView(record)) {
      if (record.length !== 6) throw new RangeError('style-record-v2-emit: transform matrix must hold 6 values');
      matrix = Array.from(record, (v, i) => finiteNumber(v, `transform.matrix[${i}]`));
    } else {
      const m = record.matrix;
      if (!Array.isArray(m) || m.length !== 6) {
        throw new RangeError('style-record-v2-emit: transform record.matrix must hold 6 values');
      }
      matrix = m.map((v, i) => finiteNumber(v, `transform.matrix[${i}]`));
      const pctW = Array.isArray(record.pctW) ? record.pctW : [0, 0];
      const pctH = Array.isArray(record.pctH) ? record.pctH : [0, 0];
      const wx = finiteNumber(pctW[0] || 0, 'transform.pctW[0]');
      const wy = finiteNumber(pctW[1] || 0, 'transform.pctW[1]');
      const hx = finiteNumber(pctH[0] || 0, 'transform.pctH[0]');
      const hy = finiteNumber(pctH[1] || 0, 'transform.pctH[1]');
      translatePercentX = wx;
      translatePercentY = hy;
      translatePercentCrossX = hx;
      translatePercentCrossY = wy;
    }
  } else {
    matrix = [1, 0, 0, 1, 0, 0];
  }
  let originX = unsetLength();
  let originY = unsetLength();
  let originZ = unsetLength();
  if (origin !== null) {
    originX = lengthFromCssToken(origin.x, resolved, ctx, 'transformOrigin.x');
    originY = lengthFromCssToken(origin.y, resolved, ctx, 'transformOrigin.y');
    if (origin.z !== null && origin.z !== undefined) {
      originZ = lengthFromCssToken(origin.z, resolved, ctx, 'transformOrigin.z');
    }
  }
  return {
    matrix,
    originX,
    originY,
    originZ,
    translatePercentX,
    translatePercentY,
    translatePercentCrossX,
    translatePercentCrossY,
    perspective: unsetLength(),
  };
}

function clipShapeRowFromPath(shape, resolved, ctx) {
  const refBox = ctx.refBox;
  const row = {
    kind: SIDE_V2_CLIP_KIND.polygon,
    fillRule: SIDE_V2_FILL_RULE.unset,
    points: [],
    insetTop: unsetLength(),
    insetRight: unsetLength(),
    insetBottom: unsetLength(),
    insetLeft: unsetLength(),
    roundHorizontal: [],
    roundVertical: [],
    radius: unsetRadius(),
    radiusX: unsetRadius(),
    radiusY: unsetRadius(),
    positionX: unsetAxis(),
    positionY: unsetAxis(),
    refBoxX: finiteNumber(refBox.x, 'refBox.x'),
    refBoxY: finiteNumber(refBox.y, 'refBox.y'),
    refBoxW: finiteNumber(refBox.w, 'refBox.w'),
    refBoxH: finiteNumber(refBox.h, 'refBox.h'),
  };
  const type = shape.type;
  if (type === 'polygon') {
    row.kind = SIDE_V2_CLIP_KIND.polygon;
    row.fillRule = shape.fillRule === 'evenodd' ? SIDE_V2_FILL_RULE.evenodd : SIDE_V2_FILL_RULE.nonzero;
    if (!Array.isArray(shape.points)) throw new TypeError('style-record-v2-emit: polygon clipPath requires a points array');
    row.points = shape.points.map((point, index) => ({
      x: lengthFromClipToken(point.x, resolved, ctx, `clipPath.points[${index}].x`),
      y: lengthFromClipToken(point.y, resolved, ctx, `clipPath.points[${index}].y`),
    }));
    return row;
  }
  if (type === 'inset') {
    row.kind = SIDE_V2_CLIP_KIND.inset;
    row.insetTop = lengthFromClipToken(shape.top, resolved, ctx, 'clipPath.top');
    row.insetRight = lengthFromClipToken(shape.right, resolved, ctx, 'clipPath.right');
    row.insetBottom = lengthFromClipToken(shape.bottom, resolved, ctx, 'clipPath.bottom');
    row.insetLeft = lengthFromClipToken(shape.left, resolved, ctx, 'clipPath.left');
    if (shape.round !== null && shape.round !== undefined) {
      const horizontal = shape.round.horizontal;
      if (!Array.isArray(horizontal) || horizontal.length !== 4) {
        throw new TypeError('style-record-v2-emit: inset round.horizontal must hold 4 radii');
      }
      row.roundHorizontal = horizontal.map((item, i) => {
        const len = lengthFromClipToken(item, resolved, ctx, `clipPath.round.horizontal[${i}]`);
        if (len.unit !== SIDE_V2_UNIT.linear && finiteNumber(len.value, `clipPath.round.horizontal[${i}].value`) < 0) throw new RangeError('style-record-v2-emit: clip round radius must be non-negative');
        return len;
      });
      if (shape.round.vertical === null || shape.round.vertical === undefined) {
        row.roundVertical = [];
      } else {
        const vertical = shape.round.vertical;
        if (!Array.isArray(vertical) || vertical.length !== 4) {
          throw new TypeError('style-record-v2-emit: inset round.vertical must hold 4 radii');
        }
        row.roundVertical = vertical.map((item, i) => {
          const len = lengthFromClipToken(item, resolved, ctx, `clipPath.round.vertical[${i}]`);
          if (len.unit !== SIDE_V2_UNIT.linear && finiteNumber(len.value, `clipPath.round.vertical[${i}].value`) < 0) throw new RangeError('style-record-v2-emit: clip round radius must be non-negative');
          return len;
        });
      }
    }
    return row;
  }
  if (type === 'circle') {
    row.kind = SIDE_V2_CLIP_KIND.circle;
    row.radius = radiusFromItem(shape.radius, resolved, ctx, 'clipPath.radius');
    row.positionX = axisFromClipPosition(shape.position && shape.position.x, resolved, ctx, 'clipPath.position.x');
    row.positionY = axisFromClipPosition(shape.position && shape.position.y, resolved, ctx, 'clipPath.position.y');
    return row;
  }
  if (type === 'ellipse') {
    row.kind = SIDE_V2_CLIP_KIND.ellipse;
    row.radiusX = radiusFromItem(shape.radiusX, resolved, ctx, 'clipPath.radiusX');
    row.radiusY = radiusFromItem(shape.radiusY, resolved, ctx, 'clipPath.radiusY');
    row.positionX = axisFromClipPosition(shape.position && shape.position.x, resolved, ctx, 'clipPath.position.x');
    row.positionY = axisFromClipPosition(shape.position && shape.position.y, resolved, ctx, 'clipPath.position.y');
    return row;
  }
  throw new RangeError(`style-record-v2-emit: clipPath type "${String(type)}" has no rev-0 clip kind`);
}

const FILTER_KIND_BY_TYPE = Object.freeze({
  blur: SIDE_V2_FILTER_KIND.blur,
  brightness: SIDE_V2_FILTER_KIND.brightness,
  contrast: SIDE_V2_FILTER_KIND.contrast,
  grayscale: SIDE_V2_FILTER_KIND.grayscale,
  invert: SIDE_V2_FILTER_KIND.invert,
  opacity: SIDE_V2_FILTER_KIND.opacity,
  saturate: SIDE_V2_FILTER_KIND.saturate,
  sepia: SIDE_V2_FILTER_KIND.sepia,
  'hue-rotate': SIDE_V2_FILTER_KIND.hueRotate,
  url: SIDE_V2_FILTER_KIND.url,
  'drop-shadow': SIDE_V2_FILTER_KIND.dropShadow,
});

function filterRowFromChain(chain, state, label) {
  if (!Array.isArray(chain) || chain.length === 0) return null;
  const steps = chain.map((step, index) => {
    const stepLabel = `${label}[${index}]`;
    if (!step || typeof step !== 'object') throw new TypeError(`style-record-v2-emit: ${stepLabel} must be a filter step object`);
    const kind = FILTER_KIND_BY_TYPE[step.type];
    if (kind === undefined) throw new RangeError(`style-record-v2-emit: ${stepLabel} filter type "${String(step.type)}" has no rev-0 kind`);
    const row = {
      kind,
      value: 0,
      resourceId: 0,
      shadowRef: 0,
      offsetX: 0,
      offsetY: 0,
      blur: 0,
      color: [0, 0, 0, 0],
    };
    if (step.type === 'url') {
      row.resourceId = internId(state.resources, step.url, `${stepLabel}.url`);
      return row;
    }
    if (step.type === 'drop-shadow') {
      row.offsetX = finiteNumber(step.offsetX, `${stepLabel}.offsetX`);
      row.offsetY = finiteNumber(step.offsetY, `${stepLabel}.offsetY`);
      row.blur = finiteNumber(step.blur, `${stepLabel}.blur`);
      if (row.blur < 0) throw new RangeError(`style-record-v2-emit: ${stepLabel}.blur must be non-negative`);
      row.color = colorArray(step.color, `${stepLabel}.color`);
      return row;
    }
    row.value = finiteNumber(step.value, `${stepLabel}.value`);
    return row;
  });
  return { steps };
}

// ---------------------------------------------------------------------------
// Background layers
// ---------------------------------------------------------------------------

function splitCssList(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  const parts = splitTopLevel(raw.trim(), ',').map((part) => part.trim());
  if (parts.length === 0 || parts.some((part) => part === '')) return null;
  return parts;
}

function backgroundSizeLayer(text, resolved, ctx, label) {
  if (text === 'cover') return { sizeKind: SIDE_V2_BG_SIZE_KIND.cover, sizeX: unsetLength(), sizeY: unsetLength() };
  if (text === 'contain') return { sizeKind: SIDE_V2_BG_SIZE_KIND.contain, sizeX: unsetLength(), sizeY: unsetLength() };
  if (text === 'auto') return { sizeKind: SIDE_V2_BG_SIZE_KIND.auto, sizeX: unsetLength(), sizeY: unsetLength() };
  const tokens = splitValueTokens(text);
  if (tokens.length < 1 || tokens.length > 2) throw new RangeError(`style-record-v2-emit: ${label} background-size "${text}" is invalid`);
  const sizeToken = (token, axis) => {
    if (String(token).toLowerCase() === 'auto') return { value: 0, unit: SIDE_V2_UNIT.autoKeyword };
    return lengthFromCssToken(token, resolved, ctx, `${label} background-size.${axis}`);
  };
  return {
    sizeKind: SIDE_V2_BG_SIZE_KIND.explicit,
    sizeX: sizeToken(tokens[0], 'x'),
    sizeY: tokens.length === 2 ? sizeToken(tokens[1], 'y') : { value: 0, unit: SIDE_V2_UNIT.autoKeyword },
  };
}

function backgroundPositionAxis(token, resolved, ctx, label) {
  const low = String(token).trim().toLowerCase();
  if (OWN.call(POSITION_KEYWORDS, low)) {
    return { kind: 1, keyword: POSITION_KEYWORDS[low], unit: 0, value: 0 };
  }
  const len = lengthFromCssToken(token, resolved, ctx, label);
  return axisFromLength(len);
}

const HORIZONTAL_EDGES = Object.freeze({ left: SIDE_V2_POSITION_KEYWORD.left, right: SIDE_V2_POSITION_KEYWORD.right });
const VERTICAL_EDGES = Object.freeze({ top: SIDE_V2_POSITION_KEYWORD.top, bottom: SIDE_V2_POSITION_KEYWORD.bottom });

// CSS <position> 3/4-value forms (`right 10% bottom`, `left 10% bottom
// 20%`, `right calc(10% + 2px) bottom`): the canonical parser preserves token
// order, so pair a leading edge keyword with its following offset, else
// default the unmentioned axis to center. Offsets ride axis kind 3
// (edge+offset) with their typed length unit: px/em/rem/vw/vh/ch stay
// symbolic, percentages carry unit `percent`, and percentage calc() affine in
// `%` carries unit `linear` (value = pct coefficient, pxTerm = px constant).
// Consumers resolve percent/linear against the positioning area like every
// other percentage background-position/size length.
function positionLayerFromTokens(tokens, resolved, ctx, label) {
  let toks = tokens.map((t) => String(t).trim());
  if (toks.length === 1) {
    const canonical = parseObjectPosition(toks[0]);
    if (canonical !== null) toks = splitValueTokens(canonical);
  }
  const low = toks.map((t) => t.toLowerCase());
  const centerAxis = () => backgroundPositionAxis('center', resolved, ctx, label);
  const offsetAxis = (edgeToken, offsetToken, axisLabel) => {
    const code = POSITION_KEYWORDS[String(edgeToken).trim().toLowerCase()];
    if (code === undefined) throw new RangeError(`style-record-v2-emit: ${axisLabel} unknown position keyword "${String(edgeToken)}"`);
    const len = lengthFromCssToken(offsetToken, resolved, ctx, axisLabel);
    const axis = { kind: SIDE_V2_AXIS_KIND.edgeOffset, keyword: code, unit: len.unit, value: len.value };
    if (len.pxTerm !== undefined) axis.pxTerm = len.pxTerm;
    return axis;
  };
  if (toks.length <= 2) {
    const xToken = toks[0];
    const yToken = toks.length === 2 ? toks[1] : 'center';
    return {
      positionX: backgroundPositionAxis(xToken, resolved, ctx, `${label}.x`),
      positionY: backgroundPositionAxis(yToken, resolved, ctx, `${label}.y`),
    };
  }
  if (toks.length === 3 || toks.length === 4) {
    let i = 0;
    let x = null;
    let y = null;
    while (i < toks.length) {
      const t = low[i];
      const isH = OWN.call(HORIZONTAL_EDGES, t);
      const isV = OWN.call(VERTICAL_EDGES, t);
      if (isH || isV) {
        const hasOffset = i + 1 < toks.length && !OWN.call(POSITION_KEYWORDS, low[i + 1]);
        const axis = hasOffset
          ? offsetAxis(toks[i], toks[i + 1], isH ? `${label}.x` : `${label}.y`)
          : backgroundPositionAxis(toks[i], resolved, ctx, isH ? `${label}.x` : `${label}.y`);
        if (isH) {
          if (x !== null) throw new RangeError(`style-record-v2-emit: ${label} duplicate horizontal position ("${toks.join(' ')}")`);
          x = axis;
        } else {
          if (y !== null) throw new RangeError(`style-record-v2-emit: ${label} duplicate vertical position ("${toks.join(' ')}")`);
          y = axis;
        }
        i += hasOffset ? 2 : 1;
        continue;
      }
      // Bare length/percentage first component belongs to x when x is
      // unset, else it is an offset left over from an edge-less form.
      if (x === null && !hasOffsetNext(low, i)) {
        x = backgroundPositionAxis(toks[i], resolved, ctx, `${label}.x`);
        i += 1;
        continue;
      }
      throw new RangeError(`style-record-v2-emit: ${label} ${toks.length}-value position is not edge+offset form ("${toks.join(' ')}")`);
    }
    return { positionX: x || centerAxis(), positionY: y || centerAxis() };
  }
  throw new RangeError(`style-record-v2-emit: ${label} position has ${toks.length} tokens (expected 1-4)`);
}

function hasOffsetNext(low, i) {
  return i + 1 < low.length
    && !OWN.call(HORIZONTAL_EDGES, low[i + 1])
    && !OWN.call(VERTICAL_EDGES, low[i + 1]);
}

function backgroundPositionLayer(text, resolved, ctx, label) {
  const tokens = splitValueTokens(text);
  if (tokens.length === 0) throw new RangeError(`style-record-v2-emit: ${label} background-position is empty`);
  return positionLayerFromTokens(tokens, resolved, ctx, label);
}

const BG_REPEAT_CODE = Object.freeze({
  repeat: SIDE_V2_BG_REPEAT.repeat,
  'no-repeat': SIDE_V2_BG_REPEAT.noRepeat,
  space: SIDE_V2_BG_REPEAT.space,
  round: SIDE_V2_BG_REPEAT.round,
});

function backgroundRepeatLayer(text, label) {
  const tokens = String(text).trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (tokens.length === 1) {
    const t = tokens[0];
    if (t === 'repeat-x') return { repeatX: SIDE_V2_BG_REPEAT.repeat, repeatY: SIDE_V2_BG_REPEAT.noRepeat };
    if (t === 'repeat-y') return { repeatX: SIDE_V2_BG_REPEAT.noRepeat, repeatY: SIDE_V2_BG_REPEAT.repeat };
    const code = BG_REPEAT_CODE[t];
    if (code === undefined) throw new RangeError(`style-record-v2-emit: ${label} background-repeat "${text}" is invalid`);
    return { repeatX: code, repeatY: code };
  }
  if (tokens.length === 2) {
    const x = BG_REPEAT_CODE[tokens[0]];
    const y = BG_REPEAT_CODE[tokens[1]];
    if (x === undefined || y === undefined) throw new RangeError(`style-record-v2-emit: ${label} background-repeat "${text}" is invalid`);
    return { repeatX: x, repeatY: y };
  }
  throw new RangeError(`style-record-v2-emit: ${label} background-repeat "${text}" is invalid`);
}

const BG_CLIP_CODE = Object.freeze({
  'border-box': SIDE_V2_BG_CLIP.borderBox,
  'padding-box': SIDE_V2_BG_CLIP.paddingBox,
  'content-box': SIDE_V2_BG_CLIP.contentBox,
  text: SIDE_V2_BG_CLIP.text,
});

const BG_ORIGIN_CODE = Object.freeze({
  'border-box': SIDE_V2_BG_ORIGIN.borderBox,
  'padding-box': SIDE_V2_BG_ORIGIN.paddingBox,
  'content-box': SIDE_V2_BG_ORIGIN.contentBox,
});

const BG_ATTACHMENT_CODE = Object.freeze({
  scroll: SIDE_V2_BG_ATTACHMENT.scroll,
  fixed: SIDE_V2_BG_ATTACHMENT.fixed,
  local: SIDE_V2_BG_ATTACHMENT.local,
});

function backgroundKeywordList(raw, codeMap, fallback, label) {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  const parts = splitTopLevel(raw.trim(), ',').map((p) => p.trim().toLowerCase());
  if (parts.some((p) => !OWN.call(codeMap, p))) {
    throw new RangeError(`style-record-v2-emit: ${label} keyword list "${raw}" has no rev-0 code`);
  }
  return parts.map((p) => (codeMap ? codeMap[p] : fallback));
}

const BG_SIZE_LIST_CACHE = new Map();
const BG_POSITION_LIST_CACHE = new Map();
const BG_LIST_CACHE_LIMIT = 256;

function normalizeBackgroundSizeLayers(resolved) {
  const raw = resolved.background ? resolved.background.size : null;
  if (typeof raw !== 'string' || !raw.trim()) return null;
  const hit = BG_SIZE_LIST_CACHE.get(raw);
  if (hit !== undefined) return hit;
  let result = null;
  const lower = raw.trim().toLowerCase();
  if (lower !== 'initial' && lower !== 'unset') {
    const canonical = parseBackgroundSize(raw);
    if (canonical !== null) result = splitCssList(canonical);
  }
  if (BG_SIZE_LIST_CACHE.size >= BG_LIST_CACHE_LIMIT) BG_SIZE_LIST_CACHE.clear();
  BG_SIZE_LIST_CACHE.set(raw, result);
  return result;
}

function normalizeBackgroundPositionLayers(resolved) {
  const raw = resolved.background ? resolved.background.position : null;
  if (typeof raw !== 'string' || !raw.trim()) return null;
  const hit = BG_POSITION_LIST_CACHE.get(raw);
  if (hit !== undefined) return hit;
  let result = null;
  const lower = raw.trim().toLowerCase();
  if (lower !== 'initial' && lower !== 'unset') {
    const canonical = parseBackgroundPosition(raw);
    if (canonical !== null) result = splitCssList(canonical);
  }
  if (BG_POSITION_LIST_CACHE.size >= BG_LIST_CACHE_LIMIT) BG_POSITION_LIST_CACHE.clear();
  BG_POSITION_LIST_CACHE.set(raw, result);
  return result;
}

function layerValue(list, index, fallback) {
  if (!list || list.length === 0) return fallback;
  return list[index % list.length];
}

function buildBackgroundLayersRow(resolved, layers, state, tables, layerImageIds, ctx) {
  if (!Array.isArray(layers) || layers.length === 0) return { rowId: 0, gradientIds: [], imageIds: [] };
  const computedBox = resolved.computedBox;
  const sizeList = normalizeBackgroundSizeLayers(resolved);
  const positionList = normalizeBackgroundPositionLayers(resolved);
  const repeatList = splitCssList(resolved.background && typeof resolved.background.repeat === 'string' ? resolved.background.repeat : '');
  const clipRawList = splitCssList(resolved.background && typeof resolved.background.clip === 'string' ? resolved.background.clip : '');
  const originList = splitCssList(resolved.background && typeof resolved.background.origin === 'string' ? resolved.background.origin : '');
  const attachmentList = splitCssList(resolved.background && typeof resolved.background.attachment === 'string' ? resolved.background.attachment : '');
  const boxClipFallback = computedBox && computedBox.relevant !== false && typeof computedBox.backgroundClip === 'string'
    ? computedBox.backgroundClip
    : 'border-box';

  const gradientIds = [];
  const imageIds = [];
  const rowLayers = layers.map((layer, index) => {
    const layerLabel = `backgroundLayers[${index}]`;
    if (!layer || typeof layer !== 'object') {
      throw new TypeError(`style-record-v2-emit: ${layerLabel} must be an object`);
    }
    let kind;
    let gradientRef = 0;
    let imageRef = 0;
    if (layer.type === 'gradient') {
      kind = SIDE_V2_BG_LAYER_KIND.gradient;
      const gradientRow = gradientRowFromParsed(layer.gradient, resolved, ctx);
      gradientRef = internSideRow(tables, 'gradients', gradientRow);
      gradientIds.push(gradientRef);
    } else if (layer.type === 'url') {
      kind = SIDE_V2_BG_LAYER_KIND.image;
      let id = layerImageIds[index] || 0;
      if (id === 0) {
        const row = {
          resourceId: internId(state.resources, layer.url, `${layerLabel}.url`),
          intrinsicWidth: 0,
          intrinsicHeight: 0,
          objectFit: SIDE_V2_OBJECT_FIT.unset,
          objectPositionX: unsetAxis(),
          objectPositionY: unsetAxis(),
        };
        id = internSideRow(tables, 'images', row);
        layerImageIds[index] = id;
      }
      imageRef = id;
    } else {
      throw new RangeError(`style-record-v2-emit: ${layerLabel} layer type "${String(layer.type)}" has no rev-0 bg layer kind`);
    }
    const sizeText = sizeList ? sizeList[index % sizeList.length] : 'auto';
    const size = backgroundSizeLayer(sizeText, resolved, ctx, layerLabel);
    const positionText = positionList ? positionList[index % positionList.length] : '0% 0%';
    const position = backgroundPositionLayer(positionText, resolved, ctx, layerLabel);
    const repeatText = repeatList ? repeatList[index % repeatList.length] : 'repeat';
    const repeat = backgroundRepeatLayer(repeatText, layerLabel);
    const clipText = clipRawList ? clipRawList[index % clipRawList.length] : boxClipFallback;
    const clipLow = String(clipText).trim().toLowerCase();
    const clipCode = OWN.call(BG_CLIP_CODE, clipLow) ? BG_CLIP_CODE[clipLow] : BG_CLIP_CODE[boxClipFallback];
    if (clipCode === undefined) throw new RangeError(`style-record-v2-emit: ${layerLabel} background-clip "${clipText}" has no rev-0 code`);
    const originText = originList ? originList[index % originList.length] : 'padding-box';
    const originLow = String(originText).trim().toLowerCase();
    if (!OWN.call(BG_ORIGIN_CODE, originLow)) throw new RangeError(`style-record-v2-emit: ${layerLabel} background-origin "${originText}" has no rev-0 code`);
    const attachmentText = attachmentList ? attachmentList[index % attachmentList.length] : 'scroll';
    const attachmentLow = String(attachmentText).trim().toLowerCase();
    if (!OWN.call(BG_ATTACHMENT_CODE, attachmentLow)) throw new RangeError(`style-record-v2-emit: ${layerLabel} background-attachment "${attachmentText}" has no rev-0 code`);
    return {
      kind,
      color: [0, 0, 0, 0],
      gradientRef,
      imageRef,
      sizeKind: size.sizeKind,
      sizeX: size.sizeX,
      sizeY: size.sizeY,
      positionX: position.positionX,
      positionY: position.positionY,
      repeatX: repeat.repeatX,
      repeatY: repeat.repeatY,
      clip: clipCode,
      origin: BG_ORIGIN_CODE[originLow],
      attachment: BG_ATTACHMENT_CODE[attachmentLow],
    };
  });
  const rowId = internSideRow(tables, 'backgroundLayers', { layers: rowLayers });
  return { rowId, gradientIds, imageIds };
}

// ---------------------------------------------------------------------------
// Grid tracks
// ---------------------------------------------------------------------------

function trackLengthValue(track, resolved, ctx, label) {
  if (track.unit === 'calc') {
    if (typeof track.expression !== 'string') throw new RangeError(`style-record-v2-emit: ${label} calc track lacks expression`);
    return calcLengthOrLinear(track.expression, resolved, ctx, label);
  }
  return lengthFromUnitEnum(track.value, track.unit);
}

function trackNodeFromGolden(track, resolved, ctx, state, label) {
  if (!track || typeof track !== 'object') throw new TypeError(`style-record-v2-emit: ${label} must be a track object`);
  const node = {
    kind: SIDE_V2_GRID_TRACK_KIND.auto,
    unit: 0,
    value: 0,
    countKind: 0,
    count: 0,
    min: null,
    max: null,
    fitValue: null,
    tracks: [],
    nameIds: [],
  };
  switch (track.type) {
    case 'auto': node.kind = SIDE_V2_GRID_TRACK_KIND.auto; return node;
    case 'min-content': node.kind = SIDE_V2_GRID_TRACK_KIND.minContent; return node;
    case 'max-content': node.kind = SIDE_V2_GRID_TRACK_KIND.maxContent; return node;
    case 'length': {
      node.kind = SIDE_V2_GRID_TRACK_KIND.length;
      const len = trackLengthValue(track, resolved, ctx, label);
      if (len.unit !== SIDE_V2_UNIT.linear && finiteNumber(len.value, `${label}.value`) < 0) throw new RangeError(`style-record-v2-emit: ${label} length track must be non-negative`);
      if (len.unit === SIDE_V2_UNIT.unset) throw new RangeError(`style-record-v2-emit: ${label} length track needs a unit`);
      node.unit = len.unit;
      node.value = len.value;
      if (len.pxTerm !== undefined) node.pxTerm = len.pxTerm;
      return node;
    }
    case 'fr': {
      const value = finiteNumber(track.value, `${label}.value`);
      if (value < 0) throw new RangeError(`style-record-v2-emit: ${label} fr track must be non-negative`);
      node.kind = SIDE_V2_GRID_TRACK_KIND.fr;
      node.value = value;
      return node;
    }
    case 'minmax': {
      node.kind = SIDE_V2_GRID_TRACK_KIND.minmax;
      node.min = trackNodeFromGolden(track.min, resolved, ctx, state, `${label}.min`);
      node.max = trackNodeFromGolden(track.max, resolved, ctx, state, `${label}.max`);
      return node;
    }
    case 'fit-content': {
      node.kind = SIDE_V2_GRID_TRACK_KIND.fitContent;
      node.fitValue = trackNodeFromGolden(track.value, resolved, ctx, state, `${label}.fitValue`);
      if (node.fitValue.kind !== SIDE_V2_GRID_TRACK_KIND.length) {
        throw new RangeError(`style-record-v2-emit: ${label}.fitValue must be a length track`);
      }
      return node;
    }
    case 'repeat': {
      node.kind = SIDE_V2_GRID_TRACK_KIND.repeat;
      if (typeof track.count === 'number') {
        if (!Number.isInteger(track.count) || track.count < 1) throw new RangeError(`style-record-v2-emit: ${label}.count must be an integer >= 1`);
        node.countKind = SIDE_V2_GRID_REPEAT_KIND.integer;
        node.count = track.count;
      } else if (track.count === 'auto-fill') {
        node.countKind = SIDE_V2_GRID_REPEAT_KIND.autoFill;
        node.count = 0;
      } else if (track.count === 'auto-fit') {
        node.countKind = SIDE_V2_GRID_REPEAT_KIND.autoFit;
        node.count = 0;
      } else {
        throw new RangeError(`style-record-v2-emit: ${label}.count "${String(track.count)}" has no rev-0 repeat kind`);
      }
      if (!Array.isArray(track.tracks) || track.tracks.length === 0) {
        throw new RangeError(`style-record-v2-emit: ${label}.tracks must be non-empty for repeat`);
      }
      node.tracks = track.tracks.map((child, i) => trackNodeFromGolden(child, resolved, ctx, state, `${label}.tracks[${i}]`));
      return node;
    }
    case 'line-names': {
      node.kind = SIDE_V2_GRID_TRACK_KIND.lineNames;
      if (!Array.isArray(track.names) || track.names.length === 0) {
        throw new RangeError(`style-record-v2-emit: ${label}.names must be non-empty for line-names`);
      }
      node.nameIds = track.names.map((name) => internId(state.gridLineNames, name, `${label}.names`));
      return node;
    }
    default:
      throw new RangeError(`style-record-v2-emit: ${label} track type "${String(track.type)}" has no rev-0 track kind`);
  }
}

// UST1 gridTracks extension wire codes (pinned to
// src/air-contracts/ust1-codec.mjs; kept local so the emitter stays a thin
// leaf without importing the codec/validator module graph).
const UST1_GRID_EXT = Object.freeze({
  AUTO_FLOW_ROW: 1 << 0,
  AUTO_FLOW_COLUMN: 1 << 1,
  AUTO_FLOW_DENSE: 1 << 2,
  LINE_INTEGER: 1,
  LINE_SPAN: 2,
  LINE_NAMED: 3,
  LINE_SPAN_NAMED: 4,
  FLAG_EXPLICIT: 1 << 0,
});

const GRID_LINE_INTEGER_RE = /^[+-]?\d+$/;

function gridAutoFlowBits(text, label) {
  if (typeof text !== 'string') {
    throw new TypeError(`style-record-v2-emit: ${label} must be a string`);
  }
  const tokens = text.trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (tokens.length === 0) {
    throw new RangeError(`style-record-v2-emit: ${label} "${String(text)}" has no UST1 encoding`);
  }
  let axis = null;
  let dense = false;
  for (const tok of tokens) {
    if (tok === 'row' || tok === 'column') {
      if (axis !== null) throw new RangeError(`style-record-v2-emit: ${label} "${String(text)}" has no UST1 encoding`);
      axis = tok;
      continue;
    }
    if (tok === 'dense') {
      if (dense) throw new RangeError(`style-record-v2-emit: ${label} "${String(text)}" has no UST1 encoding`);
      dense = true;
      continue;
    }
    throw new RangeError(`style-record-v2-emit: ${label} "${String(text)}" has no UST1 encoding`);
  }
  const resolvedAxis = axis || 'row';
  // CSS initial `row` is the omitted default (UST1 autoFlow 0).
  if (resolvedAxis === 'row' && !dense) return 0;
  return (resolvedAxis === 'column' ? UST1_GRID_EXT.AUTO_FLOW_COLUMN : UST1_GRID_EXT.AUTO_FLOW_ROW)
    | (dense ? UST1_GRID_EXT.AUTO_FLOW_DENSE : 0);
}

function gridLineFromStyle(text, state, label) {
  if (typeof text !== 'string') {
    throw new TypeError(`style-record-v2-emit: ${label} must be a string`);
  }
  const trimmed = text.trim().replace(/\s+/g, ' ');
  if (trimmed === '') {
    throw new RangeError(`style-record-v2-emit: ${label} "${String(text)}" has no UST1 grid line encoding`);
  }
  if (trimmed.toLowerCase() === 'auto') return null;
  if (GRID_LINE_INTEGER_RE.test(trimmed)) {
    const n = Number(trimmed);
    if (!Number.isSafeInteger(n) || n === 0) {
      throw new RangeError(`style-record-v2-emit: ${label} "${text}" has no UST1 grid line encoding`);
    }
    return { kind: UST1_GRID_EXT.LINE_INTEGER, value: (n | 0) >>> 0, name: 0 };
  }
  const tokens = trimmed.split(' ');
  if (tokens.length > 3) {
    throw new RangeError(`style-record-v2-emit: ${label} "${text}" has no UST1 grid line encoding`);
  }
  let span = false;
  let intVal = null;
  let ident = null;
  for (const tok of tokens) {
    const low = tok.toLowerCase();
    if (low === 'span') {
      if (span) throw new RangeError(`style-record-v2-emit: ${label} "${text}" has no UST1 grid line encoding`);
      span = true;
      continue;
    }
    if (GRID_LINE_INTEGER_RE.test(low)) {
      if (intVal !== null) throw new RangeError(`style-record-v2-emit: ${label} "${text}" has no UST1 grid line encoding`);
      const n = Number(low);
      if (!Number.isSafeInteger(n) || n === 0) {
        throw new RangeError(`style-record-v2-emit: ${label} "${text}" has no UST1 grid line encoding`);
      }
      intVal = n;
      continue;
    }
    if (low === 'auto' || ident !== null) {
      throw new RangeError(`style-record-v2-emit: ${label} "${text}" has no UST1 grid line encoding`);
    }
    ident = tok;
  }
  if (span) {
    if (ident !== null) {
      const nth = intVal === null ? 1 : intVal;
      if (nth < 1) throw new RangeError(`style-record-v2-emit: ${label} "${text}" has no UST1 grid line encoding`);
      return {
        kind: UST1_GRID_EXT.LINE_SPAN_NAMED,
        value: nth >>> 0,
        name: internId(state.gridLineNames, ident, `${label}.name`),
      };
    }
    if (intVal === null || intVal < 1) {
      throw new RangeError(`style-record-v2-emit: ${label} "${text}" has no UST1 grid line encoding`);
    }
    return { kind: UST1_GRID_EXT.LINE_SPAN, value: intVal >>> 0, name: 0 };
  }
  if (ident !== null) {
    const nth = intVal === null ? 1 : intVal;
    return {
      kind: UST1_GRID_EXT.LINE_NAMED,
      value: (nth | 0) >>> 0,
      name: internId(state.gridLineNames, ident, `${label}.name`),
    };
  }
  throw new RangeError(`style-record-v2-emit: ${label} "${text}" has no UST1 grid line encoding`);
}

function gridAutoTracksFromStyle(tracks, resolved, ctx, state, label) {
  if (!Array.isArray(tracks) || tracks.length === 0) return null;
  // CSS initial `grid-auto-*: auto` ([{type:'auto'}]) is the omitted default.
  if (tracks.length === 1 && tracks[0] && typeof tracks[0] === 'object' && tracks[0].type === 'auto') return null;
  return tracks.map((track, i) => trackNodeFromGolden(track, resolved, ctx, state, `${label}[${i}]`));
}

function gridTracksExtensionFromStyle(gridStyle, resolved, ctx, state) {
  const autoFlow = gridAutoFlowBits(
    gridStyle.autoFlow === undefined ? 'row' : gridStyle.autoFlow,
    'gridStyle.autoFlow',
  );
  const columnStart = gridLineFromStyle(
    gridStyle.columnStart === undefined ? 'auto' : gridStyle.columnStart,
    state,
    'gridStyle.columnStart',
  );
  const columnEnd = gridLineFromStyle(
    gridStyle.columnEnd === undefined ? 'auto' : gridStyle.columnEnd,
    state,
    'gridStyle.columnEnd',
  );
  const rowStart = gridLineFromStyle(
    gridStyle.rowStart === undefined ? 'auto' : gridStyle.rowStart,
    state,
    'gridStyle.rowStart',
  );
  const rowEnd = gridLineFromStyle(
    gridStyle.rowEnd === undefined ? 'auto' : gridStyle.rowEnd,
    state,
    'gridStyle.rowEnd',
  );
  const autoColumns = gridAutoTracksFromStyle(
    gridStyle.autoColumns,
    resolved,
    ctx,
    state,
    'gridStyle.autoColumns',
  );
  const autoRows = gridAutoTracksFromStyle(
    gridStyle.autoRows,
    resolved,
    ctx,
    state,
    'gridStyle.autoRows',
  );
  const hasPayload = autoFlow !== 0
    || columnStart !== null || columnEnd !== null
    || rowStart !== null || rowEnd !== null
    || autoColumns !== null || autoRows !== null;
  if (!hasPayload) return null;
  const out = { flags: UST1_GRID_EXT.FLAG_EXPLICIT };
  if (autoFlow !== 0) out.autoFlow = autoFlow;
  if (columnStart !== null) out.columnStart = columnStart;
  if (columnEnd !== null) out.columnEnd = columnEnd;
  if (rowStart !== null) out.rowStart = rowStart;
  if (rowEnd !== null) out.rowEnd = rowEnd;
  if (autoColumns !== null) out.autoColumns = autoColumns;
  if (autoRows !== null) out.autoRows = autoRows;
  return out;
}

function gridTracksRowFromStyle(gridStyle, resolved, ctx, state) {
  if (!gridStyle) return null;
  const columns = Array.isArray(gridStyle.templateColumns) ? gridStyle.templateColumns : [];
  const rows = Array.isArray(gridStyle.templateRows) ? gridStyle.templateRows : [];
  let row = null;
  if (columns.length > 0 && rows.length > 0) {
    const columnTracks = columns.map((t, i) => trackNodeFromGolden(t, resolved, ctx, state, `grid.templateColumns[${i}]`));
    const rowTracks = rows.map((t, i) => trackNodeFromGolden(t, resolved, ctx, state, `grid.templateRows[${i}]`));
    row = { axis: SIDE_V2_GRID_AXIS.both, tracks: columnTracks, columnTracks, rowTracks };
  } else if (columns.length > 0) {
    row = { axis: SIDE_V2_GRID_AXIS.columns, tracks: columns.map((t, i) => trackNodeFromGolden(t, resolved, ctx, state, `grid.templateColumns[${i}]`)), columnTracks: [], rowTracks: [] };
  } else if (rows.length > 0) {
    row = { axis: SIDE_V2_GRID_AXIS.rows, tracks: rows.map((t, i) => trackNodeFromGolden(t, resolved, ctx, state, `grid.templateRows[${i}]`)), columnTracks: [], rowTracks: [] };
  }
  if (row === null) return null;
  const ext = gridTracksExtensionFromStyle(gridStyle, resolved, ctx, state);
  if (ext !== null) Object.assign(row, ext);
  return row;
}

// ---------------------------------------------------------------------------
// Animations / transitions
// ---------------------------------------------------------------------------

const EASING_KEYWORD_BY_TOKEN = Object.freeze({
  linear: SIDE_V2_EASING_KEYWORD.linear,
  ease: SIDE_V2_EASING_KEYWORD.ease,
  'ease-in': SIDE_V2_EASING_KEYWORD.easeIn,
  'ease-out': SIDE_V2_EASING_KEYWORD.easeOut,
  'ease-in-out': SIDE_V2_EASING_KEYWORD.easeInOut,
  'step-start': SIDE_V2_EASING_KEYWORD.stepStart,
  'step-end': SIDE_V2_EASING_KEYWORD.stepEnd,
});

const STEPS_POSITION_BY_TOKEN = Object.freeze({
  'jump-start': SIDE_V2_STEPS_POSITION.jumpStart,
  'jump-end': SIDE_V2_STEPS_POSITION.jumpEnd,
  'jump-none': SIDE_V2_STEPS_POSITION.jumpNone,
  'jump-both': SIDE_V2_STEPS_POSITION.jumpBoth,
  start: SIDE_V2_STEPS_POSITION.start,
  end: SIDE_V2_STEPS_POSITION.end,
});

const DIRECTIONS = Object.freeze({
  normal: SIDE_V2_ANIMATION_DIRECTION.normal,
  reverse: SIDE_V2_ANIMATION_DIRECTION.reverse,
  alternate: SIDE_V2_ANIMATION_DIRECTION.alternate,
  'alternate-reverse': SIDE_V2_ANIMATION_DIRECTION.alternateReverse,
});

const FILL_MODES = Object.freeze({
  none: SIDE_V2_FILL_MODE.none,
  forwards: SIDE_V2_FILL_MODE.forwards,
  backwards: SIDE_V2_FILL_MODE.backwards,
  both: SIDE_V2_FILL_MODE.both,
});

const PLAY_STATES = Object.freeze({
  running: SIDE_V2_PLAY_STATE.running,
  paused: SIDE_V2_PLAY_STATE.paused,
});

function easingRow(timingFunction) {
  if (typeof timingFunction !== 'string' || !timingFunction.trim()) {
    throw new TypeError('style-record-v2-emit: easing timing function must be a string');
  }
  const token = timingFunction.trim();
  const low = token.toLowerCase();
  const base = {
    easingKind: SIDE_V2_EASING_KIND.unset,
    easingKeyword: 0,
    bezierX1: 0,
    bezierY1: 0,
    bezierX2: 0,
    bezierY2: 0,
    stepsCount: 0,
    stepsPosition: 0,
    easingStops: [],
  };
  if (OWN.call(EASING_KEYWORD_BY_TOKEN, low)) {
    base.easingKind = SIDE_V2_EASING_KIND.keyword;
    base.easingKeyword = EASING_KEYWORD_BY_TOKEN[low];
    return base;
  }
  if (low.startsWith('cubic-bezier(') && low.endsWith(')')) {
    const parts = token.slice(token.indexOf('(') + 1, -1).split(',').map((p) => p.trim());
    if (parts.length !== 4) throw new RangeError(`style-record-v2-emit: cubic-bezier("${token}") needs 4 numbers`);
    const nums = parts.map((p) => {
      const n = Number(p);
      if (!Number.isFinite(n)) throw new RangeError(`style-record-v2-emit: cubic-bezier("${token}") has non-numeric argument`);
      return n;
    });
    if (nums[0] < 0 || nums[0] > 1 || nums[2] < 0 || nums[2] > 1) {
      throw new RangeError(`style-record-v2-emit: cubic-bezier("${token}") x arguments must be in [0, 1]`);
    }
    base.easingKind = SIDE_V2_EASING_KIND.cubicBezier;
    base.bezierX1 = nums[0];
    base.bezierY1 = nums[1];
    base.bezierX2 = nums[2];
    base.bezierY2 = nums[3];
    return base;
  }
  if (low.startsWith('steps(') && low.endsWith(')')) {
    const parts = token.slice(token.indexOf('(') + 1, -1).split(',').map((p) => p.trim());
    if (parts.length < 1 || parts.length > 2) throw new RangeError(`style-record-v2-emit: steps("${token}") is invalid`);
    const count = Number(parts[0]);
    if (!Number.isInteger(count) || count < 1) throw new RangeError(`style-record-v2-emit: steps("${token}") count must be an integer >= 1`);
    const posToken = parts.length === 2 ? parts[1].toLowerCase() : 'end';
    const posCode = STEPS_POSITION_BY_TOKEN[posToken];
    if (posCode === undefined) throw new RangeError(`style-record-v2-emit: steps("${token}") position "${posToken}" has no rev-0 code`);
    if (posCode === SIDE_V2_STEPS_POSITION.jumpNone && count < 2) {
      throw new RangeError(`style-record-v2-emit: steps("${token}") jump-none requires count >= 2`);
    }
    base.easingKind = SIDE_V2_EASING_KIND.steps;
    base.stepsCount = count;
    base.stepsPosition = posCode;
    return base;
  }
  throw new RangeError(`style-record-v2-emit: easing "${token}" has no rev-0 encoding`);
}

function animationEntryFromGolden(rec, state, label) {
  const unnamed = rec.name === null || rec.name === undefined
    || (typeof rec.name === 'string' && (rec.name.trim() === '' || rec.name.trim().toLowerCase() === 'none'));
  const easing = easingRow(rec.timingFunction);
  const direction = DIRECTIONS[String(rec.direction).toLowerCase()];
  const fillMode = FILL_MODES[String(rec.fillMode).toLowerCase()];
  const playState = PLAY_STATES[String(rec.playState).toLowerCase()];
  if (direction === undefined || fillMode === undefined || playState === undefined) {
    throw new RangeError(`style-record-v2-emit: ${label} animation keyword has no rev-0 code`);
  }
  const inverse = rec.iterationCount === 'infinite';
  const iterationCount = inverse ? 0 : finiteNumber(Number(rec.iterationCount), `${label}.iterationCount`);
  if (!inverse && !(iterationCount > 0)) {
    throw new RangeError(`style-record-v2-emit: ${label}.iterationCount must be positive or infinite`);
  }
  return {
    entryKind: SIDE_V2_ANIMATION_ENTRY_KIND.animation,
    keyframesRef: unnamed ? 0 : internId(state.keyframes, rec.name, `${label}.name`),
    propertyId: 0,
    duration: finiteNumber(Number(rec.duration), `${label}.duration`),
    delay: finiteNumber(Number(rec.delay), `${label}.delay`),
    easingKind: easing.easingKind,
    easingKeyword: easing.easingKeyword,
    bezierX1: easing.bezierX1,
    bezierY1: easing.bezierY1,
    bezierX2: easing.bezierX2,
    bezierY2: easing.bezierY2,
    stepsCount: easing.stepsCount,
    stepsPosition: easing.stepsPosition,
    iterationKind: inverse ? SIDE_V2_ITERATION_KIND.infinite : SIDE_V2_ITERATION_KIND.finite,
    iterationCount,
    direction,
    fillMode,
    playState,
    easingStops: easing.easingStops,
  };
}

function transitionEntryFromGolden(rec, state, label) {
  const easing = easingRow(rec.timingFunction);
  return {
    entryKind: SIDE_V2_ANIMATION_ENTRY_KIND.transition,
    keyframesRef: 0,
    propertyId: internId(state.properties, String(rec.property), `${label}.property`),
    duration: finiteNumber(Number(rec.duration), `${label}.duration`),
    delay: finiteNumber(Number(rec.delay), `${label}.delay`),
    easingKind: easing.easingKind,
    easingKeyword: easing.easingKeyword,
    bezierX1: easing.bezierX1,
    bezierY1: easing.bezierY1,
    bezierX2: easing.bezierX2,
    bezierY2: easing.bezierY2,
    stepsCount: easing.stepsCount,
    stepsPosition: easing.stepsPosition,
    iterationKind: SIDE_V2_ITERATION_KIND.unset,
    iterationCount: 0,
    direction: SIDE_V2_ANIMATION_DIRECTION.unset,
    fillMode: SIDE_V2_FILL_MODE.unset,
    playState: SIDE_V2_PLAY_STATE.unset,
    easingStops: [],
  };
}

function animationsRowFromStyle(animationStyle, state) {
  if (!animationStyle) return null;
  const entries = [];
  if (animationStyle.animations !== null && animationStyle.animations !== undefined) {
    const list = Array.isArray(animationStyle.animations) ? animationStyle.animations : [animationStyle.animations];
    list.forEach((rec, i) => entries.push(animationEntryFromGolden(rec, state, `animations[${i}]`)));
  }
  if (animationStyle.transitions !== null && animationStyle.transitions !== undefined) {
    const list = Array.isArray(animationStyle.transitions) ? animationStyle.transitions : [animationStyle.transitions];
    list.forEach((rec, i) => entries.push(transitionEntryFromGolden(rec, state, `transitions[${i}]`)));
  }
  if (entries.length === 0) return null;
  return { entries };
}

// ---------------------------------------------------------------------------
// Text extras / table styles / images
// ---------------------------------------------------------------------------

const FONT_VARIANT_NUMERIC_BIT_BY_KEYWORD = Object.freeze({
  normal: SIDE_V2_FONT_VARIANT_NUMERIC_BITS.normal,
  'lining-nums': SIDE_V2_FONT_VARIANT_NUMERIC_BITS.liningNums,
  'oldstyle-nums': SIDE_V2_FONT_VARIANT_NUMERIC_BITS.oldstyleNums,
  'proportional-nums': SIDE_V2_FONT_VARIANT_NUMERIC_BITS.proportionalNums,
  'tabular-nums': SIDE_V2_FONT_VARIANT_NUMERIC_BITS.tabularNums,
  'diagonal-fractions': SIDE_V2_FONT_VARIANT_NUMERIC_BITS.diagonalFractions,
  'stacked-fractions': SIDE_V2_FONT_VARIANT_NUMERIC_BITS.stackedFractions,
  ordinal: SIDE_V2_FONT_VARIANT_NUMERIC_BITS.ordinal,
  'slashed-zero': SIDE_V2_FONT_VARIANT_NUMERIC_BITS.slashedZero,
});

function fontVariantNumericMask(keywords, label) {
  if (!Array.isArray(keywords) || keywords.length === 0) return 0;
  let mask = 0;
  for (const keyword of keywords) {
    const bit = FONT_VARIANT_NUMERIC_BIT_BY_KEYWORD[keyword];
    if (bit === undefined) throw new RangeError(`style-record-v2-emit: ${label} keyword "${String(keyword)}" has no rev-0 mask bit`);
    mask |= bit;
  }
  return mask >>> 0;
}

const FONT_STYLE_CODE = Object.freeze({
  normal: SIDE_V2_FONT_STYLE.normal,
  italic: SIDE_V2_FONT_STYLE.italic,
  oblique: SIDE_V2_FONT_STYLE.oblique,
});

const WORD_BREAK_CODE = Object.freeze({
  normal: SIDE_V2_WORD_BREAK.normal,
  'break-all': SIDE_V2_WORD_BREAK.breakAll,
  'keep-all': SIDE_V2_WORD_BREAK.keepAll,
  'break-word': SIDE_V2_WORD_BREAK.breakWord,
});

const OVERFLOW_WRAP_CODE = Object.freeze({
  normal: SIDE_V2_OVERFLOW_WRAP.normal,
  'break-word': SIDE_V2_OVERFLOW_WRAP.breakWord,
  anywhere: SIDE_V2_OVERFLOW_WRAP.anywhere,
});

function whiteSpaceCode(keyword, label) {
  const code = STYLE_V2_ENUM.whiteSpace[keyword];
  if (code === undefined) throw new RangeError(`style-record-v2-emit: ${label} white-space keyword "${String(keyword)}" has no rev-0 code`);
  return code;
}

function textExtrasRowFromResolved(resolved, state, fallbackWhiteSpace, flexBasisInfo) {
  const computedBox = resolved.computedBox;
  const boxPresent = computedBox !== null && computedBox !== undefined && computedBox.relevant !== false;
  const flexKind = flexBasisInfo && flexBasisInfo.kind !== SIDE_V2_FLEX_BASIS_KIND.unset ? flexBasisInfo.kind : 0;
  if (!boxPresent && (resolved.fontFamily === null || resolved.fontFamily === undefined) && flexKind === 0) return null;
  const extras = boxPresent ? computedBox : {};
  const stroke = extras.textStroke && typeof extras.textStroke === 'object' ? extras.textStroke : null;
  const fill = Array.isArray(extras.textFillColor) ? extras.textFillColor : null;
  const fvn = Array.isArray(extras.fontVariantNumeric) ? extras.fontVariantNumeric : ['normal'];
  const fontStyleKeyword = typeof extras.fontStyle === 'string' ? extras.fontStyle : 'normal';
  const fontStyle = FONT_STYLE_CODE[fontStyleKeyword];
  if (fontStyle === undefined) throw new RangeError(`style-record-v2-emit: font-style "${fontStyleKeyword}" has no rev-0 code`);
  const wsKeyword = typeof extras.whiteSpace === 'string' ? extras.whiteSpace : fallbackWhiteSpace;
  const wbKeyword = typeof extras.wordBreak === 'string' ? extras.wordBreak : 'normal';
  const owKeyword = typeof extras.overflowWrap === 'string' ? extras.overflowWrap : 'normal';
  const wb = WORD_BREAK_CODE[wbKeyword];
  const ow = OVERFLOW_WRAP_CODE[owKeyword];
  if (wb === undefined) throw new RangeError(`style-record-v2-emit: word-break "${wbKeyword}" has no rev-0 code`);
  if (ow === undefined) throw new RangeError(`style-record-v2-emit: overflow-wrap "${owKeyword}" has no rev-0 code`);
  return {
    hasTextStroke: stroke !== null,
    textStrokeWidth: stroke !== null ? nonNegativeNumber(stroke.width, 'textStroke.width') : 0,
    textStrokeColor: stroke !== null ? colorArray(stroke.color, 'textStroke.color') : [0, 0, 0, 0],
    hasTextFillColor: fill !== null,
    textFillColor: fill !== null ? colorArrayFromTuple(fill, 'textFillColor') : [0, 0, 0, 0],
    fontVariantNumericMask: fontVariantNumericMask(fvn, 'fontVariantNumeric'),
    fontFamilyId: resolved.fontFamily !== null && resolved.fontFamily !== undefined
      ? internId(state.fontFamilies, resolved.fontFamily, 'fontFamily')
      : 0,
    fontStyle,
    whiteSpace: whiteSpaceCode(wsKeyword, 'textExtras.whiteSpace'),
    wordBreak: wb,
    overflowWrap: ow,
    ...(flexKind !== 0 ? {
      flexBasisKind: flexKind,
      flexBasisValue: flexBasisInfo.value,
      flexBasisPxTerm: flexBasisInfo.pxTerm,
    } : {}),
  };
}

function nonNegativeNumber(value, label) {
  const n = finiteNumber(value, label);
  if (n < 0) throw new RangeError(`style-record-v2-emit: ${label} must be non-negative`);
  return n;
}

const TABLE_LAYOUT_CODE = Object.freeze({
  auto: SIDE_V2_TABLE_LAYOUT.auto,
  fixed: SIDE_V2_TABLE_LAYOUT.fixed,
});
const BORDER_COLLAPSE_CODE = Object.freeze({
  separate: SIDE_V2_BORDER_COLLAPSE.separate,
  collapse: SIDE_V2_BORDER_COLLAPSE.collapse,
});
const CAPTION_SIDE_CODE = Object.freeze({
  top: SIDE_V2_CAPTION_SIDE.top,
  bottom: SIDE_V2_CAPTION_SIDE.bottom,
  left: SIDE_V2_CAPTION_SIDE.left,
  right: SIDE_V2_CAPTION_SIDE.right,
});
const EMPTY_CELLS_CODE = Object.freeze({
  show: SIDE_V2_EMPTY_CELLS.show,
  hide: SIDE_V2_EMPTY_CELLS.hide,
});

function borderSpacingLength(len, label) {
  // CSS Tables 3 §3.5.2.1: border-spacing is <length [0,∞]>{1,2}, percentages
  // are n/a. v1's table-style parser rejects `%`/percentage math at cascade
  // time and the rev-0 v2 contract forbids percent/linear units on
  // tableStyles.borderSpacingX/Y, so synthetic percentage snapshots stay
  // fail-closed here instead of carrying a box-dependent value.
  if (len.unit === SIDE_V2_UNIT.percent || len.unit === SIDE_V2_UNIT.linear) {
    throw new RangeError(`style-record-v2-emit: ${label} border-spacing is <length [0,∞]>{1,2} and cannot carry percentages or linear percentage calc`);
  }
  if (finiteNumber(len.value, `${label}.value`) < 0) {
    throw new RangeError(`style-record-v2-emit: ${label} border-spacing length must be non-negative`);
  }
  return len;
}

function tableStylesRowFromStyle(tableStyle, resolved, ctx) {
  if (!tableStyle) return null;
  const tableLayout = TABLE_LAYOUT_CODE[tableStyle.tableLayout];
  const borderCollapse = BORDER_COLLAPSE_CODE[tableStyle.borderCollapse];
  const captionSide = CAPTION_SIDE_CODE[tableStyle.captionSide];
  const emptyCells = EMPTY_CELLS_CODE[tableStyle.emptyCells];
  if (tableLayout === undefined) throw new RangeError(`style-record-v2-emit: table-layout "${String(tableStyle.tableLayout)}" has no rev-0 code`);
  if (borderCollapse === undefined) throw new RangeError(`style-record-v2-emit: border-collapse "${String(tableStyle.borderCollapse)}" has no rev-0 code`);
  if (captionSide === undefined) throw new RangeError(`style-record-v2-emit: caption-side "${String(tableStyle.captionSide)}" has no rev-0 code`);
  if (emptyCells === undefined) throw new RangeError(`style-record-v2-emit: empty-cells "${String(tableStyle.emptyCells)}" has no rev-0 code`);
  const spacingText = typeof tableStyle.borderSpacing === 'string' ? tableStyle.borderSpacing.trim() : '';
  const tokens = spacingText ? splitValueTokens(spacingText) : [];
  if (tokens.length < 1 || tokens.length > 2) {
    throw new RangeError(`style-record-v2-emit: border-spacing "${String(tableStyle.borderSpacing)}" must hold 1-2 lengths`);
  }
  const x = borderSpacingLength(lengthFromCssToken(tokens[0], resolved, ctx, 'borderSpacing.x'), 'borderSpacing.x');
  let y = unsetLength();
  if (tokens.length === 2) {
    y = borderSpacingLength(lengthFromCssToken(tokens[1], resolved, ctx, 'borderSpacing.y'), 'borderSpacing.y');
  }
  return {
    tableLayout,
    borderCollapse,
    borderSpacingX: x,
    borderSpacingY: y,
    borderSpacingCount: tokens.length,
    captionSide,
    emptyCells,
  };
}

const OBJECT_FIT_CODE = Object.freeze({
  fill: SIDE_V2_OBJECT_FIT.fill,
  contain: SIDE_V2_OBJECT_FIT.contain,
  cover: SIDE_V2_OBJECT_FIT.cover,
  none: SIDE_V2_OBJECT_FIT.none,
  'scale-down': SIDE_V2_OBJECT_FIT.scaleDown,
});

function objectFitCode(keyword) {
  const code = OBJECT_FIT_CODE[keyword];
  if (code === undefined) throw new RangeError(`style-record-v2-emit: object-fit "${String(keyword)}" has no rev-0 code`);
  return code;
}

/**
 * CSS-initial `object-position` is `50% 50%` (equivalently the `center`
 * keyword on both axes). An axis is default when it is the unset axis, the
 * `center` keyword, or the 50% length (`50%` / affine `calc(50%)` with zero
 * px term; `<position>` edge+offset forms whose offset resolves to 50% also
 * land on the box center).
 */
function isDefaultObjectPositionAxis(axis) {
  if (!axis || typeof axis !== 'object') return true;
  if (axis.kind === SIDE_V2_AXIS_KIND.unset) return true;
  if (axis.kind === SIDE_V2_AXIS_KIND.keyword) {
    return axis.keyword === SIDE_V2_POSITION_KEYWORD.center;
  }
  const isFiftyPercent = axis.unit === SIDE_V2_UNIT.percent
    ? axis.value === 50
    : (axis.unit === SIDE_V2_UNIT.linear && axis.value === 50 && (axis.pxTerm || 0) === 0);
  if (axis.kind === SIDE_V2_AXIS_KIND.length) return isFiftyPercent;
  if (axis.kind === SIDE_V2_AXIS_KIND.edgeOffset) return isFiftyPercent;
  return false;
}

const OBJECT_POSITION_CACHE = new Map();
const OBJECT_POSITION_CACHE_LIMIT = 512;

function objectPositionAxes(text, resolved, ctx) {
  if (typeof text !== 'string' || !text.trim()) {
    return { x: unsetAxis(), y: unsetAxis() };
  }
  const fontSize = typeof resolved.fontSize === 'number' && Number.isFinite(resolved.fontSize) ? resolved.fontSize : 16;
  const rootFontSize = typeof resolved.rootFontSize === 'number' && Number.isFinite(resolved.rootFontSize) ? resolved.rootFontSize : 16;
  const vp = ctx && ctx.viewport && typeof ctx.viewport === 'object' ? ctx.viewport : null;
  const cacheKey = `${text}\u0001${fontSize}\u0001${rootFontSize}\u0001${vp ? vp.width : 'x'}\u0001${vp ? vp.height : 'x'}`;
  const cached = OBJECT_POSITION_CACHE.get(cacheKey);
  if (cached !== undefined) return cached;
  const axes = computeObjectPositionAxes(text, resolved, ctx);
  if (OBJECT_POSITION_CACHE.size >= OBJECT_POSITION_CACHE_LIMIT) OBJECT_POSITION_CACHE.clear();
  OBJECT_POSITION_CACHE.set(cacheKey, axes);
  return axes;
}

function computeObjectPositionAxes(text, resolved, ctx) {
  const tokens = splitValueTokens(text.trim().toLowerCase());
  if (tokens.length === 0) return { x: unsetAxis(), y: unsetAxis() };
  if (tokens.length <= 2) {
    const canonical = parseObjectPosition(tokens.join(' '));
    if (canonical === null) {
      throw new RangeError(`style-record-v2-emit: object-position "${text}" must normalize to 2 tokens`);
    }
    const parts = splitValueTokens(canonical);
    if (parts.length !== 2) {
      throw new RangeError(`style-record-v2-emit: object-position "${text}" must normalize to 2 tokens`);
    }
    return {
      x: backgroundPositionAxis(parts[0], resolved, ctx, 'objectPosition.x'),
      y: backgroundPositionAxis(parts[1], resolved, ctx, 'objectPosition.y'),
    };
  }
  const position = positionLayerFromTokens(tokens, resolved, ctx, 'objectPosition');
  return { x: position.positionX, y: position.positionY };
}

// ---------------------------------------------------------------------------
// Layout field builder (words 0..85 inputs for encodeStyleRecordV2)
// ---------------------------------------------------------------------------

function classifyFlexBasis(flexBasis, resolved, ctx) {
  const unset = { record: undefined, kind: SIDE_V2_FLEX_BASIS_KIND.unset, value: 0, pxTerm: 0 };
  if (flexBasis === null || flexBasis === undefined) return unset;
  if (typeof flexBasis === 'number') return { ...unset, record: finiteNumber(flexBasis, 'flexBasis') };
  if (typeof flexBasis === 'string') {
    if (flexBasis === 'auto') return { ...unset, record: 'auto' };
    if (flexBasis === 'content') {
      return { record: undefined, kind: SIDE_V2_FLEX_BASIS_KIND.content, value: 0, pxTerm: 0 };
    }
    throw new RangeError(`style-record-v2-emit: flex-basis "${flexBasis}" has no rev-0 length encoding`);
  }
  if (typeof flexBasis === 'object') {
    if (flexBasis.unit === 'calc') {
      const expression = flexBasis.expression;
      if (typeof expression !== 'string') {
        throw new RangeError('style-record-v2-emit: unresolved calc() flex-basis has no rev-0 length encoding');
      }
      if (/%/.test(expression)) {
        const decomp = decomposeLinearCalcLength(expression, resolved, ctx);
        if (decomp === null) {
          throw new RangeError(`style-record-v2-emit: flex-basis non-linear percentage calc() needs a reference box (${expression})`);
        }
        if (decomp.pct !== 0 && decomp.px !== 0) {
          return {
            record: undefined,
            kind: SIDE_V2_FLEX_BASIS_KIND.linear,
            value: finiteNumber(decomp.pct, 'flexBasis.pct'),
            pxTerm: finiteNumber(decomp.px, 'flexBasis.pxTerm'),
          };
        }
        if (decomp.pct !== 0) return { ...unset, record: { value: finiteNumber(decomp.pct, 'flexBasis'), unit: '%' } };
        return { ...unset, record: finiteNumber(decomp.px, 'flexBasis') };
      }
      return { ...unset, record: resolveUnresolvedCalc(expression, resolved, ctx, 'flexBasis') };
    }
    if (flexBasis.unit === 'ch') {
      return { record: undefined, kind: SIDE_V2_FLEX_BASIS_KIND.ch, value: finiteNumber(flexBasis.value, 'flexBasis'), pxTerm: 0 };
    }
    if (flexBasis.unit === 'px') return { ...unset, record: finiteNumber(flexBasis.value, 'flexBasis') };
    if (flexBasis.unit === '%') return { ...unset, record: { value: finiteNumber(flexBasis.value, 'flexBasis'), unit: '%' } };
    if (['em', 'rem', 'vw', 'vh'].includes(flexBasis.unit)) {
      return { ...unset, record: { value: finiteNumber(flexBasis.value, 'flexBasis'), unit: flexBasis.unit } };
    }
    throw new RangeError(`style-record-v2-emit: flex-basis unit "${String(flexBasis.unit)}" has no rev-0 encoding`);
  }
  throw new TypeError('style-record-v2-emit: unsupported flexBasis value');
}

const TABLE_INTERNAL_DISPLAYS = new Set([
  'table-row-group', 'table-header-group', 'table-footer-group',
  'table-row', 'table-column-group', 'table-column', 'table-caption',
]);

/**
 * Create an empty computed-field bag: the resolver's computed style values
 * keyed by semantic field name (not by legacy 80-word slot index) plus the
 * side handles the v2 emitter consumes. Defaults mirror `createStyleRecord()`
 * (`writeStyleDefaultsToViews`) for every field the v2 builder reads, so a
 * resolver entry that leaves a property unset produces the same words as the
 * legacy v1 record path.
 *
 * Layout/paint fields hold the resolver's computed values (frozen legacy
 * enum codes for the enum fields, `{ unit, value }` for the ten length
 * fields, px numbers for margins/padding/border/radii, `{ r, g, b, a }`
 * colors). Side handles carry the resolved side channels (`computedBox`,
 * `gridStyle`, `tableStyle`, `flexBasis`, `marginAuto`, `animationStyle`,
 * `backgroundLayers`, `styleShadows`, interned `transformRecord` /
 * `gradient` / `image` / `fontFamily` entries, and the effective-derived
 * `background` / `textOverflow` / `verticalAlign` / `extrasRev2` /
 * `currentColor` strings and viewport).
 *
 * @returns {object} fresh computed-field bag
 */
export function createComputedFieldBag() {
  return {
    display: DISPLAY.BLOCK,
    position: POSITION.STATIC,
    boxSizing: BOX_SIZING.CONTENT_BOX,
    overflowX: OVERFLOW.VISIBLE,
    overflowY: OVERFLOW.VISIBLE,
    flexDirection: FLEX_DIRECTION.ROW,
    flexWrap: FLEX_WRAP.NOWRAP,
    alignItems: ALIGN.STRETCH,
    justifyContent: JUSTIFY.FLEX_START,
    textAlign: TEXT_ALIGN.LEFT,
    whiteSpace: WHITE_SPACE.NORMAL,
    textTransform: TEXT_TRANSFORM.NONE,
    visibility: VISIBILITY.VISIBLE,
    pointerEvents: POINTER_EVENTS.AUTO,
    borderStyle: BORDER_STYLE.NONE,
    lengths: {
      left: { unit: UNIT.AUTO, value: 0 },
      top: { unit: UNIT.AUTO, value: 0 },
      right: { unit: UNIT.AUTO, value: 0 },
      bottom: { unit: UNIT.AUTO, value: 0 },
      width: { unit: UNIT.AUTO, value: 0 },
      height: { unit: UNIT.AUTO, value: 0 },
      minWidth: { unit: UNIT.AUTO, value: 0 },
      maxWidth: { unit: UNIT.NONE, value: 0 },
      minHeight: { unit: UNIT.AUTO, value: 0 },
      maxHeight: { unit: UNIT.NONE, value: 0 },
    },
    marginTop: 0,
    marginRight: 0,
    marginBottom: 0,
    marginLeft: 0,
    paddingTop: 0,
    paddingRight: 0,
    paddingBottom: 0,
    paddingLeft: 0,
    borderTopWidth: 0,
    borderRightWidth: 0,
    borderBottomWidth: 0,
    borderLeftWidth: 0,
    borderTopLeftRadius: 0,
    borderTopRightRadius: 0,
    borderBottomRightRadius: 0,
    borderBottomLeftRadius: 0,
    rowGap: 0,
    columnGap: 0,
    flexGrow: 0,
    flexShrink: 1,
    fontSize: 16,
    fontSizeSlot: 16,
    lineHeight: 19.2,
    letterSpacing: 0,
    fontWeight: 400,
    opacity: 1,
    zIndex: 'auto',
    backdropBlur: 0,
    color: { r: 0, g: 0, b: 0, a: 1 },
    backgroundColor: { r: 0, g: 0, b: 0, a: 0 },
    borderColor: { r: 0, g: 0, b: 0, a: 1 },
    transformRecord: null,
    gradient: null,
    image: null,
    fontFamily: null,
    computedBox: null,
    gridStyle: null,
    tableStyle: null,
    flexBasis: null,
    marginAuto: null,
    animationStyle: null,
    backgroundLayers: null,
    styleShadows: null,
    rootFontSize: 16,
    background: null,
    textOverflow: undefined,
    verticalAlign: undefined,
    extrasRev2: null,
    currentColor: [0, 0, 0, 1],
    viewport: undefined,
  };
}

/**
 * Normalize a legacy resolved snapshot (one carrying the 80-word v1 record)
 * into the computed-field bag shape. Reads exactly the v1 slots the emitter
 * has always read; `buildStyleRecordV2FromResolved` keeps this path as the
 * legacy oracle while the resolver emits directly from its computed bag.
 */
function computedBagFromResolved(resolved) {
  const record = resolved.record;
  const bag = createComputedFieldBag();
  bag.display = readStyleU32(record, STYLE_U32.DISPLAY);
  bag.position = readStyleU32(record, STYLE_U32.POSITION);
  bag.boxSizing = readStyleU32(record, STYLE_U32.BOX_SIZING);
  bag.overflowX = readStyleU32(record, STYLE_U32.OVERFLOW_X);
  bag.overflowY = readStyleU32(record, STYLE_U32.OVERFLOW_Y);
  bag.flexDirection = readStyleU32(record, STYLE_U32.FLEX_DIR);
  bag.flexWrap = readStyleU32(record, STYLE_U32.FLEX_WRAP);
  bag.alignItems = readStyleU32(record, STYLE_U32.ALIGN_ITEMS);
  bag.justifyContent = readStyleU32(record, STYLE_U32.JUSTIFY);
  bag.textAlign = readStyleU32(record, STYLE_U32.TEXT_ALIGN);
  bag.whiteSpace = readStyleU32(record, STYLE_U32.WHITE_SPACE);
  bag.textTransform = readStyleU32(record, STYLE_U32.TEXT_TRANSFORM);
  bag.visibility = readStyleU32(record, STYLE_U32.VISIBILITY);
  bag.pointerEvents = readStyleU32(record, STYLE_U32.POINTER_EVENTS);
  bag.borderStyle = readStyleU32(record, STYLE_U32.BORDER_STYLE);
  for (const slot of LEGACY_LENGTH_SLOTS) {
    bag.lengths[slot.field] = {
      unit: readStyleU32(record, slot.unitSlot),
      value: readStyleF32(record, slot.unitSlot + 1),
    };
  }
  bag.marginTop = readStyleF32(record, STYLE_U32.MT);
  bag.marginRight = readStyleF32(record, STYLE_U32.MR);
  bag.marginBottom = readStyleF32(record, STYLE_U32.MB);
  bag.marginLeft = readStyleF32(record, STYLE_U32.ML);
  bag.paddingTop = readStyleF32(record, STYLE_U32.PT);
  bag.paddingRight = readStyleF32(record, STYLE_U32.PR);
  bag.paddingBottom = readStyleF32(record, STYLE_U32.PB);
  bag.paddingLeft = readStyleF32(record, STYLE_U32.PL);
  bag.borderTopWidth = readStyleF32(record, STYLE_U32.BT);
  bag.borderRightWidth = readStyleF32(record, STYLE_U32.BR);
  bag.borderBottomWidth = readStyleF32(record, STYLE_U32.BB);
  bag.borderLeftWidth = readStyleF32(record, STYLE_U32.BL);
  bag.borderTopLeftRadius = readStyleF32(record, STYLE_U32.RADIUS_TL);
  bag.borderTopRightRadius = readStyleF32(record, STYLE_U32.RADIUS_TR);
  bag.borderBottomRightRadius = readStyleF32(record, STYLE_U32.RADIUS_BR);
  bag.borderBottomLeftRadius = readStyleF32(record, STYLE_U32.RADIUS_BL);
  bag.rowGap = readStyleF32(record, STYLE_U32.GAP_Y);
  bag.columnGap = readStyleF32(record, STYLE_U32.GAP_X);
  bag.flexGrow = readStyleF32(record, STYLE_U32.FLEX_GROW);
  bag.flexShrink = readStyleF32(record, STYLE_U32.FLEX_SHRINK);
  bag.fontSizeSlot = readStyleF32(record, STYLE_U32.FONT_SIZE);
  bag.lineHeight = readStyleF32(record, STYLE_U32.LINE_HEIGHT);
  bag.letterSpacing = readStyleF32(record, STYLE_U32.LETTER_SPACING);
  bag.fontWeight = readStyleF32(record, STYLE_U32.FONT_WEIGHT);
  bag.opacity = readStyleF32(record, STYLE_U32.OPACITY);
  if (resolved && resolved.zIndexRaw !== undefined) {
    const zRaw = String(resolved.zIndexRaw === null ? '' : resolved.zIndexRaw).trim().toLowerCase();
    if (zRaw === '' || zRaw === 'auto' || zRaw === 'initial' || zRaw === 'unset' || zRaw === 'inherit') {
      bag.zIndex = 'auto';
    } else if (/^[+-]?\d+$/.test(zRaw)) {
      bag.zIndex = parseInt(zRaw, 10) | 0;
    } else {
      bag.zIndex = 'auto';
    }
  } else {
    const z = readStyleI32(record, STYLE_U32.Z_INDEX);
    bag.zIndex = z === 0 ? 'auto' : z;
  }
  bag.backdropBlur = readStyleF32(record, STYLE_U32.BACKDROP_BLUR);
  bag.color = {
    r: readStyleF32(record, STYLE_U32.COLOR_R),
    g: readStyleF32(record, STYLE_U32.COLOR_G),
    b: readStyleF32(record, STYLE_U32.COLOR_B),
    a: readStyleF32(record, STYLE_U32.COLOR_A),
  };
  bag.backgroundColor = {
    r: readStyleF32(record, STYLE_U32.BG_COLOR_R),
    g: readStyleF32(record, STYLE_U32.BG_COLOR_G),
    b: readStyleF32(record, STYLE_U32.BG_COLOR_B),
    a: readStyleF32(record, STYLE_U32.BG_COLOR_A),
  };
  bag.borderColor = {
    r: readStyleF32(record, STYLE_U32.BORDER_COLOR_R),
    g: readStyleF32(record, STYLE_U32.BORDER_COLOR_G),
    b: readStyleF32(record, STYLE_U32.BORDER_COLOR_B),
    a: readStyleF32(record, STYLE_U32.BORDER_COLOR_A),
  };
  bag.computedBox = resolved.computedBox === undefined ? null : resolved.computedBox;
  bag.gridStyle = resolved.gridStyle === undefined ? null : resolved.gridStyle;
  bag.tableStyle = resolved.tableStyle === undefined ? null : resolved.tableStyle;
  bag.flexBasis = resolved.flexBasis === undefined ? null : resolved.flexBasis;
  bag.marginAuto = resolved.marginAuto === undefined ? null : resolved.marginAuto;
  bag.animationStyle = resolved.animationStyle === undefined ? null : resolved.animationStyle;
  bag.backgroundLayers = resolved.backgroundLayers === undefined ? null : resolved.backgroundLayers;
  bag.styleShadows = resolved.styleShadows === undefined ? null : resolved.styleShadows;
  bag.transformRecord = resolved.transformRecord === undefined ? null : resolved.transformRecord;
  bag.gradient = resolved.gradient === undefined ? null : resolved.gradient;
  bag.image = resolved.image === undefined ? null : resolved.image;
  bag.fontFamily = resolved.fontFamily === undefined ? null : resolved.fontFamily;
  bag.fontSize = resolved.fontSize;
  bag.rootFontSize = resolved.rootFontSize;
  bag.background = resolved.background === undefined ? null : resolved.background;
  bag.textOverflow = resolved.textOverflow;
  bag.verticalAlign = resolved.verticalAlign;
  bag.extrasRev2 = resolved.extrasRev2;
  bag.currentColor = Array.isArray(resolved.currentColor) && resolved.currentColor.length === 4
    ? resolved.currentColor
    : recordCurrentColor(record);
  bag.viewport = resolved.viewport;
  return bag;
}

function bagLengthToFieldInput(length, allowAuto, label) {
  const unit = length && typeof length === 'object' ? (length.unit >>> 0) : NaN;
  const value = length && typeof length === 'object' ? Math.fround(length.value) : NaN;
  switch (unit) {
    case UNIT.PX: return finiteNumber(value, label);
    case UNIT.PCT: return { value: finiteNumber(value, label), unit: '%' };
    case UNIT.AUTO:
      if (!allowAuto) throw new RangeError(`style-record-v2-emit: ${label}: auto unit is not representable on this slot`);
      return 'auto';
    case UNIT.EM: return { value: finiteNumber(value, label), unit: 'em' };
    case UNIT.REM: return { value: finiteNumber(value, label), unit: 'rem' };
    case UNIT.VW: return { value: finiteNumber(value, label), unit: 'vw' };
    case UNIT.VH: return { value: finiteNumber(value, label), unit: 'vh' };
    case UNIT.NONE: return 'none';
    default:
      throw new RangeError(`style-record-v2-emit: ${label}: unknown legacy unit code ${unit}`);
  }
}

function buildLayoutFields(bag, ctx) {
  const fields = {};
  const u32 = (value) => value >>> 0;
  const f32 = (value) => Math.fround(value);

  const display = legacyEnumName(LEGACY_DISPLAY, u32(bag.display), 'display');
  if (!OWN.call(STYLE_V2_ENUM.display, display)) {
    // Frozen Rust display table has no table-internal keywords; like the
    // v1/air-layout degradation, emit block in the layout word. Table
    // semantics survive only through the tableStyles side row, and parity
    // manifests must read internal displays from the v1 record.
    if (!TABLE_INTERNAL_DISPLAYS.has(display)) {
      throw new RangeError(`style-record-v2-emit: display "${display}" has no StyleRecord v2 rev-0 enum code`);
    }
    fields.display = 'block';
  } else {
    fields.display = display;
  }

  const position = legacyEnumName(LEGACY_POSITION, u32(bag.position), 'position');
  fields.position = optionalEnumKeyword(STYLE_V2_ENUM.position, position, 'position');

  const boxSizing = legacyEnumName(LEGACY_BOX_SIZING, u32(bag.boxSizing), 'box-sizing');
  fields.boxSizing = optionalEnumKeyword(STYLE_V2_ENUM.boxSizing, boxSizing, 'boxSizing');

  const overflowX = legacyEnumName(LEGACY_OVERFLOW, u32(bag.overflowX), 'overflow-x');
  const overflowY = legacyEnumName(LEGACY_OVERFLOW, u32(bag.overflowY), 'overflow-y');
  fields.overflowX = optionalEnumKeyword(STYLE_V2_ENUM.overflow, overflowX, 'overflowX');
  fields.overflowY = optionalEnumKeyword(STYLE_V2_ENUM.overflow, overflowY, 'overflowY');
  if (overflowX === overflowY) fields.overflow = overflowX;

  fields.flexDirection = optionalEnumKeyword(
    STYLE_V2_ENUM.flexDirection,
    legacyEnumName(LEGACY_FLEX_DIRECTION, u32(bag.flexDirection), 'flex-direction'),
    'flexDirection',
  );
  fields.flexWrap = optionalEnumKeyword(
    STYLE_V2_ENUM.flexWrap,
    legacyEnumName(LEGACY_FLEX_WRAP, u32(bag.flexWrap), 'flex-wrap'),
    'flexWrap',
  );
  fields.alignItems = optionalEnumKeyword(
    STYLE_V2_ENUM.alignment,
    legacyEnumName(LEGACY_ALIGN, u32(bag.alignItems), 'align-items'),
    'alignItems',
  );
  fields.justifyContent = optionalEnumKeyword(
    STYLE_V2_ENUM.alignment,
    legacyEnumName(LEGACY_JUSTIFY, u32(bag.justifyContent), 'justify-content'),
    'justifyContent',
  );

  const gridStyle = bag.gridStyle;
  if (gridStyle) {
    fields.alignSelf = optionalEnumKeyword(STYLE_V2_ENUM.alignment, String(gridStyle.alignSelf).toLowerCase(), 'alignSelf');
    fields.justifyItems = optionalEnumKeyword(STYLE_V2_ENUM.alignment, String(gridStyle.justifyItems).toLowerCase(), 'justifyItems');
    fields.justifySelf = optionalEnumKeyword(STYLE_V2_ENUM.alignment, String(gridStyle.justifySelf).toLowerCase(), 'justifySelf');
  }

  const textAlign = legacyEnumName(LEGACY_TEXT_ALIGN, u32(bag.textAlign), 'text-align');
  fields.textAlign = optionalEnumKeyword(STYLE_V2_ENUM.textAlign, textAlign, 'textAlign');

  const legacyWhiteSpace = legacyEnumName(LEGACY_WHITE_SPACE, u32(bag.whiteSpace), 'white-space');
  const computedWhiteSpace = bag.computedBox
    && bag.computedBox.relevant !== false
    && typeof bag.computedBox.whiteSpace === 'string'
    ? bag.computedBox.whiteSpace
    : legacyWhiteSpace;
  fields.whiteSpace = optionalEnumKeyword(STYLE_V2_ENUM.whiteSpace, computedWhiteSpace, 'whiteSpace');

  for (const slot of LEGACY_LENGTH_SLOTS) {
    fields[slot.field] = bagLengthToFieldInput(bag.lengths[slot.field], slot.allowAuto, slot.field);
  }

  const marginAuto = bag.marginAuto || NO_MARGIN_AUTO;
  for (const margin of MARGIN_SLOTS) {
    if (marginAuto[margin.side]) fields[margin.field] = 'auto';
    else fields[margin.field] = finiteNumber(f32(bag[margin.field]), margin.field);
  }
  fields.paddingTop = finiteNumber(f32(bag.paddingTop), 'paddingTop');
  fields.paddingRight = finiteNumber(f32(bag.paddingRight), 'paddingRight');
  fields.paddingBottom = finiteNumber(f32(bag.paddingBottom), 'paddingBottom');
  fields.paddingLeft = finiteNumber(f32(bag.paddingLeft), 'paddingLeft');
  fields.borderTopWidth = finiteNumber(f32(bag.borderTopWidth), 'borderTopWidth');
  fields.borderRightWidth = finiteNumber(f32(bag.borderRightWidth), 'borderRightWidth');
  fields.borderBottomWidth = finiteNumber(f32(bag.borderBottomWidth), 'borderBottomWidth');
  fields.borderLeftWidth = finiteNumber(f32(bag.borderLeftWidth), 'borderLeftWidth');

  fields.rowGap = finiteNumber(f32(bag.rowGap), 'rowGap');
  fields.columnGap = finiteNumber(f32(bag.columnGap), 'columnGap');
  fields.flexGrow = finiteNumber(f32(bag.flexGrow), 'flexGrow');
  fields.flexShrink = finiteNumber(f32(bag.flexShrink), 'flexShrink');
  fields.fontSize = finiteNumber(f32(bag.fontSizeSlot), 'fontSize');
  fields.lineHeight = { unit: 'px', value: finiteNumber(f32(bag.lineHeight), 'lineHeight') };
  fields.opacity = finiteNumber(f32(bag.opacity), 'opacity');
  fields.zIndex = bag.zIndex === 'auto' ? 'auto' : (bag.zIndex | 0);

  const flexBasisClass = classifyFlexBasis(bag.flexBasis, bag, ctx);
  if (flexBasisClass.record !== undefined) fields.flexBasis = flexBasisClass.record;

  return { fields, computedWhiteSpace, flexBasisInfo: flexBasisClass, displayKeyword: display };
}

// ---------------------------------------------------------------------------
// buildStyleRecordV2FromComputed / buildStyleRecordV2FromResolved
// ---------------------------------------------------------------------------

/**
 * Build one StyleRecord v2 (Uint32Array(128)) + typed side-table rows
 * directly from a computed-field bag (`createComputedFieldBag()`): the
 * resolver's computed layout/paint values keyed by semantic field name plus
 * the resolved side handles. No legacy 80-word record is read — every word
 * and side row derives from the bag, and the resolver emits its cached
 * per-entry v2 row through this path.
 *
 * Emitted records are schema rev 1 (word 0 = STYLE_RECORD_V2_SCHEMA_REV_V1):
 * words 120..125 derive from the bag values as described in the module
 * header (displayOverride from the legacy display keyword, textOverflow /
 * verticalAlign from the raw effective strings, transformPctFlags from the
 * transforms row, fontChainId placeholder 0); rev 2 / rev 3 extras flip word
 * 0 and words 126/127 when the bag carries non-default extras. Every emitted
 * record is validated with `decodeStyleRecordV2Strict` (M136) before
 * returning; a record the contract rejects throws RangeError instead of
 * being emitted (the resolver records it on `styleRecordV2Error`).
 *
 * @param {object} bag computed-field bag from createComputedFieldBag()
 * @param {object} [context] from createStyleRecordV2EmitContext()
 * @returns {Uint32Array} 128-word StyleRecord v2 (shared context tables mutated)
 */
export function buildStyleRecordV2FromComputed(bag, context) {
  if (!bag || typeof bag !== 'object') {
    throw new TypeError('buildStyleRecordV2FromComputed: computed field bag must be an object');
  }
  const ctx = context || createStyleRecordV2EmitContext({ viewport: bag.viewport });
  if (!ctx.tables || typeof ctx.tables !== 'object') {
    throw new TypeError('buildStyleRecordV2FromComputed: context.tables must be a side-tables container');
  }
  const tables = ctx.tables;
  const state = tablesState(tables);
  const computedBox = bag.computedBox === undefined ? null : bag.computedBox;
  const boxPresent = computedBox !== null && computedBox.relevant !== false;
  const refs = {};

  const { fields, computedWhiteSpace, flexBasisInfo, displayKeyword } = buildLayoutFields(bag, ctx);

  // gradients: record-level GRAD_REF handle (word 108) — also interned by bgLayers.
  if (bag.gradient !== null && bag.gradient !== undefined) {
    const row = gradientRowFromParsed(bag.gradient, bag, ctx);
    refs.gradients = internSideRow(tables, 'gradients', row);
  }

  // shadows: single-target rows, or one combined row when both are present.
  const styleShadows = bag.styleShadows || null;
  const boxShadow = styleShadows && Array.isArray(styleShadows.boxShadow) ? styleShadows.boxShadow : [];
  const textShadow = styleShadows && Array.isArray(styleShadows.textShadow) ? styleShadows.textShadow : [];
  if (boxShadow.length > 0 && textShadow.length > 0) {
    refs.shadows = internSideRow(tables, 'shadows', combinedShadowsRow(boxShadow, textShadow));
  } else if (boxShadow.length > 0) {
    refs.shadows = internSideRow(tables, 'shadows', shadowsRowFromLayers(SIDE_V2_SHADOW_TARGET.box, boxShadow, 'boxShadow'));
  } else if (textShadow.length > 0) {
    refs.shadows = internSideRow(tables, 'shadows', shadowsRowFromLayers(SIDE_V2_SHADOW_TARGET.text, textShadow, 'textShadow'));
  }

  // transforms (word 110)
  const transformRow = transformRowFromResolved(bag, computedBox, ctx);
  if (transformRow !== null) refs.transforms = internSideRow(tables, 'transforms', transformRow);
  const transformPctFlags = transformRow !== null ? rev1TransformPctFlagsFromRow(transformRow) : 0;

  // clipShapes (word 111)
  if (boxPresent && computedBox.clipPath !== null && computedBox.clipPath !== undefined) {
    const clipRow = clipShapeRowFromPath(computedBox.clipPath, bag, ctx);
    refs.clipShapes = internSideRow(tables, 'clipShapes', clipRow);
  }

  // filters / backdropFilters (words 112, 113)
  if (boxPresent && Array.isArray(computedBox.filter) && computedBox.filter.length > 0) {
    const row = filterRowFromChain(computedBox.filter, state, 'filter');
    refs.filters = internSideRow(tables, 'filters', row);
  }
  if (boxPresent && Array.isArray(computedBox.backdropFilter) && computedBox.backdropFilter.length > 0) {
    const row = filterRowFromChain(computedBox.backdropFilter, state, 'backdropFilter');
    refs.backdropFilters = internSideRow(tables, 'backdropFilters', row);
  }

  // images (word 119): paint-relevant row only — a real single image resource
  // url, a non-default object-fit (not `fill`) or a non-default object-position
  // (not `50% 50%` / center). Boxes made relevant by shadows / transforms /
  // clip-path / filters / text extras / animation keep word 119 == 0 and
  // intern no images row; the render-plan kernel maps a non-zero word 119 to
  // FEATURE_IMAGES (12) and fails closed. Per-url layer rows for
  // background-image url layers are interned by buildBackgroundLayersRow below.
  const layers = Array.isArray(bag.backgroundLayers) && bag.backgroundLayers.length > 0
    ? bag.backgroundLayers
    : null;
  const layerImageIds = layers ? new Array(layers.length).fill(0) : [];
  const singleUrl = typeof bag.image === 'string' && bag.image !== '' ? bag.image : null;
  let imagesWordId = 0;
  if (boxPresent || singleUrl !== null) {
    const fitCode = boxPresent ? objectFitCode(computedBox.objectFit) : SIDE_V2_OBJECT_FIT.unset;
    const pos = boxPresent ? objectPositionAxes(computedBox.objectPosition, bag, ctx) : { x: unsetAxis(), y: unsetAxis() };
    const fitNonDefault = boxPresent && computedBox.objectFit !== 'fill';
    const positionNonDefault = boxPresent
      && !(isDefaultObjectPositionAxis(pos.x) && isDefaultObjectPositionAxis(pos.y));
    if (singleUrl !== null || fitNonDefault || positionNonDefault) {
      const row = {
        resourceId: singleUrl !== null ? internId(state.resources, singleUrl, 'image') : 0,
        intrinsicWidth: 0,
        intrinsicHeight: 0,
        objectFit: fitCode,
        objectPositionX: pos.x,
        objectPositionY: pos.y,
      };
      imagesWordId = internSideRow(tables, 'images', row);
      if (singleUrl !== null && layers) {
        for (let i = 0; i < layers.length; i += 1) {
          if (layers[i] && layers[i].type === 'url' && layers[i].url === singleUrl) layerImageIds[i] = imagesWordId;
        }
      }
    }
  }

  // backgroundLayers (word 114) — may intern gradients/images rows.
  if (layers) {
    const { rowId } = buildBackgroundLayersRow(bag, layers, state, tables, layerImageIds, ctx);
    if (rowId !== 0) refs.backgroundLayers = rowId;
  }
  if (imagesWordId !== 0) refs.images = imagesWordId;

  // gridTracks (word 115)
  const gridRow = gridTracksRowFromStyle(bag.gridStyle, bag, ctx, state);
  if (gridRow !== null) refs.gridTracks = internSideRow(tables, 'gridTracks', gridRow);

  // animations (word 116)
  const animRow = animationsRowFromStyle(bag.animationStyle, state);
  if (animRow !== null) refs.animations = internSideRow(tables, 'animations', animRow);

  // textExtras (word 117); flex-basis overflow kinds ride this row.
  const textRow = textExtrasRowFromResolved(bag, state, computedWhiteSpace, flexBasisInfo);
  if (textRow !== null) refs.textExtras = internSideRow(tables, 'textExtras', textRow);

  // tableStyles (word 118)
  const tableRow = tableStylesRowFromStyle(bag.tableStyle, bag, ctx);
  if (tableRow !== null) refs.tableStyles = internSideRow(tables, 'tableStyles', tableRow);

  const words = buildStyleRecordV2WithSideRefs(fields, refs);

  // Paint/font f32 payload words (Rust typed_style_v2 words 89..106). Values
  // pass through Math.fround first so a raw computed double lands on the same
  // IEEE-754 f32 bit pattern the legacy 80-word record held.
  const paintF32 = (word, value, label) => {
    words[word] = f32Bits(Math.fround(value), label);
  };
  paintF32(STYLE_V2_PAINT_WORD.BACKGROUND_COLOR_R, bag.backgroundColor.r, 'background-color.r');
  paintF32(STYLE_V2_PAINT_WORD.BACKGROUND_COLOR_G, bag.backgroundColor.g, 'background-color.g');
  paintF32(STYLE_V2_PAINT_WORD.BACKGROUND_COLOR_B, bag.backgroundColor.b, 'background-color.b');
  paintF32(STYLE_V2_PAINT_WORD.BACKGROUND_COLOR_A, bag.backgroundColor.a, 'background-color.a');
  paintF32(STYLE_V2_PAINT_WORD.COLOR_R, bag.color.r, 'color.r');
  paintF32(STYLE_V2_PAINT_WORD.COLOR_G, bag.color.g, 'color.g');
  paintF32(STYLE_V2_PAINT_WORD.COLOR_B, bag.color.b, 'color.b');
  paintF32(STYLE_V2_PAINT_WORD.COLOR_A, bag.color.a, 'color.a');
  paintF32(STYLE_V2_PAINT_WORD.BORDER_COLOR_R, bag.borderColor.r, 'border-color.r');
  paintF32(STYLE_V2_PAINT_WORD.BORDER_COLOR_G, bag.borderColor.g, 'border-color.g');
  paintF32(STYLE_V2_PAINT_WORD.BORDER_COLOR_B, bag.borderColor.b, 'border-color.b');
  paintF32(STYLE_V2_PAINT_WORD.BORDER_COLOR_A, bag.borderColor.a, 'border-color.a');
  paintF32(STYLE_V2_PAINT_WORD.BORDER_RADIUS_TOP_LEFT, bag.borderTopLeftRadius, 'border-top-left-radius');
  paintF32(STYLE_V2_PAINT_WORD.BORDER_RADIUS_TOP_RIGHT, bag.borderTopRightRadius, 'border-top-right-radius');
  paintF32(STYLE_V2_PAINT_WORD.BORDER_RADIUS_BOTTOM_RIGHT, bag.borderBottomRightRadius, 'border-bottom-right-radius');
  paintF32(STYLE_V2_PAINT_WORD.BORDER_RADIUS_BOTTOM_LEFT, bag.borderBottomLeftRadius, 'border-bottom-left-radius');
  paintF32(STYLE_V2_PAINT_WORD.LETTER_SPACING, bag.letterSpacing, 'letter-spacing');
  paintF32(STYLE_V2_PAINT_WORD.FONT_WEIGHT, bag.fontWeight, 'font-weight');
  // Paint/font enum words 86..88, 107: typed_style_v2 declares them as enum
  // words without a keyword table, so they carry the frozen legacy enum code
  // (style-contract.mjs BORDER_STYLE / VISIBILITY / POINTER_EVENTS /
  // TEXT_TRANSFORM) verbatim, keeping v1/v2 parity exact.
  words[STYLE_V2_PAINT_WORD.BORDER_STYLE] = bag.borderStyle >>> 0;
  words[STYLE_V2_PAINT_WORD.VISIBILITY] = bag.visibility >>> 0;
  words[STYLE_V2_PAINT_WORD.POINTER_EVENTS] = bag.pointerEvents >>> 0;
  words[STYLE_V2_PAINT_WORD.TEXT_TRANSFORM] = bag.textTransform >>> 0;

  // Schema rev 2 (M369 W3.5 S4b) extras-only slots: words 126/127 carry the
  // packed extras payload only when `bag.extrasRev2` yields a non-zero
  // slot; otherwise the record stays byte-identical schema rev 1.
  const extrasRev2 = bag.extrasRev2 !== null && typeof bag.extrasRev2 === 'object'
    && !Array.isArray(bag.extrasRev2)
    ? bag.extrasRev2
    : null;
  let rev2TextGradientRef = 0;
  if (extrasRev2 !== null) {
    const rawTextGradient = rev2TrimToken(extrasRev2.textGradient);
    if (rawTextGradient !== null && rawTextGradient !== 'none') {
      const currentColor = Array.isArray(bag.currentColor) && bag.currentColor.length === 4
        ? bag.currentColor
        : [
          Math.fround(bag.color.r),
          Math.fround(bag.color.g),
          Math.fround(bag.color.b),
          Math.fround(bag.color.a),
        ];
      const parsed = parseGradient(String(extrasRev2.textGradient), { currentColor });
      if (parsed !== null && Array.isArray(parsed.stops) && parsed.stops.length > 0) {
        const row = gradientRowFromParsed(parsed, bag, ctx);
        rev2TextGradientRef = internSideRow(tables, 'gradients', row);
      }
    }
  }
  const rev2Pack = packStyleRecordV2Rev2Extras(extrasRev2, rev2TextGradientRef);
  const useRev3 = (rev2Pack.flags & STYLE_V2_REV3_FLAG.BACKGROUND_CLIP_TEXT_BIT) !== 0;
  const useRev2 = useRev3 || rev2Pack.flags !== 0 || rev2Pack.textGradientRef !== 0;

  // Schema rev 1 (M112/M136/M141) extension words 120..125; words 1..119 above
  // keep the exact rev0 semantics. Rev2 reuses the exact rev1 payload in
  // words 120..125 and adds words 126/127. Rev3 (M441) reuses the rev2 payload
  // and adds word 126 bit 20 (`background-clip: text`).
  const verticalAlign = rev1VerticalAlignPayload(bag.verticalAlign);
  words[STYLE_V2_WORD.SCHEMA_REV] = useRev3
    ? STYLE_RECORD_V2_SCHEMA_REV_V3
    : (useRev2 ? STYLE_RECORD_V2_SCHEMA_REV_V2 : STYLE_RECORD_V2_SCHEMA_REV_V1);
  words[STYLE_V2_REV1_WORD.DISPLAY_OVERRIDE] = rev1DisplayOverrideCode(displayKeyword);
  words[STYLE_V2_REV1_WORD.TEXT_OVERFLOW] = rev1TextOverflowCode(bag.textOverflow);
  words[STYLE_V2_REV1_WORD.VERTICAL_ALIGN_UNIT] = verticalAlign.unit;
  words[STYLE_V2_REV1_WORD.VERTICAL_ALIGN_VALUE] = verticalAlign.valueBits;
  // Placeholder until the font chain registry comes online (M112).
  words[STYLE_V2_REV1_WORD.FONT_CHAIN_ID] = 0;
  words[STYLE_V2_REV1_WORD.TRANSFORM_PCT_FLAGS] = transformPctFlags;
  if (useRev2) {
    words[STYLE_V2_REV2_WORD.EXTRAS_FLAGS] = rev2Pack.flags;
    words[STYLE_V2_REV2_WORD.EXTRAS_REF] = rev2Pack.textGradientRef;
  }
  // Release fail-closed self-check mirroring the M141 Rust style kernel emit:
  // a record the M136 rev1 / M369 rev2 grammar rejects throws instead of
  // being emitted.
  const gradientRegistrySize = Array.isArray(tables.gradients) ? tables.gradients.length : 0;
  decodeStyleRecordV2Strict(words, {
    expectedTransformPctFlags: transformPctFlags,
    gradientRegistrySize,
  });

  return words;
}

/**
 * Build one StyleRecord v2 (Uint32Array(128)) + typed side-table rows from a
 * resolver resolved snapshot carrying the legacy 80-word record.
 *
 * `resolved` shape (all values are the resolver's existing public/getter
 * output; no strings are copied into the record):
 *   {
 *     record,            // legacy 80-word StyleRecord view (f32/u32/i32)
 *     computedBox,       // resolver computed box side channel (M240) | null
 *     gridStyle,         // getGridStyle(node) | null
 *     tableStyle,        // getTableStyle(node) | null
 *     flexBasis,         // getFlexBasis(node) | null
 *     marginAuto,        // getMarginAuto(node) | null
 *     animationStyle,    // getAnimationStyle(node) | null ({ animations, transitions })
 *     backgroundLayers,  // getBackgroundLayers(node) | null (parsed layer array)
 *     styleShadows,      // getStyleShadows(node) | null ({ boxShadow, textShadow, shadowRef })
 *     transformRecord,   // resolver transform side-table record | null (TRANSFORM_REF handle)
 *     gradient,          // resolver gradient side-table record | null (GRAD_REF handle)
 *     image,             // resolver image url | null (BG_IMAGE_RES_ID handle)
 *     fontFamily,        // resolver font-family string | null (FONT_FAMILY_STR_ID handle)
 *     fontSize,          // computed font size px (calc context)
 *     rootFontSize,      // root font size px (calc context)
 *     background,        // optional { size, position, repeat, clip, origin, attachment } raw effective strings
 *     textOverflow,      // optional raw effective `text-overflow` string (rev1 word 121)
 *     verticalAlign,     // optional raw effective `vertical-align` string (rev1 words 122/123)
 *   }
 *
 * This is the legacy oracle path: it normalizes the 80-word record into the
 * computed-field bag (`computedBagFromResolved`) and delegates to
 * `buildStyleRecordV2FromComputed`, so both paths emit byte-identical rows.
 *
 * @param {object} resolved resolved snapshot
 * @param {object} [context] from createStyleRecordV2EmitContext()
 * @returns {Uint32Array} 128-word StyleRecord v2 (shared context tables mutated)
 */
export function buildStyleRecordV2FromResolved(resolved, context) {
  if (!resolved || typeof resolved !== 'object') {
    throw new TypeError('buildStyleRecordV2FromResolved: resolved snapshot must be an object');
  }
  if (!resolved.record || typeof resolved.record !== 'object') {
    throw new TypeError('buildStyleRecordV2FromResolved: resolved.record must be a StyleRecord');
  }
  const ctx = context || createStyleRecordV2EmitContext({ viewport: resolved.viewport });
  if (!ctx.tables || typeof ctx.tables !== 'object') {
    throw new TypeError('buildStyleRecordV2FromResolved: context.tables must be a side-tables container');
  }
  return buildStyleRecordV2FromComputed(computedBagFromResolved(resolved), ctx);
}

// ---------------------------------------------------------------------------
// Resolver bridge
// ---------------------------------------------------------------------------

function resolveOptionsFrom(options) {
  const out = {};
  for (const key of ['viewport', 'env', 'media', 'pseudoStates']) {
    if (options[key] !== undefined) out[key] = options[key];
  }
  return out;
}

function topmostNode(node) {
  let root = node;
  const seen = new Set();
  while (root && typeof root === 'object' && root.parentNode && !seen.has(root)) {
    seen.add(root);
    root = root.parentNode;
  }
  return root;
}

/**
 * Emit a StyleRecord v2 for a resolved node by reading the resolver's public
 * getters (the same calls downstream layout/render make today) plus the
 * resolver's interned side-table entries.
 *
 * options: `{ viewport, env, media, pseudoStates, pseudoElement?, context?,
 * tables?, resolved? }`. Passing `context` from
 * `createStyleRecordV2EmitContext()` shares side tables across nodes (row
 * dedup + stable ids); without it a fresh context is created and only the
 * returned 128-word record is meaningful.
 *
 * @param {object} resolver StyleResolver instance
 * @param {object} node element node
 * @param {object} [options]
 * @returns {Uint32Array|null} 128-word record or null when the node is not resolved
 */
export function emitStyleRecordV2ForNode(resolver, node, options = {}) {
  if (!resolver || typeof resolver !== 'object') {
    throw new TypeError('emitStyleRecordV2ForNode: resolver must be a StyleResolver');
  }
  if (!node || typeof node !== 'object') return null;
  const opts = options && typeof options === 'object' ? options : {};
  const pseudoElement = opts.pseudoElement;
  const resolveOptions = resolveOptionsFrom(opts);
  const root = topmostNode(node);
  const tree = resolver.resolveTree(root, resolveOptions);
  const sideTables = tree && tree.sideTables ? tree.sideTables : null;
  const record = pseudoElement
    ? resolver.resolvePseudo(node, pseudoElement, resolveOptions)
    : (tree && tree.styles ? tree.styles.get(node) : null);
  if (!record) return null;
  const entry = typeof resolver._lookupSideEntry === 'function'
    ? resolver._lookupSideEntry(node, pseudoElement)
    : null;
  const transformHandle = readStyleU32(record, STYLE_U32.TRANSFORM_REF);
  const gradientHandle = readStyleU32(record, STYLE_U32.GRAD_REF);
  const imageHandle = readStyleU32(record, STYLE_U32.BG_IMAGE_RES_ID);
  const fontHandle = readStyleU32(record, STYLE_U32.FONT_FAMILY_STR_ID);
  const effective = entry && entry.effective && typeof entry.effective.get === 'function'
    ? entry.effective
    : null;
  const background = effective
    ? {
      size: effective.get('background-size') ?? null,
      position: effective.get('background-position') ?? null,
      repeat: effective.get('background-repeat') ?? null,
      clip: effective.get('background-clip') ?? null,
      origin: effective.get('background-origin') ?? null,
      attachment: effective.get('background-attachment') ?? null,
    }
    : null;
  const resolved = {
    record,
    computedBox: entry ? entry.computedBox : null,
    gridStyle: resolver.getGridStyle(node, pseudoElement),
    tableStyle: resolver.getTableStyle(node, pseudoElement),
    flexBasis: resolver.getFlexBasis(node, pseudoElement),
    marginAuto: resolver.getMarginAuto(node, pseudoElement),
    animationStyle: resolver.getAnimationStyle(node, pseudoElement),
    backgroundLayers: resolver.getBackgroundLayers(node, pseudoElement),
    styleShadows: resolver.getStyleShadows(node, pseudoElement),
    transformRecord: transformHandle !== AUX_NONE && sideTables && Array.isArray(sideTables.transforms)
      ? (sideTables.transforms[transformHandle] ?? null)
      : null,
    gradient: gradientHandle !== AUX_NONE && sideTables && Array.isArray(sideTables.gradients)
      ? (sideTables.gradients[gradientHandle] ?? null)
      : null,
    image: imageHandle !== AUX_NONE && sideTables && Array.isArray(sideTables.images)
      ? (sideTables.images[imageHandle] ?? null)
      : null,
    fontFamily: fontHandle !== AUX_NONE && sideTables && Array.isArray(sideTables.fontFamilies)
      ? (sideTables.fontFamilies[fontHandle] ?? null)
      : null,
    fontSize: entry ? entry.fontSize : undefined,
    rootFontSize: entry ? entry.rootFontSizeForChildren : undefined,
    background,
    textOverflow: effective ? effective.get('text-overflow') : undefined,
    verticalAlign: effective ? effective.get('vertical-align') : undefined,
    zIndexRaw: effective ? effective.get('z-index') : undefined,
    extrasRev2: extrasRev2FromEffective(effective, pseudoElement === '::selection'),
    currentColor: recordCurrentColor(record),
    viewport: opts.viewport,
  };
  const context = opts.context || createStyleRecordV2EmitContext({
    tables: opts.tables,
    viewport: opts.viewport,
  });
  return buildStyleRecordV2FromResolved(resolved, context);
}

// ---------------------------------------------------------------------------
// Decode-back view (string-free)
// ---------------------------------------------------------------------------

const DECODE_LENGTH_FIELDS = Object.freeze({
  width: 'WIDTH',
  height: 'HEIGHT',
  minWidth: 'MIN_WIDTH',
  maxWidth: 'MAX_WIDTH',
  minHeight: 'MIN_HEIGHT',
  maxHeight: 'MAX_HEIGHT',
  marginTop: 'MARGIN_TOP',
  marginRight: 'MARGIN_RIGHT',
  marginBottom: 'MARGIN_BOTTOM',
  marginLeft: 'MARGIN_LEFT',
  paddingTop: 'PADDING_TOP',
  paddingRight: 'PADDING_RIGHT',
  paddingBottom: 'PADDING_BOTTOM',
  paddingLeft: 'PADDING_LEFT',
  borderTopWidth: 'BORDER_TOP_WIDTH',
  borderRightWidth: 'BORDER_RIGHT_WIDTH',
  borderBottomWidth: 'BORDER_BOTTOM_WIDTH',
  borderLeftWidth: 'BORDER_LEFT_WIDTH',
  top: 'TOP',
  right: 'RIGHT',
  bottom: 'BOTTOM',
  left: 'LEFT',
  rowGap: 'ROW_GAP',
  columnGap: 'COLUMN_GAP',
  gap: 'GAP',
  flexBasis: 'FLEX_BASIS',
});

const DECODE_ENUM_FIELDS = Object.freeze({
  display: 'DISPLAY',
  position: 'POSITION',
  boxSizing: 'BOX_SIZING',
  overflow: 'OVERFLOW',
  overflowX: 'OVERFLOW_X',
  overflowY: 'OVERFLOW_Y',
  flexDirection: 'FLEX_DIRECTION',
  flexWrap: 'FLEX_WRAP',
  justifyContent: 'JUSTIFY_CONTENT',
  alignItems: 'ALIGN_ITEMS',
  alignSelf: 'ALIGN_SELF',
  alignContent: 'ALIGN_CONTENT',
  justifyItems: 'JUSTIFY_ITEMS',
  justifySelf: 'JUSTIFY_SELF',
  textAlign: 'TEXT_ALIGN',
  whiteSpace: 'WHITE_SPACE',
  verticalAlign: 'VERTICAL_ALIGN',
});

const DECODE_SCALAR_FIELDS = Object.freeze({
  flexGrow: 'FLEX_GROW',
  flexShrink: 'FLEX_SHRINK',
  fontSize: 'FONT_SIZE',
  opacity: 'OPACITY',
});

function objectFromEntries(entries) {
  const out = {};
  for (const [key, value] of entries) {
    Object.defineProperty(out, key, {
      value,
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return out;
}

const SIDE_KIND_BY_WORD = Object.freeze(
  objectFromEntries(SIDE_TABLE_KIND.map((kind, index) => [SIDE_TABLE_REF_WORD[kind], kind])),
);

const DECODE_SIDE_FIELDS = Object.freeze({
  gradients: 'gradient',
  shadows: 'shadow',
  transforms: 'transform',
  clipShapes: 'clipShape',
  filters: 'filter',
  backdropFilters: 'backdropFilter',
  backgroundLayers: 'backgroundLayers',
  gridTracks: 'gridTracks',
  animations: 'animations',
  textExtras: 'textExtras',
  tableStyles: 'tableStyles',
  images: 'images',
});

/**
 * Decode one 128-word StyleRecord v2 plus decoded side tables into a
 * comparable, purely numeric/boolean JS view. The view contains ZERO string
 * values: enum words come back as their numeric codes, lengths as `{ unit,
 * value }` (unit = `STYLE_V2_UNIT` code, value = f32 read back from bits), and
 * side-table references resolve to the decoded row objects (or null when the
 * ref word is 0). A missing side table yields null rows.
 *
 * @param {Uint32Array} words 128-word StyleRecord v2
 * @param {object} [sideTablesDecoded] container from decodeSideTablesV2 / createSideTables
 * @returns {object} string-free field view
 */
export function decodeStyleRecordV2Fields(words, sideTablesDecoded) {
  if (!(words instanceof Uint32Array) || words.length < 128) {
    throw new TypeError('decodeStyleRecordV2Fields: words must be a Uint32Array of at least 128 words');
  }
  const w = (name) => words[STYLE_V2_WORD[name]];
  const f = (word) => f32FromBits(words[word]);

  const lengths = {};
  for (const [field, prefix] of Object.entries(DECODE_LENGTH_FIELDS)) {
    lengths[field] = {
      unit: words[STYLE_V2_WORD[`${prefix}_UNIT`]],
      value: f(STYLE_V2_WORD[`${prefix}_VALUE`]),
    };
  }
  const enums = {};
  for (const [field, wordName] of Object.entries(DECODE_ENUM_FIELDS)) {
    enums[field] = w(wordName);
  }
  const scalars = {};
  for (const [field, prefix] of Object.entries(DECODE_SCALAR_FIELDS)) {
    scalars[field] = {
      kind: words[STYLE_V2_WORD[`${prefix}_KIND`]],
      value: f(STYLE_V2_WORD[`${prefix}_VALUE`]),
    };
  }
  const order = {
    kind: words[STYLE_V2_WORD.ORDER_KIND],
    value: (words[STYLE_V2_WORD.ORDER_VALUE] | 0),
  };
  const aspectRatio = {
    kind: words[STYLE_V2_WORD.ASPECT_RATIO_KIND],
    value: f(STYLE_V2_WORD.ASPECT_RATIO_VALUE),
  };
  const lineHeight = {
    kind: words[STYLE_V2_WORD.LINE_HEIGHT_KIND],
    value: f(STYLE_V2_WORD.LINE_HEIGHT_VALUE),
  };
  const zIndex = {
    kind: words[STYLE_V2_WORD.Z_INDEX_KIND],
    value: (words[STYLE_V2_WORD.Z_INDEX_VALUE] | 0),
  };

  const paint = {
    background: [f(89), f(90), f(91), f(92)],
    color: [f(93), f(94), f(95), f(96)],
    borderColor: [f(97), f(98), f(99), f(100)],
    radiusTL: f(101),
    radiusTR: f(102),
    radiusBR: f(103),
    radiusBL: f(104),
    letterSpacing: f(105),
    fontWeight: f(106),
    borderStyleCode: words[STYLE_V2_PAINT_WORD.BORDER_STYLE],
    visibilityCode: words[STYLE_V2_PAINT_WORD.VISIBILITY],
    pointerEventsCode: words[STYLE_V2_PAINT_WORD.POINTER_EVENTS],
    textTransformCode: words[STYLE_V2_PAINT_WORD.TEXT_TRANSFORM],
  };

  const sideRefs = {};
  const side = {};
  for (let word = 108; word <= 119; word += 1) {
    const kind = SIDE_KIND_BY_WORD[word];
    const id = words[word] >>> 0;
    sideRefs[kind] = id;
    let row = null;
    if (id !== 0 && sideTablesDecoded && typeof sideTablesDecoded === 'object') {
      const table = sideTablesDecoded[kind];
      if (Array.isArray(table) && id <= table.length) row = table[id - 1];
    }
    side[DECODE_SIDE_FIELDS[kind]] = row;
  }

  return {
    schemaRev: words[STYLE_V2_WORD.SCHEMA_REV],
    lengths,
    enums,
    scalars,
    order,
    aspectRatio,
    lineHeight,
    zIndex,
    paint,
    sideRefs,
    side,
    reservedZero: STYLE_V2_RESERVED_WORDS.map((word) => words[word]),
  };
}

