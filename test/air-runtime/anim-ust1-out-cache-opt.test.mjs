import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import {
  decodeOutputSideTables as curDecode,
  createAnimKernelAdapter,
  encodeKey1Keyframes,
  packUst1SideTables,
} from '../../src/air-runtime/anim-kernel-adapter.mjs';
import { decodeUst1FrozenShared, encodeUst1 } from '../../src/air-contracts/ust1-codec.mjs';
import { createSideTables } from '../../src/air-contracts/style-side-tables-core.mjs';

const BASELINE_SHA = '9922440ad2dec813b644256daa0a2d1833246a9d';
const rootDir = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const outDir = join(rootDir, 'out');
const WASM_BYTES = new Uint8Array(readFileSync(new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url)));

let mirrorDir = null;
let baseDecode = null;
let baseCreateAdapter = null;
let cleanupBaseline = () => {};

function loadBaseline() {
  mkdirSync(outDir, { recursive: true });
  const parent = mkdtempSync(join(outDir, 'anim-ust1-out-cache-baseline-'));
  mirrorDir = parent;
  cleanupBaseline = () => {
    if (mirrorDir !== null) {
      rmSync(mirrorDir, { recursive: true, force: true });
      mirrorDir = null;
    }
  };
  try {
    cpSync(join(rootDir, 'src'), join(parent, 'src'), { recursive: true });
    const baselineSource = execFileSync(
      'git',
      ['show', `${BASELINE_SHA}:src/air-runtime/anim-kernel-adapter.mjs`],
      { cwd: rootDir, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 },
    );
    const baselinePath = join(parent, 'src', 'air-runtime', 'anim-kernel-adapter.mjs');
    writeFileSync(baselinePath, baselineSource, 'utf8');
    return import(pathToFileURL(baselinePath).href).then((mod) => {
      baseDecode = mod.decodeOutputSideTables;
      baseCreateAdapter = mod.createAnimKernelAdapter;
    });
  } catch (error) {
    cleanupBaseline();
    throw error;
  }
}

test.before(async () => {
  try {
    await loadBaseline();
  } catch (error) {
    cleanupBaseline();
    throw error;
  }
});

test.after(() => {
  cleanupBaseline();
});

function makeTransform(offsetX = 0) {
  return {
    matrix: [1, 0, 0, 1, offsetX, -offsetX],
    originX: { unit: 0, value: 0, pxTerm: 0 },
    originY: { unit: 0, value: 0, pxTerm: 0 },
    originZ: { unit: 0, value: 0, pxTerm: 0 },
    translatePercentX: 0,
    translatePercentY: 0,
    perspective: { unit: 0, value: 0, pxTerm: 0 },
  };
}

function makeUst1Bytes(label, transformCount = 6, salt = 0) {
  const tables = createSideTables();
  const strings = [`${label}-pool-0`, `${label}-pool-1`];
  for (let i = 0; i < transformCount; i += 1) {
    tables.transforms.push(makeTransform(i * 10 + salt));
    if (i % 3 === 0) strings.push(`${label}-extra-${i}`);
  }
  return encodeUst1({ tables, strings, styleCount: transformCount }, { canonical: false });
}

function wordsFromBytes(bytes) {
  return new Uint32Array(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength));
}

function assertDeepFrozen(value, seen = new Set()) {
  if (value === null || typeof value !== 'object') return;
  if (seen.has(value)) return;
  seen.add(value);
  assert.ok(Object.isFrozen(value), 'expected deeply frozen node');
  for (const key of Object.keys(value)) assertDeepFrozen(value[key], seen);
}

function captureError(fn) {
  try {
    fn();
  } catch (error) {
    return error;
  }
  return null;
}

test('UST1OUTCACHEOPT baseline returns identical frozen reference for identical bytes and adapter matches baseline', () => {
  const bytesA1 = makeUst1Bytes('alpha', 8, 1);
  const bytesA2 = makeUst1Bytes('alpha', 8, 1);
  assert.notEqual(bytesA1, bytesA2);
  const b1 = baseDecode(bytesA1);
  const b2 = baseDecode(bytesA2);
  assert.equal(b1, b2, 'baseline decodeOutputSideTables returns === for identical bytes');
  assertDeepFrozen(b1);

  const c1 = curDecode(bytesA1);
  assert.equal(c1, c1, 'self identity sanity');
  assertDeepStrictEqualDoc(c1, b1);
  assert.equal(c1, decodeUst1FrozenShared(bytesA2), 'adapter result is the shared decodeUst1FrozenShared reference');
});

function assertDeepStrictEqualDoc(actual, expected) {
  assert.deepStrictEqual(actual, expected);
  assertDeepFrozen(actual);
}

test('UST1OUTCACHEOPT 100 consecutive identical Uint32Array inputs return === same reference and match baseline', () => {
  const bytes = makeUst1Bytes('repeat100', 40, 7);
  const words = wordsFromBytes(bytes);
  const expected = baseDecode(bytes);
  const first = curDecode(words);
  assertDeepStrictEqualDoc(first, expected);
  assert.equal(first, decodeUst1FrozenShared(bytes));

  for (let i = 0; i < 100; i += 1) {
    const input = i % 2 === 0 ? words : words.slice();
    const out = curDecode(input);
    assert.equal(out, first, `iteration ${i} returns the same reference`);
    assert.deepStrictEqual(out, expected);
  }
});

test('UST1OUTCACHEOPT interleaved A/B/A/B and same-length C streams never cross-contaminate cache', () => {
  const bytesA = makeUst1Bytes('streamA', 12, 3);
  const bytesB = makeUst1Bytes('streamB', 27, 9);
  const bytesC = makeUst1Bytes('streamC', 12, 3);
  assert.equal(bytesA.length, bytesC.length, 'A and C have identical byte/word length');
  const wordsA = wordsFromBytes(bytesA);
  const wordsB = wordsFromBytes(bytesB);
  const wordsC = wordsFromBytes(bytesC);

  const expectedA = baseDecode(bytesA);
  const expectedB = baseDecode(bytesB);
  const expectedC = baseDecode(bytesC);
  assert.notDeepStrictEqual(expectedA, expectedC);

  for (let i = 0; i < 80; i += 1) {
    assert.deepStrictEqual(curDecode(i % 2 === 0 ? wordsA.slice() : wordsA), expectedA);
    assert.deepStrictEqual(curDecode(i % 2 === 0 ? bytesB : wordsB.slice()), expectedB);
    assert.deepStrictEqual(curDecode(wordsC.slice()), expectedC);
    assert.deepStrictEqual(curDecode(wordsA), expectedA);
    assert.deepStrictEqual(curDecode(wordsB), expectedB);
  }
  assert.equal(curDecode(wordsA), curDecode(wordsA.slice()), 'hot A stays reference-identical');
  assert.equal(curDecode(wordsB), curDecode(wordsB.slice()), 'hot B stays reference-identical');
});

test('UST1OUTCACHEOPT byteOffset Uint32Array and Uint8Array subviews isolate distinct content and ignore buffer identity', () => {
  const bytesA = makeUst1Bytes('subA', 15, 4);
  const bytesB = makeUst1Bytes('subB', 15, 99);
  const wordsA = wordsFromBytes(bytesA);
  const wordsB = wordsFromBytes(bytesB);

  const backingA = new Uint32Array(wordsA.length + 16);
  backingA.fill(0xdeadbeef);
  backingA.set(wordsA, 5);
  const backingB = new Uint32Array(wordsB.length + 16);
  backingB.fill(0xcafebabe);
  backingB.set(wordsB, 5);

  const viewA = new Uint32Array(backingA.buffer, 5 * 4, wordsA.length);
  const viewB = new Uint32Array(backingB.buffer, 5 * 4, wordsB.length);
  assert.equal(viewA.byteOffset, 20);
  assert.equal(viewA.byteLength, bytesA.byteLength);

  const outA = curDecode(viewA);
  const outB = curDecode(viewB);
  assert.deepStrictEqual(outA, baseDecode(bytesA));
  assert.deepStrictEqual(outB, baseDecode(bytesB));
  assert.notDeepStrictEqual(outA, outB, 'different subview contents produce different results');
  assert.equal(curDecode(viewB), outB);
  assert.equal(curDecode(viewA), outA);

  const otherBacking = new Uint32Array(wordsA.length + 40);
  otherBacking.set(wordsA, 11);
  const shiftedView = new Uint32Array(otherBacking.buffer, 11 * 4, wordsA.length);
  assert.equal(curDecode(shiftedView), outA, 'same content at different byteOffset in another buffer hits by content');

  const byteBacking = new Uint8Array(bytesB.length + 13);
  byteBacking.fill(0x5a);
  byteBacking.set(bytesB, 7);
  const oddOffsetBytes = new Uint8Array(byteBacking.buffer, 7, bytesB.length);
  assert.deepStrictEqual(curDecode(oddOffsetBytes), baseDecode(bytesB));

  const dataViewBacking = new Uint8Array(bytesA.length + 10);
  dataViewBacking.set(bytesA, 3);
  assert.deepStrictEqual(curDecode(new DataView(dataViewBacking.buffer, 3, bytesA.length)), baseDecode(bytesA));
  assert.equal(curDecode(new Uint8Array(0)), null);
  assert.equal(curDecode(new Uint32Array(0)), null);
  assert.equal(curDecode(null), null);
  assert.equal(curDecode(undefined), null);
});

test('UST1OUTCACHEOPT in-place word mutation invalidates content match and never serves stale value', () => {
  const bytesA = makeUst1Bytes('mutA', 20, 2);
  const bytesB = makeUst1Bytes('mutB', 20, 55);
  assert.equal(bytesA.length, bytesB.length);
  const wordsA = wordsFromBytes(bytesA);
  const wordsB = wordsFromBytes(bytesB);

  const before = curDecode(wordsA);
  assert.deepStrictEqual(before, baseDecode(bytesA));
  wordsA.set(wordsB);
  const after = curDecode(wordsA);
  assert.deepStrictEqual(after, baseDecode(bytesB));
  assert.notDeepStrictEqual(after, before);
});

test('UST1OUTCACHEOPT malformed inputs throw identical error name/code/message and are never cached', () => {
  const validBytes = makeUst1Bytes('badCase', 10, 5);
  const badMagic = wordsFromBytes(validBytes);
  badMagic[0] = 0x12345678;

  const badVersion = wordsFromBytes(validBytes);
  badVersion[1] = 999;

  const badChecksum = wordsFromBytes(validBytes);
  badChecksum[badChecksum.length - 1] ^= 0x40;

  const badTotalWords = new Uint32Array(wordsFromBytes(validBytes).length + 4);
  badTotalWords.set(wordsFromBytes(validBytes), 0);

  const trunc = new Uint32Array(16);
  const oneWord = new Uint32Array([0x31545355]);

  const malformedWords = [trunc, oneWord, badMagic, badVersion, badChecksum, badTotalWords];
  for (const input of malformedWords) {
    const bErr1 = captureError(() => baseDecode(input));
    const cErr1 = captureError(() => curDecode(input));
    const bErr2 = captureError(() => baseDecode(input.slice()));
    const cErr2 = captureError(() => curDecode(input.slice()));
    assert.ok(bErr1 !== null && cErr1 !== null, 'both baseline and current throw');
    assert.equal(cErr1.name, bErr1.name);
    assert.equal(cErr1.code, bErr1.code);
    assert.equal(cErr1.message, bErr1.message);
    assert.equal(cErr2.message, bErr2.message);
    assert.equal(cErr2.code, bErr2.code);
  }

  for (const badBytes of [new Uint8Array(3), new Uint8Array([1, 2, 3, 4, 5]), new DataView(new ArrayBuffer(6))]) {
    const bErr = captureError(() => baseDecode(badBytes));
    const cErr = captureError(() => curDecode(badBytes));
    assert.ok(bErr !== null && cErr !== null);
    assert.equal(cErr.name, bErr.name);
    assert.equal(cErr.code, bErr.code);
    assert.equal(cErr.message, bErr.message);
  }

  for (const badType of [123, 'ust1', { words: 1 }]) {
    const bErr = captureError(() => baseDecode(badType));
    const cErr = captureError(() => curDecode(badType));
    assert.ok(bErr !== null && cErr !== null);
    assert.equal(cErr.name, bErr.name);
    assert.equal(cErr.code, bErr.code);
    assert.equal(cErr.message, bErr.message);
  }

  const reusable = new Uint32Array(badMagic);
  for (let round = 0; round < 3; round += 1) {
    const e1 = captureError(() => curDecode(reusable));
    const eb1 = captureError(() => baseDecode(reusable));
    assert.ok(e1 !== null);
    assert.equal(e1.message, eb1.message);
    reusable.set(wordsFromBytes(validBytes));
    assert.deepStrictEqual(curDecode(reusable), baseDecode(validBytes));
    reusable.set(badMagic);
  }
});

test('UST1OUTCACHEOPT bounded LRU churn across >16 distinct streams stays correct and deep-frozen', () => {
  const streamBytes = [];
  for (let i = 0; i < 40; i += 1) streamBytes.push(makeUst1Bytes(`churn-${i}`, 8 + (i % 5), i));
  const streamWords = streamBytes.map(wordsFromBytes);
  const expected = streamBytes.map((b) => baseDecode(b));

  for (let round = 0; round < 3; round += 1) {
    for (let i = 0; i < streamWords.length; i += 1) {
      const out = curDecode(round % 2 === 0 ? streamWords[i] : streamWords[i].slice());
      assertDeepStrictEqualDoc(out, expected[i]);
    }
  }
  for (let i = streamWords.length - 1; i >= 0; i -= 1) {
    assert.deepStrictEqual(curDecode(streamWords[i]), expected[i]);
  }
});

test('UST1OUTCACHEOPT byte-budget eviction (>32MB cumulative) keeps results accurate', () => {
  const bigString = 'x'.repeat(64 * 1024);
  const tables = createSideTables();
  tables.transforms = Array.from({ length: 600 }, (_, i) => makeTransform(i));
  const baseStrings = Array.from({ length: 36 }, (_, i) => `${bigString.slice(0, 65520)}-${i}`);
  const oneBytes = encodeUst1({ tables, strings: baseStrings, styleCount: 0 }, { canonical: false });
  assert.ok(oneBytes.byteLength > 2 * 1024 * 1024, `expected >2MB stream, got ${oneBytes.byteLength}`);

  const variants = [];
  for (let i = 0; i < 20; i += 1) {
    const strings = baseStrings.slice();
    strings[0] = `${bigString}-${i}`;
    const bytes = encodeUst1({ tables, strings, styleCount: 0 }, { canonical: false });
    variants.push(wordsFromBytes(bytes));
  }
  for (const words of variants) {
    const out = curDecode(words);
    assert.deepStrictEqual(out, decodeUst1FrozenShared(new Uint8Array(words.buffer, words.byteOffset, words.byteLength)));
    assertDeepFrozen(out);
  }
});

test('UST1OUTCACHEOPT session.sample output side tables and overrides match baseline adapter on real wasm', () => {
  const curAdapter = createAnimKernelAdapter({ wasmBytes: WASM_BYTES });
  const baseAdapter = baseCreateAdapter({ wasmBytes: WASM_BYTES });
  const curSession = curAdapter.createSession();
  const baseSession = baseAdapter.createSession();
  try {
    const tables = createSideTables();
    const strings = ['spin'];
    tables.animations = [{
      entries: [{
        entryKind: 1, keyframesRef: 1, propertyId: 0,
        duration: 1000, delay: 0, easingKind: 1, easingKeyword: 1,
        bezierX1: 0, bezierY1: 0, bezierX2: 0, bezierY2: 0, stepsCount: 0, stepsPosition: 0,
        iterationKind: 1, iterationCount: 10, direction: 1, fillMode: 1, playState: 1, easingStops: [],
      }],
    }];
    tables.transforms = [makeTransform(0)];
    const ust1Words = packUst1SideTables({ tables, strings, styleCount: 0 });
    assert.ok(ust1Words.length > 0);

    curSession.setSideTables(ust1Words);
    baseSession.setSideTables(ust1Words);
    const animKeyframes = encodeKey1Keyframes({
      keyframes: [{
        name: 'spin',
        frames: [
          { offset: 0, timingFunction: 'linear', declarations: { transform: 'translateX(0px)' } },
          { offset: 1, timingFunction: 'linear', declarations: { transform: 'translateX(100px)' } },
        ],
      }],
    });
    curSession.setKeyframes(animKeyframes);
    baseSession.setKeyframes(animKeyframes);

    const f32 = new Float32Array(1);
    const u32 = new Uint32Array(f32.buffer);
    f32[0] = 1;
    const oneF32 = u32[0] >>> 0;
    const row = new Uint32Array(128);
    row[0] = 3;
    row[1] = 1;
    row[83] = 1;
    row[84] = oneF32;
    row[92] = oneF32;
    row[75] = 1;
    row[76] = oneF32;
    row[116] = 1;

    for (let f = 0; f < 20; f += 1) {
      const timeMs = (f % 4 === 0 ? 0 : f) * 50;
      const input = {
        timeMs,
        styleRows: [row],
        nodeRows: [{ nodeId: 1, styleRow: 0 }],
        flags: 1,
      };
      const cRes = curSession.sample(input);
      const bRes = baseSession.sample(input);
      assert.deepStrictEqual(cRes.rows, bRes.rows);
      assert.deepStrictEqual(cRes.sideTablesWords, bRes.sideTablesWords);
      if (cRes.sideTablesWords.length > 0) {
        assert.deepStrictEqual(curDecode(cRes.sideTablesWords), baseDecode(bRes.sideTablesWords));
      } else {
        assert.deepStrictEqual(cRes.sideTables, bRes.sideTables);
      }
    }
  } finally {
    curSession.dispose();
    baseSession.dispose();
  }
});

