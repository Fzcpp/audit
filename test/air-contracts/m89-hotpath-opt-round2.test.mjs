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

// ---- review r1 rework: NaN canonicalization + single-read capture ---------

function nanWithBits(hi, lo) {
  const buf = new ArrayBuffer(8);
  const dv = new DataView(buf);
  dv.setUint32(0, lo, true);
  dv.setUint32(4, hi, true);
  return dv.getFloat64(0, true);
}

test('M89r2: NaN payload bits do not split interning identity (review P2-1)', () => {
  const nanP1 = nanWithBits(0x7ff80001, 0);
  const nanP2 = nanWithBits(0x7ff80002, 0);
  const nanNeg = nanWithBits(0xfff80001, 0);
  assert.ok(Number.isNaN(nanP1) && Number.isNaN(nanP2) && Number.isNaN(nanNeg));
  // Stored P1, candidate P2: base key renders both as #NaN -> one id.
  const t1 = createSideTables();
  assert.equal(addSideRowRuntime(t1, 'gradients', { kind: 1, angle: nanP1 }), 1);
  assert.equal(addSideRowRuntime(t1, 'gradients', { kind: 1, angle: nanP2 }), 1);
  assert.equal(t1.gradients.length, 1, 'no duplicate row appended');
  assert.ok(Number.isNaN(t1.gradients[0].angle), 'stored clone keeps a NaN angle');
  // Symmetric: stored P2, candidate P1.
  const t2 = createSideTables();
  assert.equal(addSideRowRuntime(t2, 'gradients', { kind: 1, angle: nanP2 }), 1);
  assert.equal(addSideRowRuntime(t2, 'gradients', { kind: 1, angle: nanP1 }), 1);
  assert.equal(t2.gradients.length, 1);
  // Negative NaN vs positive NaN also canonicalize together (key: `#NaN`
  // has no sign), and a payload NaN dedups against plain NaN on the
  // prefix path as well (target at id 2, payload twin at id 1).
  const t3 = createSideTables();
  addSideRowRuntime(t3, 'gradients', { kind: 1, angle: nanNeg });
  addSideRowRuntime(t3, 'gradients', { kind: 2, angle: 90 });
  assert.equal(addSideRowRuntime(t3, 'gradients', { kind: 1, angle: nanP1 }), 1, 'sign/payload twins dedup via prefix');
  assert.equal(addSideRowRuntime(t3, 'gradients', { kind: 1, angle: NaN }), 1, 'plain NaN dedups too');
  assert.equal(t3.gradients.length, 2);
});

test('M89r2: candidate getter sees exactly one read; throw-on-2nd-read no longer throws (review P2-2)', () => {
  // Documented residual behavior (see the index comment in
  // style-side-tables-core): the appended clone is built from the
  // single capture, so a candidate whose getter throws only on its
  // second read succeeds with first-read content where base's
  // key+clone double read would have thrown after the scan matched
  // nothing. A getter throwing on the FIRST read still throws, in
  // both base and this path.
  const t = createSideTables();
  let reads = 0;
  const cand = { kind: 1 };
  Object.defineProperty(cand, 'angle', {
    enumerable: true,
    get() { reads += 1; if (reads > 1) throw new TypeError('boom on read ' + reads); return 45; },
  });
  assert.equal(addSideRowRuntime(t, 'gradients', cand), 1);
  assert.equal(reads, 1, 'candidate property read exactly once');
  assert.equal(t.gradients[0].angle, 45, 'stored clone carries the captured value');

  const t2 = createSideTables();
  const alwaysThrows = { kind: 1 };
  Object.defineProperty(alwaysThrows, 'angle', {
    enumerable: true,
    get() { throw new TypeError('boom immediately'); },
  });
  assert.throws(() => addSideRowRuntime(t2, 'gradients', alwaysThrows), TypeError);
  assert.equal(t2.gradients.length, 0);
});

test('M89r2: stored-row getter throwing on 2nd read resolves base-exactly (review P2-2)', () => {
  // Hit-row path: first-read content equals the target. Base returns
  // the id on its single key read; the witness previously threw on
  // the confirming key build. Single capture reads once -> id 1.
  const t = createSideTables();
  addSideRowRuntime(t, 'gradients', { kind: 1, angle: 45 });
  addSideRowRuntime(t, 'gradients', { kind: 2, angle: 90 });
  let reads = 0;
  const poison = { kind: 1 };
  Object.defineProperty(poison, 'angle', {
    enumerable: true,
    get() { reads += 1; if (reads > 1) throw new TypeError('boom on read ' + reads); return 45; },
  });
  t.gradients[0] = poison;
  assert.equal(addSideRowRuntime(t, 'gradients', { kind: 1, angle: 45 }), 1);
  assert.equal(reads, 1);

  // Prefix path: the poisoned row precedes the target at id 2. Base
  // mismatches on its single key read and moves on; capture does the
  // same (one read, witness mismatch, no throw) -> id 2.
  const t2 = createSideTables();
  addSideRowRuntime(t2, 'gradients', { kind: 1, angle: 45 });
  addSideRowRuntime(t2, 'gradients', { kind: 2, angle: 90 });
  let reads2 = 0;
  const poison2 = { kind: 1 };
  Object.defineProperty(poison2, 'angle', {
    enumerable: true,
    get() { reads2 += 1; if (reads2 > 1) throw new TypeError('boom on read ' + reads2); return 45; },
  });
  t2.gradients[0] = poison2;
  assert.equal(addSideRowRuntime(t2, 'gradients', { kind: 2, angle: 90 }), 2);
  assert.equal(reads2, 1);
});

test('M89r2: flipping candidate getter yields one consistent capture (review P2-2)', () => {
  // Getter returns 2 on first read, 3 afterwards. The capture takes
  // the 2: key, witness and stored clone all describe angle 2, so a
  // stable-2 intern dedups and a stable-3 intern appends — the
  // recorded witness can no longer disagree with the indexed key.
  const t = createSideTables();
  let reads = 0;
  const cand = { kind: 1 };
  Object.defineProperty(cand, 'angle', {
    enumerable: true,
    get() { reads += 1; return reads === 1 ? 2 : 3; },
  });
  assert.equal(addSideRowRuntime(t, 'gradients', cand), 1);
  assert.equal(reads, 1);
  assert.equal(t.gradients[0].angle, 2, 'clone built from the same capture as key/witness');
  assert.equal(addSideRowRuntime(t, 'gradients', { kind: 1, angle: 2 }), 1, 'stable-2 dedups');
  assert.equal(addSideRowRuntime(t, 'gradients', { kind: 1, angle: 3 }), 2, 'stable-3 is a different row');
  assert.equal(t.gradients.length, 2);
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
