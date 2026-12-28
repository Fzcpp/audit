// M1387 bump-token contract: every operation that announces "font
// metrics may have changed" must strictly move the generation/revision
// tokens that caches key on, and no-ops must not.
//
// AdvanceCache keys on { epoch, metricsRev, revision, fontProfileHash }
// read live from the controller (see advance-cache._syncGeneration), so
// a bump path whose token stalls after an explicit-equal metricsRev,
// a same-hash probe replacement, or a changed probe sample leaves
// stale FOUT-era advances servable. These tests pin the previously
// stalling paths plus strict monotonicity at the safe-integer edge.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  FontGenerationController,
  createFontGenerationController,
} from '../../src/text-l1/font-generation.mjs';
import { AdvanceCache } from '../../src/text-l1/advance-cache.mjs';

const MAX_SAFE = Number.MAX_SAFE_INTEGER;
const PROBES = [
  { probeString: 'A', advance: 10 },
  { probeString: 'B', advance: 20 },
];

function tokenState(c) {
  return {
    epoch: c.epoch,
    metricsRev: c.metricsRev,
    revision: c.revision,
    token: c.getGenerationToken(),
    textMetricsEpoch: c.textMetricsEpoch,
    fontGeneration: c.fontGeneration,
    generation: c.generation,
    snapshot: c.snapshot(),
  };
}

// Every live accessor of the generation must agree after every bump:
// epoch-family getters move together, revision-family getters move
// together, and snapshot() mirrors both.
function assertGettersAgree(c, label) {
  assert.equal(c.fontGeneration, c.epoch, `${label}: fontGeneration getter`);
  assert.equal(c.generation, c.epoch, `${label}: generation getter`);
  assert.equal(c.getGenerationToken(), c.revision, `${label}: getGenerationToken()`);
  assert.equal(c.textMetricsEpoch, c.revision, `${label}: textMetricsEpoch getter`);
  assert.deepEqual(c.snapshot(), {
    epoch: c.epoch,
    metricsRev: c.metricsRev,
    fontProfileHash: c.fontProfileHash,
    revision: c.revision,
    textMetricsEpoch: c.revision,
    prebakedVerified: c.prebakedVerified,
  }, `${label}: snapshot() mirrors live tokens`);
}

test('initial generation token is defined and every getter agrees', () => {
  const c = new FontGenerationController();
  assert.equal(c.epoch, 1);
  assert.equal(c.metricsRev, 0);
  assert.equal(c.revision, 1);
  assert.ok(Number.isInteger(c.getGenerationToken()) && c.getGenerationToken() >= 1,
    'initial generation token defined and positive');
  assertGettersAgree(c, 'initial');

  const seeded = createFontGenerationController({ epoch: 4, metricsRev: 7, revision: 9 });
  assert.equal(seeded.fontGeneration, 4);
  assert.equal(seeded.generation, 4);
  assert.equal(seeded.getGenerationToken(), 9);
  assert.equal(seeded.textMetricsEpoch, 9);
  assertGettersAgree(seeded, 'seeded');

  // -0 normalizes to +0 so a token can never be a signed zero.
  const negZero = new FontGenerationController({ epoch: -0, metricsRev: -0, revision: -0 });
  assert.equal(Object.is(negZero.epoch, 0), true);
  assert.equal(Object.is(negZero.metricsRev, 0), true);
  assertGettersAgree(negZero, 'negZero');
});

test('invalidate() strictly increments epoch and revision on every call', () => {
  const c = new FontGenerationController({ epoch: 3, metricsRev: 5, revision: 2 });
  let prev = tokenState(c);
  for (let i = 1; i <= 4; i += 1) {
    const returned = c.invalidate(`font-${i}`);
    assert.equal(returned, prev.epoch + 1, `invalidate #${i} returns the new epoch`);
    assert.equal(c.epoch, prev.epoch + 1, `invalidate #${i} epoch strictly increases`);
    assert.equal(c.revision, prev.revision + 1, `invalidate #${i} revision strictly increases`);
    assert.equal(c.metricsRev, prev.metricsRev, `invalidate #${i} leaves metricsRev untouched`);
    assert.equal(c.lastInvalidationReason, `font-${i}`);
    assert.equal(c.prebakedVerified, false);
    assertGettersAgree(c, `invalidate #${i}`);
    prev = tokenState(c);
  }
});

test('bumpMetricsRev() with an explicit equal or lower value still strictly increases metricsRev and revision', () => {
  const c = new FontGenerationController({ epoch: 2, metricsRev: 7, revision: 3, prebakedVerified: true });

  // The core stall: re-announcing the current metricsRev must move the
  // cache token, not land back on the value caches already hold.
  assert.equal(c.bumpMetricsRev(7), 8, 'equal explicit advance proceeds to the next value');
  assert.equal(c.revision, 4, 'revision strictly increases on equal-explicit bump');
  assert.equal(c.metricsRev, 8);
  assertGettersAgree(c, 'equal explicit');

  // A lower explicit request can never resurrect a stale cache key.
  assert.equal(c.bumpMetricsRev(1), 9, 'lower explicit advance proceeds past current value');
  assert.equal(c.revision, 5);

  // Higher explicit values are still honored verbatim.
  assert.equal(c.bumpMetricsRev(100), 100);
  assert.equal(c.revision, 6);

  assert.equal(c.bumpMetricsRev(), 101, 'implicit bump increments from current value');
  assert.equal(c.revision, 7);
  assert.equal(c.epoch, 2, 'metrics bumps never move the epoch family');
  assert.equal(c.prebakedVerified, false);
  assertGettersAgree(c, 'bump chain');

  // Repeated bumps stay strictly monotonic in both token families.
  const revisions = [];
  for (let i = 0; i < 3; i += 1) {
    c.bumpMetricsRev(c.metricsRev);
    revisions.push(c.revision);
  }
  assert.deepEqual(revisions, [8, 9, 10], 'repeated equal-explicit bumps never stall');
});

test('setMetricsRev() alias shares the strict bump contract', () => {
  const c = new FontGenerationController({ metricsRev: 4, revision: 1 });
  assert.equal(c.setMetricsRev(4), 5);
  assert.equal(c.revision, 2);
  assert.equal(c.setMetricsRev(), 6);
  assert.equal(c.revision, 3);
  assertGettersAgree(c, 'setMetricsRev alias');
});

test('a pure no-op setFontProfileHash keeps tokens; the same hash with changed reference probes still bumps', () => {
  const c = new FontGenerationController({ referenceProbes: PROBES, prebakedVerified: true });
  const before = tokenState(c);

  c.setFontProfileHash(c.fontProfileHash);
  assert.equal(c.epoch, before.epoch, 'same-hash no-op keeps epoch');
  assert.equal(c.revision, before.revision, 'same-hash no-op keeps revision');
  assert.equal(c.prebakedVerified, true, 'same-hash no-op keeps verification');

  // Same explicit hash but a genuinely different probe list: the probes
  // are the comparison basis, so the token must move even though the
  // hash string does not.
  c.setFontProfileHash(c.fontProfileHash, { referenceProbes: [{ probeString: 'Z', advance: 3 }] });
  assert.equal(c.epoch, before.epoch + 1, 'changed probes bump epoch despite identical hash');
  assert.equal(c.revision, before.revision + 1, 'changed probes bump revision despite identical hash');
  assert.deepEqual(c.referenceProbes, [{ probeString: 'Z', advance: 3 }]);
  assert.equal(c.prebakedVerified, false);
  assertGettersAgree(c, 'same-hash + new probes');

  // Identical replacement probes are a no-op again.
  const stable = tokenState(c);
  c.setFontProfileHash(c.fontProfileHash, { referenceProbes: [{ probeString: 'Z', advance: 3 }] });
  assert.equal(c.epoch, stable.epoch, 'identical probes keep epoch');
  assert.equal(c.revision, stable.revision, 'identical probes keep revision');

  // A genuinely changed hash still bumps exactly once per call.
  c.setFontProfileHash('aaaaaaaaaaaaaaaa');
  assert.equal(c.epoch, stable.epoch + 1);
  assert.equal(c.revision, stable.revision + 1);
  assert.equal(c.fontProfileHash, 'aaaaaaaaaaaaaaaa');
  assertGettersAgree(c, 'changed hash');
});

test('sampleReferenceProbes()/setCurrentProbes() bump the cache token only when the sampled probes actually change', () => {
  const c = new FontGenerationController({
    referenceProbes: PROBES,
    measureProbe: (s) => (s === 'A' ? 999 : 20),
    prebakedVerified: true,
  });
  const before = tokenState(c);

  const sampled = c.sampleReferenceProbes();
  assert.equal(sampled.profileHash !== c.fontProfileHash, true, 'sampled profile differs from prebaked reference');
  assert.equal(c.revision, before.revision + 1, 'changed sample bumps revision (cache token)');
  assert.equal(c.getGenerationToken(), before.revision + 1);
  assert.equal(c.textMetricsEpoch, before.revision + 1);
  assert.equal(c.epoch, before.epoch, 'sampling does not move the epoch family');
  assert.equal(c.prebakedVerified, false);
  assertGettersAgree(c, 'changed sample');

  // Re-sampling the same measurements is a no-op for the token: caches
  // keyed on the revision keep serving their (still valid) entries.
  const stable = tokenState(c);
  c.sampleReferenceProbes();
  assert.equal(c.revision, stable.revision, 'identical re-sample keeps revision');

  c.setCurrentProbes([{ probeString: 'A', advance: 999 }, { probeString: 'B', advance: 20 }]);
  assert.equal(c.revision, stable.revision, 'identical setCurrentProbes keeps revision');

  c.setCurrentProbes([{ probeString: 'A', advance: 1 }, { probeString: 'B', advance: 20 }]);
  assert.equal(c.revision, stable.revision + 1, 'changed setCurrentProbes bumps revision');
  assertGettersAgree(c, 'changed setCurrentProbes');
});

test('separate controllers keep independent generations; one controller use invalidates all font keys (global design)', () => {
  const a = new FontGenerationController({ epoch: 1, metricsRev: 1 });
  const b = new FontGenerationController({ epoch: 1, metricsRev: 1 });

  a.invalidate('a-font-loaded');
  a.bumpMetricsRev();
  assert.equal(a.epoch, 2);
  assert.equal(a.metricsRev, 2);
  assert.equal(b.epoch, 1, 'bumping one controller never touches another instance');
  assert.equal(b.metricsRev, 1);
  assert.equal(b.revision, 1);

  // FontGenerationController generations are global: the design has no
  // per-family/face sub-token, so a single bump invalidates entries for
  // every fontKeyId in a bound AdvanceCache.
  const cache = new AdvanceCache({ generation: a });
  cache.setCharAdvance(1, 65, 12);
  cache.setCharAdvance(2, 65, 34);
  assert.equal(cache.getCharAdvance(1, 65), 12);
  assert.equal(cache.getCharAdvance(2, 65), 34);
  a.bumpMetricsRev();
  assert.equal(cache.getCharAdvance(1, 65), undefined, 'font key 1 invalidated by the global bump');
  assert.equal(cache.getCharAdvance(2, 65), undefined, 'font key 2 invalidated by the global bump');
});

test('AdvanceCache bound to a controller drops entries on every token-moving path (cache-key integration)', () => {
  const probes = [{ probeString: 'A', advance: 10 }, { probeString: 'B', advance: 20 }];
  const c = new FontGenerationController({ referenceProbes: probes, metricsRev: 3 });
  const cache = new AdvanceCache({ generation: c });

  const refillAndAssertDrop = (label, mutate) => {
    cache.setCharAdvance(1, 65, 12);
    assert.equal(cache.getCharAdvance(1, 65), 12, `${label}: entry cached before mutation`);
    const dropsBefore = cache.generationDrops;
    mutate();
    assert.equal(cache.getCharAdvance(1, 65), undefined, `${label}: cached entry dropped after mutation`);
    assert.equal(cache.generationDrops, dropsBefore + 1, `${label}: exactly one generation drop`);
  };

  refillAndAssertDrop('invalidate', () => c.invalidate('font-loaded'));
  refillAndAssertDrop('bumpMetricsRev(equal explicit)', () => c.bumpMetricsRev(c.metricsRev));
  refillAndAssertDrop('bumpMetricsRev(lower explicit)', () => c.bumpMetricsRev(0));
  refillAndAssertDrop('setFontProfileHash(changed)', () => c.setFontProfileHash('0123456789abcdef'));
  refillAndAssertDrop('sampleReferenceProbes(changed)', () => c.setMetricsRev(c.metricsRev) && c.sampleReferenceProbes(() => 777));
  c.setCurrentProbes([{ probeString: 'Z', advance: 3 }]);
  refillAndAssertDrop('setCurrentProbes(changed)', () => c.setCurrentProbes([{ probeString: 'Q', advance: 9 }]));

  // A no-op re-set of the same hash/probes must NOT drop the cache.
  cache.setCharAdvance(1, 65, 12);
  const dropsBefore = cache.generationDrops;
  c.setFontProfileHash(c.fontProfileHash);
  assert.equal(cache.getCharAdvance(1, 65), 12, 'no-op setFontProfileHash keeps cached entries');
  assert.equal(cache.generationDrops, dropsBefore, 'no-op records no generation drop');
});

test('repeated bumps are strictly monotonic and refuse to wrap or silently stall at MAX_SAFE_INTEGER', () => {
  const MAX = MAX_SAFE;
  const c = new FontGenerationController({ epoch: MAX - 3, metricsRev: 1, revision: 1 });
  const epochs = [];
  for (let i = 0; i < 3; i += 1) {
    c.invalidate('tick');
    epochs.push(c.epoch);
  }
  assert.deepEqual(epochs, [MAX - 2, MAX - 1, MAX], 'epoch climbs to the ceiling without wrapping to 0');
  assert.equal(c.revision, 4);

  // At the ceiling the next bump fails loudly and atomically: no wrap,
  // no partial increment of the sibling token.
  assert.throws(() => c.invalidate('overflow'), RangeError);
  assert.equal(c.epoch, MAX, 'epoch stays at ceiling after refused bump');
  assert.equal(c.revision, 4, 'revision untouched by refused bump');

  // An explicit equal-value metrics bump at the ceiling cannot advance
  // past it, so it refuses instead of stalling on the cached value.
  const atMetricsCeiling = new FontGenerationController({ metricsRev: MAX, revision: 5 });
  assert.throws(() => atMetricsCeiling.bumpMetricsRev(MAX), RangeError);
  assert.equal(atMetricsCeiling.metricsRev, MAX);
  assert.equal(atMetricsCeiling.revision, 5);

  // An explicit higher request exactly at the ceiling is legal (pin).
  const nearCeiling = new FontGenerationController({ metricsRev: MAX - 1, revision: 5 });
  assert.equal(nearCeiling.bumpMetricsRev(MAX), MAX);
  assert.equal(nearCeiling.revision, 6);
  assertGettersAgree(nearCeiling, 'ceiling pin');
});

test('verifyFontProfile mismatch bumps tokens; a passing verify leaves them untouched', () => {
  const c = new FontGenerationController({
    referenceProbes: PROBES,
    measureProbe: (s) => (s === 'A' ? 10 : 20),
    epoch: 2,
    revision: 3,
  });
  const before = tokenState(c);

  assert.equal(c.verifyFontProfile(PROBES, 0).match, true);
  assert.equal(c.epoch, before.epoch, 'passing verify keeps epoch');
  assert.equal(c.revision, before.revision, 'passing verify keeps revision');
  assert.equal(c.prebakedVerified, true);

  const mismatch = c.verifyFontProfile(PROBES, 0, [{ probeString: 'A', advance: 999 }, { probeString: 'B', advance: 20 }]);
  assert.equal(mismatch.match, false);
  assert.equal(c.epoch, before.epoch + 1, 'mismatch bumps epoch');
  assert.equal(c.revision, before.revision + 1, 'mismatch bumps revision');
  assert.equal(c.prebakedVerified, false);
  assertGettersAgree(c, 'verify mismatch');
});
