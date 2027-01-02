import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import * as current from '../../src/air-font/font-asset.mjs';

const BASELINE_SHA = 'ea3f87a66bc56bc07e75fc797aeda3e863820555';
const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(here, '..', '..');

async function withBaseline(fn) {
  const source = execFileSync('git', ['show', `${BASELINE_SHA}:src/air-font/font-asset.mjs`], {
    cwd: repoRoot,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  });
  const dir = join(repoRoot, 'out', `font-asset-decode-opt-baseline-${process.pid}-${Date.now()}`);
  mkdirSync(dir, { recursive: true });
  try {
    const file = join(dir, 'font-asset.mjs');
    writeFileSync(file, source, 'utf8');
    const baseline = await import(pathToFileURL(file).href);
    return await fn(baseline);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function makeLcg(seed) {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state;
  };
}

function makeIntervals(rand, maxCount, maxCp = 0x10ffff) {
  const count = Math.floor(rand() % (maxCount + 1));
  const intervals = [];
  let cursor = 0x20;
  for (let i = 0; i < count; i += 1) {
    cursor += 2 + (rand() % 17);
    if (cursor >= 0xd000 && cursor <= 0xe000) cursor = 0xe100;
    if (cursor > maxCp - 32) break;
    const len = rand() % 23;
    const end = Math.min(maxCp, cursor + len);
    if (end >= 0xd800 && cursor <= 0xdfff) {
      cursor = 0xe100;
      continue;
    }
    intervals.push({ start: cursor, end });
    cursor = end;
  }
  return intervals;
}

function makeKern(rand, count, valueScale = 1) {
  const pairs = [];
  const used = new Set();
  let guard = 0;
  while (pairs.length < count && guard < count * 20 + 100) {
    guard += 1;
    const left = 0x20 + (rand() % 2000);
    const right = 0x20 + (rand() % 2000);
    const key = left * 0x110000 + right;
    if (used.has(key)) continue;
    used.add(key);
    const raw = ((rand() % 2001) - 1000) / 8;
    const value = raw === 0 ? -0.5 : raw * valueScale;
    pairs.push([left, right, value]);
  }
  return pairs;
}

function makeCodePointsAndValues(rand, count) {
  const cps = [];
  const advancesPx = [];
  const advancesUnits = [];
  let cp = 0x20;
  for (let i = 0; i < count; i += 1) {
    cp += 1 + (rand() % 97);
    if (cp >= 0xd800 && cp <= 0xdfff) cp = 0xe000;
    if (cp > 0x10ffff) break;
    cps.push(cp);
    advancesPx.push(Math.round((2 + (rand() % 4000) / 64) * 64) / 64);
    advancesUnits.push(100 + (rand() % 1800));
  }
  return { cps, advancesPx, advancesUnits };
}

function buildFixtures() {
  const fixtures = [];
  const configs = [
    { label: 'empty', glyphs: 0, kern: 0, seed: 11, xHeight: null },
    { label: 'single', glyphs: 1, kern: 1, seed: 22, xHeight: 9.5 },
    { label: 'small', glyphs: 37, kern: 24, seed: 33, xHeight: 0 },
    { label: 'large-520', glyphs: 520, kern: 420, seed: 44, xHeight: 512 },
    { label: 'large-777-face4', glyphs: 777, kern: 900, seed: 55, xHeight: 0, faceIndex: 4 },
  ];

  for (const cfg of configs) {
    const rand = makeLcg(cfg.seed);
    const { cps, advancesPx, advancesUnits } = makeCodePointsAndValues(rand, cfg.glyphs);
    const hasX = cfg.xHeight !== null;
    const coverage = makeIntervals(rand, cfg.glyphs === 0 ? 0 : 60);
    const prohibitStart = makeIntervals(rand, 12);
    const prohibitEnd = makeIntervals(rand, 12);
    const faceIndex = cfg.faceIndex !== undefined ? cfg.faceIndex : (cfg.seed % 4);

    const v1Asset = {
      version: 1,
      unitsPerEm: 1000 + (cfg.seed % 1000),
      fontSizePx: 12 + (cfg.seed % 20),
      ascent: 11.25,
      descent: 3.5,
      lineGap: 0.75,
      xHeight: hasX ? cfg.xHeight : undefined,
      faceIndex,
      fontHash: (0x9e3779b9 ^ cfg.seed) >>> 0,
      codePoints: cps,
      advances: advancesPx,
      kernPairs: makeKern(rand, cfg.kern, 0.5),
      coverageIntervals: coverage,
      prohibitStartIntervals: prohibitStart,
      prohibitEndIntervals: prohibitEnd,
    };
    const v1Bytes = current.encodeFontAsset(v1Asset, { version: 1 });
    fixtures.push({ label: `v1-${cfg.label}`, version: 1, bytes: v1Bytes, asset: v1Asset });

    const v2Asset = {
      version: 2,
      unitsPerEm: 1000,
      fontSizePx: 14 + (cfg.seed % 18),
      ascenderUnits: 880,
      descenderUnits: 220,
      lineGapUnits: 40,
      xHeightUnits: hasX ? cfg.xHeight : undefined,
      faceIndex,
      fontHash: (0x12345678 ^ cfg.seed) >>> 0,
      metricAlgoVersion: 1,
      shapingFlags: cfg.seed % 16,
      codePoints: cps,
      advancesUnits,
      kernPairsUnits: makeKern(rand, cfg.kern, 4),
      coverageIntervals: coverage,
      prohibitStartIntervals: prohibitStart,
      prohibitEndIntervals: prohibitEnd,
    };
    const v2Bytes = current.encodeFontAsset(v2Asset, { version: 2 });
    fixtures.push({ label: `v2-${cfg.label}`, version: 2, bytes: v2Bytes, asset: v2Asset });
  }
  return fixtures;
}

function fnv1a32V1(bytes) {
  let hash = 0x811c9dc5;
  for (let i = 128; i < bytes.byteLength; i += 1) {
    hash ^= bytes[i];
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

function fnv1a32V2(bytes) {
  let hash = 0x811c9dc5;
  for (let i = 0; i < bytes.byteLength; i += 1) {
    const b = i >= 104 && i < 108 ? 0 : bytes[i];
    hash ^= b;
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

function fixChecksum(bytes) {
  const out = new Uint8Array(bytes);
  const dv = new DataView(out.buffer, out.byteOffset, out.byteLength);
  const version = dv.getUint32(4, true);
  dv.setUint32(104, version === 2 ? fnv1a32V2(out) : fnv1a32V1(out), true);
  return out;
}

function describeOutcome(fn, input) {
  try {
    const value = fn(input);
    return { threw: false, value };
  } catch (err) {
    return {
      threw: true,
      name: err && err.name,
      code: err && err.code,
      message: err && err.message,
      proto: err && Object.getPrototypeOf(err) === Error.prototype
        ? 'Error.prototype'
        : err && Object.getPrototypeOf(err) && Object.getPrototypeOf(err).constructor
          ? Object.getPrototypeOf(err).constructor.name
          : typeof err,
    };
  }
}

function assertFrozenAndIdentityParity(baseVal, curVal) {
  if (curVal === null || typeof curVal !== 'object') return;
  assert.equal(Object.isFrozen(curVal), Object.isFrozen(baseVal));
  assert.equal(Object.getPrototypeOf(curVal), Object.getPrototypeOf(baseVal));
  assert.deepStrictEqual(Object.keys(curVal), Object.keys(baseVal));
  for (const key of Object.keys(baseVal)) {
    assertFrozenAndIdentityParity(baseVal[key], curVal[key]);
  }
}

function assertDecodeParity(baselineDecode, bytes, label) {
  const b = describeOutcome(baselineDecode, bytes);
  const c = describeOutcome(current.decodeFontAsset, bytes);
  if (b.threw || c.threw) {
    assert.deepStrictEqual(c, b, label);
  } else {
    assert.deepStrictEqual(c.value, b.value, label);
    assertFrozenAndIdentityParity(b.value, c.value);
  }
}

test('decodeFontAsset V1/V2 valid fixtures match pinned baseline across sizes and faces', async () => {
  await withBaseline(async (baseline) => {
    const fixtures = buildFixtures();
    for (const fx of fixtures) {
      assertDecodeParity(baseline.decodeFontAsset, fx.bytes, fx.label);
      assertDecodeParity(baseline.decodeFontAsset, fx.bytes.buffer, `${fx.label} ArrayBuffer`);
      const padded = new Uint8Array(fx.bytes.byteLength + 13);
      padded.set(fx.bytes, 7);
      const sub = padded.subarray(7, 7 + fx.bytes.byteLength);
      assertDecodeParity(baseline.decodeFontAsset, sub, `${fx.label} offset subarray`);

      const decoded = current.decodeFontAsset(fx.bytes);
      assert.equal(decoded.version, fx.version);
      if (fx.version === 2 && decoded.kernPairs.length > 0) {
        assert.notEqual(decoded.kernPairs[0], decoded.kernPairsUnits[0]);
      }
      const again = current.decodeFontAsset(fx.bytes);
      assert.notEqual(again.codePoints, decoded.codePoints);
      if (decoded.kernPairs.length > 0) {
        assert.notEqual(again.kernPairs[0], decoded.kernPairs[0]);
      }
    }

    const multiFaceBytes = [];
    for (let faceIndex = 0; faceIndex < 4; faceIndex += 1) {
      const b = new Uint8Array(fixtures[fixtures.length - 1].bytes);
      new DataView(b.buffer).setUint32(20, faceIndex, true);
      new DataView(b.buffer).setUint32(104, fnv1a32V2(b), true);
      multiFaceBytes.push(b);
      assertDecodeParity(baseline.decodeFontAsset, b, `multi-face faceIndex=${faceIndex}`);
    }
    const multiDecoded = multiFaceBytes.map((b) => current.decodeFontAsset(b));
    assert.deepStrictEqual(multiDecoded.map((d) => d.faceIndex), [0, 1, 2, 3]);
  });
});

test('decodeFontAsset random single-byte corruption and truncated prefixes match pinned baseline', async () => {
  await withBaseline(async (baseline) => {
    const rand = makeLcg(0xc0ffee);
    for (const fx of buildFixtures()) {
      const isLarge = fx.bytes.byteLength > 4000;
      const mutations = isLarge ? 10 : 22;
      for (let m = 0; m < mutations; m += 1) {
        const corrupt = new Uint8Array(fx.bytes);
        const idx = m % 4 === 0 ? rand() % 128 : 128 + (rand() % (corrupt.byteLength - 128));
        corrupt[idx] ^= 1 << (rand() % 8);
        assertDecodeParity(baseline.decodeFontAsset, corrupt, `${fx.label} corrupt#${m}@${idx}`);

        if (m % 3 === 0 && fx.bytes.byteLength > 128) {
          const rehashed = fixChecksum(corrupt);
          assertDecodeParity(baseline.decodeFontAsset, rehashed, `${fx.label} rehashed-corrupt#${m}@${idx}`);
        }
      }
      const truncations = [0, 1, 4, 12, 104, 127, 128, 129, fx.bytes.byteLength - 1, fx.bytes.byteLength >> 1];
      for (const len of truncations) {
        assertDecodeParity(baseline.decodeFontAsset, fx.bytes.subarray(0, len), `${fx.label} trunc@${len}`);
      }
    }
  });
});

test('decodeFontAsset semantic validation errors and boundary f32 cases match pinned baseline', async () => {
  await withBaseline(async (baseline) => {
    const baseV1 = current.encodeFontAsset({
      version: 1,
      unitsPerEm: 1000,
      fontSizePx: 16,
      ascent: 14,
      descent: 3,
      lineGap: 1,
      codePoints: [0x41, 0x42, 0x43, 0x44],
      advances: [10, 11, 12, 13],
      kernPairs: [[0x41, 0x42, -2], [0x41, 0x43, -1], [0x44, 0x45, 1.5]],
      coverageIntervals: [[0x20, 0x40], [0x50, 0x60]],
      prohibitStartIntervals: [[0x3001, 0x3002]],
      prohibitEndIntervals: [[0xff08, 0xff09]],
    }, { version: 1 });

    const baseV2 = current.encodeFontAsset({
      version: 2,
      unitsPerEm: 1000,
      fontSizePx: 16,
      ascenderUnits: 880,
      descenderUnits: 200,
      lineGapUnits: 30,
      codePoints: [0x41, 0x42, 0x43, 0x44],
      advancesUnits: [500, 550, 600, 650],
      kernPairsUnits: [[0x41, 0x42, -100], [0x41, 0x43, -50], [0x44, 0x45, 75]],
      coverageIntervals: [[0x20, 0x40], [0x50, 0x60]],
      prohibitStartIntervals: [[0x3001, 0x3002]],
      prohibitEndIntervals: [[0xff08, 0xff09]],
    }, { version: 2 });

    const advOff = (bytes) => new DataView(bytes.buffer, bytes.byteOffset).getUint32(84, true);
    const kernOff = (bytes) => new DataView(bytes.buffer, bytes.byteOffset).getUint32(88, true);
    const covOff = (bytes) => new DataView(bytes.buffer, bytes.byteOffset).getUint32(92, true);

    const mutations = [];
    const edit = (name, src, fn, rehash = true) => {
      const copy = new Uint8Array(src);
      fn(copy, new DataView(copy.buffer));
      mutations.push({ name, bytes: rehash ? fixChecksum(copy) : copy });
    };

    edit('bad magic', baseV1, (b) => { b[0] = 0x58; }, false);
    edit('bad version', baseV1, (b, dv) => { dv.setUint32(4, 99, true); }, false);
    edit('bad header size', baseV1, (b, dv) => { dv.setUint32(12, 64, true); }, false);
    edit('unknown flags', baseV1, (b, dv) => { dv.setUint32(8, 0x80000000, true); }, false);
    edit('zero unitsPerEm', baseV1, (b, dv) => { dv.setUint32(24, 0, true); }, false);
    edit('nonfinite fontSizePx', baseV1, (b, dv) => { dv.setFloat32(28, NaN, true); }, false);
    edit('negative ascent', baseV1, (b, dv) => { dv.setFloat32(32, -1, true); }, false);
    edit('xheight sentinel nonzero', baseV1, (b, dv) => { dv.setFloat32(44, 1, true); }, false);
    edit('kern flag mismatch', baseV1, (b, dv) => { dv.setUint32(8, dv.getUint32(8, true) ^ 2, true); }, false);
    edit('reserved header nonzero', baseV1, (b, dv) => { dv.setUint32(108, 1, true); }, false);
    edit('advances offset wrong', baseV1, (b, dv) => { dv.setUint32(84, 129, true); }, false);

    edit('cp surrogate', baseV1, (b, dv) => { dv.setUint32(128, 0xd800, true); });
    edit('cp out of range', baseV1, (b, dv) => { dv.setUint32(128, 0x110000, true); });
    edit('cp unsorted', baseV1, (b, dv) => { dv.setUint32(132, 0x40, true); });
    edit('advance -0 normalized', baseV1, (b, dv) => { dv.setFloat32(advOff(b), -0, true); });
    edit('advance negative', baseV1, (b, dv) => { dv.setFloat32(advOff(b), -0.25, true); });
    edit('advance Infinity', baseV1, (b, dv) => { dv.setFloat32(advOff(b) + 4, Infinity, true); });
    edit('kern reserved nonzero', baseV1, (b, dv) => { dv.setUint32(kernOff(b) + 12, 1, true); });
    edit('kern value zero', baseV1, (b, dv) => { dv.setFloat32(kernOff(b) + 8, 0, true); });
    edit('kern value -0', baseV1, (b, dv) => { dv.setFloat32(kernOff(b) + 8, -0, true); });
    edit('kern surrogate allowed v1', baseV1, (b, dv) => { dv.setUint32(kernOff(b), 0xd800, true); });
    edit('kern unsorted', baseV1, (b, dv) => {
      const k = kernOff(b);
      const l0 = dv.getUint32(k, true);
      dv.setUint32(k, dv.getUint32(k + 16, true), true);
      dv.setUint32(k + 16, l0, true);
    });
    edit('coverage overlapping', baseV1, (b, dv) => { dv.setUint32(covOff(b) + 8, 0x30, true); });
    edit('coverage adjacent allowed v1', baseV1, (b, dv) => { dv.setUint32(covOff(b) + 8, 0x41, true); });
    edit('coverage surrogate', baseV1, (b, dv) => { dv.setUint32(covOff(b), 0xd7ff, true); });
    edit('coverage end < start', baseV1, (b, dv) => { dv.setUint32(covOff(b) + 4, 0x10, true); });

    edit('v2 xheight sentinel clear mismatch', baseV2, (b, dv) => { dv.setUint32(44, 0x3f800000, true); });
    edit('v2 metricAlgoVersion 0', baseV2, (b, dv) => { dv.setUint32(108, 0, true); });
    edit('v2 shapingFlags unknown', baseV2, (b, dv) => { dv.setUint32(112, 0x10, true); });
    edit('v2 coverageSource mismatch', baseV2, (b, dv) => { dv.setUint32(116, 0, true); });
    edit('v2 coverageSource range', baseV2, (b, dv) => { dv.setUint32(116, 9, true); });
    edit('v2 reserved120 nonzero', baseV2, (b, dv) => { dv.setUint32(120, 1, true); });
    edit('v2 advance -0 rejected', baseV2, (b, dv) => { dv.setFloat32(advOff(b), -0, true); });
    edit('v2 advance negative units', baseV2, (b, dv) => { dv.setFloat32(advOff(b), -10, true); });
    edit('v2 advance NaN', baseV2, (b, dv) => { dv.setFloat32(advOff(b) + 4, NaN, true); });
    edit('v2 kern -0 rejected', baseV2, (b, dv) => { dv.setFloat32(kernOff(b) + 8, -0, true); });
    edit('v2 kern surrogate rejected', baseV2, (b, dv) => { dv.setUint32(kernOff(b), 0xd800, true); });
    edit('v2 kern valueUnits zero', baseV2, (b, dv) => { dv.setFloat32(kernOff(b) + 8, 0, true); });
    edit('v2 coverage adjacent rejected', baseV2, (b, dv) => { dv.setUint32(covOff(b) + 8, 0x41, true); });
    edit('v2 f32 tiny subnormal advance', baseV2, (b, dv) => { dv.setFloat32(advOff(b), 1.401298464324817e-45, true); });

    edit('v2 px overflow on advance', baseV2, (b, dv) => {
      dv.setFloat32(28, 3e38, true);
      dv.setUint32(24, 1, true);
      dv.setFloat32(32, 1, true);
      dv.setFloat32(36, 1, true);
      dv.setFloat32(40, 1, true);
      dv.setFloat32(advOff(b), 3e38, true);
    });

    for (const input of [null, undefined, 123, 'FAF1', {}, new Uint16Array([1, 2, 3])]) {
      assertDecodeParity(baseline.decodeFontAsset, input, `invalid input type ${String(input)}`);
    }
    for (const m of mutations) {
      assertDecodeParity(baseline.decodeFontAsset, m.bytes, m.name);
    }
  });
});

test('decodeFontAsset module exports and lookup functions stay identical to baseline', async () => {
  await withBaseline(async (baseline) => {
    assert.deepStrictEqual(Object.keys(current).sort(), Object.keys(baseline).sort());
    assert.equal(current.decodeFontAsset.length, baseline.decodeFontAsset.length);
    assert.equal(current.encodeFontAsset.length, baseline.encodeFontAsset.length);
  });
});
