/**
 * wasm ABI contract for the `air_anim_*` namespace (M199 §6 / M203):
 * exact export surface (12 functions + memory/__data_end/__heap_base),
 * 0 imports, ABI version 1, and the session/output API surface.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';

import {
  WASM_PATH,
  loadWasmBytes,
  instantiateAnimKernel,
  AnimKernel,
  EXPECTED_FUNCTION_EXPORTS,
  encodeKey1,
  makeStringPool,
  animationEntry,
  encodeUst1Doc,
  makeStyleRow,
  makeNodeRow,
  concatRows,
  outputTables,
  decodeSampleRow,
  decodeUst1Doc,
  STATUS_OK,
  STATUS_INVALID_HANDLE,
  STATUS_SIDE_TABLES_NOT_SET,
} from './wasm.mjs';

test('wasm module shape: 12 air_anim_* exports + 3 linker exports, 0 imports', () => {
  const bytes = loadWasmBytes();
  const module = new WebAssembly.Module(bytes);
  const exports = WebAssembly.Module.exports(module);
  const imports = WebAssembly.Module.imports(module);
  assert.equal(imports.length, 0, '0 imports');
  const names = exports.map((e) => e.name).sort();
  const expected = [...EXPECTED_FUNCTION_EXPORTS, 'memory', '__data_end', '__heap_base'].sort();
  assert.deepEqual(names, expected, 'exact export surface');
  const functions = exports.filter((e) => e.kind === 'function').map((e) => e.name).sort();
  assert.deepEqual(functions, [...EXPECTED_FUNCTION_EXPORTS].sort());
  assert.equal(exports.filter((e) => e.kind === 'memory').length, 1);
  assert.ok(bytes.length > 0);
  // Provenance hash (informational; printed in test output for reviewers).
  const sha = createHash('sha256').update(bytes).digest('hex');
  assert.match(sha, /^[0-9a-f]{64}$/);
});

test('abi version, session lifecycle and output getters', async () => {
  const instance = await instantiateAnimKernel();
  const ex = instance.exports;
  assert.equal(ex.air_anim_abi_version(), 1);
  const kernel = new AnimKernel(instance);
  const handle = kernel.newSession();
  try {
    assert.equal(ex.air_anim_styles_count(handle), 0);
    assert.equal(ex.air_anim_side_tables_word_count(handle), 0);
    assert.equal(ex.air_anim_styles_ptr(handle), 0);
    assert.equal(ex.air_anim_side_tables_ptr(handle), 0);
    assert.equal(ex.air_anim_last_status(handle), 0);
  } finally {
    assert.equal(kernel.freeSession(handle), STATUS_OK);
  }
  // Reuses freed slots.
  const again = kernel.newSession();
  assert.notEqual(again, 0);
  kernel.freeSession(again);
});

test('end-to-end sample via ABI: styles_ptr/count and side_tables_ptr/word_count', async () => {
  const instance = await instantiateAnimKernel();
  const kernel = new AnimKernel(instance);
  const pool = makeStringPool();
  const doc = {
    animations: [{ entries: [animationEntry(pool, { name: 'mv', duration: 1, timing: 'linear' })] }],
    strings: pool.strings,
  };
  const keyframes = [
    { name: 'mv', frames: [
      { offset: 0, declarations: { opacity: '0', transform: 'translateX(0px)' } },
      { offset: 1, declarations: { opacity: '1', transform: 'translateX(20px)' } },
    ] },
  ];
  const handle = kernel.newSession();
  try {
    assert.equal(kernel.sample(handle, 0, concatRows([makeStyleRow({ animationsRef: 1 })]), concatRows([makeNodeRow({ nodeId: 1 })]), 1).status, STATUS_SIDE_TABLES_NOT_SET);
    assert.equal(kernel.setSideTablesDoc(handle, doc), STATUS_OK);
    assert.equal(kernel.setKeyframes(handle, encodeKey1({ keyframes })), STATUS_OK);
    const rowA = makeStyleRow({ animationsRef: 1 });
    const rowB = makeStyleRow({ opacity: 0.25, animationsRef: 1 });
    const nodeA = makeNodeRow({ nodeId: 10, styleRow: 0 });
    const nodeB = makeNodeRow({ nodeId: 11, styleRow: 1, pseudo: 2 });
    const res = kernel.sample(handle, 500, concatRows([rowA, rowB]), concatRows([nodeA, nodeB]), 1);
    assert.equal(res.status, STATUS_OK);
    assert.equal(res.rows.length, 2);
    assert.equal(instance.exports.air_anim_styles_count(handle), 2);
    assert.notEqual(instance.exports.air_anim_styles_ptr(handle), 0);
    assert.ok(res.sideWords.length > 0, 'transform override produces side tables output');
    assert.equal(instance.exports.air_anim_side_tables_word_count(handle), res.sideWords.length);
    assert.notEqual(instance.exports.air_anim_side_tables_ptr(handle), 0);
    const decoded = decodeUst1Doc(encodeUst1Doc(doc));
    const tables = outputTables(decoded, res.sideWords).tables;
    const a = decodeSampleRow(res.rows[0], tables);
    const b = decodeSampleRow(res.rows[1], tables);
    assert.ok(Math.abs(a.opacity - 0.5) < 1e-6, `opacity ${a.opacity}`);
    assert.ok(Math.abs(a.transform[4] - 10) < 1e-4, `tx ${a.transform[4]}`);
    assert.ok(Math.abs(b.opacity - 0.5) < 1e-6, `pseudo opacity ${b.opacity}`);
    assert.ok(Math.abs(b.transform[4] - 10) < 1e-4, `pseudo tx ${b.transform[4]}`);
    // Empty tree clears outputs (0 rows / 0 words) with status 0.
    const empty = kernel.sample(handle, 0, new Uint32Array(0), new Uint32Array(0), 1);
    assert.equal(empty.status, STATUS_OK);
    assert.equal(empty.rows.length, 0);
    assert.equal(empty.sideWords.length, 0);
    assert.equal(instance.exports.air_anim_styles_ptr(handle), 0);
  } finally {
    kernel.freeSession(handle);
  }
});

test('freeing a session invalidates its handle', async () => {
  const instance = await instantiateAnimKernel();
  const kernel = new AnimKernel(instance);
  const handle = kernel.newSession();
  assert.equal(kernel.freeSession(handle), STATUS_OK);
  assert.equal(instance.exports.air_anim_styles_count(handle), 0);
  assert.equal(instance.exports.air_anim_last_status(handle), STATUS_INVALID_HANDLE);
  assert.equal(instance.exports.air_anim_session_free(handle), STATUS_INVALID_HANDLE);
});
