// KT24 kernel-only verification (FAF1 v2 font asset codec/validation binding and
// fontHash consistency) against the committed dist unified core
// (`crates/audit-core/dist/audit_core.wasm`) in this worktree.
//
// The FAF1 v2 codec (src/air-font/font-asset.mjs) is the byte authority that the
// Rust kernel re-validates in `decode_font_asset` when bytes are registered via
// `air_layout_register_font_asset`. These tests pin:
//   1. the committed dist export surface (291 exports, ABI 5, caps
//      0x7ffffffe, 0 imports) actually carries the fs_* + air_layout_text_*
//      kernel paths the codec binds to;
//   2. concrete v2 header words, whole-buffer FNV-1a32 checksum, f32 px
//      derivation (two-step op order), fontHash/u32 high-bit preservation and
//      v1 read-only compat with literal expected values;
//   3. the kernel's own decoder accepts exactly the canonical assets and
//      rejects corrupted/resealed variants with typed statuses (24 decode,
//      22 invalid id, 29 null pointer, 32 invalid handle, 23 missing id);
//   4. the font-shaper authority (`fs_parse_face` / `fs_font_hash`) reports a
//      fontHash equal to FNV-1a32 of the TTF bytes and detects native-state
//      tampering as a typed ENGINE_STATE_CONFLICT;
//   5. the text-layout kernel facade measures literal advances/metrics from a
//      v2 asset (kern, scaling, letter/word spacing, tabular-nums, xHeight
//      sentinel vs real 0) and exposes the baked kinsoku tables;
//   6. the public font-engine adapter path (`createAssemblyFontEngine`) routes
//      layoutText/measureText through the kernel and restores the atlas-plan
//      provider on dispose;
//   7. negative/fail-closed hygiene: fault-injected export wrappers (plain
//      object overrides since WebAssembly exports are non-writable) surface
//      typed errors or non-zero statuses, never silent success.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import {
  FONT_ASSET_MAGIC,
  FONT_ASSET_VERSION,
  FONT_ASSET_HEADER_BYTES,
  FONT_ASSET_FLAG_HAS_XHEIGHT,
  FONT_ASSET_FLAG_HAS_KERN,
  FONT_ASSET_FLAG_HAS_COVERAGE,
  FONT_ASSET_ADVANCE_MODE_CODEPOINT,
  fnv1a32Bytes,
  encodeFontAsset,
  decodeFontAsset,
} from '../../src/air-font/font-asset.mjs';
import {
  FONT_CORE_ABI_VERSION,
  FONT_CORE_CAPABILITY,
  FONT_CORE_ERROR,
  FONT_CORE_KNOWN_CAPABILITIES,
  FontCoreAdapterError,
  createFontCoreAdapter,
} from '../../src/air-font/font-core-adapter.mjs';
import {
  FONT_AUTHORITY_ERROR,
  FontShaperAuthorityError,
  createFontShaperAuthority,
} from '../../src/air-font/font-shaper-authority.mjs';
import {
  TEXT_LAYOUT_KERNEL_ABI,
  TEXT_LAYOUT_KERNEL_ERROR,
  TextLayoutKernelError,
  createTextLayoutKernel,
} from '../../src/air-font/text-layout.mjs';
import { createAssemblyFontEngine } from '../../src/air-assembly/font-engine.mjs';
import {
  getAtlasPlanKernelProvider,
  setAtlasPlanKernelProvider,
} from '../../src/air-font/glyph-atlas.mjs';
import { buildCustomTtf } from './ttf-builder.mjs';

const CORE_WASM_URL = new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url);
const V1_FIXTURE_URL = new URL(
  '../../crates/audit-layout-kernel/tests/fixtures/font_asset_v1.faf1',
  import.meta.url,
);
const CORE_BYTES = new Uint8Array(readFileSync(CORE_WASM_URL));
const CORE_MODULE = new WebAssembly.Module(CORE_BYTES);
const V1_FIXTURE = new Uint8Array(readFileSync(V1_FIXTURE_URL));

const V2_XHEIGHT_SENTINEL = 0xffffffff;
const CHECKSUM_OFFSET = 104;
const OFF = Object.freeze({
  version: 4,
  flags: 8,
  headerBytes: 12,
  totalBytes: 16,
  faceIndex: 20,
  unitsPerEm: 24,
  fontSizePx: 28,
  ascenderUnits: 32,
  descenderUnits: 36,
  lineGapUnits: 40,
  xHeightUnits: 44,
  fontHash: 48,
  glyphCount: 52,
  advanceMode: 56,
  advanceCount: 60,
  kernCount: 64,
  coverageCount: 68,
  prohibitStartCount: 72,
  prohibitEndCount: 76,
  codepointsOffset: 80,
  advancesOffset: 84,
  kernOffset: 88,
  coverageOffset: 92,
  prohibitStartOffset: 96,
  prohibitEndOffset: 100,
  metricAlgoVersion: 108,
  shapingFlags: 112,
  coverageSource: 116,
  reserved0: 120,
  reserved1: 124,
});

// Typed kernel statuses (crates/audit-layout-kernel/src/v2_abi.rs).
const ERR_OK = 0;
const ERR_INVALID_FONT_ASSET_ID = 22;
const ERR_FONT_ASSET_MISSING = 23;
const ERR_FONT_ASSET_DECODE = 24;
const ERR_NULL_POINTER = 29;
const ERR_INVALID_HANDLE = 32;

function freshCoreExports() {
  return new WebAssembly.Instance(CORE_MODULE, {}).exports;
}

// WebAssembly exports are non-writable, so fault injection builds a plain
// wrapper object delegating every export to the real instance and overriding
// only the target function.
function wrapCoreExports(realExports, overrides = {}) {
  const out = { memory: realExports.memory };
  for (const key of Object.keys(realExports)) {
    if (key === 'memory') continue;
    out[key] = (...args) => realExports[key](...args);
  }
  for (const [key, value] of Object.entries(overrides)) out[key] = value;
  return out;
}

function funcsOnly(exportsObj) {
  const out = {};
  for (const key of Object.keys(exportsObj)) {
    if (key !== 'memory') out[key] = exportsObj[key];
  }
  return out;
}

function closeTo(actual, expected, epsilon = 1e-4, label = '') {
  assert.equal(typeof actual, 'number', `${label}: expected a number, got ${typeof actual}`);
  assert.ok(Number.isFinite(actual), `${label}: expected finite, got ${actual}`);
  assert.ok(
    Math.abs(actual - expected) <= epsilon,
    `${label}: expected ${expected} +/- ${epsilon}, got ${actual}`,
  );
}

function toDataView(bytes) {
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

// Mirrors the v2 checksum definition: FNV-1a32 over the whole buffer with the
// four checksum bytes at offset 104 fed as zero.
function resealV2(bytes) {
  const out = bytes.slice();
  const dv = toDataView(out);
  dv.setUint32(CHECKSUM_OFFSET, 0, true);
  let hash = 0x811c9dc5;
  for (let i = 0; i < out.byteLength; i += 1) {
    hash ^= out[i];
    hash = Math.imul(hash, 0x01000193);
  }
  dv.setUint32(CHECKSUM_OFFSET, hash >>> 0, true);
  return out;
}

function mutateV2(base, mutate, { reseal = true } = {}) {
  const out = base.slice();
  mutate(toDataView(out), out);
  return reseal ? resealV2(out) : out;
}

// The canonical v2 verification asset: 16 code points, one kern pair, three
// coverage intervals, one prohibit-start pair and one prohibit-end pair.
// Every expected value in the tests below is derived from these literal
// inputs and the documented FAF1 v2 semantics, never from the codec itself.
function verificationAsset(overrides = {}) {
  return {
    version: 2,
    unitsPerEm: 2000,
    fontSizePx: 24,
    ascenderUnits: 1600,
    descenderUnits: 480,
    lineGapUnits: 120,
    xHeightUnits: 1000,
    faceIndex: 2,
    fontHash: 0x4654a201,
    metricAlgoVersion: 1,
    shapingFlags: 0x3,
    coverageSource: 2,
    codePoints: [0x20, 0x30, 0x31, 0x32, 0x33, 0x34, 0x35, 0x36, 0x37, 0x38, 0x39, 0x41, 0x56, 0x61, 0x3001, 0x4e2d],
    advancesUnits: [500, 1000, 900, 1000, 1000, 1000, 1000, 1000, 1000, 1000, 1000, 1200, 1240, 1000, 2000, 2000],
    kernPairsUnits: [[0x41, 0x56, -80]],
    coverageIntervals: [[0x20, 0x7e], [0x3001, 0x3002], [0x4e00, 0x9fff]],
    prohibitStartIntervals: [[0x3001, 0x3002]],
    prohibitEndIntervals: [[0xff08, 0xff08]],
    ...overrides,
  };
}

function kernelWithAsset(assetBytes) {
  const exports = freshCoreExports();
  const kernel = createTextLayoutKernel({ exports, memory: exports.memory }, { fontAssetBytes: assetBytes });
  return { exports, kernel };
}

function assertCoreError(fn, code, label) {
  assert.throws(
    fn,
    (error) => {
      assert.ok(
        error instanceof FontCoreAdapterError,
        `${label}: expected FontCoreAdapterError, got ${error && error.name}: ${error && error.message}`,
      );
      assert.equal(error.code, code, `${label}: expected code ${code}, got ${error.code}: ${error.message}`);
      assert.equal(error.errorCode, code);
      return true;
    },
    label,
  );
}

function assertKernelError(fn, code, label) {
  assert.throws(
    fn,
    (error) => {
      assert.ok(
        error instanceof TextLayoutKernelError,
        `${label}: expected TextLayoutKernelError, got ${error && error.name}: ${error && error.message}`,
      );
      assert.equal(error.code, code, `${label}: expected code ${code}, got ${error.code}: ${error.message}`);
      return true;
    },
    label,
  );
}

function rustRegisterStatus(bytes) {
  const exports = freshCoreExports();
  const handle = exports.air_layout_session_new();
  const ptr = exports.air_layout_input_ensure_capacity(bytes.byteLength) >>> 0;
  assert.notEqual(ptr, 0, 'arena staging returned a null pointer');
  new Uint8Array(exports.memory.buffer, ptr, bytes.byteLength).set(bytes);
  const status = exports.air_layout_register_font_asset(handle, 7, ptr, bytes.byteLength) >>> 0;
  exports.air_layout_session_free(handle);
  return status;
}

// ---------------------------------------------------------------------------
// 1. Committed dist surface the codec/kernel binding relies on
// ---------------------------------------------------------------------------

test('KT24 dist exports the FAF1 kernel binding surface: ABI 5, caps 0x7ffffffe, 322 exports (321 fn + 1 memory), 0 imports', () => {
  const exports = freshCoreExports();
  const names = Object.keys(exports);

  assert.equal(names.length, 322, 'dist carries exactly 322 exports (321 fn + 1 memory)');
  assert.equal(WebAssembly.Module.imports(CORE_MODULE).length, 0, 'dist is import-free');
  assert.equal(typeof exports.memory, 'object');
  assert.ok(exports.memory.buffer.byteLength > 0);

  assert.equal(exports.air_core_abi_version(), FONT_CORE_ABI_VERSION);
  assert.equal(FONT_CORE_ABI_VERSION, 5);
  assert.equal(exports.air_core_capabilities() >>> 0, FONT_CORE_KNOWN_CAPABILITIES);
  assert.equal(FONT_CORE_KNOWN_CAPABILITIES, 0x7ffffffe);
  assert.equal(exports.air_layout_text_abi_version(), TEXT_LAYOUT_KERNEL_ABI.ABI_VERSION);
  assert.equal(TEXT_LAYOUT_KERNEL_ABI.ABI_VERSION, 1);

  // The 15 fs_* font-shaper exports the codec/authority bind to.
  const fsExports = names.filter((name) => name.startsWith('fs_'));
  assert.equal(fsExports.length, 18, 'dist carries the 15 core fs_* exports plus 3 atlas-plan exports');
  for (const name of [
    'fs_input_ptr', 'fs_input_capacity', 'fs_input_ensure_capacity',
    'fs_parse_face', 'fs_units_per_em', 'fs_font_hash',
    'fs_ascender_px', 'fs_descender_px', 'fs_line_height_px',
    'fs_advance_of', 'fs_kern_of', 'fs_glyph_bbox',
    'fs_output_ptr', 'fs_fill_advances', 'fs_check_shaping',
  ]) {
    assert.equal(typeof exports[name], 'function', `${name} must be callable`);
  }

  // The 5 text-layout-v1 exports + the layout session/arena/registration path.
  for (const name of [
    'air_layout_text_abi_version',
    'air_layout_text_cluster_boundaries',
    'air_layout_text_break_opportunities',
    'air_layout_text_kinsoku_intervals',
    'air_layout_text_measure',
    'air_layout_session_new',
    'air_layout_session_free',
    'air_layout_register_font_asset',
    'air_layout_input_ensure_capacity',
    'air_layout_input_capacity',
  ]) {
    assert.equal(typeof exports[name], 'function', `${name} must be callable`);
  }

  assert.ok(names.some((name) => name.startsWith('air_style_extras_')), 'M591 air_style_extras_* exports present');
});

// ---------------------------------------------------------------------------
// 2. FAF1 v2 header words, checksum and f32 px derivation (literal values)
// ---------------------------------------------------------------------------

test('KT24 FAF1 v2 encoder pins header words, whole-buffer checksum and two-step f32 px derivation', () => {
  const asset = verificationAsset();
  const bytes = encodeFontAsset(asset);
  const dv = toDataView(bytes);

  assert.ok(bytes instanceof Uint8Array);
  assert.equal(bytes.byteLength, 312);
  assert.equal(String.fromCharCode(bytes[0], bytes[1], bytes[2], bytes[3]), FONT_ASSET_MAGIC);
  assert.equal(FONT_ASSET_VERSION, 2);
  assert.equal(FONT_ASSET_HEADER_BYTES, 128);

  // Canonical layout: header 128 + 16*4 codes + 16*4 advances + 1*16 kern
  // + 3*8 coverage + 1*8 prohibitStart + 1*8 prohibitEnd = 312.
  assert.equal(dv.getUint32(OFF.version, true), 2);
  assert.equal(dv.getUint32(OFF.flags, true), FONT_ASSET_FLAG_HAS_XHEIGHT | FONT_ASSET_FLAG_HAS_KERN | FONT_ASSET_FLAG_HAS_COVERAGE);
  assert.equal(dv.getUint32(OFF.flags, true), 7);
  assert.equal(dv.getUint32(OFF.headerBytes, true), 128);
  assert.equal(dv.getUint32(OFF.totalBytes, true), 312);
  assert.equal(dv.getUint32(OFF.faceIndex, true), 2);
  assert.equal(dv.getUint32(OFF.unitsPerEm, true), 2000);
  assert.equal(dv.getFloat32(OFF.fontSizePx, true), 24);
  assert.equal(dv.getFloat32(OFF.ascenderUnits, true), 1600);
  assert.equal(dv.getFloat32(OFF.descenderUnits, true), 480);
  assert.equal(dv.getFloat32(OFF.lineGapUnits, true), 120);
  assert.equal(dv.getFloat32(OFF.xHeightUnits, true), 1000);
  assert.equal(dv.getUint32(OFF.fontHash, true), 0x4654a201);
  assert.equal(dv.getUint32(OFF.glyphCount, true), 16);
  assert.equal(dv.getUint32(OFF.advanceMode, true), FONT_ASSET_ADVANCE_MODE_CODEPOINT);
  assert.equal(dv.getUint32(OFF.advanceCount, true), 16);
  assert.equal(dv.getUint32(OFF.kernCount, true), 1);
  assert.equal(dv.getUint32(OFF.coverageCount, true), 3);
  assert.equal(dv.getUint32(OFF.prohibitStartCount, true), 1);
  assert.equal(dv.getUint32(OFF.prohibitEndCount, true), 1);
  assert.equal(dv.getUint32(OFF.codepointsOffset, true), 128);
  assert.equal(dv.getUint32(OFF.advancesOffset, true), 192);
  assert.equal(dv.getUint32(OFF.kernOffset, true), 256);
  assert.equal(dv.getUint32(OFF.coverageOffset, true), 272);
  assert.equal(dv.getUint32(OFF.prohibitStartOffset, true), 296);
  assert.equal(dv.getUint32(OFF.prohibitEndOffset, true), 304);
  assert.equal(dv.getUint32(OFF.metricAlgoVersion, true), 1);
  assert.equal(dv.getUint32(OFF.shapingFlags, true), 3);
  assert.equal(dv.getUint32(OFF.coverageSource, true), 2);
  assert.equal(dv.getUint32(OFF.reserved0, true), 0);
  assert.equal(dv.getUint32(OFF.reserved1, true), 0);

  // The stored checksum is FNV-1a32 over [0, totalBytes) with 104..107 zeroed,
  // which differs from the v1 payload-only FNV-1a32 over [128, totalBytes).
  const storedChecksum = dv.getUint32(CHECKSUM_OFFSET, true);
  assert.equal(storedChecksum, 0xd7a2939d);
  assert.equal(storedChecksum, toDataView(resealV2(bytes)).getUint32(CHECKSUM_OFFSET, true));
  assert.equal(fnv1a32Bytes(bytes, 128, bytes.byteLength), 0xc637f7a4);
  assert.notEqual(storedChecksum, fnv1a32Bytes(bytes, 128, bytes.byteLength));
  assert.equal(fnv1a32Bytes(new Uint8Array(0)), 0x811c9dc5);
  assert.equal(fnv1a32Bytes(new TextEncoder().encode('a')), 0xe40c292c);

  // Two-step f32 px derivation: px = f32(f32(units) * f32(fontSizePx)) / f32(unitsPerEm).
  // ascender: f32(1600*24)=38400, /2000 = 19.2
  // descender: f32(480*24)=11520, /2000 = 5.76
  // lineGap: f32(120*24)=2880, /2000 = 1.44
  // xHeight: f32(1000*24)=24000, /2000 = 12
  // advance 0x31 (900 units): f32(900*24)=21600, /2000 = 10.8
  // kern (0x41,0x56) (-80 units): f32(-80*24)=-1920, /2000 = -0.96
  const decoded = decodeFontAsset(bytes);
  assert.equal(decoded.version, 2);
  assert.equal(decoded.hasXHeight, true);
  assert.equal(decoded.xHeightUnits, 1000);
  closeTo(decoded.ascenderPx, 19.2, 1e-4, 'ascenderPx');
  closeTo(decoded.descenderPx, 5.76, 1e-4, 'descenderPx');
  closeTo(decoded.lineGapPx, 1.44, 1e-4, 'lineGapPx');
  closeTo(decoded.xHeightPx, 12, 1e-4, 'xHeightPx');
  closeTo(decoded.ascent, 19.2, 1e-4, 'ascent');
  closeTo(decoded.descent, 5.76, 1e-4, 'descent');
  closeTo(decoded.lineGap, 1.44, 1e-4, 'lineGap');
  closeTo(decoded.xHeight, 12, 1e-4, 'xHeight');
  closeTo(decoded.advances[2], 10.8, 1e-4, 'advances[0x31]');
  closeTo(decoded.advances[0], 6, 1e-4, 'advances[0x20]');
  closeTo(decoded.advances[11], 14.4, 1e-4, 'advances[0x41]');
  closeTo(decoded.advances[12], 14.88, 1e-4, 'advances[0x56]');
  closeTo(decoded.advances[14], 24, 1e-4, 'advances[0x3001]');
  assert.equal(decoded.advances[3], 12);
  assert.equal(decoded.advances[13], 12);
  closeTo(decoded.kernPairs[0].value, -0.96, 1e-4, 'kern(0x41,0x56)');
  assert.equal(decoded.kernPairs[0].left, 0x41);
  assert.equal(decoded.kernPairs[0].right, 0x56);
  assert.equal(decoded.kernPairsUnits[0].value, -80);

  // High-bit fontHash survives the u32 round trip.
  const highBit = encodeFontAsset(verificationAsset({ fontHash: 0xdeadbeef }));
  assert.equal(decodeFontAsset(highBit).fontHash, 0xdeadbeef);
  assert.equal(toDataView(highBit).getUint32(OFF.fontHash, true), 0xdeadbeef);
  // Deterministic encode and decode -> encode fixed point.
  assert.deepEqual(encodeFontAsset(asset), bytes);
  assert.deepEqual(encodeFontAsset(decoded), bytes);
});

// ---------------------------------------------------------------------------
// 3. Kernel decoder (Rust decode_font_asset) accepts/rejects in parity
// ---------------------------------------------------------------------------

test('KT24 Rust kernel registration accepts canonical v2/v1 assets and rejects corrupted bytes with status 24', () => {
  const base = encodeFontAsset(verificationAsset());

  // Canonical v2 and the committed v1 fixture both register with status 0.
  assert.equal(rustRegisterStatus(base), ERR_OK, 'canonical v2 asset registers in the kernel');
  assert.equal(rustRegisterStatus(V1_FIXTURE), ERR_OK, 'v1 fixture registers (read-only compat)');

  // Unresealed mutations fail the whole-buffer checksum gate.
  const badChecksum = mutateV2(base, (dv) => dv.setUint32(OFF.fontHash, 0xdeadbeef, true), { reseal: false });
  assert.throws(() => decodeFontAsset(badChecksum), /checksum mismatch/);
  assert.equal(rustRegisterStatus(badChecksum), ERR_FONT_ASSET_DECODE);

  // Resealed semantic violations are rejected by BOTH the JS codec and the
  // Rust decoder with the same decode status (24), proving the kernel does not
  // trust the JS layer and fails closed independently.
  const invalidCases = [
    ['metricAlgoVersion 0', (dv) => dv.setUint32(OFF.metricAlgoVersion, 0, true)],
    ['shapingFlags unknown bit 0x10', (dv) => dv.setUint32(OFF.shapingFlags, 0x10, true)],
    ['coverageSource 4', (dv) => dv.setUint32(OFF.coverageSource, 4, true)],
    ['coverageSource none with table', (dv) => dv.setUint32(OFF.coverageSource, 0, true)],
    ['xHeight negative zero', (dv) => dv.setUint32(OFF.xHeightUnits, 0x80000000, true)],
    ['xHeight sentinel with flag', (dv) => dv.setUint32(OFF.xHeightUnits, V2_XHEIGHT_SENTINEL, true)],
    ['xHeight non-sentinel without flag', (dv) => dv.setUint32(OFF.flags, 3, true)],
    ['fontSizePx 0', (dv) => dv.setFloat32(OFF.fontSizePx, 0, true)],
    ['fontSizePx -0', (dv) => dv.setUint32(OFF.fontSizePx, 0x80000000, true)],
    ['ascenderUnits negative', (dv) => dv.setFloat32(OFF.ascenderUnits, -1, true)],
    ['descenderUnits negative', (dv) => dv.setFloat32(OFF.descenderUnits, -1, true)],
    ['lineGapUnits NaN', (dv) => dv.setFloat32(OFF.lineGapUnits, Number.NaN, true)],
    ['unitsPerEm 0', (dv) => dv.setUint32(OFF.unitsPerEm, 0, true)],
    ['reserved0 nonzero', (dv) => dv.setUint32(OFF.reserved0, 1, true)],
    ['glyphCount mismatch', (dv) => dv.setUint32(OFF.glyphCount, 15, true)],
    ['advanceMode 2', (dv) => dv.setUint32(OFF.advanceMode, 2, true)],
    ['unknown flag bit 8', (dv) => dv.setUint32(OFF.flags, 15, true)],
    ['codepointsOffset wrong', (dv) => dv.setUint32(OFF.codepointsOffset, 132, true)],
    ['headerBytes 127', (dv) => dv.setUint32(OFF.headerBytes, 127, true)],
    ['totalBytes wrong', (dv) => dv.setUint32(OFF.totalBytes, 300, true)],
    ['version 3', (dv) => dv.setUint32(OFF.version, 3, true)],
    ['kern reserved nonzero', (dv) => dv.setUint32(268, 1, true)],
    ['kern zero value', (dv) => dv.setFloat32(264, 0, true)],
    ['advance negative', (dv) => dv.setFloat32(196, -1, true)],
    ['codePoint unsorted', (dv) => { dv.setUint32(128, 0x41, true); dv.setUint32(132, 0x20, true); }],
    ['codePoint surrogate', (dv) => dv.setUint32(128, 0xd800, true)],
    ['interval surrogate', (dv) => { dv.setUint32(272, 0xd7ff, true); dv.setUint32(276, 0xe000, true); }],
    ['interval inverted', (dv) => { dv.setUint32(272, 0x50, true); dv.setUint32(276, 0x20, true); }],
    ['interval out of range', (dv) => { dv.setUint32(272, 0x20, true); dv.setUint32(276, 0x110000, true); }],
  ];
  for (const [label, mutate] of invalidCases) {
    const mutated = mutateV2(base, mutate);
    assert.throws(
      () => decodeFontAsset(mutated),
      (error) => error instanceof RangeError || error instanceof TypeError,
      `${label}: JS codec must reject`,
    );
    assert.equal(
      rustRegisterStatus(mutated),
      ERR_FONT_ASSET_DECODE,
      `${label}: Rust kernel decoder must reject with FONT_ASSET_DECODE (24)`,
    );
  }

  // Raw direct status codes for pointer/id/handle violations (never silent 0).
  const exports = freshCoreExports();
  const handle = exports.air_layout_session_new();
  assert.notEqual(handle, 0);
  const stage = (arr) => {
    const ptr = exports.air_layout_input_ensure_capacity(arr.byteLength) >>> 0;
    new Uint8Array(exports.memory.buffer, ptr, arr.byteLength).set(arr);
    return ptr;
  };
  let ptr = stage(base);
  assert.equal(exports.air_layout_register_font_asset(handle, 0xffffffff, ptr, base.byteLength) >>> 0, ERR_INVALID_FONT_ASSET_ID);
  assert.equal(exports.air_layout_register_font_asset(handle, 7, 0, 10) >>> 0, ERR_NULL_POINTER);
  assert.equal(exports.air_layout_register_font_asset(handle, 7, ptr, 0) >>> 0, ERR_FONT_ASSET_DECODE);
  assert.equal(exports.air_layout_register_font_asset(9999, 7, ptr, base.byteLength) >>> 0, ERR_INVALID_HANDLE);

  // A truncated payload registers as decode failure, and a failed re-register
  // over an existing id is atomic: the previous valid asset stays queryable.
  assert.equal(exports.air_layout_register_font_asset(handle, 7, ptr, base.byteLength) >>> 0, ERR_OK);
  const truncated = base.slice(0, 64);
  ptr = stage(truncated);
  assert.equal(exports.air_layout_register_font_asset(handle, 7, ptr, truncated.byteLength) >>> 0, ERR_FONT_ASSET_DECODE);
  const facade = createTextLayoutKernel({ exports, memory: exports.memory }, { sessionHandle: handle, fontAssetId: 7 });
  try {
    const measured = facade.measure('AV', { fontSizePx: 24, lineHeightPx: 30 });
    assert.equal(measured.advances.length, 2);
    closeTo(measured.advances[0], 14.4, 1e-4, 'atomic register: A advance preserved');
    closeTo(measured.advances[1], 13.92, 1e-4, 'atomic register: V advance preserved');
  } finally {
    facade.dispose();
    exports.air_layout_session_free(handle);
  }
});

// ---------------------------------------------------------------------------
// 4. fontHash consistency: shaper authority fs_font_hash == FNV-1a32(TTF)
// ---------------------------------------------------------------------------

test('KT24 font-shaper authority reports fontHash == FNV-1a32(TTF) and detects native-state tampering', () => {
  const ttf = buildCustomTtf({
    unitsPerEm: 1000,
    ascender: 800,
    descender: -200,
    lineGap: 0,
    charAdvances: { A: 600, V: 620 },
    kernUnits: { 'A,V': -50 },
  });
  const expectedHash = fnv1a32Bytes(ttf);
  assert.equal(expectedHash, 0x3b3be6c9);
  assert.equal(ttf.byteLength, 368);

  const exports = freshCoreExports();
  const authority = createFontShaperAuthority(exports);
  assert.equal(authority.mode, 'unified-core');
  assert.equal(authority.coreAbiVersion, 5);

  const metrics = authority.parseFace(ttf, { fontSizePx: 20 });
  assert.equal(metrics.unitsPerEm, 1000);
  assert.equal(metrics.fontSizePx, 20);
  assert.equal(metrics.fontHash, expectedHash);
  assert.equal(metrics.fontHash, exports.fs_font_hash() >>> 0);
  assert.equal(metrics.ascent, 16);
  assert.equal(metrics.descent, 4);
  assert.equal(metrics.lineHeightPx, 20);
  assert.equal(metrics.ascenderUnits, 800);
  assert.equal(metrics.descenderUnits, -200);
  assert.equal(metrics.lineGapUnits, 0);
  assert.equal(metrics.xHeight, null);
  assert.equal(metrics.hasXHeight, false);
  assert.equal(authority.fontHash(), expectedHash);
  assert.equal(authority.unitsPerEm(), 1000);
  assert.equal(authority.ascenderPx(), 16);
  assert.equal(authority.descenderPx(), 4);
  assert.equal(authority.descenderPxSigned(), -4);
  assert.equal(authority.lineHeightPx(), 20);

  // Advances and kern are literal spec values: A=600u, V=620u at 20px/1000upem,
  // kern A,V=-50u => -1px.
  assert.equal(authority.getAdvance(0x41), 12);
  closeTo(authority.getAdvance(0x56), 12.4, 1e-4, 'authority advance V');
  closeTo(authority.getKern(0x41, 0x56), -1, 1e-4, 'authority kern A,V');
  assert.equal(authority.getKern(0x41, 0x42), 0);
  assert.deepEqual(Array.from(authority.fillAdvances([0x41, 0x56])), [12, Math.fround(12.4)]);

  // A different TTF yields a different hash (not a constant placeholder).
  const otherTtf = buildCustomTtf({
    unitsPerEm: 1000,
    ascender: 800,
    descender: -200,
    lineGap: 0,
    charAdvances: { A: 610, V: 620 },
  });
  const otherHash = fnv1a32Bytes(otherTtf);
  assert.notEqual(otherHash, expectedHash);
  const otherAuthority = createFontShaperAuthority(freshCoreExports());
  const otherMetrics = otherAuthority.parseFace(otherTtf, { fontSizePx: 20 });
  assert.equal(otherMetrics.fontHash, otherHash);

  // Fault-injected fs_font_hash returning a different value after parse makes
  // the authority fail closed with ENGINE_STATE_CONFLICT (never stale success).
  const real = freshCoreExports();
  let fakeHash = false;
  const wrapped = wrapCoreExports(real, {
    fs_font_hash: () => (fakeHash ? 0xdeadbeef : real.fs_font_hash()),
  });
  const tampered = createFontShaperAuthority(wrapped);
  tampered.parseFace(ttf, { fontSizePx: 20 });
  assert.equal(tampered.fontHash(), expectedHash);
  fakeHash = true;
  assert.throws(
    () => tampered.fontHash(),
    (error) => {
      assert.ok(error instanceof FontShaperAuthorityError, `expected FontShaperAuthorityError, got ${error && error.name}`);
      assert.equal(error.code, FONT_AUTHORITY_ERROR.ENGINE_STATE_CONFLICT);
      assert.equal(error.reason, 'native-state-changed');
      return true;
    },
    'tampered fs_font_hash must surface ENGINE_STATE_CONFLICT',
  );
});

// ---------------------------------------------------------------------------
// 5. Text-layout kernel: literal advances, metrics, spacing, xHeight sentinel
// ---------------------------------------------------------------------------

test('KT24 text-layout kernel measures literal v2 advances, kern, scaling, spacing, tabular-nums and xHeight', () => {
  const bytes = encodeFontAsset(verificationAsset());
  const { kernel } = kernelWithAsset(bytes);
  try {
    // AV at 24px: A advance 14.4, V advance 14.88 with kern -0.96 applied to
    // the second glyph => 14.88 - 0.96 = 13.92. Line box: ascent 19.2,
    // descent 5.76, lineGap 1.44 => normal line height 19.2 + 5.76 + 1.44 =
    // 26.4. Explicit lineHeightPx 30 => lineBoxHeight 30, lineAscent =
    // (30 - (19.2 + 5.76)) / 2 + 19.2 = 21.72. xHeight = 12.
    const m = kernel.measure('AV', { fontSizePx: 24, lineHeightPx: 30, whiteSpace: 'normal' });
    assert.equal(m.advances.length, 2);
    closeTo(m.advances[0], 14.4, 1e-4, 'A advance');
    closeTo(m.advances[1], 13.92, 1e-4, 'V advance with kern');
    closeTo(m.ascent, 19.2, 1e-4, 'ascent');
    closeTo(m.descent, 5.76, 1e-4, 'descent');
    closeTo(m.normalLineHeight, 26.4, 1e-4, 'normalLineHeight');
    closeTo(m.lineAscent, 21.72, 1e-4, 'lineAscent');
    assert.equal(m.lineBoxHeight, 30);
    closeTo(m.xHeight, 12, 1e-4, 'xHeight');

    // Kern off: V keeps its raw 14.88 advance.
    const noKern = kernel.measure('AV', { fontSizePx: 24, lineHeightPx: 30, applyKerning: false });
    closeTo(noKern.advances[1], 14.88, 1e-4, 'V advance without kern');

    // Font-size scaling is linear: at 48px everything doubles.
    const scaled = kernel.measure('AV', { fontSizePx: 48, lineHeightPx: 60, whiteSpace: 'normal' });
    closeTo(scaled.advances[0], 28.8, 1e-4, 'A advance @48px');
    closeTo(scaled.advances[1], 27.84, 1e-4, 'V advance @48px');
    closeTo(scaled.ascent, 38.4, 1e-4, 'ascent @48px');
    closeTo(scaled.descent, 11.52, 1e-4, 'descent @48px');
    closeTo(scaled.normalLineHeight, 52.8, 1e-4, 'normalLineHeight @48px');
    closeTo(scaled.xHeight, 24, 1e-4, 'xHeight @48px');
    assert.equal(scaled.lineBoxHeight, 60);

    // letterSpacing 1.5 + wordSpacing 3 on "A V": per-cluster letterSpacing
    // applies after every cluster (including the space), wordSpacing adds 3 to
    // the U+0020 space. A = 14.4 + 1.5 = 15.9; space = 6 + 1.5 + 3 = 10.5;
    // V has no kern with space, so 14.88 + 1.5 = 16.38.
    const spaced = kernel.measure('A V', {
      fontSizePx: 24,
      lineHeightPx: 30,
      letterSpacing: 1.5,
      wordSpacing: 3,
      whiteSpace: 'normal',
    });
    assert.equal(spaced.advances.length, 3);
    closeTo(spaced.advances[0], 15.9, 1e-4, 'A + letterSpacing');
    closeTo(spaced.advances[1], 10.5, 1e-4, 'space + letterSpacing + wordSpacing');
    closeTo(spaced.advances[2], 16.38, 1e-4, 'V + letterSpacing');

    // Tabular-nums normalizes ASCII digits to the common (max) advance of
    // 0..9: 0x31 has 900u (10.8px) while all others are 1000u (12px), so all
    // digits become 12px with tabularNumeric enabled.
    const digitsPlain = kernel.measure('123', { fontSizePx: 24, lineHeightPx: 30 });
    closeTo(digitsPlain.advances[0], 10.8, 1e-4, 'digit 1 proportional advance');
    closeTo(digitsPlain.advances[1], 12, 1e-4, 'digit 2 proportional advance');
    closeTo(digitsPlain.advances[2], 12, 1e-4, 'digit 3 proportional advance');
    const digitsTab = kernel.measure('123', { fontSizePx: 24, lineHeightPx: 30, tabularNumeric: true });
    assert.deepEqual(digitsTab.advances.map((v) => Math.round(v * 1e4) / 1e4), [12, 12, 12]);

    // lineHeightPx omitted => lineAscent / lineBoxHeight are null sentinels
    // while normalLineHeight still reflects the baked metrics.
    const noLineHeight = kernel.measure('A', { fontSizePx: 24 });
    assert.equal(noLineHeight.lineAscent, null);
    assert.equal(noLineHeight.lineBoxHeight, null);
    closeTo(noLineHeight.normalLineHeight, 26.4, 1e-4, 'normalLineHeight without explicit lineHeightPx');
  } finally {
    kernel.dispose();
  }

  // xHeight sentinel vs a real measured 0: HAS_XHEIGHT clear reports null,
  // HAS_XHEIGHT set with 0 reports 0 (never confused).
  for (const [xHeightUnits, expected] of [[undefined, null], [0, 0], [500, 6]]) {
    const assetBytes = encodeFontAsset(verificationAsset({
      xHeightUnits,
      coverageIntervals: [],
      coverageSource: 0,
      prohibitStartIntervals: [],
      prohibitEndIntervals: [],
      kernPairsUnits: [],
      codePoints: [0x41],
      advancesUnits: [1200],
    }));
    const { kernel: k } = kernelWithAsset(assetBytes);
    try {
      const m = k.measure('A', { fontSizePx: 24, lineHeightPx: 30 });
      if (expected === null) {
        assert.equal(m.xHeight, null, 'missing xHeight sentinel decodes to null');
      } else {
        closeTo(m.xHeight, expected, 1e-4, `xHeight ${xHeightUnits}`);
      }
    } finally {
      k.dispose();
    }
  }
});

// ---------------------------------------------------------------------------
// 6. Kernel tables: kinsoku intervals, break opportunities, cluster boundaries
// ---------------------------------------------------------------------------

test('KT24 kernel reads baked FAF1 v2 kinsoku tables and grapheme/break tables with literal results', () => {
  const bytes = encodeFontAsset(verificationAsset());
  const { kernel } = kernelWithAsset(bytes);
  try {
    // Baked prohibit-start [[0x3001,0x3002]] and prohibit-end [[0xff08,0xff08]].
    assert.deepEqual(kernel.kinsokuIntervals('prohibit-start'), [{ start: 0x3001, end: 0x3002 }]);
    assert.deepEqual(kernel.kinsokuIntervals('prohibit-end'), [{ start: 0xff08, end: 0xff08 }]);
    // Unknown kind fails closed.
    assertKernelError(() => kernel.kinsokuIntervals('bogus'), TEXT_LAYOUT_KERNEL_ERROR.INVALID_ARGUMENT, 'unknown kinsoku kind');

    // "AV AV": only break opportunity is after the space at scalar index 3.
    assert.deepEqual(kernel.breakOpportunities('AV AV', { whiteSpace: 'normal' }), [3]);

    // UAX #29 clusters: 'A' + combining acute + 'B' => boundaries [0, 2, 3];
    // family emoji ZWJ sequence + 'x' => [0, 5, 6].
    assert.deepEqual(kernel.clusterBoundaries('A\u0301B'), [0, 2, 3]);
    assert.deepEqual(kernel.clusterBoundaries('👨‍👩‍👧x'), [0, 5, 6]);

    // The same asset with multiple prohibit-start intervals preserves order.
    const twoProhibit = encodeFontAsset(verificationAsset({
      prohibitStartIntervals: [[0x30fb, 0x30fe], [0x3001, 0x3002]],
    }));
    const { kernel: k2 } = kernelWithAsset(twoProhibit);
    try {
      assert.deepEqual(k2.kinsokuIntervals('prohibit-start'), [
        { start: 0x3001, end: 0x3002 },
        { start: 0x30fb, end: 0x30fe },
      ]);
    } finally {
      k2.dispose();
    }
  } finally {
    kernel.dispose();
  }

  // The committed v1 fixture bakes 57 prohibit-start and 19 prohibit-end
  // intervals (first pair [33,33], end [40,40]) and at 16px/2048upem measures
  // A=10.5 (1344 units), V=9.0 (1312 - 160 kern units) with ascent 12.796875,
  // descent 3.203125, normalLineHeight 16.5234375 and xHeight 8.453125.
  const { kernel: v1Kernel } = kernelWithAsset(V1_FIXTURE);
  try {
    const ps = v1Kernel.kinsokuIntervals('prohibit-start');
    const pe = v1Kernel.kinsokuIntervals('prohibit-end');
    assert.equal(ps.length, 57);
    assert.equal(pe.length, 19);
    assert.deepEqual(ps[0], { start: 33, end: 33 });
    assert.deepEqual(pe[0], { start: 40, end: 40 });
    const measured = v1Kernel.measure('AV', { fontSizePx: 16, lineHeightPx: 17 });
    closeTo(measured.advances[0], 10.5, 1e-4, 'v1 fixture A advance');
    closeTo(measured.advances[1], 9, 1e-4, 'v1 fixture V advance');
    closeTo(measured.ascent, 12.796875, 1e-4, 'v1 fixture ascent');
    closeTo(measured.descent, 3.203125, 1e-4, 'v1 fixture descent');
    closeTo(measured.normalLineHeight, 16.5234375, 1e-4, 'v1 fixture normalLineHeight');
    closeTo(measured.xHeight, 8.453125, 1e-4, 'v1 fixture xHeight');
  } finally {
    v1Kernel.dispose();
  }
});

// ---------------------------------------------------------------------------
// 7. Direct wasm export binding with manual ptr/len staging and memory refresh
// ---------------------------------------------------------------------------

test('KT24 direct air_layout_text_measure binding with manual arena writes returns literal metrics and refreshes views after growth', () => {
  const bytes = encodeFontAsset(verificationAsset());
  const exports = freshCoreExports();
  const handle = exports.air_layout_session_new();
  assert.notEqual(handle, 0);

  // Staging the FAF1 bytes may grow memory; always re-read the live buffer.
  const fontPtr = exports.air_layout_input_ensure_capacity(bytes.byteLength) >>> 0;
  assert.notEqual(fontPtr, 0);
  assert.equal(exports.air_layout_input_capacity() >>> 0 >= bytes.byteLength, true);
  new Uint8Array(exports.memory.buffer, fontPtr, bytes.byteLength).set(bytes);
  assert.equal(exports.air_layout_register_font_asset(handle, 7, fontPtr, bytes.byteLength) >>> 0, ERR_OK);

  // Stage the request manually: text "AV" at offset 0, a 32-byte options
  // struct at offset 4, advances output at offset 40, count at 56, metrics at 60.
  const slotBytes = 2 + 32 + 16 + 4 + 32 + 32;
  const slot = exports.air_layout_input_ensure_capacity(slotBytes) >>> 0;
  assert.notEqual(slot, 0);
  // Refresh the DataView/Uint8Array after ensure_capacity (may have grown).
  new Uint8Array(exports.memory.buffer, slot, 2).set([0x41, 0x56]);
  const dv = new DataView(exports.memory.buffer);
  dv.setFloat32(slot + 4, 24, true); // fontSizePx
  dv.setFloat32(slot + 8, 0, true); // letterSpacing
  dv.setFloat32(slot + 12, 0, true); // wordSpacing
  dv.setFloat32(slot + 16, 30, true); // lineHeightPx
  dv.setUint32(slot + 20, 1, true); // whiteSpace: normal
  dv.setUint32(slot + 24, 0, true); // textTransform: none
  dv.setUint32(slot + 28, 8, true); // tabSize
  dv.setUint32(slot + 32, 1, true); // flags: applyKerning
  const outPtr = slot + 40;
  const countPtr = slot + 56;
  const metricsPtr = slot + 60;
  const status = exports.air_layout_text_measure(
    handle, 7, slot, 2, slot + 4, outPtr, 4, countPtr, metricsPtr,
  ) >>> 0;
  assert.equal(status, ERR_OK);

  const out = new DataView(exports.memory.buffer);
  assert.equal(out.getUint32(countPtr, true), 2);
  closeTo(out.getFloat32(outPtr, true), 14.4, 1e-4, 'raw A advance');
  closeTo(out.getFloat32(outPtr + 4, true), 13.92, 1e-4, 'raw V advance with kern');
  closeTo(out.getFloat32(metricsPtr, true), 19.2, 1e-4, 'raw ascent');
  closeTo(out.getFloat32(metricsPtr + 4, true), 5.76, 1e-4, 'raw descent');
  closeTo(out.getFloat32(metricsPtr + 8, true), 26.4, 1e-4, 'raw normalLineHeight');
  closeTo(out.getFloat32(metricsPtr + 12, true), 21.72, 1e-4, 'raw lineAscent');
  assert.equal(out.getFloat32(metricsPtr + 16, true), 30, 'raw lineBoxHeight');
  closeTo(out.getFloat32(metricsPtr + 20, true), 12, 1e-4, 'raw xHeight');

  // Unregistered font asset id fails closed with FONT_ASSET_MISSING (23).
  const missingStatus = exports.air_layout_text_measure(
    handle, 8, slot, 2, slot + 4, outPtr, 4, countPtr, metricsPtr,
  ) >>> 0;
  assert.equal(missingStatus, ERR_FONT_ASSET_MISSING);

  // Invalid session handle fails closed with INVALID_HANDLE (32).
  const badHandleStatus = exports.air_layout_text_measure(
    9999, 7, slot, 2, slot + 4, outPtr, 4, countPtr, metricsPtr,
  ) >>> 0;
  assert.equal(badHandleStatus, ERR_INVALID_HANDLE);

  exports.air_layout_session_free(handle);

  // Growing memory invalidates old typed-array views; confirm fresh views see
  // the new backing buffer and the staged bytes survive growth.
  const growExports = freshCoreExports();
  const before = growExports.memory.buffer;
  const cap = growExports.fs_input_ensure_capacity(1024 * 1024) >>> 0;
  assert.notEqual(cap, 0);
  const after = growExports.memory.buffer;
  assert.notEqual(before, after, 'fs_input_ensure_capacity grew memory');
  assert.equal(before.byteLength, 0, 'old ArrayBuffer detached after growth');
  new Uint8Array(after, cap, 4).set([0xde, 0xad, 0xbe, 0xef]);
  assert.deepEqual(Array.from(new Uint8Array(growExports.memory.buffer, cap, 4)), [0xde, 0xad, 0xbe, 0xef]);
});

// ---------------------------------------------------------------------------
// 8. Public adapter paths: font-core adapter + assembly font engine
// ---------------------------------------------------------------------------

test('KT24 font-core adapter and assembly font engine bind the committed dist kernel with literal values', () => {
  const ttf = buildCustomTtf({
    unitsPerEm: 1000,
    ascender: 800,
    descender: -200,
    lineGap: 0,
    charAdvances: { A: 600, V: 620 },
    kernUnits: { 'A,V': -50 },
  });
  const ttfWithBoxes = buildCustomTtf({
    unitsPerEm: 1000,
    ascender: 800,
    descender: -200,
    lineGap: 0,
    charAdvances: { A: 600, V: 620 },
    kernUnits: { 'A,V': -50 },
    glyphBoxes: { A: [10, -20, 110, 80] },
  });
  assert.equal(ttf.byteLength, 368);
  assert.equal(ttfWithBoxes.byteLength, 404);

  // Font-core adapter over dist: staged font bytes + parseFace + literal queries.
  const adapter = createFontCoreAdapter(freshCoreExports());
  assert.equal(adapter.mode, 'unified-core');
  assert.equal(adapter.coreAbiVersion, 5);
  assert.equal(adapter.capabilities, FONT_CORE_KNOWN_CAPABILITIES);
  assert.equal(adapter.hasCapability(FONT_CORE_CAPABILITY.FONT), true);
  assert.equal(adapter.hasCapability(FONT_CORE_CAPABILITY.STYLE), true);

  const staged = adapter.stageInput(ttf);
  assert.equal(staged.byteLength, 368);
  assert.ok(staged.ptr > 0);
  assert.equal(adapter.inputPtr(), staged.ptr);
  assert.ok(adapter.inputCapacity() >= 368);

  const parsed = adapter.parseFace(0, 20);
  assert.deepEqual(parsed, { ok: true, status: 0, faceIndex: 0, fontSizePx: 20 });
  assert.equal(adapter.unitsPerEm(), 1000);
  assert.equal(adapter.fontHash(), 0x3b3be6c9);
  assert.equal(adapter.ascenderPx(), 16);
  assert.equal(adapter.descenderPx(), -4);
  assert.equal(adapter.lineHeightPx(), 20);
  assert.equal(adapter.advanceOf(0x41), 12);
  closeTo(adapter.advanceOf(0x56), 12.4, 1e-4, 'adapter advance V');
  closeTo(adapter.kernOf(0x41, 0x56), -1, 1e-4, 'adapter kern A,V');
  assert.deepEqual(Array.from(adapter.fillAdvances([0x41, 0x56])), [12, Math.fround(12.4)]);
  assert.deepEqual(adapter.checkShaping([0x41, 0x56]), { ok: true, code: 0, reason: 'ok' });

  // Glyph ink bbox comes from the outline table of the staged face.
  adapter.stageInput(ttfWithBoxes);
  adapter.parseFace(0, 20);
  assert.deepEqual(adapter.glyphBBox(0x41), { xMin: 10, yMin: -20, xMax: 110, yMax: 80 });

  // Assembly font engine over dist + FAF1 v2 bytes: kernel-backed layout.
  const bytes = encodeFontAsset(verificationAsset());
  const exports = freshCoreExports();
  const initialProvider = getAtlasPlanKernelProvider();
  const engine = createAssemblyFontEngine({
    shaperExports: exports,
    fontAsset: bytes,
    fontFamily: 'FixtureSans',
    defaultFontSizePx: 24,
  });
  try {
    const stats = engine.getStats();
    assert.equal(stats.metricsSource, 'font-asset');
    assert.equal(stats.fontAssetCount, 1);
    assert.equal(engine.fontAssetBacked, true);
    const sources = engine.getFontAssetSources();
    assert.equal(sources.length, 1);
    assert.equal(sources[0].primary, true);
    assert.equal(sources[0].family, null);
    assert.equal(sources[0].bytes.byteLength, bytes.byteLength);

    const measured = engine.measureText('AV', { family: 'FixtureSans', sizePx: 24, lineHeight: 30, whiteSpace: 'nowrap' });
    assert.equal(stats.textLayoutKernel, 'pending', 'kernel is resolved lazily on first layout call');
    assert.equal(engine.getStats().textLayoutKernel, 'unified-core');
    closeTo(measured.width, 28.32, 1e-4, 'engine measureText AV width');
    assert.equal(measured.height, 30);

    const laid = engine.layoutText({
      text: 'A V',
      font: { family: 'FixtureSans', sizePx: 24 },
      lineHeightPx: 30,
      whiteSpace: 'nowrap',
      letterSpacing: 1.5,
      wordSpacing: 3,
    });
    assert.equal(laid.lines.length, 1);
    assert.equal(laid.lines[0].glyphs.length, 3);
    closeTo(laid.lines[0].glyphs[0].advancePx, 15.9, 1e-4, 'engine glyph A advance');
    closeTo(laid.lines[0].glyphs[1].advancePx, 10.5, 1e-4, 'engine glyph space advance');
    closeTo(laid.lines[0].glyphs[2].advancePx, 16.38, 1e-4, 'engine glyph V advance');
    closeTo(laid.width, 42.78, 1e-4, 'engine layout width');
    closeTo(laid.ascentPx, 19.2, 1e-4, 'engine ascentPx');
    closeTo(laid.descentPx, 5.76, 1e-4, 'engine descentPx');
    assert.equal(laid.glyphCount, 3);
    assert.equal(laid.lines[0].glyphs[0].fontId, 'FixtureSans|400|normal|2');
  } finally {
    engine.dispose();
  }
  assert.equal(getAtlasPlanKernelProvider(), initialProvider, 'dispose restores the previous atlas-plan provider');
});

// ---------------------------------------------------------------------------
// 9. Negative / fail-closed: fault-injected export wrappers
// ---------------------------------------------------------------------------

test('KT24 fault-injected export wrappers fail closed with typed errors or non-zero statuses', () => {
  const bytes = encodeFontAsset(verificationAsset());
  const real = freshCoreExports();

  // WebAssembly export objects are non-writable, so wrappers are plain objects.
  assert.throws(() => { real.fs_font_hash = () => 1; }, TypeError, 'wasm exports are read-only');

  // Font-core adapter binding validation: missing export and ABI mismatch.
  const missingKern = wrapCoreExports(real);
  delete missingKern.fs_kern_of;
  assertCoreError(() => createFontCoreAdapter(missingKern), FONT_CORE_ERROR.MISSING_EXPORTS, 'missing fs_kern_of');

  const wrongAbi = wrapCoreExports(real, { air_core_abi_version: () => 4 });
  assertCoreError(() => createFontCoreAdapter(wrongAbi), FONT_CORE_ERROR.CORE_ABI_VERSION_MISMATCH, 'core ABI 4');

  const wrongCaps = wrapCoreExports(real, { air_core_capabilities: () => 0x1 });
  assertCoreError(() => createFontCoreAdapter(wrongCaps), FONT_CORE_ERROR.CAPABILITIES_INVALID, 'capabilities reserved bit');

  // Adapter runtime faults: malformed results and thrown traps are typed.
  const badHash = createFontCoreAdapter(wrapCoreExports(real, { fs_font_hash: () => Number.NaN }));
  assertCoreError(() => badHash.fontHash(), FONT_CORE_ERROR.INVALID_RESULT, 'fs_font_hash NaN');

  const trapParse = createFontCoreAdapter(wrapCoreExports(real, {
    fs_parse_face: () => { throw new Error('injected trap'); },
  }));
  trapParse.stageInput(new Uint8Array([0, 1, 0, 0]));
  assertCoreError(() => trapParse.parseFace(0, 20), FONT_CORE_ERROR.EXPORT_CALL_FAILED, 'fs_parse_face trap');

  const nullStage = createFontCoreAdapter(wrapCoreExports(real, { fs_input_ensure_capacity: () => 0 }));
  assertCoreError(() => nullStage.stageInput(new Uint8Array(16)), FONT_CORE_ERROR.MEMORY_OUT_OF_BOUNDS, 'null stage pointer');

  const shortStage = createFontCoreAdapter(wrapCoreExports(real, { fs_input_capacity: () => 8 }));
  assertCoreError(() => shortStage.stageInput(new Uint8Array(368)), FONT_CORE_ERROR.INPUT_CAPACITY_SHORT, 'short input capacity');

  const shortFill = createFontCoreAdapter(wrapCoreExports(real, { fs_fill_advances: () => 1 }));
  shortFill.stageInput(new Uint8Array([0, 1, 0, 0]));
  assertCoreError(() => shortFill.fillAdvances([0x41, 0x56]), FONT_CORE_ERROR.FILL_ADVANCES_FAILED, 'fs_fill_advances short count');

  const badBBox = createFontCoreAdapter(wrapCoreExports(real, { fs_glyph_bbox: () => 1.5 }));
  badBBox.stageInput(new Uint8Array([0, 1, 0, 0]));
  assertCoreError(() => badBBox.glyphBBox(0x41), FONT_CORE_ERROR.INVALID_RESULT, 'fs_glyph_bbox non-integer');

  // Real adapter glyphBBox no-glyph fails closed with typed GLYPH_BBOX_FAILED.
  const noGlyphAdapter = createFontCoreAdapter(freshCoreExports());
  noGlyphAdapter.stageInput(buildCustomTtf({ charAdvances: { A: 600 } }));
  noGlyphAdapter.parseFace(0, 20);
  assertCoreError(() => noGlyphAdapter.glyphBBox(0x42), FONT_CORE_ERROR.GLYPH_BBOX_FAILED, 'glyphBBox no-glyph');

  // Text-layout kernel facade: ABI mismatch, non-integer result, injected
  // status codes and corrupt bytes all fail closed with typed errors.
  const wrongTextAbi = wrapCoreExports(real, { air_layout_text_abi_version: () => 2 });
  assertKernelError(
    () => createTextLayoutKernel({ exports: wrongTextAbi, memory: real.memory }),
    TEXT_LAYOUT_KERNEL_ERROR.ABI_VERSION_MISMATCH,
    'text ABI 2',
  );

  const registerFail = wrapCoreExports(real, { air_layout_register_font_asset: () => ERR_FONT_ASSET_DECODE });
  assert.throws(
    () => createTextLayoutKernel({ exports: registerFail, memory: real.memory }, { fontAssetBytes: bytes }),
    (error) => {
      assert.ok(error instanceof TextLayoutKernelError);
      assert.equal(error.code, TEXT_LAYOUT_KERNEL_ERROR.KERNEL_STATUS);
      assert.equal(error.status, ERR_FONT_ASSET_DECODE);
      assert.equal(error.statusName, 'FONT_ASSET_DECODE');
      return true;
    },
    'register status 24 surfaces typed KERNEL_STATUS',
  );

  const measureMissing = wrapCoreExports(real, { air_layout_text_measure: () => ERR_FONT_ASSET_MISSING });
  const missingKernel = createTextLayoutKernel({ exports: measureMissing, memory: real.memory }, { fontAssetBytes: bytes });
  try {
    assert.throws(
      () => missingKernel.measure('AV', { fontSizePx: 24, lineHeightPx: 30 }),
      (error) => {
        assert.ok(error instanceof TextLayoutKernelError);
        assert.equal(error.code, TEXT_LAYOUT_KERNEL_ERROR.KERNEL_STATUS);
        assert.equal(error.status, ERR_FONT_ASSET_MISSING);
        assert.equal(error.statusName, 'FONT_ASSET_MISSING');
        return true;
      },
      'measure status 23 surfaces typed KERNEL_STATUS',
    );
  } finally {
    missingKernel.dispose();
  }

  const nonIntegerMeasure = wrapCoreExports(real, { air_layout_text_measure: () => 'oops' });
  const badResultKernel = createTextLayoutKernel({ exports: nonIntegerMeasure, memory: real.memory }, { fontAssetBytes: bytes });
  try {
    assertKernelError(
      () => badResultKernel.measure('AV', { fontSizePx: 24, lineHeightPx: 30 }),
      TEXT_LAYOUT_KERNEL_ERROR.INVALID_RESULT,
      'non-integer measure result',
    );
  } finally {
    badResultKernel.dispose();
  }

  // Corrupt FAF1 bytes passed through the facade surface the kernel's own
  // decode rejection (24), never a silent success.
  const corrupt = mutateV2(bytes, (dv) => dv.setFloat32(OFF.ascenderUnits, -1, true));
  const corruptExports = freshCoreExports();
  assert.throws(
    () => createTextLayoutKernel({ exports: corruptExports, memory: corruptExports.memory }, { fontAssetBytes: corrupt }),
    (error) => {
      assert.ok(error instanceof TextLayoutKernelError);
      assert.equal(error.code, TEXT_LAYOUT_KERNEL_ERROR.KERNEL_STATUS);
      assert.equal(error.status, ERR_FONT_ASSET_DECODE);
      return true;
    },
    'corrupt resealed asset fails closed with status 24',
  );

  // Invalid API arguments fail closed before touching the kernel.
  const { kernel } = kernelWithAsset(bytes);
  try {
    assertKernelError(() => kernel.measure('AV', { fontSizePx: 0 }), TEXT_LAYOUT_KERNEL_ERROR.INVALID_ARGUMENT, 'fontSizePx 0');
    assertKernelError(() => kernel.measure('AV', { fontSizePx: 24, whiteSpace: 'bogus' }), TEXT_LAYOUT_KERNEL_ERROR.INVALID_ARGUMENT, 'unknown whiteSpace');
    assertKernelError(() => kernel.measure('AV', { fontSizePx: 24, textTransform: 'uppercase' }), TEXT_LAYOUT_KERNEL_ERROR.INVALID_ARGUMENT, 'unsupported textTransform');
    assertKernelError(() => kernel.measure('AV', { fontSizePx: 24, tabSize: 0 }), TEXT_LAYOUT_KERNEL_ERROR.INVALID_ARGUMENT, 'tabSize 0');
  } finally {
    kernel.dispose();
  }

  // After dispose every facade call fails closed with DISPOSED.
  assertKernelError(() => kernel.measure('A', { fontSizePx: 24 }), TEXT_LAYOUT_KERNEL_ERROR.DISPOSED, 'disposed measure');
  assertKernelError(() => kernel.breakOpportunities('A'), TEXT_LAYOUT_KERNEL_ERROR.DISPOSED, 'disposed breakOpportunities');
});

// ---------------------------------------------------------------------------
// 10. Hygiene: deterministic runs, module purity, no forbidden imports
// ---------------------------------------------------------------------------

test('KT24 hygiene: codec/kernel runs are deterministic and the test module avoids forbidden resolver imports', () => {
  const bytesA = encodeFontAsset(verificationAsset());
  const bytesB = encodeFontAsset(verificationAsset());
  assert.deepEqual(bytesA, bytesB, 'repeated encoding is byte-identical');

  // Deterministic kernel measurement across two independent instances.
  const first = kernelWithAsset(bytesA);
  const second = kernelWithAsset(bytesB);
  try {
    const mA = first.kernel.measure('AV AV', { fontSizePx: 24, lineHeightPx: 30, whiteSpace: 'normal' });
    const mB = second.kernel.measure('AV AV', { fontSizePx: 24, lineHeightPx: 30, whiteSpace: 'normal' });
    assert.deepEqual(mA, mB, 'independent kernels measure identically');
    closeTo(mA.advances[0], 14.4, 1e-4, 'deterministic A advance');
    closeTo(mA.advances[1], 13.92, 1e-4, 'deterministic V advance after A');
    assert.equal(mA.advances[2], 6, 'deterministic space advance');
    closeTo(mA.advances[3], 14.4, 1e-4, 'deterministic second A advance');
    closeTo(mA.advances[4], 13.92, 1e-4, 'deterministic second V advance');
  } finally {
    first.kernel.dispose();
    second.kernel.dispose();
  }

  // Module purity: this suite exercises the Rust kernel/facade/adapter paths
  // directly; its static import specifiers must match the exact kernel allowlist.
  const source = readFileSync(new URL(import.meta.url), 'utf8');
  const allowedImports = new Set([
    './ttf-builder.mjs',
    '../../src/air-assembly/font-engine.mjs',
    '../../src/air-font/font-asset.mjs',
    '../../src/air-font/font-core-adapter.mjs',
    '../../src/air-font/font-shaper-authority.mjs',
    '../../src/air-font/glyph-atlas.mjs',
    '../../src/air-font/text-layout.mjs',
    'node:assert/strict',
    'node:fs',
    'node:test',
  ]);
  const specifiers = [...source.matchAll(/\bfrom\s*['"]([^'"]+)['"]/g)].map((match) => match[1]);
  assert.ok(specifiers.length > 0, 'test source has imports');
  for (const spec of specifiers) {
    assert.equal(allowedImports.has(spec), true, `test import ${spec} is allowlisted`);
  }
  assert.deepEqual(specifiers.slice().sort(), [...allowedImports].sort(), 'test imports match the exact kernel allowlist');
  assert.equal(allowedImports.has('./evil-external-value-parser.mjs'), false, 'allowlist rejects an unknown parser specifier');
  assert.equal(source.includes('Style' + 'Resolver'), false, 'test source must not reference the retired JS style resolver class');
  assert.equal(source.includes('air-font/' + 'font-asset.mjs'), true);
  assert.equal(source.includes('crates/audit-core/dist/' + 'audit_core.wasm'), true);
  assert.equal(source.includes('import' + '('), false, 'test uses static imports only (no dynamic loading of forbidden oracles)');
});
