// M76 (KT23): kernel-only verification of the font namespace `fs_*` metrics,
// advance, kerning, bbox and shaping exports on the committed unified core
// (`crates/audit-core/dist-v5/audit_core.wasm`, ABI 5).
//
// Fixtures are minimal pure-byte TrueType blobs built in memory by the test
// helpers (no font binary is committed). Every expected number below is
// derived from the CSS/OpenType scaling rules (px = fontSizePx * units /
// unitsPerEm, kerning deltas scaled the same way, glyph bbox in font units)
// and asserted as a literal with an f32 tolerance, never by comparing a
// function to itself. Both the raw `fs_*` exports (direct pointer/length
// staging with views refreshed after every memory-growing call) and the
// public adapters (`font-core-adapter`, `font-shaper-authority`,
// `font-shaper`) are exercised.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

import {
  FONT_CORE_ABI_VERSION,
  FONT_CORE_CAPABILITY,
  FONT_CORE_ERROR,
  FONT_CORE_GLYPH_BBOX_STATUS,
  FONT_CORE_KNOWN_CAPABILITIES,
  FONT_CORE_PARSE_STATUS,
  FONT_CORE_REQUIRED_FUNCTIONS,
  FONT_CORE_SHAPING,
  FontCoreAdapterError,
  createFontCoreAdapter,
} from '../../src/air-font/font-core-adapter.mjs';
import {
  FONT_AUTHORITY_ERROR,
  FontShaperAuthorityError,
  createFontShaperAuthority,
} from '../../src/air-font/font-shaper-authority.mjs';
import {
  FONT_SHAPER_ERROR,
  FontShaperError,
  createFontShaper,
} from '../../src/air-font/font-shaper.mjs';
import { buildCustomTtf } from './ttf-builder.mjs';
import { buildMinimalTtf } from './fixture.mjs';

const SELF_URL = new URL(import.meta.url);
const CORE_WASM_URL = new URL('../../crates/audit-core/dist-v5/audit_core.wasm', import.meta.url);
const CORE_BYTES = new Uint8Array(fs.readFileSync(CORE_WASM_URL));
const CORE_MODULE = new WebAssembly.Module(CORE_BYTES);

const FONT_NAMESPACE_BIT = 0x10;
const KNOWN_CAPS = 0x7ffffffe;
const ARENA_CAP_PLUS_ONE = 67108865;

// Fixture A: unitsPerEm 1000, hhea ascender 800 / descender -200 / lineGap 100,
// glyph0 (.notdef) advance 500, hmtx advances A=700 V=750 space=250 B=480
// U+4E2D=1000 U+0301=300 U+FE0F=200, kern table A,V=-80 V,A=-60 A,U+0301=-100,
// glyf boxes A=[10,-20,680,720] V=[-10,0,740,750] (B is mapped with no outline).
function buildFixtureTtf() {
  return buildCustomTtf({
    unitsPerEm: 1000,
    ascender: 800,
    descender: -200,
    lineGap: 100,
    glyph0Advance: 500,
    charAdvances: {
      A: 700,
      V: 750,
      ' ': 250,
      B: 480,
      '\u4e2d': 1000,
      '\u0301': 300,
      '\ufe0f': 200,
    },
    kernUnits: { 'A,V': -80, 'V,A': -60, 'A,\u0301': -100 },
    glyphBoxes: { A: [10, -20, 680, 720], V: [-10, 0, 740, 750] },
  });
}

const FIXTURE_TTF = buildFixtureTtf();
const FIXTURE_LEN = 512;
const FIXTURE_FNV = 63165297;

function fnv1a32(bytes) {
  let hash = 0x811c9dc5;
  for (let i = 0; i < bytes.length; i += 1) {
    hash ^= bytes[i];
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash >>> 0;
}

function freshExports() {
  return new WebAssembly.Instance(CORE_MODULE, {}).exports;
}

function closeTo(actual, expected, label, epsilon = 1e-4) {
  assert.equal(typeof actual, 'number', `${label}: must be a number`);
  assert.ok(Number.isFinite(actual), `${label}: must be finite, got ${String(actual)}`);
  assert.ok(
    Math.abs(actual - expected) <= epsilon,
    `${label}: ${actual} is not within ${epsilon} of ${expected}`,
  );
}

function wrapExports(realExports, overrides = {}) {
  const wrapped = {};
  for (const key of Object.keys(realExports)) {
    if (key === 'memory') continue;
    wrapped[key] = realExports[key];
  }
  wrapped.memory = realExports.memory;
  for (const [key, value] of Object.entries(overrides)) wrapped[key] = value;
  return wrapped;
}

// Stages `bytes` through the documented write barrier: ensure capacity with
// the exact byte length, then take a FRESH view of the live buffer and copy.
function stageDirect(exportsObj, bytes) {
  const ptr = exportsObj.fs_input_ensure_capacity(bytes.length) >>> 0;
  assert.notEqual(ptr, 0, 'fs_input_ensure_capacity returned a null pointer');
  assert.equal(ptr % 64, 0, 'font slot base pointer must be 64-byte aligned');
  new Uint8Array(exportsObj.memory.buffer, ptr, bytes.length).set(bytes);
  return ptr;
}

function readOutputFloats(exportsObj, count) {
  const ptr = exportsObj.fs_output_ptr() >>> 0;
  assert.equal(ptr % 4, 0, 'output buffer pointer must be 4-byte aligned');
  return Array.from(new Float32Array(exportsObj.memory.buffer, ptr, count));
}

function expectAdapterError(fn, code, check) {
  let thrown = null;
  try {
    fn();
  } catch (error) {
    thrown = error;
  }
  assert.ok(thrown, `expected FontCoreAdapterError(${code})`);
  assert.ok(
    thrown instanceof FontCoreAdapterError,
    `expected FontCoreAdapterError, got ${thrown.name}: ${thrown.message}`,
  );
  assert.ok(thrown instanceof Error);
  assert.equal(thrown.code, code, `expected code ${code}, got ${thrown.code}: ${thrown.message}`);
  assert.equal(thrown.errorCode, code);
  assert.ok(thrown.message.startsWith('font-core-adapter:'), thrown.message);
  if (check) check(thrown);
  return thrown;
}

function expectAuthorityError(fn, code, check) {
  let thrown = null;
  try {
    fn();
  } catch (error) {
    thrown = error;
  }
  assert.ok(thrown, `expected FontShaperAuthorityError(${code})`);
  assert.ok(
    thrown instanceof FontShaperAuthorityError,
    `expected FontShaperAuthorityError, got ${thrown.name}: ${thrown.message}`,
  );
  assert.equal(thrown.code, code, `expected code ${code}, got ${thrown.code}: ${thrown.message}`);
  assert.equal(thrown.errorCode, code);
  if (check) check(thrown);
  return thrown;
}

function expectShaperError(fn, code, check) {
  let thrown = null;
  try {
    fn();
  } catch (error) {
    thrown = error;
  }
  assert.ok(thrown, `expected FontShaperError(${code})`);
  assert.ok(
    thrown instanceof FontShaperError,
    `expected FontShaperError, got ${thrown.name}: ${thrown.message}`,
  );
  assert.equal(thrown.code, code, `expected code ${code}, got ${thrown.code}: ${thrown.message}`);
  assert.equal(thrown.errorCode, code);
  if (check) check(thrown);
  return thrown;
}

// ---------------------------------------------------------------------------
// T1: kernel/facade verification (positive, spec-derived values)
// ---------------------------------------------------------------------------

test('dist-v5 unified core exposes the ABI 5 font namespace with a single shared memory', () => {
  assert.deepEqual(Array.from(CORE_BYTES.subarray(0, 4)), [0x00, 0x61, 0x73, 0x6d], 'wasm magic');
  assert.equal(WebAssembly.Module.imports(CORE_MODULE).length, 0, 'unified core must be import-free');

  const moduleExports = WebAssembly.Module.exports(CORE_MODULE);
  const memoryExports = moduleExports.filter((entry) => entry.kind === 'memory');
  assert.equal(memoryExports.length, 1, 'exactly one exported linear memory');
  assert.equal(memoryExports[0].name, 'memory');

  const names = new Set(moduleExports.map((entry) => entry.name));
  assert.equal(FONT_CORE_REQUIRED_FUNCTIONS.length, 15);
  for (const name of FONT_CORE_REQUIRED_FUNCTIONS) {
    assert.ok(name.startsWith('fs_'), `${name} belongs to the font namespace`);
    assert.ok(names.has(name), `dist-v5 must export ${name}`);
  }
  assert.equal(FONT_CORE_ABI_VERSION, 5);
  assert.equal(FONT_CORE_KNOWN_CAPABILITIES, KNOWN_CAPS);

  const exports = freshExports();
  assert.equal(typeof exports.memory, 'object');
  assert.ok(exports.memory.buffer.byteLength > 0);
  assert.equal(exports.air_core_abi_version(), 5);
  assert.equal(exports.air_core_capabilities() >>> 0, KNOWN_CAPS);
  assert.equal((exports.air_core_capabilities() & 1) >>> 0, 0, 'reserved bit 0 stays clear');
  assert.notEqual((exports.air_core_capabilities() & FONT_NAMESPACE_BIT) >>> 0, 0, 'font capability bit set');

  const required = new Set(FONT_CORE_REQUIRED_FUNCTIONS);
  for (const name of required) {
    assert.equal(typeof exports[name], 'function', `${name} is callable`);
  }
  assert.equal(FONT_CORE_PARSE_STATUS.OK, 0);
  assert.equal(FONT_CORE_PARSE_STATUS.UNKNOWN_MAGIC, 1);
  assert.equal(FONT_CORE_PARSE_STATUS.FACE_INDEX_OUT_OF_BOUNDS, 2);
  assert.equal(FONT_CORE_GLYPH_BBOX_STATUS.NO_FACE, 1);
  assert.equal(FONT_CORE_GLYPH_BBOX_STATUS.NO_GLYPH, 2);
  assert.equal(FONT_CORE_GLYPH_BBOX_STATUS.NO_OUTLINE, 3);
  assert.equal(FONT_CORE_SHAPING.UNSUPPORTED_LIGATURE, 41);
  assert.equal(FONT_CORE_SHAPING.UNSUPPORTED_CONTEXTUAL, 42);
});

test('fs_* face metrics scale linearly with fontSizePx (ascender, descender, lineHeight, unitsPerEm)', () => {
  const exports = freshExports();
  stageDirect(exports, FIXTURE_TTF);
  assert.equal(exports.fs_parse_face(0, 20), 0, 'parse at 20px');

  // unitsPerEm 1000: ascender = 20 * 800 / 1000 = 16, descender = 20 * -200 / 1000 = -4,
  // lineHeight = 20 * (800 - (-200) + 100) / 1000 = 22.
  assert.equal(exports.fs_units_per_em(), 1000);
  closeTo(exports.fs_ascender_px(), 16, 'ascender@20');
  closeTo(exports.fs_descender_px(), -4, 'descender@20');
  closeTo(exports.fs_line_height_px(), 22, 'lineHeight@20');
  assert.equal(exports.fs_font_hash() >>> 0, fnv1a32(FIXTURE_TTF), 'fs_font_hash is FNV-1a 32 of the staged bytes');
  assert.equal(exports.fs_font_hash() >>> 0, FIXTURE_FNV);

  // 16px: 12.8 / -3.2 / 17.6; 40px: 32 / -8 / 44; 0px: zero metrics, unitsPerEm stays 1000.
  stageDirect(exports, FIXTURE_TTF);
  assert.equal(exports.fs_parse_face(0, 16), 0);
  closeTo(exports.fs_ascender_px(), 12.8, 'ascender@16');
  closeTo(exports.fs_descender_px(), -3.2, 'descender@16');
  closeTo(exports.fs_line_height_px(), 17.6, 'lineHeight@16');
  assert.equal(exports.fs_units_per_em(), 1000);
  assert.equal(exports.fs_font_hash() >>> 0, FIXTURE_FNV, 'hash is size-independent');

  stageDirect(exports, FIXTURE_TTF);
  assert.equal(exports.fs_parse_face(0, 40), 0);
  closeTo(exports.fs_ascender_px(), 32, 'ascender@40');
  closeTo(exports.fs_descender_px(), -8, 'descender@40');
  closeTo(exports.fs_line_height_px(), 44, 'lineHeight@40');

  stageDirect(exports, FIXTURE_TTF);
  assert.equal(exports.fs_parse_face(0, 0), 0, 'zero font size is valid');
  assert.equal(exports.fs_units_per_em(), 1000);
  assert.equal(exports.fs_ascender_px(), 0);
  closeTo(exports.fs_descender_px(), 0, 'descender@0px (signed zero)');
  assert.equal(exports.fs_line_height_px(), 0);

  // unitsPerEm 2048 at 32px: 32*1638/2048 = 25.59375, 32*-410/2048 = -6.40625,
  // lineHeight = 32*(1638+410)/2048 = 32.
  const font2048 = buildCustomTtf({
    unitsPerEm: 2048,
    ascender: 1638,
    descender: -410,
    lineGap: 0,
    glyph0Advance: 1024,
    charAdvances: { A: 1434 },
  });
  const big = freshExports();
  stageDirect(big, font2048);
  assert.equal(big.fs_parse_face(0, 32), 0);
  assert.equal(big.fs_units_per_em(), 2048);
  closeTo(big.fs_ascender_px(), 25.59375, 'ascender@2048/32px');
  closeTo(big.fs_descender_px(), -6.40625, 'descender@2048/32px');
  closeTo(big.fs_line_height_px(), 32, 'lineHeight@2048/32px');
  closeTo(big.fs_advance_of(65), 22.40625, 'advance A@2048/32px (32*1434/2048)');
  closeTo(big.fs_advance_of(90), 16, 'unmapped glyph uses .notdef 1024 units (32*1024/2048)');
});

test('fs_advance_of returns hmtx advances in px; unmapped glyphs fall back to .notdef and combining marks are zero-width', () => {
  const exports = freshExports();
  stageDirect(exports, FIXTURE_TTF);
  assert.equal(exports.fs_parse_face(0, 20), 0);

  // 20px * hmtx units / 1000.
  closeTo(exports.fs_advance_of(65), 14, 'A = 20*700/1000');
  closeTo(exports.fs_advance_of(86), 15, 'V = 20*750/1000');
  closeTo(exports.fs_advance_of(32), 5, 'space = 20*250/1000');
  closeTo(exports.fs_advance_of(66), 9.6, 'B = 20*480/1000');
  closeTo(exports.fs_advance_of(0x4e2d), 20, 'U+4E2D = 20*1000/1000');

  // Combining marks and variation selectors are zero-width by definition.
  assert.equal(exports.fs_advance_of(0x0301), 0);
  assert.equal(exports.fs_advance_of(0xfe0f), 0);

  // Unmapped code points, surrogates and out-of-range scalars meter as .notdef (500 units).
  closeTo(exports.fs_advance_of(90), 10, 'unmapped Z = 20*500/1000');
  closeTo(exports.fs_advance_of(0xd800), 10, 'surrogate = .notdef');
  closeTo(exports.fs_advance_of(0x10ffff), 10, 'U+10FFFF = .notdef');
  closeTo(exports.fs_advance_of(0x1f600), 10, 'astral unmapped = .notdef');

  // Size scaling of advances: 16px -> 11.2 / 7.68, 40px -> 28.
  stageDirect(exports, FIXTURE_TTF);
  assert.equal(exports.fs_parse_face(0, 16), 0);
  closeTo(exports.fs_advance_of(65), 11.2, 'A@16px');
  closeTo(exports.fs_advance_of(66), 7.68, 'B@16px');
  stageDirect(exports, FIXTURE_TTF);
  assert.equal(exports.fs_parse_face(0, 40), 0);
  closeTo(exports.fs_advance_of(65), 28, 'A@40px');

  // Cross-check through the public adapter facade.
  const adapter = createFontCoreAdapter({ exports: freshExports() });
  adapter.stageInput(FIXTURE_TTF);
  adapter.parseFace(0, 20);
  closeTo(adapter.advanceOf(65), 14, 'adapter A');
  closeTo(adapter.advanceOf('V'), 15, 'adapter V via single-char string');
  closeTo(adapter.advanceOf(0x4e2d), 20, 'adapter U+4E2D');
  assert.equal(adapter.advanceOf(0x0301), 0, 'adapter combining mark');
  closeTo(adapter.advanceOf(90), 10, 'adapter unmapped');
});

test('fs_kern_of applies kern-table and GPOS pair deltas in px and ignores combining-mark pairs', () => {
  const exports = freshExports();
  stageDirect(exports, FIXTURE_TTF);
  assert.equal(exports.fs_parse_face(0, 20), 0);

  // kern table: A,V = -80 units -> 20 * -80 / 1000 = -1.6; V,A = -60 -> -1.2.
  closeTo(exports.fs_kern_of(65, 86), -1.6, 'kern A,V');
  closeTo(exports.fs_kern_of(86, 65), -1.2, 'kern V,A');
  assert.equal(exports.fs_kern_of(65, 65), 0, 'no rule for A,A');
  assert.equal(exports.fs_kern_of(65, 0x0301), 0, 'pairs with combining marks are zero');
  assert.equal(exports.fs_kern_of(0x0301, 65), 0, 'combining mark as left is zero');
  assert.equal(exports.fs_kern_of(90, 65), 0, 'unmapped left glyph has no pair');
  assert.equal(exports.fs_kern_of(65, 90), 0, 'unmapped right glyph has no pair');

  stageDirect(exports, FIXTURE_TTF);
  assert.equal(exports.fs_parse_face(0, 40), 0);
  closeTo(exports.fs_kern_of(65, 86), -3.2, 'kern A,V@40px = 40*-80/1000');

  // Minimal fixture: hmtx A=600 V=620, kern table A,V=-50 and V,A=-30.
  const kernOnly = freshExports();
  stageDirect(kernOnly, buildMinimalTtf({ includeKern: true, includeGpos: false }));
  assert.equal(kernOnly.fs_parse_face(0, 20), 0);
  closeTo(kernOnly.fs_advance_of(65), 12, 'minimal A@20px');
  closeTo(kernOnly.fs_advance_of(86), 12.4, 'minimal V@20px');
  closeTo(kernOnly.fs_kern_of(65, 86), -1, 'kern table A,V -50 units');
  closeTo(kernOnly.fs_kern_of(86, 65), -0.6, 'kern table V,A -30 units');

  // GPOS `kern` feature PairPos (A,V = -40 units) wins over the legacy kern table (-50).
  const gpos = freshExports();
  stageDirect(gpos, buildMinimalTtf({ includeKern: true, includeGpos: true }));
  assert.equal(gpos.fs_parse_face(0, 20), 0);
  closeTo(gpos.fs_kern_of(65, 86), -0.8, 'GPOS A,V -40 units takes precedence');
  closeTo(gpos.fs_kern_of(86, 65), -0.6, 'unpaired direction falls back to kern table');

  // Adapter facade matches the raw kernel.
  const adapter = createFontCoreAdapter({ exports: freshExports() });
  adapter.stageInput(FIXTURE_TTF);
  adapter.parseFace(0, 20);
  closeTo(adapter.kernOf(65, 86), -1.6, 'adapter kern A,V');
  closeTo(adapter.kernOf(86, 65), -1.2, 'adapter kern V,A');
  assert.equal(adapter.kernOf(65, 0x0301), 0, 'adapter combining kern');
});

test('fs_fill_advances writes little-endian f32 advances into the output buffer and keeps resident metrics intact', () => {
  const exports = freshExports();
  stageDirect(exports, FIXTURE_TTF);
  assert.equal(exports.fs_parse_face(0, 20), 0);

  const cpPtr = exports.fs_input_ensure_capacity(4 * 4) >>> 0;
  assert.notEqual(cpPtr, 0);
  new Uint32Array(exports.memory.buffer, cpPtr, 4).set([65, 86, 32, 66]);
  assert.equal(exports.fs_fill_advances(4) >>> 0, 4, 'wrote all four advances');
  assert.deepEqual(
    readOutputFloats(exports, 4).map((value) => Math.fround(value)),
    [14, 15, 5, 9.6].map((value) => Math.fround(value)),
    'fill output [A, V, space, B] in px',
  );

  // Zero-count fill never dereferences; over-count is refused fail-closed (0)
  // and leaves the previously written output untouched.
  assert.equal(exports.fs_fill_advances(0) >>> 0, 0);
  const cpPtr2 = exports.fs_input_ensure_capacity(3 * 4) >>> 0;
  new Uint32Array(exports.memory.buffer, cpPtr2, 3).set([65, 86, 32]);
  assert.equal(exports.fs_fill_advances(3) >>> 0, 3);
  assert.deepEqual(
    readOutputFloats(exports, 3).map((value) => Math.fround(value)),
    [14, 15, 5].map((value) => Math.fround(value)),
  );
  assert.equal(exports.fs_fill_advances(4) >>> 0, 0, 'count past staged buffer returns 0');
  assert.deepEqual(
    readOutputFloats(exports, 3).map((value) => Math.fround(value)),
    [14, 15, 5].map((value) => Math.fround(value)),
    'failed fill leaves output untouched',
  );

  // Staging code points never corrupts the resident face metrics.
  assert.equal(exports.fs_units_per_em(), 1000);
  closeTo(exports.fs_advance_of(65), 14, 'resident advance after fill');
  closeTo(exports.fs_kern_of(65, 86), -1.6, 'resident kern after fill');

  // Adapter + authority facade: batch fill returns a Float32Array and writes
  // into a caller-supplied output buffer.
  const adapter = createFontCoreAdapter({ exports: freshExports() });
  adapter.stageInput(FIXTURE_TTF);
  adapter.parseFace(0, 20);
  const batch = adapter.fillAdvances([65, 86, 32, 66]);
  assert.ok(batch instanceof Float32Array);
  assert.deepEqual(
    Array.from(batch).map((value) => Math.fround(value)),
    [14, 15, 5, 9.6].map((value) => Math.fround(value)),
  );
  const out = new Float32Array(4);
  const returned = adapter.fillAdvances([65, 86, 32, 66], out);
  assert.equal(returned, out, 'fillAdvances returns the supplied buffer');
  assert.deepEqual(Array.from(out).map((value) => Math.fround(value)), Array.from(batch));
  assert.equal(adapter.fillAdvances([]).length, 0, 'empty batch');

  const authority = createFontShaperAuthority({ exports: freshExports() });
  authority.parseFace(FIXTURE_TTF, { fontSizePx: 20 });
  const authorityBatch = authority.getAdvances([65, 86, 32, 66]);
  assert.deepEqual(
    Array.from(authorityBatch).map((value) => Math.fround(value)),
    [14, 15, 5, 9.6].map((value) => Math.fround(value)),
  );
  assert.deepEqual(Array.from(authority.getAdvances([])), []);
});

test('fs_glyph_bbox writes the font-unit ink box and reports no-glyph / no-outline without clobbering the buffer', () => {
  const exports = freshExports();
  stageDirect(exports, FIXTURE_TTF);
  assert.equal(exports.fs_parse_face(0, 20), 0);

  assert.equal(exports.fs_glyph_bbox(65), 0, 'A has an outline');
  assert.deepEqual(readOutputFloats(exports, 4), [10, -20, 680, 720], 'A tight ink box in font units');
  assert.equal(exports.fs_glyph_bbox(86), 0, 'V has an outline');
  assert.deepEqual(readOutputFloats(exports, 4), [-10, 0, 740, 750], 'V tight ink box');

  // B is cmap-mapped but carries no glyf outline -> status 3; Z is unmapped -> 2.
  // Failed queries leave the output buffer untouched (still V's box).
  assert.equal(exports.fs_glyph_bbox(66), FONT_CORE_GLYPH_BBOX_STATUS.NO_OUTLINE);
  assert.deepEqual(readOutputFloats(exports, 4), [-10, 0, 740, 750], 'no-outline leaves buffer untouched');
  assert.equal(exports.fs_glyph_bbox(90), FONT_CORE_GLYPH_BBOX_STATUS.NO_GLYPH);
  assert.deepEqual(readOutputFloats(exports, 4), [-10, 0, 740, 750], 'no-glyph leaves buffer untouched');

  // Bbox is in font units and independent of fontSizePx.
  stageDirect(exports, FIXTURE_TTF);
  assert.equal(exports.fs_parse_face(0, 40), 0);
  assert.equal(exports.fs_glyph_bbox(65), 0);
  assert.deepEqual(readOutputFloats(exports, 4), [10, -20, 680, 720], 'bbox unchanged at 40px');

  // Adapter maps native statuses to typed errors and structured authority results.
  const adapter = createFontCoreAdapter({ exports: freshExports() });
  adapter.stageInput(FIXTURE_TTF);
  adapter.parseFace(0, 20);
  assert.deepEqual(adapter.glyphBBox(65), { xMin: 10, yMin: -20, xMax: 680, yMax: 720 });
  expectAdapterError(() => adapter.glyphBBox(66), FONT_CORE_ERROR.GLYPH_BBOX_FAILED, (error) => {
    assert.equal(error.nativeCode, FONT_CORE_GLYPH_BBOX_STATUS.NO_OUTLINE);
    assert.equal(error.bboxReason, 'no-outline');
    assert.equal(error.codePoint, 66);
  });
  expectAdapterError(() => adapter.glyphBBox(90), FONT_CORE_ERROR.GLYPH_BBOX_FAILED, (error) => {
    assert.equal(error.nativeCode, FONT_CORE_GLYPH_BBOX_STATUS.NO_GLYPH);
    assert.equal(error.bboxReason, 'no-glyph');
  });

  const authority = createFontShaperAuthority({ exports: freshExports() });
  authority.parseFace(FIXTURE_TTF, { fontSizePx: 20 });
  const bboxA = authority.glyphBBox(65);
  assert.equal(bboxA.ok, true);
  assert.deepEqual(bboxA.bbox, { xMin: 10, yMin: -20, xMax: 680, yMax: 720, width: 670, height: 740 });
  const bboxB = authority.glyphBBox(66);
  assert.equal(bboxB.ok, false);
  assert.equal(bboxB.code, 3);
  assert.equal(bboxB.reason, 'no-outline');
  assert.equal(bboxB.bbox, null);
  const bboxZ = authority.glyphBBox(90);
  assert.equal(bboxZ.ok, false);
  assert.equal(bboxZ.code, 2);
  assert.equal(bboxZ.reason, 'no-glyph');
});

test('fs_check_shaping flags GSUB ligature sequences with status 41 and passes clean sequences', () => {
  const ligTtf = buildCustomTtf({
    charAdvances: { A: 700, V: 750 },
    gsubLigature: true,
  });
  const exports = freshExports();
  stageDirect(exports, ligTtf);
  assert.equal(exports.fs_parse_face(0, 20), 0);

  const stageSequence = (cps) => {
    const ptr = exports.fs_input_ensure_capacity(cps.length * 4) >>> 0;
    new Uint32Array(exports.memory.buffer, ptr, cps.length).set(cps);
    return exports.fs_check_shaping(cps.length);
  };
  assert.equal(stageSequence([65, 86]), FONT_CORE_SHAPING.UNSUPPORTED_LIGATURE, 'A,V ligature -> 41');
  assert.equal(stageSequence([65, 86, 65]), FONT_CORE_SHAPING.UNSUPPORTED_LIGATURE, 'A,V,A contains the ligature');
  assert.equal(stageSequence([86, 65]), FONT_CORE_SHAPING.OK, 'V,A is clean');
  assert.equal(stageSequence([65]), FONT_CORE_SHAPING.OK, 'single glyph is clean');

  // f+f+i three-component ligature: only the full triple matches.
  const ffiTtf = buildCustomTtf({
    charAdvances: { f: 400, i: 300, l: 250 },
    gsubLigatureFFI: true,
  });
  const ffi = freshExports();
  stageDirect(ffi, ffiTtf);
  assert.equal(ffi.fs_parse_face(0, 20), 0);
  const stageFfi = (cps) => {
    const ptr = ffi.fs_input_ensure_capacity(cps.length * 4) >>> 0;
    new Uint32Array(ffi.memory.buffer, ptr, cps.length).set(cps);
    return ffi.fs_check_shaping(cps.length);
  };
  assert.equal(stageFfi([102, 102, 105]), FONT_CORE_SHAPING.UNSUPPORTED_LIGATURE, 'f,f,i -> 41');
  assert.equal(stageFfi([102, 105]), FONT_CORE_SHAPING.OK, 'f,i is clean');
  assert.equal(stageFfi([102, 102]), FONT_CORE_SHAPING.OK, 'f,f is clean');
  assert.equal(stageFfi([105, 102, 105]), FONT_CORE_SHAPING.OK, 'i,f,i is clean');

  // Adapter facade: clean sequence on the kern fixture, ligature on the GSUB fixture.
  const adapter = createFontCoreAdapter({ exports: freshExports() });
  adapter.stageInput(FIXTURE_TTF);
  adapter.parseFace(0, 20);
  assert.deepEqual(adapter.checkShaping([65, 86]), { ok: true, code: 0, reason: 'ok' });
  assert.deepEqual(adapter.checkShaping([]), { ok: true, code: 0, reason: 'ok' });

  const ligAdapter = createFontCoreAdapter({ exports: freshExports() });
  ligAdapter.stageInput(ligTtf);
  ligAdapter.parseFace(0, 20);
  assert.deepEqual(ligAdapter.checkShaping([65, 86]), {
    ok: false,
    code: FONT_CORE_SHAPING.UNSUPPORTED_LIGATURE,
    reason: 'unsupported-ligature',
  });
  assert.deepEqual(ligAdapter.checkShaping([86, 65]), { ok: true, code: 0, reason: 'ok' });

  const authority = createFontShaperAuthority({ exports: freshExports() });
  authority.parseFace(ligTtf, { fontSizePx: 20 });
  assert.deepEqual(authority.checkShaping('AV'), {
    code: 41,
    ok: false,
    reason: 'unsupported-ligature',
    codePointCount: 2,
  });
  assert.deepEqual(authority.checkShaping('VA'), {
    code: 0,
    ok: true,
    reason: 'ok',
    codePointCount: 2,
  });
});

test('font input arena: 64-byte alignment, high-water capacity, memory growth view refresh and 64 MiB fail-closed cap', () => {
  const exports = freshExports();
  const ptr = stageDirect(exports, FIXTURE_TTF);
  assert.equal(ptr % 64, 0, 'font slot base is 64-byte aligned');
  const capacity = exports.fs_input_capacity() >>> 0;
  assert.ok(capacity >= FIXTURE_LEN, `capacity ${capacity} covers staged ${FIXTURE_LEN} bytes`);
  assert.equal(capacity % 64, 0, 'slot capacity is 64-byte aligned');
  assert.equal(exports.fs_input_ptr() >>> 0, ptr, 'fs_input_ptr reports the staged base');

  // Growing the slot relocates linear memory: the previously taken view detaches,
  // so callers must re-read memory.buffer and write through a fresh view.
  const oldBuffer = exports.memory.buffer;
  const oldView = new Uint8Array(oldBuffer, ptr, 16);
  const bytesBefore = oldBuffer.byteLength;
  const bigPtr = exports.fs_input_ensure_capacity(1 << 20) >>> 0;
  assert.notEqual(bigPtr, 0, '1 MiB staging succeeds');
  assert.ok(exports.memory.buffer.byteLength > bytesBefore, 'memory grew for the larger slot');
  assert.equal(oldView.byteLength, 0, 'pre-growth view is detached');
  assert.equal(oldBuffer.byteLength, 0, 'pre-growth buffer is detached');
  assert.equal(exports.fs_input_capacity() >>> 0, 1048576, 'capacity is the 64-byte-aligned high-water mark');

  // Fresh view after growth: re-ensure the exact font length and stage again.
  const restagePtr = exports.fs_input_ensure_capacity(FIXTURE_LEN) >>> 0;
  assert.notEqual(restagePtr, 0);
  assert.equal(restagePtr % 64, 0);
  assert.equal(exports.fs_input_capacity() >>> 0, 1048576, 'capacity never shrinks below the high-water mark');
  new Uint8Array(exports.memory.buffer, restagePtr, FIXTURE_LEN).set(FIXTURE_TTF);
  assert.equal(exports.fs_parse_face(0, 20), 0);
  closeTo(exports.fs_advance_of(65), 14, 'advance after growth + restage');

  // Over the 64 MiB arena cap: null pointer, layout and capacity untouched.
  assert.equal(exports.fs_input_ensure_capacity(ARENA_CAP_PLUS_ONE) >>> 0, 0, 'over-cap request fails closed');
  assert.equal(exports.fs_input_capacity() >>> 0, 1048576, 'over-cap request leaves capacity unchanged');

  // Adapter: ensureInputCapacity grows memory while the resident face keeps answering,
  // and a later stageInput + parseFace recovers cleanly.
  const adapter = createFontCoreAdapter({ exports: freshExports() });
  adapter.stageInput(FIXTURE_TTF);
  adapter.parseFace(0, 20);
  assert.equal(adapter.inputPtr() % 64, 0);
  assert.ok(adapter.inputCapacity() >= FIXTURE_LEN);
  const adapterBytesBefore = adapter.memory.buffer.byteLength;
  adapter.ensureInputCapacity(1 << 20);
  assert.ok(adapter.memory.buffer.byteLength > adapterBytesBefore, 'adapter memory grew');
  closeTo(adapter.advanceOf(65), 14, 'resident advance after adapter memory growth');
  closeTo(adapter.kernOf(65, 86), -1.6, 'resident kern after adapter memory growth');
  assert.equal(adapter.unitsPerEm(), 1000);
  adapter.stageInput(FIXTURE_TTF);
  assert.equal(adapter.parseFace(0, 20).ok, true);
  closeTo(adapter.advanceOf(65), 14, 'advance after re-stage');
  assert.equal(adapter.inputCapacity() >>> 0, 1048576, 'adapter sees the high-water capacity');
  expectAdapterError(() => adapter.ensureInputCapacity(ARENA_CAP_PLUS_ONE), FONT_CORE_ERROR.INPUT_CAPACITY_SHORT, (error) => {
    assert.equal(error.requested, ARENA_CAP_PLUS_ONE);
    assert.equal(error.pointer, 0);
  });
});

test('font-core-adapter binds dist-v5 as unified-core and exposes matching facade metrics/advances/kerning', () => {
  const adapter = createFontCoreAdapter({ exports: freshExports() });
  assert.equal(adapter.mode, 'unified-core');
  assert.equal(adapter.namespace, 'font');
  assert.equal(adapter.coreAbiVersion, 5);
  assert.equal(adapter.capabilities >>> 0, KNOWN_CAPS);
  assert.equal(adapter.disposed, false);
  assert.equal(adapter.hasCapability(FONT_CORE_CAPABILITY.FONT), true);
  assert.equal(adapter.hasCapability(FONT_CORE_CAPABILITY.TEXT), true);
  assert.equal(adapter.hasCapability(FONT_CORE_CAPABILITY.RESERVED), false);
  assert.equal(adapter.hasCapability(0), false);
  assert.equal(adapter.hasCapability(1.5), false);
  assert.equal(adapter.hasCapability(-1), false);

  const described = adapter.describe();
  assert.ok(Object.isFrozen(described));
  assert.deepEqual(Object.keys(described), ['mode', 'namespace', 'coreAbiVersion', 'capabilities', 'disposed']);
  assert.equal(described.mode, 'unified-core');
  assert.equal(described.coreAbiVersion, 5);

  adapter.stageInput(FIXTURE_TTF);
  const parsed = adapter.parseFace(0, 20);
  assert.deepEqual(parsed, { ok: true, status: 0, faceIndex: 0, fontSizePx: 20 });
  assert.equal(adapter.unitsPerEm(), 1000);
  assert.equal(adapter.fontHash() >>> 0, FIXTURE_FNV);
  closeTo(adapter.ascenderPx(), 16, 'adapter ascender@20');
  closeTo(adapter.descenderPx(), -4, 'adapter signed descender@20');
  closeTo(adapter.lineHeightPx(), 22, 'adapter lineHeight@20');
  closeTo(adapter.advanceOf(65), 14, 'adapter advance A');
  closeTo(adapter.kernOf(65, 86), -1.6, 'adapter kern A,V');
  assert.equal(adapter.outputPtr() % 4, 0, 'output buffer is f32 aligned');

  // Re-parse at a new size rescales the facade values.
  adapter.parseFace(0, 16);
  closeTo(adapter.ascenderPx(), 12.8, 'adapter ascender@16');
  closeTo(adapter.descenderPx(), -3.2, 'adapter descender@16');
  closeTo(adapter.lineHeightPx(), 17.6, 'adapter lineHeight@16');
  closeTo(adapter.advanceOf(65), 11.2, 'adapter advance A@16');
  closeTo(adapter.kernOf(65, 86), -1.28, 'adapter kern A,V@16');
  assert.equal(adapter.fontHash() >>> 0, FIXTURE_FNV, 'font hash is size independent');

  // Facade values equal the raw kernel values for the same instance.
  const raw = freshExports();
  stageDirect(raw, FIXTURE_TTF);
  assert.equal(raw.fs_parse_face(0, 20), 0);
  const adapter2 = createFontCoreAdapter({ exports: raw });
  adapter2.stageInput(FIXTURE_TTF);
  adapter2.parseFace(0, 20);
  closeTo(adapter2.advanceOf(65), raw.fs_advance_of(65), 'adapter == raw advance');
  closeTo(adapter2.kernOf(65, 86), raw.fs_kern_of(65, 86), 'adapter == raw kern');
  closeTo(adapter2.ascenderPx(), raw.fs_ascender_px(), 'adapter == raw ascender');
});

test('font-shaper-authority maps native metrics to FAF1 fields and enforces single-owner engine state', () => {
  const authority = createFontShaperAuthority({ exports: freshExports() });
  assert.equal(authority.mode, 'unified-core');
  assert.equal(authority.coreAbiVersion, 5);
  assert.equal(authority.capabilities >>> 0, KNOWN_CAPS);
  assert.equal(authority.hasFace, false);

  const metrics = authority.parseFace(FIXTURE_TTF, { fontSizePx: 20 });
  assert.equal(authority.hasFace, true);
  assert.equal(authority.faceIndex, 0);
  assert.equal(authority.fontSizePx, 20);
  assert.equal(metrics.unitsPerEm, 1000);
  assert.equal(metrics.fontHash, FIXTURE_FNV);
  closeTo(metrics.ascent, 16, 'authority ascent');
  closeTo(metrics.descent, 4, 'authority descent magnitude');
  closeTo(metrics.lineGap, 2, 'authority lineGap = lineHeight - (ascent + descent)');
  closeTo(metrics.lineHeightPx, 22, 'authority lineHeight');
  closeTo(metrics.descenderPxSigned, -4, 'authority signed descender');
  assert.equal(metrics.ascenderUnits, 800);
  assert.equal(metrics.descenderUnits, -200);
  assert.equal(metrics.lineGapUnits, 100);
  assert.equal(metrics.xHeight, null, 'no fs_* xHeight export: xHeight stays null');
  assert.equal(metrics.hasXHeight, false);

  closeTo(authority.ascenderPx(), 16, 'authority ascenderPx()');
  closeTo(authority.descenderPx(), 4, 'authority descenderPx() magnitude');
  closeTo(authority.descenderPxSigned(), -4, 'authority descenderPxSigned()');
  closeTo(authority.lineHeightPx(), 22, 'authority lineHeightPx()');
  closeTo(authority.getAdvance(65), 14, 'authority advance A');
  closeTo(authority.getAdvance(86), 15, 'authority advance V');
  closeTo(authority.getKern(65, 86), -1.6, 'authority kern A,V');
  assert.equal(authority.getAdvance(0x0301), 0, 'authority combining mark advance');

  const asset = authority.toFontAssetMetrics();
  assert.equal(asset.unitsPerEm, 1000);
  assert.equal(asset.fontSizePx, 20);
  closeTo(asset.ascent, 16, 'FAF1 ascent');
  closeTo(asset.descent, 4, 'FAF1 descent');
  closeTo(asset.lineGap, 2, 'FAF1 lineGap');
  closeTo(asset.lineHeightPx, 22, 'FAF1 lineHeight');
  assert.equal(asset.advanceMode, 1);
  assert.equal(asset.xHeight, null);
  assert.equal(asset.hasXHeight, false);
  assert.equal(asset.faceIndex, 0);
  assert.equal(asset.fontHash, FIXTURE_FNV);
  assert.equal(asset.ascenderUnits, 800);
  assert.equal(asset.descenderUnits, -200);
  assert.equal(asset.lineGapUnits, 100);

  // Two authorities over one shared engine memory cannot silently mix state.
  const shared = freshExports();
  const first = createFontShaperAuthority({ exports: shared });
  const second = createFontShaperAuthority({ exports: shared });
  first.parseFace(FIXTURE_TTF, { fontSizePx: 20 });
  closeTo(first.getAdvance(65), 14, 'first owner advance');
  second.parseFace(FIXTURE_TTF, { fontSizePx: 20 });
  expectAuthorityError(() => first.getAdvance(65), FONT_AUTHORITY_ERROR.ENGINE_STATE_CONFLICT, (error) => {
    assert.equal(error.reason, 'shared-engine-owner-changed');
  });
  closeTo(second.getAdvance(65), 14, 'second owner keeps working');

  // toMetricsProvider enforces the parsed size and forwards queries.
  const provider = second.toMetricsProvider();
  expectAuthorityError(() => provider.getMetrics({ sizePx: 32 }), FONT_AUTHORITY_ERROR.SIZE_MISMATCH, (error) => {
    assert.equal(error.parsedSizePx, 20);
    assert.equal(error.requestedSizePx, 32);
  });
  closeTo(provider.getMetrics({ sizePx: 20 }).ascent, 16, 'provider metrics at parsed size');
  closeTo(provider.getAdvance({ sizePx: 20 }, 65), 14, 'provider advance at parsed size');
  closeTo(provider.getKern({ sizePx: 20 }, 65, 86), -1.6, 'provider kern at parsed size');
  closeTo(provider.getAdvance(65), 14, 'provider advance without face argument');
});

test('AirFontShaper facade reads metrics/advances/kerning and isolates temporary fontMetrics parses', () => {
  const shaper = createFontShaper({ exports: freshExports() });
  const face = shaper.openFace(FIXTURE_TTF, { fontSizePx: 20, family: 'KernSans' });

  const metrics = shaper.getMetrics(face);
  assert.equal(metrics.unitsPerEm, 1000);
  assert.equal(metrics.fontHash, FIXTURE_FNV);
  closeTo(metrics.ascent, 16, 'shaper ascent');
  closeTo(metrics.descent, 4, 'shaper descent');
  closeTo(metrics.lineGap, 2, 'shaper lineGap');
  closeTo(metrics.lineHeightPx, 22, 'shaper lineHeight');
  assert.equal(metrics.ascenderUnits, 800);
  assert.equal(metrics.descenderUnits, -200);
  assert.equal(metrics.lineGapUnits, 100);
  assert.equal(metrics.family, 'KernSans');
  assert.equal(metrics.weight, 400);
  assert.equal(metrics.style, 'normal');

  closeTo(shaper.getAdvance(face, 65), 14, 'shaper advance A');
  closeTo(shaper.getAdvance(65, face), 14, 'shaper advance with swapped argument order');
  closeTo(shaper.getKern(face, 65, 86), -1.6, 'shaper kern A,V');
  closeTo(shaper.kern(face, 86, 65), -1.2, 'shaper kern V,A alias');
  const advances = shaper.getAdvances(face, 'AV');
  assert.ok(advances instanceof Float32Array);
  assert.deepEqual(
    Array.from(advances).map((value) => Math.fround(value)),
    [14, 15].map((value) => Math.fround(value)),
  );
  assert.deepEqual(shaper.checkShaping(face, 'AV'), { code: 0, ok: true, reason: 'ok' });

  // Temporary byte parse at 32px: 32*800/1000 = 25.6, 32*200/1000 = 6.4,
  // lineGap = 32*(800+200+100)/1000 - 25.6 - 6.4 = 3.2.
  const temp = shaper.fontMetrics(FIXTURE_TTF, { fontSizePx: 32 });
  assert.equal(temp.unitsPerEm, 1000);
  closeTo(temp.ascent, 25.6, 'temp ascent@32');
  closeTo(temp.descent, 6.4, 'temp descent@32');
  closeTo(temp.lineGap, 3.2, 'temp lineGap@32');

  // The temporary parse must not leak into the registered face.
  closeTo(shaper.getAdvance(face, 65), 14, 'registered face advance after temp parse');
  closeTo(shaper.getKern(face, 65, 86), -1.6, 'registered face kern after temp parse');
  closeTo(shaper.getMetrics(face).lineHeightPx, 22, 'registered face lineHeight after temp parse');
});

test('two fresh dist-v5 instances produce identical metric, advance, kern and bbox sequences', () => {
  const sequence = () => {
    const exports = freshExports();
    stageDirect(exports, FIXTURE_TTF);
    assert.equal(exports.fs_parse_face(0, 20), 0);
    const values = [
      exports.fs_units_per_em(),
      exports.fs_font_hash() >>> 0,
      exports.fs_ascender_px(),
      exports.fs_descender_px(),
      exports.fs_line_height_px(),
      exports.fs_advance_of(65),
      exports.fs_advance_of(86),
      exports.fs_advance_of(32),
      exports.fs_advance_of(66),
      exports.fs_advance_of(0x4e2d),
      exports.fs_kern_of(65, 86),
      exports.fs_kern_of(86, 65),
      exports.fs_glyph_bbox(65),
      ...readOutputFloats(exports, 4),
    ];
    const cpPtr = exports.fs_input_ensure_capacity(8) >>> 0;
    new Uint32Array(exports.memory.buffer, cpPtr, 2).set([65, 86]);
    assert.equal(exports.fs_fill_advances(2) >>> 0, 2);
    values.push(...readOutputFloats(exports, 2));
    return values;
  };
  const first = sequence();
  const second = sequence();
  assert.deepEqual(first, second);
  assert.equal(first[0], 1000);
  assert.equal(first[1], FIXTURE_FNV);
  closeTo(first[2], 16, 'deterministic ascender');
  closeTo(first[10], -1.6, 'deterministic kern');
  assert.deepEqual(first.slice(-2).map((value) => Math.fround(value)), [14, 15].map((value) => Math.fround(value)));
});

// ---------------------------------------------------------------------------
// T2: negative / fail-closed and hygiene cases
// ---------------------------------------------------------------------------

test('fail-closed argument validation rejects invalid code points, sizes, face indexes, output buffers and byte lengths', () => {
  const adapter = createFontCoreAdapter({ exports: freshExports() });
  adapter.stageInput(FIXTURE_TTF);
  adapter.parseFace(0, 20);

  for (const bad of [-1, 0x110000, 'AV', '', 1.5, null, undefined, Number.NaN, {}]) {
    expectAdapterError(() => adapter.advanceOf(bad), FONT_CORE_ERROR.INVALID_CODE_POINT);
  }
  expectAdapterError(() => adapter.kernOf(65, -1), FONT_CORE_ERROR.INVALID_CODE_POINT);
  expectAdapterError(() => adapter.kernOf(0x110000, 65), FONT_CORE_ERROR.INVALID_CODE_POINT);
  expectAdapterError(() => adapter.kernOf(65, 'AV'), FONT_CORE_ERROR.INVALID_CODE_POINT);
  expectAdapterError(() => adapter.glyphBBox(-1), FONT_CORE_ERROR.INVALID_CODE_POINT);

  for (const badSize of [0, -5, Number.NaN, Infinity, -Infinity, '20', null]) {
    expectAdapterError(() => adapter.parseFace(0, badSize), FONT_CORE_ERROR.INVALID_FONT_SIZE);
  }
  expectAdapterError(() => adapter.parseFace(-1, 20), FONT_CORE_ERROR.INVALID_FACE_INDEX);
  expectAdapterError(() => adapter.parseFace(1.5, 20), FONT_CORE_ERROR.INVALID_FACE_INDEX);

  expectAdapterError(() => adapter.fillAdvances([65, 86], new Float32Array(1)), FONT_CORE_ERROR.INVALID_ARGUMENT);
  expectAdapterError(() => adapter.fillAdvances([65, 86], new Uint8Array(2)), FONT_CORE_ERROR.INVALID_ARGUMENT);
  expectAdapterError(() => adapter.fillAdvances(null), FONT_CORE_ERROR.INVALID_CODE_POINT);
  expectAdapterError(() => adapter.ensureInputCapacity(-1), FONT_CORE_ERROR.INVALID_INPUT_LENGTH);
  expectAdapterError(() => adapter.ensureInputCapacity(1.5), FONT_CORE_ERROR.INVALID_INPUT_LENGTH);

  // Rejected arguments never corrupt the resident face.
  closeTo(adapter.advanceOf(65), 14, 'resident advance intact after rejected calls');
  closeTo(adapter.kernOf(65, 86), -1.6, 'resident kern intact after rejected calls');
});

test('native parse failures fail closed and clear resident metrics', () => {
  const exports = freshExports();
  stageDirect(exports, FIXTURE_TTF);
  assert.equal(exports.fs_parse_face(0, 20), 0);
  closeTo(exports.fs_advance_of(65), 14, 'pre-failure advance');

  // Bad magic: status 1, metrics cleared to zero and no-face statuses returned.
  stageDirect(exports, new Uint8Array([1, 2, 3, 4]));
  assert.equal(exports.fs_parse_face(0, 20), FONT_CORE_PARSE_STATUS.UNKNOWN_MAGIC);
  assert.equal(exports.fs_units_per_em(), 0);
  assert.equal(exports.fs_font_hash() >>> 0, 0);
  assert.equal(exports.fs_ascender_px(), 0);
  assert.equal(exports.fs_line_height_px(), 0);
  assert.equal(exports.fs_advance_of(65), 0);
  assert.equal(exports.fs_kern_of(65, 86), 0);
  assert.equal(exports.fs_glyph_bbox(65), FONT_CORE_GLYPH_BBOX_STATUS.NO_FACE);
  assert.equal(exports.fs_check_shaping(2), 43, 'no face: shaping check fails closed with 43');

  // Out-of-range face index: status 2.
  stageDirect(exports, FIXTURE_TTF);
  assert.equal(exports.fs_parse_face(1, 20), FONT_CORE_PARSE_STATUS.FACE_INDEX_OUT_OF_BOUNDS);
  assert.equal(exports.fs_units_per_em(), 0);
  // Negative / non-finite size: status 7 (invalid font size) and metrics cleared.
  assert.equal(exports.fs_parse_face(0, -5), FONT_CORE_PARSE_STATUS.INVALID_FONT_SIZE);
  assert.equal(exports.fs_parse_face(0, Number.NaN), FONT_CORE_PARSE_STATUS.INVALID_FONT_SIZE);
  assert.equal(exports.fs_units_per_em(), 0);
  // Empty staging: status 1.
  assert.equal(
    exports.fs_input_ensure_capacity(0) >>> 0,
    exports.fs_input_ptr() >>> 0,
    'zero-length ensure returns the slot base',
  );
  assert.equal(exports.fs_parse_face(0, 20), FONT_CORE_PARSE_STATUS.UNKNOWN_MAGIC);

  // Adapter facade maps native statuses to typed errors with nativeCode details.
  const adapter = createFontCoreAdapter({ exports: freshExports() });
  adapter.stageInput(FIXTURE_TTF);
  adapter.parseFace(0, 20);
  adapter.stageInput(new Uint8Array([1, 2, 3, 4]));
  expectAdapterError(() => adapter.parseFace(0, 20), FONT_CORE_ERROR.PARSE_FAILED, (error) => {
    assert.equal(error.nativeCode, 1);
    assert.equal(error.parseErrorCode, 1);
    assert.equal(error.parseError, 'unknown-magic');
    assert.equal(error.faceIndex, 0);
    assert.equal(error.fontSizePx, 20);
  });
  // After the failed parse the adapter exposes no face: scalar advance answers 0,
  // while bbox / shaping fail closed with typed errors.
  assert.equal(adapter.advanceOf(65), 0, 'no-face advance meters as 0');
  expectAdapterError(() => adapter.glyphBBox(65), FONT_CORE_ERROR.GLYPH_BBOX_FAILED, (error) => {
    assert.equal(error.nativeCode, 1);
    assert.equal(error.bboxReason, 'no-face');
  });
  expectAdapterError(() => adapter.checkShaping([65, 86]), FONT_CORE_ERROR.CHECK_SHAPING_FAILED, (error) => {
    assert.equal(error.nativeCode, 43);
  });

  // Face index / empty staging map to their native codes.
  adapter.stageInput(FIXTURE_TTF);
  expectAdapterError(() => adapter.parseFace(1, 20), FONT_CORE_ERROR.PARSE_FAILED, (error) => {
    assert.equal(error.nativeCode, 2);
    assert.equal(error.parseError, 'face-index-out-of-bounds');
  });
  adapter.stageInput(new Uint8Array(0));
  expectAdapterError(() => adapter.parseFace(0, 20), FONT_CORE_ERROR.PARSE_FAILED, (error) => {
    assert.equal(error.nativeCode, 1);
    assert.equal(error.parseError, 'unknown-magic');
  });

  // Recovery: re-staging the valid face restores normal answers.
  adapter.stageInput(FIXTURE_TTF);
  assert.equal(adapter.parseFace(0, 20).ok, true);
  closeTo(adapter.advanceOf(65), 14, 'recovered advance');
});

test('injected export fault wrappers surface typed errors instead of silent success', () => {
  const buildFaulty = (overrides) => createFontCoreAdapter({ exports: wrapExports(freshExports(), overrides) });

  // fs_parse_face returning a native failure status -> PARSE_FAILED with details.
  {
    const adapter = buildFaulty({ fs_parse_face: () => 3 });
    adapter.stageInput(FIXTURE_TTF);
    expectAdapterError(() => adapter.parseFace(0, 20), FONT_CORE_ERROR.PARSE_FAILED, (error) => {
      assert.equal(error.nativeCode, 3);
      assert.equal(error.parseError, 'malformed-font');
    });
  }
  // fs_parse_face throwing -> EXPORT_CALL_FAILED with the export name and cause.
  {
    const adapter = buildFaulty({ fs_parse_face: () => { throw new Error('parse boom'); } });
    adapter.stageInput(FIXTURE_TTF);
    expectAdapterError(() => adapter.parseFace(0, 20), FONT_CORE_ERROR.EXPORT_CALL_FAILED, (error) => {
      assert.equal(error.exportName, 'fs_parse_face');
      assert.equal(error.cause.message, 'parse boom');
    });
  }
  // fs_advance_of returning NaN or a string -> INVALID_RESULT, never coerced.
  {
    const nanAdapter = buildFaulty({ fs_advance_of: () => Number.NaN });
    nanAdapter.stageInput(FIXTURE_TTF);
    nanAdapter.parseFace(0, 20);
    expectAdapterError(() => nanAdapter.advanceOf(65), FONT_CORE_ERROR.INVALID_RESULT, (error) => {
      assert.equal(error.exportName, 'fs_advance_of');
    });
    const stringAdapter = buildFaulty({ fs_advance_of: () => '14' });
    stringAdapter.stageInput(FIXTURE_TTF);
    stringAdapter.parseFace(0, 20);
    expectAdapterError(() => stringAdapter.advanceOf(65), FONT_CORE_ERROR.INVALID_RESULT, (error) => {
      assert.equal(error.exportName, 'fs_advance_of');
    });
    const throwAdapter = buildFaulty({ fs_advance_of: () => { throw new Error('advance boom'); } });
    throwAdapter.stageInput(FIXTURE_TTF);
    throwAdapter.parseFace(0, 20);
    expectAdapterError(() => throwAdapter.advanceOf(65), FONT_CORE_ERROR.EXPORT_CALL_FAILED, (error) => {
      assert.equal(error.exportName, 'fs_advance_of');
    });
  }
  // fs_glyph_bbox native status 2 -> GLYPH_BBOX_FAILED.
  {
    const adapter = buildFaulty({ fs_glyph_bbox: () => 2 });
    adapter.stageInput(FIXTURE_TTF);
    adapter.parseFace(0, 20);
    expectAdapterError(() => adapter.glyphBBox(65), FONT_CORE_ERROR.GLYPH_BBOX_FAILED, (error) => {
      assert.equal(error.nativeCode, 2);
      assert.equal(error.bboxReason, 'no-glyph');
      assert.equal(error.codePoint, 65);
    });
  }
  // fs_fill_advances reporting fewer writes than requested -> FILL_ADVANCES_FAILED.
  {
    const adapter = buildFaulty({ fs_fill_advances: () => 1 });
    adapter.stageInput(FIXTURE_TTF);
    adapter.parseFace(0, 20);
    expectAdapterError(() => adapter.fillAdvances([65, 86, 32]), FONT_CORE_ERROR.FILL_ADVANCES_FAILED, (error) => {
      assert.equal(error.expected, 3);
      assert.equal(error.written, 1);
      assert.equal(error.nativeCode, 1);
    });
  }
  // fs_check_shaping: mapped 42 is reported as a non-OK result, 99 fails closed.
  {
    const adapter42 = buildFaulty({ fs_check_shaping: () => 42 });
    adapter42.stageInput(FIXTURE_TTF);
    adapter42.parseFace(0, 20);
    assert.deepEqual(adapter42.checkShaping([65, 86]), {
      ok: false,
      code: 42,
      reason: 'unsupported-contextual',
    });
    const adapter99 = buildFaulty({ fs_check_shaping: () => 99 });
    adapter99.stageInput(FIXTURE_TTF);
    adapter99.parseFace(0, 20);
    expectAdapterError(() => adapter99.checkShaping([65, 86]), FONT_CORE_ERROR.CHECK_SHAPING_FAILED, (error) => {
      assert.equal(error.nativeCode, 99);
    });
  }
  // Input staging faults: null pointer despite claimed capacity, and short capacity.
  {
    const nullAdapter = buildFaulty({
      fs_input_capacity: () => 1024,
      fs_input_ensure_capacity: () => 0,
    });
    expectAdapterError(() => nullAdapter.stageInput(FIXTURE_TTF), FONT_CORE_ERROR.MEMORY_OUT_OF_BOUNDS, (error) => {
      assert.equal(error.reason, 'null-pointer');
      assert.equal(error.pointer, 0);
      assert.equal(error.target, 'input');
    });
    const shortAdapter = buildFaulty({
      fs_input_capacity: () => 8,
      fs_input_ensure_capacity: () => 1024,
    });
    expectAdapterError(() => shortAdapter.stageInput(FIXTURE_TTF), FONT_CORE_ERROR.INPUT_CAPACITY_SHORT, (error) => {
      assert.equal(error.requested, FIXTURE_LEN);
      assert.equal(error.capacity, 8);
      assert.equal(error.pointer, 1024);
    });
  }
  // Missing export and conflicting memory bindings fail closed at bind time.
  {
    const missing = wrapExports(freshExports(), {});
    delete missing.fs_kern_of;
    expectAdapterError(() => createFontCoreAdapter({ exports: missing }), FONT_CORE_ERROR.MISSING_EXPORTS, (error) => {
      assert.deepEqual(error.missing, ['fs_kern_of']);
    });
    expectAdapterError(
      () => createFontCoreAdapter({ exports: freshExports(), memory: new WebAssembly.Memory({ initial: 1 }) }),
      FONT_CORE_ERROR.MEMORY_MISMATCH,
      (error) => {
        assert.equal(error.reason, 'conflicting-memory');
      },
    );
    expectAdapterError(() => createFontCoreAdapter({}), FONT_CORE_ERROR.INVALID_SOURCE);
  }
});

test('binding validation rejects mismatched ABI, capability masks, probe surfaces and memory bindings', () => {
  const bind = (overrides) => createFontCoreAdapter({
    exports: wrapExports(freshExports(), overrides),
    memory: undefined,
  });

  expectAdapterError(() => bind({ air_core_abi_version: () => 4 }), FONT_CORE_ERROR.CORE_ABI_VERSION_MISMATCH, (error) => {
    assert.equal(error.actual, 4);
    assert.equal(error.expected, 5);
  });
  expectAdapterError(() => bind({ air_core_capabilities: () => 0x7fffffee }), FONT_CORE_ERROR.CAPABILITY_UNSUPPORTED, (error) => {
    assert.equal(error.requiredBit, FONT_NAMESPACE_BIT);
    assert.equal(error.namespace, 'font');
  });
  expectAdapterError(() => bind({ air_core_capabilities: () => 0x7fffffff }), FONT_CORE_ERROR.CAPABILITIES_INVALID, (error) => {
    assert.equal(error.reason, 'reserved-bit');
  });
  expectAdapterError(() => bind({ air_core_capabilities: () => 0xfffffffe }), FONT_CORE_ERROR.CAPABILITIES_INVALID, (error) => {
    assert.equal(error.reason, 'unknown-bits');
  });
  expectAdapterError(() => bind({ air_core_capabilities: () => { throw new Error('caps boom'); } }), FONT_CORE_ERROR.CORE_PROBE_FAILED, (error) => {
    assert.equal(error.probe, 'air_core_capabilities');
  });
  {
    const missingProbes = wrapExports(freshExports(), {});
    delete missingProbes.air_core_abi_version;
    delete missingProbes.air_core_capabilities;
    expectAdapterError(
      () => createFontCoreAdapter({ exports: missingProbes }),
      FONT_CORE_ERROR.CORE_PROBES_MISSING,
      (error) => {
        assert.deepEqual(error.missing, ['air_core_abi_version', 'air_core_capabilities']);
      },
    );
  }
  // Wrapper-declared capability mask must agree with the export mask.
  {
    const exports = freshExports();
    expectAdapterError(
      () => createFontCoreAdapter({ exports, memory: exports.memory, capabilities: 0x7ffe }),
      FONT_CORE_ERROR.CAPABILITIES_INVALID,
      (error) => {
        assert.equal(error.reason, 'mismatch');
        assert.equal(error.expected, KNOWN_CAPS);
        assert.equal(error.actual, 0x7ffe);
      },
    );
    // An agreeing wrapper mask binds as unified-core.
    const agreeing = createFontCoreAdapter({ exports: freshExports(), capabilities: KNOWN_CAPS });
    assert.equal(agreeing.mode, 'unified-core');
    assert.equal(agreeing.capabilities >>> 0, KNOWN_CAPS);
  }
});

test('font-shaper-authority fails closed on missing face, disposal, invalid input and native faults', () => {
  const authority = createFontShaperAuthority({ exports: freshExports() });
  expectAuthorityError(() => authority.getAdvance(65), FONT_AUTHORITY_ERROR.NO_FACE);
  expectAuthorityError(() => authority.getMetrics(), FONT_AUTHORITY_ERROR.NO_FACE);
  expectAuthorityError(() => authority.checkShaping('AV'), FONT_AUTHORITY_ERROR.NO_FACE);

  expectAuthorityError(() => authority.parseFace(new Uint8Array([1, 2, 3, 4]), { fontSizePx: 20 }), FONT_AUTHORITY_ERROR.FACE_PARSE_FAILED, (error) => {
    assert.equal(error.nativeCode, 1);
    assert.equal(error.reason, 'unknown-magic');
  });
  assert.equal(authority.hasFace, false, 'failed parse leaves no face');
  expectAuthorityError(() => authority.parseFace(FIXTURE_TTF, { fontSizePx: 0 }), FONT_AUTHORITY_ERROR.INVALID_FONT_SIZE);
  expectAuthorityError(() => authority.parseFace(FIXTURE_TTF, { fontSizePx: Number.NaN }), FONT_AUTHORITY_ERROR.INVALID_FONT_SIZE);
  expectAuthorityError(() => authority.parseFace(new Uint8Array(0), { fontSizePx: 20 }), FONT_AUTHORITY_ERROR.INVALID_FONT_BYTES);
  expectAuthorityError(() => authority.parseFace(null, { fontSizePx: 20 }), FONT_AUTHORITY_ERROR.INVALID_FONT_BYTES);

  authority.parseFace(FIXTURE_TTF, { fontSizePx: 20 });
  for (const bad of [-1, 0x110000, 'AV']) {
    expectAuthorityError(() => authority.getAdvance(bad), FONT_AUTHORITY_ERROR.INVALID_CODE_POINT);
  }
  expectAuthorityError(() => authority.getKern(65, -1), FONT_AUTHORITY_ERROR.INVALID_CODE_POINT);
  expectAuthorityError(() => authority.getAdvances([65, 86], new Uint8Array(2)), FONT_AUTHORITY_ERROR.INVALID_OUTPUT);
  expectAuthorityError(() => authority.getAdvances([65, 86], new Float32Array(1)), FONT_AUTHORITY_ERROR.INVALID_OUTPUT);
  // An output buffer aliasing the shared wasm memory is rejected.
  const aliased = new Float32Array(authority.memory.buffer, authority.exports.fs_output_ptr(), 2);
  expectAuthorityError(() => authority.getAdvances([65, 86], aliased), FONT_AUTHORITY_ERROR.INVALID_OUTPUT, (error) => {
    assert.equal(error.reason, 'memory-aliased-output');
  });

  // Fault-injected exports: native statuses / non-finite metrics become typed errors.
  const faulty = (overrides) => {
    const exports = freshExports();
    return createFontShaperAuthority({ exports: wrapExports(exports, overrides), memory: exports.memory });
  };
  {
    const parse3 = faulty({ fs_parse_face: () => 3 });
    expectAuthorityError(() => parse3.parseFace(FIXTURE_TTF, { fontSizePx: 20 }), FONT_AUTHORITY_ERROR.FACE_PARSE_FAILED, (error) => {
      assert.equal(error.nativeCode, 3);
      assert.equal(error.reason, 'malformed-font');
    });
  }
  {
    const nanAscender = faulty({ fs_ascender_px: () => Number.NaN });
    expectAuthorityError(() => nanAscender.parseFace(FIXTURE_TTF, { fontSizePx: 20 }), FONT_AUTHORITY_ERROR.INVALID_NATIVE_RETURN, (error) => {
      assert.equal(error.reason, 'not-finite');
      assert.equal(error.exportName, 'fs_ascender_px');
    });
  }
  {
    const zeroUpem = faulty({ fs_units_per_em: () => 0 });
    expectAuthorityError(() => zeroUpem.parseFace(FIXTURE_TTF, { fontSizePx: 20 }), FONT_AUTHORITY_ERROR.INVALID_NATIVE_RETURN, (error) => {
      assert.equal(error.reason, 'zero-units-per-em');
    });
  }
  {
    const shortFill = faulty({ fs_fill_advances: () => 1 });
    shortFill.parseFace(FIXTURE_TTF, { fontSizePx: 20 });
    expectAuthorityError(() => shortFill.getAdvances([65, 86]), FONT_AUTHORITY_ERROR.FILL_ADVANCES_FAILED, (error) => {
      assert.equal(error.expected, 2);
      assert.equal(error.written, 1);
    });
  }
  {
    const badBbox = faulty({ fs_glyph_bbox: () => 7 });
    badBbox.parseFace(FIXTURE_TTF, { fontSizePx: 20 });
    expectAuthorityError(() => badBbox.glyphBBox(65), FONT_AUTHORITY_ERROR.INVALID_NATIVE_RETURN, (error) => {
      assert.equal(error.reason, 'unexpected-status');
      assert.equal(error.actual, 7);
    });
  }

  // Disposal is terminal.
  authority.dispose();
  expectAuthorityError(() => authority.getAdvance(65), FONT_AUTHORITY_ERROR.DISPOSED);
  expectAuthorityError(() => authority.parseFace(FIXTURE_TTF, { fontSizePx: 20 }), FONT_AUTHORITY_ERROR.DISPOSED);
});

test('AirFontShaper fails closed on missing exports, disposal and invalid code points', () => {
  {
    const missing = wrapExports(freshExports(), {});
    delete missing.fs_check_shaping;
    expectShaperError(() => createFontShaper({ exports: missing }), FONT_SHAPER_ERROR.MISSING_EXPORT, (error) => {
      assert.deepEqual(error.missing, ['fs_check_shaping']);
    });
  }
  {
    const shaper = createFontShaper({ exports: freshExports() });
    const face = shaper.openFace(FIXTURE_TTF, { fontSizePx: 20, family: 'Sans' });
    expectShaperError(() => shaper.getAdvance(face, 'AV'), FONT_SHAPER_ERROR.INVALID_CODE_POINT);
    expectShaperError(() => shaper.getKern(face, 65, 0x110000), FONT_SHAPER_ERROR.INVALID_CODE_POINT);
    expectShaperError(() => shaper.getKern(face, 'AV', 'A'), FONT_SHAPER_ERROR.INVALID_CODE_POINT);
    expectShaperError(() => shaper.getAdvances(face, 'AV', new Float32Array(1)), FONT_SHAPER_ERROR.INVALID_CODE_POINT);
    expectShaperError(() => shaper.openFace(FIXTURE_TTF, { fontSizePx: 0, family: 'Sans' }), FONT_SHAPER_ERROR.INVALID_FONT_SIZE);
    expectShaperError(() => shaper.openFace(new Uint8Array(0), { fontSizePx: 20, family: 'Sans' }), FONT_SHAPER_ERROR.INVALID_FONT_BYTES);
    shaper.dispose();
    expectShaperError(() => shaper.getAdvance(face, 65), FONT_SHAPER_ERROR.DISPOSED);
  }
});

test('WebAssembly export table is immutable; fault wrappers are distinct plain objects sharing the real memory', () => {
  const real = freshExports();
  const descriptor = Object.getOwnPropertyDescriptor(real, 'fs_parse_face');
  assert.equal(descriptor.writable, false, 'wasm export properties are non-writable');
  assert.equal(descriptor.configurable, false, 'wasm export properties are non-configurable');
  assert.throws(() => { real.fs_parse_face = () => 0; }, TypeError, 'strict assignment to a wasm export throws');

  // A plain wrapper object copies every export and shares the same linear memory;
  // overriding a function on the wrapper leaves the real exports untouched.
  const calls = { parse: 0, advance: 0, kern: 0, fill: 0, bbox: 0, shaping: 0 };
  const wrapped = wrapExports(real, {
    fs_parse_face: (...args) => { calls.parse += 1; return real.fs_parse_face(...args); },
    fs_advance_of: (...args) => { calls.advance += 1; return real.fs_advance_of(...args); },
    fs_kern_of: (...args) => { calls.kern += 1; return real.fs_kern_of(...args); },
    fs_fill_advances: (...args) => { calls.fill += 1; return real.fs_fill_advances(...args); },
    fs_glyph_bbox: (...args) => { calls.bbox += 1; return real.fs_glyph_bbox(...args); },
    fs_check_shaping: (...args) => { calls.shaping += 1; return real.fs_check_shaping(...args); },
  });
  assert.notEqual(wrapped, real, 'wrapper is a distinct object');
  assert.equal(Object.keys(wrapped).length, Object.keys(real).length, 'wrapper mirrors the export surface');
  assert.equal(wrapped.memory, real.memory, 'wrapper shares the real memory');
  assert.equal(wrapped.fs_parse_face, wrapped.fs_parse_face);
  assert.notEqual(wrapped.fs_parse_face, real.fs_parse_face, 'override shadows the real function');

  const adapter = createFontCoreAdapter({ exports: wrapped });
  adapter.stageInput(FIXTURE_TTF);
  adapter.parseFace(0, 20);
  closeTo(adapter.advanceOf(65), 14, 'spy wrapper delegates to the real kernel');
  closeTo(adapter.kernOf(65, 86), -1.6, 'spy wrapper kern');
  assert.deepEqual(adapter.glyphBBox(65), { xMin: 10, yMin: -20, xMax: 680, yMax: 720 });
  assert.equal(adapter.fillAdvances([65, 86]).length, 2);
  assert.deepEqual(adapter.checkShaping([65, 86]), { ok: true, code: 0, reason: 'ok' });
  assert.ok(calls.parse > 0 && calls.advance > 0 && calls.kern > 0 && calls.fill > 0 && calls.bbox > 0 && calls.shaping > 0);
  // The real exports object was never replaced.
  assert.equal(typeof real.fs_parse_face, 'function');
  assert.equal(real.fs_parse_face === wrapped.fs_parse_face, false);
});

test('test source hygiene: LF-only, no JS oracle imports, no committed font binary', () => {
  const source = fs.readFileSync(SELF_URL, 'utf8');
  assert.equal(source.includes('\r'), false, 'test file must be LF-only');
  for (const forbidden of ['values' + '.mjs', 'resolver' + '.mjs', 'Style' + 'Resolver']) {
    assert.equal(source.includes(forbidden), false, `test file must not reference ${forbidden}`);
  }

  const importSpecifiers = Array.from(source.matchAll(/from\s+'([^']+)'/g), (match) => match[1]);
  for (const specifier of importSpecifiers) {
    assert.ok(
      specifier === 'node:test'
        || specifier === 'node:assert/strict'
        || specifier === 'node:fs'
        || specifier.startsWith('../../src/air-font/')
        || specifier.startsWith('./'),
      `unexpected import specifier ${specifier}`,
    );
  }
  assert.ok(importSpecifiers.some((specifier) => specifier.endsWith('font-core-adapter.mjs')));
  assert.ok(importSpecifiers.some((specifier) => specifier.endsWith('font-shaper-authority.mjs')));
  assert.ok(importSpecifiers.some((specifier) => specifier.endsWith('font-shaper.mjs')));

  // Only the committed core wasm and this test file are read from disk.
  assert.equal((source.match(/readFileSync\(/g) || []).length, 2);
  assert.ok(CORE_WASM_URL.pathname.endsWith('crates/audit-core/dist-v5/audit_core.wasm'));
  assert.ok(CORE_BYTES.length > 0);
  assert.equal(CORE_BYTES[0], 0x00);
  assert.equal(CORE_BYTES[1], 0x61);

  // The fixture is a deterministic pure-byte TrueType built in memory; no font
  // binary is committed next to the tests.
  assert.ok(FIXTURE_TTF instanceof Uint8Array);
  assert.equal(FIXTURE_TTF.length, FIXTURE_LEN);
  assert.deepEqual(Array.from(FIXTURE_TTF.subarray(0, 4)), [0x00, 0x01, 0x00, 0x00], 'sfnt version 1.0');
  assert.equal(fnv1a32(FIXTURE_TTF), FIXTURE_FNV);
  assert.deepEqual(Array.from(buildFixtureTtf()), Array.from(FIXTURE_TTF), 'fixture builder is deterministic');
  const fontDirFiles = fs.readdirSync(new URL('./', SELF_URL));
  assert.deepEqual(
    fontDirFiles.filter((name) => name.toLowerCase().endsWith('.ttf')),
    [],
    'no committed TrueType binary in test/air-font',
  );
});
