// M45: hot-path optimizations in air-contracts must preserve the frozen /
// fail-closed contract semantics exactly:
//  - style-contract: WeakMap view memo (identity-revalidated per call)
//  - instance-layout: unrolled writeInstance (same Number(v)||0 writes)
//  - style-side-tables-core: per-container interning index (re-verified
//    against the stored row; external drift falls back to the linear scan)
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  AUX_NONE,
  STYLE_U32,
  createStyleRecord,
  readStyleF32,
  readStyleI32,
  readStyleU32,
  writeStyleDefaults,
  writeStyleF32,
  writeStyleU32,
} from '../../src/air-contracts/style-contract.mjs';
import {
  INSTANCE_ATTRIBS,
  INSTANCE_STRIDE_FLOATS,
  writeInstance,
} from '../../src/air-contracts/instance-layout.mjs';
import {
  SIDE_TABLE_KIND,
  addSideRowRuntime,
  cloneSideRow,
  createSideTables,
} from '../../src/air-contracts/style-side-tables-core.mjs';

// ---- style-contract view memo -------------------------------------------

test('M45: fresh record defaults survive the memo fast path', () => {
  const rec = createStyleRecord();
  // First accessor call already hits the seeded memo.
  assert.equal(readStyleU32(rec, STYLE_U32.DISPLAY), 1, 'DISPLAY=BLOCK');
  assert.equal(readStyleF32(rec, STYLE_U32.OPACITY), 1);
  assert.equal(readStyleF32(rec, STYLE_U32.FONT_SIZE), 16);
  // LINE_HEIGHT default is stored as f32 bits: 19.2 rounds to the nearest
  // f32 (19.200000762939453), so compare against Math.fround, not the
  // double literal.
  assert.equal(readStyleF32(rec, STYLE_U32.LINE_HEIGHT), Math.fround(19.2));
  assert.equal(readStyleF32(rec, STYLE_U32.FLEX_SHRINK), 1);
  assert.equal(readStyleU32(rec, STYLE_U32.MAX_W_U), 7, 'MAX_W_U=UNIT.NONE');
  assert.equal(readStyleU32(rec, STYLE_U32.WIDTH_U), 2, 'WIDTH_U=UNIT.AUTO');
  assert.equal(readStyleU32(rec, STYLE_U32.GRAD_REF), AUX_NONE);
  assert.equal(readStyleI32(rec, STYLE_U32.Z_INDEX), 0);
  // writeStyleDefaults resets through the memoized views.
  writeStyleF32(rec, STYLE_U32.OPACITY, 0.25);
  assert.equal(readStyleF32(rec, STYLE_U32.OPACITY), 0.25);
  writeStyleDefaults(rec);
  assert.equal(readStyleF32(rec, STYLE_U32.OPACITY), 1);
});

test('M45: memo invalidates when a view is swapped for another buffer', () => {
  const rec = createStyleRecord();
  writeStyleF32(rec, STYLE_U32.FONT_SIZE, 42);
  assert.equal(readStyleF32(rec, STYLE_U32.FONT_SIZE), 42, 'memo primed');

  // Swap only record.buffer: identity probe must miss and the full path
  // must reject the now-contradictory declared buffer (fail-closed).
  rec.buffer = new ArrayBuffer(320);
  assert.throws(() => readStyleF32(rec, STYLE_U32.FONT_SIZE), /StyleRecord must be/);
});

test('M45: memo never serves a stale view (getter flip)', () => {
  const rec = createStyleRecord();
  const altBuffer = new ArrayBuffer(320);
  const altF32 = new Float32Array(altBuffer);
  altF32[STYLE_U32.FONT_SIZE] = 99;
  const originalF32 = rec.f32;
  let current = originalF32;
  Object.defineProperty(rec, 'f32', {
    configurable: true,
    get: () => current,
  });
  writeStyleF32(rec, STYLE_U32.FONT_SIZE, 42);
  assert.equal(readStyleF32(rec, STYLE_U32.FONT_SIZE), 42, 'memo primed on original view');

  // Flip the getter to a view over a *different* buffer: the memo probe
  // sees the identity change, misses, and the full path rejects the
  // split-buffer wrapper — it must never serve the stale memoized view.
  current = altF32;
  assert.throws(() => readStyleF32(rec, STYLE_U32.FONT_SIZE), /StyleRecord must be/);

  // Flip back to the original view: reads resolve against it again (42),
  // proving the memo tracks current identity rather than caching forever.
  current = originalF32;
  assert.equal(readStyleF32(rec, STYLE_U32.FONT_SIZE), 42);
});

test('M45: memo invalidates on offset-mismatched view swap', () => {
  const rec = createStyleRecord();
  assert.equal(readStyleU32(rec, 0), 1, 'memo primed');
  const pool = new ArrayBuffer(640);
  rec.u32 = new Uint32Array(pool, 320, 80); // offset disagrees with f32/buffer
  assert.throws(() => readStyleU32(rec, 0), /StyleRecord must be/);
});

test('M45: plain-array doubles are not memoized (mutations stay visible)', () => {
  const buf = new ArrayBuffer(320);
  const fake = { f32: [...new Float32Array(buf)], u32: [...new Uint32Array(buf)] };
  assert.equal(readStyleU32(fake, STYLE_U32.FONT_SIZE), 0);
  fake.u32[STYLE_U32.FONT_SIZE] = 7;
  assert.equal(readStyleU32(fake, STYLE_U32.FONT_SIZE), 7, 'mutation between calls is seen');
  writeStyleF32(fake, STYLE_U32.FONT_SIZE, 2.5);
  assert.equal(readStyleF32(fake, STYLE_U32.FONT_SIZE), 2.5);
});

test('M45: shared-buffer invariant holds through the memo (f32 bits via u32)', () => {
  const rec = createStyleRecord();
  writeStyleF32(rec, STYLE_U32.WIDTH_V, 123.5);
  assert.equal(rec.u32[STYLE_U32.WIDTH_V] !== 0, true);
  assert.equal(readStyleF32(rec.u32, STYLE_U32.WIDTH_V), 123.5);
  writeStyleU32(rec, STYLE_U32.Z_INDEX, 0xffffffd6);
  assert.equal(readStyleI32(rec, STYLE_U32.Z_INDEX), -42);
});

// ---- writeInstance unrolled ---------------------------------------------

function referenceWrite(target, instanceIndex, fields) {
  const base = instanceIndex * INSTANCE_STRIDE_FLOATS;
  for (const attrib of INSTANCE_ATTRIBS) {
    const values = fields[attrib.name]
      || (attrib.name === 'aRadiusY' && fields.aRadius ? fields.aRadius : undefined);
    if (!values) continue;
    for (let i = 0; i < attrib.size; i++) {
      target[base + attrib.offsetFloats + i] = Number(values[i]) || 0;
    }
  }
  return target;
}

test('M45: writeInstance matches the attrib-loop reference on full fields', () => {
  const fields = {
    aPosSize: [1, 2, 3, 4],
    aMatLoc1: [5, 6, 7, 8],
    aMatLoc2: [9, 10, 11, 12],
    aRadius: [13, 14, 15, 16],
    aColor: [0.1, 0.2, 0.3, 0.4],
    aParams: [5, 2, -1, 7],
    aExtra: [17, 18, 19, 20],
    aBorderColor: [21, 22, 23, 24],
    aClipRect: [0, 0, 800, 600],
    aUVRect: [0.25, 0.5, 0.75, 1],
    aRadiusY: [26, 27, 28, 29],
  };
  const got = new Float32Array(INSTANCE_STRIDE_FLOATS * 3).fill(-999);
  const want = new Float32Array(INSTANCE_STRIDE_FLOATS * 3).fill(-999);
  assert.equal(writeInstance(got, 1, fields), got, 'returns target');
  referenceWrite(want, 1, fields);
  assert.deepEqual([...got], [...want]);
});

test('M45: writeInstance sparse fields, aRadiusY mirror, untouched slots keep sentinel', () => {
  const target = new Float32Array(INSTANCE_STRIDE_FLOATS).fill(-999);
  // Only aPosSize + aRadius: aRadiusY mirrors aRadius (M1492), every other
  // attrib slot must keep its sentinel (no stray writes).
  writeInstance(target, 0, { aPosSize: [10, 20, 30, 40], aRadius: [3, 4, 5, 6] });
  assert.deepEqual([...target.slice(0, 4)], [10, 20, 30, 40]);
  assert.deepEqual([...target.slice(4, 12)], [-999, -999, -999, -999, -999, -999, -999, -999]);
  assert.deepEqual([...target.slice(12, 16)], [3, 4, 5, 6], 'aRadius written');
  assert.deepEqual([...target.slice(40, 44)], [3, 4, 5, 6], 'aRadiusY mirrored from aRadius');
});

test('M45: writeInstance explicit aRadiusY wins; Number(v)||0 coercion preserved', () => {
  const target = new Float32Array(INSTANCE_STRIDE_FLOATS).fill(-999);
  writeInstance(target, 0, {
    aRadius: [1, 1, 1, 1],
    aRadiusY: [9, 8, 7, 6],
    aColor: [undefined, null, 'x', NaN],
    aExtra: [],
  });
  assert.deepEqual([...target.slice(40, 44)], [9, 8, 7, 6], 'explicit aRadiusY not mirrored over');
  assert.deepEqual([...target.slice(16, 20)], [0, 0, 0, 0], 'non-numeric components coerce to 0');
  assert.deepEqual([...target.slice(24, 28)], [0, 0, 0, 0], 'empty (truthy) array still zeroes its slot');
  assert.equal(target[0], -999, 'absent aPosSize leaves sentinel');
});

// ---- side-table interning index ------------------------------------------

const GRADIENT_ROW = {
  kind: 1,
  angle: 45,
  stops: [
    { offset: 0, color: [1, 0, 0, 1] },
    { offset: 1, color: [0, 0, 1, 1] },
  ],
};

test('M45: interning dedups identical and key-permuted rows to one id', () => {
  const tables = createSideTables();
  const id1 = addSideRowRuntime(tables, 'gradients', cloneSideRow(GRADIENT_ROW));
  const id2 = addSideRowRuntime(tables, 'gradients', cloneSideRow(GRADIENT_ROW));
  const permuted = {
    stops: [
      { color: [1, 0, 0, 1], offset: 0 },
      { color: [0, 0, 1, 1], offset: 1 },
    ],
    angle: 45,
    kind: 1,
  };
  const id3 = addSideRowRuntime(tables, 'gradients', permuted);
  const negZero = cloneSideRow(GRADIENT_ROW);
  negZero.stops[0].offset = -0; // canonicalizes to +0, still the same row
  const id4 = addSideRowRuntime(tables, 'gradients', negZero);
  assert.equal(id1, 1);
  assert.equal(id2, 1);
  assert.equal(id3, 1, 'object key order does not matter');
  assert.equal(id4, 1, '-0 canonicalizes to +0');
  assert.equal(tables.gradients.length, 1);
});

test('M45: interning index leaves no enumerable state on the container', () => {
  const tables = createSideTables();
  addSideRowRuntime(tables, 'gradients', cloneSideRow(GRADIENT_ROW));
  addSideRowRuntime(tables, 'shadows', { target: 1, layers: [] });
  assert.deepEqual(Object.keys(tables), [...SIDE_TABLE_KIND]);
});

test('M45: externally appended rows are found (index rebuilds on scan)', () => {
  const tables = createSideTables();
  addSideRowRuntime(tables, 'gradients', cloneSideRow(GRADIENT_ROW));
  // Bypass addSideRowRuntime entirely — the index must not miss this row.
  tables.gradients.push(cloneSideRow({ kind: 2, angle: 90, stops: [] }));
  const id = addSideRowRuntime(tables, 'gradients', { kind: 2, angle: 90, stops: [] });
  assert.equal(id, 2);
  assert.equal(tables.gradients.length, 2, 'no duplicate appended');
});

test('M45: externally spliced rows resolve truthfully (no stale id)', () => {
  const tables = createSideTables();
  const rowA = cloneSideRow(GRADIENT_ROW);
  const rowB = { kind: 2, angle: 90, stops: [] };
  assert.equal(addSideRowRuntime(tables, 'gradients', rowA), 1);
  assert.equal(addSideRowRuntime(tables, 'gradients', rowB), 2);
  tables.gradients.splice(0, 1); // remove A behind the index's back
  assert.equal(addSideRowRuntime(tables, 'gradients', cloneSideRow(rowB)), 1, 'B now lives at id 1');
  assert.equal(addSideRowRuntime(tables, 'gradients', cloneSideRow(rowA)), 2, 'A re-appended after B');
  assert.equal(tables.gradients.length, 2);
});

test('M45: in-place mutation of a stored row is re-verified, never served stale', () => {
  const tables = createSideTables();
  assert.equal(addSideRowRuntime(tables, 'gradients', cloneSideRow(GRADIENT_ROW)), 1);
  tables.gradients[0].angle = 123; // mutate the stored clone in place
  // The original content no longer matches the stored row: must append.
  assert.equal(addSideRowRuntime(tables, 'gradients', cloneSideRow(GRADIENT_ROW)), 2);
  // The mutated content now matches row 1.
  const mutated = cloneSideRow(GRADIENT_ROW);
  mutated.angle = 123;
  assert.equal(addSideRowRuntime(tables, 'gradients', mutated), 1);
  assert.equal(tables.gradients.length, 2);
});

test('M45: caller-row mutation after insert cannot corrupt the table', () => {
  const tables = createSideTables();
  const row = cloneSideRow(GRADIENT_ROW);
  assert.equal(addSideRowRuntime(tables, 'gradients', row), 1);
  row.angle = 777;
  assert.equal(tables.gradients[0].angle, 45, 'stored clone is isolated');
  assert.equal(addSideRowRuntime(tables, 'gradients', cloneSideRow(GRADIENT_ROW)), 1);
});

test('M45: containers intern independently', () => {
  const a = createSideTables();
  const b = createSideTables();
  assert.equal(addSideRowRuntime(a, 'gradients', cloneSideRow(GRADIENT_ROW)), 1);
  assert.equal(addSideRowRuntime(b, 'gradients', cloneSideRow(GRADIENT_ROW)), 1);
  assert.equal(addSideRowRuntime(b, 'gradients', { kind: 2, angle: 90, stops: [] }), 2);
  assert.equal(a.gradients.length, 1);
  assert.equal(b.gradients.length, 2);
});

test('M45: externally pushed unkeyable row still throws on next intern (fail-closed)', () => {
  const tables = createSideTables();
  assert.equal(addSideRowRuntime(tables, 'gradients', cloneSideRow(GRADIENT_ROW)), 1);
  // Corrupt the stored table behind the index's back: the original linear
  // scan keys every stored row unguarded, so this must throw TypeError out
  // of the scan on the next add — never silently skip the corrupt row and
  // append a duplicate. (R1 P2-1 regression: try/catch swallow removed.)
  tables.gradients.push({ bad: () => 1 });
  assert.throws(
    () => addSideRowRuntime(tables, 'gradients', { kind: 2, angle: 90, stops: [] }),
    TypeError,
  );
});

test('M45: externally duplicated earlier row interns to the earliest id', () => {
  const tables = createSideTables();
  const rowB = { kind: 2, angle: 90, stops: [] };
  assert.equal(addSideRowRuntime(tables, 'gradients', cloneSideRow(GRADIENT_ROW)), 1);
  assert.equal(addSideRowRuntime(tables, 'gradients', rowB), 2);
  // Externally duplicate row A at the front: the index still maps A -> 2,
  // but the linear-scan oracle returns the FIRST match (id 1). The index
  // shortcut must not win over an earlier duplicate. (R1 P2-1 regression.)
  tables.gradients.unshift(cloneSideRow(GRADIENT_ROW)); // now [A, A, B]
  assert.equal(addSideRowRuntime(tables, 'gradients', cloneSideRow(GRADIENT_ROW)), 1);
  assert.equal(tables.gradients.length, 3, 'no new row appended');
});

test('M45: corrupt row before an index hit still throws (prefix re-keyed)', () => {
  const tables = createSideTables();
  const rowB = { kind: 2, angle: 90, stops: [] };
  assert.equal(addSideRowRuntime(tables, 'gradients', cloneSideRow(GRADIENT_ROW)), 1);
  assert.equal(addSideRowRuntime(tables, 'gradients', rowB), 2);
  // Replace row 1 with an unkeyable row behind the index's back, then add
  // B (index hit at 2). The base linear scan keys row 1 first and throws;
  // the index shortcut must not return 2 silently. (P2-1 residual r2.)
  tables.gradients[0] = { bad: () => 1 };
  assert.throws(
    () => addSideRowRuntime(tables, 'gradients', cloneSideRow(rowB)),
    TypeError,
  );
});

test('M45: throwing-getter row before an index hit still throws', () => {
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

test('M45: replacement-created earlier duplicate interns to the earliest id', () => {
  const tables = createSideTables();
  const rowB = { kind: 2, angle: 90, stops: [] };
  // Insert B first, then A: index maps A -> 2.
  assert.equal(addSideRowRuntime(tables, 'gradients', cloneSideRow(rowB)), 1);
  assert.equal(addSideRowRuntime(tables, 'gradients', cloneSideRow(GRADIENT_ROW)), 2);
  // Replace row 1 in place with a clone of A -> [A, A]. Base returns the
  // first match (1); the index shortcut must not win with the later id 2.
  // (P2-1 residual r2 — the replace-in-place arrangement, distinct from
  // the unshift arrangement covered above.)
  tables.gradients[0] = cloneSideRow(GRADIENT_ROW);
  assert.equal(addSideRowRuntime(tables, 'gradients', cloneSideRow(GRADIENT_ROW)), 1);
  assert.equal(tables.gradients.length, 2, 'no new row appended');
});

test('M45: fail-closed guards unchanged (unknown kind / bad container)', () => {
  const tables = createSideTables();
  assert.throws(() => addSideRowRuntime(tables, 'nope', {}), TypeError);
  assert.throws(() => addSideRowRuntime(null, 'gradients', {}), TypeError);
  assert.throws(() => addSideRowRuntime({ gradients: 42 }, 'gradients', {}), TypeError);
  assert.throws(() => addSideRowRuntime(tables, 'gradients', { bad: () => 1 }), TypeError);
});
