/**
 * Node harness for the unified core `air_anim_*` wasm exports
 * (`crates/audit-core/dist-v5/audit_core.wasm`, 0 imports; resolved through
 * `CORE_WASM_RELATIVE_PATH` — the standalone `crates/audit-anim-kernel/dist`
 * artifact is retired).
 *
 * Test-only helper (reads the wasm file through node:fs) that drives the
 * `air_anim_*` exports with the M199 §6 ABI:
 *   - UST1 v1 side-table stream built with the production JS codec
 *     (`encodeUst1` / `createSideTables`);
 *   - KEY1 keyframes blob built by `encodeKey1`;
 *   - 128-word StyleRecord v2 rows and 8-word AnimNodeRow trees;
 *   - `air_anim_sample` takes both input tables from one staging region:
 *     `air_anim_input_ensure(styleBytes + nodeBytes)`, style words at the
 *     base, node words at `base + styleBytes`.
 */

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { CORE_WASM_RELATIVE_PATH } from '../../src/air-kernel-core/core-loader.mjs';
import { encodeUst1, decodeUst1 } from '../../src/air-contracts/ust1-codec.mjs';
import { createSideTables } from '../../src/air-contracts/style-side-tables-core.mjs';

export const WASM_PATH = fileURLToPath(
  new URL(`../../${CORE_WASM_RELATIVE_PATH}`, import.meta.url),
);

export const STATUS_OK = 0;
export const STATUS_INVALID_HANDLE = 1;
export const STATUS_INVALID_ARGUMENT = 2;
export const STATUS_SIDE_TABLES_NOT_SET = 3;
export const STATUS_INVALID_SIDE_TABLES = 4;
export const STATUS_INVALID_KEYFRAMES = 5;
export const STATUS_INVALID_STYLE_ROWS = 6;
export const STATUS_INVALID_TREE = 7;
export const STATUS_INTERNAL_ERROR = 8;

export const EXPECTED_FUNCTION_EXPORTS = Object.freeze([
  'air_anim_abi_version',
  'air_anim_input_ensure',
  'air_anim_last_status',
  'air_anim_sample',
  'air_anim_session_free',
  'air_anim_session_new',
  'air_anim_set_keyframes',
  'air_anim_set_side_tables',
  'air_anim_side_tables_ptr',
  'air_anim_side_tables_word_count',
  'air_anim_styles_count',
  'air_anim_styles_ptr',
]);

export function loadWasmBytes() {
  return new Uint8Array(readFileSync(WASM_PATH));
}

let cachedInstance = null;

export async function instantiateAnimKernel() {
  if (cachedInstance) return cachedInstance;
  const bytes = loadWasmBytes();
  const { instance } = await WebAssembly.instantiate(bytes, {});
  cachedInstance = instance;
  return instance;
}

const f32Scratch = new Float32Array(1);
const u32Scratch = new Uint32Array(f32Scratch.buffer);

export function f32Bits(value) {
  f32Scratch[0] = Math.fround(value);
  return u32Scratch[0] >>> 0;
}

export function f32OfWord(word) {
  u32Scratch[0] = word >>> 0;
  return f32Scratch[0];
}

function stageWords(exports, words) {
  const arr = words instanceof Uint32Array ? words : Uint32Array.from(words);
  const bytes = arr.length * 4;
  const ptr = exports.air_anim_input_ensure(bytes);
  if (ptr === 0) throw new Error(`air_anim_input_ensure(${bytes}) returned 0`);
  if (bytes > 0) {
    const view = new Uint8Array(exports.memory.buffer, ptr, bytes);
    view.set(new Uint8Array(arr.buffer, arr.byteOffset, bytes));
  }
  return ptr;
}

function readU32(exports, ptr, count) {
  if (count === 0 || ptr === 0) return new Uint32Array(0);
  return new Uint32Array(exports.memory.buffer, ptr, count).slice();
}

export class AnimKernel {
  constructor(instance) {
    this.instance = instance;
    this.exports = instance.exports;
    this.openSessions = new Set();
  }

  newSession() {
    const handle = this.exports.air_anim_session_new();
    if (handle === 0) throw new Error('air_anim_session_new returned 0');
    this.openSessions.add(handle);
    return handle;
  }

  freeSession(handle) {
    this.openSessions.delete(handle);
    return this.exports.air_anim_session_free(handle);
  }

  setSideTablesBytes(handle, bytes) {
    if (bytes.length % 4 !== 0) throw new Error('UST1 byte length must be 4-aligned');
    const words = new Uint32Array(bytes.length / 4);
    new Uint8Array(words.buffer).set(bytes);
    const ptr = stageWords(this.exports, words);
    return this.exports.air_anim_set_side_tables(handle, ptr, words.length);
  }

  setSideTablesDoc(handle, docInput) {
    return this.setSideTablesBytes(handle, encodeUst1Doc(docInput));
  }

  setKeyframes(handle, words) {
    const arr = words instanceof Uint32Array ? words : Uint32Array.from(words);
    const ptr = stageWords(this.exports, arr);
    return this.exports.air_anim_set_keyframes(handle, ptr, arr.length);
  }

  sample(handle, timeMs, stylesWords, nodesWords, flags = 3) {
    const styles = stylesWords instanceof Uint32Array ? stylesWords : Uint32Array.from(stylesWords);
    const nodes = nodesWords instanceof Uint32Array ? nodesWords : Uint32Array.from(nodesWords);
    const styleBytes = styles.length * 4;
    const nodeBytes = nodes.length * 4;
    const base = this.exports.air_anim_input_ensure(styleBytes + nodeBytes);
    if (base === 0) throw new Error('air_anim_input_ensure returned 0');
    if (styleBytes > 0) {
      new Uint8Array(this.exports.memory.buffer, base, styleBytes)
        .set(new Uint8Array(styles.buffer, styles.byteOffset, styleBytes));
    }
    if (nodeBytes > 0) {
      new Uint8Array(this.exports.memory.buffer, base + styleBytes, nodeBytes)
        .set(new Uint8Array(nodes.buffer, nodes.byteOffset, nodeBytes));
    }
    const status = this.exports.air_anim_sample(
      handle,
      timeMs,
      base,
      styles.length,
      base + styleBytes,
      nodes.length,
      flags,
    );
    const count = this.exports.air_anim_styles_count(handle);
    const stylesPtr = this.exports.air_anim_styles_ptr(handle);
    const flat = readU32(this.exports, stylesPtr, count * 128);
    const rows = [];
    for (let i = 0; i < count; i += 1) rows.push(flat.slice(i * 128, (i + 1) * 128));
    const sideWordCount = this.exports.air_anim_side_tables_word_count(handle);
    const sidePtr = this.exports.air_anim_side_tables_ptr(handle);
    const sideWords = readU32(this.exports, sidePtr, sideWordCount);
    const lastStatus = this.exports.air_anim_last_status(handle);
    return { status, rows, sideWords, lastStatus };
  }

  lastStatus(handle) {
    return this.exports.air_anim_last_status(handle);
  }
}

// ---------------------------------------------------------------------------
// KEY1 encoder
// ---------------------------------------------------------------------------

function floatOffsetWord(offset) {
  const rounded = Math.fround(offset);
  return rounded === 0 ? 0 : f32Bits(rounded);
}

/**
 * Encode a KEY1 keyframes blob (u32 words). `spec` is
 * `{ keyframes: [{ name, frames: [{ offset, declarations, timingFunction? }] }] }`
 * where `declarations` is a plain object or a raw `"prop: value; ..."` string.
 */
export function encodeKey1(spec) {
  const strings = [];
  const ids = new Map();
  const intern = (text) => {
    if (!ids.has(text)) {
      strings.push(text);
      ids.set(text, strings.length);
    }
    return ids.get(text);
  };
  const keyframeRows = [];
  const stopRows = [];
  for (const kf of spec.keyframes || []) {
    const nameId = intern(kf.name);
    const start = stopRows.length;
    for (const frame of kf.frames || []) {
      const declText = typeof frame.declarations === 'string'
        ? frame.declarations
        : Object.entries(frame.declarations || {}).map(([k, v]) => `${k}: ${v}`).join('; ');
      const declId = intern(declText);
      const timingId = frame.timingFunction ? intern(frame.timingFunction) : 0;
      stopRows.push([floatOffsetWord(frame.offset), declId, timingId, 0]);
    }
    keyframeRows.push([nameId, start, stopRows.length - start, 0]);
  }
  const encoder = new TextEncoder();
  const pool = [];
  for (const text of strings) {
    const bytes = encoder.encode(text);
    pool.push(bytes.length >>> 0);
    for (let i = 0; i < bytes.length; i += 4) {
      let word = 0;
      for (let j = 0; j < 4 && i + j < bytes.length; j += 1) word |= bytes[i + j] << (8 * j);
      pool.push(word >>> 0);
    }
  }
  const keyframeOffset = 12;
  const stopOffset = keyframeOffset + keyframeRows.length * 4;
  const poolOffset = stopOffset + stopRows.length * 4;
  const total = poolOffset + pool.length;
  const out = new Array(total).fill(0);
  out[0] = 0x3159454b;
  out[1] = 1;
  out[2] = 0;
  out[3] = total;
  out[4] = strings.length;
  out[5] = strings.length ? poolOffset : 0;
  out[6] = keyframeRows.length;
  out[7] = keyframeRows.length ? keyframeOffset : 0;
  out[8] = stopRows.length;
  out[9] = stopRows.length ? stopOffset : 0;
  let pos = keyframeOffset;
  for (const row of keyframeRows) for (const w of row) out[pos++] = w >>> 0;
  pos = stopOffset;
  for (const row of stopRows) for (const w of row) out[pos++] = w >>> 0;
  for (let i = 0; i < pool.length; i += 1) out[poolOffset + i] = pool[i] >>> 0;
  return Uint32Array.from(out);
}

// ---------------------------------------------------------------------------
// UST1 doc builder
// ---------------------------------------------------------------------------

export const ANIM_ENTRY_KIND = Object.freeze({ animation: 1, transition: 2 });
export const EASING_KIND = Object.freeze({ unset: 0, keyword: 1, cubicBezier: 2, steps: 3 });
export const EASING_KEYWORD = Object.freeze({
  linear: 1, ease: 2, 'ease-in': 3, 'ease-out': 4, 'ease-in-out': 5, 'step-start': 6, 'step-end': 7,
});
export const STEPS_POSITION = Object.freeze({
  'jump-start': 1, 'jump-end': 2, 'jump-none': 3, 'jump-both': 4, start: 5, end: 6,
});
export const ANIM_DIRECTION = Object.freeze({
  normal: 1, reverse: 2, alternate: 3, 'alternate-reverse': 4,
});
export const ANIM_FILL = Object.freeze({ none: 1, forwards: 2, backwards: 3, both: 4 });
export const ANIM_PLAY = Object.freeze({ running: 1, paused: 2 });
export const ANIM_ITERATION = Object.freeze({ finite: 1, infinite: 2 });

export function makeStringPool() {
  const strings = [];
  const ids = new Map();
  return {
    strings,
    intern(text) {
      if (!ids.has(text)) {
        strings.push(text);
        ids.set(text, strings.length);
      }
      return ids.get(text);
    },
  };
}

export function parseEasingToken(timing) {
  const text = String(timing).trim();
  const low = text.toLowerCase();
  if (Object.prototype.hasOwnProperty.call(EASING_KEYWORD, low)) {
    return {
      easingKind: EASING_KIND.keyword,
      easingKeyword: EASING_KEYWORD[low],
      bezierX1: 0, bezierY1: 0, bezierX2: 0, bezierY2: 0,
      stepsCount: 0, stepsPosition: 0,
    };
  }
  let match = /^cubic-bezier\(([^)]*)\)$/i.exec(text);
  if (match) {
    const nums = match[1].split(',').map((p) => Number(p.trim()));
    if (nums.length !== 4 || !nums.every(Number.isFinite)) throw new Error(`bad cubic-bezier ${timing}`);
    return {
      easingKind: EASING_KIND.cubicBezier,
      easingKeyword: 0,
      bezierX1: Math.fround(nums[0]), bezierY1: Math.fround(nums[1]),
      bezierX2: Math.fround(nums[2]), bezierY2: Math.fround(nums[3]),
      stepsCount: 0, stepsPosition: 0,
    };
  }
  match = /^steps\(([^)]*)\)$/i.exec(text);
  if (match) {
    const parts = match[1].split(',').map((p) => p.trim());
    const count = Number(parts[0]);
    if (!Number.isInteger(count) || count < 1) throw new Error(`bad steps ${timing}`);
    const posToken = (parts.length > 1 ? parts[1] : 'end').toLowerCase();
    const stepsPosition = STEPS_POSITION[posToken];
    if (stepsPosition === undefined) throw new Error(`bad steps position ${timing}`);
    return {
      easingKind: EASING_KIND.steps,
      easingKeyword: 0,
      bezierX1: 0, bezierY1: 0, bezierX2: 0, bezierY2: 0,
      stepsCount: count, stepsPosition,
    };
  }
  throw new Error(`unsupported easing token ${timing}`);
}

export function animationEntry(pool, opts) {
  const {
    name = null,
    duration = 0,
    delay = 0,
    timing = 'ease',
    iterationCount = 1,
    direction = 'normal',
    fillMode = 'none',
    playState = 'running',
  } = opts;
  const easing = parseEasingToken(timing);
  const infinite = iterationCount === 'infinite';
  const keyframesRef = name === null || name === undefined || String(name).trim().toLowerCase() === 'none'
    ? 0
    : pool.intern(String(name));
  return {
    entryKind: ANIM_ENTRY_KIND.animation,
    keyframesRef,
    propertyId: 0,
    duration: Math.fround(duration),
    delay: Math.fround(delay),
    ...easing,
    iterationKind: infinite ? ANIM_ITERATION.infinite : ANIM_ITERATION.finite,
    iterationCount: infinite ? 0 : Math.fround(iterationCount),
    direction: ANIM_DIRECTION[direction],
    fillMode: ANIM_FILL[fillMode],
    playState: ANIM_PLAY[playState],
    easingStops: [],
  };
}

export function transitionEntry(pool, opts) {
  const { property = 'all', duration = 0, delay = 0, timing = 'ease' } = opts;
  const easing = parseEasingToken(timing);
  return {
    entryKind: ANIM_ENTRY_KIND.transition,
    keyframesRef: 0,
    propertyId: pool.intern(property),
    duration: Math.fround(duration),
    delay: Math.fround(delay),
    ...easing,
    iterationKind: 0,
    iterationCount: 0,
    direction: 0,
    fillMode: 0,
    playState: 0,
    easingStops: [],
  };
}

export function transformRow(matrix, pct = {}, extras = {}) {
  const unset = { unit: 0, value: 0, pxTerm: 0 };
  const asLength = (v) => (v === undefined || v === null ? unset : { pxTerm: 0, ...v });
  return {
    matrix: matrix.map((v) => Math.fround(v)),
    originX: asLength(extras.originX),
    originY: asLength(extras.originY),
    originZ: asLength(extras.originZ),
    translatePercentX: Math.fround(pct.x || 0),
    translatePercentY: Math.fround(pct.y || 0),
    translatePercentCrossX: Math.fround(pct.crossX || 0),
    translatePercentCrossY: Math.fround(pct.crossY || 0),
    perspective: asLength(extras.perspective),
  };
}

/** Rev1 word 125 transformPctFlags derived from one transforms side row
 * (mirrors production `v2Rev1TransformPctFlagsFromRow`). */
export function transformPctFlagsFromRow(row) {
  if (!row || typeof row !== 'object' || Array.isArray(row)) return null;
  const matrix = row.matrix;
  if (!Array.isArray(matrix) || matrix.length !== 6) return null;
  for (let i = 0; i < 6; i += 1) {
    if (!Number.isFinite(Number(matrix[i]))) return null;
  }
  const finiteOr = (v, fallback) => (Number.isFinite(v) ? v : fallback);
  const tx = finiteOr(Number(row.translatePercentX), 0);
  const ty = finiteOr(Number(row.translatePercentY), 0);
  const cx = finiteOr(Number(row.translatePercentCrossX), 0);
  const cy = finiteOr(Number(row.translatePercentCrossY), 0);
  let flags = 0;
  if (tx !== 0 || cx !== 0) flags |= 1;
  if (ty !== 0 || cy !== 0) flags |= 2;
  return flags & 15;
}

export function shadowLayer({ x = 0, y = 0, blur = 0, spread = 0, color = [0, 0, 0, 0.5], inset = false }) {
  return {
    offsetX: Math.fround(x),
    offsetY: Math.fround(y),
    blur: Math.fround(blur),
    spread: Math.fround(spread),
    color: color.map((c) => Math.fround(c)),
    inset: inset === true,
  };
}

export function shadowRow(target, layers, counts = {}) {
  return {
    target,
    boxLayers: counts.boxLayers || 0,
    textLayers: counts.textLayers || 0,
    layers,
  };
}

export function encodeUst1Doc({ animations = [], transforms = [], shadows = [], strings = [] } = {}) {
  const tables = createSideTables();
  tables.animations = animations;
  tables.transforms = transforms;
  tables.shadows = shadows;
  return encodeUst1({ tables, strings, styleCount: 0 });
}

export function decodeUst1Doc(bytes) {
  return decodeUst1(bytes);
}

// ---------------------------------------------------------------------------
// StyleRecord v2 + AnimNodeRow builders
// ---------------------------------------------------------------------------

export const SIDE_REF_NONE = 0xffffffff;

export function makeStyleRow(opts = {}) {
  const {
    schemaRev = 0,
    opacity = 1,
    fontSize = 16,
    borderWidths = [0, 0, 0, 0],
    borderStyle = 0,
    visibility = 0,
    bgColor = [0, 0, 0, 0],
    color = [0, 0, 0, 1],
    borderColor = [0, 0, 0, 1],
    radius = [0, 0, 0, 0],
    shadowRef = 0,
    transformRef = 0,
    animationsRef = 0,
    transformPctFlags = 0,
  } = opts;
  const row = new Uint32Array(128);
  row[0] = schemaRev;
  for (let i = 0; i < 4; i += 1) {
    const w = Math.max(0, borderWidths[i] ?? 0);
    if (w !== 0) {
      row[35 + i * 2] = 1;
      row[36 + i * 2] = f32Bits(w);
    }
  }
  row[75] = 1;
  row[76] = f32Bits(fontSize);
  row[83] = 1;
  row[84] = f32Bits(opacity);
  row[86] = borderStyle;
  row[87] = visibility;
  for (let i = 0; i < 4; i += 1) {
    row[89 + i] = f32Bits(bgColor[i]);
    row[93 + i] = f32Bits(color[i]);
    row[97 + i] = f32Bits(borderColor[i]);
    row[101 + i] = f32Bits(radius[i]);
  }
  row[109] = shadowRef >>> 0;
  row[110] = transformRef >>> 0;
  row[116] = animationsRef >>> 0;
  if (schemaRev === 1) row[125] = transformPctFlags >>> 0;
  return row;
}

export function makeNodeRow(opts = {}) {
  const {
    parent = -1,
    childStart = 0,
    childCount = 0,
    nodeId = 1,
    styleRow = 0,
    pseudo = 0,
    flags = 0,
    reserved = 0,
  } = opts;
  const row = new Uint32Array(8);
  row[0] = parent >>> 0;
  row[1] = childStart >>> 0;
  row[2] = childCount >>> 0;
  row[3] = nodeId >>> 0;
  row[4] = styleRow >>> 0;
  row[5] = pseudo >>> 0;
  row[6] = flags >>> 0;
  row[7] = reserved >>> 0;
  return row;
}

export function concatRows(rows) {
  let total = 0;
  for (const r of rows) total += r.length;
  const out = new Uint32Array(total);
  let pos = 0;
  for (const r of rows) {
    out.set(r, pos);
    pos += r.length;
  }
  return out;
}

/** Decode the Rust output side-table stream (if any) or fall back to input tables. */
export function outputTables(inputDecoded, sideWords) {
  if (!sideWords || sideWords.length === 0) {
    return { tables: inputDecoded.tables, hasOutputStream: false };
  }
  const bytes = new Uint8Array(sideWords.length * 4);
  const view = new Uint8Array(sideWords.buffer, sideWords.byteOffset, sideWords.length * 4);
  bytes.set(view);
  const decoded = decodeUst1(bytes);
  return { tables: decoded.tables, hasOutputStream: true };
}

/** Decode the fields animation/transition sampling can touch from one output row. */
export function decodeSampleRow(row, tables) {
  const refOf = (word) => (word === 0 || word === SIDE_REF_NONE ? 0 : word);
  const opacity = (row[83] >>> 0) === 0 ? 1 : f32OfWord(row[84]);
  const borderWidths = [0, 0, 0, 0];
  for (let i = 0; i < 4; i += 1) {
    const unit = row[35 + i * 2] >>> 0;
    borderWidths[i] = unit === 1 ? f32OfWord(row[36 + i * 2]) : 0;
  }
  const transformRef = refOf(row[110] >>> 0);
  let transform = [1, 0, 0, 1, 0, 0];
  if (transformRef !== 0) {
    const trow = tables.transforms[transformRef - 1];
    transform = trow.matrix.map((v) => Number(v));
  }
  const shadowRef = refOf(row[109] >>> 0);
  let boxShadow = [];
  let textShadow = [];
  if (shadowRef !== 0) {
    const srow = tables.shadows[shadowRef - 1];
    const layers = srow.layers || [];
    const toBox = (l) => ({
      x: Number(l.offsetX), y: Number(l.offsetY), blur: Math.max(0, Number(l.blur)),
      spread: Number(l.spread), color: l.color.map(Number), inset: l.inset === true,
    });
    const toText = (l) => ({
      x: Number(l.offsetX), y: Number(l.offsetY), blur: Math.max(0, Number(l.blur)),
      color: l.color.map(Number),
    });
    if ((srow.target >>> 0) === 1) {
      boxShadow = layers.map(toBox);
    } else if ((srow.target >>> 0) === 2) {
      textShadow = layers.map(toText).filter((l) => l.color[3] > 0);
    } else if ((srow.target >>> 0) === 3) {
      const boxCount = srow.boxLayers >>> 0;
      const textCount = srow.textLayers >>> 0;
      boxShadow = layers.slice(0, boxCount).map(toBox);
      textShadow = layers.slice(boxCount, boxCount + textCount).map(toText).filter((l) => l.color[3] > 0);
    }
  }
  return {
    opacity,
    transform,
    color: [f32OfWord(row[93]), f32OfWord(row[94]), f32OfWord(row[95]), f32OfWord(row[96])],
    bgColor: [f32OfWord(row[89]), f32OfWord(row[90]), f32OfWord(row[91]), f32OfWord(row[92])],
    borderColor: [f32OfWord(row[97]), f32OfWord(row[98]), f32OfWord(row[99]), f32OfWord(row[100])],
    borderWidths,
    borderWidth: Math.max(...borderWidths),
    borderStyle: row[86] >>> 0,
    radius: [f32OfWord(row[101]), f32OfWord(row[102]), f32OfWord(row[103]), f32OfWord(row[104])],
    visibility: row[87] >>> 0,
    boxShadow,
    textShadow,
  };
}
