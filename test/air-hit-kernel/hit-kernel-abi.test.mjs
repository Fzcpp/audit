/**
 * M201 audit-hit-kernel wasm ABI contract tests: 0 imports, exact 14-export
 * surface, session lifecycle, staging, typed fail-closed status codes,
 * atomic set_scene, multi-session isolation and mutation safety.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  STATUS_HIT1_BAD_FLAGS,
  STATUS_HIT1_BAD_LAYOUT,
  STATUS_HIT1_BAD_MAGIC,
  STATUS_HIT1_BAD_ROW,
  STATUS_HIT1_BAD_VERSION,
  STATUS_HIT1_NON_FINITE_GEOMETRY,
  STATUS_HIT1_OUT_OF_RANGE,
  STATUS_INVALID_ARGUMENT,
  STATUS_INVALID_HANDLE,
  STATUS_NO_SCENE,
  STATUS_NON_FINITE_POINT,
  STATUS_OK,
  buildHit1,
  f32Bits,
} from './pack.mjs';
import { EXPECTED_FUNCTION_EXPORTS, EXPECTED_NON_FUNCTION_EXPORTS, loadKernel, makeKernelHandle } from './kernel.mjs';

const kernelPromise = loadKernel().then((loaded) => loaded);

function simpleSpec() {
  return [
    { id: 'doc', parent: null, kind: 'document' },
    { id: 'el', parent: 'doc', style: {}, boxes: [{ x: 0, y: 0, w: 100, h: 100 }] },
  ];
}

test('wasm module shape: 0 imports, exact air_hit_* surface, abi version 1', async () => {
  const loaded = await kernelPromise;
  assert.deepEqual(WebAssembly.Module.imports(loaded.module), [], '0 imports');
  const exportEntries = WebAssembly.Module.exports(loaded.module);
  const names = exportEntries.map((e) => e.name).sort();
  const expected = [...EXPECTED_FUNCTION_EXPORTS, ...EXPECTED_NON_FUNCTION_EXPORTS].sort();
  assert.deepEqual(names, expected);
  assert.equal(exportEntries.length, 14);
  const fnExports = exportEntries.filter((e) => e.kind === 'function').map((e) => e.name).sort();
  assert.deepEqual(fnExports, [...EXPECTED_FUNCTION_EXPORTS].sort());
  for (const name of fnExports) assert.ok(name.startsWith('air_hit_'), `${name} prefix`);
  assert.equal(loaded.exports.air_hit_abi_version(), 1);
  assert.ok(loaded.exports.memory instanceof WebAssembly.Memory);
});

test('staging buffer: input_ensure alignment, cap and readback', async () => {
  const loaded = await kernelPromise;
  const ex = loaded.exports;
  const zeroPtr = ex.air_hit_input_ensure(0);
  assert.notEqual(zeroPtr, 0, 'input_ensure(0) returns a non-null pointer');
  assert.equal(zeroPtr % 4, 0, 'staging pointer is 4-byte aligned');
  const ptr = ex.air_hit_input_ensure(64);
  assert.notEqual(ptr, 0);
  assert.equal(ptr % 4, 0);
  const view = new Uint32Array(ex.memory.buffer, ptr, 16);
  for (let i = 0; i < 16; i += 1) view[i] = (i + 1) * 7;
  const readBack = new Uint32Array(ex.memory.buffer, ptr, 16);
  assert.deepEqual(Array.from(readBack), Array.from({ length: 16 }, (_, i) => (i + 1) * 7));
  // 64 MiB cap: anything above is rejected with null.
  assert.equal(ex.air_hit_input_ensure(64 * 1024 * 1024 + 1), 0);
  assert.equal(ex.air_hit_input_ensure(0xffffffff), 0);
});

test('session lifecycle, argument validation and result pointers', async () => {
  const loaded = await kernelPromise;
  const kernel = makeKernelHandle(loaded.exports);
  const ex = loaded.exports;

  const h1 = ex.air_hit_session_new();
  const h2 = ex.air_hit_session_new();
  assert.notEqual(h1, 0);
  assert.notEqual(h2, 0);
  assert.notEqual(h1, h2);
  assert.equal(ex.air_hit_last_status(h1), STATUS_OK);
  assert.equal(ex.air_hit_hit_count(h1), 0);
  assert.equal(ex.air_hit_hits_ptr(h1), 0);
  assert.equal(ex.air_hit_path_count(h1), 0);
  assert.equal(ex.air_hit_path_ptr(h1), 0);

  // Invalid handles.
  assert.equal(ex.air_hit_session_free(0), STATUS_INVALID_HANDLE);
  assert.equal(ex.air_hit_session_free(h1 + 1000), STATUS_INVALID_HANDLE);
  assert.equal(ex.air_hit_last_status(0), STATUS_INVALID_HANDLE);
  assert.equal(ex.air_hit_hit_count(0), 0);
  assert.equal(ex.air_hit_hits_ptr(0), 0);
  assert.equal(ex.air_hit_path_ptr(0), 0);
  assert.equal(ex.air_hit_test(0, 0, 0, 0), STATUS_INVALID_HANDLE);
  assert.equal(ex.air_hit_set_scene(0, 0, 0), STATUS_INVALID_HANDLE);

  // No scene / bad flags / non-finite point.
  assert.equal(ex.air_hit_test(h1, 0, 0, 0), STATUS_NO_SCENE);
  assert.equal(ex.air_hit_last_status(h1), STATUS_NO_SCENE);
  assert.equal(ex.air_hit_test(h1, 0, 0, 2), STATUS_INVALID_ARGUMENT);
  assert.equal(ex.air_hit_last_status(h1), STATUS_INVALID_ARGUMENT);
  assert.equal(ex.air_hit_test(h1, Number.NaN, 0, 0), STATUS_NON_FINITE_POINT);
  assert.equal(ex.air_hit_last_status(h1), STATUS_NON_FINITE_POINT);
  assert.equal(ex.air_hit_test(h1, 0, Number.POSITIVE_INFINITY, 0), STATUS_NON_FINITE_POINT);
  assert.equal(ex.air_hit_test(h1, 0, 0, 0xffffffff), STATUS_INVALID_ARGUMENT);

  // Pointer / word-count validation.
  const built = buildHit1(simpleSpec());
  const words = built.words;
  const ptr = kernel.stageWords(words);
  assert.equal(ex.air_hit_set_scene(h1, 0, words.length), STATUS_INVALID_ARGUMENT, 'null ptr');
  assert.equal(ex.air_hit_set_scene(h1, ptr, 0), STATUS_INVALID_ARGUMENT, 'zero word count');
  assert.equal(ex.air_hit_set_scene(h1, ptr, 16 * 1024 * 1024 + 1), STATUS_INVALID_ARGUMENT, 'over word cap');
  assert.equal(ex.air_hit_set_scene(h1, ptr + 1, words.length), STATUS_INVALID_ARGUMENT, 'misaligned ptr');
  assert.equal(ex.air_hit_set_scene(h1, 0xfffffff0, 16), STATUS_INVALID_ARGUMENT, 'out-of-memory ptr');
  assert.equal(ex.air_hit_set_scene(h1, ptr, 8), STATUS_HIT1_BAD_LAYOUT, 'truncated header');
  assert.equal(ex.air_hit_last_status(h1), STATUS_HIT1_BAD_LAYOUT);

  // Valid scene via staging.
  assert.equal(kernel.setScene(h1, words), STATUS_OK);
  assert.equal(ex.air_hit_last_status(h1), STATUS_OK);
  let res = kernel.test(h1, 50, 50, 0);
  assert.equal(res.status, STATUS_OK);
  assert.deepEqual(res.hits.values, [1]);
  assert.equal(res.hits.count, 1);
  assert.notEqual(res.hits.ptr, 0);
  assert.deepEqual(res.path.values, [1]);
  assert.equal(res.path.count, 1);
  res = kernel.test(h1, 150, 50, 0);
  assert.equal(res.status, STATUS_OK);
  assert.equal(res.hits.count, 0);
  assert.equal(res.hits.ptr, 0);
  assert.equal(res.hits.values.length, 0);
  assert.equal(res.path.count, 0);
  assert.equal(res.path.ptr, 0);

  // Multi-session isolation.
  const other = buildHit1([
    { id: 'root', parent: null, style: {}, boxes: [{ x: 200, y: 0, w: 50, h: 50 }] },
  ]);
  const h3 = ex.air_hit_session_new();
  assert.notEqual(h3, 0);
  assert.equal(kernel.setScene(h3, other.words), STATUS_OK);
  res = kernel.test(h3, 210, 10, 0);
  assert.equal(res.status, STATUS_OK);
  assert.deepEqual(res.hits.values, [0]);
  res = kernel.test(h1, 50, 50, 0);
  assert.deepEqual(res.hits.values, [1]);
  res = kernel.test(h1, 210, 10, 0);
  assert.equal(res.hits.count, 0);

  // Free and handle reuse.
  assert.equal(ex.air_hit_session_free(h1), STATUS_OK);
  assert.equal(ex.air_hit_session_free(h1), STATUS_INVALID_HANDLE);
  assert.equal(ex.air_hit_last_status(h1), STATUS_INVALID_HANDLE);
  assert.equal(ex.air_hit_test(h1, 0, 0, 0), STATUS_INVALID_HANDLE);
  const reused = ex.air_hit_session_new();
  assert.notEqual(reused, 0);
  assert.equal(ex.air_hit_last_status(reused), STATUS_OK);
  assert.equal(ex.air_hit_session_free(reused), STATUS_OK);
  assert.equal(ex.air_hit_session_free(h2), STATUS_OK);
  assert.equal(ex.air_hit_session_free(h3), STATUS_OK);
});

test('typed status matrix through the wasm ABI + atomic failed set_scene', async () => {
  const loaded = await kernelPromise;
  const kernel = makeKernelHandle(loaded.exports);
  const ex = loaded.exports;
  const handle = ex.air_hit_session_new();
  assert.notEqual(handle, 0);

  const built = buildHit1(simpleSpec());
  const base = Array.from(built.words);
  assert.equal(kernel.setScene(handle, Uint32Array.from(base)), STATUS_OK);
  let res = kernel.test(handle, 50, 50, 0);
  assert.deepEqual(res.hits.values, [1]);
  assert.deepEqual(res.path.values, [1]);

  const mutate = (fn) => {
    const copy = base.slice();
    fn(copy);
    return Uint32Array.from(copy);
  };
  const nodeBase = built.nodeOffset + 1 * 16; // node row 1: parent, child_start, child_count, node_id, style_row...
  const boxBase = built.boxOffset;
  const cases = [
    ['bad magic', STATUS_HIT1_BAD_MAGIC, mutate((w) => { w[0] = 0; })],
    ['bad version', STATUS_HIT1_BAD_VERSION, mutate((w) => { w[1] = 2; })],
    ['header flags', STATUS_HIT1_BAD_FLAGS, mutate((w) => { w[2] = 2; })],
    ['totalWords mismatch', STATUS_HIT1_BAD_LAYOUT, mutate((w) => { w[3] += 1; })],
    ['reserved0', STATUS_HIT1_BAD_LAYOUT, mutate((w) => { w[14] = 1; })],
    ['style_row out of range', STATUS_HIT1_OUT_OF_RANGE, mutate((w) => { w[nodeBase + 4] = 9; })],
    ['parent out of range', STATUS_HIT1_OUT_OF_RANGE, mutate((w) => { w[nodeBase] = 99; })],
    ['node reserved word', STATUS_HIT1_BAD_ROW, mutate((w) => { w[nodeBase + 10] = 1; })],
    ['box NaN x', STATUS_HIT1_NON_FINITE_GEOMETRY, mutate((w) => { w[boxBase + 4] = 0x7fc00000; })],
    ['box negative width', STATUS_HIT1_BAD_ROW, mutate((w) => { w[boxBase + 6] = 0xbf800000; })],
    ['style bad display', STATUS_HIT1_BAD_ROW, mutate((w) => { w[built.styleOffset + 1] = 15; })],
  ];
  for (const [label, expected, words] of cases) {
    const status = kernel.setScene(handle, words);
    assert.equal(status, expected, `${label}: set_scene status`);
    assert.equal(ex.air_hit_last_status(handle), expected, `${label}: last_status`);
    // Previous scene and results remain intact after the rejected blob.
    assert.equal(ex.air_hit_hit_count(handle), 1, `${label}: prior hit count preserved`);
    assert.deepEqual(kernel.hits(handle).values, [1], `${label}: prior hits preserved`);
    res = kernel.test(handle, 50, 50, 0);
    assert.equal(res.status, STATUS_OK, `${label}: prior scene still queryable`);
    assert.deepEqual(res.hits.values, [1], `${label}: prior scene hit`);
    assert.deepEqual(res.path.values, [1], `${label}: prior scene path`);
  }

  // Successful set_scene clears result buffers.
  assert.equal(kernel.setScene(handle, Uint32Array.from(base)), STATUS_OK);
  assert.equal(ex.air_hit_last_status(handle), STATUS_OK);
  assert.equal(ex.air_hit_hit_count(handle), 0);
  assert.equal(ex.air_hit_path_count(handle), 0);
  assert.equal(ex.air_hit_session_free(handle), STATUS_OK);
});

test('negative: transform-row and style-row validation matrix through wasm', async () => {
  const loaded = await kernelPromise;
  const kernel = makeKernelHandle(loaded.exports);
  const ex = loaded.exports;
  const handle = ex.air_hit_session_new();
  assert.notEqual(handle, 0);

  const built = buildHit1([
    {
      id: 'el',
      parent: null,
      style: { transform: { matrix: [2, 0, 0, 2, 0, 0], origin: '10px 20px' } },
      boxes: [{ x: 0, y: 0, w: 100, h: 100 }],
    },
  ]);
  const base = Array.from(built.words);
  const trBase = built.transformOffset;
  const stBase = built.styleOffset;
  const mutate = (fn) => {
    const copy = base.slice();
    fn(copy);
    return Uint32Array.from(copy);
  };
  const cases = [
    ['origin unit 7', STATUS_HIT1_BAD_ROW, mutate((w) => { w[trBase + 11] = 7; })],
    ['origin y unit 7', STATUS_HIT1_BAD_ROW, mutate((w) => { w[trBase + 13] = 7; })],
    ['origin value NaN', STATUS_HIT1_NON_FINITE_GEOMETRY, mutate((w) => { w[trBase + 12] = 0x7fc00000; })],
    ['matrix NaN', STATUS_HIT1_NON_FINITE_GEOMETRY, mutate((w) => { w[trBase + 0] = 0x7fc00000; })],
    ['pct Inf', STATUS_HIT1_NON_FINITE_GEOMETRY, mutate((w) => { w[trBase + 6] = 0x7f800000; })],
    ['baked non-translation', STATUS_HIT1_BAD_ROW, mutate((w) => { w[trBase + 10] = 3; w[trBase + 15] = f32Bits(1); })],
    ['baked NaN with translation', STATUS_HIT1_NON_FINITE_GEOMETRY, mutate((w) => {
      w[trBase + 0] = f32Bits(1); w[trBase + 3] = f32Bits(1);
      w[trBase + 10] = 3; w[trBase + 15] = f32Bits(1); w[trBase + 16] = 0x7fc00000;
    })],
    ['baked words without flag', STATUS_HIT1_BAD_ROW, mutate((w) => { w[trBase + 15] = f32Bits(1); })],
    ['radius NaN', STATUS_HIT1_NON_FINITE_GEOMETRY, mutate((w) => { w[stBase + 101] = 0x7fc00000; })],
    ['display code 15', STATUS_HIT1_BAD_ROW, mutate((w) => { w[stBase + 1] = 15; })],
    ['rev1 displayOverride 22', STATUS_HIT1_BAD_ROW, mutate((w) => { w[stBase + 0] = 1; w[stBase + 120] = 22; })],
    ['rev1 vertical align unit 7', STATUS_HIT1_BAD_ROW, mutate((w) => { w[stBase + 0] = 1; w[stBase + 122] = 7; })],
    ['rev1 unit 0 with value', STATUS_HIT1_BAD_ROW, mutate((w) => { w[stBase + 0] = 1; w[stBase + 123] = 1; })],
    ['rev1 transformPctFlags 16', STATUS_HIT1_BAD_ROW, mutate((w) => { w[stBase + 0] = 1; w[stBase + 125] = 16; })],
    ['rev1 reserved 126', STATUS_HIT1_BAD_ROW, mutate((w) => { w[stBase + 0] = 1; w[stBase + 126] = 1; })],
  ];
  for (const [label, expected, words] of cases) {
    const status = kernel.setScene(handle, words);
    assert.equal(status, expected, `${label}: set_scene status`);
    assert.equal(ex.air_hit_last_status(handle), expected, `${label}: last_status`);
  }

  // Positive controls: origin unit 6 (unresolved -> center) and valid rev1
  // records decode cleanly through the wasm ABI.
  assert.equal(kernel.setScene(handle, mutate((w) => {
    w[trBase + 11] = 6; w[trBase + 12] = f32Bits(123); w[trBase + 13] = 6;
  })), STATUS_OK, 'origin unit 6 accepted');
  assert.equal(kernel.setScene(handle, mutate((w) => {
    w[stBase + 0] = 1;
    w[stBase + 120] = 12; w[stBase + 121] = 2; w[stBase + 122] = 2;
    w[stBase + 123] = f32Bits(1.5); w[stBase + 125] = 0x0f;
  })), STATUS_OK, 'valid rev1 accepted');

  // Per-node box cap: 65 boxes fails closed with OUT_OF_RANGE.
  const tooMany = buildHit1([{
    id: 'el',
    parent: null,
    style: {},
    boxes: Array.from({ length: 65 }, (_, k) => ({ x: k, y: 0, w: 10, h: 10 })),
  }]);
  assert.equal(kernel.setScene(handle, tooMany.words), STATUS_HIT1_OUT_OF_RANGE, 'box_count above 64');
  assert.equal(ex.air_hit_last_status(handle), STATUS_HIT1_OUT_OF_RANGE);
  assert.equal(ex.air_hit_session_free(handle), STATUS_OK);
});

test('mutation fuzz through the wasm ABI never traps and stays typed', async () => {
  const loaded = await kernelPromise;
  const kernel = makeKernelHandle(loaded.exports);
  const ex = loaded.exports;
  const handle = ex.air_hit_session_new();
  assert.notEqual(handle, 0);
  const built = buildHit1(simpleSpec());
  const base = Array.from(built.words);
  const allowed = new Set([
    STATUS_OK,
    STATUS_INVALID_ARGUMENT,
    STATUS_HIT1_BAD_MAGIC,
    STATUS_HIT1_BAD_VERSION,
    STATUS_HIT1_BAD_FLAGS,
    STATUS_HIT1_BAD_LAYOUT,
    STATUS_HIT1_OUT_OF_RANGE,
    STATUS_HIT1_BAD_ROW,
    STATUS_HIT1_NON_FINITE_GEOMETRY,
  ]);
  let state = 0x1234abcd;
  const next = () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state;
  };
  for (let iter = 0; iter < 400; iter += 1) {
    const copy = base.slice();
    const mutations = 1 + (next() % 4);
    for (let m = 0; m < mutations; m += 1) {
      const idx = next() % copy.length;
      const kind = next() % 6;
      if (kind === 0) copy[idx] = 0;
      else if (kind === 1) copy[idx] = 0xffffffff;
      else if (kind === 2) copy[idx] = 0x7fc00000;
      else if (kind === 3) copy[idx] = 0x7f800000;
      else if (kind === 4) copy[idx] = next();
      else copy[idx] ^= (1 << (next() % 32));
    }
    const status = kernel.setScene(handle, Uint32Array.from(copy));
    assert.ok(allowed.has(status), `iter ${iter}: unexpected status ${status}`);
    assert.equal(ex.air_hit_last_status(handle), status, `iter ${iter}: last_status`);
    if (status === STATUS_OK) {
      const res = kernel.test(handle, 10, 10, 0);
      assert.equal(res.status, STATUS_OK);
      const all = kernel.test(handle, 10, 10, 1);
      assert.equal(all.status, STATUS_OK);
    }
  }
  assert.equal(ex.air_hit_session_free(handle), STATUS_OK);
});
