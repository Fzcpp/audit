// M213: font kernel zero-copy arena input behavior through the committed wasm.
// The Rust FaceMetrics now borrows the staged Font slot slice directly (no
// owned font copy at parse); Engine validates the borrowed arena window
// fail-closed and escapes to an owned backing store only when the Font slot is
// restaged (code points / new font), so the fs_* ABI surface and results stay
// byte-identical. Covers the raw fs_* exports, the over-cap refusal / failed
// parse atomicity, the JS AirFontShaper bridge and the unified-core fs_*
// surface (0 imports / ABI 5 / single memory).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

import { createFontShaper } from '../../src/air-font/font-shaper.mjs';
import { buildMinimalTtf } from './fixture.mjs';

const WASM_BYTES = new Uint8Array(
  fs.readFileSync(new URL('../../crates/audit-core/dist-v5/audit_core.wasm', import.meta.url)),
);
const ARENA_MAX_BYTES = 64 * 1024 * 1024;
const SLOT_ALIGN = 64;

function freshExports() {
  return new WebAssembly.Instance(new WebAssembly.Module(WASM_BYTES), {}).exports;
}

function closeTo(actual, expected, epsilon = 1e-4) {
  assert.ok(Number.isFinite(actual), `expected finite number, got ${String(actual)}`);
  assert.ok(Math.abs(actual - expected) <= epsilon, `expected ${actual} within ${epsilon} of ${expected}`);
}

function fnv1a32(bytes) {
  let hash = 0x811c9dc5;
  for (let i = 0; i < bytes.length; i += 1) {
    hash ^= bytes[i];
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash >>> 0;
}

function stageBytes(ex, bytes) {
  const ptr = ex.fs_input_ensure_capacity(bytes.byteLength) >>> 0;
  assert.notEqual(ptr, 0, 'staging must return a non-null Font slot base');
  new Uint8Array(ex.memory.buffer, ptr, bytes.byteLength).set(bytes);
  return ptr;
}

test('M213 raw ABI: parse borrows the Font slot; restage keeps the face queryable and staging stays at the slot base', () => {
  const ex = freshExports();
  const font = buildMinimalTtf({ unitsPerEm: 1000, includeKern: true });
  const base = stageBytes(ex, font);
  assert.equal(base % SLOT_ALIGN, 0);
  assert.equal(ex.fs_input_ptr() >>> 0, base);

  assert.equal(ex.fs_parse_face(0, 16), 0);
  const hash = ex.fs_font_hash() >>> 0;
  assert.equal(hash, fnv1a32(font), 'font hash must match the staged font bytes');
  assert.equal(ex.fs_units_per_em() >>> 0, 1000);
  closeTo(ex.fs_advance_of(65), 9.6);
  closeTo(ex.fs_advance_of(86), 9.92);
  closeTo(ex.fs_kern_of(65, 86), -0.8);

  // Staging code points reuses the same Font slot base (M180 single-region
  // contract): pointer and high-water capacity stay put, cursor resets.
  const capBefore = ex.fs_input_capacity() >>> 0;
  const cpBytes = new Uint8Array(new Uint32Array([65, 86, 0x4e00]).buffer);
  const cpPtr = stageBytes(ex, cpBytes);
  assert.equal(cpPtr, base, 'code-point staging must stay at the Font slot base');
  assert.equal(ex.fs_input_ptr() >>> 0, base);
  assert.equal(ex.fs_input_capacity() >>> 0, capBefore);

  // The resident face survives the restage (copy-on-restage escape) and keeps
  // answering; fill_advances reads the restaged code points.
  assert.equal(ex.fs_fill_advances(3) >>> 0, 3);
  const outPtr = ex.fs_output_ptr() >>> 0;
  const out = new Float32Array(ex.memory.buffer, outPtr, 3);
  closeTo(out[0], 9.6);
  closeTo(out[1], 9.92);
  closeTo(out[2], 16.0);
  assert.equal(ex.fs_check_shaping(2), 0);
  assert.equal(ex.fs_font_hash() >>> 0, hash);
  assert.equal(ex.fs_units_per_em() >>> 0, 1000);
  closeTo(ex.fs_advance_of(65), 9.6);
  assert.equal(ex.fs_glyph_bbox(65), 3, 'minimal fixture glyph has no outline (NoOutline)');

  // Re-staging the exact font bytes reuses the resident face bit-identically.
  const restaged = stageBytes(ex, font);
  assert.equal(restaged, base);
  assert.equal(ex.fs_parse_face(0, 32), 0);
  assert.equal(ex.fs_font_hash() >>> 0, hash);
  closeTo(ex.fs_advance_of(65), 19.2);
});

test('M213 raw ABI: over-cap refusal and failed parse are atomic and fail closed', () => {
  const ex = freshExports();
  const font = buildMinimalTtf();
  stageBytes(ex, font);
  assert.equal(ex.fs_parse_face(0, 16), 0);
  const hash = ex.fs_font_hash() >>> 0;
  const capBefore = ex.fs_input_capacity() >>> 0;
  const ptrBefore = ex.fs_input_ptr() >>> 0;
  const memBefore = ex.memory.buffer.byteLength;

  // Over-cap staging is refused before any escape/relocation: null pointer,
  // arena layout and resident face untouched.
  assert.equal(ex.fs_input_ensure_capacity(ARENA_MAX_BYTES + 1) >>> 0, 0);
  assert.equal(ex.fs_input_ensure_capacity(0xffffffff) >>> 0, 0);
  assert.equal(ex.fs_input_capacity() >>> 0, capBefore);
  assert.equal(ex.fs_input_ptr() >>> 0, ptrBefore);
  assert.equal(ex.memory.buffer.byteLength, memBefore);
  assert.equal(ex.fs_font_hash() >>> 0, hash);
  assert.equal(ex.fs_units_per_em() >>> 0, 1000);
  closeTo(ex.fs_advance_of(65), 9.6);

  // A failed parse clears the resident face fail-closed (no stale metrics).
  const bad = new Uint8Array([0x42, 0x41, 0x44, 0x21]);
  stageBytes(ex, bad);
  const rc = ex.fs_parse_face(0, 16);
  assert.notEqual(rc, 0, 'bad bytes must be rejected');
  assert.equal(ex.fs_font_hash() >>> 0, 0);
  assert.equal(ex.fs_units_per_em() >>> 0, 0);
  assert.equal(ex.fs_advance_of(65), 0);
  assert.equal(ex.fs_kern_of(65, 86), 0);
  assert.equal(ex.fs_glyph_bbox(65), 1);
  assert.equal(ex.fs_check_shaping(1), 43);
  assert.equal(ex.fs_fill_advances(1) >>> 0, 0);

  // Re-staging the clean font recovers.
  stageBytes(ex, font);
  assert.equal(ex.fs_parse_face(0, 16), 0);
  assert.equal(ex.fs_font_hash() >>> 0, hash);
  closeTo(ex.fs_advance_of(65), 9.6);
});

test('M213 JS bridge: openFace/getAdvance/getAdvances/checkShaping stay correct across restaging', () => {
  const shaper = createFontShaper({ wasmBytes: WASM_BYTES });
  const font = buildMinimalTtf({ unitsPerEm: 1000, includeKern: true });
  const face = shaper.openFace(font, { family: 'M213', fontSizePx: 20 });
  assert.equal(face.unitsPerEm, 1000);
  assert.ok((shaper.exports.fs_input_capacity() >>> 0) >= font.byteLength);
  assert.equal((shaper.exports.fs_input_capacity() >>> 0) % SLOT_ALIGN, 0);
  closeTo(shaper.getAdvance(face, 65), 12);
  closeTo(shaper.getAdvance(face, 86), 12.4);
  closeTo(shaper.getKern(face, 65, 86), -1);

  // Batch getAdvances stages code points over the Font slot (escape path).
  const batch = shaper.getAdvances(face, [65, 86, 0x4e00]);
  closeTo(batch[0], 12);
  closeTo(batch[1], 12.4);
  closeTo(batch[2], 20);
  // Single queries and shaping still answer correctly after the restage.
  closeTo(shaper.getAdvance(face, 65), 12);
  closeTo(shaper.getKern(face, 65, 86), -1);
  const shaping = shaper.checkShaping(face, [65, 86]);
  assert.equal(shaping.ok, true);
  assert.equal(shaping.code, 0);
  assert.equal(shaper.getMetrics(face).unitsPerEm, 1000);
});

test('M213 raw ABI: size reuse survives restage escape (P1-1)', () => {
  const ex = freshExports();
  const font = buildMinimalTtf({ unitsPerEm: 1000, includeKern: true });
  stageBytes(ex, font);
  assert.equal(ex.fs_parse_face(0, 16), 0);
  closeTo(ex.fs_advance_of(65), 9.6);
  closeTo(ex.fs_ascender_px(), 12.8);

  // Size-only reparse reuses the borrowed face at 32px.
  assert.equal(ex.fs_parse_face(0, 32), 0);
  closeTo(ex.fs_advance_of(65), 19.2);
  closeTo(ex.fs_ascender_px(), 25.6);

  // Restaging code points escapes the borrowed face; the escape must keep the
  // active 32px size (not revert to the original 16px parse size).
  const cpBytes = new Uint8Array(new Uint32Array([65, 86, 0x4e00]).buffer);
  stageBytes(ex, cpBytes);
  assert.equal(ex.fs_fill_advances(3) >>> 0, 3);
  const out = new Float32Array(ex.memory.buffer, ex.fs_output_ptr() >>> 0, 3);
  closeTo(out[0], 19.2);
  closeTo(out[1], 19.84);
  closeTo(out[2], 32.0);
  assert.equal(ex.fs_units_per_em() >>> 0, 1000);
  closeTo(ex.fs_advance_of(65), 19.2);
  closeTo(ex.fs_ascender_px(), 25.6);
  closeTo(ex.fs_line_height_px(), 32.0);
});

test('M213 wasm contract: unified core carries the 18 fs_* exports / 0 imports / 1 memory', () => {
  const mod = new WebAssembly.Module(WASM_BYTES);
  assert.equal(WebAssembly.Module.imports(mod).length, 0);
  const entries = WebAssembly.Module.exports(mod);
  const fsNames = entries.filter((e) => e.kind === 'function' && e.name.startsWith('fs_')).map((e) => e.name).sort();
  const expectedFs = [
    'fs_advance_of',
    'fs_ascender_px',
    'fs_atlas_plan',
    'fs_atlas_plan_output_len',
    'fs_atlas_plan_output_ptr',
    'fs_check_shaping',
    'fs_descender_px',
    'fs_fill_advances',
    'fs_font_hash',
    'fs_glyph_bbox',
    'fs_input_capacity',
    'fs_input_ensure_capacity',
    'fs_input_ptr',
    'fs_kern_of',
    'fs_line_height_px',
    'fs_output_ptr',
    'fs_parse_face',
    'fs_units_per_em',
  ];
  assert.deepEqual(fsNames, expectedFs);
  const memoryExports = entries.filter((e) => e.kind === 'memory');
  assert.equal(memoryExports.length, 1, 'exactly one memory export');
  assert.equal(memoryExports[0].name, 'memory');
  const instance = new WebAssembly.Instance(mod, {});
  assert.equal(instance.exports.air_core_abi_version(), 5);
  assert.equal(instance.exports.air_core_capabilities() >>> 0, 0x7ffffffe);
});
