import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import {
  decodeUst1,
  decodeUst1FrozenShared,
  encodeUst1,
} from '../../src/air-contracts/ust1-codec.mjs';
import { createSideTables } from '../../src/air-contracts/style-side-tables-core.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

function loadBaselineCodec() {
  let source;
  for (const ref of ['4f16ed153ee3b1dd972c0133d7fb5ebdb58602cb', 'HEAD']) {
    try {
      source = execFileSync('git', ['show', `${ref}:src/air-contracts/ust1-codec.mjs`], { cwd: ROOT, encoding: 'utf8' });
      break;
    } catch {
      source = null;
    }
  }
  assert.ok(source && source.length > 0, 'baseline ust1-codec.mjs source must be readable from git');
  const rewritten = source.replace(
    /from\s+(['"])(\.[^'"]+)\1/g,
    (_, quote, specifier) => `from ${quote}${new URL(specifier, pathToFileURL(path.join(ROOT, 'src', 'air-contracts', 'ust1-codec.mjs'))).href}${quote}`,
  );
  return import(`data:text/javascript;base64,${Buffer.from(rewritten, 'utf8').toString('base64')}`);
}

const baseline = await loadBaselineCodec();

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const STRING_PIECES = [
  'alpha', 'beta_gamma', 'res://img.png', 'Inter', '中文测试', '🚀🎨😀', 'éüñ', 'a'.repeat(65),
  'zz', '', '日本語のテキスト', '𝄞 musical', 'plain-ascii-0123456789',
];

function randomString(rnd, i) {
  const pieces = 1 + Math.floor(rnd() * 3);
  let s = '';
  for (let k = 0; k < pieces; k += 1) s += STRING_PIECES[Math.floor(rnd() * STRING_PIECES.length)];
  if (rnd() < 0.5) s += `_${i}`;
  if (rnd() < 0.15) s = 'x'.repeat(200 + Math.floor(rnd() * 300));
  return s;
}

function randInt(rnd, lo, hi) {
  return lo + Math.floor(rnd() * (hi - lo + 1));
}

function randF32(rnd) {
  return Math.round((rnd() * 200 - 100) * 4) / 4;
}

function makeDoc(rnd, seed) {
  const strings = [];
  const count = randInt(rnd, 0, 24);
  for (let i = 0; i < count; i += 1) strings.push(randomString(rnd, i));
  const uniqueStrings = [...new Set(strings)];
  const sid = () => (uniqueStrings.length === 0 ? 0 : 1 + Math.floor(rnd() * uniqueStrings.length));
  const len = (unit) => ({ value: unit === 0 ? 0 : randF32(rnd), unit });
  const tables = createSideTables();
  const nGrad = randInt(rnd, 0, 6);
  for (let i = 0; i < nGrad; i += 1) {
    const stops = [];
    const sc = randInt(rnd, 1, 3);
    for (let k = 0; k < sc; k += 1) stops.push({ offset: len(2), color: [rnd(), rnd(), rnd(), rnd()] });
    tables.gradients.push({
      kind: randInt(rnd, 1, 6),
      angle: len(1),
      center: { x: len(2), y: len(2) },
      end: { x: len(0), y: len(0) },
      shape: randInt(rnd, 0, 2),
      sizeKind: randInt(rnd, 0, 5),
      sizeX: len(2),
      sizeY: len(2),
      stops,
    });
  }
  const nImg = randInt(rnd, 0, 6);
  for (let i = 0; i < nImg; i += 1) {
    tables.images.push({
      resourceId: sid(),
      intrinsicWidth: randF32(rnd) + 200,
      intrinsicHeight: randF32(rnd) + 200,
      objectFit: randInt(rnd, 0, 4),
      objectPositionX: { kind: randInt(rnd, 0, 2), keyword: 1, unit: randInt(rnd, 0, 1), value: randF32(rnd) },
      objectPositionY: { kind: randInt(rnd, 0, 2), keyword: 0, unit: randInt(rnd, 0, 1), value: randF32(rnd) },
    });
  }
  const nText = randInt(rnd, 0, 6);
  for (let i = 0; i < nText; i += 1) {
    tables.textExtras.push({
      hasTextStroke: rnd() < 0.5,
      textStrokeWidth: Math.abs(randF32(rnd)),
      textStrokeColor: [rnd(), rnd(), rnd(), 1],
      hasTextFillColor: rnd() < 0.5,
      textFillColor: [rnd(), rnd(), rnd(), 1],
      fontVariantNumericMask: 0,
      fontFamilyId: sid(),
      fontStyle: randInt(rnd, 0, 3),
      whiteSpace: randInt(rnd, 0, 2),
      wordBreak: randInt(rnd, 0, 2),
      overflowWrap: randInt(rnd, 0, 2),
      flexBasisKind: 0,
      flexBasisValue: 0,
      flexBasisPxTerm: 0,
    });
  }
  const nGrid = randInt(rnd, 0, 4);
  for (let i = 0; i < nGrid; i += 1) {
    const tracks = [];
    const tc = randInt(rnd, 1, 3);
    for (let k = 0; k < tc; k += 1) {
      tracks.push({
        kind: 2,
        unit: 1,
        value: randInt(rnd, 0, 50) + 0.5 * k,
        countKind: 0,
        count: 0,
        min: null,
        max: null,
        fitValue: null,
        tracks: [],
        nameIds: [],
      });
    }
    tables.gridTracks.push({
      axis: randInt(rnd, 1, 2),
      tracks,
      columnTracks: [],
      rowTracks: [],
      autoFlow: 0,
      columnStart: { kind: 0, value: 0, name: 0 },
      columnEnd: { kind: 0, value: 0, name: 0 },
      rowStart: { kind: 0, value: 0, name: 0 },
      rowEnd: { kind: 0, value: 0, name: 0 },
      flags: 0,
      autoColumns: [],
      autoRows: [],
    });
  }
  return { tables, strings: uniqueStrings, styleCount: seed % 97 };
}

function assertBytesEqual(a, b, label) {
  assert.equal(a.length, b.length, `${label}: byte length`);
  for (let i = 0; i < a.length; i += 1) assert.equal(a[i], b[i], `${label}: byte ${i}`);
}

test('M967 encode/decode parity with baseline module across randomized documents', () => {
  for (let seed = 1; seed <= 40; seed += 1) {
    const rnd = mulberry32(seed * 2654435761);
    const doc = makeDoc(rnd, seed);
    for (const canonical of [false, true]) {
      let curBytes;
      let baseBytes;
      try {
        curBytes = encodeUst1(doc, { canonical });
      } catch (err) {
        assert.throws(() => baseline.encodeUst1(doc, { canonical }), (bErr) => bErr.constructor === err.constructor && bErr.message === err.message);
        continue;
      }
      baseBytes = baseline.encodeUst1(doc, { canonical });
      assertBytesEqual(curBytes, baseBytes, `seed ${seed} canonical=${canonical} encode`);
      const curDecoded = decodeUst1(curBytes);
      const baseDecoded = baseline.decodeUst1(baseBytes);
      assert.deepStrictEqual(curDecoded, baseDecoded, `seed ${seed} canonical=${canonical} decode`);
      assertBytesEqual(encodeUst1(curDecoded, { canonical }), baseBytes, `seed ${seed} canonical=${canonical} re-encode`);
    }
  }
});

test('M967 unaligned and offset views match baseline decode output', () => {
  const rnd = mulberry32(0x967abc);
  const doc = makeDoc(rnd, 7);
  const bytes = encodeUst1(doc);
  const base = baseline.decodeUst1(bytes);
  for (const offset of [1, 2, 3, 4, 5]) {
    const backing = new Uint8Array(offset + bytes.length + 3);
    backing.fill(0x5a);
    backing.set(bytes, offset);
    const view = backing.subarray(offset, offset + bytes.length);
    assert.deepStrictEqual(decodeUst1(view), base, `offset ${offset}`);
    const shared = decodeUst1FrozenShared(view);
    assert.deepStrictEqual(shared, base, `offset ${offset} frozen shared`);
    assert.equal(Object.isFrozen(shared), true);
  }
});

test('M967 corrupted streams throw identical error class and message as baseline', () => {
  const rnd = mulberry32(0x5151);
  const doc = makeDoc(rnd, 11);
  doc.tables.images.push({
    resourceId: 0, intrinsicWidth: 10, intrinsicHeight: 20, objectFit: 0,
    objectPositionX: { kind: 0, keyword: 0, unit: 0, value: 0 },
    objectPositionY: { kind: 0, keyword: 0, unit: 0, value: 0 },
  });
  const valid = encodeUst1(doc);
  const variants = [];
  variants.push(new Uint8Array(0));
  variants.push(valid.subarray(0, valid.length - 4));
  variants.push(valid.subarray(0, 32));
  for (let i = 0; i < 12; i += 1) {
    const copy = valid.slice();
    copy[randInt(rnd, 0, copy.length - 1)] ^= 1 << randInt(rnd, 0, 7);
    variants.push(copy);
  }
  const badMagic = valid.slice();
  badMagic[0] = 0x00;
  variants.push(badMagic);
  const truncated = valid.slice(0, Math.max(4, Math.floor(valid.length / 2) & ~3));
  variants.push(truncated);
  let errorsCompared = 0;
  for (const [i, bytes] of variants.entries()) {
    let baseErr = null;
    let curErr = null;
    try { baseline.decodeUst1(bytes); } catch (err) { baseErr = err; }
    try { decodeUst1(bytes); } catch (err) { curErr = err; }
    if (baseErr === null) {
      assert.equal(curErr, null, `variant ${i} must decode like baseline`);
      continue;
    }
    assert.ok(curErr !== null, `variant ${i} must throw like baseline`);
    assert.equal(curErr.constructor.name, baseErr.constructor.name, `variant ${i} error class`);
    assert.equal(curErr.message, baseErr.message, `variant ${i} error message`);
    errorsCompared += 1;
  }
  assert.ok(errorsCompared >= 12, `expected most corrupted variants to throw, got ${errorsCompared}`);
});

test('M967 string pool edge encodings round-trip identically to baseline', () => {
  const strings = [
    'ascii-only-string',
    '中文混合🚀emoji🎨test',
    'é'.repeat(5000),
    'a'.repeat(5000),
    '',
    'z',
    '𝄞𝄞𝄞',
  ];
  const tables = createSideTables();
  const bytes = encodeUst1({ tables, strings, styleCount: 3 });
  const cur = decodeUst1(bytes);
  const base = baseline.decodeUst1(bytes);
  assert.deepStrictEqual(cur, base);
  assert.deepStrictEqual(cur.strings, base.strings);
  assertBytesEqual(encodeUst1(cur), bytes, 're-encode');
});
