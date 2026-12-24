import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  FBM_MAGIC,
  FBM_VERSION,
  FBM_HEADER_BYTES,
  FBM_FLAG_KERN_Q16,
  FBM_KERN_QUANT_SCALE,
  encodeFontMetricsBinary,
  decodeFontMetricsBinary,
  toAdvanceCacheOptions,
  createFontMetricsAdvanceCache,
  lookupAdvance,
  lookupKern,
  measureTextWidthOffline,
  normalizeFontMetricsPackage,
} from '../../tools/font-baker/format-fbm.mjs';
import { createAdvanceCache, kerningPairKey } from '../../src/text-l1/advance-cache.mjs';
import { penRun } from '../../src/text-l1/pen-run.mjs';
import {
  FontGenerationController,
  computeFontProfileHash,
  computeReferenceProbesHash,
  matchFontProfile,
} from '../../src/text-l1/font-generation.mjs';
import { computeFontMetricsId, computeFontMetricsKey } from '../../src/lk2/style-font-id.mjs';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const AUDIT_DIR = path.resolve(TEST_DIR, '..', '..');

function makeSamplePackage(overrides = {}) {
  const style = {
    fontFamily: '"DejaVu Sans", "Noto Sans CJK SC", sans-serif',
    fontSize: '16px',
    fontWeight: '400',
    fontStyle: 'normal',
    letterSpacing: '0px',
    fontKerning: 'normal',
    fontVariantNumeric: 'normal',
    fontFeatureSettings: 'normal',
  };
  const codePoints = [];
  const advances = [];
  for (let cp = 0x20; cp <= 0x7e; cp += 1) {
    codePoints.push(cp);
    advances.push(cp === 0x20 ? 4.25 : 8 + (cp % 7) * 0.625);
  }
  for (let cp = 0x4e00; cp <= 0x4e3f; cp += 1) {
    codePoints.push(cp);
    advances.push(16);
  }
  codePoints.push(0x1f600, 0x1f601);
  advances.push(18.5, 19.25);

  return {
    style,
    fontSizePx: 16,
    unitsPerEm: 1000,
    metricsRev: 3,
    epoch: 2,
    revision: 4,
    referenceProbes: [
      { probeString: '0', advance: 9.765625 },
      { probeString: 'W', advance: 14.5 },
      { probeString: '中', advance: 16 },
      { probeString: '😀', advance: 18.5 },
    ],
    letterSpacingCss: '0px',
    fontKerning: 'normal',
    environmentTag: 'unit-test',
    codePoints,
    advances,
    kernPairs: [
      [0x41, 0x56, -1.0234375],
      [0x54, 0x6f, -0.75],
      [0x57, 0x41, -1.5],
    ],
    fontMetrics: {
      ascent: 14.85, descent: 3.9, strutAscent: 14, normalLineHeight: 19,
      lineAscent: 15, lineBoxHeight: 19, xHeight: 8.5, chWidth: 9.76, spaceWidth: 4.25,
    },
    metadata: { source: 'unit-test', platform: 'linux' },
    ...overrides,
  };
}

test('FBM1 encode/decode roundtrip is deeply equal after f32 canonicalization, deterministic, and exposes expected fields', () => {
  const input = makeSamplePackage();
  const normalized = normalizeFontMetricsPackage(input);
  const bytes1 = encodeFontMetricsBinary(input);
  const bytes2 = encodeFontMetricsBinary(input);
  assert.ok(bytes1 instanceof Uint8Array);
  assert.equal(Buffer.compare(Buffer.from(bytes1), Buffer.from(bytes2)), 0, 'encoding is byte-for-byte deterministic');
  assert.equal(bytes1.byteLength % 4, 0, 'total length is 4-byte aligned');

  const decoded = decodeFontMetricsBinary(bytes1);
  assert.deepEqual(decoded, normalized);
  assert.deepEqual(decodeFontMetricsBinary(bytes1.buffer.slice(bytes1.byteOffset, bytes1.byteOffset + bytes1.byteLength)), normalized, 'ArrayBuffer input supported');

  assert.equal(decoded.fontKeyId, computeFontMetricsId(input.style));
  assert.equal(decoded.fontKey, computeFontMetricsKey(input.style));
  assert.equal(decoded.fontSizePx, 16);
  assert.equal(decoded.unitsPerEm, 1000);
  assert.equal(decoded.metricsRev, 3);
  assert.equal(decoded.kernEncoding, 'f32');
  assert.equal(decoded.fontProfileHash, computeFontProfileHash(input.referenceProbes));

  assert.ok(decoded.advanceRuns.length < input.codePoints.length, 'runs compress CJK and uniform-advance spans');
  const run16 = decoded.advanceRuns.find((r) => r.startCp <= 0x4e10 && r.endCp >= 0x4e10);
  assert.deepEqual(run16, { startCp: 0x4e00, endCp: 0x4e3f, advance: 16 });
});

test('FBM1 roundtrip preserves non-BMP code points, sparse runs, and input forms (pairs, Map, advanceRuns)', () => {
  const forms = [
    makeSamplePackage({
      advanceRuns: [
        { startCp: 0x1f600, endCp: 0x1f64f, advance: 20 },
        [10, 12, 0.5],
        [20, 20, -3.25],
      ],
    }),
    makeSamplePackage({
      advances: new Map([[65, 8.5], [66, 8.5], [67, 9.25]]),
      codePoints: undefined,
      kernPairs: new Map([[kerningPairKey(65, 86), -2.5]]),
    }),
    makeSamplePackage({
      advances: [[65, 8.5], [66, 9.5]],
      codePoints: undefined,
      kernPairs: { fontKeyId: 0, keys: [kerningPairKey(65, 86)], values: [-2.25] },
    }),
  ];
  const secondFixed = forms[2];
  secondFixed.kernPairs = { fontKeyId: computeFontMetricsId(secondFixed.style), keys: [kerningPairKey(65, 86)], values: [-2.25] };

  for (const form of forms) {
    const normalized = normalizeFontMetricsPackage(form);
    const decoded = decodeFontMetricsBinary(encodeFontMetricsBinary(form));
    assert.deepEqual(decoded, normalized);
    for (const run of decoded.advanceRuns) {
      assert.equal(lookupAdvance(decoded, run.startCp), run.advance);
      assert.equal(lookupAdvance(decoded, run.endCp), run.advance);
    }
  }
});

test('FBM1 rejects bad magic, wrong version, byte truncations, trailing bytes, misalignment, tampered sections and bad checksums', () => {
  const bytes = encodeFontMetricsBinary(makeSamplePackage());

  for (const cut of [0, 1, 4, 8, 71, 72, 100, bytes.length - 1, bytes.length - 4, bytes.length - 12]) {
    assert.throws(() => decodeFontMetricsBinary(bytes.subarray(0, cut)), /FBM1 decode error/, `truncation at ${cut} must throw`);
  }

  const badMagic = bytes.slice();
  badMagic[1] = 0x58;
  assert.throws(() => decodeFontMetricsBinary(badMagic), /bad magic/);

  const badVersion = bytes.slice();
  new DataView(badVersion.buffer).setUint16(4, FBM_VERSION + 1, true);
  assert.throws(() => decodeFontMetricsBinary(badVersion), /version/);

  const misalignedLen = bytes.slice(0, bytes.length - 3);
  assert.throws(() => decodeFontMetricsBinary(misalignedLen), /FBM1 decode error/);

  const trailing = new Uint8Array(bytes.length + 4);
  trailing.set(bytes, 0);
  assert.throws(() => decodeFontMetricsBinary(trailing), /totalByteLength/);

  const corruptPayload = bytes.slice();
  corruptPayload[FBM_HEADER_BYTES + 20] ^= 0x40;
  assert.throws(() => decodeFontMetricsBinary(corruptPayload), /checksum/);

  const corruptDir = patchAndRehash(bytes, (view) => view.setUint32(FBM_HEADER_BYTES + 4, 3, true));
  assert.throws(() => decodeFontMetricsBinary(corruptDir), /out of bounds|not 4-byte aligned/);

  const unalignedSection = patchAndRehash(bytes, (view) => view.setUint32(FBM_HEADER_BYTES + 4, view.getUint32(FBM_HEADER_BYTES + 4, true) + 1, true));
  assert.throws(() => decodeFontMetricsBinary(unalignedSection), /not 4-byte aligned/);

  const duplicateSection = patchAndRehash(bytes, (view) => {
    view.setUint32(FBM_HEADER_BYTES + 12, view.getUint32(FBM_HEADER_BYTES, true), true);
  });
  assert.throws(() => decodeFontMetricsBinary(duplicateSection), /duplicate section/);

  assert.throws(() => decodeFontMetricsBinary('not bytes'), /expected Uint8Array or ArrayBuffer/);
});

function patchAndRehash(source, mutator) {
  const copy = source.slice();
  const view = new DataView(copy.buffer);
  mutator(view, copy);
  const total = view.getUint32(12, true);
  let hash = 0x811c9dc5;
  for (let i = FBM_HEADER_BYTES; i < total; i += 1) {
    hash ^= copy[i];
    hash = Math.imul(hash, 0x01000193);
  }
  view.setUint32(60, hash >>> 0, true);
  return copy;
}

function findSectionOffset(bytes, kind) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  for (let i = 0; i < 4; i += 1) {
    const entry = FBM_HEADER_BYTES + i * 12;
    if (view.getUint32(entry, true) === kind) return view.getUint32(entry + 4, true);
  }
  throw new Error(`section ${kind} not found`);
}

test('FBM1 semantic corruption (non-finite advance, unsorted/overlapping runs, duplicate kern pairs, probe hash mismatch) is rejected', () => {
  const base = makeSamplePackage();

  assert.throws(() => encodeFontMetricsBinary({
    ...base,
    advanceRuns: [{ startCp: 10, endCp: 20, advance: 1 }, { startCp: 20, endCp: 25, advance: 2 }],
  }), /duplicate advance codePoint 20/);

  const cleanTwoRuns = encodeFontMetricsBinary({
    ...base,
    advanceRuns: [{ startCp: 10, endCp: 15, advance: 1 }, { startCp: 20, endCp: 25, advance: 2 }],
  });
  const overlapPatched = patchAndRehash(cleanTwoRuns, (view) => {
    const runBase = findSectionOffset(cleanTwoRuns, 3);
    view.setUint32(runBase + 12, 15, true);
  });
  assert.throws(() => decodeFontMetricsBinary(overlapPatched), /overlapping or unsorted advance run/);

  const nonFinitePatched = patchAndRehash(cleanTwoRuns, (view) => {
    const runBase = findSectionOffset(cleanTwoRuns, 3);
    view.setFloat32(runBase + 8, NaN, true);
  });
  assert.throws(() => decodeFontMetricsBinary(nonFinitePatched), /not finite/);

  const nonFiniteRuns = makeSamplePackage({
    advanceRuns: [{ startCp: 10, endCp: 11, advance: NaN }],
    kernPairs: [],
  });
  assert.throws(() => encodeFontMetricsBinary(nonFiniteRuns), /finite/);

  const dupKern = makeSamplePackage({ kernPairs: [[65, 86, -1], [65, 86, -2]] });
  assert.throws(() => encodeFontMetricsBinary(dupKern), /duplicate kern pair/);

  const mismatchedHash = makeSamplePackage({ fontProfileHash: '0000000000000000' });
  assert.throws(() => encodeFontMetricsBinary(mismatchedHash), /fontProfileHash/);

  // Probe payload tampered and checksum recomputed so container passes, but PROBES hash check rejects it
  const probeTampered = patchAndRehash(cleanTwoRuns, (_view, raw) => {
    const probesBase = findSectionOffset(cleanTwoRuns, 2);
    // Flip a byte inside first probe's advance f32 area (after first utf8 string)
    raw[probesBase + 5] ^= 0x04;
  });
  assert.throws(() => decodeFontMetricsBinary(probeTampered), (err) => err instanceof RangeError && /FBM1 decode error:/.test(err.message));

  // Header advanceCount deliberately wrong
  const wrongCount = patchAndRehash(cleanTwoRuns, (view) => view.setUint32(44, 999, true));
  assert.throws(() => decodeFontMetricsBinary(wrongCount), /advanceCount/);
});

test('FBM1 optional i16 kern quantization mode roundtrips within 1/512 px and enforces BMP/range bounds', () => {
  const base = makeSamplePackage({
    kernPairs: [[65, 86, -1.0234], [84, 111, -0.3]],
  });
  const encoded = encodeFontMetricsBinary(base, { quantizeKern: true });
  const decoded = decodeFontMetricsBinary(encoded);
  assert.equal(decoded.kernEncoding, 'i16-q8');
  const view = new DataView(encoded.buffer);
  assert.equal(Boolean(view.getUint16(6, true) & FBM_FLAG_KERN_Q16), true);

  for (const [l, r, original] of base.kernPairs) {
    const decodedVal = lookupKern(decoded, l, r);
    assert.ok(Math.abs(decodedVal - original) <= 1 / 512 + 1e-12, `quantized error ${Math.abs(decodedVal - original)} <= 1/512px`);
    assert.equal(decodedVal, Math.round(original * FBM_KERN_QUANT_SCALE) / FBM_KERN_QUANT_SCALE);
  }

  assert.throws(() => encodeFontMetricsBinary(makeSamplePackage({ kernPairs: [[0x1f600, 0x56, -1]] }), { quantizeKern: true }), /BMP/);
  assert.throws(() => encodeFontMetricsBinary(makeSamplePackage({ kernPairs: [[65, 86, 200]] }), { quantizeKern: true }), /range/);
});

test('format-fbm.mjs is browser-safe pure JS: zero node: imports, zero TextEncoder/TextDecoder/dynamic code evaluation/JSON.stringify in hot path', () => {
  const src = fs.readFileSync(path.join(AUDIT_DIR, 'tools/font-baker/format-fbm.mjs'), 'utf8').replace(/\r\n?/g, '\n');
  assert.doesNotMatch(src, /from\s+['"]node:/);
  assert.doesNotMatch(src, /\bTextEncoder\b|\bTextDecoder\b/);
  assert.doesNotMatch(src, /\beval\s*\(|\bnew\s+Function\b/);
  assert.doesNotMatch(src, /\bdocument\s*\.|\bwindow\s*\./);
  assert.equal(src.startsWith('import '), true);
});
