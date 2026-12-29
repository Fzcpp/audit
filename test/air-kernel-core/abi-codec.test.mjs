import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import {
  ABI_ERROR,
  ABI_VERSION,
  AIR_RENDER_ABI_VERSION,
  AIR_STYLE_ABI_VERSION,
  AbiCodecError,
  CAP_DRIVER_OUTPUT_REUSE,
  CAP_MEASURE_MEMO,
  CAP_MEMO_BUDGETS,
  CAP_OUTPUT_CHANGED_ROWS,
  CAP_OUTPUT_REUSE,
  CAPABILITY_NAMES,
  DELTA_DESC_BYTES,
  FONT_ASSET_NONE,
  HEADER_FLAG_FULL,
  HEADER_FLAG_INCREMENTAL,
  HEADER_KNOWN_FLAGS,
  KNOWN_CAPABILITIES,
  LAYOUT_ABI_VERSION,
  LAYOUT_HEADER_BYTES,
  MAX_BYTES,
  MAX_NODES,
  MAX_SPAN,
  MAX_STYLES,
  MAX_TEXT_RUNS,
  MAX_VIEWPORT_DIMENSION,
  NEW_ROW_DESC_BYTES,
  PATCH_COL_SPAN,
  PATCH_DESC_BYTES,
  PATCH_EXTERNAL_NODE_ID,
  PATCH_FLAGS,
  PATCH_INTRINSIC_H,
  PATCH_INTRINSIC_W,
  PATCH_KNOWN_MASK,
  PATCH_PARENT_INDEX,
  PATCH_ROW_SPAN,
  PATCH_STYLE_ID,
  PATCH_TEXT_RUN_ID,
  ROW_SELECTOR_DESC_BYTES,
  SELECTOR_EXTERNAL,
  SELECTOR_ROW,
  TEXT_ENCODING_UTF16BE,
  TEXT_ENCODING_UTF16LE,
  TEXT_ENCODING_UTF8,
  TEXT_RUN_DESC_BYTES,
  UNIFIED_HEADER_BYTES,
  UNIFIED_HEADER_OFFSETS,
  alignUp,
  capabilitiesFromNames,
  capabilitiesToNames,
  checkedAdd,
  checkedAddU32,
  checkedByteLength,
  checkedMul,
  decodeDeltaDesc,
  decodeHeader,
  decodeNewRowDesc,
  decodeNodePatchDesc,
  decodeRowSelectorDesc,
  decodeTextRunDesc,
  encodeDeltaDesc,
  encodeHeader,
  encodeNewRowDesc,
  encodeNodePatchDesc,
  encodeRowSelectorDesc,
  encodeTextRunDesc,
  hasCapability,
  hasPatchField,
  isAligned,
  readF32LE,
  readI32LE,
  readU32LE,
  requireCapabilities,
  validateCapabilities,
  validateDeltaDesc,
  validateHeader,
  validateNewRowDesc,
  validateNodePatchDesc,
  validatePointerRange,
  validateRowSelectorDesc,
  validateTextRunDesc,
  writeF32LE,
  writeI32LE,
  writeU32LE,
} from '../../src/air-kernel-core/abi-codec.mjs';

const SOURCE_PATH = fileURLToPath(new URL('../../src/air-kernel-core/abi-codec.mjs', import.meta.url));

function validHeader(overrides = {}) {
  return {
    abiVersion: ABI_VERSION,
    flags: HEADER_FLAG_FULL,
    viewportW: 800,
    viewportH: 600,
    rootFontSize: 16,
    nodeCount: 3,
    styleCount: 2,
    textRunCount: 1,
    fontAssetId: FONT_ASSET_NONE,
    scrollX: 0,
    scrollY: 12.5,
    dpr: 2,
    capabilities: KNOWN_CAPABILITIES,
    arenaPtr: 0,
    arenaLen: 0,
    ...overrides,
  };
}

function validPatch(overrides = {}) {
  return {
    selectorKind: SELECTOR_ROW,
    selectorValue: 7,
    fieldMask: PATCH_KNOWN_MASK,
    parentIndex: -1,
    styleId: 42,
    flags: 0xdeadbeef,
    textRunId: FONT_ASSET_NONE,
    intrinsicW: 123.5,
    intrinsicH: -0.25,
    colSpan: MAX_SPAN,
    rowSpan: 0,
    externalNodeId: 9001,
    _reserved: 0,
    ...overrides,
  };
}

function validNewRow(overrides = {}) {
  return {
    parentIndex: 3,
    styleId: 9,
    flags: 1,
    textRunId: FONT_ASSET_NONE,
    intrinsicW: 0,
    intrinsicH: 48.25,
    colSpan: 2,
    rowSpan: 3,
    externalNodeId: 77,
    ...overrides,
  };
}

function validTextRun(overrides = {}) {
  return {
    runId: 5,
    encoding: TEXT_ENCODING_UTF8,
    bytesPtr: 4096,
    bytesLen: 11,
    fontAssetId: FONT_ASSET_NONE,
    fontSizePx: NaN,
    applyKerning: 1,
    advancesPtr: 0,
    advancesLen: 0,
    metricsPresent: 1,
    ascent: 12,
    descent: -3,
    normalLineHeight: 18,
    lineAscent: NaN,
    lineBoxHeight: 20,
    trimWidth: NaN,
    xHeight: NaN,
    _reserved: 0,
    ...overrides,
  };
}

function emptyDelta(overrides = {}) {
  return {
    replaceParentIndex: 0,
    replaceStyleId: 0,
    replaceFlags: 0,
    replaceTextRunId: 0,
    replaceIntrinsicW: 0,
    replaceIntrinsicH: 0,
    replaceColSpan: 0,
    replaceRowSpan: 0,
    replaceExternalNodeId: 0,
    patchesPtr: 0,
    appendsPtr: 0,
    removesPtr: 0,
    styleUpsertIdsPtr: 0,
    styleUpsertWordsPtr: 0,
    styleDeletesPtr: 0,
    textRunUpdatesPtr: 0,
    textRunRemovalsPtr: 0,
    hasReplaceTree: 0,
    replaceNodeCount: 0,
    patchCount: 0,
    appendCount: 0,
    removeCount: 0,
    styleUpsertCount: 0,
    styleDeleteCount: 0,
    hasTextRunCount: 0,
    textRunCount: 0,
    textRunUpdateCount: 0,
    textRunRemovalCount: 0,
    _reserved: 0,
    ...overrides,
  };
}

function assertCodecError(fn, code, abiStatus) {
  assert.throws(fn, (err) => {
    assert.ok(err instanceof AbiCodecError, `expected AbiCodecError, got ${err}`);
    assert.equal(err.name, 'AbiCodecError');
    assert.equal(err.code, code, `expected code ${code}, got ${err.code}: ${err.message}`);
    if (abiStatus !== undefined) assert.equal(err.abiStatus, abiStatus, `code ${code} abiStatus`);
    return true;
  });
}

test('source is browser-safe: no node: imports, no TextEncoder', () => {
  const source = readFileSync(SOURCE_PATH, 'utf8');
  assert.ok(!source.includes("from 'node:"), 'source must not import node: builtins');
  assert.ok(!source.includes('from "node:'), 'source must not import node: builtins');
  assert.ok(!source.includes('TextEncoder'), 'source must not depend on TextEncoder');
  assert.ok(!source.includes('TextDecoder'), 'source must not depend on TextDecoder');
});

test('constants match crate ABI conventions', () => {
  assert.equal(ABI_VERSION, 2);
  assert.equal(LAYOUT_ABI_VERSION, 2);
  assert.equal(AIR_STYLE_ABI_VERSION, 1);
  assert.equal(AIR_RENDER_ABI_VERSION, 3);
  assert.equal(HEADER_FLAG_FULL, 1);
  assert.equal(HEADER_FLAG_INCREMENTAL, 2);
  assert.equal(HEADER_KNOWN_FLAGS, 3);
  assert.equal(FONT_ASSET_NONE, 0xffffffff);
  assert.equal(LAYOUT_HEADER_BYTES, 48);
  assert.equal(UNIFIED_HEADER_BYTES, 64);
  assert.equal(CAP_OUTPUT_REUSE, 1 << 0);
  assert.equal(CAP_OUTPUT_CHANGED_ROWS, 1 << 1);
  assert.equal(CAP_DRIVER_OUTPUT_REUSE, 1 << 2);
  assert.equal(CAP_MEASURE_MEMO, 1 << 3);
  assert.equal(CAP_MEMO_BUDGETS, 1 << 4);
  assert.equal(KNOWN_CAPABILITIES, 31);
  assert.deepEqual([...CAPABILITY_NAMES], [
    'OUTPUT_REUSE', 'OUTPUT_CHANGED_ROWS', 'DRIVER_OUTPUT_REUSE', 'MEASURE_MEMO', 'MEMO_BUDGETS',
  ]);
  assert.equal(MAX_BYTES, 64 * 1024 * 1024);
  assert.equal(MAX_NODES, 1 << 20);
  assert.equal(MAX_STYLES, 131072);
  assert.equal(MAX_TEXT_RUNS, 1 << 20);
  assert.equal(MAX_VIEWPORT_DIMENSION, 100000);
  assert.equal(PATCH_KNOWN_MASK, 0x1ff);
  assert.equal(MAX_SPAN, 0xffff);
  assert.equal(PATCH_DESC_BYTES, 52);
  assert.equal(NEW_ROW_DESC_BYTES, 36);
  assert.equal(ROW_SELECTOR_DESC_BYTES, 8);
  assert.equal(TEXT_RUN_DESC_BYTES, 72);
  assert.equal(DELTA_DESC_BYTES, 116);
  assert.equal(SELECTOR_ROW, 0);
  assert.equal(SELECTOR_EXTERNAL, 1);
  assert.equal(TEXT_ENCODING_UTF8, 0);
  assert.equal(TEXT_ENCODING_UTF16LE, 1);
  assert.equal(TEXT_ENCODING_UTF16BE, 2);
  assert.equal(ABI_ERROR.INVALID_ABI_VERSION, 1);
  assert.equal(ABI_ERROR.UNKNOWN_HEADER_FLAGS, 2);
  assert.equal(ABI_ERROR.HEADER_FLAG_MODE, 3);
  assert.equal(ABI_ERROR.INVALID_VIEWPORT, 4);
  assert.equal(ABI_ERROR.INVALID_ROOT_FONT_SIZE, 5);
  assert.equal(ABI_ERROR.INVALID_DPR, 6);
  assert.equal(ABI_ERROR.INVALID_SCROLL, 7);
  assert.equal(ABI_ERROR.NULL_POINTER, 29);
  assert.equal(ABI_ERROR.MISALIGNED_POINTER, 30);
  assert.equal(ABI_ERROR.CAPACITY_EXCEEDED, 31);
  assert.equal(ABI_ERROR.INVALID_RECORD, 36);
  assert.equal(UNIFIED_HEADER_OFFSETS.ABI_VERSION, 0);
  assert.equal(UNIFIED_HEADER_OFFSETS.CAPABILITIES, 48);
  assert.equal(UNIFIED_HEADER_OFFSETS.ARENA_PTR, 52);
  assert.equal(UNIFIED_HEADER_OFFSETS.ARENA_LEN, 56);
  assert.equal(UNIFIED_HEADER_OFFSETS.RESERVED, 60);
});

test('capability helpers: validate/has/require/names round-trip', () => {
  assert.equal(validateCapabilities(0), 0);
  assert.equal(validateCapabilities(KNOWN_CAPABILITIES), KNOWN_CAPABILITIES);
  assert.equal(hasCapability(KNOWN_CAPABILITIES, CAP_MEASURE_MEMO), true);
  assert.equal(hasCapability(0, CAP_MEASURE_MEMO), false);
  assert.equal(requireCapabilities(KNOWN_CAPABILITIES, CAP_OUTPUT_REUSE | CAP_MEMO_BUDGETS), KNOWN_CAPABILITIES);
  assert.deepEqual(capabilitiesToNames(0), []);
  assert.deepEqual(capabilitiesToNames(CAP_OUTPUT_REUSE | CAP_MEMO_BUDGETS), ['OUTPUT_REUSE', 'MEMO_BUDGETS']);
  assert.equal(capabilitiesFromNames([]), 0);
  assert.equal(capabilitiesFromNames(CAPABILITY_NAMES), KNOWN_CAPABILITIES);
  assert.equal(capabilitiesFromNames(capabilitiesToNames(CAP_OUTPUT_CHANGED_ROWS | CAP_DRIVER_OUTPUT_REUSE)),
    CAP_OUTPUT_CHANGED_ROWS | CAP_DRIVER_OUTPUT_REUSE);
});

test('capability helpers fail closed on unknown bits and bad inputs', () => {
  assertCodecError(() => validateCapabilities(1 << 5), 'UNKNOWN_CAPABILITIES', ABI_ERROR.INVALID_RECORD);
  assertCodecError(() => validateCapabilities(-1), 'INVALID_RECORD');
  assertCodecError(() => validateCapabilities(1.5), 'INVALID_RECORD');
  assertCodecError(() => validateCapabilities('31'), 'INVALID_RECORD');
  assertCodecError(() => hasCapability(KNOWN_CAPABILITIES, 0), 'INVALID_RECORD');
  assertCodecError(() => hasCapability(KNOWN_CAPABILITIES, CAP_OUTPUT_REUSE | CAP_MEASURE_MEMO), 'INVALID_RECORD');
  assertCodecError(() => hasCapability(KNOWN_CAPABILITIES, 1 << 9), 'INVALID_RECORD');
  assertCodecError(() => hasCapability(1 << 9, CAP_OUTPUT_REUSE), 'UNKNOWN_CAPABILITIES');
  assertCodecError(() => requireCapabilities(CAP_OUTPUT_REUSE, CAP_MEASURE_MEMO), 'MISSING_CAPABILITIES');
  assertCodecError(() => requireCapabilities(KNOWN_CAPABILITIES, 1 << 7), 'UNKNOWN_CAPABILITIES');
  assertCodecError(() => capabilitiesToNames(2147483648), 'UNKNOWN_CAPABILITIES');
  assertCodecError(() => capabilitiesFromNames('OUTPUT_REUSE'), 'INVALID_RECORD');
  assertCodecError(() => capabilitiesFromNames(['NOPE']), 'INVALID_RECORD');
  assertCodecError(() => capabilitiesFromNames([42]), 'INVALID_RECORD');
});

test('patch field helper', () => {
  assert.equal(hasPatchField(PATCH_KNOWN_MASK, PATCH_PARENT_INDEX), true);
  assert.equal(hasPatchField(PATCH_KNOWN_MASK, PATCH_EXTERNAL_NODE_ID), true);
  assert.equal(hasPatchField(0, PATCH_FLAGS), false);
  assertCodecError(() => hasPatchField(0, 0), 'INVALID_RECORD');
  assertCodecError(() => hasPatchField(0, PATCH_FLAGS | PATCH_STYLE_ID), 'INVALID_RECORD');
  assert.equal(hasPatchField(1 << 9, PATCH_FLAGS), false);
  assertCodecError(() => hasPatchField(0, 1 << 9), 'INVALID_RECORD');
});

test('checked arithmetic fails closed on overflow and bad operands', () => {
  assert.equal(checkedAdd(2, 3), 5);
  assert.equal(checkedMul(6, 7), 42);
  assert.equal(checkedAddU32(0xffffffff, 0), 0xffffffff);
  assert.equal(checkedByteLength(3, 512), 1536);
  assertCodecError(() => checkedAddU32(0xffffffff, 1), 'OVERFLOW', ABI_ERROR.CAPACITY_EXCEEDED);
  assertCodecError(() => checkedAdd(Number.MAX_SAFE_INTEGER, 1), 'OVERFLOW');
  assertCodecError(() => checkedMul(Number.MAX_SAFE_INTEGER, 2), 'OVERFLOW');
  assertCodecError(() => checkedAdd(-1, 1), 'INVALID_RECORD');
  assertCodecError(() => checkedMul(1.5, 2), 'INVALID_RECORD');
  assertCodecError(() => checkedByteLength(MAX_STYLES + 1, 512), 'CAPACITY_EXCEEDED', ABI_ERROR.CAPACITY_EXCEEDED);
  assertCodecError(() => checkedByteLength(1, 4, 'table', -1), 'INVALID_RECORD');
});

test('alignment helpers', () => {
  assert.equal(isAligned(0, 4), true);
  assert.equal(isAligned(8, 4), true);
  assert.equal(isAligned(6, 4), false);
  assert.equal(alignUp(0, 4), 0);
  assert.equal(alignUp(5, 4), 8);
  assert.equal(alignUp(8, 8), 8);
  assertCodecError(() => isAligned(8, 3), 'INVALID_RECORD');
  assertCodecError(() => isAligned(8, 0), 'INVALID_RECORD');
  assertCodecError(() => alignUp(-4, 4), 'INVALID_RECORD');
  assertCodecError(() => alignUp(1.5, 4), 'INVALID_RECORD');
});

test('validatePointerRange: bounds, null, alignment, arena, overflow', () => {
  assert.equal(validatePointerRange(0, 0), true);
  assert.equal(validatePointerRange(4096, 64), true);
  assert.equal(validatePointerRange(4096, 64, { arenaByteLength: 4160 }), true);
  assert.equal(validatePointerRange(4097, 3, { alignment: 1 }), true);
  assertCodecError(() => validatePointerRange(0, 16), 'NULL_POINTER', ABI_ERROR.NULL_POINTER);
  assertCodecError(() => validatePointerRange(4097, 16), 'MISALIGNED_POINTER', ABI_ERROR.MISALIGNED_POINTER);
  assertCodecError(() => validatePointerRange(4096, 64, { arenaByteLength: 4159 }), 'OUT_OF_BOUNDS', ABI_ERROR.CAPACITY_EXCEEDED);
  assertCodecError(() => validatePointerRange(0xfffffffc, 8), 'OVERFLOW');
  assertCodecError(() => validatePointerRange(4096, MAX_BYTES + 1), 'CAPACITY_EXCEEDED');
  assertCodecError(() => validatePointerRange(-4, 16), 'INVALID_RECORD');
  assertCodecError(() => validatePointerRange(4096, -1), 'INVALID_RECORD');
  assertCodecError(() => validatePointerRange(4096, 16, { alignment: 3 }), 'INVALID_RECORD');
  assertCodecError(() => validatePointerRange(4096, 16, { arenaByteLength: -1 }), 'INVALID_RECORD');
});

test('LE primitive read/write round-trips and bounds', () => {
  const buf = new Uint8Array(16);
  writeU32LE(buf, 0, 0xdeadbeef);
  writeI32LE(buf, 4, -2147483648);
  writeF32LE(buf, 8, 1.5);
  writeU32LE(buf, 12, 0);
  assert.equal(readU32LE(buf, 0), 0xdeadbeef);
  assert.equal(readI32LE(buf, 4), -2147483648);
  assert.equal(readF32LE(buf, 8), 1.5);
  assert.equal(readU32LE(buf, 12), 0);
  // Little-endian byte order spot check.
  assert.deepEqual([...buf.slice(0, 4)], [0xef, 0xbe, 0xad, 0xde]);
  // Subarray views respect byteOffset.
  const big = new Uint8Array(32);
  const view = big.subarray(8, 24);
  writeU32LE(view, 0, 7);
  assert.equal(readU32LE(big, 8), 7);
  assertCodecError(() => readU32LE(buf, 13), 'TRUNCATED');
  assertCodecError(() => readU32LE(buf, -1), 'INVALID_RECORD');
  assertCodecError(() => writeU32LE(buf, 14, 1), 'TRUNCATED');
  assertCodecError(() => writeU32LE(buf, 0, -1), 'INVALID_RECORD');
  assertCodecError(() => writeU32LE(buf, 0, 0x100000000), 'INVALID_RECORD');
  assertCodecError(() => writeI32LE(buf, 0, 2147483648), 'INVALID_RECORD');
  assertCodecError(() => writeF32LE(buf, 0, 'x'), 'INVALID_RECORD');
  assertCodecError(() => readU32LE(null, 0), 'INVALID_TYPE');
  assertCodecError(() => readU32LE({}, 0), 'INVALID_TYPE');
});

test('header round-trip: exhaustive field values and byte layout', () => {
  const header = validHeader({
    flags: HEADER_FLAG_FULL | HEADER_FLAG_INCREMENTAL,
    viewportW: 1234.5,
    viewportH: 0.5,
    rootFontSize: 0.25,
    nodeCount: MAX_NODES,
    styleCount: MAX_STYLES,
    textRunCount: MAX_TEXT_RUNS,
    fontAssetId: 17,
    scrollX: -500,
    scrollY: 500,
    dpr: 3,
    capabilities: CAP_OUTPUT_REUSE | CAP_MEASURE_MEMO,
    arenaPtr: 65536,
    arenaLen: 4096,
  });
  const bytes = encodeHeader(header);
  assert.equal(bytes.length, UNIFIED_HEADER_BYTES);
  const dv = new DataView(bytes.buffer);
  const o = UNIFIED_HEADER_OFFSETS;
  assert.equal(dv.getUint32(o.ABI_VERSION, true), ABI_VERSION);
  assert.equal(dv.getUint32(o.FLAGS, true), HEADER_FLAG_FULL | HEADER_FLAG_INCREMENTAL);
  assert.equal(dv.getFloat32(o.VIEWPORT_W, true), Math.fround(1234.5));
  assert.equal(dv.getUint32(o.NODE_COUNT, true), MAX_NODES);
  assert.equal(dv.getUint32(o.CAPABILITIES, true), CAP_OUTPUT_REUSE | CAP_MEASURE_MEMO);
  assert.equal(dv.getUint32(o.ARENA_PTR, true), 65536);
  assert.equal(dv.getUint32(o.ARENA_LEN, true), 4096);
  assert.equal(dv.getUint32(o.RESERVED, true), 0);
  const decoded = decodeHeader(bytes);
  assert.deepEqual(decoded, validateHeader(header));
  assert.equal(decoded.viewportW, Math.fround(1234.5));
  // Re-encoding the decoded header is byte-identical.
  assert.deepEqual([...encodeHeader(decoded)], [...bytes]);
});

test('header decode at nonzero aligned offset within a larger buffer', () => {
  const bytes = encodeHeader(validHeader({ nodeCount: 9 }));
  const carrier = new Uint8Array(256);
  carrier.set(bytes, 64);
  const decoded = decodeHeader(carrier, 64);
  assert.equal(decoded.nodeCount, 9);
  assertCodecError(() => decodeHeader(carrier, 65), 'MISALIGNED_POINTER', ABI_ERROR.MISALIGNED_POINTER);
  assertCodecError(() => decodeHeader(carrier, 192 + 4, {}), 'TRUNCATED');
});

test('header validation fails closed on every invalid field', () => {
  assertCodecError(() => encodeHeader(validHeader({ abiVersion: 1 })), 'INVALID_ABI_VERSION', ABI_ERROR.INVALID_ABI_VERSION);
  assertCodecError(() => encodeHeader(validHeader({ abiVersion: 3 })), 'INVALID_ABI_VERSION');
  assert.equal(encodeHeader(validHeader({ abiVersion: undefined })).length, 64);
  assertCodecError(() => encodeHeader(validHeader({ flags: 4 })), 'UNKNOWN_HEADER_FLAGS', ABI_ERROR.UNKNOWN_HEADER_FLAGS);
  assertCodecError(() => encodeHeader(validHeader({ flags: -1 })), 'INVALID_RECORD');
  assertCodecError(() => encodeHeader(validHeader({ viewportW: 0 })), 'INVALID_VIEWPORT', ABI_ERROR.INVALID_VIEWPORT);
  assertCodecError(() => encodeHeader(validHeader({ viewportH: -1 })), 'INVALID_VIEWPORT');
  assertCodecError(() => encodeHeader(validHeader({ viewportW: NaN })), 'INVALID_VIEWPORT');
  assertCodecError(() => encodeHeader(validHeader({ viewportH: Infinity })), 'INVALID_VIEWPORT');
  // P2-1: any double whose f32 rounding is non-finite is rejected at encode.
  assertCodecError(() => encodeHeader(validHeader({ viewportW: 1e300 })), 'INVALID_VIEWPORT');
  assertCodecError(() => encodeHeader(validHeader({ viewportH: 1e300 })), 'INVALID_VIEWPORT');
  assertCodecError(() => encodeHeader(validHeader({ viewportW: MAX_VIEWPORT_DIMENSION + 1 })), 'INVALID_VIEWPORT');
  assert.equal(encodeHeader(validHeader({ viewportW: MAX_VIEWPORT_DIMENSION })).length, 64);
  assertCodecError(() => encodeHeader(validHeader({ rootFontSize: 0 })), 'INVALID_ROOT_FONT_SIZE', ABI_ERROR.INVALID_ROOT_FONT_SIZE);
  assertCodecError(() => encodeHeader(validHeader({ rootFontSize: Infinity })), 'INVALID_ROOT_FONT_SIZE');
  // P2-1: finite doubles that overflow f32 (Math.fround -> Infinity) must be
  // rejected at encode time so encode output always decodes.
  assertCodecError(() => encodeHeader(validHeader({ rootFontSize: 1e300 })), 'INVALID_ROOT_FONT_SIZE', ABI_ERROR.INVALID_ROOT_FONT_SIZE);
  assertCodecError(() => encodeHeader(validHeader({ rootFontSize: -1e300 })), 'INVALID_ROOT_FONT_SIZE');
  assertCodecError(() => encodeHeader(validHeader({ rootFontSize: 3.5e38 })), 'INVALID_ROOT_FONT_SIZE');
  assertCodecError(() => encodeHeader(validHeader({ dpr: 0 })), 'INVALID_DPR', ABI_ERROR.INVALID_DPR);
  assertCodecError(() => encodeHeader(validHeader({ dpr: NaN })), 'INVALID_DPR');
  assertCodecError(() => encodeHeader(validHeader({ dpr: 1e300 })), 'INVALID_DPR', ABI_ERROR.INVALID_DPR);
  assertCodecError(() => encodeHeader(validHeader({ scrollX: NaN })), 'INVALID_SCROLL', ABI_ERROR.INVALID_SCROLL);
  assertCodecError(() => encodeHeader(validHeader({ scrollY: Infinity })), 'INVALID_SCROLL');
  assertCodecError(() => encodeHeader(validHeader({ scrollX: 1e300 })), 'INVALID_SCROLL');
  assertCodecError(() => encodeHeader(validHeader({ scrollY: -1e300 })), 'INVALID_SCROLL');
  assertCodecError(() => encodeHeader(validHeader({ nodeCount: MAX_NODES + 1 })), 'CAPACITY_EXCEEDED', ABI_ERROR.CAPACITY_EXCEEDED);
  assertCodecError(() => encodeHeader(validHeader({ styleCount: MAX_STYLES + 1 })), 'CAPACITY_EXCEEDED');
  assertCodecError(() => encodeHeader(validHeader({ textRunCount: MAX_TEXT_RUNS + 1 })), 'CAPACITY_EXCEEDED');
  assertCodecError(() => encodeHeader(validHeader({ nodeCount: -1 })), 'INVALID_RECORD');
  assertCodecError(() => encodeHeader(validHeader({ nodeCount: 1.5 })), 'INVALID_RECORD');
  assertCodecError(() => encodeHeader(validHeader({ capabilities: 1 << 5 })), 'UNKNOWN_CAPABILITIES');
  assertCodecError(() => encodeHeader(validHeader({ arenaLen: MAX_BYTES + 1 })), 'CAPACITY_EXCEEDED');
  assertCodecError(() => encodeHeader(validHeader({ arenaPtr: 0, arenaLen: 16 })), 'NULL_POINTER', ABI_ERROR.NULL_POINTER);
  assertCodecError(() => encodeHeader(validHeader({ arenaPtr: 3, arenaLen: 16 })), 'MISALIGNED_POINTER');
  assertCodecError(() => encodeHeader(validHeader({ reserved: 1 })), 'INVALID_RECORD');
  assertCodecError(() => encodeHeader(null), 'INVALID_TYPE');
  assertCodecError(() => encodeHeader([validHeader()]), 'INVALID_TYPE');
});

test('header full-mode flag gate', () => {
  assert.equal(encodeHeader(validHeader({ flags: HEADER_FLAG_FULL }), { full: true }).length, 64);
  assertCodecError(
    () => encodeHeader(validHeader({ flags: HEADER_FLAG_INCREMENTAL }), { full: true }),
    'HEADER_FLAG_MODE', ABI_ERROR.HEADER_FLAG_MODE);
  assertCodecError(
    () => encodeHeader(validHeader({ flags: 0 }), { full: true }),
    'HEADER_FLAG_MODE');
  // Without the option, incremental-only headers encode fine.
  assert.equal(encodeHeader(validHeader({ flags: HEADER_FLAG_INCREMENTAL })).length, 64);
});

test('header arena validated against arenaByteLength when supplied', () => {
  const header = validHeader({ arenaPtr: 1024, arenaLen: 512 });
  assert.equal(encodeHeader(header, { arenaByteLength: 1536 }).length, 64);
  assertCodecError(() => encodeHeader(header, { arenaByteLength: 1535 }), 'OUT_OF_BOUNDS', ABI_ERROR.CAPACITY_EXCEEDED);
  const bytes = encodeHeader(header);
  assert.equal(decodeHeader(bytes, 0, { arenaByteLength: 1536 }).arenaLen, 512);
  assertCodecError(() => decodeHeader(bytes, 0, { arenaByteLength: 100 }), 'OUT_OF_BOUNDS');
  assertCodecError(() => decodeHeader(bytes, 0, { arenaByteLength: -1 }), 'INVALID_RECORD');
});

test('header decode rejects truncated buffers and tampered words', () => {
  assertCodecError(() => decodeHeader(new Uint8Array(63)), 'TRUNCATED');
  assertCodecError(() => decodeHeader(new Uint8Array(0)), 'TRUNCATED');
  assertCodecError(() => decodeHeader(null), 'INVALID_TYPE');
  const tampered = encodeHeader(validHeader());
  const dv = new DataView(tampered.buffer);
  dv.setUint32(UNIFIED_HEADER_OFFSETS.ABI_VERSION, 99, true);
  assertCodecError(() => decodeHeader(tampered), 'INVALID_ABI_VERSION');
  const tamperedFlags = encodeHeader(validHeader());
  new DataView(tamperedFlags.buffer).setUint32(UNIFIED_HEADER_OFFSETS.FLAGS, 8, true);
  assertCodecError(() => decodeHeader(tamperedFlags), 'UNKNOWN_HEADER_FLAGS');
  const tamperedReserved = encodeHeader(validHeader());
  new DataView(tamperedReserved.buffer).setUint32(UNIFIED_HEADER_OFFSETS.RESERVED, 1, true);
  assertCodecError(() => decodeHeader(tamperedReserved), 'INVALID_RECORD');
  const tamperedCaps = encodeHeader(validHeader());
  new DataView(tamperedCaps.buffer).setUint32(UNIFIED_HEADER_OFFSETS.CAPABILITIES, 1 << 12, true);
  assertCodecError(() => decodeHeader(tamperedCaps), 'UNKNOWN_CAPABILITIES');
});

test('header defaults: omitted optional fields normalize deterministically', () => {
  const normalized = validateHeader({
    viewportW: 10, viewportH: 10, rootFontSize: 16, dpr: 1, scrollX: 0, scrollY: 0,
  });
  assert.equal(normalized.abiVersion, ABI_VERSION);
  assert.equal(normalized.flags, 0);
  assert.equal(normalized.capabilities, 0);
  assert.equal(normalized.fontAssetId, FONT_ASSET_NONE);
  assert.equal(normalized.arenaPtr, 0);
  assert.equal(normalized.arenaLen, 0);
  assert.equal(normalized.reserved, 0);
  assertCodecError(() => validateHeader({ viewportH: 10, rootFontSize: 16, dpr: 1, scrollX: 0, scrollY: 0 }), 'INVALID_VIEWPORT');
  assertCodecError(() => validateHeader(validHeader(), { arenaByteLength: 1.5 }), 'INVALID_RECORD');
});

test('node patch descriptor round-trips and byte layout', () => {
  const patch = validPatch();
  const bytes = encodeNodePatchDesc(patch);
  assert.equal(bytes.length, PATCH_DESC_BYTES);
  const dv = new DataView(bytes.buffer);
  assert.equal(dv.getUint32(0, true), SELECTOR_ROW);
  assert.equal(dv.getUint32(4, true), 7);
  assert.equal(dv.getUint32(8, true), PATCH_KNOWN_MASK);
  assert.equal(dv.getInt32(12, true), -1);
  assert.equal(dv.getFloat32(28, true), Math.fround(123.5));
  assert.equal(dv.getUint32(36, true), MAX_SPAN);
  assert.equal(dv.getUint32(48, true), 0);
  assert.deepEqual(decodeNodePatchDesc(bytes), validateNodePatchDesc(patch));
  assert.deepEqual([...encodeNodePatchDesc(decodeNodePatchDesc(bytes))], [...bytes]);
  const external = validPatch({ selectorKind: SELECTOR_EXTERNAL, selectorValue: 123456 });
  assert.equal(decodeNodePatchDesc(encodeNodePatchDesc(external)).selectorKind, SELECTOR_EXTERNAL);
});

test('node patch descriptor validation fails closed', () => {
  assertCodecError(() => encodeNodePatchDesc(validPatch({ _reserved: 1 })), 'INVALID_RECORD');
  assertCodecError(() => encodeNodePatchDesc(validPatch({ fieldMask: 1 << 9 })), 'INVALID_RECORD');
  assertCodecError(() => encodeNodePatchDesc(validPatch({ selectorKind: 2 })), 'INVALID_RECORD');
  assertCodecError(() => encodeNodePatchDesc(validPatch({ colSpan: MAX_SPAN + 1 })), 'INVALID_RECORD');
  assertCodecError(() => encodeNodePatchDesc(validPatch({ rowSpan: 0x10000 })), 'INVALID_RECORD');
  assertCodecError(() => encodeNodePatchDesc(validPatch({ parentIndex: 2147483648 })), 'INVALID_RECORD');
  assertCodecError(() => encodeNodePatchDesc(validPatch({ intrinsicW: Infinity })), 'INVALID_RECORD');
  assertCodecError(() => encodeNodePatchDesc(validPatch({ intrinsicH: NaN })), 'INVALID_RECORD');
  // P2-1: finite doubles overflowing f32 are rejected at encode (validPatch
  // sets all mask bits, so intrinsic/span checks are active here).
  assertCodecError(() => encodeNodePatchDesc(validPatch({ intrinsicW: 1e300 })), 'INVALID_RECORD');
  assertCodecError(() => encodeNodePatchDesc(validPatch({ intrinsicH: -1e300 })), 'INVALID_RECORD');
  assertCodecError(() => encodeNewRowDesc(validNewRow({ intrinsicW: 1e300 })), 'INVALID_RECORD');
  assertCodecError(() => encodeTextRunDesc(validTextRun({ ascent: 1e300 })), 'INVALID_RECORD');
  assertCodecError(() => encodeTextRunDesc(validTextRun({ descent: -1e300 })), 'INVALID_RECORD');
  assertCodecError(() => encodeTextRunDesc(validTextRun({ normalLineHeight: 1e300 })), 'INVALID_RECORD');
  assertCodecError(() => encodeTextRunDesc(validTextRun({ fontSizePx: 1e300 })), 'INVALID_RECORD');
  assertCodecError(() => encodeTextRunDesc(validTextRun({ lineAscent: 1e300 })), 'INVALID_RECORD');
  assertCodecError(() => encodeNodePatchDesc(validPatch({ styleId: -1 })), 'INVALID_RECORD');
  assertCodecError(() => decodeNodePatchDesc(new Uint8Array(51)), 'TRUNCATED');
  const carrier = new Uint8Array(128);
  carrier.set(encodeNodePatchDesc(validPatch()), 8);
  assert.equal(decodeNodePatchDesc(carrier, 8).selectorValue, 7);
  assertCodecError(() => decodeNodePatchDesc(carrier, 9), 'MISALIGNED_POINTER');
});

test('node patch: masked-out fields ignore finiteness/span rules like Rust (P2-2)', () => {
  const garbage = validPatch({
    fieldMask: 0,
    intrinsicW: NaN,
    intrinsicH: Infinity,
    colSpan: 0x10000,
    rowSpan: 0xffffffff,
  });
  assert.equal(encodeNodePatchDesc(garbage).length, PATCH_DESC_BYTES);
  // Decode: the NaN/Infinity/garbage words round-trip through DataView f32
  // reads and remain accepted while masked out.
  const decoded = decodeNodePatchDesc(encodeNodePatchDesc(garbage));
  assert.ok(Number.isNaN(decoded.intrinsicW));
  assert.equal(decoded.intrinsicH, Infinity);
  assert.equal(decoded.colSpan, 0x10000);
  assert.equal(decoded.rowSpan, 0xffffffff);
  // Masking each field back in re-enables its check.
  assertCodecError(
    () => encodeNodePatchDesc(validPatch({ fieldMask: PATCH_INTRINSIC_W, intrinsicW: NaN })),
    'INVALID_RECORD');
  assertCodecError(
    () => encodeNodePatchDesc(validPatch({ fieldMask: PATCH_INTRINSIC_H, intrinsicH: Infinity })),
    'INVALID_RECORD');
  assertCodecError(
    () => encodeNodePatchDesc(validPatch({ fieldMask: PATCH_INTRINSIC_W, intrinsicW: 1e300 })),
    'INVALID_RECORD');
  assertCodecError(
    () => encodeNodePatchDesc(validPatch({ fieldMask: PATCH_COL_SPAN, colSpan: MAX_SPAN + 1 })),
    'INVALID_RECORD');
  assertCodecError(
    () => encodeNodePatchDesc(validPatch({ fieldMask: PATCH_ROW_SPAN, rowSpan: 0x10000 })),
    'INVALID_RECORD');
  // u32/i32 type/range checks stay active even when masked out.
  assertCodecError(
    () => encodeNodePatchDesc(validPatch({ fieldMask: 0, colSpan: -1 })),
    'INVALID_RECORD');
  assertCodecError(
    () => encodeNodePatchDesc(validPatch({ fieldMask: 0, intrinsicW: '1' })),
    'INVALID_RECORD');
});

test('new row and row selector descriptors round-trip and validate', () => {
  const row = validNewRow();
  const rowBytes = encodeNewRowDesc(row);
  assert.equal(rowBytes.length, NEW_ROW_DESC_BYTES);
  assert.deepEqual(decodeNewRowDesc(rowBytes), validateNewRowDesc(row));
  assertCodecError(() => encodeNewRowDesc(validNewRow({ colSpan: MAX_SPAN + 1 })), 'INVALID_RECORD');
  assertCodecError(() => encodeNewRowDesc(validNewRow({ intrinsicW: NaN })), 'INVALID_RECORD');
  assertCodecError(() => encodeNewRowDesc(validNewRow({ parentIndex: 1.5 })), 'INVALID_RECORD');
  assertCodecError(() => decodeNewRowDesc(new Uint8Array(35)), 'TRUNCATED');

  const selector = { kind: SELECTOR_EXTERNAL, value: 555 };
  const selBytes = encodeRowSelectorDesc(selector);
  assert.equal(selBytes.length, ROW_SELECTOR_DESC_BYTES);
  assert.deepEqual(decodeRowSelectorDesc(selBytes), selector);
  assert.deepEqual(validateRowSelectorDesc(selector), selector);
  assertCodecError(() => encodeRowSelectorDesc({ kind: 2, value: 1 }), 'INVALID_RECORD');
  assertCodecError(() => encodeRowSelectorDesc({ kind: 0, value: -1 }), 'INVALID_RECORD');
  assertCodecError(() => decodeRowSelectorDesc(new Uint8Array(7)), 'TRUNCATED');
});

test('text run descriptor round-trips incl. NaN sentinels and encodings', () => {
  for (const encoding of [TEXT_ENCODING_UTF8, TEXT_ENCODING_UTF16LE, TEXT_ENCODING_UTF16BE]) {
    const run = validTextRun({ encoding });
    const bytes = encodeTextRunDesc(run);
    assert.equal(bytes.length, TEXT_RUN_DESC_BYTES);
    const decoded = decodeTextRunDesc(bytes);
    assert.equal(decoded.encoding, encoding);
    assert.equal(decoded.bytesPtr, 4096);
    assert.equal(decoded.bytesLen, 11);
    assert.ok(Number.isNaN(decoded.fontSizePx));
    assert.ok(Number.isNaN(decoded.lineAscent));
    assert.equal(decoded.lineBoxHeight, 20);
    assert.ok(Number.isNaN(decoded.trimWidth));
    assert.ok(Number.isNaN(decoded.xHeight));
    assert.deepEqual(
      [...encodeTextRunDesc(decoded)],
      [...bytes],
    );
  }
  const withAdvances = validTextRun({ advancesPtr: 8192, advancesLen: 4 });
  assert.equal(decodeTextRunDesc(encodeTextRunDesc(withAdvances)).advancesLen, 4);
});

test('text run descriptor validation fails closed', () => {
  assertCodecError(() => encodeTextRunDesc(validTextRun({ _reserved: 2 })), 'INVALID_RECORD');
  assertCodecError(() => encodeTextRunDesc(validTextRun({ encoding: 3 })), 'INVALID_TEXT_ENCODING', ABI_ERROR.INVALID_RECORD);
  assertCodecError(() => encodeTextRunDesc(validTextRun({ applyKerning: 2 })), 'INVALID_RECORD');
  assertCodecError(() => encodeTextRunDesc(validTextRun({ metricsPresent: 0xffffffff })), 'INVALID_RECORD');
  assertCodecError(() => encodeTextRunDesc(validTextRun({ bytesPtr: 0, bytesLen: 4 })), 'NULL_POINTER', ABI_ERROR.NULL_POINTER);
  assertCodecError(() => encodeTextRunDesc(validTextRun({ advancesPtr: 0, advancesLen: 1 })), 'NULL_POINTER');
  assertCodecError(() => encodeTextRunDesc(validTextRun({ advancesPtr: 8191, advancesLen: 1 })), 'MISALIGNED_POINTER');
  assertCodecError(() => encodeTextRunDesc(validTextRun({ ascent: Infinity })), 'INVALID_RECORD');
  assertCodecError(() => encodeTextRunDesc(validTextRun({ normalLineHeight: NaN })), 'INVALID_RECORD');
  assertCodecError(() => encodeTextRunDesc(validTextRun({ runId: -1 })), 'INVALID_RECORD');
  assertCodecError(() => decodeTextRunDesc(new Uint8Array(71)), 'TRUNCATED');
  // Empty byte/advance ranges with null pointers are legal (len==0 fast path).
  const empty = validTextRun({ bytesPtr: 0, bytesLen: 0, advancesPtr: 0, advancesLen: 0 });
  assert.equal(decodeTextRunDesc(encodeTextRunDesc(empty)).bytesLen, 0);
  // Arena bounds apply to both byte and advance ranges.
  assertCodecError(
    () => encodeTextRunDesc(validTextRun(), { arenaByteLength: 4106 }),
    'OUT_OF_BOUNDS');
  assert.equal(encodeTextRunDesc(validTextRun(), { arenaByteLength: 4107 }).length, TEXT_RUN_DESC_BYTES);
});

test('delta descriptor empty round-trips and byte layout', () => {
  const delta = emptyDelta();
  const bytes = encodeDeltaDesc(delta);
  assert.equal(bytes.length, DELTA_DESC_BYTES);
  const dv = new DataView(bytes.buffer);
  assert.equal(dv.getUint32(0, true), 0);
  assert.equal(dv.getUint32(36, true), 0);
  assert.equal(dv.getUint32(68, true), 0);
  assert.equal(dv.getUint32(112, true), 0);
  assert.deepEqual(decodeDeltaDesc(bytes), validateDeltaDesc(delta));
  assert.deepEqual([...encodeDeltaDesc(decodeDeltaDesc(bytes))], [...bytes]);
});

test('delta descriptor with replace tree + counted tables validates ranges', () => {
  const delta = emptyDelta({
    hasReplaceTree: 1,
    replaceNodeCount: 2,
    replaceParentIndex: 1024,
    replaceStyleId: 2048,
    replaceFlags: 3072,
    replaceTextRunId: 4096,
    replaceIntrinsicW: 5120,
    replaceIntrinsicH: 6144,
    replaceColSpan: 7168,
    replaceRowSpan: 8192,
    replaceExternalNodeId: 9216,
    patchesPtr: 10240,
    patchCount: 1,
    appendsPtr: 16384,
    appendCount: 2,
    removesPtr: 20000,
    removeCount: 3,
    styleUpsertIdsPtr: 21000,
    styleUpsertWordsPtr: 22000,
    styleUpsertCount: 1,
    styleDeletesPtr: 25000,
    styleDeleteCount: 2,
    hasTextRunCount: 1,
    textRunCount: 4,
    textRunUpdatesPtr: 26000,
    textRunUpdateCount: 1,
    textRunRemovalsPtr: 27000,
    textRunRemovalCount: 2,
  });
  const bytes = encodeDeltaDesc(delta, { arenaByteLength: 28000 });
  assert.equal(bytes.length, DELTA_DESC_BYTES);
  assert.deepEqual(decodeDeltaDesc(bytes, 0, { arenaByteLength: 28000 }), validateDeltaDesc(delta, { arenaByteLength: 28000 }));
  const dv = new DataView(bytes.buffer);
  assert.equal(dv.getUint32(68, true), 1);
  assert.equal(dv.getUint32(72, true), 2);
  assert.equal(dv.getUint32(76, true), 1);
  assert.equal(dv.getUint32(88, true), 1);
  assert.equal(dv.getUint32(96, true), 1);
  assert.equal(dv.getUint32(100, true), 4);
  assert.equal(dv.getUint32(104, true), 1);
  assert.equal(dv.getUint32(108, true), 2);
});

test('delta descriptor validation fails closed on flags, counts, pointers', () => {
  assertCodecError(() => encodeDeltaDesc(emptyDelta({ _reserved: 1 })), 'INVALID_RECORD');
  assertCodecError(() => encodeDeltaDesc(emptyDelta({ hasReplaceTree: 2 })), 'INVALID_RECORD');
  assertCodecError(() => encodeDeltaDesc(emptyDelta({ hasTextRunCount: 2 })), 'INVALID_RECORD');
  assertCodecError(() => encodeDeltaDesc(emptyDelta({ hasReplaceTree: 0, replaceNodeCount: 1 })), 'INVALID_RECORD');
  assertCodecError(() => encodeDeltaDesc(emptyDelta({ hasTextRunCount: 0, textRunCount: 1 })), 'INVALID_RECORD');
  assertCodecError(() => encodeDeltaDesc(emptyDelta({ hasTextRunCount: 1, textRunCount: MAX_TEXT_RUNS + 1 })), 'CAPACITY_EXCEEDED');
  assertCodecError(() => encodeDeltaDesc(emptyDelta({ hasReplaceTree: 1, replaceNodeCount: MAX_NODES + 1, replaceParentIndex: 1024, replaceStyleId: 2048, replaceFlags: 3072, replaceTextRunId: 4096, replaceIntrinsicW: 5120, replaceIntrinsicH: 6144, replaceColSpan: 7168, replaceRowSpan: 8192, replaceExternalNodeId: 9216 })), 'CAPACITY_EXCEEDED');
  assertCodecError(() => encodeDeltaDesc(emptyDelta({ patchCount: MAX_NODES + 1, patchesPtr: 1024 })), 'CAPACITY_EXCEEDED');
  assertCodecError(() => encodeDeltaDesc(emptyDelta({ patchCount: 1, patchesPtr: 0 })), 'NULL_POINTER', ABI_ERROR.NULL_POINTER);
  assertCodecError(() => encodeDeltaDesc(emptyDelta({ patchCount: 1, patchesPtr: 1026 })), 'MISALIGNED_POINTER');
  assertCodecError(() => encodeDeltaDesc(emptyDelta({ appendCount: 1, appendsPtr: 0 })), 'NULL_POINTER');
  assertCodecError(() => encodeDeltaDesc(emptyDelta({ removeCount: 1, removesPtr: 0 })), 'NULL_POINTER');
  assertCodecError(() => encodeDeltaDesc(emptyDelta({ styleDeleteCount: MAX_STYLES + 1, styleDeletesPtr: 1024 })), 'CAPACITY_EXCEEDED');
  // P2-3: over-limit styleUpsertCount by count alone (dead-branch path made
  // explicit) and textRunCount over-limit with hasTextRunCount=0.
  assertCodecError(
    () => encodeDeltaDesc(emptyDelta({ styleUpsertCount: MAX_STYLES + 1, styleUpsertIdsPtr: 1024, styleUpsertWordsPtr: 2048 })),
    'CAPACITY_EXCEEDED', ABI_ERROR.CAPACITY_EXCEEDED);
  assertCodecError(
    () => encodeDeltaDesc(emptyDelta({ hasTextRunCount: 0, textRunCount: MAX_TEXT_RUNS + 1 })),
    'INVALID_RECORD', ABI_ERROR.INVALID_RECORD);
  assertCodecError(() => encodeDeltaDesc(emptyDelta({ styleUpsertCount: 1, styleUpsertIdsPtr: 1024, styleUpsertWordsPtr: 0 })), 'NULL_POINTER');
  assertCodecError(() => encodeDeltaDesc(emptyDelta({ textRunUpdateCount: 1, textRunUpdatesPtr: 0 })), 'NULL_POINTER');
  assertCodecError(() => encodeDeltaDesc(emptyDelta({ textRunRemovalCount: 1, textRunRemovalsPtr: 0 })), 'NULL_POINTER');
  assertCodecError(() => encodeDeltaDesc(emptyDelta({ patchCount: 2, patchesPtr: 1024 }), { arenaByteLength: 1024 + 52 }), 'OUT_OF_BOUNDS');
  assertCodecError(() => encodeDeltaDesc(null), 'INVALID_TYPE');
  assertCodecError(() => decodeDeltaDesc(new Uint8Array(115)), 'TRUNCATED');
  const tampered = encodeDeltaDesc(emptyDelta());
  new DataView(tampered.buffer).setUint32(112, 7, true);
  assertCodecError(() => decodeDeltaDesc(tampered), 'INVALID_RECORD');
  const tamperedBool = encodeDeltaDesc(emptyDelta());
  new DataView(tamperedBool.buffer).setUint32(68, 3, true);
  assertCodecError(() => decodeDeltaDesc(tamperedBool), 'INVALID_RECORD');
});

test('delta descriptor replace columns require u16 alignment for spans', () => {
  const base = {
    hasReplaceTree: 1,
    replaceNodeCount: 1,
    replaceParentIndex: 1024,
    replaceStyleId: 2048,
    replaceFlags: 3072,
    replaceTextRunId: 4096,
    replaceIntrinsicW: 5120,
    replaceIntrinsicH: 6144,
    replaceColSpan: 7168,
    replaceRowSpan: 8192,
    replaceExternalNodeId: 9216,
  };
  assert.equal(encodeDeltaDesc(emptyDelta(base)).length, DELTA_DESC_BYTES);
  assertCodecError(
    () => encodeDeltaDesc(emptyDelta({ ...base, replaceColSpan: 7169 })),
    'MISALIGNED_POINTER');
  assertCodecError(
    () => encodeDeltaDesc(emptyDelta({ ...base, replaceParentIndex: 1025 })),
    'MISALIGNED_POINTER');
  assertCodecError(
    () => encodeDeltaDesc(emptyDelta({ ...base, replaceStyleId: 0 })),
    'NULL_POINTER');
});

test('getters throwing fail closed instead of leaking foreign errors', () => {
  const hostile = {};
  Object.defineProperty(hostile, 'abiVersion', {
    enumerable: true,
    get() { throw new Error('boom'); },
  });
  assertCodecError(() => validateHeader(hostile), 'INVALID_RECORD');
  const hostileCount = validHeader();
  Object.defineProperty(hostileCount, 'nodeCount', {
    enumerable: true,
    get() { throw new Error('boom'); },
  });
  assertCodecError(() => validateHeader(hostileCount), 'INVALID_RECORD');
});

test('decode accepts ArrayBuffer and typed-array views, rejects scalars', () => {
  const bytes = encodeHeader(validHeader({ nodeCount: 4 }));
  assert.equal(decodeHeader(bytes.buffer).nodeCount, 4);
  const carrier = new Uint8Array(128);
  carrier.set(bytes, 32);
  const padded = carrier.subarray(32, 96);
  assert.equal(decodeHeader(padded).nodeCount, 4);
  assertCodecError(() => decodeHeader(42), 'INVALID_TYPE');
  assertCodecError(() => decodeHeader('nope'), 'INVALID_TYPE');
  assertCodecError(() => decodeNodePatchDesc(undefined), 'INVALID_TYPE');
});
