// M175: layout kernel input staging is backed by the shared audit-arena
// thread-local singleton Layout slot (64-byte aligned capacity, pointers are
// the slot base, 64 MiB arena cap fail-closed with a null pointer, no silent
// clamp). Direct wasm export tests with a fresh instance per test.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const WASM_PATH = path.join(TEST_DIR, '..', '..', 'crates', 'audit-layout-kernel', 'dist', 'audit_layout_kernel.wasm');
const ARENA_MAX_BYTES = 64 * 1024 * 1024;
const SLOT_ALIGN = 64;

async function instantiateKernel() {
  const { instance } = await WebAssembly.instantiate(readFileSync(WASM_PATH), {});
  return instance.exports;
}

test('M175 input staging reports 64-byte aligned slot capacity and grows without shrinking', async () => {
  const api = await instantiateKernel();
  assert.equal(api.air_layout_input_capacity() >>> 0, 0);

  const p1 = api.air_layout_input_ensure_capacity(37) >>> 0;
  assert.notEqual(p1, 0);
  assert.equal(p1 % SLOT_ALIGN, 0);
  assert.equal(api.air_layout_input_capacity() >>> 0, 64);
  assert.equal(api.air_layout_input_ptr() >>> 0, p1);

  // Requests under the current capacity reuse the slot without reallocating.
  assert.equal(api.air_layout_input_ensure_capacity(64) >>> 0, p1);
  assert.equal(api.air_layout_input_capacity() >>> 0, 64);

  // The next byte over the boundary rounds capacity up to 128.
  const p2 = api.air_layout_input_ensure_capacity(65) >>> 0;
  assert.notEqual(p2, 0);
  assert.equal(p2 % SLOT_ALIGN, 0);
  assert.equal(api.air_layout_input_capacity() >>> 0, 128);
  assert.equal(api.air_layout_input_ptr() >>> 0, p2);

  // Smaller re-stage keeps capacity and slot base.
  const p3 = api.air_layout_input_ensure_capacity(16) >>> 0;
  assert.equal(p3, p2);
  assert.equal(api.air_layout_input_capacity() >>> 0, 128);
});

test('M175 input staging fails closed above the 64 MiB arena cap without clamping', async () => {
  const api = await instantiateKernel();
  const staged = api.air_layout_input_ensure_capacity(256) >>> 0;
  assert.notEqual(staged, 0);
  const capacityBefore = api.air_layout_input_capacity() >>> 0;
  assert.equal(capacityBefore, 256);

  // 64 MiB + 1 and u32::MAX must return the null pointer, leaving the slot
  // capacity and base untouched (the old implementation silently clamped).
  assert.equal(api.air_layout_input_ensure_capacity(ARENA_MAX_BYTES + 1) >>> 0, 0);
  assert.equal(api.air_layout_input_capacity() >>> 0, capacityBefore);
  assert.equal(api.air_layout_input_ptr() >>> 0, staged);

  assert.equal(api.air_layout_input_ensure_capacity(0xffffffff) >>> 0, 0);
  assert.equal(api.air_layout_input_capacity() >>> 0, capacityBefore);
  assert.equal(api.air_layout_input_ptr() >>> 0, staged);

  // Still usable after rejected over-cap requests.
  const grown = api.air_layout_input_ensure_capacity(257) >>> 0;
  assert.notEqual(grown, 0);
  assert.equal(grown % SLOT_ALIGN, 0);
  assert.equal(api.air_layout_input_capacity() >>> 0, 320);
  assert.equal(api.air_layout_input_ptr() >>> 0, grown);
});

test('M175 input staging accepts the exact 64 MiB slot cap and rejects one byte more', async () => {
  const api = await instantiateKernel();
  const staged = api.air_layout_input_ensure_capacity(ARENA_MAX_BYTES) >>> 0;
  assert.notEqual(staged, 0);
  assert.equal(staged % SLOT_ALIGN, 0);
  assert.equal(api.air_layout_input_capacity() >>> 0, ARENA_MAX_BYTES);
  assert.equal(api.air_layout_input_ptr() >>> 0, staged);

  assert.equal(api.air_layout_input_ensure_capacity(ARENA_MAX_BYTES + 1) >>> 0, 0);
  assert.equal(api.air_layout_input_capacity() >>> 0, ARENA_MAX_BYTES);
  assert.equal(api.air_layout_input_ptr() >>> 0, staged);
});
