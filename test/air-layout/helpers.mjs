import fs from 'node:fs';
import {
  createRustLayout,
  setDefaultLayoutWasmSource,
} from '../../src/air-layout/rust-layout.mjs';

setDefaultLayoutWasmSource(new Uint8Array(fs.readFileSync(new URL('../../crates/audit-layout-kernel/dist/audit_layout_kernel.wasm', import.meta.url))));

const defaultLayoutEngine = createRustLayout();
export function layoutTree(root, options) {
  return defaultLayoutEngine.layoutTree(root, options);
}

export function createRawLayout(options = {}) {
  const rust = createRustLayout(options);
  return {
    ...rust,
    layoutTree(root, callOptions = {}) {
      return rust.layoutTree(root, callOptions);
    },
    layoutPseudos(root, callOptions = {}) {
      return rust.layoutTree(root, callOptions).pseudos;
    },
    layoutSticky(root, callOptions = {}) {
      return rust.layoutTree(root, callOptions).sticky;
    },
  };
}
const STYLE_STRIDE_U32 = 80;
const STYLE_RECORD_BYTES = STYLE_STRIDE_U32 * 4;
const AUX_NONE = 0xffffffff;

const DISPLAY = Object.freeze({
  NONE: 0, BLOCK: 1, INLINE: 2, INLINE_BLOCK: 3, FLEX: 4, INLINE_FLEX: 5,
  GRID: 6, INLINE_GRID: 7, CONTENTS: 8,
  TABLE: 9, INLINE_TABLE: 10, TABLE_ROW_GROUP: 11, TABLE_HEADER_GROUP: 12,
  TABLE_FOOTER_GROUP: 13, TABLE_ROW: 14, TABLE_CELL: 15,
  TABLE_COLUMN_GROUP: 16, TABLE_COLUMN: 17, TABLE_CAPTION: 18,
});
const POSITION = Object.freeze({
  STATIC: 0, RELATIVE: 1, ABSOLUTE: 2, FIXED: 3, STICKY: 4,
});
const UNIT = Object.freeze({
  PX: 0, PCT: 1, AUTO: 2, EM: 3, REM: 4, VW: 5, VH: 6, NONE: 7,
});
const OVERFLOW = Object.freeze({
  VISIBLE: 0, HIDDEN: 1, SCROLL: 2, AUTO: 3, CLIP: 4,
});
const FLEX_DIRECTION = Object.freeze({
  ROW: 0, ROW_REVERSE: 1, COLUMN: 2, COLUMN_REVERSE: 3,
});
const FLEX_WRAP = Object.freeze({
  NOWRAP: 0, WRAP: 1, WRAP_REVERSE: 2,
});
const ALIGN = Object.freeze({
  STRETCH: 0, FLEX_START: 1, FLEX_END: 2, CENTER: 3, BASELINE: 4, START: 5, END: 6, NORMAL: 7,
});
const JUSTIFY = Object.freeze({
  FLEX_START: 0, CENTER: 1, FLEX_END: 2, SPACE_BETWEEN: 3, SPACE_AROUND: 4, SPACE_EVENLY: 5, NORMAL: 6,
});
const TEXT_ALIGN = Object.freeze({
  LEFT: 0, CENTER: 1, RIGHT: 2, JUSTIFY: 3, START: 4, END: 5,
});
const WHITE_SPACE = Object.freeze({
  NORMAL: 0, NOWRAP: 1, PRE: 2, PRE_WRAP: 3, PRE_LINE: 4,
});
const TEXT_TRANSFORM = Object.freeze({
  NONE: 0, UPPERCASE: 1, LOWERCASE: 2, CAPITALIZE: 3,
});
const VISIBILITY = Object.freeze({
  VISIBLE: 0, HIDDEN: 1, COLLAPSE: 2,
});
const POINTER_EVENTS = Object.freeze({
  AUTO: 0, NONE: 1,
});
const BOX_SIZING = Object.freeze({
  CONTENT_BOX: 0, BORDER_BOX: 1,
});
const BORDER_STYLE = Object.freeze({
  NONE: 0, SOLID: 1, DASHED: 2, DOTTED: 3,
});

const STYLE_U32 = Object.freeze({
  DISPLAY: 0,
  POSITION: 1,
  LEFT_U: 2,
  LEFT_V: 3,
  TOP_U: 4,
  TOP_V: 5,
  RIGHT_U: 6,
  RIGHT_V: 7,
  BOTTOM_U: 8,
  BOTTOM_V: 9,
  WIDTH_U: 10,
  WIDTH_V: 11,
  HEIGHT_U: 12,
  HEIGHT_V: 13,
  MIN_W_U: 14,
  MIN_W_V: 15,
  MAX_W_U: 16,
  MAX_W_V: 17,
  MIN_H_U: 18,
  MIN_H_V: 19,
  MAX_H_U: 20,
  MAX_H_V: 21,
  BOX_SIZING: 22,
  MT: 23,
  ML: 24,
  MR: 25,
  MB: 26,
  PT: 27,
  PL: 28,
  PR: 29,
  PB: 30,
  BT: 31,
  BL: 32,
  BR: 33,
  BB: 34,
  BORDER_STYLE: 35,
  BG_COLOR_R: 36,
  BG_COLOR_G: 37,
  BG_COLOR_B: 38,
  BG_COLOR_A: 39,
  COLOR_R: 40,
  COLOR_G: 41,
  COLOR_B: 42,
  COLOR_A: 43,
  RADIUS_TL: 44,
  RADIUS_TR: 45,
  RADIUS_BR: 46,
  RADIUS_BL: 47,
  OPACITY: 48,
  Z_INDEX: 49,
  OVERFLOW_X: 50,
  OVERFLOW_Y: 51,
  FLEX_DIR: 52,
  FLEX_WRAP: 53,
  ALIGN_ITEMS: 54,
  JUSTIFY: 55,
  FLEX_GROW: 56,
  FLEX_SHRINK: 57,
  GAP_X: 58,
  GAP_Y: 59,
  FONT_SIZE: 60,
  LINE_HEIGHT: 61,
  LETTER_SPACING: 62,
  FONT_WEIGHT: 63,
  TEXT_ALIGN: 64,
  WHITE_SPACE: 65,
  TEXT_TRANSFORM: 66,
  VISIBILITY: 67,
  POINTER_EVENTS: 68,
  GRAD_REF: 69,
  BG_IMAGE_RES_ID: 70,
  BORDER_COLOR_R: 71,
  BORDER_COLOR_G: 72,
  BORDER_COLOR_B: 73,
  BORDER_COLOR_A: 74,
  AUX_SHADOW_REF: 75,
  TRANSFORM_REF: 76,
  BACKDROP_BLUR: 77,
  FONT_FAMILY_STR_ID: 78,
  FLAGS: 79,
});

function isWholeRecordCapacity(capacity) {
  return Number.isInteger(capacity) && capacity >= STYLE_STRIDE_U32;
}

// Hot-path view resolution (M45): the pooled-record shape
// `{ buffer, f32, u32, i32 }` whose three views alias one buffer at one
// offset with equal lengths is re-resolved on every read/write accessor
// (the layout engine alone does 80 resolves per record). A WeakMap memo
// keyed by the record object itself caches the resolved views: the entry
// is returned only while all five identity facts (record.f32/u32/i32/
// buffer and buffer.byteLength) still hold, so swapping any view, the
// buffer, or growing/shrinking the buffer revalidates through the full
// path below. Identity is never inspected by value, so no caller can
// poison the memo, and a mutated plain-array double simply misses and
// takes the full path. Accessor properties are read exactly once by the
// revalidation probes; a getter that flips between calls therefore
// cannot smuggle a stale view past the identity checks.
const RESOLVED_VIEWS = new WeakMap();

function memoProbe(record, hit) {
  // Returns true when the memoized entry still describes `record`
  // exactly. Never throws: hostile accessors / revoked proxies miss.
  try {
    return record.f32 === hit.f32
      && record.u32 === hit.u32
      && record.i32 === hit.i32
      && record.buffer === hit.buffer
      && hit.buffer.byteLength === hit.bufferByteLength;
  } catch {
    return false;
  }
}

function resolveViews(record) {
  if (record instanceof ArrayBuffer) {
    // SharedArrayBuffer is deliberately not this branch: `instanceof
    // ArrayBuffer` excludes it, matching the pooled-record callers that
    // gate on `instanceof ArrayBuffer` themselves. A bare SAB has no route
    // below and falls through to the documented TypeError.
    return {
      f32: new Float32Array(record),
      u32: new Uint32Array(record),
      i32: new Int32Array(record),
    };
  }
  if (ArrayBuffer.isView(record)) {
    const len = record.length;
    const buf = record.buffer;
    const byteOffset = record.byteOffset;
    return {
      f32: record instanceof Float32Array ? record : new Float32Array(buf, byteOffset, len),
      u32: record instanceof Uint32Array ? record : new Uint32Array(buf, byteOffset, len),
      i32: record instanceof Int32Array ? record : new Int32Array(buf, byteOffset, len),
    };
  }
  if (record && typeof record === 'object') {
    const memoHit = RESOLVED_VIEWS.get(record);
    if (memoHit !== undefined && memoProbe(record, memoHit)) return memoHit;
    if (record.buffer instanceof ArrayBuffer && (!record.u32 || !record.f32)) {
      return resolveViews(record.buffer);
    }
    if (record.f32 && record.u32) {
      const expected = record.buffer instanceof ArrayBuffer ? record.buffer : null;
      const u32 = record.u32;
      const f32 = record.f32;
      const i32 = record.i32;
      const u32Buf = u32 && u32.buffer;
      const f32Buf = f32 && f32.buffer;
      const i32Buf = i32 && i32.buffer;
      // Two admission classes, both preserved from the pre-hardening
      // contract:
      //  - real records: f32/u32(/i32) are typed views over one buffer and,
      //    when a `buffer` field is present, over that buffer (pooled
      //    records declare it) — split writes cannot diverge;
      //  - legacy test doubles: plain JS arrays (M679 untyped-slot records)
      //    and disjoint typed views with no `buffer` field (air-input
      //    "fake record" fixtures). They carry no backing store to diverge
      //    from, so they stay accepted exactly as before.
      const typedViews = ArrayBuffer.isView(u32) && ArrayBuffer.isView(f32)
        && (!i32 || ArrayBuffer.isView(i32));
      const sameBuffer = !typedViews
        || (!expected ? true : (u32Buf === f32Buf && expected === u32Buf
          && (!i32Buf || i32Buf === u32Buf)));
      const sameWord = (view) => view && typeof view.length === 'number'
        && (view.byteOffset === undefined || view.byteOffset % 4 === 0);
      const sameOffset = (!typedViews || u32.byteOffset === f32.byteOffset)
        && (!typedViews || !i32Buf || i32.byteOffset === u32.byteOffset);
      const u32Len = u32 && u32.length;
      const f32Len = f32 && f32.length;
      const i32Len = i32 ? i32.length : u32Len;
      const sameLen = u32Len === f32Len && i32Len === u32Len;
      if (sameBuffer && sameWord(u32) && sameWord(f32) && sameOffset && sameLen) {
        let derivedI32 = i32;
        if (!derivedI32) {
          try {
            derivedI32 = new Int32Array(u32Buf, u32.byteOffset, u32Len);
          } catch {
            derivedI32 = u32; // untyped doubles: index reads still work
          }
        }
        const resolved = { f32, u32, i32: derivedI32, legacyDouble: !typedViews };
        // Memoize only the shape whose identity facts memoProbe rechecks:
        // typed views over the declared buffer (or, with no declared
        // buffer, over one shared buffer). Plain-array doubles keep the
        // full path — their contents are values, not identities.
        if (typedViews && expected !== null && expected === u32Buf
          && u32Buf !== undefined
          && (derivedI32 === i32 || (i32Buf !== undefined && i32Buf === u32Buf))) {
          try {
            RESOLVED_VIEWS.set(record, {
              f32, u32, i32: derivedI32, legacyDouble: false,
              buffer: expected, bufferByteLength: expected.byteLength,
              // Round 2 (M89): the memoized entry was admitted by the
              // full path, so its three views satisfy sameLen and the
              // buffer is the declared one; record the capacity verdict
              // with the identity facts so memo hits skip the integer
              // checks in assertRecordCapacity. A short record's verdict
              // is false and the entry is never served as sufficient —
              // assertRecordCapacity re-derives and throws as before.
              memoCapacityOk: isWholeRecordCapacity(u32Len)
                && isWholeRecordCapacity(f32Len) && isWholeRecordCapacity(i32Len),
            });
          } catch { /* revoked/hostile record: miss next time */ }
        }
        return resolved;
      }
      // A typed wrapper whose views contradict the declared record (split
      // buffers, mismatched offsets/lengths) is not a StyleRecord. Fall
      // through to the TypeError below; historically this shape was
      // silently accepted and f32/u32 writes diverged.
    }
  }
  throw new TypeError('StyleRecord must be {buffer,f32,u32}, a TypedArray, or an ArrayBuffer');
}

function assertStyleIndex(index) {
  if (!Number.isInteger(index) || index < 0 || index >= STYLE_STRIDE_U32) {
    throw new RangeError(`StyleRecord index must be an integer in [0, ${STYLE_STRIDE_U32}), got ${String(index)}`);
  }
}

function assertRecordCapacity(views, forDefaults) {
  const { f32, u32, i32 } = views;
  const legacyDouble = views.legacyDouble === true;
  // Legacy untyped doubles (plain arrays, no .buffer): the derived i32
  // aliases u32, so judge capacity by the real f32/u32 lengths only.
  // Round 2 (M89): a memo entry carries a capacity verdict computed at
  // admission (resolveViews / createStyleRecord seed), so the three
  // integer checks here are skipped on the memo path only. The fallback
  // below re-derives the verdict from the live lengths, so any record
  // without a verdict (legacy doubles, bare buffers/views) gets exactly
  // the pre-round-2 verdicts.
  if (views.memoCapacityOk === true) return;
  const short = !isWholeRecordCapacity(u32 && u32.length)
    || !isWholeRecordCapacity(f32 && f32.length)
    || (!legacyDouble && !isWholeRecordCapacity(i32 && i32.length));
  if (short) {
    throw new RangeError(forDefaults
      ? `StyleRecord too short for writeStyleDefaults: need ${STYLE_STRIDE_U32} words per view`
      : `StyleRecord too short: need ${STYLE_STRIDE_U32} words per view`);
  }
}

function writeStyleF32(record, index, value) {
  assertStyleIndex(index);
  const views = resolveViews(record);
  assertRecordCapacity(views, false);
  views.f32[index] = value;
}

function writeStyleU32(record, index, value) {
  assertStyleIndex(index);
  const views = resolveViews(record);
  assertRecordCapacity(views, false);
  views.u32[index] = value >>> 0;
}

function createStyleRecord() {
  const buffer = new ArrayBuffer(STYLE_RECORD_BYTES);
  const rec = {
    buffer,
    f32: new Float32Array(buffer),
    u32: new Uint32Array(buffer),
    i32: new Int32Array(buffer),
  };
  writeStyleDefaultsToViews(rec.f32, rec.u32, rec.i32);
  // Seed the view memo so the very first accessor call on a fresh record
  // already takes the fast path (records are resolved 80x per layout).
  // A fresh record is always a full 80-word record, so the seeded entry
  // carries the capacity verdict (round 2, M89).
  RESOLVED_VIEWS.set(rec, {
    f32: rec.f32, u32: rec.u32, i32: rec.i32, legacyDouble: false,
    buffer, bufferByteLength: buffer.byteLength, memoCapacityOk: true,
  });
  return rec;
}

// Unit-slot word indices in layout order (LEFT_U..MAX_H_U). Hoisted out of
// writeStyleDefaults so the factory path allocates no per-call array.
const UNIT_SLOT_WORDS = Object.freeze([
  STYLE_U32.LEFT_U, STYLE_U32.TOP_U, STYLE_U32.RIGHT_U, STYLE_U32.BOTTOM_U,
  STYLE_U32.WIDTH_U, STYLE_U32.HEIGHT_U, STYLE_U32.MIN_W_U, STYLE_U32.MAX_W_U,
  STYLE_U32.MIN_H_U, STYLE_U32.MAX_H_U,
]);
const UNIT_NONE_WORDS = new Set([STYLE_U32.MAX_W_U, STYLE_U32.MAX_H_U]);

function writeStyleDefaultsToViews(f32, u32, i32) {
  u32.fill(0, 0, STYLE_STRIDE_U32);

  u32[STYLE_U32.DISPLAY] = DISPLAY.BLOCK;
  u32[STYLE_U32.POSITION] = POSITION.STATIC;
  u32[STYLE_U32.BOX_SIZING] = BOX_SIZING.CONTENT_BOX;
  u32[STYLE_U32.BORDER_STYLE] = BORDER_STYLE.NONE;

  for (const word of UNIT_SLOT_WORDS) {
    u32[word] = UNIT_NONE_WORDS.has(word) ? UNIT.NONE : UNIT.AUTO;
    f32[word + 1] = 0;
  }

  f32[STYLE_U32.BG_COLOR_A] = 0;
  f32[STYLE_U32.COLOR_A] = 1;
  f32[STYLE_U32.BORDER_COLOR_A] = 1;
  f32[STYLE_U32.OPACITY] = 1;
  i32[STYLE_U32.Z_INDEX] = 0;

  u32[STYLE_U32.OVERFLOW_X] = OVERFLOW.VISIBLE;
  u32[STYLE_U32.OVERFLOW_Y] = OVERFLOW.VISIBLE;
  u32[STYLE_U32.FLEX_DIR] = FLEX_DIRECTION.ROW;
  u32[STYLE_U32.FLEX_WRAP] = FLEX_WRAP.NOWRAP;
  u32[STYLE_U32.ALIGN_ITEMS] = ALIGN.STRETCH;
  u32[STYLE_U32.JUSTIFY] = JUSTIFY.FLEX_START;
  f32[STYLE_U32.FLEX_GROW] = 0;
  f32[STYLE_U32.FLEX_SHRINK] = 1;

  f32[STYLE_U32.FONT_SIZE] = 16;
  f32[STYLE_U32.LINE_HEIGHT] = 19.2;
  f32[STYLE_U32.FONT_WEIGHT] = 400;

  u32[STYLE_U32.TEXT_ALIGN] = TEXT_ALIGN.LEFT;
  u32[STYLE_U32.WHITE_SPACE] = WHITE_SPACE.NORMAL;
  u32[STYLE_U32.TEXT_TRANSFORM] = TEXT_TRANSFORM.NONE;
  u32[STYLE_U32.VISIBILITY] = VISIBILITY.VISIBLE;
  u32[STYLE_U32.POINTER_EVENTS] = POINTER_EVENTS.AUTO;

  u32[STYLE_U32.GRAD_REF] = AUX_NONE;
  u32[STYLE_U32.BG_IMAGE_RES_ID] = AUX_NONE;
  u32[STYLE_U32.AUX_SHADOW_REF] = AUX_NONE;
  u32[STYLE_U32.TRANSFORM_REF] = AUX_NONE;
  u32[STYLE_U32.FONT_FAMILY_STR_ID] = AUX_NONE;
}

const DISPLAY_NAMES = {
  none: DISPLAY.NONE,
  block: DISPLAY.BLOCK,
  inline: DISPLAY.INLINE,
  'inline-block': DISPLAY.INLINE_BLOCK,
  flex: DISPLAY.FLEX,
  'inline-flex': DISPLAY.INLINE_FLEX,
  grid: DISPLAY.GRID,
  'inline-grid': DISPLAY.INLINE_GRID,
  contents: DISPLAY.CONTENTS,
  table: DISPLAY.TABLE,
  'inline-table': DISPLAY.INLINE_TABLE,
  'table-row-group': DISPLAY.TABLE_ROW_GROUP,
  'table-header-group': DISPLAY.TABLE_HEADER_GROUP,
  'table-footer-group': DISPLAY.TABLE_FOOTER_GROUP,
  'table-row': DISPLAY.TABLE_ROW,
  'table-cell': DISPLAY.TABLE_CELL,
  'table-column-group': DISPLAY.TABLE_COLUMN_GROUP,
  'table-column': DISPLAY.TABLE_COLUMN,
  'table-caption': DISPLAY.TABLE_CAPTION,
};
const POSITION_NAMES = {
  static: POSITION.STATIC,
  relative: POSITION.RELATIVE,
  absolute: POSITION.ABSOLUTE,
  fixed: POSITION.FIXED,
  sticky: POSITION.STICKY,
};
const BOX_SIZING_NAMES = { 'content-box': BOX_SIZING.CONTENT_BOX, 'border-box': BOX_SIZING.BORDER_BOX };
const OVERFLOW_NAMES = {
  visible: OVERFLOW.VISIBLE,
  hidden: OVERFLOW.HIDDEN,
  scroll: OVERFLOW.SCROLL,
  auto: OVERFLOW.AUTO,
  clip: OVERFLOW.CLIP,
};
const FLEX_DIR_NAMES = {
  row: FLEX_DIRECTION.ROW,
  'row-reverse': FLEX_DIRECTION.ROW_REVERSE,
  column: FLEX_DIRECTION.COLUMN,
  'column-reverse': FLEX_DIRECTION.COLUMN_REVERSE,
};
const FLEX_WRAP_NAMES = { nowrap: FLEX_WRAP.NOWRAP, wrap: FLEX_WRAP.WRAP, 'wrap-reverse': FLEX_WRAP.WRAP_REVERSE };
const ALIGN_NAMES = {
  stretch: ALIGN.STRETCH,
  'flex-start': ALIGN.FLEX_START,
  'flex-end': ALIGN.FLEX_END,
  center: ALIGN.CENTER,
  baseline: ALIGN.BASELINE,
  start: ALIGN.START,
  end: ALIGN.END,
  normal: ALIGN.NORMAL,
};
const JUSTIFY_NAMES = {
  'flex-start': JUSTIFY.FLEX_START,
  center: JUSTIFY.CENTER,
  'flex-end': JUSTIFY.FLEX_END,
  'space-between': JUSTIFY.SPACE_BETWEEN,
  'space-around': JUSTIFY.SPACE_AROUND,
  'space-evenly': JUSTIFY.SPACE_EVENLY,
  normal: JUSTIFY.NORMAL,
};
const WHITE_SPACE_NAMES = {
  normal: WHITE_SPACE.NORMAL,
  nowrap: WHITE_SPACE.NOWRAP,
  pre: WHITE_SPACE.PRE,
  'pre-wrap': WHITE_SPACE.PRE_WRAP,
  'pre-line': WHITE_SPACE.PRE_LINE,
};
const UNIT_NAMES = {
  px: UNIT.PX, '%': UNIT.PCT, pct: UNIT.PCT, auto: UNIT.AUTO, em: UNIT.EM,
  rem: UNIT.REM, vw: UNIT.VW, vh: UNIT.VH, none: UNIT.NONE,
};

export function parseLen(spec) {
  if (typeof spec === 'number') return { u: UNIT.PX, v: spec };
  if (typeof spec === 'string') {
    const s = spec.trim().toLowerCase();
    if (s === 'auto') return { u: UNIT.AUTO, v: 0 };
    if (s === 'none') return { u: UNIT.NONE, v: 0 };
    if (s.endsWith('%')) return { u: UNIT.PCT, v: Number(s.slice(0, -1)) };
    if (s.endsWith('px')) return { u: UNIT.PX, v: Number(s.slice(0, -2)) };
    return { u: UNIT.PX, v: Number(s) };
  }
  if (spec && typeof spec === 'object') {
    let u = spec.unit !== undefined ? spec.unit : spec.u;
    if (typeof u === 'string') u = UNIT_NAMES[u.trim().toLowerCase()];
    const v = spec.value !== undefined ? spec.value : spec.v;
    return { u: u === undefined ? UNIT.PX : u, v: Number(v) };
  }
  throw new TypeError('unsupported length spec');
}

function setLen(rec, key, spec) {
  const { u, v } = parseLen(spec);
  writeStyleU32(rec, STYLE_U32[`${key}_U`], u);
  writeStyleF32(rec, STYLE_U32[`${key}_U`] + 1, v);
}

const LEN_PROPS = {
  left: 'LEFT', top: 'TOP', right: 'RIGHT', bottom: 'BOTTOM',
  width: 'WIDTH', height: 'HEIGHT',
  minWidth: 'MIN_W', maxWidth: 'MAX_W', minHeight: 'MIN_H', maxHeight: 'MAX_H',
};
const F32_PROPS = {
  marginTop: 'MT', marginLeft: 'ML', marginRight: 'MR', marginBottom: 'MB',
  paddingTop: 'PT', paddingLeft: 'PL', paddingRight: 'PR', paddingBottom: 'PB',
  borderTop: 'BT', borderLeft: 'BL', borderRight: 'BR', borderBottom: 'BB',
  flexGrow: 'FLEX_GROW', flexShrink: 'FLEX_SHRINK',
  gapX: 'GAP_X', gapY: 'GAP_Y',
  fontSize: 'FONT_SIZE', lineHeight: 'LINE_HEIGHT',
  letterSpacing: 'LETTER_SPACING', fontWeight: 'FONT_WEIGHT', opacity: 'OPACITY',
};
const ENUM_PROPS = {
  display: ['DISPLAY', DISPLAY_NAMES],
  position: ['POSITION', POSITION_NAMES],
  boxSizing: ['BOX_SIZING', BOX_SIZING_NAMES],
  overflowX: ['OVERFLOW_X', OVERFLOW_NAMES],
  overflowY: ['OVERFLOW_Y', OVERFLOW_NAMES],
  flexDirection: ['FLEX_DIR', FLEX_DIR_NAMES],
  flexWrap: ['FLEX_WRAP', FLEX_WRAP_NAMES],
  alignItems: ['ALIGN_ITEMS', ALIGN_NAMES],
  justifyContent: ['JUSTIFY', JUSTIFY_NAMES],
  whiteSpace: ['WHITE_SPACE', WHITE_SPACE_NAMES],
};

const AUTO_MARGIN_KEYS = { marginTop: 'MT', marginLeft: 'ML', marginRight: 'MR', marginBottom: 'MB' };

export function makeStyle(spec = {}) {
  const rec = createStyleRecord();
  for (const [prop, key] of Object.entries(LEN_PROPS)) {
    if (spec[prop] !== undefined) setLen(rec, key, spec[prop]);
  }
  for (const [prop, key] of Object.entries(F32_PROPS)) {
    if (spec[prop] === undefined) continue;
    if (spec[prop] === 'auto' && AUTO_MARGIN_KEYS[prop]) {
      // M557: NaN in the margin float slot marks an auto margin.
      writeStyleF32(rec, STYLE_U32[key], NaN);
    } else {
      writeStyleF32(rec, STYLE_U32[key], spec[prop]);
    }
  }
  for (const [prop, [key, table]] of Object.entries(ENUM_PROPS)) {
    if (spec[prop] === undefined) continue;
    const value = typeof spec[prop] === 'string' ? table[spec[prop]] : spec[prop];
    if (value === undefined) throw new TypeError(`unknown enum value for ${prop}: ${spec[prop]}`);
    writeStyleU32(rec, STYLE_U32[key], value);
  }
  if (spec.padding !== undefined) {
    for (const k of ['PT', 'PL', 'PR', 'PB']) writeStyleF32(rec, STYLE_U32[k], spec.padding);
  }
  if (spec.margin !== undefined) {
    for (const k of ['MT', 'ML', 'MR', 'MB']) writeStyleF32(rec, STYLE_U32[k], spec.margin);
  }
  if (spec.border !== undefined) {
    for (const k of ['BT', 'BL', 'BR', 'BB']) writeStyleF32(rec, STYLE_U32[k], spec.border);
  }
  if (spec.overflow !== undefined) {
    const value = typeof spec.overflow === 'string' ? OVERFLOW_NAMES[spec.overflow] : spec.overflow;
    writeStyleU32(rec, STYLE_U32.OVERFLOW_X, value);
    writeStyleU32(rec, STYLE_U32.OVERFLOW_Y, value);
  }
  // M813: the 80-word record has no aspect-ratio slot; helpers keep the
  // declaration on the record object itself (read via aspectRatioOf).
  if (spec.aspectRatio !== undefined) rec.aspectRatio = spec.aspectRatio;
  return rec;
}

export function el(styleSpec, children = [], extra = {}) {
  const record = styleSpec && styleSpec.__record ? styleSpec.__record : makeStyle(styleSpec || {});
  return Object.assign({ tag: 'DIV', children, record }, extra);
}

export function text(value, styleSpec = {}) {
  return { type: 'text', text: value, record: makeStyle(styleSpec) };
}

export function getStyleRecord(node) {
  return node && node.record ? node.record : null;
}

export function layout(root, options = {}) {
  const { viewport = { width: 800, height: 600 }, ...rest } = options;
  return layoutTree(root, { getStyleRecord, viewport, ...rest });
}

export function charMeasurer(charWidth = 10, lineHeight = 20) {
  const calls = [];
  const fn = (input) => {
    calls.push(input);
    return { width: input.text.length * charWidth, height: lineHeight };
  };
  fn.calls = calls;
  return fn;
}

export function assertClose(actual, expected, eps = 1e-9, message = '') {
  if (Math.abs(actual - expected) > eps) {
    throw new Error(`${message || 'assertClose'}: expected ${expected}, got ${actual}`);
  }
}
