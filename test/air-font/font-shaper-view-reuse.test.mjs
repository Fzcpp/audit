/**
 * M943 SHAPERVIEW: memory-view cache reuse in src/air-font/font-shaper.mjs.
 *
 * Covers:
 *  - repeated getMetrics / getAdvance / getAdvances / getKern calls reuse the same cached
 *    DataView / Float32Array views (no new view per call) and stay bit-identical;
 *  - an explicit real-wasm memory.grow(1) detaches the old buffer: the wrapper must rebuild
 *    its views from the live memory.buffer and keep measuring correctly without touching
 *    the detached buffer;
 *  - mock exports.memory: same-identity buffer keeps the cached views, a replaced buffer
 *    (grow) rebuilds them; the unaligned output pointer path reads through the cached
 *    DataView byte-offset getter instead of allocating a fresh sub-view.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {
  createFontShaper,
} from '../../src/air-font/font-shaper.mjs';
import { buildMinimalTtf } from './fixture.mjs';

const WASM_URL = new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url);
const WASM_PRESENT = fs.existsSync(WASM_URL);
const WASM_BYTES = WASM_PRESENT ? new Uint8Array(fs.readFileSync(WASM_URL)) : null;

function freshExports() {
  return new WebAssembly.Instance(new WebAssembly.Module(WASM_BYTES), {}).exports;
}

test('M943: repeated measure/advance/kern calls reuse cached views and stay bit-identical', (t) => {
  if (!WASM_PRESENT) { t.skip('committed audit_core.wasm not present'); return; }
  const fontBytes = buildMinimalTtf({ unitsPerEm: 1000, includeKern: true });
  const shaper = createFontShaper({ wasmBytes: WASM_BYTES });
  const face = shaper.openFace(fontBytes, { family: 'M943-reuse', fontSizePx: 20 });

  const oracle = freshExports();
  oracle.fs_input_ensure_capacity(fontBytes.byteLength >>> 0);
  new Uint8Array(oracle.memory.buffer, oracle.fs_input_ptr() >>> 0, fontBytes.byteLength).set(fontBytes);
  assert.equal(oracle.fs_parse_face(0, 20), 0);

  // Cold fills through the output-float path (uncached code points per round) populate
  // and reuse one Float32Array view over the live memory buffer.
  const rounds = ['AV', '中aV', 'bAVA中', 'TcWoV'];
  const expected = rounds.map((s) => Array.from(s).map((ch) => oracle.fs_advance_of(ch.codePointAt(0) >>> 0)));
  let firstF32 = null;
  for (let r = 0; r < rounds.length; r += 1) {
    const batch = shaper.getAdvances(face, rounds[r]);
    assert.deepEqual(Array.from(batch), expected[r], `round ${r} getAdvances bit-identical`);
    const cache = shaper._memoryViews();
    assert.equal(cache.f32, shaper._f32View, 'shaper exposes the cached Float32Array view');
    assert.equal(shaper._f32View.buffer, shaper.exports.memory.buffer, 'cached view is over the live buffer');
    if (firstF32 === null) firstF32 = cache.f32;
    else assert.equal(cache.f32, firstF32, 'same Float32Array view object reused across fill calls');
  }
  const firstCache = shaper._memoryViews();

  // Repeated measure / advance / kern calls: same view objects, no per-call DataView rebuild.
  for (let i = 0; i < 6; i += 1) {
    const m = shaper.fontMetrics(face);
    assert.equal(m.unitsPerEm, 1000);
    assert.ok(Math.abs(m.ascent - 16) < 1e-4, `ascent ${m.ascent}`);
    assert.ok(Math.abs(m.descent - 4) < 1e-4, `descent ${m.descent}`);
    assert.equal(shaper.getAdvance(face, 65), oracle.fs_advance_of(65));
    assert.equal(shaper.getAdvance(face, 86), oracle.fs_advance_of(86));
    assert.equal(shaper.getKern(face, 65, 86), oracle.fs_kern_of(65, 86));
    assert.equal(shaper.getKern(face, 86, 65), oracle.fs_kern_of(86, 65));
  }
  const laterCache = shaper._memoryViews();
  assert.equal(laterCache.dv, firstCache.dv, 'DataView view object reused while buffer identity is unchanged');
  assert.equal(laterCache.f32, firstCache.f32, 'Float32Array view object reused while buffer identity is unchanged');
  assert.equal(laterCache.u8, firstCache.u8, 'Uint8Array view object reused while buffer identity is unchanged');

  // A second wrapper over the same exports/memory shares the cache (WeakMap keyed by memory).
  const shared = createFontShaper({ exports: shaper.exports });
  assert.equal(shared._memoryViews().dv, firstCache.dv, 'wrappers sharing one memory share cached views');
});

test('M943: memory.grow(1) detaches the old buffer, views are rebuilt and measurement stays correct', (t) => {
  if (!WASM_PRESENT) { t.skip('committed audit_core.wasm not present'); return; }
  const fontBytes = buildMinimalTtf({ unitsPerEm: 1000, includeKern: true });
  const shaper = createFontShaper({ wasmBytes: WASM_BYTES });
  const face = shaper.openFace(fontBytes, { family: 'M943-grow', fontSizePx: 20 });

  // Warm the output-float view path so a stale view would exist before growth.
  const warm = Array.from(shaper.getAdvances(face, 'AV中'));
  const beforeCache = shaper._memoryViews();
  const oldBuffer = shaper.exports.memory.buffer;
  const oldF32 = beforeCache.f32;
  const oldDv = beforeCache.dv;

  // Explicit real memory.grow(1): memory.buffer identity changes and the old buffer detaches.
  shaper.exports.memory.grow(1);
  const newBuffer = shaper.exports.memory.buffer;
  assert.notEqual(newBuffer, oldBuffer, 'memory.grow changed the memory.buffer reference');
  assert.equal(oldBuffer.byteLength, 0, 'pre-growth buffer is detached');
  try { new Float32Array(oldBuffer); assert.fail('detached buffer must reject new views'); } catch (err) { assert.ok(err instanceof TypeError); }
  assert.equal(shaper._f32View.buffer, oldBuffer, 'cached view still points at the old buffer until next access');

  // Next access rebuilds the cached views from the live buffer and never touches the detached one.
  const rebuilt = shaper._memoryViews();
  assert.equal(rebuilt.buffer, newBuffer);
  assert.notEqual(rebuilt.dv, oldDv, 'DataView rebuilt after grow');
  assert.notEqual(rebuilt.f32, oldF32, 'Float32Array rebuilt after grow');
  assert.equal(rebuilt.f32.buffer, newBuffer);
  assert.equal(shaper._f32View, rebuilt.f32, 'shaper field follows the rebuilt view');
  assert.equal(shaper._dvView, rebuilt.dv);
  assert.ok(rebuilt.f32.byteLength > 0, 'rebuilt view is live');

  // Measure / advance / kern after growth: no detach error, identical results.
  const metrics = shaper.fontMetrics(face);
  assert.equal(metrics.unitsPerEm, 1000);
  assert.ok(Math.abs(metrics.ascent - 16) < 1e-4);
  assert.equal(shaper.getAdvance(face, 65), shaper.getAdvance(face, 65));
  assert.equal(shaper.getKern(face, 65, 86), shaper.getKern(face, 65, 86));
  assert.deepEqual(Array.from(shaper.getAdvances(face, 'AV中')), warm, 'cached batch still identical after grow');

  // Fresh uncached code points go through the fill path reading the rebuilt Float32Array.
  const fresh = shaper.getAdvances(face, 'ToW');
  assert.equal(fresh.length, 3);
  const oracle = freshExports();
  oracle.fs_input_ensure_capacity(fontBytes.byteLength >>> 0);
  new Uint8Array(oracle.memory.buffer, oracle.fs_input_ptr() >>> 0, fontBytes.byteLength).set(fontBytes);
  assert.equal(oracle.fs_parse_face(0, 20), 0);
  for (let i = 0; i < 3; i += 1) {
    assert.equal(fresh[i], oracle.fs_advance_of('ToW'.charCodeAt(i)), `post-grow fresh[${i}] matches pristine wasm`);
  }
  assert.equal(shaper.getKern(face, 65, 86), oracle.fs_kern_of(65, 86), 'post-grow kern matches pristine wasm');
});

test('M943: mock memory — identity change rebuilds views, unaligned output reads via cached DataView', () => {
  const memory = { buffer: new ArrayBuffer(4096) };
  const state = { fillValue: 9.5, ensureCalls: 0, fillCalls: 0 };
  const exportsObj = {
    memory,
    fs_input_capacity: () => 1024,
    fs_input_ensure_capacity: (n) => {
      state.ensureCalls += 1;
      if (state.ensureCalls === 1) {
        // Simulate growth on the first staging call: same-length replacement buffer
        // still changes identity, so the view cache must rebuild.
        structuredClone(memory.buffer, { transfer: [memory.buffer] });
        memory.buffer = new ArrayBuffer(4096);
      }
      return 16 + (n > 0 ? 0 : 0);
    },
    fs_input_ptr: () => 16,
    fs_parse_face: () => 0,
    fs_units_per_em: () => 1000,
    fs_font_hash: () => 0x1234,
    fs_ascender_px: () => 800,
    fs_descender_px: () => -200,
    fs_line_height_px: () => 1000,
    fs_advance_of: () => 12,
    fs_kern_of: () => 0,
    fs_output_ptr: () => 2,
    fs_fill_advances: (count) => {
      state.fillCalls += 1;
      const dv = new DataView(memory.buffer);
      for (let i = 0; i < count; i += 1) dv.setFloat32(2 + i * 4, state.fillValue + i, true);
      return count;
    },
    fs_check_shaping: () => 0,
  };
  const shaper = createFontShaper({ exports: exportsObj });
  const face = shaper.openFace(buildMinimalTtf(), { family: 'M943-mock', fontSizePx: 16 });
  assert.equal(state.ensureCalls, 1, 'first staging replaced the buffer identity');

  const cacheA = shaper._memoryViews();
  assert.equal(cacheA.buffer, memory.buffer);
  // Unaligned outPtr (2) reads through the cached DataView: values are little-endian floats.
  const a = shaper.getAdvances(face, 'AB');
  assert.deepEqual(Array.from(a), [9.5, 10.5]);

  const dvBefore = shaper._dvView;
  assert.equal(dvBefore, cacheA.dv);
  // New code points, same buffer: the same cached DataView is reused for the unaligned read.
  state.fillValue = 21.25;
  const b = shaper.getAdvances(face, 'CD');
  assert.deepEqual(Array.from(b), [21.25, 22.25]);
  assert.equal(shaper._dvView, dvBefore, 'unaligned output path reuses the cached DataView (no new sub-view)');
  assert.equal(shaper._memoryViews().dv, dvBefore);

  // Replace the buffer (growth): old buffer detached, views rebuilt on next access.
  const oldBuffer = memory.buffer;
  structuredClone(memory.buffer, { transfer: [memory.buffer] });
  const grown = new ArrayBuffer(4096);
  memory.buffer = grown;
  assert.equal(oldBuffer.byteLength, 0, 'mock old buffer is detached');
  state.fillValue = 5.5;
  const c = shaper.getAdvances(face, 'EF');
  assert.deepEqual(Array.from(c), [5.5, 6.5], 'post-grow fill reads from the rebuilt view');
  const cacheB = shaper._memoryViews();
  assert.equal(cacheB.buffer, grown);
  assert.notEqual(cacheB.dv, dvBefore, 'DataView rebuilt after buffer identity change');
  assert.equal(cacheB.f32.buffer, grown, 'Float32Array rebuilt after buffer identity change (word-aligned length)');
  assert.equal(shaper._dvView, cacheB.dv);
});

test('M943: non-word-aligned mock buffer disables the Float32Array view and the DataView path serves aligned output', () => {
  const memory = { buffer: new ArrayBuffer(4099) };
  const exportsObj = {
    memory,
    fs_input_capacity: () => 1024,
    fs_input_ensure_capacity: () => 16,
    fs_input_ptr: () => 16,
    fs_parse_face: () => 0,
    fs_units_per_em: () => 1000,
    fs_font_hash: () => 0x1234,
    fs_ascender_px: () => 800,
    fs_descender_px: () => -200,
    fs_line_height_px: () => 1000,
    fs_advance_of: () => 12,
    fs_kern_of: () => 0,
    fs_output_ptr: () => 4,
    fs_fill_advances: (count) => {
      const dv = new DataView(memory.buffer);
      for (let i = 0; i < count; i += 1) dv.setFloat32(4 + i * 4, 3.25 + i, true);
      return count;
    },
    fs_check_shaping: () => 0,
  };
  const shaper = createFontShaper({ exports: exportsObj });
  const face = shaper.openFace(buildMinimalTtf(), { family: 'M943-odd', fontSizePx: 16 });
  const cache = shaper._memoryViews();
  assert.equal(cache.f32, null, 'odd byteLength disables whole-buffer Float32Array view');
  assert.equal(cache.u32, null);
  const out = shaper.getAdvances(face, 'GH');
  assert.deepEqual(Array.from(out), [3.25, 4.25], 'aligned output read through cached DataView getFloat32');
  assert.equal(shaper._dvView, cache.dv, 'DataView reused across calls');
});
