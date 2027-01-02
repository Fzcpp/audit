import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import * as currentPublic from '../../src/air-runtime/anim-kernel-adapter.mjs';

const BASELINE_SHA = '1293d9dff79435cd2d29ac95c97923dddbc3351c';
const rootDir = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const outDir = join(rootDir, 'out');
const EXTRA_EXPORT = '\nexport { writeStyleRowsInto as __writeStyleRowsIntoForTest };\n';

let mirrorRoot = null;
let baseMod = null;
let currMod = null;

function loadMirror() {
  mkdirSync(outDir, { recursive: true });
  mirrorRoot = mkdtempSync(join(outDir, 'anim-row-pack-baseline-'));
  try {
    const baseSrcDir = join(mirrorRoot, 'base', 'src');
    const currSrcDir = join(mirrorRoot, 'curr', 'src');
    cpSync(join(rootDir, 'src'), baseSrcDir, { recursive: true });
    cpSync(join(rootDir, 'src'), currSrcDir, { recursive: true });
    const baseAdapterPath = join(baseSrcDir, 'air-runtime', 'anim-kernel-adapter.mjs');
    const currAdapterPath = join(currSrcDir, 'air-runtime', 'anim-kernel-adapter.mjs');
    const baselineSource = execFileSync(
      'git',
      ['show', `${BASELINE_SHA}:src/air-runtime/anim-kernel-adapter.mjs`],
      { cwd: rootDir, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 },
    );
    writeFileSync(baseAdapterPath, `${baselineSource}\n${EXTRA_EXPORT}`, 'utf8');
    writeFileSync(
      currAdapterPath,
      `${readFileSync(join(rootDir, 'src', 'air-runtime', 'anim-kernel-adapter.mjs'), 'utf8')}\n${EXTRA_EXPORT}`,
      'utf8',
    );
    return Promise.all([
      import(pathToFileURL(baseAdapterPath).href),
      import(pathToFileURL(currAdapterPath).href),
    ]).then(([b, c]) => {
      baseMod = b;
      currMod = c;
    });
  } catch (error) {
    cleanupMirror();
    throw error;
  }
}

function cleanupMirror() {
  if (mirrorRoot !== null) {
    rmSync(mirrorRoot, { recursive: true, force: true });
    mirrorRoot = null;
  }
}

test.before(async () => {
  await loadMirror();
});

test.after(() => {
  cleanupMirror();
});

function makeRow(seed) {
  const row = new Uint32Array(128);
  for (let w = 0; w < 128; w += 1) row[w] = (seed * 2654435761 + w * 40503) >>> 0;
  row[0] = seed >>> 0;
  return row;
}

function toPlainRow(row) {
  return Array.from(row, (v, i) => (i % 7 === 0 ? -v : v));
}

function makeMixedRows(count = 4) {
  const r0 = makeRow(11);
  const r1 = toPlainRow(makeRow(22));
  const r2 = makeRow(33);
  const r3 = toPlainRow(makeRow(44));
  const r4 = makeRow(55);
  return [r0, r1, r2, r3, r4].slice(0, count);
}

function captureRun(fn) {
  try {
    return { ok: true, value: fn() };
  } catch (error) {
    return {
      ok: false,
      code: error && error.code,
      message: error && error.message,
      name: error && error.name,
    };
  }
}

function assertSameOutcome(actual, expected, label) {
  assert.equal(actual.ok, expected.ok, `${label}: ok flag`);
  if (expected.ok) {
    assert.equal(actual.value, expected.value, `${label}: return value`);
  } else {
    assert.equal(actual.code, expected.code, `${label}: error code`);
    assert.equal(actual.message, expected.message, `${label}: error message`);
    assert.equal(actual.name, expected.name, `${label}: error name`);
  }
}

test('M1060 public export surface matches pinned baseline and writeStyleRowsInto stays private', () => {
  assert.deepEqual(Object.keys(currentPublic).sort(), Object.keys(baseMod).filter((k) => k !== '__writeStyleRowsIntoForTest').sort());
  assert.equal(Object.prototype.hasOwnProperty.call(currentPublic, 'writeStyleRowsInto'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(currentPublic, '__writeStyleRowsIntoForTest'), false);
  assert.equal(typeof currMod.__writeStyleRowsIntoForTest, 'function');
});

test('M1060 packStyleRows and writeStyleRowsInto match mixed Uint32Array/Array rows word-for-word', () => {
  const inputs = [
    undefined,
    null,
    [],
    makeMixedRows(3),
    makeMixedRows(5),
    makeRow(77),
    makeRow(88).slice(),
  ];
  const flat = new Uint32Array(256);
  flat.set(makeRow(101), 0);
  flat.set(makeRow(202), 128);
  inputs.push(flat);

  for (let i = 0; i < inputs.length; i += 1) {
    const rows = inputs[i];
    const expectedPacked = baseMod.packStyleRows(rows);
    const actualPacked = currentPublic.packStyleRows(rows);
    assert.deepEqual(actualPacked, expectedPacked, `packStyleRows case ${i}`);
    assert.ok(actualPacked instanceof Uint32Array);

    const expectedOut = new Uint32Array(Math.max(expectedPacked.length + 16, 16)).fill(0xdeadbeef);
    const actualOut = new Uint32Array(expectedOut.length).fill(0xdeadbeef);
    const expectedRes = captureRun(() => baseMod.__writeStyleRowsIntoForTest(rows, expectedOut));
    const actualRes = captureRun(() => currMod.__writeStyleRowsIntoForTest(rows, actualOut));
    assertSameOutcome(actualRes, expectedRes, `writeStyleRowsInto case ${i}`);
    assert.deepEqual(actualOut, expectedOut, `writeStyleRowsInto out words case ${i}`);
  }
});

test('M1060 writeStyleRowsInto capacity boundaries: exact, +10, -10, 1-row capacity for 2 rows, and 0', () => {
  const rows = [makeRow(1), toPlainRow(makeRow(2)), makeRow(3)];
  const capacities = [
    rows.length * 128,
    rows.length * 128 + 10,
    rows.length * 128 - 10,
    128,
    128 + 37,
    0,
    64,
  ];
  for (const cap of capacities) {
    const baseOut = new Uint32Array(cap).fill(0x12345678);
    const currOut = new Uint32Array(cap).fill(0x12345678);
    const baseRes = captureRun(() => baseMod.__writeStyleRowsIntoForTest(rows, baseOut));
    const currRes = captureRun(() => currMod.__writeStyleRowsIntoForTest(rows, currOut));
    assertSameOutcome(currRes, baseRes, `capacity ${cap}`);
    assert.equal(currRes.ok, true);
    assert.equal(currRes.value, rows.length * 128, `capacity ${cap} returns full logical word count`);
    assert.deepEqual(currOut, baseOut, `capacity ${cap} written bytes + tail sentinel`);
  }

  const twoRows = [makeRow(901), makeRow(902)];
  const outOneRow = new Uint32Array(128).fill(0xa5a5a5a5);
  const baseOneRow = new Uint32Array(128).fill(0xa5a5a5a5);
  const baseRes = captureRun(() => baseMod.__writeStyleRowsIntoForTest(twoRows, baseOneRow));
  const currRes = captureRun(() => currMod.__writeStyleRowsIntoForTest(twoRows, outOneRow));
  assertSameOutcome(currRes, baseRes, '1-row capacity with 2 rows');
  assert.equal(currRes.ok, true);
  assert.equal(currRes.value, 256);
  assert.deepEqual(Array.from(outOneRow), Array.from(twoRows[0]), 'first 128 words hold row 0');
  assert.deepEqual(outOneRow, baseOneRow);
});

test('M1060 invalid rows at index 0/1/middle/last preserve exact error and prior-row side effects', () => {
  const badValues = [
    null,
    undefined,
    42,
    'not-a-row',
    { length: 128 },
    new Float32Array(128),
    makeRow(5).slice(0, 127),
    [...makeRow(6), 0],
    new Uint32Array(127),
    new Uint32Array(129),
    Array.from({ length: 129 }, (_, w) => w),
  ];
  const positions = [0, 1, 2, 4];

  for (const pos of positions) {
    for (let b = 0; b < badValues.length; b += 1) {
      const rows = [makeRow(10), toPlainRow(makeRow(20)), makeRow(30), toPlainRow(makeRow(40)), makeRow(50)];
      rows[pos] = badValues[b];

      for (const cap of [5 * 128, 5 * 128 + 10, 5 * 128 - 10]) {
        const baseOut = new Uint32Array(cap).fill(0xcafebabe);
        const currOut = new Uint32Array(cap).fill(0xcafebabe);
        const baseRes = captureRun(() => baseMod.__writeStyleRowsIntoForTest(rows, baseOut));
        const currRes = captureRun(() => currMod.__writeStyleRowsIntoForTest(rows, currOut));
        assertSameOutcome(currRes, baseRes, `invalid at ${pos} bad=${b} cap=${cap}`);
        assert.equal(currRes.ok, false, `expected throw at pos ${pos}`);
        assert.equal(currRes.code, baseMod.ANIM_KERNEL_ERROR.INVALID_STYLE_ROWS);
        assert.deepEqual(currOut, baseOut, `partial write side effect at pos ${pos} bad=${b} cap=${cap}`);
        for (let r = 0; r < pos; r += 1) {
          const rowArr = Array.from(rows[r], (v) => v >>> 0);
          assert.deepEqual(Array.from(currOut.slice(r * 128, (r + 1) * 128)), rowArr, `prior row ${r} written`);
        }
      }
    }
  }
});
