// M742: hot-path allocation reduction in the font core adapter. Equivalence
// pins for every cut: in-place `fillAdvances(out)`, direct `glyphBBox` view
// read, flat atlas-plan glyph staging, non-allocating invoke/call forwarding,
// string code-point fast paths, misaligned output reads and buffer detach
// safety when native calls grow wasm memory.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

import {
  FONT_CORE_ERROR,
  FontCoreAdapterError,
  createFontCoreAdapter,
} from '../../src/air-font/font-core-adapter.mjs';
import { buildMinimalTtf } from './fixture.mjs';

const WASM_URL = new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url);

function freshRealInstance() {
  const bytes = new Uint8Array(fs.readFileSync(WASM_URL));
  return new WebAssembly.Instance(new WebAssembly.Module(bytes), {});
}

function expectError(fn, code, check) {
  let thrown = null;
  try {
    fn();
  } catch (error) {
    thrown = error;
  }
  assert.ok(thrown, `expected ${code}`);
  assert.ok(thrown instanceof FontCoreAdapterError, `expected FontCoreAdapterError, got ${thrown && thrown.name}`);
  assert.equal(thrown.code, code);
  if (check) check(thrown);
  return thrown;
}

function makeMock(options = {}) {
  const state = {
    buffer: new ArrayBuffer(options.memorySize ?? 4096),
    capacity: 0,
    calls: [],
    inputPtr: options.inputPtr ?? 256,
    outputPtr: options.outputPtr ?? 1024,
  };
  const memory = {
    get buffer() { return state.buffer; },
  };
  const record = (name, args) => {
    if (options.recordCalls !== false) state.calls.push([name, ...args]);
  };
  const fns = {
    fs_input_capacity: () => state.capacity,
    fs_input_ptr: () => state.inputPtr,
    fs_input_ensure_capacity: (bytes) => {
      record('fs_input_ensure_capacity', [bytes]);
      state.capacity = bytes;
      if (state.inputPtr + bytes > state.buffer.byteLength) {
        state.buffer = new ArrayBuffer(Math.max(state.inputPtr + bytes, state.buffer.byteLength * 2, 1024));
      }
      return state.inputPtr;
    },
    fs_parse_face: () => 0,
    fs_units_per_em: () => 1000,
    fs_font_hash: () => 1,
    fs_ascender_px: () => 1,
    fs_descender_px: () => -1,
    fs_line_height_px: () => 2,
    fs_advance_of: () => 1,
    fs_kern_of: () => 0,
    fs_glyph_bbox: (...args) => {
      record('fs_glyph_bbox', args);
      return options.bbox ? options.bbox(state) : 0;
    },
    fs_output_ptr: () => state.outputPtr,
    fs_fill_advances: (...args) => {
      record('fs_fill_advances', args);
      return options.fill ? options.fill(state, args) : args[0];
    },
    fs_check_shaping: () => 0,
  };
  Object.assign(fns, options.overrides || {});
  const exportsObj = { memory, ...fns };
  return { exports: exportsObj, memory, state };
}

function writeFloats(buffer, pointer, values) {
  const dv = new DataView(buffer);
  for (let i = 0; i < values.length; i += 1) dv.setFloat32(pointer + i * 4, values[i], true);
}

test('M742 glyphBBox reads a 4-float view, keeps typed errors and rejects non-finite/misaligned output', () => {
  const ok = makeMock({ bbox: (state) => { writeFloats(state.buffer, state.outputPtr, [-20, -10, 580, 720]); return 0; } });
  const adapter = createFontCoreAdapter(ok);
  assert.deepEqual(adapter.glyphBBox(65), { xMin: -20, yMin: -10, xMax: 580, yMax: 720 });

  const nan = makeMock({ bbox: (state) => { writeFloats(state.buffer, state.outputPtr, [1, Number.NaN, 3, 4]); return 0; } });
  expectError(() => createFontCoreAdapter(nan).glyphBBox(65), FONT_CORE_ERROR.INVALID_RESULT, (err) => {
    assert.equal(err.exportName, 'fs_glyph_bbox');
    assert.equal(err.index, 1);
  });

  const inf = makeMock({ bbox: (state) => { writeFloats(state.buffer, state.outputPtr, [1, 2, 3, Number.POSITIVE_INFINITY]); return 0; } });
  expectError(() => createFontCoreAdapter(inf).glyphBBox(65), FONT_CORE_ERROR.INVALID_RESULT, (err) => {
    assert.equal(err.index, 3);
  });

  const misaligned = makeMock({ outputPtr: 1025, bbox: () => 0 });
  expectError(() => createFontCoreAdapter(misaligned).glyphBBox(65), FONT_CORE_ERROR.MEMORY_ALIGNMENT, (err) => {
    assert.equal(err.target, 'output');
    assert.equal(err.alignment, 4);
  });

  const oob = makeMock({ outputPtr: 4096, bbox: () => 0 });
  expectError(() => createFontCoreAdapter(oob).glyphBBox(65), FONT_CORE_ERROR.MEMORY_OUT_OF_BOUNDS);
});

test('M742 fillAdvances(out) copies directly into the caller buffer, validates before writing and rejects non-finite output', () => {
  const fillMock = makeMock({
    fill: (state, args) => {
      const values = [9.5, 9.800000190734863, 8];
      const n = Math.min(args[0], values.length);
      writeFloats(state.buffer, state.outputPtr, values.slice(0, n));
      return n;
    },
  });
  const a = createFontCoreAdapter(fillMock);
  const out = new Float32Array(5);
  out[2] = 123;
  out[3] = 456;
  out[4] = 789;
  const returned = a.fillAdvances([65, 86, 0x1f600], out);
  assert.equal(returned, out);
  assert.deepEqual(Array.from(out), [9.5, Math.fround(9.8), 8, 456, 789]);

  // Sequence strings (BMP + astral pairs) stage the same code points.
  const fromString = a.fillAdvances('A\u{1F600}');
  assert.deepEqual(Array.from(fromString), [9.5, Math.fround(9.8)]);
  const staged = new DataView(fillMock.state.buffer);
  assert.equal(staged.getUint32(256, true), 65);
  assert.equal(staged.getUint32(260, true), 0x1f600);

  // Fresh Float32Array when no out buffer is given, and empty staging keeps shape.
  const fresh = a.fillAdvances([65, 86]);
  assert.ok(fresh instanceof Float32Array && fresh.length === 2);
  assert.deepEqual(Array.from(a.fillAdvances([])), []);

  // Non-finite output fails closed before any byte reaches the out buffer.
  const bad = makeMock({
    fill: (state, args) => {
      writeFloats(state.buffer, state.outputPtr, [1, Number.NaN, 3].slice(0, args[0]));
      return args[0];
    },
  });
  const b = createFontCoreAdapter(bad);
  const untouched = new Float32Array([7, 7, 7]);
  expectError(() => b.fillAdvances([65, 86, 67], untouched), FONT_CORE_ERROR.INVALID_RESULT, (err) => {
    assert.equal(err.exportName, 'fs_fill_advances');
    assert.equal(err.index, 1);
  });
  assert.deepEqual(Array.from(untouched), [7, 7, 7]);

  // Invalid out buffers reject before staging/calling.
  assert.throws(() => a.fillAdvances([65], [9]), (err) => err.code === FONT_CORE_ERROR.INVALID_ARGUMENT);
  assert.throws(() => a.fillAdvances([65, 86], new Float32Array(1)), (err) => err.code === FONT_CORE_ERROR.INVALID_ARGUMENT && err.argument === 'out');
  assert.throws(() => a.fillAdvances([65], new Float64Array(2)), (err) => err.code === FONT_CORE_ERROR.INVALID_ARGUMENT);
});

test('M742 string and iterable code-point collection keeps exact semantics (astral, code points, typed errors)', () => {
  const mock = makeMock();
  const adapter = createFontCoreAdapter(mock);

  const staged = adapter.stageCodePoints('A\u{1F600}\u4E2D');
  assert.deepEqual(staged, { ptr: 256, count: 3, byteLength: 12 });
  const dv = new DataView(mock.state.buffer);
  assert.deepEqual([dv.getUint32(256, true), dv.getUint32(260, true), dv.getUint32(264, true)], [65, 0x1f600, 0x4e2d]);

  // Code point strings, lone surrogates (U+D800, matching String iteration) and iterables of strings.
  const av = adapter.stageCodePoints(new Set(['A', '\u{1F600}', '\u4E2D']));
  assert.equal(av.count, 3);
  assert.equal(new DataView(mock.state.buffer).getUint32(260, true), 0x1f600);
  assert.equal(new DataView(mock.state.buffer).getUint32(264, true), 0x4e2d);
  const lone = adapter.stageCodePoints('\uD800');
  assert.equal(lone.count, 1);
  assert.equal(new DataView(mock.state.buffer).getUint32(256, true), 0xd800);

  for (const bad of ['', 'AV', -1, 1.5, Number.NaN, 0x110000, {}, null]) {
    expectError(() => adapter.stageCodePoints([bad]), FONT_CORE_ERROR.INVALID_CODE_POINT);
  }
  expectError(() => adapter.stageCodePoints({}), FONT_CORE_ERROR.INVALID_CODE_POINT);
  expectError(() => adapter.advanceOf('AB'), FONT_CORE_ERROR.INVALID_CODE_POINT);
  expectError(() => adapter.advanceOf(''), FONT_CORE_ERROR.INVALID_CODE_POINT);
  assert.equal(adapter.advanceOf('A'), 1);
  assert.equal(adapter.kernOf('A', '\u{1F600}'), 0);
});

test('M742 input staging writes bytes/code points, survives buffer growth/detach and keeps argument forwarding', () => {
  const mock = makeMock({ memorySize: 512, inputPtr: 64 });
  const adapter = createFontCoreAdapter(mock);
  const payload = Uint8Array.from([1, 2, 3, 4, 5, 6, 7, 8]);
  const res = adapter.stageInput(payload);
  assert.deepEqual(res, { ptr: 64, byteLength: 8 });
  // Always read through the live memory.buffer (views made before growth detach).
  assert.deepEqual(Array.from(new Uint8Array(mock.memory.buffer, 64, 8)), [1, 2, 3, 4, 5, 6, 7, 8]);

  const big = new Uint8Array(2000);
  for (let i = 0; i < big.length; i += 1) big[i] = (i * 13 + 7) & 0xff;
  const grew = adapter.stageInput(big);
  assert.equal(grew.byteLength, 2000);
  assert.deepEqual(new Uint8Array(mock.memory.buffer, grew.ptr, 2000), big);

  const cps = adapter.stageCodePoints([65, 0x1f600, 0x4e2d]);
  assert.deepEqual(cps, { ptr: 64, count: 3, byteLength: 12 });
  const dv = new DataView(mock.memory.buffer, 64, 12);
  assert.deepEqual([dv.getUint32(0, true), dv.getUint32(4, true), dv.getUint32(8, true)], [65, 0x1f600, 0x4e2d]);

  // Exports observe the exact call arguments.
  const seen = [];
  const seenMock = makeMock({
    overrides: {
      fs_parse_face: (...args) => { seen.push(['fs_parse_face', args]); return 0; },
      fs_kern_of: (...args) => { seen.push(['fs_kern_of', args]); return 0; },
      fs_check_shaping: (...args) => { seen.push(['fs_check_shaping', args]); return 0; },
    },
  });
  const seenAdapter = createFontCoreAdapter(seenMock);
  assert.equal(seenAdapter.parseFace(0, 16).ok, true);
  assert.equal(seenAdapter.kernOf('A', 'V'), 0);
  assert.equal(seenAdapter.checkShaping([65, 86]).ok, true);
  assert.deepEqual(seen, [
    ['fs_parse_face', [0, 16]],
    ['fs_kern_of', [65, 86]],
    ['fs_check_shaping', [2]],
  ]);

  // Traps stay typed EXPORT_CALL_FAILED.
  const trap = makeMock({ overrides: { fs_font_hash: () => { throw new Error('boom'); } } });
  expectError(() => createFontCoreAdapter(trap).fontHash(), FONT_CORE_ERROR.EXPORT_CALL_FAILED, (err) => {
    assert.equal(err.exportName, 'fs_font_hash');
    assert.equal(err.cause.message, 'boom');
  });
});

test('M742 planAtlas stages flat glyph pairs, preserves request validation and hostile-getter typed errors', () => {
  const state = {
    buffer: new ArrayBuffer(4096),
    capacity: 0,
    calls: [],
    inputPtr: 256,
    outputPtr: 2048,
  };
  const outputWords = [1, 2, 0, 0, 2, 2, 0, 0, 12, 2, 0, 24, 2, 10];
  const memory = { get buffer() { return state.buffer; } };
  const exportsObj = {
    memory,
    fs_input_ptr: () => state.inputPtr,
    fs_input_capacity: () => state.capacity,
    fs_input_ensure_capacity: (bytes) => {
      state.capacity = bytes;
      return state.inputPtr;
    },
    fs_parse_face: () => 0,
    fs_units_per_em: () => 0,
    fs_font_hash: () => 0,
    fs_ascender_px: () => 0,
    fs_descender_px: () => 0,
    fs_line_height_px: () => 0,
    fs_advance_of: () => 0,
    fs_kern_of: () => 0,
    fs_glyph_bbox: () => 1,
    fs_output_ptr: () => state.outputPtr,
    fs_fill_advances: () => 0,
    fs_check_shaping: () => 0,
    fs_atlas_plan: function plan(...args) {
      state.calls.push(['fs_atlas_plan', args]);
      const words = new Uint32Array(state.buffer, state.outputPtr, outputWords.length);
      for (let i = 0; i < outputWords.length; i += 1) words[i] = outputWords[i];
      return 0;
    },
    fs_atlas_plan_output_ptr: () => state.outputPtr,
    fs_atlas_plan_output_len: () => outputWords.length,
  };
  const adapter = createFontCoreAdapter(exportsObj);
  const request = { pageWidth: 32, pageHeight: 32, padding: 2, gap: 3, maxPages: 4, glyphs: [[7, 8], { width: 9, height: 10 }] };
  assert.deepEqual(adapter.planAtlas(request), {
    ok: true,
    pageCount: 1,
    placedCount: 2,
    failedCount: 0,
    glyphs: [
      { pageIndex: 0, x: 2, y: 2, status: 0, statusName: 'placed', placed: true },
      { pageIndex: 0, x: 12, y: 2, status: 0, statusName: 'placed', placed: true },
    ],
    pages: [{ cursorX: 24, cursorY: 2, shelfHeight: 10 }],
  });
  // Request pairs land as LE u32 [w, h, w, h] and the native call receives the 6 scalar args.
  assert.deepEqual(Array.from(new Uint32Array(state.buffer, 256, 4)), [7, 8, 9, 10]);
  assert.deepEqual(state.calls, [['fs_atlas_plan', [32, 32, 2, 3, 4, 2]]]);

  // Bad glyph entries: array/object getters that throw keep the typed INVALID_ARGUMENT message.
  const hostileArray = [7, 8];
  Object.defineProperty(hostileArray, '1', { get() { throw new Error('hostile height'); } });
  expectError(
    () => adapter.planAtlas({ pageWidth: 16, pageHeight: 16, glyphs: [hostileArray] }),
    FONT_CORE_ERROR.INVALID_ARGUMENT,
    (err) => assert.match(err.message, /glyphs\[0\] must be readable/),
  );
  const hostileObj = { width: 4 };
  Object.defineProperty(hostileObj, 'height', { get() { throw new Error('hostile height'); } });
  expectError(
    () => adapter.planAtlas({ pageWidth: 16, pageHeight: 16, glyphs: [hostileObj] }),
    FONT_CORE_ERROR.INVALID_ARGUMENT,
    (err) => assert.match(err.message, /glyphs\[0\] width\/height must be readable/),
  );
  expectError(
    () => adapter.planAtlas({ pageWidth: 16, pageHeight: 16, glyphs: [null] }),
    FONT_CORE_ERROR.INVALID_ARGUMENT,
    (err) => assert.match(err.message, /must be \{ width, height \} or \[width, height\]/),
  );
  // Validation happens before any staging export call.
  state.calls.length = 0;
  expectError(
    () => adapter.planAtlas({ pageWidth: 16, pageHeight: 16, glyphs: [[4, 4], [4, 4.5]] }),
    FONT_CORE_ERROR.INVALID_ARGUMENT,
    (err) => assert.match(err.message, /glyphs\[1\]\.height/),
  );
  assert.deepEqual(state.calls, []);
});

test('M742 real unified core wasm: fillAdvances(out), string staging and planAtlas keep exact outputs', () => {
  const instance = freshRealInstance();
  const adapter = createFontCoreAdapter(instance);
  const font = buildMinimalTtf();
  adapter.stageInput(font);
  assert.equal(adapter.parseFace(0, 16).ok, true);

  const cps = [65, 86, 0x1f600];
  const values = adapter.fillAdvances(cps);
  assert.equal(values.length, 3);
  assert.ok(Array.from(values).every(Number.isFinite));
  const out = new Float32Array(5).fill(7);
  const returned = adapter.fillAdvances(cps, out);
  assert.equal(returned, out);
  assert.deepEqual(Array.from(out), [values[0], values[1], values[2], 7, 7]);

  // String fast path equals the iterable path.
  assert.deepEqual(Array.from(adapter.fillAdvances('AV')), Array.from(adapter.fillAdvances([65, 86])));
  assert.deepEqual(Array.from(adapter.fillAdvances('A\u{1F600}')), Array.from(adapter.fillAdvances([65, 0x1f600])));

  // Atlas plan on the real core stages the request pairs and decodes the ABI words.
  assert.equal(adapter.hasAtlasPlan, true);
  const request = { pageWidth: 32, pageHeight: 32, padding: 2, gap: 3, maxPages: 4, glyphs: [[7, 8], [9, 10]] };
  const plan = adapter.planAtlas(request);
  assert.equal(plan.ok, true);
  assert.equal(plan.placedCount, 2);
  assert.equal(plan.failedCount, 0);
  assert.equal(plan.pageCount, 1);
  assert.deepEqual(Array.from(new Uint32Array(adapter.memory.buffer, adapter.inputPtr(), 4)), [7, 8, 9, 10]);
  assert.deepEqual(plan.glyphs[0], { pageIndex: 0, x: 2, y: 2, status: 0, statusName: 'placed', placed: true });
});
