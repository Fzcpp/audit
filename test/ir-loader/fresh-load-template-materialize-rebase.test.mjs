import test from 'node:test';
import assert from 'node:assert/strict';
import { APPLY_STATE_PATCH, SET_F32, SET_U32, applySlotOps } from '../../src/ir/slots.mjs';
import { materializeStateOps } from '../../src/ir-loader/load-template.mjs';

// Regression tests for the generic (non-descriptor) rebase path of
// materializeStateOps in load-template.mjs. The descriptor-produced states
// take the `entries` fast path; plain { ops } objects flow through the map
// branch, which historically coerced missing/invalid offsets to 0, dropped
// the patch table of malformed APPLY_STATE_PATCH tuples, and accepted
// negative / NaN / Infinity / unsafe rebased offsets that applySlotOps
// must reject as RangeError instead of a silent miswrite.

test('object APPLY_STATE_PATCH with only baseByteOffset rebases onto that base', () => {
  const table = [[0, 'f32', 1.5]];
  const out = materializeStateOps({ ops: [{ op: APPLY_STATE_PATCH, baseByteOffset: 8, patches: table }] }, 32);
  assert.equal(out[0].instanceByteOffset, 40);
  assert.equal(out[0].baseByteOffset, 40);
  assert.equal(out[0].patches, table);
});

test('object APPLY_STATE_PATCH with neither base field rebases onto 0', () => {
  const table = [[4, 'f32', 2.5]];
  const out = materializeStateOps({ ops: [{ op: APPLY_STATE_PATCH, patches: table }] }, 16);
  assert.equal(out[0].instanceByteOffset, 16);
  assert.equal(out[0].baseByteOffset, 16);
  assert.equal(out[0].patches, table);
});

test('tuple APPLY_STATE_PATCH without a patch table is rejected, not silently dropped', () => {
  assert.throws(
    () => materializeStateOps({ ops: [[APPLY_STATE_PATCH, 8]] }, 32),
    /requires a patch table/i,
  );
  assert.throws(
    () => materializeStateOps({ ops: [[APPLY_STATE_PATCH, 8, null]] }, 32),
    /requires a patch table/i,
  );
});

test('tuple APPLY_STATE_PATCH [op, table] and [op, base, table] both rebase', () => {
  const table = [[0, 'u32', 7]];
  const a = materializeStateOps({ ops: [[APPLY_STATE_PATCH, table]] }, 20);
  assert.equal(a[0][1], 20);
  assert.equal(a[0][2], table);
  const b = materializeStateOps({ ops: [[APPLY_STATE_PATCH, 4, table]] }, 20);
  assert.equal(b[0][1], 24);
  assert.equal(b[0][2], table);
  const c = materializeStateOps({ ops: [[APPLY_STATE_PATCH, undefined, table]] }, 20);
  assert.equal(c[0][1], 20, 'missing base in 3-tuples form means 0, matching applySlotOps');
});

test('invalid existing offsets are rejected instead of coerced to base 0', () => {
  for (const bad of [-4, Number.NaN, Infinity, null]) {
    assert.throws(
      () => materializeStateOps({ ops: [[APPLY_STATE_PATCH, bad, [[0, 'f32', 1]]]] }, 32),
      /non-negative finite/i,
      `tuple base ${String(bad)}`,
    );
    assert.throws(
      () => materializeStateOps({ ops: [{ op: APPLY_STATE_PATCH, baseByteOffset: bad, patches: [[0, 'f32', 1]] }] }, 32),
      /non-negative finite/i,
      `object base ${String(bad)}`,
    );
    assert.throws(
      () => materializeStateOps({ ops: [[SET_F32, bad, 1]] }, 32),
      /non-negative finite/i,
      `tuple SET_F32 offset ${String(bad)}`,
    );
    assert.throws(
      () => materializeStateOps({ ops: [{ op: SET_U32, byteOffset: bad, value: 1 }] }, 32),
      /non-negative finite/i,
      `object SET_U32 offset ${String(bad)}`,
    );
  }
  // String offsets: the tuple path must not coerce '8' to 8 via '+'.
  assert.throws(() => materializeStateOps({ ops: [[SET_F32, '8', 1]] }, 32), /non-negative finite/i);
  assert.throws(() => materializeStateOps({ ops: [{ op: SET_U32, byteOffset: '8', value: 1 }] }, 32), /non-negative finite/i);
});

test('rebased offset must stay a safe integer', () => {
  assert.throws(
    () => materializeStateOps({ ops: [[SET_F32, 4, 1]] }, Number.MAX_SAFE_INTEGER),
    /safe integer/i,
  );
  assert.throws(
    () => materializeStateOps({ ops: [{ op: APPLY_STATE_PATCH, instanceByteOffset: 4, patches: [] }] }, Number.MAX_SAFE_INTEGER),
    /safe integer/i,
  );
});

test('generic rebase does not mutate the input ops', () => {
  const src = [
    { op: SET_F32, byteOffset: 4, value: 1.25 },
    [SET_U32, 8, 9],
    { op: APPLY_STATE_PATCH, baseByteOffset: 8, patches: [[0, 'f32', 3]] },
  ];
  const snapshot = JSON.stringify(src);
  const out = materializeStateOps({ ops: src }, 32);
  assert.equal(JSON.stringify(src), snapshot, 'input ops untouched');
  assert.equal(out[0].byteOffset, 36);
  assert.equal(out[1][1], 40);
  assert.equal(out[2].instanceByteOffset, 40);
  assert.notEqual(out[0], src[0]);
});

test('rebased generic ops apply at the shifted positions end to end', () => {
  const f32 = new Float32Array(16).fill(-1);
  const u32 = new Uint32Array(16).fill(0);
  const dirty = [];
  const ops = materializeStateOps({
    ops: [
      { op: SET_F32, byteOffset: 4, value: 9.5 },
      { op: APPLY_STATE_PATCH, baseByteOffset: 8, patches: [[0, 'u32', 77]] },
    ],
  }, 32);
  applySlotOps({ f32, u32 }, ops, dirty);
  assert.equal(f32[(32 + 4) / 4], 9.5);
  assert.equal(u32[(32 + 8) / 4], 77);
  assert.deepEqual(
    dirty.map((r) => [r.start, r.end]).sort((x, y) => x[0] - y[0]),
    [[36, 40], [40, 44]],
  );
});

test('ops without a numeric offset pass through untouched (index forms stay valid)', () => {
  const op = { op: SET_F32, index: 3, value: 2 };
  const out = materializeStateOps({ ops: [op] }, 32);
  assert.deepEqual(out[0], { op: SET_F32, index: 3, value: 2 });
  const f32 = new Float32Array(16);
  applySlotOps({ f32 }, out, []);
  assert.equal(f32[3], 2, 'index-based op still resolves from element 0, as before');
});
