import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import * as current from '../../src/air-font/font-asset.mjs';

const BASELINE_SHA = '131d7509a203f128c4ae5271bca90f2f9b2c4e43';
const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(here, '..', '..');

async function loadBaseline(t) {
  const source = execFileSync('git', ['show', `${BASELINE_SHA}:src/air-font/font-asset.mjs`], {
    cwd: repoRoot,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  });
  const dir = mkdtempSync(join(tmpdir(), 'font-asset-lookup-baseline-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'font-asset-baseline.mjs');
  writeFileSync(file, source, 'utf8');
  return import(pathToFileURL(file).href);
}

function fnv1a32(bytes, start = 0, end = bytes.length) {
  let hash = 0x811c9dc5;
  for (let i = start; i < end; i += 1) {
    hash ^= bytes[i];
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

function makeLcg(seed) {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state;
  };
}

const isSurrogate = (cp) => cp >= 0xd800 && cp <= 0xdfff;

function buildRawFaf1({
  version,
  unitsPerEm = 1000,
  fontSizePx = 16,
  pairs = [],
  kernPairs = [],
  coverage = [],
  prohibitStart = [],
  prohibitEnd = [],
  hasXHeight = true,
}) {
  const n = pairs.length;
  const k = kernPairs.length;
  const c = coverage.length;
  const ps = prohibitStart.length;
  const pe = prohibitEnd.length;
  const codepointsOffset = 128;
  const advancesOffset = codepointsOffset + 4 * n;
  const kernOffset = advancesOffset + 4 * n;
  const coverageOffset = kernOffset + 16 * k;
  const prohibitStartOffset = coverageOffset + 8 * c;
  const prohibitEndOffset = prohibitStartOffset + 8 * ps;
  const totalBytes = prohibitEndOffset + 8 * pe;

  const bytes = new Uint8Array(totalBytes);
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  bytes[0] = 0x46;
  bytes[1] = 0x41;
  bytes[2] = 0x46;
  bytes[3] = 0x31;
  dv.setUint32(4, version, true);
  const flags = (hasXHeight ? 1 : 0) | (k > 0 ? 2 : 0) | (c > 0 ? 4 : 0);
  dv.setUint32(8, flags, true);
  dv.setUint32(12, 128, true);
  dv.setUint32(16, totalBytes, true);
  dv.setUint32(20, 0, true);
  dv.setUint32(24, unitsPerEm, true);
  dv.setFloat32(28, fontSizePx, true);
  if (version === 1) {
    dv.setFloat32(32, 12, true);
    dv.setFloat32(36, 3, true);
    dv.setFloat32(40, 1, true);
    dv.setFloat32(44, hasXHeight ? 8 : 0, true);
  } else {
    dv.setFloat32(32, 800, true);
    dv.setFloat32(36, 200, true);
    dv.setFloat32(40, 40, true);
    if (hasXHeight) dv.setFloat32(44, 500, true);
    else dv.setUint32(44, 0xffffffff, true);
  }
  dv.setUint32(48, 0x12345678, true);
  dv.setUint32(52, n, true);
  dv.setUint32(56, 1, true);
  dv.setUint32(60, n, true);
  dv.setUint32(64, k, true);
  dv.setUint32(68, c, true);
  dv.setUint32(72, ps, true);
  dv.setUint32(76, pe, true);
  dv.setUint32(80, codepointsOffset, true);
  dv.setUint32(84, advancesOffset, true);
  dv.setUint32(88, kernOffset, true);
  dv.setUint32(92, coverageOffset, true);
  dv.setUint32(96, prohibitStartOffset, true);
  dv.setUint32(100, prohibitEndOffset, true);
  if (version === 2) {
    dv.setUint32(108, 1, true);
    dv.setUint32(112, 3, true);
    dv.setUint32(116, c > 0 ? 2 : 0, true);
  }

  for (let i = 0; i < n; i += 1) {
    dv.setUint32(codepointsOffset + i * 4, pairs[i][0], true);
    dv.setFloat32(advancesOffset + i * 4, pairs[i][1], true);
  }
  for (let i = 0; i < k; i += 1) {
    const off = kernOffset + i * 16;
    dv.setUint32(off, kernPairs[i][0], true);
    dv.setUint32(off + 4, kernPairs[i][1], true);
    dv.setFloat32(off + 8, kernPairs[i][2], true);
    dv.setUint32(off + 12, 0, true);
  }
  const writeIntervals = (list, offset) => {
    for (let i = 0; i < list.length; i += 1) {
      dv.setUint32(offset + i * 8, list[i][0], true);
      dv.setUint32(offset + i * 8 + 4, list[i][1], true);
    }
  };
  writeIntervals(coverage, coverageOffset);
  writeIntervals(prohibitStart, prohibitStartOffset);
  writeIntervals(prohibitEnd, prohibitEndOffset);

  if (version === 1) {
    dv.setUint32(104, fnv1a32(bytes, 128, totalBytes), true);
  } else {
    dv.setUint32(104, 0, true);
    dv.setUint32(104, fnv1a32(bytes, 0, totalBytes), true);
  }
  return bytes;
}

const COVERAGE = [
  [0x0020, 0x007e],
  [0x0100, 0x017f],
  [0x0800, 0x08ff],
  [0x4e00, 0x4eff],
  [0xc000, 0xd7f0],
  [0xe100, 0xefff],
  [0x10000, 0x101ff],
  [0x1f300, 0x1f5ff],
  [0x1f700, 0x1f7ff],
  [0x20000, 0x203ff],
  [0x10ff00, 0x10ffff],
];

function buildTables(scale = 2600) {
  const rand = makeLcg(0x9e3779b9);
  const cpSet = new Set([
    0, 1, 0x20, 0x21, 0x41, 0x42, 0x56, 0x7e, 0x7f, 0x80, 0x7ff, 0x800,
    0xd7ff, 0xe000, 0xffff, 0x10000, 0x10001, 0x1f600, 0x1f601, 0x1f64f,
    0x20000, 0x2ffff, 0x10fffe, 0x10ffff,
  ]);
  for (let i = 0; i < scale; i += 1) {
    const cp = rand() % 0x110000;
    if (!isSurrogate(cp)) cpSet.add(cp);
  }
  const cps = Array.from(cpSet).sort((a, b) => a - b);
  const pairs = cps.map((cp, i) => [cp, i % 7 === 0 ? 0 : (i % 97) * 8 + 0.25]);

  const pairSet = new Set();
  const kern = [];
  const addKern = (l, r) => {
    if (isSurrogate(l) || isSurrogate(r) || l > 0x10ffff || r > 0x10ffff || l < 0 || r < 0) return;
    const key = l * 0x110000 + r;
    if (pairSet.has(key)) return;
    pairSet.add(key);
    const value = ((pairSet.size % 23) - 11) || 3;
    kern.push([l, r, value]);
  };
  for (const l of [0x20, 0x41, 0x42, 0x56, 0x4e2d, 0x10000, 0x1f600, 0x10ffff]) {
    for (const r of [0x20, 0x41, 0x56, 0x4e2d, 0x10000, 0x1f600, 0x10ffff]) addKern(l, r);
  }
  for (let i = 0; i < 900; i += 1) {
    addKern(rand() % 0x110000, rand() % 0x110000);
  }
  kern.sort((a, b) => (a[0] - b[0]) || (a[1] - b[1]));
  return { pairs, kern };
}

function buildCodePointProbes(cps) {
  const probes = [
    -2, -1, 0, 1, 0x1f, 0x20, 0x7f, 0x80, 0x7ff, 0x800, 0xd7ff, 0xd800, 0xdfff,
    0xe000, 0xffff, 0x10000, 0x10fffe, 0x10ffff, 0x110000, 0x110001,
    0x7fffffff, 0x80000000, -0x80000000, 0x100000000,
    NaN, Infinity, -Infinity, 65.5, '65', null, undefined, true,
  ];
  for (const cp of cps) {
    probes.push(cp - 1, cp, cp + 1);
  }
  for (let cp = 0; cp <= 0x600; cp += 1) probes.push(cp);
  for (let cp = 0xd7f0; cp <= 0xe010; cp += 1) probes.push(cp);
  for (let cp = 0x1f5f0; cp <= 0x1f660; cp += 1) probes.push(cp);
  for (let cp = 0x10fff0; cp <= 0x110010; cp += 1) probes.push(cp);
  const rand = makeLcg(0x1234567);
  for (let i = 0; i < 8000; i += 1) probes.push(rand() % 0x110000);
  return probes;
}

function buildKernProbes(kern) {
  const probes = [
    [-1, 0], [0, -1], [0, 0], [0x10ffff, 0x10ffff], [0x110000, 0], [0, 0x110000],
    [65.5, 0x56], [0x41, 86.5], ['A', 'V'], [null, 0x56], [0x41, undefined], [NaN, 0x56],
  ];
  for (const [l, r] of kern) {
    probes.push([l, r], [l - 1, r], [l, r - 1], [l + 1, r], [l, r + 1]);
  }
  const rand = makeLcg(0x7654321);
  for (let i = 0; i < 8000; i += 1) {
    probes.push([rand() % 0x110002, rand() % 0x110002]);
  }
  return probes;
}

function assertLookupBatchEqual(baseMod, currMod, asset, codePoints, pairs, intervalsList, label) {
  const CHUNK = 2048;
  for (let start = 0; start < codePoints.length; start += CHUNK) {
    const slice = codePoints.slice(start, start + CHUNK);
    const baseOut = slice.map((cp) => baseMod.advanceForCodePoint(asset, cp));
    const currOut = slice.map((cp) => currMod.advanceForCodePoint(asset, cp));
    assert.deepStrictEqual(currOut, baseOut, `${label} advanceForCodePoint chunk @${start}`);
  }
  for (let start = 0; start < pairs.length; start += CHUNK) {
    const slice = pairs.slice(start, start + CHUNK);
    const baseOut = slice.map(([l, r]) => baseMod.kernForPair(asset, l, r));
    const currOut = slice.map(([l, r]) => currMod.kernForPair(asset, l, r));
    assert.deepStrictEqual(currOut, baseOut, `${label} kernForPair chunk @${start}`);
  }
  for (const intervals of intervalsList) {
    for (let start = 0; start < codePoints.length; start += CHUNK) {
      const slice = codePoints.slice(start, start + CHUNK);
      const baseOut = slice.map((cp) => baseMod.codePointInIntervals(intervals, cp));
      const currOut = slice.map((cp) => currMod.codePointInIntervals(intervals, cp));
      assert.deepStrictEqual(currOut, baseOut, `${label} codePointInIntervals chunk @${start}`);
    }
  }
}

test('exports and lookup results match fixed-sha baseline on raw FAF1 v1/v2 tables', async (t) => {
  const baseline = await loadBaseline(t);
  assert.deepStrictEqual(Object.keys(current).sort(), Object.keys(baseline).sort());
  assert.equal(Object.keys(current).length, Object.keys(baseline).length);

  const { pairs, kern } = buildTables(2600);
  const cpProbes = buildCodePointProbes(pairs.map((p) => p[0]));
  const kernProbes = buildKernProbes(kern);

  const specs = [
    { version: 1, pairs, kernPairs: kern, coverage: COVERAGE, prohibitStart: [[0x20, 0x40], [0x4e00, 0x4e20]], prohibitEnd: [[0x30, 0x7e], [0x1f600, 0x1f64f]], hasXHeight: true },
    { version: 1, pairs: pairs.map(([cp]) => [cp, 0]), kernPairs: [], coverage: [], prohibitStart: [], prohibitEnd: [], hasXHeight: false },
    { version: 2, pairs, kernPairs: kern, coverage: COVERAGE, prohibitStart: [[0x20, 0x40], [0x4e00, 0x4e20]], prohibitEnd: [[0x30, 0x7e], [0x1f600, 0x1f64f]], hasXHeight: true },
    { version: 2, pairs, kernPairs: [], coverage: [], prohibitStart: [], prohibitEnd: [], hasXHeight: false },
    { version: 1, pairs: [], kernPairs: [], coverage: [], prohibitStart: [], prohibitEnd: [] },
    { version: 2, pairs: [], kernPairs: [], coverage: [], prohibitStart: [], prohibitEnd: [] },
    { version: 1, pairs: [[0x41, 7.5]], kernPairs: [[0x41, 0x56, -12]], coverage: [[0x41, 0x41]] },
    { version: 2, pairs: [[0x1f600, 900]], kernPairs: [[0x1f600, 0x1f601, -24]], coverage: [[0x1f600, 0x1f600]] },
  ];

  for (let s = 0; s < specs.length; s += 1) {
    const raw = buildRawFaf1(specs[s]);
    const baseAsset = baseline.decodeFontAsset(raw);
    const currAsset = current.decodeFontAsset(raw);
    assert.deepStrictEqual(currAsset, baseAsset, `decoded asset ${s} matches baseline`);

    const intervalTables = [
      currAsset.coverageIntervals,
      currAsset.coverageIntervals.map((iv) => [iv.start, iv.end]),
      currAsset.prohibitStartIntervals,
      currAsset.prohibitEndIntervals,
    ];
    assertLookupBatchEqual(baseline, current, currAsset, cpProbes, kernProbes, intervalTables, `asset#${s} pass1`);
    assert.deepStrictEqual(
      intervalTables.map((tbl) => cpProbes.map((cp) => current.codePointInIntervals(tbl, cp))),
      [
        cpProbes.map((cp) => baseline.codePointInIntervals(currAsset.coverageIntervals, cp)),
        cpProbes.map((cp) => baseline.codePointInIntervals(currAsset.coverageIntervals.map((iv) => [iv.start, iv.end]), cp)),
        cpProbes.map((cp) => baseline.codePointInIntervals(currAsset.prohibitStartIntervals, cp)),
        cpProbes.map((cp) => baseline.codePointInIntervals(currAsset.prohibitEndIntervals, cp)),
      ],
      `asset#${s} interval cross-check`,
    );
    assertLookupBatchEqual(baseline, current, currAsset, cpProbes.slice().reverse(), kernProbes.slice().reverse(), intervalTables, `asset#${s} warm pass2`);

    if (currAsset.coverageIntervals) {
      const bCov = baseline.codePointInIntervals(currAsset.coverageIntervals, 0x41);
      const cCov = current.codePointInIntervals(currAsset.coverageIntervals, 0x41);
      assert.deepStrictEqual(cCov, bCov);
    }
  }
});

test('tuple/object kern and interval entries plus non-asset receivers match baseline', async (t) => {
  const baseline = await loadBaseline(t);
  const { kern } = buildTables(400);
  const tupleKern = kern.map(([l, r, v]) => [l, r, v]);
  const objKern = kern.map(([left, right, value]) => ({ left, right, value }));
  const kernProbes = buildKernProbes(kern);

  for (const pairs of [tupleKern, objKern, []]) {
    const a = { kernPairs: pairs };
    const b = { kernPairs: pairs };
    for (let start = 0; start < kernProbes.length; start += 512) {
      const slice = kernProbes.slice(start, start + 512);
      assert.deepStrictEqual(
        slice.map(([l, r]) => current.kernForPair(a, l, r)),
        slice.map(([l, r]) => baseline.kernForPair(b, l, r)),
      );
    }
  }

  const adjacentIntervals = [[0x20, 0x30], [0x31, 0x3f], [0x7e, 0x7e], [0x100, 0x1ff]];
  const objIntervals = adjacentIntervals.map(([start, end]) => ({ start, end }));
  const probes = buildCodePointProbes(adjacentIntervals.flat());
  for (const intervals of [adjacentIntervals, objIntervals, []]) {
    for (let start = 0; start < probes.length; start += 512) {
      const slice = probes.slice(start, start + 512);
      assert.deepStrictEqual(
        slice.map((cp) => current.codePointInIntervals(intervals, cp)),
        slice.map((cp) => baseline.codePointInIntervals(intervals, cp)),
      );
    }
  }

  const nonObjects = [null, undefined, 0, 42, 'str', true, Symbol('x')];
  const cpProbes = buildCodePointProbes([0x20, 0x41, 0x4e2d]).slice(0, 500);
  for (const recv of nonObjects) {
    assert.deepStrictEqual(
      cpProbes.map((cp) => current.advanceForCodePoint(recv, cp)),
      cpProbes.map((cp) => baseline.advanceForCodePoint(recv, cp)),
    );
    assert.deepStrictEqual(
      cpProbes.map((cp) => current.codePointInIntervals(recv, cp)),
      cpProbes.map((cp) => baseline.codePointInIntervals(recv, cp)),
    );
    assert.deepStrictEqual(
      cpProbes.slice(0, 100).map((cp) => current.kernForPair(recv, cp, 0x41)),
      cpProbes.slice(0, 100).map((cp) => baseline.kernForPair(recv, cp, 0x41)),
    );
  }
});

test('cache eviction, capacity clear, and table revalidation stay identical to baseline', async (t) => {
  const baseline = await loadBaseline(t);
  const codePoints = [];
  const advances = [];
  for (let i = 0; i < 6000; i += 1) {
    codePoints.push(0x20 + i * 3);
    advances.push(i % 11 === 0 ? 0 : i * 0.5);
  }
  const asset = { codePoints, advances, kernPairs: [], coverageIntervals: [] };
  const probes = [];
  for (let i = 0; i < 6000; i += 1) probes.push(codePoints[i], codePoints[i] + 1);

  for (let i = 0; i < probes.length; i += 128) {
    const slice = probes.slice(i, i + 128);
    assert.deepStrictEqual(
      slice.map((cp) => current.advanceForCodePoint(asset, cp)),
      slice.map((cp) => baseline.advanceForCodePoint(asset, cp)),
      `advance eviction window @${i}`,
    );
  }

  asset.advances = asset.advances.map((v) => v + 3);
  for (let i = 0; i < 256; i += 1) {
    const cp = codePoints[i * 7];
    assert.deepStrictEqual(current.advanceForCodePoint(asset, cp), baseline.advanceForCodePoint(asset, cp));
  }

  asset.codePoints = codePoints.slice(0, 4000);
  asset.advances = advances.slice(0, 4000).map((v) => v + 9);
  assert.deepStrictEqual(
    probes.slice(0, 1000).map((cp) => current.advanceForCodePoint(asset, cp)),
    probes.slice(0, 1000).map((cp) => baseline.advanceForCodePoint(asset, cp)),
  );

  asset.codePoints.push(0x30000);
  asset.advances.push(123);
  assert.deepStrictEqual(
    [...probes.slice(0, 500), 0x30000].map((cp) => current.advanceForCodePoint(asset, cp)),
    [...probes.slice(0, 500), 0x30000].map((cp) => baseline.advanceForCodePoint(asset, cp)),
  );

  const kp = [];
  for (let i = 0; i < 5000; i += 1) kp.push({ left: i, right: i * 2, value: i - 2500 || 1 });
  const kAsset = { kernPairs: kp };
  for (let i = 0; i < 5000; i += 64) {
    const lefts = Array.from({ length: 64 }, (_, j) => i + j);
    assert.deepStrictEqual(
      lefts.map((l) => current.kernForPair(kAsset, l, l * 2)),
      lefts.map((l) => baseline.kernForPair(kAsset, l, l * 2)),
      `kern eviction window @${i}`,
    );
  }
  kp[0].value = 777;
  assert.deepStrictEqual(current.kernForPair(kAsset, 0, 0), baseline.kernForPair(kAsset, 0, 0));

  const ivs = [];
  for (let i = 0; i < 5000; i += 1) ivs.push({ start: i * 4, end: i * 4 + 1 });
  for (let i = 0; i < 20000; i += 97) {
    assert.deepStrictEqual(current.codePointInIntervals(ivs, i), baseline.codePointInIntervals(ivs, i));
  }
});
