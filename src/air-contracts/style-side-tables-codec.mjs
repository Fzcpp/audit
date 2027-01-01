/**
 * StyleRecord v2 typed side-table binary codec (ASV2). Kept in its own
 * module so the runtime resolver/emitter never pulls the encoder/decoder
 * into the wx engine bundle; the runtime core lives in
 * style-side-tables-core.mjs and strict validation plus addSideRow live
 * in style-side-tables-validate.mjs.
 *
 * Binary format (little-endian, 4-byte aligned): word 0 magic ASV2,
 * word 1 version, word 2 table count, then per table a u32 row count
 * followed by each row encoded field-by-field. The decoder validates
 * every count against the remaining stream before allocating, rejects
 * non-finite f32 payloads, unknown enum codes, invalid row semantics
 * and trailing data.
 *
 * M224 layout note: gridTracks rows always carry the extension fields
 * (autoFlow, columnStart/columnEnd/rowStart/rowEnd GridLines, flags,
 * autoColumns, autoRows) after the base fields while the version word
 * stays 2; pre-M224 v2 streams with gridTracks rows fail closed (no
 * compatibility reader is kept).
 *
 * Pure JS leaf for browser and WeChat mini-game bundles: zero host
 * imports, zero DOM dependency, zero host encoding globals.
 */

import {
  SIDE_TABLES_V2_MAGIC_WORD,
  SIDE_TABLES_V2_MAX_CHILDREN,
  SIDE_TABLES_V2_MAX_ROWS_PER_TABLE,
  SIDE_TABLES_V2_MAX_TRACK_DEPTH,
  SIDE_TABLES_V2_VERSION,
  SIDE_TABLE_KIND,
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
  SIDE_V2_GRID_AUTO_FLOW,
  SIDE_V2_GRID_FLAG,
  SIDE_V2_GRID_LINE_KIND,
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
  SIDE_V2_FLEX_BASIS_KIND,
} from './style-side-tables-core.mjs';
import {
  cloneSideRow,
  createSideTables,
} from './style-side-tables-core.mjs';
import {
  collectSideTablesErrors,
  validateSideRow,
} from './style-side-tables-validate.mjs';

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
  if (Array.isArray(value)) return 'array';
  return 'object';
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

function isRangeErrorText(text) {
  if (/unknown side table kind|must be a plain|must be an array|is not a declared field|could not be read|could not be inspected|got (null|undefined|true|false|object|array|symbol|function|"[^"]*")/.test(text)) {
    return false;
  }
  return /must be|exactly|at least|exceeding|non-negative|non-decreasing|in \[0, 1\]|unknown|conflicting|cannot|must not|must contain|must carry|must hold|must name|unset|cyclic|exceeds/.test(text);
}

/** Canonical row encoding key + byte helpers (shared by encode/canonicalize). */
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
  words.push(f32Word(len.pxTerm === undefined ? 0 : len.pxTerm, 'length.pxTerm'));
}

function pushColor(words, color) {
  for (let i = 0; i < 4; i += 1) words.push(f32Word(color[i], 'color'));
}

function pushAxis(words, axis) {
  words.push(axis.kind >>> 0);
  words.push(axis.keyword >>> 0);
  words.push(axis.unit >>> 0);
  words.push(f32Word(axis.value, 'axis.value'));
  words.push(f32Word(axis.pxTerm === undefined ? 0 : axis.pxTerm, 'axis.pxTerm'));
}

const ZERO_GRID_LINE = Object.freeze({ kind: 0, value: 0, name: 0 });

function pushGridLine(words, line) {
  const value = line === undefined ? ZERO_GRID_LINE : line;
  words.push(value.kind >>> 0);
  words.push(value.value >>> 0);
  words.push(value.name >>> 0);
}

function pushTrackNode(words, track) {
  words.push(track.kind >>> 0);
  words.push(track.unit >>> 0);
  words.push(f32Word(track.value, 'track.value'));
  words.push(f32Word(track.pxTerm === undefined ? 0 : track.pxTerm, 'track.pxTerm'));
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
      words.push((row.boxLayers === undefined ? 0 : row.boxLayers) >>> 0);
      words.push((row.textLayers === undefined ? 0 : row.textLayers) >>> 0);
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
      words.push(f32Word(row.translatePercentCrossX === undefined ? 0 : row.translatePercentCrossX, 'transform.translatePercentCrossX'));
      words.push(f32Word(row.translatePercentCrossY === undefined ? 0 : row.translatePercentCrossY, 'transform.translatePercentCrossY'));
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
      const columnTracks = row.columnTracks === undefined ? [] : row.columnTracks;
      const rowTracks = row.rowTracks === undefined ? [] : row.rowTracks;
      words.push(columnTracks.length >>> 0);
      for (const track of columnTracks) pushTrackNode(words, track);
      words.push(rowTracks.length >>> 0);
      for (const track of rowTracks) pushTrackNode(words, track);
      words.push((row.autoFlow === undefined ? 0 : row.autoFlow) >>> 0);
      for (const field of ['columnStart', 'columnEnd', 'rowStart', 'rowEnd']) {
        pushGridLine(words, row[field]);
      }
      words.push((row.flags === undefined ? 0 : row.flags) >>> 0);
      const autoColumns = row.autoColumns === undefined ? [] : row.autoColumns;
      const autoRows = row.autoRows === undefined ? [] : row.autoRows;
      words.push(autoColumns.length >>> 0);
      for (const track of autoColumns) pushTrackNode(words, track);
      words.push(autoRows.length >>> 0);
      for (const track of autoRows) pushTrackNode(words, track);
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
      words.push((row.flexBasisKind === undefined ? 0 : row.flexBasisKind) >>> 0);
      words.push(f32Word(row.flexBasisValue === undefined ? 0 : row.flexBasisValue, 'textExtras.flexBasisValue'));
      words.push(f32Word(row.flexBasisPxTerm === undefined ? 0 : row.flexBasisPxTerm, 'textExtras.flexBasisPxTerm'));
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
  const pxTerm = readF32(reader, `${what}.pxTerm`);
  const out = { value, unit };
  if (pxTerm !== 0 || unit === SIDE_V2_UNIT.linear) out.pxTerm = pxTerm;
  return out;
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
  if (kind > 3) {
    throw new RangeError(`decodeSideTablesV2: unknown axis kind ${kind} while reading ${what}`);
  }
  const keyword = readEnum(reader, keywordTable, `${what}.keyword`, true);
  const unit = readEnum(reader, SIDE_V2_UNIT, `${what}.unit`, true);
  const value = readF32(reader, `${what}.value`);
  const pxTerm = readF32(reader, `${what}.pxTerm`);
  const out = { kind, keyword, unit, value };
  if (pxTerm !== 0 || unit === SIDE_V2_UNIT.linear) out.pxTerm = pxTerm;
  return out;
}

function readGridLine(reader, what) {
  const kind = readEnum(reader, SIDE_V2_GRID_LINE_KIND, `${what}.kind`, true);
  const value = readWord(reader, `${what}.value`);
  const name = readWord(reader, `${what}.name`);
  return { kind, value, name };
}

function readTrackNode(reader, what, depth) {
  if (depth > SIDE_TABLES_V2_MAX_TRACK_DEPTH) {
    throw new RangeError(`decodeSideTablesV2: track nesting exceeds depth ${SIDE_TABLES_V2_MAX_TRACK_DEPTH} at ${what}`);
  }
  needWords(reader, 6, what);
  const kind = readEnum(reader, SIDE_V2_GRID_TRACK_KIND, `${what}.kind`, false);
  const unit = readEnum(reader, SIDE_V2_UNIT, `${what}.unit`, true);
  const value = readF32(reader, `${what}.value`);
  const pxTerm = readF32(reader, `${what}.pxTerm`);
  const countKind = readEnum(reader, SIDE_V2_GRID_REPEAT_KIND, `${what}.countKind`, true);
  const count = readWord(reader, `${what}.count`);
  const node = { kind, unit, value, countKind, count, min: null, max: null, fitValue: null, tracks: [], nameIds: [] };
  if (pxTerm !== 0 || unit === SIDE_V2_UNIT.linear) node.pxTerm = pxTerm;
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
      const boxLayers = readWord(reader, `${what}.boxLayers`);
      const textLayers = readWord(reader, `${what}.textLayers`);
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
      return (boxLayers === 0 && textLayers === 0)
        ? { target, layers }
        : { target, boxLayers, textLayers, layers };
    }
    case 'transforms': {
      const matrix = [];
      for (let i = 0; i < 6; i += 1) matrix.push(readF32(reader, `${what}.matrix[${i}]`));
      const originX = readLength(reader, `${what}.originX`, 'length');
      const originY = readLength(reader, `${what}.originY`, 'length');
      const originZ = readLength(reader, `${what}.originZ`, 'length');
      const translatePercentX = readF32(reader, `${what}.translatePercentX`);
      const translatePercentY = readF32(reader, `${what}.translatePercentY`);
      const translatePercentCrossX = readF32(reader, `${what}.translatePercentCrossX`);
      const translatePercentCrossY = readF32(reader, `${what}.translatePercentCrossY`);
      const perspective = readLength(reader, `${what}.perspective`, 'length');
      const transformOut = { matrix, originX, originY, originZ, translatePercentX, translatePercentY, perspective };
      if (translatePercentCrossX !== 0 || translatePercentCrossY !== 0) {
        transformOut.translatePercentCrossX = translatePercentCrossX;
        transformOut.translatePercentCrossY = translatePercentCrossY;
      }
      return transformOut;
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
      const readTrackList = (field) => {
        const count = readCount(reader, 4096, `${what}.${field}`);
        const list = [];
        for (let i = 0; i < count; i += 1) list.push(readTrackNode(reader, `${what}.${field}[${i}]`, 1));
        return list;
      };
      const reads = [];
      reads.push(readTrackList('tracks'));
      reads.push(readTrackList('columnTracks'));
      reads.push(readTrackList('rowTracks'));
      const [tracks, columnTracks, rowTracks] = reads;
      const autoFlow = readWord(reader, `${what}.autoFlow`);
      if ((autoFlow & ~SIDE_V2_GRID_AUTO_FLOW.known) !== 0) {
        throw new RangeError(`decodeSideTablesV2: unknown autoFlow bits ${autoFlow} while reading ${what}.autoFlow`);
      }
      const lines = {};
      for (const field of ['columnStart', 'columnEnd', 'rowStart', 'rowEnd']) {
        lines[field] = readGridLine(reader, `${what}.${field}`);
      }
      const flags = readWord(reader, `${what}.flags`);
      if ((flags & ~SIDE_V2_GRID_FLAG.known) !== 0) {
        throw new RangeError(`decodeSideTablesV2: unknown flags bits ${flags} while reading ${what}.flags`);
      }
      const autoColumns = readTrackList('autoColumns');
      const autoRows = readTrackList('autoRows');
      const out = (columnTracks.length === 0 && rowTracks.length === 0)
        ? { axis, tracks }
        : { axis, tracks, columnTracks, rowTracks };
      if (autoFlow !== 0) out.autoFlow = autoFlow;
      for (const field of ['columnStart', 'columnEnd', 'rowStart', 'rowEnd']) {
        const line = lines[field];
        if (line.kind !== 0 || line.value !== 0 || line.name !== 0) out[field] = line;
      }
      if (flags !== 0) out.flags = flags;
      if (autoColumns.length !== 0) out.autoColumns = autoColumns;
      if (autoRows.length !== 0) out.autoRows = autoRows;
      return out;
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
      const flexBasisKind = readEnum(reader, SIDE_V2_FLEX_BASIS_KIND, `${what}.flexBasisKind`, true);
      const flexBasisValue = readF32(reader, `${what}.flexBasisValue`);
      const flexBasisPxTerm = readF32(reader, `${what}.flexBasisPxTerm`);
      const out = {
        hasTextStroke, textStrokeWidth, textStrokeColor, hasTextFillColor, textFillColor,
        fontVariantNumericMask, fontFamilyId, fontStyle, whiteSpace, wordBreak, overflowWrap,
      };
      if (flexBasisKind !== 0 || flexBasisValue !== 0 || flexBasisPxTerm !== 0) {
        out.flexBasisKind = flexBasisKind;
        out.flexBasisValue = flexBasisValue;
        out.flexBasisPxTerm = flexBasisPxTerm;
      }
      return out;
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
