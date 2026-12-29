// M89 round 2: the second wave of air-contracts hot-path optimizations
// must preserve the fail-closed, base-exact contract semantics exactly:
//  - style-side-tables-core: fingerprint-witness prefix verification
//    (exact key still decides every hit; corrupt/throwing earlier rows
//    still throw in scan order; external drift still resolves truthfully)
//  - style-record-v2: exact fast trim for length/enum/aspectRatio/
//    lineHeight/zIndex tokens (whitespace-padded inputs behave byte-
//    identically to the pre-round-2 trim path)
//  - style-contract: memo capacity verdict (short records still throw,
//    swapped-view records still revalidate)
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  SIDE_TABLE_KIND,
  addSideRowRuntime,
  cloneSideRow,
  createSideTables,
} from '../../src/air-contracts/style-side-tables-core.mjs';
import {
  encodeStyleRecordV2,
} from '../../src/air-contracts/style-record-v2.mjs';
import {
  STYLE_U32,
  createStyleRecord,
  readStyleF32,
  writeStyleF32,
} from '../../src/air-contracts/style-contract.mjs';

// ---- fingerprint-witness interning (style-side-tables-core) --------------

const GRADIENT_ROW = {
  kind: 1,
  angle: 45,
  stops: [
    { offset: 0, color: [1, 0, 0, 1] },
    { offset: 1, color: [0, 0, 1, 1] },
  ],
};

test('M89: witness pre-check interns identically at depth (500 rows, warm hits)', () => {
  const tables = createSideTables();
  const rows = Array.from({ length: 500 }, (_, i) => ({
    kind: 1,
    angle: i,
    stops: [{ offset: 0, color: [1, 0, 0, 1] }, { offset: 1, color: [0, 0, 1, 1] }],
  }));
  rows.forEach((r, i) => {
    assert.equal(addSideRowRuntime(tables, 'gradients', r), i + 1);
  });
  // Every prior row is a dedup hit served through the witness fast path;
  // key-permutation and -0 canonicalization still collapse to one id.
  for (let i = 0; i < 500; i += 1) {
    assert.equal(addSideRowRuntime(tables, 'gradients', rows[i]), i + 1);
  }
  const permuted = {
    stops: [
      { color: [1, 0, 0, 1], offset: -0 },
      { color: [0, 0, 1, 1], offset: 1 },
    ],
    angle: 0,
    kind: 1,
  };
  assert.equal(addSideRowRuntime(tables, 'gradients', permuted), 1, 'permuted/-0 row dedups to row 1');
  assert.equal(tables.gradients.length, 500, 'no duplicates appended');
});

test('M89: witness prefix still throws on corrupt earlier row (index hit at 2)', () => {
  const tables = createSideTables();
  const rowB = { kind: 2, angle: 90, stops: [] };
  assert.equal(addSideRowRuntime(tables, 'gradients', cloneSideRow(GRADIENT_ROW)), 1);
  assert.equal(addSideRowRuntime(tables, 'gradients', rowB), 2);
  tables.gradients[0] = { bad: () => 1 };
  assert.throws(
    () => addSideRowRuntime(tables, 'gradients', cloneSideRow(rowB)),
    TypeError,
    'corrupt prefix row must throw exactly as the base scan',
  );
});

test('M89: witness prefix still throws on throwing-getter earlier row', () => {
  const tables = createSideTables();
  const rowB = { kind: 2, angle: 90, stops: [] };
  assert.equal(addSideRowRuntime(tables, 'gradients', cloneSideRow(GRADIENT_ROW)), 1);
  assert.equal(addSideRowRuntime(tables, 'gradients', rowB), 2);
  const poison = {};
  Object.defineProperty(poison, 'kind', {
    enumerable: true,
    get() { throw new TypeError('getter boom'); },
  });
  tables.gradients[0] = poison;
  assert.throws(
    () => addSideRowRuntime(tables, 'gradients', cloneSideRow(rowB)),
    TypeError,
  );
});

test('M89: deep corrupt row still throws on the scan path', () => {
  const tables = createSideTables();
  assert.equal(addSideRowRuntime(tables, 'gradients', cloneSideRow(GRADIENT_ROW)), 1);
  assert.equal(addSideRowRuntime(tables, 'gradients', { kind: 2, angle: 90, stops: [] }), 2);
  assert.equal(addSideRowRuntime(tables, 'gradients', { kind: 3, angle: 180, stops: [] }), 3);
  tables.gradients[1] = { bad: () => 1 };
  // A brand-new row misses the index and scans: it must reach row 2's
  // corruption and throw, never silently append past it.
  assert.throws(
    () => addSideRowRuntime(tables, 'gradients', { kind: 4, angle: 270, stops: [] }),
    TypeError,
  );
});

test('M89: externally replaced earlier row resolves to the earliest id (witness path)', () => {
  const tables = createSideTables();
  const rowB = { kind: 2, angle: 90, stops: [] };
  assert.equal(addSideRowRuntime(tables, 'gradients', cloneSideRow(rowB)), 1);
  assert.equal(addSideRowRuntime(tables, 'gradients', cloneSideRow(GRADIENT_ROW)), 2);
  tables.gradients[0] = cloneSideRow(GRADIENT_ROW); // [A, A]
  assert.equal(addSideRowRuntime(tables, 'gradients', cloneSideRow(GRADIENT_ROW)), 1, 'earliest match wins');
  assert.equal(tables.gradients.length, 2, 'no new row appended');
});

test('M89: externally mutated prefix row (witness drift) still resolves truthfully', () => {
  const tables = createSideTables();
  const rowB = { kind: 2, angle: 90, stops: [] };
  assert.equal(addSideRowRuntime(tables, 'gradients', cloneSideRow(GRADIENT_ROW)), 1);
  assert.equal(addSideRowRuntime(tables, 'gradients', rowB), 2);
  // Mutate row 1 in place behind the witness's back, then intern B:
  // the drifted witness must route to the full scan and still find B.
  tables.gradients[0].angle = 123;
  assert.equal(addSideRowRuntime(tables, 'gradients', cloneSideRow(rowB)), 2, 'B still resolves after prefix drift');
  const mutated = cloneSideRow(GRADIENT_ROW);
  mutated.angle = 123;
  assert.equal(addSideRowRuntime(tables, 'gradients', mutated), 1, 'mutated content now matches row 1');
  assert.equal(
    addSideRowRuntime(tables, 'gradients', cloneSideRow(GRADIENT_ROW)),
    3,
    'original content no longer present, appended',
  );
});

test('M89: externally pushed unkeyable row still throws on next intern', () => {
  const tables = createSideTables();
  assert.equal(addSideRowRuntime(tables, 'gradients', cloneSideRow(GRADIENT_ROW)), 1);
  tables.gradients.push({ bad: () => 1 });
  assert.throws(
    () => addSideRowRuntime(tables, 'gradients', { kind: 2, angle: 90, stops: [] }),
    TypeError,
  );
});

test('M89: witness leaves no enumerable state on the container', () => {
  const tables = createSideTables();
  addSideRowRuntime(tables, 'gradients', cloneSideRow(GRADIENT_ROW));
  addSideRowRuntime(tables, 'shadows', { target: 1, layers: [] });
  assert.deepEqual(Object.keys(tables), [...SIDE_TABLE_KIND]);
});

// ---- exact fast trim (style-record-v2) -----------------------------------

test('M89: trim fast path separates exact tokens from whitespace-padded tokens', () => {
  // Exact (no edge whitespace): fast path returns the string unchanged.
  assert.deepEqual(
    [...encodeStyleRecordV2({ display: 'flex', width: 'auto' })],
    [...encodeStyleRecordV2({ display: ' flex ', width: ' auto ' })],
    'whitespace-padded enum/length tokens encode identically',
  );
  // Padded unit tokens inside { value, unit } objects.
  assert.deepEqual(
    [...encodeStyleRecordV2({ width: { value: 10, unit: ' px ' } })],
    [...encodeStyleRecordV2({ width: { value: 10, unit: 'px' } })],
  );
  // Tab/newline (LineTerminator, which trim strips) must reach trim.
  assert.deepEqual(
    [...encodeStyleRecordV2({ display: '\tflex\n' })],
    [...encodeStyleRecordV2({ display: 'flex' })],
  );
  // U+FEFF (ZWNBSP, also stripped by trim) at either edge.
  assert.deepEqual(
    [...encodeStyleRecordV2({ display: '\uFEFFflex\uFEFF' })],
    [...encodeStyleRecordV2({ display: 'flex' })],
  );
  // Whitespace-only enum trims to '' -> unset (word stays 0).
  assert.equal(encodeStyleRecordV2({ display: '   ' })[1], 0);
  // Whitespace-only length string is not auto/none -> TypeError, as base.
  assert.throws(() => encodeStyleRecordV2({ width: '   ' }), TypeError);
});

test('M89: trim fast path preserves rejection of padded unknown tokens', () => {
  assert.throws(() => encodeStyleRecordV2({ display: ' bogus ' }), RangeError);
  assert.throws(() => encodeStyleRecordV2({ width: { value: 1, unit: ' bogus ' } }), RangeError);
  // Interior whitespace is not an edge case: 'in line' was never a keyword.
  assert.throws(() => encodeStyleRecordV2({ display: 'in line' }), RangeError);
});

test('M89: trim fast path covers aspectRatio, lineHeight and zIndex slots', () => {
  assert.deepEqual(
    [...encodeStyleRecordV2({ aspectRatio: ' auto ' })],
    [...encodeStyleRecordV2({ aspectRatio: 'auto' })],
  );
  assert.deepEqual(
    [...encodeStyleRecordV2({ lineHeight: ' normal ' })],
    [...encodeStyleRecordV2({ lineHeight: 'normal' })],
  );
  assert.deepEqual(
    [...encodeStyleRecordV2({ lineHeight: ' 1.5 ' })],
    [...encodeStyleRecordV2({ lineHeight: '1.5' })],
  );
  assert.deepEqual(
    [...encodeStyleRecordV2({ lineHeight: ' 24px ' })],
    [...encodeStyleRecordV2({ lineHeight: { value: 24, unit: 'px' } })],
  );
  assert.deepEqual(
    [...encodeStyleRecordV2({ lineHeight: { value: 24, unit: ' px ' } })],
    [...encodeStyleRecordV2({ lineHeight: { value: 24, unit: 'px' } })],
  );
  assert.deepEqual(
    [...encodeStyleRecordV2({ zIndex: ' auto ' })],
    [...encodeStyleRecordV2({ zIndex: 'auto' })],
  );
});

// ---- memo capacity verdict (style-contract) ------------------------------

test('M89: memo capacity fast path still rejects short records', () => {
  const short = new ArrayBuffer(40); // 10 words: half a StyleRecord
  const fake = {
    buffer: short,
    f32: new Float32Array(short),
    u32: new Uint32Array(short),
    i32: new Int32Array(short),
  };
  // Prime the memo through the full path (which records a false
  // verdict), then read again: the verdict must not let it through.
  assert.throws(() => readStyleF32(fake, 0), /too short/);
  assert.throws(() => readStyleF32(fake, 0), /too short/);
  // The write path shares the same verdict: it must throw too.
  assert.throws(() => writeStyleF32(fake, 0, 1), /too short/);
});

test('M89: memo capacity fast path serves full-length records', () => {
  const rec = createStyleRecord();
  writeStyleF32(rec, STYLE_U32.FONT_SIZE, 42);
  assert.equal(readStyleF32(rec, STYLE_U32.FONT_SIZE), 42);
  // Offset-mismatched view swap still misses the memo and revalidates.
  const pool = new ArrayBuffer(640);
  rec.u32 = new Uint32Array(pool, 320, 80);
  assert.throws(() => readStyleF32(rec, 0), /StyleRecord must be/);
});

test('M89: memo capacity verdict does not leak across distinct records', () => {
  const good = createStyleRecord();
  const shortBuf = new ArrayBuffer(40);
  const bad = {
    buffer: shortBuf,
    f32: new Float32Array(shortBuf),
    u32: new Uint32Array(shortBuf),
    i32: new Int32Array(shortBuf),
  };
  assert.equal(readStyleF32(good, STYLE_U32.FONT_SIZE), 16);
  assert.throws(() => readStyleF32(bad, 0), /too short/);
  assert.equal(readStyleF32(good, STYLE_U32.FONT_SIZE), 16, 'good record unaffected by bad one');
});
