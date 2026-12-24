import test from 'node:test';
import assert from 'node:assert/strict';
import {
  FontGenerationController,
  computeFontProfileHash,
  computeReferenceProbesHash,
  f32BitsOf,
  f32FromBits,
  matchFontProfile,
  nextF32After,
  normalizeTolerance,
  ulpDistanceF32,
} from '../../src/text-l1/font-generation.mjs';

function sampleProbes() {
  return [
    { probeString: '0', advance: 56.000004 },
    { probeString: '2', advance: 55.999996 },
    { probeString: 'W', advance: 94.12890625 },
    { probeString: '中', advance: 100 },
    { probeString: '😀', advance: 99.5 },
  ];
}

test('FNV-1a profileHash is deterministic over UTF-16 code units and quantized f32 advances', () => {
  const p1 = sampleProbes();
  const p2 = sampleProbes().map((p) => ({ ...p }));
  assert.equal(computeFontProfileHash(p1), computeFontProfileHash(p2));
  const c1 = computeReferenceProbesHash(p1);
  const c2 = computeReferenceProbesHash(p2);
  assert.equal(c1.profileHash, c2.profileHash);
  assert.equal(c1.h1, c2.h1);
  assert.equal(c1.h2, c2.h2);
  assert.match(c1.profileHash, /^[0-9a-f]{16}$/);
  assert.equal(typeof c1.profileHash, 'string');
  assert.equal(computeFontProfileHash([]).length, 16, 'empty probe list still produces a deterministic 16-hex hash');

  const subFloat64Noise = sampleProbes();
  subFloat64Noise[0].advance += 1e-12;
  assert.equal(computeFontProfileHash(subFloat64Noise), computeFontProfileHash(p1), 'sub-f32 ULP noise quantizes to identical f32 bits');

  const oneUlpDiff = sampleProbes();
  oneUlpDiff[0].advance = nextF32After(oneUlpDiff[0].advance);
  assert.notEqual(computeFontProfileHash(oneUlpDiff), computeFontProfileHash(p1), '1 ULP f32 change changes hash');

  const reordered = [p1[1], p1[0], ...p1.slice(2)];
  assert.notEqual(computeFontProfileHash(reordered), computeFontProfileHash(p1), 'probe order matters');

  const emojiDirect = [{ probeString: '😀', advance: 12.5 }];
  const emojiFromUnits = [{ probeString: String.fromCharCode(0xd83d, 0xde00), advance: 12.5 }];
  assert.equal(computeFontProfileHash(emojiFromUnits), computeFontProfileHash(emojiDirect), 'UTF-16 surrogate pair encoded by code units consistently');
  assert.notEqual(computeFontProfileHash(emojiDirect), computeFontProfileHash([{ probeString: '\uFFFD', advance: 12.5 }]));
  assert.notEqual(
    computeFontProfileHash([{ probeString: '中', advance: 100 }]),
    computeFontProfileHash([{ probeString: '国', advance: 100 }]),
    'CJK code unit difference changes hash',
  );
  assert.throws(() => computeFontProfileHash([{ probeString: 'x', advance: NaN }]), /finite/);
  assert.throws(() => computeFontProfileHash([{ advance: 10 }]), /probeString/);
});

test('matchFontProfile passes identical probes and fails when font differs by one glyph width', () => {
  const ref = sampleProbes();
  const exact = matchFontProfile(ref, 0, ref);
  assert.equal(exact.match, true);
  assert.equal(exact.reason, 'ok');
  assert.equal(exact.failedProbeIndex, -1);
  assert.equal(exact.maxRelError, 0);

  const shifted = ref.map((p, i) => (i === 2 ? { ...p, advance: p.advance + 1 } : { ...p }));
  const miss = matchFontProfile(ref, 4, shifted);
  assert.equal(miss.match, false);
  assert.equal(miss.failedProbeIndex, 2);
  assert.match(miss.reason, /tolerance/);
  assert.ok(miss.maxRelError > 0.01);
  assert.ok(miss.maxUlpError > 4);

  const secondFail = ref.map((p, i) => (i >= 1 ? { ...p, advance: p.advance * 1.5 } : { ...p }));
  const miss2 = matchFontProfile(ref, { epsilon: 0.01 }, secondFail);
  assert.equal(miss2.match, false);
  assert.equal(miss2.failedProbeIndex, 1, 'first failing probe index reported');

  const f64Diff = ref.map((p, i) => (i === 3 ? { ...p, advance: p.advance + 1e-7 } : { ...p }));
  assert.equal(matchFontProfile(ref, 0, f64Diff).match, true, 'f32 quantization absorbs sub-half-ULP f64 difference');

  const countMiss = matchFontProfile(ref, 0, ref.slice(0, 3));
  assert.equal(countMiss.match, false);
  assert.equal(countMiss.reason, 'probe-count-mismatch');
  assert.equal(countMiss.failedProbeIndex, 3);

  const nonFinite = matchFontProfile(ref, 0, ref.map((p, i) => (i === 1 ? { ...p, advance: Infinity } : p)));
  assert.equal(nonFinite.match, false);
  assert.equal(nonFinite.reason, 'non-finite-advance');
  assert.equal(nonFinite.failedProbeIndex, 1);
});

test('toleranceBitsOrEpsilon handles ULP boundaries and relative epsilon boundaries precisely', () => {
  const base = [{ probeString: 'H', advance: 1 }, { probeString: 'W', advance: 64 }];
  const ulp1 = base.map((p) => ({ ...p, advance: nextF32After(p.advance) }));
  const ulp2 = ulp1.map((p) => ({ ...p, advance: nextF32After(p.advance) }));

  assert.equal(matchFontProfile(base, 0, ulp1).match, false);
  assert.equal(matchFontProfile(base, 1, ulp1).match, true);
  assert.equal(matchFontProfile(base, { bits: 1 }, ulp1).match, true);
  assert.equal(matchFontProfile(base, 1, ulp2).match, false);
  assert.equal(matchFontProfile(base, 2, ulp2).match, true);
  assert.equal(ulpDistanceF32(0, -0), 0, '-0 and +0 normalized to zero');

  const epsBase = [{ probeString: '0', advance: 1000 }];
  const epsExact = [{ probeString: '0', advance: Math.fround(1000 * 1.001) }];
  const epsTooFar = [{ probeString: '0', advance: Math.fround(1000 * 1.01) }];
  assert.equal(matchFontProfile(epsBase, 0.001, epsExact).match, true, 'epsilon is inclusive at boundary');
  assert.equal(matchFontProfile(epsBase, 0.001, epsTooFar).match, false);

  const atBoundary = [{ probeString: '0', advance: 1010 }];
  assert.equal(matchFontProfile(epsBase, { epsilon: 0.01 }, atBoundary).match, true, 'relErr == 0.01 passes inclusive boundary');
  assert.equal(matchFontProfile(epsBase, { epsilon: 0.009 }, atBoundary).match, false);

  assert.throws(() => normalizeTolerance(-1), RangeError);
  assert.throws(() => normalizeTolerance('bad'), TypeError);
});

test('matchFontProfile supports profileHash string / h1-h2 pair comparison and tuple inputs', () => {
  const ref = [
    ['0', 10.25],
    [':', 5.5],
    ['2', 10.25],
  ];
  const profileHash = computeFontProfileHash(ref);
  const pair = computeReferenceProbesHash(ref);

  const byHash = matchFontProfile(profileHash, 0, ref);
  assert.equal(byHash.match, true);
  assert.equal(byHash.profileHash, profileHash);

  const wrongHash = matchFontProfile('0000000000000000', 0, ref);
  assert.equal(wrongHash.match, false);
  assert.equal(wrongHash.reason, 'profile-hash-mismatch');

  const byObjectHash = matchFontProfile({ profileHash }, 0, ref);
  assert.equal(byObjectHash.match, true);

  const byPair = matchFontProfile({ h1: pair.h1, h2: pair.h2 }, 0, ref);
  assert.equal(byPair.match, true);

  const byHexH1 = matchFontProfile(pair.h1.toString(16).padStart(8, '0'), 0, ref);
  assert.equal(byHexH1.match, true);

  assert.equal(matchFontProfile(ref, 0, [10.25, 5.5, 10.25]).match, true, 'plain numeric advance array matches');

  assert.equal(computeReferenceProbesHash(ref).profileHash.length, 16);
  assert.notEqual(f32BitsOf(1), f32BitsOf(1.0000002));
  assert.equal(ulpDistanceF32(f32FromBits(0x3f800000), f32FromBits(0x3f800002)), 2);
});

test('FontGenerationController epoch/metricsRev integers increment on invalidate and sample reference probes via injected measure', () => {
  const probes = sampleProbes();
  const measuredMap = new Map(probes.map((p) => [p.probeString, p.advance]));
  const calls = [];
  const controller = new FontGenerationController({
    epoch: 4,
    metricsRev: 7,
    referenceProbes: probes,
    measureProbe: (probeString, index) => {
      calls.push([probeString, index]);
      return measuredMap.get(probeString);
    },
  });

  assert.equal(controller.epoch, 4);
  assert.equal(controller.metricsRev, 7);
  assert.equal(controller.fontGeneration, 4);
  assert.equal(controller.fontProfileHash, computeFontProfileHash(probes));
  assert.equal(controller.prebakedVerified, false);

  const sampled = controller.sampleReferenceProbes();
  assert.equal(calls.length, probes.length, 'measureProbe called once per reference probe');
  assert.equal(sampled.profileHash, controller.fontProfileHash);
  assert.equal(sampled.h1, controller.computeReferenceHash().h1);

  const m1 = controller.matchFontProfile(probes, 0);
  assert.equal(m1.match, true);

  const verified = controller.verifyFontProfile(probes, 1 / 64);
  assert.equal(verified.match, true);
  assert.equal(controller.prebakedVerified, true);

  const epochBefore = controller.epoch;
  const metricsRevBefore = controller.metricsRev;
  const revBefore = controller.revision;
  const retEpoch = controller.invalidate('font-loadingdone');
  assert.equal(retEpoch, epochBefore + 1);
  assert.equal(controller.epoch, epochBefore + 1);
  assert.equal(controller.epoch % 1, 0);
  assert.equal(controller.metricsRev, metricsRevBefore);
  assert.equal(controller.revision, revBefore + 1);
  assert.equal(controller.prebakedVerified, false);
  assert.equal(controller.lastInvalidationReason, 'font-loadingdone');

  controller.bumpMetricsRev();
  assert.equal(controller.metricsRev, metricsRevBefore + 1);

  controller.setFontProfileHash('0123456789abcdef');
  assert.equal(controller.fontProfileHash, '0123456789abcdef');
  assert.equal(controller.epoch, epochBefore + 2, 'invalidate (+1) and fontProfileHash change (+1) advance epoch; metricsRev bump is tracked via metricsRev/revision');

  measuredMap.set('W', measuredMap.get('W') + 2);
  const badVerify = controller.verifyFontProfile(probes, 0);
  assert.equal(badVerify.match, false);
  assert.equal(controller.prebakedVerified, false);
});

test('standalone matchFontProfile without probes compares expected profileHash against controller or tolerates ULP comparison only with actuals', () => {
  const ref = sampleProbes();
  const hash = computeFontProfileHash(ref);
  assert.equal(matchFontProfile(hash, 0, ref).match, true);
  const mismatch = matchFontProfile(hash, 0, ref.map((p, i) => (i === 0 ? { ...p, advance: p.advance + 0.5 } : p)));
  assert.equal(mismatch.match, false);

  const noActual = matchFontProfile({ profileHash: hash });
  assert.equal(noActual.match, false);
  assert.equal(noActual.reason, 'no-actual-probes');
  assert.equal(noActual.failedProbeIndex, -1);
});
