/**
 * Negative matrix for the `air_anim_*` wasm ABI: malformed UST1 streams,
 * malformed KEY1 blobs, invalid AnimNodeRow trees, invalid StyleRecord v2
 * rows, invalid arguments, session-handle errors, atomicity of failed
 * mutating calls and multi-session isolation.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  AnimKernel,
  instantiateAnimKernel,
  encodeKey1,
  makeStringPool,
  animationEntry,
  transformRow,
  encodeUst1Doc,
  decodeUst1Doc,
  makeStyleRow,
  makeNodeRow,
  concatRows,
  outputTables,
  decodeSampleRow,
  f32Bits,
  STATUS_OK,
  STATUS_INVALID_HANDLE,
  STATUS_INVALID_ARGUMENT,
  STATUS_SIDE_TABLES_NOT_SET,
  STATUS_INVALID_SIDE_TABLES,
  STATUS_INVALID_KEYFRAMES,
  STATUS_INVALID_STYLE_ROWS,
  STATUS_INVALID_TREE,
} from './wasm.mjs';
import { encodeUst1 } from '../../src/air-contracts/ust1-codec.mjs';
import { createSideTables } from '../../src/air-contracts/style-side-tables-core.mjs';

async function setupKernel() {
  const instance = await instantiateAnimKernel();
  return new AnimKernel(instance);
}

function baseDoc() {
  const pool = makeStringPool();
  return {
    pool,
    doc: {
      animations: [{ entries: [animationEntry(pool, { name: 'fade', duration: 1, timing: 'linear' })] }],
      strings: pool.strings,
    },
  };
}

function baseKeyframes() {
  return {
    keyframes: [
      { name: 'fade', frames: [
        { offset: 0, declarations: { opacity: '1' } },
        { offset: 1, declarations: { opacity: '0' } },
      ] },
      { name: 'spin', frames: [
        { offset: 0, timingFunction: 'linear', declarations: { transform: 'rotate(0deg)', 'background-color': 'rgb(255, 0, 0)' } },
        { offset: 1, timingFunction: 'linear', declarations: { transform: 'rotate(90deg)', 'background-color': 'rgb(0, 0, 255)' } },
      ] },
    ],
  };
}

function setupValid(kernel) {
  const handle = kernel.newSession();
  const { doc } = baseDoc();
  assert.equal(kernel.setSideTablesDoc(handle, doc), STATUS_OK);
  assert.equal(kernel.setKeyframes(handle, encodeKey1(baseKeyframes())), STATUS_OK);
  return { handle, doc, docBytes: encodeUst1Doc(doc) };
}

function parsePoolEntries(words) {
  // Returns [{ lenWordIndex, dataStart, byteLen }] for a valid KEY1 blob.
  const stringCount = words[4];
  const poolOffset = words[5];
  const entries = [];
  let cursor = poolOffset;
  for (let i = 0; i < stringCount; i += 1) {
    const lenWordIndex = cursor;
    const byteLen = words[cursor];
    cursor += 1;
    const dataStart = cursor;
    const wordLen = Math.ceil(byteLen / 4);
    cursor += wordLen;
    entries.push({ lenWordIndex, dataStart, byteLen });
  }
  return entries;
}

test('set_side_tables rejects malformed and canonical UST1 streams fail-closed', async () => {
  const kernel = await setupKernel();
  const { handle, doc } = setupValid(kernel);
  try {
    const validBytes = encodeUst1Doc(doc);
    // Canonical stream (header flag bit0 set) is rejected: row ids would not
    // align with StyleRecord ref words.
    const tables = createSideTables();
    const pool = makeStringPool();
    tables.animations = [{ entries: [animationEntry(pool, { name: 'fade', duration: 1 })] }];
    const canonical = encodeUst1({ tables, strings: pool.strings, styleCount: 0 }, { canonical: true });
    assert.equal(kernel.setSideTablesBytes(handle, canonical), STATUS_INVALID_SIDE_TABLES);
    assert.equal(kernel.lastStatus(handle), STATUS_INVALID_SIDE_TABLES);
    // Corrupted checksum (header word 14).
    const corrupt = validBytes.slice();
    corrupt[14 * 4] ^= 0xff;
    assert.equal(kernel.setSideTablesBytes(handle, corrupt), STATUS_INVALID_SIDE_TABLES);
    // Bad magic.
    const badMagic = validBytes.slice();
    badMagic[0] ^= 0xff;
    assert.equal(kernel.setSideTablesBytes(handle, badMagic), STATUS_INVALID_SIDE_TABLES);
    // Empty stream.
    assert.equal(kernel.setSideTablesBytes(handle, new Uint8Array(0)), STATUS_INVALID_SIDE_TABLES);
    // Truncated stream (word-aligned).
    assert.equal(kernel.setSideTablesBytes(handle, validBytes.slice(0, validBytes.length - 4)), STATUS_INVALID_SIDE_TABLES);
    // Previous valid side tables + outputs remain usable (atomic failure).
    const row = makeStyleRow({ opacity: 0.5, animationsRef: 1 });
    const res = kernel.sample(handle, 500, concatRows([row]), concatRows([makeNodeRow({ nodeId: 1 })]), 1);
    assert.equal(res.status, STATUS_OK);
    assert.ok(Math.abs(decodeSampleRow(res.rows[0], outputTables(decodeUst1Doc(validBytes), res.sideWords).tables).opacity - 0.5) < 1e-6);
  } finally {
    kernel.freeSession(handle);
  }
});

test('set_side_tables rejects semantically invalid animations rows', async () => {
  const kernel = await setupKernel();
  try {
    const variants = [
      (entry) => ({ ...entry, easingKind: 0, easingKeyword: 0 }), // unset easing
      (entry) => ({ ...entry, iterationKind: 0, iterationCount: 0 }), // unset iteration
      (entry) => ({ ...entry, direction: 0 }), // unset direction
      (entry) => ({ ...entry, fillMode: 0 }), // unset fill
      (entry) => ({ ...entry, playState: 0 }), // unset play state
    ];
    for (let i = 0; i < variants.length; i += 1) {
      const pool = makeStringPool();
      const entry = variants[i](animationEntry(pool, { name: 'fade', duration: 1, timing: 'linear' }));
      // The production JS codec accepts these rows (validator allows 0 codes);
      // the kernel rejects them fail-closed at set_side_tables.
      const bytes = encodeUst1Doc({ animations: [{ entries: [entry] }], strings: pool.strings });
      const handle = kernel.newSession();
      try {
        assert.equal(kernel.setSideTablesBytes(handle, bytes), STATUS_INVALID_SIDE_TABLES, `variant ${i}`);
        assert.equal(kernel.lastStatus(handle), STATUS_INVALID_SIDE_TABLES);
      } finally {
        kernel.freeSession(handle);
      }
    }
  } finally {
    // no shared session opened in this test
  }
});

test('set_keyframes rejects malformed KEY1 blobs', async () => {
  const kernel = await setupKernel();
  const { handle } = setupValid(kernel);
  try {
    const valid = Array.from(encodeKey1(baseKeyframes()));
    const poolEntries = parsePoolEntries(valid);
    const mutate = (fn) => {
      const words = valid.slice();
      fn(words);
      return Uint32Array.from(words);
    };
    const cases = [
      ['bad magic', (w) => { w[0] ^= 0x1; }],
      ['bad version', (w) => { w[1] = 2; }],
      ['flags nonzero', (w) => { w[2] = 1; }],
      ['totalWords mismatch', (w) => { w[3] += 1; }],
      ['reserved word nonzero', (w) => { w[10] = 1; }],
      ['reserved word 11 nonzero', (w) => { w[11] = 1; }],
      ['keyframe offset out of bounds', (w) => { w[7] = w[3]; }],
      ['stop offset overlaps keyframes', (w) => { w[9] = w[7]; }],
      ['string pool offset zero with strings', (w) => { w[5] = 0; }],
      ['keyframe stop range overflow', (w) => { w[w[7] + 2] = 999; }],
      ['empty keyframe', (w) => { w[w[7] + 2] = 0; }],
      ['duplicate keyframe', (w) => { w[w[7] + 4] = w[w[7]]; }],
      ['non-finite stop offset', (w) => { w[w[9]] = 0x7fc00000; }],
      ['out-of-range stop offset', (w) => { w[w[9]] = f32Bits(2.0); }],
      ['stop declaration ref out of range', (w) => { w[w[9] + 1] = 9999; }],
      ['stop timing ref out of range', (w) => { w[w[9] + 2] = 9999; }],
      ['stop reserved word nonzero', (w) => { w[w[9] + 3] = 1; }],
      ['duplicate string', (w) => {
        // strings[0] == 'fade' (4 bytes), strings[3] == 'spin' (4 bytes)
        const fade = poolEntries[0];
        const spin = poolEntries.find((e) => e.byteLen === 4 && e.dataStart !== fade.dataStart);
        assert.ok(spin, 'expected a second 4-byte string');
        w[spin.dataStart] = w[fade.dataStart];
      }],
      ['invalid utf8', (w) => { w[poolEntries[0].dataStart] = 0xffffffff; }],
      ['nonzero string padding', (w) => {
        const entry = poolEntries.find((e) => e.byteLen % 4 !== 0);
        assert.ok(entry, 'expected a non-4-aligned string');
        const lastWordIndex = entry.dataStart + Math.ceil(entry.byteLen / 4) - 1;
        w[lastWordIndex] = (w[lastWordIndex] | 0xff000000) >>> 0;
      }],
    ];
    for (const [name, fn] of cases) {
      const status = kernel.setKeyframes(handle, mutate(fn));
      assert.equal(status, STATUS_INVALID_KEYFRAMES, name);
      assert.equal(kernel.lastStatus(handle), STATUS_INVALID_KEYFRAMES, name);
    }
    // malformed declaration block (no colon) is rejected by the Rust decoder
    const pool = makeStringPool();
    const badDeclWords = encodeKey1({ keyframes: [{ name: 'bad', frames: [{ offset: 0, declarations: 'opacity 1' }] }] });
    assert.equal(kernel.setKeyframes(handle, badDeclWords), STATUS_INVALID_KEYFRAMES, 'malformed declaration');
    // atomicity: previous valid keyframes remain active after failed set.
    const row = makeStyleRow({ opacity: 0.25, animationsRef: 1 });
    const res = kernel.sample(handle, 500, concatRows([row]), concatRows([makeNodeRow({ nodeId: 1 })]), 1);
    assert.equal(res.status, STATUS_OK);
    const sampled = decodeSampleRow(res.rows[0], outputTables(decodeUst1Doc(encodeUst1Doc(baseDoc().doc)), res.sideWords).tables);
    assert.ok(Math.abs(sampled.opacity - 0.5) < 1e-6);
  } finally {
    kernel.freeSession(handle);
  }
});

test('AnimNodeRow, style row and argument negative matrix', async () => {
  const kernel = await setupKernel();
  const { handle, doc } = setupValid(kernel);
  const docBytes = encodeUst1Doc(doc);
  const decoded = decodeUst1Doc(docBytes);
  try {
    const row = makeStyleRow({ opacity: 0.5, animationsRef: 1 });
    const styles = concatRows([row]);

    // --- tree negatives (7) ---
    const treeCases = [
      ['flags nonzero', makeNodeRow({ nodeId: 1, flags: 1 })],
      ['reserved nonzero', makeNodeRow({ nodeId: 1, reserved: 1 })],
      ['pseudo 3', makeNodeRow({ nodeId: 1, pseudo: 3 })],
      ['parent out of range', makeNodeRow({ nodeId: 1, parent: 5 })],
      ['self parent', makeNodeRow({ nodeId: 1, parent: 0 })],
      ['style row out of range', makeNodeRow({ nodeId: 1, styleRow: 1 })],
      ['child range overflow', concatRows([makeNodeRow({ nodeId: 1, childStart: 1, childCount: 2 })])],
      ['parent cycle', concatRows([makeNodeRow({ nodeId: 1, parent: 1 }), makeNodeRow({ nodeId: 2, parent: 0 })])],
    ];
    for (const [name, nodeWords] of treeCases) {
      const res = kernel.sample(handle, 0, styles, nodeWords, 1);
      assert.equal(res.status, STATUS_INVALID_TREE, name);
      assert.equal(res.lastStatus, STATUS_INVALID_TREE, name);
    }

    // --- style row negatives (6) ---
    const styleCases = [
      ['schema rev 4', (r) => { r[0] = 4; }],
      ['rev0 reserved 120', (r) => { r[120] = 1; }],
      ['rev0 reserved 127', (r) => { r[127] = 1; }],
      ['opacity kind 2', (r) => { r[83] = 2; }],
      ['non-finite opacity', (r) => { r[84] = 0x7fc00000; }],
      ['font size kind 2', (r) => { r[75] = 2; }],
      ['border style 4', (r) => { r[86] = 4; }],
      ['visibility 3', (r) => { r[87] = 3; }],
      ['non-finite color', (r) => { r[93] = 0x7fc00000; }],
      ['non-finite radius', (r) => { r[101] = 0x7fc00000; }],
      ['non-finite border width', (r) => { r[35] = 1; r[36] = 0x7fc00000; }],
      ['transformRef out of range', (r) => { r[110] = 99; }],
      ['shadowRef out of range', (r) => { r[109] = 99; }],
      ['animationsRef out of range', (r) => { r[116] = 99; }],
      ['rev1 pct flags without transform ref', (r) => { r[0] = 1; r[125] = 1; }],
      ['rev1 pct flags outside mask', (r) => { r[0] = 1; r[125] = 16; }],
      ['rev1 pct flags scale bit mismatch', (r) => { r[0] = 1; r[125] = 4; }],
    ];
    for (const [name, fn] of styleCases) {
      const badRow = makeStyleRow({ animationsRef: 1 });
      fn(badRow);
      const res = kernel.sample(handle, 0, concatRows([badRow]), concatRows([makeNodeRow({ nodeId: 1 })]), 1);
      assert.equal(res.status, STATUS_INVALID_STYLE_ROWS, name);
      assert.equal(res.lastStatus, STATUS_INVALID_STYLE_ROWS, name);
    }
    // rev1 reserved 126/127 must be zero.
    {
      const rev1 = makeStyleRow({ schemaRev: 1, animationsRef: 1 });
      rev1[126] = 1;
      assert.equal(kernel.sample(handle, 0, concatRows([rev1]), concatRows([makeNodeRow({ nodeId: 1 })]), 1).status, STATUS_INVALID_STYLE_ROWS);
    }
    // rev1 word 125 must match the transform row word 110 points to.
    {
      const poolT = makeStringPool();
      const docT = {
        animations: [{ entries: [animationEntry(poolT, { name: 'fade', duration: 1 })] }],
        transforms: [transformRow([1, 0, 0, 1, 0, 0], { x: 10 })],
        strings: poolT.strings,
      };
      const h = kernel.newSession();
      try {
        assert.equal(kernel.setSideTablesBytes(h, encodeUst1Doc(docT)), STATUS_OK);
        const good = makeStyleRow({ schemaRev: 1, transformRef: 1, transformPctFlags: 1 });
        assert.equal(
          kernel.sample(h, 0, concatRows([good]), concatRows([makeNodeRow({ nodeId: 1 })]), 0).status,
          STATUS_OK,
        );
        for (const flags of [0, 2, 4, 15]) {
          const bad = makeStyleRow({ schemaRev: 1, transformRef: 1, transformPctFlags: flags });
          assert.equal(
            kernel.sample(h, 0, concatRows([bad]), concatRows([makeNodeRow({ nodeId: 1 })]), 0).status,
            STATUS_INVALID_STYLE_ROWS,
            `expected flags mismatch for word 125=${flags}`,
          );
        }
      } finally {
        kernel.freeSession(h);
      }
    }

    // --- argument negatives (2) ---
    const goodNodes = concatRows([makeNodeRow({ nodeId: 1 })]);
    for (const [name, flags, time] of [
      ['flags unknown bit', 4, 0],
      ['flags all bits', 0xffffffff, 0],
      ['time NaN', 1, Number.NaN],
      ['time Infinity', 1, Number.POSITIVE_INFINITY],
      ['time -Infinity', 1, Number.NEGATIVE_INFINITY],
    ]) {
      const res = kernel.sample(handle, time, styles, goodNodes, flags);
      assert.equal(res.status, STATUS_INVALID_ARGUMENT, name);
      assert.equal(res.lastStatus, STATUS_INVALID_ARGUMENT, name);
    }
    // stride mismatches are argument errors
    assert.equal(kernel.sample(handle, 0, new Uint32Array(64), goodNodes, 1).status, STATUS_INVALID_ARGUMENT);
    assert.equal(kernel.sample(handle, 0, styles, new Uint32Array(4), 1).status, STATUS_INVALID_ARGUMENT);
    // null pointer with non-zero counts and misaligned pointers
    const ex = kernel.exports;
    assert.equal(ex.air_anim_sample(handle, 0, 0, 128, kernelStagePtr(kernel, styles), 8, 1), STATUS_INVALID_ARGUMENT);
    const ptr = kernelStagePtr(kernel, concatRows([styles, goodNodes]));
    assert.equal(ex.air_anim_sample(handle, 0, ptr + 1, 128, ptr + 512, 8, 1), STATUS_INVALID_ARGUMENT);
    assert.equal(ex.air_anim_set_side_tables(handle, 0, 4), STATUS_INVALID_ARGUMENT);
    assert.equal(ex.air_anim_set_keyframes(handle, 0, 4), STATUS_INVALID_ARGUMENT);

    // atomicity: failed sample leaves previous outputs intact.
    const ok = kernel.sample(handle, 250, styles, goodNodes, 1);
    assert.equal(ok.status, STATUS_OK);
    const okOpacity = decodeSampleRow(ok.rows[0], outputTables(decoded, ok.sideWords).tables).opacity;
    const badRow = makeStyleRow({ animationsRef: 99 });
    const bad = kernel.sample(handle, 900, concatRows([badRow]), goodNodes, 1);
    assert.equal(bad.status, STATUS_INVALID_STYLE_ROWS);
    assert.equal(kernel.exports.air_anim_styles_count(handle), 1, 'previous output count retained');
    const retainedPtr = kernel.exports.air_anim_styles_ptr(handle);
    const retained = new Uint32Array(kernel.exports.memory.buffer, retainedPtr, 128).slice();
    const retainedOpacity = decodeSampleRow(retained, outputTables(decoded, new Uint32Array(0)).tables).opacity;
    assert.ok(Math.abs(retainedOpacity - okOpacity) < 1e-6);
    assert.equal(kernel.lastStatus(handle), STATUS_INVALID_STYLE_ROWS);

    // side tables required before sample
    const fresh = kernel.newSession();
    try {
      assert.equal(kernel.sample(fresh, 0, styles, goodNodes, 0).status, STATUS_SIDE_TABLES_NOT_SET);
      // side tables set but no keyframes -> animations resolve to no frames (status 0, unchanged row).
      const { doc: d2 } = baseDoc();
      assert.equal(kernel.setSideTablesDoc(fresh, d2), STATUS_OK);
      const res = kernel.sample(fresh, 500, styles, goodNodes, 1);
      assert.equal(res.status, STATUS_OK);
      assert.deepEqual(Array.from(res.rows[0]), Array.from(row));
    } finally {
      kernel.freeSession(fresh);
    }
  } finally {
    kernel.freeSession(handle);
  }
});

function kernelStagePtr(kernel, words) {
  const ptr = kernel.exports.air_anim_input_ensure(words.length * 4);
  if (ptr === 0) throw new Error('input_ensure failed');
  new Uint8Array(kernel.exports.memory.buffer, ptr, words.length * 4)
    .set(new Uint8Array(words.buffer, words.byteOffset, words.length * 4));
  return ptr;
}

test('session handles: invalid handle errors, free semantics and multi-session isolation', async () => {
  const kernel = await setupKernel();
  const ex = kernel.exports;
  // Invalid handle 0 on every export.
  assert.equal(ex.air_anim_session_free(0), STATUS_INVALID_HANDLE);
  assert.equal(ex.air_anim_last_status(0), STATUS_INVALID_HANDLE);
  assert.equal(ex.air_anim_styles_count(0), 0);
  assert.equal(ex.air_anim_styles_ptr(0), 0);
  assert.equal(ex.air_anim_side_tables_ptr(0), 0);
  assert.equal(ex.air_anim_side_tables_word_count(0), 0);
  assert.equal(ex.air_anim_set_side_tables(0, 0, 0), STATUS_INVALID_HANDLE);
  assert.equal(ex.air_anim_set_keyframes(0, 0, 0), STATUS_INVALID_HANDLE);
  assert.equal(ex.air_anim_sample(0, 0, 0, 0, 0, 0, 0), STATUS_INVALID_HANDLE);

  // Double free and post-free reads.
  const handle = kernel.newSession();
  assert.equal(kernel.freeSession(handle), STATUS_OK);
  assert.equal(ex.air_anim_session_free(handle), STATUS_INVALID_HANDLE);
  assert.equal(ex.air_anim_styles_count(handle), 0);
  assert.equal(ex.air_anim_styles_ptr(handle), 0);
  assert.equal(ex.air_anim_last_status(handle), STATUS_INVALID_HANDLE);

  // Multi-session isolation: A fades 1->0, B fades 0->1.
  const poolA = makeStringPool();
  const docA = {
    animations: [{ entries: [animationEntry(poolA, { name: 'fade', duration: 1, timing: 'linear' })] }],
    strings: poolA.strings,
  };
  const poolB = makeStringPool();
  const docB = {
    animations: [{ entries: [animationEntry(poolB, { name: 'up', duration: 1, timing: 'linear' })] }],
    strings: poolB.strings,
  };
  const kfA = encodeKey1({ keyframes: [{ name: 'fade', frames: [{ offset: 0, declarations: { opacity: '1' } }, { offset: 1, declarations: { opacity: '0' } }] }] });
  const kfB = encodeKey1({ keyframes: [{ name: 'up', frames: [{ offset: 0, declarations: { opacity: '0' } }, { offset: 1, declarations: { opacity: '1' } }] }] });
  const a = kernel.newSession();
  const b = kernel.newSession();
  try {
    assert.equal(kernel.setSideTablesDoc(a, docA), STATUS_OK);
    assert.equal(kernel.setKeyframes(a, kfA), STATUS_OK);
    assert.equal(kernel.setSideTablesDoc(b, docB), STATUS_OK);
    assert.equal(kernel.setKeyframes(b, kfB), STATUS_OK);
    const row = makeStyleRow({ animationsRef: 1 });
    const nodes = concatRows([makeNodeRow({ nodeId: 1 })]);
    const resA = kernel.sample(a, 250, concatRows([row]), nodes, 1);
    const resB = kernel.sample(b, 250, concatRows([row]), nodes, 1);
    assert.equal(resA.status, STATUS_OK);
    assert.equal(resB.status, STATUS_OK);
    const opA = decodeSampleRow(resA.rows[0], outputTables(decodeUst1Doc(encodeUst1Doc(docA)), resA.sideWords).tables).opacity;
    const opB = decodeSampleRow(resB.rows[0], outputTables(decodeUst1Doc(encodeUst1Doc(docB)), resB.sideWords).tables).opacity;
    assert.ok(Math.abs(opA - 0.75) < 1e-6, `session A opacity ${opA}`);
    assert.ok(Math.abs(opB - 0.25) < 1e-6, `session B opacity ${opB}`);
    // Freeing A leaves B usable.
    assert.equal(kernel.freeSession(a), STATUS_OK);
    assert.equal(ex.air_anim_styles_count(a), 0);
    const resB2 = kernel.sample(b, 500, concatRows([row]), nodes, 1);
    assert.equal(resB2.status, STATUS_OK);
    const opB2 = decodeSampleRow(resB2.rows[0], outputTables(decodeUst1Doc(encodeUst1Doc(docB)), resB2.sideWords).tables).opacity;
    assert.ok(Math.abs(opB2 - 0.5) < 1e-6, `session B second opacity ${opB2}`);
  } finally {
    toFree(kernel, [a, b]);
  }

  // Transition registry isolation across sessions.
  const poolT = makeStringPool();
  const docT = {
    animations: [{ entries: [{ ...makeTransition(poolT) }] }],
    strings: poolT.strings,
  };
  const t1 = kernel.newSession();
  const t2 = kernel.newSession();
  try {
    assert.equal(kernel.setSideTablesDoc(t1, docT), STATUS_OK);
    assert.equal(kernel.setSideTablesDoc(t2, docT), STATUS_OK);
    const nodes = concatRows([makeNodeRow({ nodeId: 9 })]);
    const rowHi = makeStyleRow({ opacity: 1, animationsRef: 1 });
    const rowLo = makeStyleRow({ opacity: 0, animationsRef: 1 });
    // Both sessions baseline at t=0.
    assert.equal(kernel.sample(t1, 0, concatRows([rowHi]), nodes, 2).status, STATUS_OK);
    assert.equal(kernel.sample(t2, 0, concatRows([rowHi]), nodes, 2).status, STATUS_OK);
    // t1 starts a track at t=100; t2 remains at baseline until it also changes.
    assert.equal(kernel.sample(t1, 100, concatRows([rowLo]), nodes, 2).status, STATUS_OK);
    const t1Mid = kernel.sample(t1, 300, concatRows([rowLo]), nodes, 2);
    const t2Still = kernel.sample(t2, 300, concatRows([rowHi]), nodes, 2);
    assert.equal(t1Mid.status, STATUS_OK);
    assert.equal(t2Still.status, STATUS_OK);
    // t2 sees the change as its first transition start -> from value 1 (0 elapsed at 300ms).
    const t2Start = kernel.sample(t2, 300, concatRows([rowLo]), nodes, 2);
    assert.equal(t2Start.status, STATUS_OK);
    const t1Doc = decodeUst1Doc(encodeUst1Doc(docT));
    const op1 = decodeSampleRow(t1Mid.rows[0], outputTables(t1Doc, t1Mid.sideWords).tables).opacity;
    const op2 = decodeSampleRow(t2Start.rows[0], outputTables(t1Doc, t2Start.sideWords).tables).opacity;
    assert.ok(Math.abs(op1 - 0.5) < 1e-6, `t1 mid ${op1}`);
    assert.ok(Math.abs(op2 - 1.0) < 1e-6, `t2 start ${op2}`);
  } finally {
    toFree(kernel, [t1, t2]);
  }
});

function toFree(kernel, handles) {
  for (const h of handles) {
    if (kernel.openSessions.has(h)) kernel.freeSession(h);
  }
}

function makeTransition(pool) {
  // transition entry: property 'opacity', 0.4s linear (built via wasm.mjs constants).
  return {
    entryKind: 2,
    keyframesRef: 0,
    propertyId: pool.intern('opacity'),
    duration: Math.fround(0.4),
    delay: 0,
    easingKind: 1,
    easingKeyword: 1,
    bezierX1: 0, bezierY1: 0, bezierX2: 0, bezierY2: 0,
    stepsCount: 0, stepsPosition: 0,
    iterationKind: 0, iterationCount: 0,
    direction: 0, fillMode: 0, playState: 0,
    easingStops: [],
  };
}

test('failed multi-node sample leaves the transition registry and outputs untouched (atomicity)', async () => {
  const kernel = await setupKernel();
  const pool = makeStringPool();
  const doc = {
    animations: [{ entries: [makeTransition(pool)] }],
    strings: pool.strings,
  };
  const handle = kernel.newSession();
  try {
    assert.equal(kernel.setSideTablesDoc(handle, doc), STATUS_OK);
    const decoded = decodeUst1Doc(encodeUst1Doc(doc));
    const inputTables = decoded.tables;
    const nodes = concatRows([
      makeNodeRow({ nodeId: 1, styleRow: 0 }),
      makeNodeRow({ nodeId: 2, styleRow: 1 }),
    ]);
    const rowHi = makeStyleRow({ opacity: 1, animationsRef: 1 });
    const rowLo = makeStyleRow({ opacity: 0, animationsRef: 1 });
    // t=0: baselines for both nodes.
    let res = kernel.sample(handle, 0, concatRows([rowHi, rowHi]), nodes, 2);
    assert.equal(res.status, STATUS_OK);
    assert.ok(Math.abs(decodeSampleRow(res.rows[0], inputTables).opacity - 1) < 1e-6);
    // t=100: node1 changes to opacity 0 (would start a track); node2's style
    // row has unsupported schema rev 4 -> status 6. The failed call must not
    // advance the persistent registry nor replace outputs.
    const badRow2 = makeStyleRow({ opacity: 1, animationsRef: 1 });
    badRow2[0] = 4;
    res = kernel.sample(handle, 100, concatRows([rowLo, badRow2]), nodes, 2);
    assert.equal(res.status, STATUS_INVALID_STYLE_ROWS);
    assert.equal(res.lastStatus, STATUS_INVALID_STYLE_ROWS);
    assert.equal(kernel.exports.air_anim_styles_count(handle), 2, 'previous output rows retained');
    const retainedPtr = kernel.exports.air_anim_styles_ptr(handle);
    const retained = new Uint32Array(kernel.exports.memory.buffer, retainedPtr, 128).slice();
    assert.ok(Math.abs(decodeSampleRow(retained, inputTables).opacity - 1) < 1e-6, 'previous output values retained');
    // t=300: valid frame. Atomic failure means node1's track starts at t=300
    // (elapsed 0 -> from=1); a non-atomic call started it at t=100 and would
    // return 0.5 here.
    res = kernel.sample(handle, 300, concatRows([rowLo, rowHi]), nodes, 2);
    assert.equal(res.status, STATUS_OK);
    let opacity = decodeSampleRow(res.rows[0], outputTables(decoded, res.sideWords).tables).opacity;
    assert.ok(Math.abs(opacity - 1) < 1e-6, `t=300 opacity ${opacity}`);
    // t=500: elapsed 200/400 of the track started at t=300 -> 0.5.
    res = kernel.sample(handle, 500, concatRows([rowLo, rowHi]), nodes, 2);
    assert.equal(res.status, STATUS_OK);
    opacity = decodeSampleRow(res.rows[0], outputTables(decoded, res.sideWords).tables).opacity;
    assert.ok(Math.abs(opacity - 0.5) < 1e-6, `t=500 opacity ${opacity}`);
  } finally {
    kernel.freeSession(handle);
  }
});

test('input staging: zero bytes returns a valid pointer; cap enforced', async () => {
  const kernel = await setupKernel();
  const ex = kernel.exports;
  const zeroPtr = ex.air_anim_input_ensure(0);
  assert.notEqual(zeroPtr, 0);
  const ptr = ex.air_anim_input_ensure(64);
  assert.notEqual(ptr, 0);
  assert.equal(ex.air_anim_input_ensure(64 * 1024 * 1024 + 1), 0);
  assert.equal(ex.air_anim_input_ensure(0xffffffff), 0);
  assert.equal(ex.air_anim_abi_version(), 1);
});
