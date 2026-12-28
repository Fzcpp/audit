// M1102: snapshots invariant hardening (value normalization + normalizeSnapshot).
// Pins: letter-spacing -0 canonicalization and never-throw parsing, kerning
// mode canonicalization (case/whitespace) so 'none' always disables kern,
// falsy-but-defined profile-hash passthrough, mismatched kern-array lengths
// in decoded-object inputs, descriptor isolation from caller mutation, and
// fail-closed kind detection when a getter throws.
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  parseLetterSpacingPx,
  normalizeFontKerningMode,
  kerningEnabledFromMode,
  normalizeSnapshot,
  decodeRfa1Snapshot,
} from '../../src/font-authority/snapshots.mjs';
import { encodeRfa1 } from '../../tools/rust-font-baker/rfa1-encoder.mjs';

test('M1102 parseLetterSpacingPx: -0 canonicalizes to +0 in every branch', () => {
  for (const v of [-0, '-0px', '-0', ' -0.0px ']) {
    const r = parseLetterSpacingPx(v);
    assert.equal(r, 0, JSON.stringify(v));
    assert.equal(Object.is(r, -0), false, JSON.stringify(v));
  }
  assert.equal(parseLetterSpacingPx('-0px', 7), 0);
});

test('M1102 parseLetterSpacingPx: never throws on hostile values', () => {
  assert.ok(Number.isNaN(parseLetterSpacingPx(Object.create(null))));
  assert.ok(Number.isNaN(parseLetterSpacingPx(Symbol('x'))));
  assert.equal(parseLetterSpacingPx(null, 7), 7);
  assert.equal(parseLetterSpacingPx(undefined, 7), 7);
  assert.ok(Number.isNaN(parseLetterSpacingPx(NaN)));
  assert.ok(Number.isNaN(parseLetterSpacingPx(Infinity)));
  assert.equal(parseLetterSpacingPx('normal', 7), 7);
  assert.equal(parseLetterSpacingPx('NORMAL', 7), 7);
  assert.equal(parseLetterSpacingPx(' 3px '), 3);
  assert.equal(parseLetterSpacingPx('5PX'), 5);
  assert.ok(Number.isNaN(parseLetterSpacingPx('1em')));
  assert.ok(Number.isNaN(parseLetterSpacingPx('12abc')));
});

test('M1102 kerning mode: case/whitespace variants of none/off always disable', () => {
  for (const v of ['none', 'NONE', 'None', ' none ', 'off', 'OFF', ' Off ']) {
    assert.equal(normalizeFontKerningMode(v, undefined), 'none', JSON.stringify(v));
    assert.equal(kerningEnabledFromMode(v), false, JSON.stringify(v));
    assert.equal(kerningEnabledFromMode(normalizeFontKerningMode(v, undefined)), false);
  }
  assert.equal(normalizeFontKerningMode('AUTO', undefined), 'auto');
  assert.equal(normalizeFontKerningMode('normal', undefined), 'normal');
  assert.equal(normalizeFontKerningMode(undefined, undefined), 'auto');
  assert.equal(normalizeFontKerningMode(false, undefined), 'none');
  assert.equal(normalizeFontKerningMode('none', true), 'normal');
  assert.equal(normalizeFontKerningMode('OFF', true), 'normal');
  assert.equal(normalizeFontKerningMode('normal', false), 'none');
  assert.equal(kerningEnabledFromMode(false), false);
  assert.equal(kerningEnabledFromMode('auto'), true);
  assert.equal(kerningEnabledFromMode('normal'), true);
});

test('M1102 normalizeSnapshot: null/undefined/invalid kinds fail closed with structured results', () => {
  assert.deepEqual(normalizeSnapshot(null).ok, false);
  assert.equal(normalizeSnapshot(undefined).reasonCode, 'SNAPSHOT_INVALID');
  assert.equal(normalizeSnapshot(42).ok, false);
  assert.equal(normalizeSnapshot({}).ok, false);
  assert.equal(normalizeSnapshot({ kind: 'rfa1' }).reasonCode, 'SNAPSHOT_INVALID');
});

test('M1102 normalizeSnapshot: throwing kind getter degrades to SNAPSHOT_INVALID instead of throwing', () => {
  const hostile = {};
  Object.defineProperty(hostile, 'kind', { get() { throw new Error('boom getter'); } });
  const n = normalizeSnapshot(hostile);
  assert.equal(n.ok, false);
  assert.equal(n.reasonCode, 'SNAPSHOT_INVALID');
  assert.match(n.message, /boom getter/);
});

test('M1102 normalizeSnapshot RFA1 object: kern arrays of unequal length truncate to the common prefix', () => {
  const table = {
    codePointU32: new Uint32Array([65, 66]),
    advanceF32: new Float32Array([10, 11]),
    kernLeftU32: new Uint32Array([65, 66]),
    kernRightU32: new Uint32Array([66, 67]),
    kernF32: new Float32Array([-1]),
    kernCount: 2,
  };
  const n = normalizeSnapshot(table, 'rfa1');
  assert.equal(n.ok, true);
  assert.equal(n.kernOf(65, 66), -1);
  assert.equal(n.kernOf(66, 67), 0, 'pair beyond kernF32 length must not read out of bounds');
  assert.equal(n.rawKernOf(66, 67), 0);
});

test('M1102 normalizeSnapshot RFA1 decoded bytes: advances, kern and fontKeyId guard', () => {
  const bytes = encodeRfa1({
    codePoints: [65, 66], advances: [10, 11], kernPairs: [[65, 66, -1.5]],
    fontHash: 9, fontSizePx: 16,
  });
  const n = normalizeSnapshot(bytes);
  assert.equal(n.ok, true);
  assert.equal(n.baseAdvanceOf(65), 10);
  assert.equal(n.kernOf(65, 66), -1.5);
  assert.equal(n.advanceResolver(undefined, 66, 65), 9.5);
  const guarded = normalizeSnapshot({ ...decodeRfa1Snapshot(bytes), fontKeyId: 9 }, 'rfa1');
  assert.equal(guarded.advanceResolver(9, 66, 65), 9.5);
  assert.equal(guarded.advanceResolver(10, 66, 65), undefined);
});

test('M1102 normalizeSnapshot RFA1: descriptor metrics are isolated from later table mutation', () => {
  const bytes = encodeRfa1({
    codePoints: [65], advances: [10], fontHash: 9, fontSizePx: 16, ascentPx: 8,
  });
  const decoded = decodeRfa1Snapshot(bytes);
  const n = normalizeSnapshot(decoded, 'rfa1');
  assert.equal(n.ok, true);
  assert.notEqual(n.descriptorFacts.metrics, decoded.metrics);
  decoded.metrics.ascentPx = 999;
  assert.equal(n.descriptorFacts.metrics.ascentPx, 8);
});

test('M1102 normalizeSnapshot FBM1 object: non-plain metadata normalizes to {}', () => {
  const base = { advanceRuns: [{ startCp: 65, endCp: 65, advance: 1 }], kernPairs: [] };
  assert.deepEqual(normalizeSnapshot({ ...base, metadata: 5 }, 'fbm1').descriptorFacts.metadata, {});
  assert.deepEqual(normalizeSnapshot({ ...base, metadata: [1, 2] }, 'fbm1').descriptorFacts.metadata, {});
  assert.deepEqual(normalizeSnapshot({ ...base, metadata: null }, 'fbm1').descriptorFacts.metadata, {});
});

test('M1102 normalizeSnapshot FBM1 object: descriptor facts isolated from caller mutation', () => {
  const metadata = { fontHash: 42, excludedCodePoints: [65] };
  const fontMetrics = { ascent: 1 };
  const referenceProbes = [{ probeString: 'A', advance: 10 }];
  const pkg = {
    advanceRuns: [{ startCp: 65, endCp: 66, advance: 10 }],
    kernPairs: [[65, 66, 0]],
    fontKerning: 'normal',
    metadata, fontMetrics, referenceProbes,
  };
  const n = normalizeSnapshot(pkg, 'fbm1');
  assert.equal(n.ok, true);
  assert.equal(n.descriptorFacts.fontHash, 42);
  metadata.fontHash = 999;
  metadata.excludedCodePoints.push(66);
  referenceProbes.push({ probeString: 'B', advance: 1 });
  fontMetrics.ascent = 77;
  assert.equal(n.descriptorFacts.metadata.fontHash, 42);
  assert.deepEqual(n.descriptorFacts.excludedCodePoints, [65]);
  assert.equal(n.descriptorFacts.referenceProbes.length, 1);
  assert.equal(n.descriptorFacts.metrics.ascent, 1);
});

test('M1102 normalizeSnapshot advance-cache: boundProfileHash 0 is preserved (defined wins over falsy fallback)', () => {
  const n = normalizeSnapshot({
    kind: 'advance-cache',
    getCharAdvance: () => 1,
    boundProfileHash: 0,
    fontProfileHash: 555,
  });
  assert.equal(n.ok, true);
  assert.equal(n.descriptorFacts.fontProfileHash, 0);
});
