import test from 'node:test';
import assert from 'node:assert/strict';

import { APPLY_STATE_PATCH, PATCH_VALUE_TYPES } from '../../src/ir/slots.mjs';
import {
  collectEntriesFromOps,
  collectEntriesFromPatchTable,
  collectStatePatchEntries,
} from '../../src/ir-loader/patch-codec.mjs';

const P = PATCH_VALUE_TYPES;
const shape = (entries) => entries.map((e) => [e.byteOffset, e.valueTypeCode, e.value]);

test('fresh-r3 P2-1 residual: bare type=APPLY_STATE_PATCH hybrid (entry + table) is rejected, never silently dropped', () => {
  // Probe from the round-1 review: this hybrid used to collect only the u8
  // entry and silently ignore `patches`, while applySlotOps (which reads bare
  // `type` as an opcode) would apply the table. The codec must fail closed.
  const hybrid = { type: APPLY_STATE_PATCH, valueType: 'u8', byteOffset: 1, value: 9, patches: [[0, 'f32', 1.5]] };
  assert.throws(() => collectEntriesFromOps([hybrid]), /ambiguous patch object.*patch table/);
  // Same hybrid in patch-entry position rejects identically (position parity).
  assert.throws(() => collectEntriesFromPatchTable([hybrid]), /ambiguous patch object.*patch table/);
  assert.throws(() => collectStatePatchEntries({ patches: [hybrid] }), /ambiguous patch object/);
  // Every table alias spelling is guarded, and a lone `value` (no valueType)
  // alongside a table is still the ambiguous hybrid for a bare-type op.
  for (const alias of ['patchTable', 'table', 'patch']) {
    assert.throws(
      () => collectEntriesFromOps([{ type: APPLY_STATE_PATCH, valueType: 'u8', byteOffset: 1, value: 9, [alias]: [[0, 'f32', 1.5]] }]),
      /ambiguous patch object/,
      `table alias ${alias} must be rejected`,
    );
  }
  assert.throws(
    () => collectEntriesFromOps([{ type: APPLY_STATE_PATCH, value: 9, patches: [[0, 'f32', 1.5]] }]),
    /ambiguous patch object/,
  );
  // A base alias on the hybrid does not rescue it (byteOffsetInPool is the
  // entry offset to normalizeEntryObject and an APPLY base to templates).
  assert.throws(
    () => collectEntriesFromOps([{ type: APPLY_STATE_PATCH, valueType: 'u8', byteOffset: 1, value: 9, byteOffsetInPool: 16, patches: [[0, 'f32', 1.5]] }]),
    /ambiguous patch object/,
  );
  // Unambiguous neighbors keep working: bare type=APPLY with only a table
  // applies it (with base rebase), and a table-less entry object whose type
  // numerically equals APPLY_STATE_PATCH still parses as a plain entry.
  assert.deepEqual(shape(collectEntriesFromOps([{ type: APPLY_STATE_PATCH, patches: [[0, 'f32', 1.5]] }])), [[0, P.F32, 1.5]]);
  assert.deepEqual(shape(collectEntriesFromOps([{ type: APPLY_STATE_PATCH, instanceByteOffset: 16, patches: [[0, 'f32', 1.5]] }])), [[16, P.F32, 1.5]]);
  assert.deepEqual(shape(collectEntriesFromOps([{ type: APPLY_STATE_PATCH, valueType: 'u16', byteOffset: 2, value: 5 }])), [[2, P.U16, 5]]);
  // Explicit op:APPLY_STATE_PATCH is unambiguous (applySlotOps agrees the
  // table wins; extra entry fields are ignored there too), so it still applies.
  assert.deepEqual(
    shape(collectEntriesFromOps([{ op: APPLY_STATE_PATCH, valueType: 'u8', byteOffset: 1, value: 9, patches: [[0, 'f32', 1.5]] }])),
    [[0, P.F32, 1.5]],
  );
});

test('fresh-r3 P2-1 symmetric: bare SET_* numeric type conflicting with explicit valueType is rejected in ops position', () => {
  // slots.mjs reads bare numeric `type` 1/2/3 as SET_F32/SET_U32/SET_I32
  // opcodes in ops position, while the entry reading would use the explicit
  // valueType. A contradicting pair would write different types per reader;
  // the ops-position codec rejects it. (Patch-entry position keeps the
  // documented entry precedence — explicit valueType wins over `type` —
  // pinned by fresh-patch-codec-invariants.test.mjs; there is no opcode
  // reading in that position to diverge from.)
  const conflict = { type: 1, valueType: 'u32', byteOffset: 0, value: 7 };
  assert.throws(() => collectEntriesFromOps([conflict]), /ambiguous patch object.*SET_\*/);
  // Same object via the .ops shape of collectStatePatchEntries also rejects.
  assert.throws(() => collectStatePatchEntries({ ops: [conflict] }), /ambiguous patch object.*SET_\*/);
  assert.throws(() => collectEntriesFromOps([{ type: 2, valueType: 'f32', byteOffset: 0, value: 1.5 }]), /ambiguous patch object/);
  assert.throws(() => collectEntriesFromOps([{ type: 3, valueTypeCode: P.F32, byteOffset: 0, value: 1.5 }]), /ambiguous patch object/);
  // And the entry-position precedence still holds for non-conflicting use:
  assert.deepEqual(shape(collectEntriesFromPatchTable([{ byteOffset: 0, valueType: 'u16', type: 2, value: 5 }])), [[0, P.U16, 5]]);
  // Agreeing numerics (opcode code == value-type code) stay unambiguous and
  // collect identically to the bare-opcode form.
  assert.deepEqual(shape(collectEntriesFromOps([{ type: 1, valueType: 'f32', byteOffset: 0, value: 1.5 }])), [[0, P.F32, 1.5]]);
  assert.deepEqual(shape(collectEntriesFromOps([{ type: 2, valueType: 'u32', byteOffset: 0, value: 7 }])), [[0, P.U32, 7]]);
  assert.deepEqual(shape(collectEntriesFromOps([{ type: 3, valueType: 'i32', byteOffset: 0, value: -1 }])), [[0, P.I32, -1]]);
  // Bare numeric type without any value-type field keeps the opcode reading.
  assert.deepEqual(shape(collectEntriesFromOps([{ type: 1, byteOffset: 0, value: 1.5 }])), [[0, P.F32, 1.5]]);
  // The round-1 fix is preserved: type=5 (SET_VISIBLE) with explicit u8
  // valueType still collects as a u8 entry, not a SET_VISIBLE rejection.
  assert.deepEqual(shape(collectEntriesFromOps([{ type: 5, valueType: 'u8', byteOffset: 1, value: 9 }])), [[1, P.U8, 9]]);
  // Explicit op/opcode stays an opcode regardless of valueType (applySlotOps
  // parity): op=SET_F32 with a stray valueType writes f32, no ambiguity.
  assert.deepEqual(shape(collectEntriesFromOps([{ op: 1, valueType: 'u32', byteOffset: 0, value: 7 }])), [[0, P.F32, 7]]);
});

test('fresh-r3 P2-2 note: builder alias bases (byteOffsetInPool/offset) rebase collected entries to absolute offsets', () => {
  // The codec mirrors extractApplyStatePatchOperand's base precedence.
  // applySlotOps/delta-probe honor only instanceByteOffset/baseByteOffset, so
  // these aliases are builder-only: collected entries carry absolute offsets
  // into SEC_STATE_PATCH_OPS and runtime readers never re-read the input.
  // Pin the builder contract (precedence + validation) here; aligning the
  // runtime readers is out of scope and tracked by the round-1 finding.
  assert.deepEqual(
    shape(collectEntriesFromOps([{ op: APPLY_STATE_PATCH, byteOffsetInPool: 16, patches: [[4, 'u32', 7]] }])),
    [[20, P.U32, 7]],
  );
  assert.deepEqual(
    shape(collectEntriesFromOps([{ op: APPLY_STATE_PATCH, offset: 16, patches: [[4, 'u32', 7]] }])),
    [[20, P.U32, 7]],
  );
  // Precedence: instanceByteOffset > baseByteOffset > byteOffsetInPool > offset.
  assert.deepEqual(
    shape(collectEntriesFromOps([{ op: APPLY_STATE_PATCH, instanceByteOffset: 32, baseByteOffset: 8, byteOffsetInPool: 16, offset: 4, patches: [[4, 'u32', 7]] }])),
    [[36, P.U32, 7]],
  );
  assert.deepEqual(
    shape(collectEntriesFromOps([{ op: APPLY_STATE_PATCH, baseByteOffset: 8, byteOffsetInPool: 16, offset: 4, patches: [[4, 'u32', 7]] }])),
    [[12, P.U32, 7]],
  );
  // Aliased bases get the same validation as the primary fields, including
  // post-rebase alignment re-checks.
  assert.throws(() => collectEntriesFromOps([{ op: APPLY_STATE_PATCH, byteOffsetInPool: '16', patches: [[4, 'u32', 7]] }]), /basePoolOffset/);
  assert.throws(() => collectEntriesFromOps([{ op: APPLY_STATE_PATCH, offset: 2, patches: [[0, 'f32', 1.5]] }]), /aligned/);
});
