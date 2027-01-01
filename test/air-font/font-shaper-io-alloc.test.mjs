/**
 * M741 SHAPERIO allocation regression test for src/air-font/font-shaper.mjs.
 *
 * Covers two hot-path allocation cuts that must stay behavior-compatible:
 *  1. getAdvances all-cached fast path writes the cached f32 bits straight
 *     into the returned array (no intermediate scratch Float32Array, no second
 *     copy) and never touches the wasm input buffer; the returned array is
 *     always a fresh, unshared buffer when the caller supplies no `out`.
 *  2. _resolveFace reuses the composite resolve-key string while consecutive
 *     face descriptors carry identical values, and still re-resolves when a
 *     descriptor field mutates.
 * Values are checked bit-for-bit against a pristine direct fs_* wasm oracle.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {
  createFontShaper,
  FONT_SHAPER_ERROR,
} from '../../src/air-font/font-shaper.mjs';
import { buildMinimalTtf } from './fixture.mjs';

const WASM_URL = new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url);
const WASM_PRESENT = fs.existsSync(WASM_URL);
const WASM_BYTES = WASM_PRESENT ? new Uint8Array(fs.readFileSync(WASM_URL)) : null;

function freshExports() {
  return new WebAssembly.Instance(new WebAssembly.Module(WASM_BYTES), {}).exports;
}

function setup() {
  const fontBytes = buildMinimalTtf({ unitsPerEm: 1000, includeKern: true });
  const sizePx = 20;
  const shaper = createFontShaper({ wasmBytes: WASM_BYTES });
  const face = shaper.openFace(fontBytes, { family: 'M741', fontSizePx: sizePx });
  const oracle = freshExports();
  oracle.fs_input_ensure_capacity(fontBytes.byteLength >>> 0);
  new Uint8Array(oracle.memory.buffer, oracle.fs_input_ptr() >>> 0, fontBytes.byteLength).set(fontBytes);
  assert.equal(oracle.fs_parse_face(0, sizePx), 0, 'oracle parses fixture face');
  return { shaper, face, sizePx, oracle, fontBytes };
}

test('M741 getAdvances all-cached path: bit-identical, fresh unshared arrays, caller out filled in place', (t) => {
  if (!WASM_PRESENT) { t.skip('committed audit_core.wasm not present'); return; }
  const { shaper, face, oracle } = setup();
  const text = 'AV中😀ToWaRd';

  // First call populates the per-face advance cache (partial/uncached path).
  const first = shaper.getAdvances(face, text);
  const cps = [];
  for (const ch of text) cps.push(ch.codePointAt(0));
  assert.equal(first.length, cps.length);
  for (let i = 0; i < cps.length; i += 1) {
    assert.equal(first[i], oracle.fs_advance_of(cps[i] >>> 0), `first[${i}] matches oracle`);
  }

  // Second call is the all-cached path: identical bits, distinct buffer. The
  // uncached fill above staged code points, so inputOwner records 'cps';
  // the all-cached call must leave that owner untouched (no restaging).
  const ownerBefore = shaper._shared.inputOwner;
  assert.equal(ownerBefore, 'cps', 'uncached fill staged code points into wasm input');
  const second = shaper.getAdvances(face, text);
  assert.notEqual(second, first, 'all-cached batch returns a fresh array');
  assert.notEqual(second.buffer, first.buffer, 'all-cached batch never aliases a shared scratch buffer');
  assert.deepEqual(Array.from(second), Array.from(first), 'all-cached bits equal uncached fill bits');
  assert.equal(shaper._shared.inputOwner, ownerBefore, 'all-cached batch leaves wasm input owner untouched');
  const third = shaper.getAdvances(face, text);
  assert.notEqual(third.buffer, second.buffer, 'each call allocates its own result');
  assert.equal(shaper._shared.inputOwner, ownerBefore, 'all-cached batch leaves wasm input owner untouched');

  // Caller-provided out array is filled in place and returned as-is.
  const out = new Float32Array(cps.length + 3);
  const returned = shaper.getAdvances(face, text, out);
  assert.equal(returned, out, 'out array is returned unchanged');
  for (let i = 0; i < cps.length; i += 1) assert.equal(out[i], first[i], `out[${i}] filled`);
  assert.equal(out[cps.length], 0, 'trailing out elements untouched');

  // A new code point after the cached batches still reads the resident face correctly (mixed hit/miss path).
  const fresh = shaper.getAdvances(face, 'V中A');
  assert.equal(fresh[0], oracle.fs_advance_of(0x56), 'mixed batch V matches oracle');
  assert.equal(fresh[1], oracle.fs_advance_of(0x4e2d), 'mixed batch CJK matches oracle');
  assert.equal(fresh[2], oracle.fs_advance_of(0x41), 'mixed batch A matches oracle');

  // Cached single-code-point getAdvance agrees with the batch values.
  for (let i = 0; i < cps.length; i += 1) {
    assert.equal(shaper.getAdvance(face, cps[i]), first[i], `getAdvance[${i}] agrees with batch`);
  }
});

test('M741 getAdvances all-cached path keeps validation: short out throws and empty batch is empty', (t) => {
  if (!WASM_PRESENT) { t.skip('committed audit_core.wasm not present'); return; }
  const { shaper, face } = setup();
  shaper.getAdvances(face, 'AV'); // warm cache

  assert.throws(
    () => shaper.getAdvances(face, 'AV', new Float32Array(1)),
    (err) => err instanceof Error && err.code === FONT_SHAPER_ERROR.INVALID_CODE_POINT,
    'short caller out on the all-cached path fails with INVALID_CODE_POINT',
  );
  const empty = shaper.getAdvances(face, '');
  assert.ok(empty instanceof Float32Array);
  assert.equal(empty.length, 0);
});

test('M741 _resolveFace memo: repeated equal descriptors hit the same resolution and mutated bags re-resolve', (t) => {
  if (!WASM_PRESENT) { t.skip('committed audit_core.wasm not present'); return; }
  const { shaper, face, oracle } = setup();
  const cp = 0x41;

  for (let i = 0; i < 3; i += 1) {
    const bag = { family: 'M741', sizePx: 20 };
    assert.equal(shaper.getAdvance(bag, cp), oracle.fs_advance_of(cp >>> 0), `bag call ${i} matches oracle`);
  }
  // Same descriptor object, mutated in place: memo must not serve stale resolution.
  const bag = { family: 'M741', sizePx: 20, weight: 400 };
  const at20 = shaper.getAdvance(bag, cp);
  bag.sizePx = 40;
  const at40 = shaper.getAdvance(bag, cp);
  assert.equal(at40, oracle.fs_advance_of(cp >>> 0) * 2, 'mutated sizePx re-resolves at the new size');
  assert.ok(Math.abs(at40 - at20 * 2) < 1e-3, '40px advance is 2x the 20px advance');

  // Weight switch on the same bag re-resolves back to the same face (only one face registered).
  bag.sizePx = 20;
  bag.weight = 'bold';
  assert.equal(shaper.getAdvance(bag, cp), at20, 'weight change still resolves the single registered face');

  // Handle-target resolution is unaffected by the descriptor memo.
  assert.equal(shaper.getAdvance(face, cp), at20, 'handle target matches descriptor target');
});
