import test from 'node:test';
import assert from 'node:assert/strict';

import { APPLY_STATE_PATCH, PATCH_VALUE_TYPES } from '../../src/ir/slots.mjs';
import {
  collectEntriesFromOps,
  collectStatePatchEntries,
} from '../../src/ir-loader/patch-codec.mjs';

const P = PATCH_VALUE_TYPES;
const shape = (entries) => entries.map((e) => [e.byteOffset, e.valueTypeCode, e.value]);

test('fresh-r2: ops-position entry object with valueType treats numeric type as value type (u8=5 collision)', () => {
  // PATCH_VALUE_TYPES.U8 (5) collides with the SET_VISIBLE opcode (5). An
  // entry-shaped object carrying an explicit valueType must collect as a u8
  // patch entry in ops position, exactly as it does in patch-entry position.
  const viaOps = collectEntriesFromOps([{ byteOffset: 1, valueType: 'u8', type: 5, value: 9 }]);
  assert.deepEqual(shape(viaOps), [[1, P.U8, 9]]);
  const viaOpsCode = collectEntriesFromOps([{ byteOffset: 1, valueTypeCode: 5, type: 5, value: 9 }]);
  assert.deepEqual(shape(viaOpsCode), [[1, P.U8, 9]]);
  const viaPatches = collectStatePatchEntries({ patches: [{ byteOffset: 1, valueType: 'u8', type: 5, value: 9 }] });
  assert.deepEqual(shape(viaOps), shape(viaPatches), 'identical entry objects must decode identically by position');

  // Bare numeric `type` without any value-type field still resolves as an
  // opcode: type=5 keeps the runtime SET_VISIBLE reading and is rejected as
  // a patch-table value type instead of silently becoming a u8 entry.
  assert.throws(() => collectEntriesFromOps([{ byteOffset: 1, type: 5, value: 9 }]), /SET_VISIBLE/);
  // A string `type` is not an opcode number either; it stays rejected.
  assert.throws(() => collectEntriesFromOps([{ byteOffset: 1, type: 'u8', value: 9 }]), /unknown slot opcode/);
});

test('fresh-r2: APPLY_STATE_PATCH object base aliases byteOffsetInPool/offset are honored, not dropped', () => {
  // The object form accepts the same base aliases as the runtime operand
  // extractor; silently ignoring them would collect entries at wrong-pool
  // offsets (base 0) instead of the intended pool base.
  const byPoolOffset = collectEntriesFromOps([{ op: APPLY_STATE_PATCH, byteOffsetInPool: 16, patches: [[4, 'u32', 7]] }]);
  assert.deepEqual(shape(byPoolOffset), [[20, P.U32, 7]]);
  const byOffset = collectEntriesFromOps([{ op: APPLY_STATE_PATCH, offset: 16, patches: [[4, 'u32', 7]] }]);
  assert.deepEqual(shape(byOffset), [[20, P.U32, 7]]);
  // Precedence mirrors the runtime extractor: instanceByteOffset, then
  // baseByteOffset, then byteOffsetInPool, then offset.
  const precedence = collectEntriesFromOps([{ op: APPLY_STATE_PATCH, instanceByteOffset: 32, byteOffsetInPool: 16, offset: 8, patches: [[4, 'u32', 7]] }]);
  assert.deepEqual(shape(precedence), [[36, P.U32, 7]]);
  const poolOverOffset = collectEntriesFromOps([{ op: APPLY_STATE_PATCH, byteOffsetInPool: 16, offset: 8, patches: [[4, 'u32', 7]] }]);
  assert.deepEqual(shape(poolOverOffset), [[20, P.U32, 7]]);

  // Aliased bases get the same validation as the primary fields: fractional /
  // negative bases are rejected, and rebased entries are alignment re-checked.
  assert.throws(() => collectEntriesFromOps([{ op: APPLY_STATE_PATCH, byteOffsetInPool: -16, patches: [[4, 'u32', 7]] }]), /basePoolOffset/);
  assert.throws(() => collectEntriesFromOps([{ op: APPLY_STATE_PATCH, offset: 1.5, patches: [[4, 'u32', 7]] }]), /basePoolOffset/);
  assert.throws(() => collectEntriesFromOps([{ op: APPLY_STATE_PATCH, offset: 2, patches: [[0, 'f32', 1.5]] }]), /aligned/);
});
