/**
 * 紧凑扁平 StyleRecord 布局契约。
 *
 * 每行 = STYLE_STRIDE_U32(80) 个 uint32 word = 320B，共享同一 ArrayBuffer（80 字为冻结 ABI，
 * 由 contracts.test.mjs 对 STYLE_STRIDE_U32===80 的锁死断言钉住）：
 *   - 整数枚举 / UNIT 单位 / 句柄 ref / flags：用 `rec.u32[index]` 读写；
 *   - float 数值（`_V` 槽位、margin/padding/borderWidth 23..34、颜色、透明度、字号等）：用 `rec.f32[index]` 读写，
 *     或对 u32 数组调 `readStyleF32`（按 IEEE754 位解释，不是把 u32 整数值转成浮点！）；
 *   - Z_INDEX(49)：有符号 int32，用 `readStyleI32` / `writeStyleI32`（或 `rec.i32[49]`）读写。
 *
 * `_U` 槽位存 UNIT 枚举整数、`_V` 槽位存对应 float 数值。
 * 附加变长数据（多重阴影、transform 矩阵、渐变 stops）存侧表，由 AUX_SHADOW_REF / TRANSFORM_REF / GRAD_REF
 * 存句柄索引，无引用时为 AUX_NONE (0xFFFFFFFF)。
 * transform 2D 矩阵约定为 6 元组 `[a, b, c, d, tx, ty]`，对应 CSS `matrix(a, b, c, d, e, f)`（tx=e, ty=f）。
 *
 * 记录层没有 transform-origin / text-stroke / animation / grid / table-* 算法槽：这些
 * 语义以旁路侧表 shape 契约随记录同行（见 ./side-records.mjs）。不往记录加槽的原因是
 * 80 字 ABI 已冻结且既存 80-word 记录必须继续被接受；加槽迁移需另立任务同步
 * 全部锁死断言、二进制布局与 Rust 侧，本任务只做加性旁路契约。
 * DISPLAY（word 0）在 M709 追加 table-* 显示类型枚举值（9..18，见下）；80 字步长与
 * 既存 0..8 编号不变，air-layout 在 layoutTable 专项前把 table-* 统一降级为 BLOCK 流。
 */

export const STYLE_STRIDE_U32 = 80;
export const STYLE_RECORD_BYTES = STYLE_STRIDE_U32 * 4;
export const AUX_NONE = 0xffffffff;
export const TRANSFORM_MATRIX_LEN = 6;

/**
 * DISPLAY 枚举：0..8 为既存值（M709 前），9..18 为 M709 追加的 CSS Table 显示类型，
 * 顺序沿用 CSS Display Module Level 3（table, inline-table, table-row-group,
 * table-header-group, table-footer-group, table-row, table-cell,
 * table-column-group, table-column, table-caption）。所有值存于 STYLE_U32.DISPLAY（word 0）
 * 的 u32 槽，不改变 80 字步长；air-layout 当前把 table-* 统一降级为块流，
 * 完整表格算法由后续 layoutTable 专项落地。
 */
export const DISPLAY = Object.freeze({
  NONE: 0, BLOCK: 1, INLINE: 2, INLINE_BLOCK: 3, FLEX: 4, INLINE_FLEX: 5,
  GRID: 6, INLINE_GRID: 7, CONTENTS: 8,
  TABLE: 9, INLINE_TABLE: 10, TABLE_ROW_GROUP: 11, TABLE_HEADER_GROUP: 12,
  TABLE_FOOTER_GROUP: 13, TABLE_ROW: 14, TABLE_CELL: 15,
  TABLE_COLUMN_GROUP: 16, TABLE_COLUMN: 17, TABLE_CAPTION: 18,
});
export const POSITION = Object.freeze({
  STATIC: 0, RELATIVE: 1, ABSOLUTE: 2, FIXED: 3, STICKY: 4,
});
export const UNIT = Object.freeze({
  PX: 0, PCT: 1, AUTO: 2, EM: 3, REM: 4, VW: 5, VH: 6, NONE: 7,
});
export const OVERFLOW = Object.freeze({
  VISIBLE: 0, HIDDEN: 1, SCROLL: 2, AUTO: 3, CLIP: 4,
});
export const FLEX_DIRECTION = Object.freeze({
  ROW: 0, ROW_REVERSE: 1, COLUMN: 2, COLUMN_REVERSE: 3,
});
export const FLEX_WRAP = Object.freeze({
  NOWRAP: 0, WRAP: 1, WRAP_REVERSE: 2,
});
export const ALIGN = Object.freeze({
  STRETCH: 0, FLEX_START: 1, FLEX_END: 2, CENTER: 3, BASELINE: 4, START: 5, END: 6, NORMAL: 7,
});
export const JUSTIFY = Object.freeze({
  FLEX_START: 0, CENTER: 1, FLEX_END: 2, SPACE_BETWEEN: 3, SPACE_AROUND: 4, SPACE_EVENLY: 5, NORMAL: 6,
});
export const TEXT_ALIGN = Object.freeze({
  LEFT: 0, CENTER: 1, RIGHT: 2, JUSTIFY: 3, START: 4, END: 5,
});
export const WHITE_SPACE = Object.freeze({
  NORMAL: 0, NOWRAP: 1, PRE: 2, PRE_WRAP: 3, PRE_LINE: 4,
});
export const TEXT_TRANSFORM = Object.freeze({
  NONE: 0, UPPERCASE: 1, LOWERCASE: 2, CAPITALIZE: 3,
});
export const VISIBILITY = Object.freeze({
  VISIBLE: 0, HIDDEN: 1, COLLAPSE: 2,
});
export const POINTER_EVENTS = Object.freeze({
  AUTO: 0, NONE: 1,
});
export const BOX_SIZING = Object.freeze({
  CONTENT_BOX: 0, BORDER_BOX: 1,
});
export const BORDER_STYLE = Object.freeze({
  NONE: 0, SOLID: 1, DASHED: 2, DOTTED: 3,
});

/**
 * transform-origin 的旁路语义枚举（shape 契约见 ./side-records.mjs）。
 * 0 表示未声明，回退 CSS 默认 50% 50% 盒中心；它不是 top-left 的表达。
 * 单关键字条目（TOP_LEFT 等 1..9）对应 keywords 对的一种写法，LENGTH_PAIR
 * 对应 lengths 对；整数值只为二进制侧表预留编号。JS 侧契约与 air-input
 * resolveTransformOrigin 的实际输出形对齐，是已解析的盒内像素 `{ x, y }`
 * （有限数），而不是这些枚举整数。
 */
export const TRANSFORM_ORIGIN = Object.freeze({
  DEFAULT_CENTER: 0,
  TOP_LEFT: 1,
  TOP: 2,
  TOP_RIGHT: 3,
  LEFT: 4,
  CENTER: 5,
  RIGHT: 6,
  BOTTOM_LEFT: 7,
  BOTTOM: 8,
  BOTTOM_RIGHT: 9,
  LENGTH_PAIR: 10,
});

/**
 * grid-auto-flow 的旁路语义枚举（shape 契约见 ./side-records.mjs）。
 * 字符串值域与 air-style values.mjs 的 parseGridAutoFlow 输出逐字对齐。
 */
export const GRID_AUTO_FLOW = Object.freeze({
  ROW: 0,
  ROW_DENSE: 1,
  COLUMN: 2,
  COLUMN_DENSE: 3,
});

/**
 * Grid 轨道类型的旁路枚举：键 ↔ air-style values.mjs parseSingleTrack /
 * parseGridTrackList 的 type 字符串逐一对应（length/fr/auto/min-content/
 * max-content/minmax/fit-content/repeat/line-names）。JS 侧表记录仍用 type
 * 字符串，本枚举只为二进制侧表预留整数编号；side-records 导出
 * GRID_TRACK_KIND_NAMES 并由 validateAllContracts 校验与本枚举 1:1 对应。
 */
export const GRID_TRACK_KIND = Object.freeze({
  LENGTH: 0,
  FR: 1,
  AUTO: 2,
  MIN_CONTENT: 3,
  MAX_CONTENT: 4,
  MINMAX: 5,
  FIT_CONTENT: 6,
  REPEAT: 7,
  LINE_NAMES: 8,
});

export const STYLE_U32 = Object.freeze({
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

/**
 * 每个 STYLE_U32 字段的存储类型：
 *   'enum'  -> u32 枚举值（对应 STYLE_FIELD_ENUM[name]）
 *   'unit'  -> u32 UNIT 枚举值
 *   'float' -> f32 浮点位（margin/padding/borderWidth 23..34 存 float px；`_V` 存 float 值）
 *   'int32' -> i32 有符号整数（Z_INDEX）
 *   'ref'   -> u32 侧表句柄 / 资源或字符串 id（AUX_NONE / AIR_NIL_INDEX 表示无）
 *   'u32'   -> 通用 u32（FLAGS 位掩码，非侧表句柄，默认值 0，不适用 AUX_NONE）
 */
export const STYLE_U32_KIND = Object.freeze({
  DISPLAY: 'enum',
  POSITION: 'enum',
  LEFT_U: 'unit',
  LEFT_V: 'float',
  TOP_U: 'unit',
  TOP_V: 'float',
  RIGHT_U: 'unit',
  RIGHT_V: 'float',
  BOTTOM_U: 'unit',
  BOTTOM_V: 'float',
  WIDTH_U: 'unit',
  WIDTH_V: 'float',
  HEIGHT_U: 'unit',
  HEIGHT_V: 'float',
  MIN_W_U: 'unit',
  MIN_W_V: 'float',
  MAX_W_U: 'unit',
  MAX_W_V: 'float',
  MIN_H_U: 'unit',
  MIN_H_V: 'float',
  MAX_H_U: 'unit',
  MAX_H_V: 'float',
  BOX_SIZING: 'enum',
  MT: 'float',
  ML: 'float',
  MR: 'float',
  MB: 'float',
  PT: 'float',
  PL: 'float',
  PR: 'float',
  PB: 'float',
  BT: 'float',
  BL: 'float',
  BR: 'float',
  BB: 'float',
  BORDER_STYLE: 'enum',
  BG_COLOR_R: 'float',
  BG_COLOR_G: 'float',
  BG_COLOR_B: 'float',
  BG_COLOR_A: 'float',
  COLOR_R: 'float',
  COLOR_G: 'float',
  COLOR_B: 'float',
  COLOR_A: 'float',
  RADIUS_TL: 'float',
  RADIUS_TR: 'float',
  RADIUS_BR: 'float',
  RADIUS_BL: 'float',
  OPACITY: 'float',
  Z_INDEX: 'int32',
  OVERFLOW_X: 'enum',
  OVERFLOW_Y: 'enum',
  FLEX_DIR: 'enum',
  FLEX_WRAP: 'enum',
  ALIGN_ITEMS: 'enum',
  JUSTIFY: 'enum',
  FLEX_GROW: 'float',
  FLEX_SHRINK: 'float',
  GAP_X: 'float',
  GAP_Y: 'float',
  FONT_SIZE: 'float',
  LINE_HEIGHT: 'float',
  LETTER_SPACING: 'float',
  FONT_WEIGHT: 'float',
  TEXT_ALIGN: 'enum',
  WHITE_SPACE: 'enum',
  TEXT_TRANSFORM: 'enum',
  VISIBILITY: 'enum',
  POINTER_EVENTS: 'enum',
  GRAD_REF: 'ref',
  BG_IMAGE_RES_ID: 'ref',
  BORDER_COLOR_R: 'float',
  BORDER_COLOR_G: 'float',
  BORDER_COLOR_B: 'float',
  BORDER_COLOR_A: 'float',
  AUX_SHADOW_REF: 'ref',
  TRANSFORM_REF: 'ref',
  BACKDROP_BLUR: 'float',
  FONT_FAMILY_STR_ID: 'ref',
  FLAGS: 'u32',
});

export const STYLE_FIELD_ENUM = Object.freeze({
  DISPLAY,
  POSITION,
  BOX_SIZING,
  BORDER_STYLE,
  OVERFLOW_X: OVERFLOW,
  OVERFLOW_Y: OVERFLOW,
  FLEX_DIR: FLEX_DIRECTION,
  FLEX_WRAP: FLEX_WRAP,
  ALIGN_ITEMS: ALIGN,
  JUSTIFY,
  TEXT_ALIGN,
  WHITE_SPACE,
  TEXT_TRANSFORM,
  VISIBILITY,
  POINTER_EVENTS,
  LEFT_U: UNIT,
  TOP_U: UNIT,
  RIGHT_U: UNIT,
  BOTTOM_U: UNIT,
  WIDTH_U: UNIT,
  HEIGHT_U: UNIT,
  MIN_W_U: UNIT,
  MAX_W_U: UNIT,
  MIN_H_U: UNIT,
  MAX_H_U: UNIT,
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

export function readStyleF32(record, index) {
  assertStyleIndex(index);
  const views = resolveViews(record);
  assertRecordCapacity(views, false);
  return views.f32[index];
}

export function writeStyleF32(record, index, value) {
  assertStyleIndex(index);
  const views = resolveViews(record);
  assertRecordCapacity(views, false);
  views.f32[index] = value;
}

export function readStyleU32(record, index) {
  assertStyleIndex(index);
  const views = resolveViews(record);
  assertRecordCapacity(views, false);
  return views.u32[index];
}

export function writeStyleU32(record, index, value) {
  assertStyleIndex(index);
  const views = resolveViews(record);
  assertRecordCapacity(views, false);
  views.u32[index] = value >>> 0;
}

export function readStyleI32(record, index) {
  assertStyleIndex(index);
  const views = resolveViews(record);
  assertRecordCapacity(views, false);
  return views.i32[index];
}

export function writeStyleI32(record, index, value) {
  assertStyleIndex(index);
  const views = resolveViews(record);
  assertRecordCapacity(views, false);
  views.i32[index] = value | 0;
}

export function createStyleRecord() {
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

export function writeStyleDefaults(record) {
  const views = resolveViews(record);
  assertRecordCapacity(views, true);
  const { f32, u32, i32 } = views;
  writeStyleDefaultsToViews(f32, u32, i32);
  return record;
}
