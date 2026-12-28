// M1197 font-generation invariant hardening: public-contract edge cases
// that must hold after hardening (each hardened case is RED on the
// unhardened source; valid-input pins stay GREEN before and after).
// Error-code conventions follow the module itself: RangeError for
// out-of-domain numeric tolerances/counters, TypeError for malformed
// probe shapes, RangeError for non-finite sampled advances.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  FontGenerationController,
  computeFontProfileHash,
  f32BitsOf,
  f32FromBits,
  matchFontProfile,
  nextF32After,
  normalizeReferenceProbes,
  normalizeTolerance,
  ulpDistanceF32,
} from '../../src/text-l1/font-generation.mjs';

const MAX_SAFE = Number.MAX_SAFE_INTEGER;
const hostile = (obj, prop) => {
  Object.defineProperty(obj, prop, {
    enumerable: true,
    get() { throw new Error(`${prop} boom`); },
  });
  return obj;
};
const throwingValueOf = { valueOf() { throw new Error('valueOf boom'); } };
const refProbes = [
  { probeString: 'A', advance: 10 },
  { probeString: 'B', advance: 20 },
];

test('normalizeTolerance rejects wrong-typed and out-of-domain tolerances with RangeError (no silent coercion)', () => {
  for (const bad of [
    { bits: null }, { bits: Symbol('b') }, { bits: 10n }, { bits: true },
    { bits: '2' }, { bits: -1 }, { bits: 1.5 }, { bits: 2 ** 53 },
    { epsilon: null }, { epsilon: Symbol('e') }, { eps: 10n }, { epsilon: '0.1' },
    { epsilon: -0.1 }, { epsilon: NaN }, { epsilon: Infinity },
  ]) {
    assert.throws(() => normalizeTolerance(bad), RangeError, `normalizeTolerance(${Object.prototype.toString.call(bad)}) must throw RangeError`);
  }
  assert.throws(() => normalizeTolerance(2 ** 53), RangeError, 'primitive bits above MAX_SAFE_INTEGER');
  assert.throws(() => normalizeTolerance(-1), RangeError, 'negative primitive');
  assert.throws(() => normalizeTolerance(NaN), RangeError, 'NaN primitive');
  assert.throws(() => normalizeTolerance(Infinity), RangeError, 'infinite primitive');

  // A hostile accessor must degrade to "unsupported tolerance" (TypeError),
  // never letting the getter's own error escape.
  assert.throws(
    () => normalizeTolerance(hostile({}, 'bits')),
    { name: 'TypeError', message: /unsupported/ },
  );
  assert.throws(
    () => normalizeTolerance(hostile({}, 'epsilon')),
    { name: 'TypeError', message: /unsupported/ },
  );

  // -0 normalizes to +0 in every numeric field.
  assert.equal(Object.is(normalizeTolerance(-0).bits, 0), true, 'primitive -0 bits is +0');
  assert.equal(Object.is(normalizeTolerance({ bits: -0 }).bits, 0), true, '{bits:-0} is +0');
  assert.equal(Object.is(normalizeTolerance({ epsilon: -0 }).epsilon, 0), true, '{epsilon:-0} is +0');

  // Valid inputs unchanged (pins).
  assert.deepEqual(normalizeTolerance(undefined), { mode: 'bits', bits: 0, epsilon: 0 });
  assert.deepEqual(normalizeTolerance(null), { mode: 'bits', bits: 0, epsilon: 0 });
  assert.deepEqual(normalizeTolerance(2), { mode: 'bits', bits: 2, epsilon: 0 });
  assert.deepEqual(normalizeTolerance(0.25), { mode: 'epsilon', bits: 0, epsilon: 0.25 });
  assert.deepEqual(normalizeTolerance({ bits: MAX_SAFE }), { mode: 'bits', bits: MAX_SAFE, epsilon: 0 });
  assert.deepEqual(normalizeTolerance(MAX_SAFE), { mode: 'bits', bits: MAX_SAFE, epsilon: 0 });
  assert.deepEqual(normalizeTolerance({ eps: 0.001 }), { mode: 'epsilon', bits: 0, epsilon: 0.001 });
  assert.deepEqual(normalizeTolerance({ relativeEpsilon: 0.002 }), { mode: 'epsilon', bits: 0, epsilon: 0.002 });
  assert.deepEqual(normalizeTolerance({ bits: undefined, epsilon: 0.01 }), { mode: 'epsilon', bits: 0, epsilon: 0.01 });
});

test('f32 helpers are total: exotic inputs degrade to NaN semantics instead of leaking coercion errors', () => {
  assert.equal(f32BitsOf(Symbol('x')), f32BitsOf(NaN), 'Symbol bits degrade to NaN bits');
  assert.equal(f32BitsOf(throwingValueOf), f32BitsOf(NaN), 'hostile valueOf degrades to NaN bits');
  assert.equal(ulpDistanceF32(Symbol('x'), 1), Infinity);
  assert.equal(ulpDistanceF32(1, throwingValueOf), Infinity);
  assert.equal(Number.isNaN(nextF32After(Symbol('x'))), true, 'nextF32After(Symbol) is NaN');
  assert.equal(Object.is(f32FromBits(Symbol('x')), 0), true, 'f32FromBits(Symbol) degrades to +0 like undefined');

  // Valid inputs unchanged (pins).
  assert.equal(f32BitsOf(10n), f32BitsOf(10), 'BigInt numeric input still coerces');
  assert.equal(f32BitsOf('1.5'), f32BitsOf(1.5), 'numeric string still coerces');
  assert.equal(f32BitsOf(null), 0, 'null still coerces to +0 bits');
  assert.equal(ulpDistanceF32(NaN, 1), Infinity);
  assert.equal(ulpDistanceF32(1, 1), 0);
  assert.equal(ulpDistanceF32(-0, 0), 0);
  assert.equal(Number.isNaN(nextF32After(NaN)), true);
  assert.ok(nextF32After(1) > 1);
  assert.equal(f32FromBits(0x3f800000), 1);
  assert.equal(f32FromBits('0x3f800000'), 1);
});

test('normalizeReferenceProbes rejects null/boolean/BigInt/Symbol advances and non-string labels', () => {
  const badAdvance = [
    [{ probeString: 'x', advance: null }],
    [['A', null]],
    [{ probeString: 'A', advance: true }],
    [{ probeString: 'A', advance: 10n }],
    [{ probeString: 'A', advance: Symbol('a') }],
    [{ probeString: 'A', advance: throwingValueOf }],
    [hostile({ probeString: 'A' }, 'advance')],
  ];
  for (const input of badAdvance) {
    assert.throws(
      () => normalizeReferenceProbes(input),
      { name: 'TypeError', message: /advance/ },
      'malformed advance must surface as a TypeError naming the advance',
    );
  }
  const badLabel = [
    [{ probeString: null, advance: 10 }],
    [{ probeString: Symbol('A'), advance: 10 }],
    [{ probeString: true, advance: 10 }],
    [hostile({ advance: 10 }, 'probeString')],
  ];
  for (const input of badLabel) {
    assert.throws(
      () => normalizeReferenceProbes(input),
      { name: 'TypeError', message: /probeString/ },
      'malformed probeString must surface as a TypeError naming the probeString',
    );
  }
  assert.throws(
    () => computeFontProfileHash([hostile({ probeString: 'A' }, 'advance')]),
    { name: 'TypeError', message: /advance/ },
    'hostile probe items must not abort hashing with the getter error',
  );

  // Valid shapes unchanged (pins): numeric-string advance and numeric
  // probeString keep their historical coercion.
  assert.deepEqual(normalizeReferenceProbes([{ probeString: 'A', advance: '10' }]), [{ probeString: 'A', advance: 10 }]);
  assert.deepEqual(normalizeReferenceProbes([{ probeString: 65, advance: 10 }]), [{ probeString: '65', advance: 10 }]);
  assert.deepEqual(normalizeReferenceProbes([['A', 10]]), [{ probeString: 'A', advance: 10 }]);
  assert.deepEqual(normalizeReferenceProbes([{ text: 'A', advance: 10 }]), [{ probeString: 'A', advance: 10 }]);
  assert.throws(() => normalizeReferenceProbes([{ probeString: 'A' }]), TypeError, 'missing advance still rejected');
});

test('FontGenerationController constructor validates counters consistently and degrades hostile getters', () => {
  assert.throws(() => new FontGenerationController({ epoch: Symbol('e') }), RangeError);
  assert.throws(() => new FontGenerationController({ epoch: 10n }), RangeError);
  assert.throws(() => new FontGenerationController({ epoch: '4' }), RangeError);
  assert.throws(() => new FontGenerationController({ epoch: 2 ** 53 }), RangeError);
  assert.throws(() => new FontGenerationController({ metricsRev: -1 }), RangeError);
  assert.equal(Object.is(new FontGenerationController({ epoch: -0 }).epoch, 0), true, 'epoch -0 normalizes to +0');

  // Hostile option getters fall back to defaults instead of aborting construction.
  assert.equal(new FontGenerationController(hostile({}, 'epoch')).epoch, 1);
  assert.equal(new FontGenerationController(hostile({}, 'metricsRev')).metricsRev, 0);
  assert.equal(new FontGenerationController(hostile({}, 'measureProbe')).measureProbe, null);
  assert.deepEqual(new FontGenerationController(hostile({}, 'referenceProbes')).referenceProbes, []);

  // Valid construction unchanged (pins).
  const c = new FontGenerationController({ epoch: 4, metricsRev: 7, revision: 3 });
  assert.equal(c.epoch, 4);
  assert.equal(c.metricsRev, 7);
  assert.equal(c.revision, 3);
  const d = new FontGenerationController();
  assert.equal(d.epoch, 1);
  assert.equal(d.metricsRev, 0);
  assert.equal(d.revision, 1);
});

test('counter increments refuse to cross MAX_SAFE_INTEGER and leave state untouched', () => {
  const atEpochMax = new FontGenerationController({ epoch: MAX_SAFE, revision: 5, prebakedVerified: true });
  assert.throws(() => atEpochMax.invalidate('x'), RangeError);
  assert.equal(atEpochMax.epoch, MAX_SAFE);
  assert.equal(atEpochMax.revision, 5);
  assert.equal(atEpochMax.prebakedVerified, true);

  const atRevisionMax = new FontGenerationController({ epoch: 1, revision: MAX_SAFE, prebakedVerified: true });
  assert.throws(() => atRevisionMax.invalidate('x'), RangeError);
  assert.equal(atRevisionMax.epoch, 1, 'epoch must not advance when revision cannot');
  assert.equal(atRevisionMax.revision, MAX_SAFE);

  const atMetricsMax = new FontGenerationController({ metricsRev: MAX_SAFE, revision: 2 });
  assert.throws(() => atMetricsMax.bumpMetricsRev(), RangeError);
  assert.equal(atMetricsMax.metricsRev, MAX_SAFE);
  assert.equal(atMetricsMax.revision, 2);

  const refsBefore = [{ probeString: 'A', advance: 10 }];
  const atEpochMax2 = new FontGenerationController({ epoch: MAX_SAFE, revision: 2, referenceProbes: refsBefore });
  const hashBefore = atEpochMax2.fontProfileHash;
  assert.throws(() => atEpochMax2.setReferenceProbes([{ probeString: 'B', advance: 12 }]), RangeError);
  assert.deepEqual(atEpochMax2.referenceProbes, refsBefore);
  assert.equal(atEpochMax2.fontProfileHash, hashBefore);
  assert.equal(atEpochMax2.epoch, MAX_SAFE);

  // A failing verification at the ceiling throws instead of half-applying
  // the mismatch bump; prebakedVerified keeps its previous value.
  const verifyAtMax = new FontGenerationController({
    epoch: MAX_SAFE, revision: 2, referenceProbes: refProbes, measureProbe: () => 999, prebakedVerified: true,
  });
  assert.throws(() => verifyAtMax.verifyFontProfile(refProbes, 0), RangeError);
  assert.equal(verifyAtMax.epoch, MAX_SAFE);
  assert.equal(verifyAtMax.prebakedVerified, true);

  // Setting a counter explicitly to MAX_SAFE remains legal (pins).
  const explicit = new FontGenerationController({ metricsRev: 1, revision: 2 });
  assert.equal(explicit.bumpMetricsRev(MAX_SAFE), MAX_SAFE);
  assert.equal(explicit.revision, 3);
});

test('invalidate and setFontProfileHash validate before mutating (failed calls are atomic)', () => {
  const c = new FontGenerationController({
    epoch: 5, revision: 3, metricsRev: 7, referenceProbes: refProbes, prebakedVerified: true,
  });
  c.invalidate('prev');
  const snapshotBefore = { epoch: c.epoch, revision: c.revision, metricsRev: c.metricsRev, hash: c.fontProfileHash };

  assert.throws(() => c.invalidate({ metricsRev: -1 }), RangeError);
  assert.equal(c.epoch, snapshotBefore.epoch, 'epoch must not advance when metricsRev validation fails');
  assert.equal(c.revision, snapshotBefore.revision);
  assert.equal(c.metricsRev, snapshotBefore.metricsRev);
  assert.equal(c.prebakedVerified, false, 'still false from the prior invalidate');
  assert.equal(c.lastInvalidationReason, 'prev');

  assert.throws(() => c.invalidate({ metricsRev: 2 ** 53 }), RangeError);
  assert.equal(c.epoch, snapshotBefore.epoch);

  assert.throws(() => c.invalidate({ referenceProbes: [{ advance: 10 }] }), TypeError);
  assert.equal(c.epoch, snapshotBefore.epoch, 'epoch must not advance when probe validation fails');
  assert.equal(c.revision, snapshotBefore.revision);
  assert.equal(c.fontProfileHash, snapshotBefore.hash);
  assert.deepEqual(c.referenceProbes, refProbes);

  assert.throws(
    () => c.setFontProfileHash('newhash', { referenceProbes: [{ advance: 10 }] }),
    TypeError,
  );
  assert.equal(c.fontProfileHash, snapshotBefore.hash, 'hash must not change when replacement probes are invalid');
  assert.equal(c.epoch, snapshotBefore.epoch);

  // Valid combined updates still apply together (pins).
  c.invalidate({ metricsRev: 9, referenceProbes: [{ probeString: 'Z', advance: 3 }] });
  assert.equal(c.metricsRev, 9);
  assert.equal(c.referenceProbes[0].probeString, 'Z');
  assert.equal(c.epoch, snapshotBefore.epoch + 1);
});

test('matchFontProfile and sampling never leak coercion errors from actuals or measures', () => {
  const hostileAdvance = matchFontProfile(refProbes, 0, [
    { probeString: 'A', advance: throwingValueOf },
    { probeString: 'B', advance: 20 },
  ]);
  assert.equal(hostileAdvance.match, false);
  assert.equal(hostileAdvance.reason, 'non-finite-advance');
  assert.equal(hostileAdvance.failedProbeIndex, 0);

  const symbolMeasure = matchFontProfile(refProbes, 0, (s) => (s === 'A' ? Symbol('a') : 20));
  assert.equal(symbolMeasure.match, false);
  assert.equal(symbolMeasure.reason, 'non-finite-advance');

  // An unreadable reference spec degrades to the structured
  // empty-reference failure instead of throwing the getter error.
  const hostileRef = matchFontProfile(hostile({}, 'probes'), 0, refProbes);
  assert.equal(hostileRef.match, false);
  assert.equal(hostileRef.reason, 'empty-reference-probes');

  // A Symbol pair hash is a mismatch, not a conversion crash.
  const symbolHash = matchFontProfile({ h1: Symbol('h') }, 0, refProbes);
  assert.equal(symbolHash.match, false);
  assert.equal(symbolHash.reason, 'profile-hash-mismatch');

  // A hostile iterable actual degrades to no-actual-probes.
  const hostileIterable = { [Symbol.iterator]() { throw new Error('iter boom'); } };
  const hostileActual = matchFontProfile(refProbes, 0, hostileIterable);
  assert.equal(hostileActual.match, false);
  assert.equal(hostileActual.reason, 'no-actual-probes');

  // Sampling converts exotic measure results into the documented
  // non-finite RangeError instead of leaking Number() conversion errors.
  const sampler = new FontGenerationController({ referenceProbes: refProbes });
  assert.throws(() => sampler.sampleReferenceProbes(() => Symbol('a')), { name: 'RangeError', message: /non-finite/ });
  assert.throws(() => sampler.sampleReferenceProbes(() => throwingValueOf), { name: 'RangeError', message: /non-finite/ });

  // Valid paths unchanged (pins).
  assert.equal(matchFontProfile(refProbes, 0, refProbes).match, true);
  assert.equal(sampler.sampleReferenceProbes((s) => (s === 'A' ? 10 : 20)).probes.length, 2);
});

test('valid-input behavior is unchanged (regression pins)', () => {
  assert.equal(computeFontProfileHash(refProbes), computeFontProfileHash(refProbes.map((p) => ({ ...p }))));
  assert.match(computeFontProfileHash(refProbes), /^[0-9a-f]{16}$/);
  assert.equal(matchFontProfile(refProbes, 0, refProbes).match, true);
  assert.equal(matchFontProfile(refProbes, { bits: 1 }, { h1: 0 }).match, false);

  const measured = new Map(refProbes.map((p) => [p.probeString, p.advance]));
  const c = new FontGenerationController({
    epoch: 2, metricsRev: 3, referenceProbes: refProbes, measureProbe: (s) => measured.get(s),
  });
  assert.equal(c.verifyFontProfile(refProbes, 0).match, true);
  assert.equal(c.prebakedVerified, true);
  const epochBefore = c.epoch;
  c.invalidate('font-loaded');
  assert.equal(c.epoch, epochBefore + 1);
  assert.equal(c.metricsRev, 3);
  assert.equal(c.lastInvalidationReason, 'font-loaded');
  assert.equal(c.bumpMetricsRev(), 4);
});
