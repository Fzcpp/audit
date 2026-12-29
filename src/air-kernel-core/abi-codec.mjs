/**
 * Unified core ABI codec: pure-JS little-endian encode/decode helpers.
 *
 * Conventions mirrored from the Rust crates (all values little-endian,
 * 4-byte aligned struct offsets, fail-closed validation before any copy):
 *   - `crates/audit-layout-kernel/src/v2_abi.rs`: V2_ABI_VERSION (2),
 *     header FULL/INCREMENTAL flags, the 48 B `V2AbiHeader` field order,
 *     capability bits `V2_ABI_CAP_*`, capacity limits (64 MiB max bytes,
 *     1<<20 nodes/text runs, 131072 styles), patch mask bits, selector
 *     kinds, text encodings, and the 52/36/8/72/116-byte descriptor
 *     layouts (`V2AbiNodePatchDesc`, `V2AbiNewRowDesc`,
 *     `V2AbiRowSelectorDesc`, `V2AbiTextRunDesc`, `V2AbiDeltaDesc`).
 *   - `crates/audit-style-kernel/src/abi.rs` (ABI version 1) and
 *     `crates/audit-render-plan-kernel/src/lib.rs` (ABI version 3) only
 *     contribute their per-kernel `*_abi_version` constants; the unified
 *     header version is the layout ABI version (2).
 *
 * The unified header appends `capabilities` + `arena_ptr`/`arena_len` +
 * `reserved` after the 48-byte layout header, so bytes 0..48 stay
 * layout-header compatible. Descriptors carry wasm-linear-memory style
 * pointer+count pairs; this codec validates types, ranges, alignment,
 * checked size arithmetic, and reserved/boolean words, and (when an
 * `arenaByteLength` is supplied) that every pointer range fits the arena.
 * It never dereferences pointers. No imports (browser/wx safe).
 */

export const ABI_VERSION = 2;
export const LAYOUT_ABI_VERSION = 2;
export const AIR_STYLE_ABI_VERSION = 1;
export const AIR_RENDER_ABI_VERSION = 3;

export const FONT_ASSET_NONE = 0xffffffff;

export const HEADER_FLAG_FULL = 1 << 0;
export const HEADER_FLAG_INCREMENTAL = 1 << 1;
export const HEADER_KNOWN_FLAGS = HEADER_FLAG_FULL | HEADER_FLAG_INCREMENTAL;

export const LAYOUT_HEADER_BYTES = 48;
export const UNIFIED_HEADER_BYTES = 64;
export const UNIFIED_HEADER_WORDS = 16;

export const CAP_OUTPUT_REUSE = 1 << 0;
export const CAP_OUTPUT_CHANGED_ROWS = 1 << 1;
export const CAP_DRIVER_OUTPUT_REUSE = 1 << 2;
export const CAP_MEASURE_MEMO = 1 << 3;
export const CAP_MEMO_BUDGETS = 1 << 4;
export const KNOWN_CAPABILITIES =
  CAP_OUTPUT_REUSE |
  CAP_OUTPUT_CHANGED_ROWS |
  CAP_DRIVER_OUTPUT_REUSE |
  CAP_MEASURE_MEMO |
  CAP_MEMO_BUDGETS;
export const CAPABILITY_NAMES = Object.freeze([
  'OUTPUT_REUSE',
  'OUTPUT_CHANGED_ROWS',
  'DRIVER_OUTPUT_REUSE',
  'MEASURE_MEMO',
  'MEMO_BUDGETS',
]);

export const MAX_BYTES = 64 * 1024 * 1024;
export const MAX_NODES = 1 << 20;
export const MAX_STYLES = MAX_BYTES / 512;
export const MAX_TEXT_RUNS = 1 << 20;
export const MAX_VIEWPORT_DIMENSION = 100000;
export const STYLE_STRIDE_WORDS = 128;
export const STYLE_STRIDE_BYTES = STYLE_STRIDE_WORDS * 4;
export const MAX_SPAN = 0xffff;

export const PATCH_PARENT_INDEX = 1 << 0;
export const PATCH_STYLE_ID = 1 << 1;
export const PATCH_FLAGS = 1 << 2;
export const PATCH_TEXT_RUN_ID = 1 << 3;
export const PATCH_INTRINSIC_W = 1 << 4;
export const PATCH_INTRINSIC_H = 1 << 5;
export const PATCH_COL_SPAN = 1 << 6;
export const PATCH_ROW_SPAN = 1 << 7;
export const PATCH_EXTERNAL_NODE_ID = 1 << 8;
export const PATCH_KNOWN_MASK =
  PATCH_PARENT_INDEX |
  PATCH_STYLE_ID |
  PATCH_FLAGS |
  PATCH_TEXT_RUN_ID |
  PATCH_INTRINSIC_W |
  PATCH_INTRINSIC_H |
  PATCH_COL_SPAN |
  PATCH_ROW_SPAN |
  PATCH_EXTERNAL_NODE_ID;

export const SELECTOR_ROW = 0;
export const SELECTOR_EXTERNAL = 1;

export const TEXT_ENCODING_UTF8 = 0;
export const TEXT_ENCODING_UTF16LE = 1;
export const TEXT_ENCODING_UTF16BE = 2;

export const PATCH_DESC_BYTES = 52;
export const NEW_ROW_DESC_BYTES = 36;
export const ROW_SELECTOR_DESC_BYTES = 8;
export const TEXT_RUN_DESC_BYTES = 72;
export const DELTA_DESC_BYTES = 116;

/** Stable u32 statuses mirroring `V2_ABI_ERR_*` in `v2_abi.rs`. */
export const ABI_ERROR = Object.freeze({
  OK: 0,
  INVALID_ABI_VERSION: 1,
  UNKNOWN_HEADER_FLAGS: 2,
  HEADER_FLAG_MODE: 3,
  INVALID_VIEWPORT: 4,
  INVALID_ROOT_FONT_SIZE: 5,
  INVALID_DPR: 6,
  INVALID_SCROLL: 7,
  HEADER_COUNT_MISMATCH: 8,
  NULL_POINTER: 29,
  MISALIGNED_POINTER: 30,
  CAPACITY_EXCEEDED: 31,
  INVALID_RECORD: 36,
});

/** Byte offsets of the unified header words (little-endian, 4 B each). */
export const UNIFIED_HEADER_OFFSETS = Object.freeze({
  ABI_VERSION: 0,
  FLAGS: 4,
  VIEWPORT_W: 8,
  VIEWPORT_H: 12,
  ROOT_FONT_SIZE: 16,
  NODE_COUNT: 20,
  STYLE_COUNT: 24,
  TEXT_RUN_COUNT: 28,
  FONT_ASSET_ID: 32,
  SCROLL_X: 36,
  SCROLL_Y: 40,
  DPR: 44,
  CAPABILITIES: 48,
  ARENA_PTR: 52,
  ARENA_LEN: 56,
  RESERVED: 60,
});

export class AbiCodecError extends Error {
  constructor(code, abiStatus, message) {
    super(message);
    this.name = 'AbiCodecError';
    this.code = code;
    this.abiStatus = abiStatus;
  }
}

const U32_MAX = 0xffffffff;
const I32_MIN = -2147483648;
const I32_MAX = 2147483647;

function fail(code, abiStatus, message) {
  throw new AbiCodecError(code, abiStatus, message);
}

function invalidRecord(message) {
  fail('INVALID_RECORD', ABI_ERROR.INVALID_RECORD, message);
}

function capacityExceeded(message) {
  fail('CAPACITY_EXCEEDED', ABI_ERROR.CAPACITY_EXCEEDED, message);
}

function assertPlainObject(value, what) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    fail('INVALID_TYPE', ABI_ERROR.INVALID_RECORD, `${what} must be a plain object`);
  }
  return value;
}

function readNumberField(obj, key, what, code = 'INVALID_RECORD', status = ABI_ERROR.INVALID_RECORD) {
  let value;
  try {
    value = obj[key];
  } catch {
    fail(code, status, `${what}.${key} must be readable`);
  }
  if (typeof value !== 'number') {
    fail(code, status, `${what}.${key} must be a number, got ${String(value)}`);
  }
  return value;
}

function u32Field(obj, key, what, fallback) {
  let value;
  try {
    value = obj[key];
  } catch {
    invalidRecord(`${what}.${key} must be readable`);
  }
  if (value === undefined && fallback !== undefined) return fallback;
  if (!Number.isInteger(value) || value < 0 || value > U32_MAX) {
    invalidRecord(`${what}.${key} must be a uint32, got ${String(value)}`);
  }
  return value === 0 ? 0 : value;
}

function i32Field(obj, key, what) {
  let value;
  try {
    value = obj[key];
  } catch {
    invalidRecord(`${what}.${key} must be readable`);
  }
  if (!Number.isInteger(value) || value < I32_MIN || value > I32_MAX) {
    invalidRecord(`${what}.${key} must be an int32, got ${String(value)}`);
  }
  return value;
}

/**
 * Largest finite f32 (FLT_MAX). A finite JS double can still overflow f32
 * (e.g. 1e300 rounds to Infinity), so encode-side checks must verify the
 * f32-rounded value too; otherwise encode succeeds and decode rejects.
 */
const F32_MAX = 3.4028234663852886e38;

function f32Field(obj, key, what, { allowNaN = false } = {}) {
  const value = readNumberField(obj, key, what);
  if (Number.isNaN(value)) {
    if (!allowNaN) invalidRecord(`${what}.${key} must be finite, got NaN`);
  } else if (!Number.isFinite(value) || !Number.isFinite(Math.fround(value))) {
    invalidRecord(`${what}.${key} must be finite within f32 range (|value| <= ${F32_MAX}), got ${String(value)}`);
  }
  return value;
}

function reservedField(obj, what) {
  let value;
  try {
    value = obj._reserved === undefined ? obj.reserved : obj._reserved;
  } catch {
    invalidRecord(`${what}._reserved must be readable`);
  }
  if (value === undefined || value === 0) return 0;
  invalidRecord(`${what}._reserved must be 0, got ${String(value)}`);
}

function normalizeOptions(options, what) {
  if (options === undefined || options === null) return {};
  if (typeof options !== 'object' || Array.isArray(options)) {
    invalidRecord(`${what} options must be a plain object`);
  }
  return options;
}

function arenaByteLengthOf(options, what) {
  const value = options.arenaByteLength;
  if (value === undefined || value === null) return null;
  if (!Number.isInteger(value) || value < 0 || value > Number.MAX_SAFE_INTEGER) {
    invalidRecord(`${what} options.arenaByteLength must be a non-negative integer, got ${String(value)}`);
  }
  return value;
}

// ---------------------------------------------------------------------------
// Checked arithmetic, alignment, pointer ranges
// ---------------------------------------------------------------------------

export function checkedAdd(a, b, what = 'value') {
  if (!Number.isSafeInteger(a) || !Number.isSafeInteger(b) || a < 0 || b < 0) {
    invalidRecord(`${what} operands must be non-negative safe integers, got ${String(a)} + ${String(b)}`);
  }
  const result = a + b;
  if (!Number.isSafeInteger(result)) {
    fail('OVERFLOW', ABI_ERROR.CAPACITY_EXCEEDED, `${what} addition overflow: ${a} + ${b}`);
  }
  return result;
}

export function checkedAddU32(a, b, what = 'value') {
  if (!Number.isInteger(a) || a < 0 || a > U32_MAX || !Number.isInteger(b) || b < 0 || b > U32_MAX) {
    invalidRecord(`${what} operands must be uint32 values, got ${String(a)} + ${String(b)}`);
  }
  const result = a + b;
  if (result > U32_MAX) {
    fail('OVERFLOW', ABI_ERROR.CAPACITY_EXCEEDED, `${what} uint32 overflow: ${a} + ${b}`);
  }
  return result;
}

export function checkedMul(a, b, what = 'value') {
  if (!Number.isSafeInteger(a) || !Number.isSafeInteger(b) || a < 0 || b < 0) {
    invalidRecord(`${what} operands must be non-negative safe integers, got ${String(a)} * ${String(b)}`);
  }
  const result = a * b;
  if (!Number.isSafeInteger(result)) {
    fail('OVERFLOW', ABI_ERROR.CAPACITY_EXCEEDED, `${what} multiplication overflow: ${a} * ${b}`);
  }
  return result;
}

/** `count * stride` with overflow check and a byte limit (default MAX_BYTES). */
export function checkedByteLength(count, stride, what = 'table', limit = MAX_BYTES) {
  if (!Number.isSafeInteger(limit) || limit < 0) {
    invalidRecord(`${what} limit must be a non-negative safe integer, got ${String(limit)}`);
  }
  const bytes = checkedMul(count, stride, what);
  if (bytes > limit) {
    capacityExceeded(`${what} byte length ${bytes} exceeds limit ${limit}`);
  }
  return bytes;
}

function assertAlignment(alignment, what) {
  if (!Number.isSafeInteger(alignment) || alignment <= 0 || (alignment & (alignment - 1)) !== 0) {
    invalidRecord(`${what} alignment must be a positive power of two, got ${String(alignment)}`);
  }
  return alignment;
}

export function isAligned(value, alignment, what = 'pointer') {
  assertAlignment(alignment, what);
  if (!Number.isSafeInteger(value) || value < 0) {
    invalidRecord(`${what} must be a non-negative safe integer, got ${String(value)}`);
  }
  return value % alignment === 0;
}

export function alignUp(value, alignment, what = 'offset') {
  assertAlignment(alignment, what);
  if (!Number.isSafeInteger(value) || value < 0) {
    invalidRecord(`${what} must be a non-negative safe integer, got ${String(value)}`);
  }
  const remainder = value % alignment;
  if (remainder === 0) return value;
  return checkedAdd(value, alignment - remainder, what);
}

/**
 * Validate a wasm-style `ptr + byteLength` range without dereferencing it.
 * Empty ranges skip null/alignment/arena checks, mirroring the Rust ABI
 * `len == 0` fast path (`air_style_*::input_slice`).
 */
export function validatePointerRange(ptr, byteLength, options = {}) {
  const opts = normalizeOptions(options, 'pointer range');
  const what = opts.what === undefined ? 'pointer range' : String(opts.what);
  const alignment = opts.alignment === undefined ? 4 : opts.alignment;
  assertAlignment(alignment, what);
  if (!Number.isInteger(ptr) || ptr < 0 || ptr > U32_MAX) {
    invalidRecord(`${what} pointer must be a uint32, got ${String(ptr)}`);
  }
  if (!Number.isSafeInteger(byteLength) || byteLength < 0) {
    invalidRecord(`${what} byte length must be a non-negative safe integer, got ${String(byteLength)}`);
  }
  if (byteLength > MAX_BYTES) {
    capacityExceeded(`${what} byte length ${byteLength} exceeds limit ${MAX_BYTES}`);
  }
  if (byteLength === 0) return true;
  if (ptr === 0) {
    fail('NULL_POINTER', ABI_ERROR.NULL_POINTER, `${what} is null with byte length ${byteLength}`);
  }
  if (ptr % alignment !== 0) {
    fail('MISALIGNED_POINTER', ABI_ERROR.MISALIGNED_POINTER, `${what} pointer ${ptr} is not ${alignment}-byte aligned`);
  }
  const end = ptr + byteLength;
  if (end > U32_MAX) {
    fail('OVERFLOW', ABI_ERROR.CAPACITY_EXCEEDED, `${what} range [${ptr}, ${end}) overflows uint32`);
  }
  const arenaByteLength = arenaByteLengthOf(opts, what);
  if (arenaByteLength !== null && end > arenaByteLength) {
    fail('OUT_OF_BOUNDS', ABI_ERROR.CAPACITY_EXCEEDED, `${what} range [${ptr}, ${end}) exceeds arena byte length ${arenaByteLength}`);
  }
  return true;
}

function checkTableRange(ptr, count, stride, alignment, limit, what, arenaByteLength) {
  if (count > limit) {
    capacityExceeded(`${what} count ${count} exceeds limit ${limit}`);
  }
  const byteLength = checkedByteLength(count, stride, what);
  if (count === 0) return byteLength;
  validatePointerRange(ptr, byteLength, { alignment, arenaByteLength, what });
  return byteLength;
}

// ---------------------------------------------------------------------------
// Capability bit helpers
// ---------------------------------------------------------------------------

function assertCapabilityBits(bits, what = 'capabilities') {
  if (!Number.isInteger(bits) || bits < 0 || bits > U32_MAX) {
    invalidRecord(`${what} must be a uint32 bitmask, got ${String(bits)}`);
  }
  const unknown = (bits & ~KNOWN_CAPABILITIES) >>> 0;
  if (unknown !== 0) {
    fail('UNKNOWN_CAPABILITIES', ABI_ERROR.INVALID_RECORD, `${what} contain unknown bits ${unknown}`);
  }
  return bits >>> 0;
}

export function validateCapabilities(bits) {
  return assertCapabilityBits(bits);
}

export function hasCapability(bits, capability) {
  assertCapabilityBits(bits);
  if (!Number.isInteger(capability) || capability <= 0 || capability > U32_MAX ||
      (capability & (capability - 1)) !== 0 || (capability & ~KNOWN_CAPABILITIES) !== 0) {
    invalidRecord(`capability must be a single known capability bit, got ${String(capability)}`);
  }
  return (bits & capability) !== 0;
}

export function requireCapabilities(bits, required) {
  assertCapabilityBits(bits);
  assertCapabilityBits(required, 'required capabilities');
  const missing = (required & ~bits) >>> 0;
  if (missing !== 0) {
    fail('MISSING_CAPABILITIES', ABI_ERROR.INVALID_RECORD,
      `missing required capabilities ${missing} (${capabilitiesToNames(missing).join(', ')})`);
  }
  return bits >>> 0;
}

export function capabilitiesToNames(bits) {
  assertCapabilityBits(bits);
  const names = [];
  for (let i = 0; i < CAPABILITY_NAMES.length; i++) {
    if ((bits & (1 << i)) !== 0) names.push(CAPABILITY_NAMES[i]);
  }
  return names;
}

export function capabilitiesFromNames(names) {
  if (!Array.isArray(names)) {
    invalidRecord('capability names must be an array');
  }
  let bits = 0;
  for (const name of names) {
    const index = CAPABILITY_NAMES.indexOf(name);
    if (index < 0) {
      invalidRecord(`unknown capability name ${String(name)}`);
    }
    bits |= 1 << index;
  }
  return bits >>> 0;
}

export function hasPatchField(fieldMask, fieldBit) {
  if (!Number.isInteger(fieldMask) || fieldMask < 0 || fieldMask > U32_MAX) {
    invalidRecord(`patch field mask must be a uint32, got ${String(fieldMask)}`);
  }
  if (!Number.isInteger(fieldBit) || fieldBit <= 0 || fieldBit > U32_MAX ||
      (fieldBit & (fieldBit - 1)) !== 0 || (fieldBit & ~PATCH_KNOWN_MASK) !== 0) {
    invalidRecord(`patch field bit must be a single known patch bit, got ${String(fieldBit)}`);
  }
  return (fieldMask & fieldBit) !== 0;
}

// ---------------------------------------------------------------------------
// Little-endian primitives (bounds-checked; struct alignment is enforced
// by the descriptor/header decoders, not here)
// ---------------------------------------------------------------------------

function asBytes(bytes, what = 'bytes') {
  if (bytes instanceof Uint8Array) return bytes;
  if (bytes instanceof ArrayBuffer) return new Uint8Array(bytes);
  if (ArrayBuffer.isView(bytes)) {
    return new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  }
  fail('INVALID_TYPE', ABI_ERROR.INVALID_RECORD, `${what} must be a Uint8Array, ArrayBuffer, or typed-array view`);
}

function dataViewOf(bytes, what) {
  const u8 = asBytes(bytes, what);
  return { u8, dv: new DataView(u8.buffer, u8.byteOffset, u8.byteLength) };
}

function assertReadRange(u8, offset, width, what) {
  if (!Number.isSafeInteger(offset) || offset < 0) {
    invalidRecord(`${what} offset must be a non-negative safe integer, got ${String(offset)}`);
  }
  if (offset + width > u8.byteLength) {
    fail('TRUNCATED', ABI_ERROR.INVALID_RECORD,
      `${what} truncated: need ${width} bytes at offset ${offset}, have ${u8.byteLength} bytes total`);
  }
}

function assertWriteRange(u8, offset, width, what) {
  if (!Number.isSafeInteger(offset) || offset < 0) {
    invalidRecord(`${what} offset must be a non-negative safe integer, got ${String(offset)}`);
  }
  if (offset + width > u8.byteLength) {
    fail('TRUNCATED', ABI_ERROR.INVALID_RECORD,
      `${what} write of ${width} bytes at offset ${offset} exceeds buffer length ${u8.byteLength}`);
  }
}

export function readU32LE(bytes, offset) {
  const { u8, dv } = dataViewOf(bytes, 'u32 read');
  assertReadRange(u8, offset, 4, 'u32 read');
  return dv.getUint32(offset, true);
}

export function readI32LE(bytes, offset) {
  const { u8, dv } = dataViewOf(bytes, 'i32 read');
  assertReadRange(u8, offset, 4, 'i32 read');
  return dv.getInt32(offset, true);
}

export function readF32LE(bytes, offset) {
  const { u8, dv } = dataViewOf(bytes, 'f32 read');
  assertReadRange(u8, offset, 4, 'f32 read');
  return dv.getFloat32(offset, true);
}

export function writeU32LE(bytes, offset, value) {
  const { u8, dv } = dataViewOf(bytes, 'u32 write');
  if (!Number.isInteger(value) || value < 0 || value > U32_MAX) {
    invalidRecord(`u32 write value must be a uint32, got ${String(value)}`);
  }
  assertWriteRange(u8, offset, 4, 'u32 write');
  dv.setUint32(offset, value >>> 0, true);
  return u8;
}

export function writeI32LE(bytes, offset, value) {
  const { u8, dv } = dataViewOf(bytes, 'i32 write');
  if (!Number.isInteger(value) || value < I32_MIN || value > I32_MAX) {
    invalidRecord(`i32 write value must be an int32, got ${String(value)}`);
  }
  assertWriteRange(u8, offset, 4, 'i32 write');
  dv.setInt32(offset, value, true);
  return u8;
}

export function writeF32LE(bytes, offset, value) {
  const { u8, dv } = dataViewOf(bytes, 'f32 write');
  if (typeof value !== 'number') {
    invalidRecord(`f32 write value must be a number, got ${String(value)}`);
  }
  assertWriteRange(u8, offset, 4, 'f32 write');
  dv.setFloat32(offset, value, true);
  return u8;
}

function structView(bytes, offset, size, what) {
  const { u8, dv } = dataViewOf(bytes, what);
  if (!Number.isSafeInteger(offset) || offset < 0) {
    invalidRecord(`${what} offset must be a non-negative safe integer, got ${String(offset)}`);
  }
  if (offset % 4 !== 0) {
    fail('MISALIGNED_POINTER', ABI_ERROR.MISALIGNED_POINTER, `${what} offset ${offset} is not 4-byte aligned`);
  }
  if (offset + size > u8.byteLength) {
    fail('TRUNCATED', ABI_ERROR.INVALID_RECORD,
      `${what} truncated: need ${size} bytes at offset ${offset}, have ${u8.byteLength} bytes total`);
  }
  return { u8, dv };
}

function newStructBytes(size) {
  return new Uint8Array(size);
}

function structDataView(u8) {
  return new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
}

// ---------------------------------------------------------------------------
// Unified header (64 B; first 48 B are the layout V2AbiHeader fields)
// ---------------------------------------------------------------------------

export function validateHeader(header, options = {}) {
  const opts = normalizeOptions(options, 'header');
  const arenaByteLength = arenaByteLengthOf(opts, 'header');
  const h = assertPlainObject(header, 'header');
  const out = {};

  const abiVersion = u32Field(h, 'abiVersion', 'header', ABI_VERSION);
  if (abiVersion !== ABI_VERSION) {
    fail('INVALID_ABI_VERSION', ABI_ERROR.INVALID_ABI_VERSION,
      `unsupported unified ABI version ${abiVersion}, expected ${ABI_VERSION}`);
  }
  out.abiVersion = abiVersion;

  const flags = u32Field(h, 'flags', 'header', 0);
  const unknownFlags = (flags & ~HEADER_KNOWN_FLAGS) >>> 0;
  if (unknownFlags !== 0) {
    fail('UNKNOWN_HEADER_FLAGS', ABI_ERROR.UNKNOWN_HEADER_FLAGS,
      `header flags contain unknown bits ${unknownFlags}`);
  }
  out.flags = flags;

  out.capabilities = assertCapabilityBits(u32Field(h, 'capabilities', 'header', 0), 'header.capabilities');

  const viewportW = readNumberField(h, 'viewportW', 'header', 'INVALID_VIEWPORT', ABI_ERROR.INVALID_VIEWPORT);
  const viewportH = readNumberField(h, 'viewportH', 'header', 'INVALID_VIEWPORT', ABI_ERROR.INVALID_VIEWPORT);
  if (!Number.isFinite(viewportW) || viewportW <= 0 || viewportW > MAX_VIEWPORT_DIMENSION ||
      !Number.isFinite(viewportH) || viewportH <= 0 || viewportH > MAX_VIEWPORT_DIMENSION) {
    fail('INVALID_VIEWPORT', ABI_ERROR.INVALID_VIEWPORT,
      `invalid viewport ${String(viewportW)}x${String(viewportH)} (finite, > 0, <= ${MAX_VIEWPORT_DIMENSION})`);
  }
  out.viewportW = viewportW;
  out.viewportH = viewportH;

  const rootFontSize = readNumberField(h, 'rootFontSize', 'header', 'INVALID_ROOT_FONT_SIZE', ABI_ERROR.INVALID_ROOT_FONT_SIZE);
  if (!Number.isFinite(rootFontSize) || !Number.isFinite(Math.fround(rootFontSize)) || rootFontSize <= 0) {
    fail('INVALID_ROOT_FONT_SIZE', ABI_ERROR.INVALID_ROOT_FONT_SIZE,
      `invalid rootFontSize ${String(rootFontSize)} (finite within f32 range, > 0)`);
  }
  out.rootFontSize = rootFontSize;

  const dpr = readNumberField(h, 'dpr', 'header', 'INVALID_DPR', ABI_ERROR.INVALID_DPR);
  if (!Number.isFinite(dpr) || !Number.isFinite(Math.fround(dpr)) || dpr <= 0) {
    fail('INVALID_DPR', ABI_ERROR.INVALID_DPR, `invalid dpr ${String(dpr)} (finite within f32 range, > 0)`);
  }
  out.dpr = dpr;

  const scrollX = readNumberField(h, 'scrollX', 'header', 'INVALID_SCROLL', ABI_ERROR.INVALID_SCROLL);
  const scrollY = readNumberField(h, 'scrollY', 'header', 'INVALID_SCROLL', ABI_ERROR.INVALID_SCROLL);
  if (!Number.isFinite(scrollX) || !Number.isFinite(scrollY) ||
      !Number.isFinite(Math.fround(scrollX)) || !Number.isFinite(Math.fround(scrollY))) {
    fail('INVALID_SCROLL', ABI_ERROR.INVALID_SCROLL,
      `invalid scroll ${String(scrollX)}, ${String(scrollY)} (finite within f32 range)`);
  }
  out.scrollX = scrollX;
  out.scrollY = scrollY;

  out.nodeCount = u32Field(h, 'nodeCount', 'header', 0);
  if (out.nodeCount > MAX_NODES) {
    capacityExceeded(`header.nodeCount ${out.nodeCount} exceeds limit ${MAX_NODES}`);
  }
  out.styleCount = u32Field(h, 'styleCount', 'header', 0);
  if (out.styleCount > MAX_STYLES) {
    capacityExceeded(`header.styleCount ${out.styleCount} exceeds limit ${MAX_STYLES}`);
  }
  out.textRunCount = u32Field(h, 'textRunCount', 'header', 0);
  if (out.textRunCount > MAX_TEXT_RUNS) {
    capacityExceeded(`header.textRunCount ${out.textRunCount} exceeds limit ${MAX_TEXT_RUNS}`);
  }

  out.fontAssetId = u32Field(h, 'fontAssetId', 'header', FONT_ASSET_NONE);
  out.arenaPtr = u32Field(h, 'arenaPtr', 'header', 0);
  out.arenaLen = u32Field(h, 'arenaLen', 'header', 0);
  if (out.arenaLen > MAX_BYTES) {
    capacityExceeded(`header.arenaLen ${out.arenaLen} exceeds limit ${MAX_BYTES}`);
  }
  validatePointerRange(out.arenaPtr, out.arenaLen, { alignment: 4, arenaByteLength, what: 'header.arena' });

  out.reserved = reservedField(h, 'header');

  if (opts.full === true && (out.flags & HEADER_FLAG_FULL) === 0) {
    fail('HEADER_FLAG_MODE', ABI_ERROR.HEADER_FLAG_MODE,
      `header flags ${out.flags} do not set FULL (${HEADER_FLAG_FULL})`);
  }
  return out;
}

export function encodeHeader(header, options = {}) {
  const normalized = validateHeader(header, options);
  const out = newStructBytes(UNIFIED_HEADER_BYTES);
  const dv = structDataView(out);
  const o = UNIFIED_HEADER_OFFSETS;
  dv.setUint32(o.ABI_VERSION, normalized.abiVersion, true);
  dv.setUint32(o.FLAGS, normalized.flags, true);
  dv.setFloat32(o.VIEWPORT_W, normalized.viewportW, true);
  dv.setFloat32(o.VIEWPORT_H, normalized.viewportH, true);
  dv.setFloat32(o.ROOT_FONT_SIZE, normalized.rootFontSize, true);
  dv.setUint32(o.NODE_COUNT, normalized.nodeCount, true);
  dv.setUint32(o.STYLE_COUNT, normalized.styleCount, true);
  dv.setUint32(o.TEXT_RUN_COUNT, normalized.textRunCount, true);
  dv.setUint32(o.FONT_ASSET_ID, normalized.fontAssetId, true);
  dv.setFloat32(o.SCROLL_X, normalized.scrollX, true);
  dv.setFloat32(o.SCROLL_Y, normalized.scrollY, true);
  dv.setFloat32(o.DPR, normalized.dpr, true);
  dv.setUint32(o.CAPABILITIES, normalized.capabilities, true);
  dv.setUint32(o.ARENA_PTR, normalized.arenaPtr, true);
  dv.setUint32(o.ARENA_LEN, normalized.arenaLen, true);
  dv.setUint32(o.RESERVED, normalized.reserved, true);
  return out;
}

export function decodeHeader(bytes, offset = 0, options = {}) {
  const { dv } = structView(bytes, offset, UNIFIED_HEADER_BYTES, 'header');
  const o = UNIFIED_HEADER_OFFSETS;
  const raw = {
    abiVersion: dv.getUint32(offset + o.ABI_VERSION, true),
    flags: dv.getUint32(offset + o.FLAGS, true),
    viewportW: dv.getFloat32(offset + o.VIEWPORT_W, true),
    viewportH: dv.getFloat32(offset + o.VIEWPORT_H, true),
    rootFontSize: dv.getFloat32(offset + o.ROOT_FONT_SIZE, true),
    nodeCount: dv.getUint32(offset + o.NODE_COUNT, true),
    styleCount: dv.getUint32(offset + o.STYLE_COUNT, true),
    textRunCount: dv.getUint32(offset + o.TEXT_RUN_COUNT, true),
    fontAssetId: dv.getUint32(offset + o.FONT_ASSET_ID, true),
    scrollX: dv.getFloat32(offset + o.SCROLL_X, true),
    scrollY: dv.getFloat32(offset + o.SCROLL_Y, true),
    dpr: dv.getFloat32(offset + o.DPR, true),
    capabilities: dv.getUint32(offset + o.CAPABILITIES, true),
    arenaPtr: dv.getUint32(offset + o.ARENA_PTR, true),
    arenaLen: dv.getUint32(offset + o.ARENA_LEN, true),
    reserved: dv.getUint32(offset + o.RESERVED, true),
  };
  return validateHeader(raw, options);
}

// ---------------------------------------------------------------------------
// Node patch / new row / row selector descriptors
// ---------------------------------------------------------------------------

function assertSelector(kind, what) {
  if (kind !== SELECTOR_ROW && kind !== SELECTOR_EXTERNAL) {
    invalidRecord(`${what} selector kind must be 0 (row) or 1 (external), got ${String(kind)}`);
  }
  return kind;
}

function assertSpan(value, what) {
  if (value > MAX_SPAN) {
    invalidRecord(`${what} span ${value} exceeds u16 limit ${MAX_SPAN}`);
  }
  return value;
}

export function validateNodePatchDesc(desc) {
  const d = assertPlainObject(desc, 'node patch descriptor');
  const out = {};
  out._reserved = reservedField(d, 'node patch descriptor');
  out.fieldMask = u32Field(d, 'fieldMask', 'node patch descriptor');
  const unknownMask = (out.fieldMask & ~PATCH_KNOWN_MASK) >>> 0;
  if (unknownMask !== 0) {
    invalidRecord(`node patch descriptor.fieldMask contains unknown bits ${unknownMask}`);
  }
  out.selectorKind = assertSelector(u32Field(d, 'selectorKind', 'node patch descriptor'), 'node patch descriptor');
  out.selectorValue = u32Field(d, 'selectorValue', 'node patch descriptor');
  out.parentIndex = i32Field(d, 'parentIndex', 'node patch descriptor');
  out.styleId = u32Field(d, 'styleId', 'node patch descriptor');
  out.flags = u32Field(d, 'flags', 'node patch descriptor');
  out.textRunId = u32Field(d, 'textRunId', 'node patch descriptor');
  // Rust `node_patch_from_desc` validates intrinsics/spans only when the
  // matching fieldMask bit is set and ignores masked-out values entirely.
  // Mirror that: always type-check (number / uint32) but apply the
  // finiteness/f32-range and span<=0xFFFF rules only to active fields.
  if ((out.fieldMask & PATCH_INTRINSIC_W) !== 0) {
    out.intrinsicW = f32Field(d, 'intrinsicW', 'node patch descriptor');
  } else {
    out.intrinsicW = readNumberField(d, 'intrinsicW', 'node patch descriptor');
  }
  if ((out.fieldMask & PATCH_INTRINSIC_H) !== 0) {
    out.intrinsicH = f32Field(d, 'intrinsicH', 'node patch descriptor');
  } else {
    out.intrinsicH = readNumberField(d, 'intrinsicH', 'node patch descriptor');
  }
  out.colSpan = u32Field(d, 'colSpan', 'node patch descriptor');
  if ((out.fieldMask & PATCH_COL_SPAN) !== 0) {
    assertSpan(out.colSpan, 'node patch descriptor.colSpan');
  }
  out.rowSpan = u32Field(d, 'rowSpan', 'node patch descriptor');
  if ((out.fieldMask & PATCH_ROW_SPAN) !== 0) {
    assertSpan(out.rowSpan, 'node patch descriptor.rowSpan');
  }
  out.externalNodeId = u32Field(d, 'externalNodeId', 'node patch descriptor');
  return out;
}

export function encodeNodePatchDesc(desc) {
  const n = validateNodePatchDesc(desc);
  const out = newStructBytes(PATCH_DESC_BYTES);
  const dv = structDataView(out);
  dv.setUint32(0, n.selectorKind, true);
  dv.setUint32(4, n.selectorValue, true);
  dv.setUint32(8, n.fieldMask, true);
  dv.setInt32(12, n.parentIndex, true);
  dv.setUint32(16, n.styleId, true);
  dv.setUint32(20, n.flags, true);
  dv.setUint32(24, n.textRunId, true);
  dv.setFloat32(28, n.intrinsicW, true);
  dv.setFloat32(32, n.intrinsicH, true);
  dv.setUint32(36, n.colSpan, true);
  dv.setUint32(40, n.rowSpan, true);
  dv.setUint32(44, n.externalNodeId, true);
  dv.setUint32(48, n._reserved, true);
  return out;
}

export function decodeNodePatchDesc(bytes, offset = 0) {
  const { dv } = structView(bytes, offset, PATCH_DESC_BYTES, 'node patch descriptor');
  return validateNodePatchDesc({
    selectorKind: dv.getUint32(offset + 0, true),
    selectorValue: dv.getUint32(offset + 4, true),
    fieldMask: dv.getUint32(offset + 8, true),
    parentIndex: dv.getInt32(offset + 12, true),
    styleId: dv.getUint32(offset + 16, true),
    flags: dv.getUint32(offset + 20, true),
    textRunId: dv.getUint32(offset + 24, true),
    intrinsicW: dv.getFloat32(offset + 28, true),
    intrinsicH: dv.getFloat32(offset + 32, true),
    colSpan: dv.getUint32(offset + 36, true),
    rowSpan: dv.getUint32(offset + 40, true),
    externalNodeId: dv.getUint32(offset + 44, true),
    _reserved: dv.getUint32(offset + 48, true),
  });
}

export function validateNewRowDesc(desc) {
  const d = assertPlainObject(desc, 'new row descriptor');
  const out = {};
  out.parentIndex = i32Field(d, 'parentIndex', 'new row descriptor');
  out.styleId = u32Field(d, 'styleId', 'new row descriptor');
  out.flags = u32Field(d, 'flags', 'new row descriptor');
  out.textRunId = u32Field(d, 'textRunId', 'new row descriptor');
  out.intrinsicW = f32Field(d, 'intrinsicW', 'new row descriptor');
  out.intrinsicH = f32Field(d, 'intrinsicH', 'new row descriptor');
  out.colSpan = assertSpan(u32Field(d, 'colSpan', 'new row descriptor'), 'new row descriptor.colSpan');
  out.rowSpan = assertSpan(u32Field(d, 'rowSpan', 'new row descriptor'), 'new row descriptor.rowSpan');
  out.externalNodeId = u32Field(d, 'externalNodeId', 'new row descriptor');
  return out;
}

export function encodeNewRowDesc(desc) {
  const n = validateNewRowDesc(desc);
  const out = newStructBytes(NEW_ROW_DESC_BYTES);
  const dv = structDataView(out);
  dv.setInt32(0, n.parentIndex, true);
  dv.setUint32(4, n.styleId, true);
  dv.setUint32(8, n.flags, true);
  dv.setUint32(12, n.textRunId, true);
  dv.setFloat32(16, n.intrinsicW, true);
  dv.setFloat32(20, n.intrinsicH, true);
  dv.setUint32(24, n.colSpan, true);
  dv.setUint32(28, n.rowSpan, true);
  dv.setUint32(32, n.externalNodeId, true);
  return out;
}

export function decodeNewRowDesc(bytes, offset = 0) {
  const { dv } = structView(bytes, offset, NEW_ROW_DESC_BYTES, 'new row descriptor');
  return validateNewRowDesc({
    parentIndex: dv.getInt32(offset + 0, true),
    styleId: dv.getUint32(offset + 4, true),
    flags: dv.getUint32(offset + 8, true),
    textRunId: dv.getUint32(offset + 12, true),
    intrinsicW: dv.getFloat32(offset + 16, true),
    intrinsicH: dv.getFloat32(offset + 20, true),
    colSpan: dv.getUint32(offset + 24, true),
    rowSpan: dv.getUint32(offset + 28, true),
    externalNodeId: dv.getUint32(offset + 32, true),
  });
}

export function validateRowSelectorDesc(desc) {
  const d = assertPlainObject(desc, 'row selector descriptor');
  return {
    kind: assertSelector(u32Field(d, 'kind', 'row selector descriptor'), 'row selector descriptor'),
    value: u32Field(d, 'value', 'row selector descriptor'),
  };
}

export function encodeRowSelectorDesc(desc) {
  const n = validateRowSelectorDesc(desc);
  const out = newStructBytes(ROW_SELECTOR_DESC_BYTES);
  const dv = structDataView(out);
  dv.setUint32(0, n.kind, true);
  dv.setUint32(4, n.value, true);
  return out;
}

export function decodeRowSelectorDesc(bytes, offset = 0) {
  const { dv } = structView(bytes, offset, ROW_SELECTOR_DESC_BYTES, 'row selector descriptor');
  return validateRowSelectorDesc({
    kind: dv.getUint32(offset + 0, true),
    value: dv.getUint32(offset + 4, true),
  });
}

// ---------------------------------------------------------------------------
// Text run descriptor
// ---------------------------------------------------------------------------

export function validateTextRunDesc(desc, options = {}) {
  const opts = normalizeOptions(options, 'text run descriptor');
  const arenaByteLength = arenaByteLengthOf(opts, 'text run descriptor');
  const d = assertPlainObject(desc, 'text run descriptor');
  const out = {};
  out._reserved = reservedField(d, 'text run descriptor');
  out.runId = u32Field(d, 'runId', 'text run descriptor');
  out.encoding = u32Field(d, 'encoding', 'text run descriptor');
  if (out.encoding !== TEXT_ENCODING_UTF8 && out.encoding !== TEXT_ENCODING_UTF16LE &&
      out.encoding !== TEXT_ENCODING_UTF16BE) {
    fail('INVALID_TEXT_ENCODING', ABI_ERROR.INVALID_RECORD,
      `text run descriptor.encoding ${out.encoding} is not 0 (UTF-8), 1 (UTF-16LE), or 2 (UTF-16BE)`);
  }
  out.bytesPtr = u32Field(d, 'bytesPtr', 'text run descriptor');
  out.bytesLen = u32Field(d, 'bytesLen', 'text run descriptor');
  out.fontAssetId = u32Field(d, 'fontAssetId', 'text run descriptor');
  out.fontSizePx = f32Field(d, 'fontSizePx', 'text run descriptor', { allowNaN: true });
  out.applyKerning = u32Field(d, 'applyKerning', 'text run descriptor');
  if (out.applyKerning > 1) {
    invalidRecord(`text run descriptor.applyKerning must be 0 or 1, got ${out.applyKerning}`);
  }
  out.advancesPtr = u32Field(d, 'advancesPtr', 'text run descriptor');
  out.advancesLen = u32Field(d, 'advancesLen', 'text run descriptor');
  out.metricsPresent = u32Field(d, 'metricsPresent', 'text run descriptor');
  if (out.metricsPresent > 1) {
    invalidRecord(`text run descriptor.metricsPresent must be 0 or 1, got ${out.metricsPresent}`);
  }
  out.ascent = f32Field(d, 'ascent', 'text run descriptor');
  out.descent = f32Field(d, 'descent', 'text run descriptor');
  out.normalLineHeight = f32Field(d, 'normalLineHeight', 'text run descriptor');
  out.lineAscent = f32Field(d, 'lineAscent', 'text run descriptor', { allowNaN: true });
  out.lineBoxHeight = f32Field(d, 'lineBoxHeight', 'text run descriptor', { allowNaN: true });
  out.trimWidth = f32Field(d, 'trimWidth', 'text run descriptor', { allowNaN: true });
  out.xHeight = f32Field(d, 'xHeight', 'text run descriptor', { allowNaN: true });

  validatePointerRange(out.bytesPtr, out.bytesLen, { alignment: 1, arenaByteLength, what: 'text run descriptor.bytes' });
  const advancesBytes = checkedByteLength(out.advancesLen, 4, 'text run descriptor.advances');
  if (out.advancesPtr === 0 && out.advancesLen !== 0) {
    fail('NULL_POINTER', ABI_ERROR.NULL_POINTER,
      `text run descriptor.advances is null with length ${out.advancesLen}`);
  }
  if (advancesBytes > 0) {
    validatePointerRange(out.advancesPtr, advancesBytes, { alignment: 4, arenaByteLength, what: 'text run descriptor.advances' });
  }
  return out;
}

export function encodeTextRunDesc(desc, options = {}) {
  const n = validateTextRunDesc(desc, options);
  const out = newStructBytes(TEXT_RUN_DESC_BYTES);
  const dv = structDataView(out);
  dv.setUint32(0, n.runId, true);
  dv.setUint32(4, n.encoding, true);
  dv.setUint32(8, n.bytesPtr, true);
  dv.setUint32(12, n.bytesLen, true);
  dv.setUint32(16, n.fontAssetId, true);
  dv.setFloat32(20, n.fontSizePx, true);
  dv.setUint32(24, n.applyKerning, true);
  dv.setUint32(28, n.advancesPtr, true);
  dv.setUint32(32, n.advancesLen, true);
  dv.setUint32(36, n.metricsPresent, true);
  dv.setFloat32(40, n.ascent, true);
  dv.setFloat32(44, n.descent, true);
  dv.setFloat32(48, n.normalLineHeight, true);
  dv.setFloat32(52, n.lineAscent, true);
  dv.setFloat32(56, n.lineBoxHeight, true);
  dv.setFloat32(60, n.trimWidth, true);
  dv.setFloat32(64, n.xHeight, true);
  dv.setUint32(68, n._reserved, true);
  return out;
}

export function decodeTextRunDesc(bytes, offset = 0, options = {}) {
  const { dv } = structView(bytes, offset, TEXT_RUN_DESC_BYTES, 'text run descriptor');
  return validateTextRunDesc({
    runId: dv.getUint32(offset + 0, true),
    encoding: dv.getUint32(offset + 4, true),
    bytesPtr: dv.getUint32(offset + 8, true),
    bytesLen: dv.getUint32(offset + 12, true),
    fontAssetId: dv.getUint32(offset + 16, true),
    fontSizePx: dv.getFloat32(offset + 20, true),
    applyKerning: dv.getUint32(offset + 24, true),
    advancesPtr: dv.getUint32(offset + 28, true),
    advancesLen: dv.getUint32(offset + 32, true),
    metricsPresent: dv.getUint32(offset + 36, true),
    ascent: dv.getFloat32(offset + 40, true),
    descent: dv.getFloat32(offset + 44, true),
    normalLineHeight: dv.getFloat32(offset + 48, true),
    lineAscent: dv.getFloat32(offset + 52, true),
    lineBoxHeight: dv.getFloat32(offset + 56, true),
    trimWidth: dv.getFloat32(offset + 60, true),
    xHeight: dv.getFloat32(offset + 64, true),
    _reserved: dv.getUint32(offset + 68, true),
  }, options);
}

// ---------------------------------------------------------------------------
// Delta descriptor
// ---------------------------------------------------------------------------

const DELTA_U32_FIELDS = [
  'replaceParentIndex', 'replaceStyleId', 'replaceFlags', 'replaceTextRunId',
  'replaceIntrinsicW', 'replaceIntrinsicH', 'replaceColSpan', 'replaceRowSpan',
  'replaceExternalNodeId', 'patchesPtr', 'appendsPtr', 'removesPtr',
  'styleUpsertIdsPtr', 'styleUpsertWordsPtr', 'styleDeletesPtr',
  'textRunUpdatesPtr', 'textRunRemovalsPtr',
  'replaceNodeCount', 'patchCount', 'appendCount', 'removeCount',
  'styleUpsertCount', 'styleDeleteCount', 'textRunCount',
  'textRunUpdateCount', 'textRunRemovalCount',
];

export function validateDeltaDesc(desc, options = {}) {
  const opts = normalizeOptions(options, 'delta descriptor');
  const arenaByteLength = arenaByteLengthOf(opts, 'delta descriptor');
  const d = assertPlainObject(desc, 'delta descriptor');
  const out = {};
  out._reserved = reservedField(d, 'delta descriptor');
  for (const field of DELTA_U32_FIELDS) {
    out[field] = u32Field(d, field, 'delta descriptor');
  }
  out.hasReplaceTree = u32Field(d, 'hasReplaceTree', 'delta descriptor');
  if (out.hasReplaceTree > 1) {
    invalidRecord(`delta descriptor.hasReplaceTree must be 0 or 1, got ${out.hasReplaceTree}`);
  }
  out.hasTextRunCount = u32Field(d, 'hasTextRunCount', 'delta descriptor');
  if (out.hasTextRunCount > 1) {
    invalidRecord(`delta descriptor.hasTextRunCount must be 0 or 1, got ${out.hasTextRunCount}`);
  }

  if (out.hasReplaceTree === 1) {
    if (out.replaceNodeCount > MAX_NODES) {
      capacityExceeded(`delta descriptor.replaceNodeCount ${out.replaceNodeCount} exceeds limit ${MAX_NODES}`);
    }
    const columns = [
      ['replaceParentIndex', 4, 4], ['replaceStyleId', 4, 4], ['replaceFlags', 4, 4],
      ['replaceTextRunId', 4, 4], ['replaceIntrinsicW', 4, 4], ['replaceIntrinsicH', 4, 4],
      ['replaceColSpan', 2, 2], ['replaceRowSpan', 2, 2], ['replaceExternalNodeId', 4, 4],
    ];
    for (const [field, elemBytes, alignment] of columns) {
      checkTableRange(out[field], out.replaceNodeCount, elemBytes, alignment, MAX_NODES,
        `delta descriptor.${field}`, arenaByteLength);
    }
  } else if (out.replaceNodeCount !== 0) {
    invalidRecord(`delta descriptor.replaceNodeCount must be 0 when hasReplaceTree is 0, got ${out.replaceNodeCount}`);
  }

  checkTableRange(out.patchesPtr, out.patchCount, PATCH_DESC_BYTES, 4, MAX_NODES,
    'delta descriptor.patches', arenaByteLength);
  checkTableRange(out.appendsPtr, out.appendCount, NEW_ROW_DESC_BYTES, 4, MAX_NODES,
    'delta descriptor.appends', arenaByteLength);
  checkTableRange(out.removesPtr, out.removeCount, ROW_SELECTOR_DESC_BYTES, 4, MAX_NODES,
    'delta descriptor.removes', arenaByteLength);

  // P2-3: hoist the styleUpsertCount cap above the count>0 branch (the old
  // `else if (count > MAX_STYLES)` was unreachable since checkTableRange
  // already caps any positive over-large count).
  if (out.styleUpsertCount > MAX_STYLES) {
    capacityExceeded(`delta descriptor.styleUpsertCount ${out.styleUpsertCount} exceeds limit ${MAX_STYLES}`);
  }
  if (out.styleUpsertCount > 0) {
    checkTableRange(out.styleUpsertIdsPtr, out.styleUpsertCount, 4, 4, MAX_STYLES,
      'delta descriptor.styleUpsertIds', arenaByteLength);
    const wordsBytes = checkedByteLength(out.styleUpsertCount, STYLE_STRIDE_BYTES,
      'delta descriptor.styleUpsertWords');
    validatePointerRange(out.styleUpsertWordsPtr, wordsBytes,
      { alignment: 4, arenaByteLength, what: 'delta descriptor.styleUpsertWords' });
  }

  checkTableRange(out.styleDeletesPtr, out.styleDeleteCount, 4, 4, MAX_STYLES,
    'delta descriptor.styleDeletes', arenaByteLength);

  if (out.hasTextRunCount === 1) {
    if (out.textRunCount > MAX_TEXT_RUNS) {
      capacityExceeded(`delta descriptor.textRunCount ${out.textRunCount} exceeds limit ${MAX_TEXT_RUNS}`);
    }
  } else if (out.textRunCount !== 0) {
    invalidRecord(`delta descriptor.textRunCount must be 0 when hasTextRunCount is 0, got ${out.textRunCount}`);
  }

  checkTableRange(out.textRunUpdatesPtr, out.textRunUpdateCount, TEXT_RUN_DESC_BYTES, 4, MAX_TEXT_RUNS,
    'delta descriptor.textRunUpdates', arenaByteLength);
  checkTableRange(out.textRunRemovalsPtr, out.textRunRemovalCount, 4, 4, MAX_TEXT_RUNS,
    'delta descriptor.textRunRemovals', arenaByteLength);
  return out;
}

export function encodeDeltaDesc(desc, options = {}) {
  const n = validateDeltaDesc(desc, options);
  const out = newStructBytes(DELTA_DESC_BYTES);
  const dv = structDataView(out);
  const ptrFields = [
    'replaceParentIndex', 'replaceStyleId', 'replaceFlags', 'replaceTextRunId',
    'replaceIntrinsicW', 'replaceIntrinsicH', 'replaceColSpan', 'replaceRowSpan',
    'replaceExternalNodeId', 'patchesPtr', 'appendsPtr', 'removesPtr',
    'styleUpsertIdsPtr', 'styleUpsertWordsPtr', 'styleDeletesPtr',
    'textRunUpdatesPtr', 'textRunRemovalsPtr',
  ];
  for (let i = 0; i < ptrFields.length; i++) {
    dv.setUint32(i * 4, n[ptrFields[i]], true);
  }
  dv.setUint32(68, n.hasReplaceTree, true);
  dv.setUint32(72, n.replaceNodeCount, true);
  dv.setUint32(76, n.patchCount, true);
  dv.setUint32(80, n.appendCount, true);
  dv.setUint32(84, n.removeCount, true);
  dv.setUint32(88, n.styleUpsertCount, true);
  dv.setUint32(92, n.styleDeleteCount, true);
  dv.setUint32(96, n.hasTextRunCount, true);
  dv.setUint32(100, n.textRunCount, true);
  dv.setUint32(104, n.textRunUpdateCount, true);
  dv.setUint32(108, n.textRunRemovalCount, true);
  dv.setUint32(112, n._reserved, true);
  return out;
}

export function decodeDeltaDesc(bytes, offset = 0, options = {}) {
  const { dv } = structView(bytes, offset, DELTA_DESC_BYTES, 'delta descriptor');
  const ptrNames = [
    'replaceParentIndex', 'replaceStyleId', 'replaceFlags', 'replaceTextRunId',
    'replaceIntrinsicW', 'replaceIntrinsicH', 'replaceColSpan', 'replaceRowSpan',
    'replaceExternalNodeId', 'patchesPtr', 'appendsPtr', 'removesPtr',
    'styleUpsertIdsPtr', 'styleUpsertWordsPtr', 'styleDeletesPtr',
    'textRunUpdatesPtr', 'textRunRemovalsPtr',
  ];
  const raw = { _reserved: dv.getUint32(offset + 112, true) };
  for (let i = 0; i < ptrNames.length; i++) {
    raw[ptrNames[i]] = dv.getUint32(offset + i * 4, true);
  }
  raw.hasReplaceTree = dv.getUint32(offset + 68, true);
  raw.replaceNodeCount = dv.getUint32(offset + 72, true);
  raw.patchCount = dv.getUint32(offset + 76, true);
  raw.appendCount = dv.getUint32(offset + 80, true);
  raw.removeCount = dv.getUint32(offset + 84, true);
  raw.styleUpsertCount = dv.getUint32(offset + 88, true);
  raw.styleDeleteCount = dv.getUint32(offset + 92, true);
  raw.hasTextRunCount = dv.getUint32(offset + 96, true);
  raw.textRunCount = dv.getUint32(offset + 100, true);
  raw.textRunUpdateCount = dv.getUint32(offset + 104, true);
  raw.textRunRemovalCount = dv.getUint32(offset + 108, true);
  return validateDeltaDesc(raw, options);
}
