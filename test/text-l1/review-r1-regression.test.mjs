import test from 'node:test';
import assert from 'node:assert/strict';
import {
  FontGenerationController,
  computeFontProfileHash,
  matchFontProfile,
} from '../../src/text-l1/font-generation.mjs';
import {
  AdvanceCache,
  callAdvanceResolver,
  kerningPairKey,
} from '../../src/text-l1/advance-cache.mjs';
import {
  diffPenPositions,
  measureSlotText,
  penRun,
} from '../../src/text-l1/pen-run.mjs';

function avtSpec(extra = {}) {
  return {
    fontKeyId: 1,
    advancesRef: new Map([[65, 12], [86, 11], [84, 10]]),
    letterSpacing: 0,
    availWidth: 200,
    fixedWidth: true,
    intrinsicWidthIsolation: true,
    whiteSpace: 'nowrap',
    textAlign: 'left',
    lineHeight: 20,
    baselineY: 15,
    ...extra,
  };
}

test('P1-1: AV and AVT glyph origins match Chrome origin-to-origin geometry, and widths match prefix-difference TextBundle advances', () => {
  const kernTable = new Map([
    [kerningPairKey(65, 86), -2],
    [kerningPairKey(86, 84), -3],
  ]);

  const av = measureSlotText(avtSpec({ kerningTable: kernTable }), 'AV');
  assert.equal(av.tier, 1);
  assert.equal(av.pen.fastPath, true);
  assert.deepEqual(Array.from(av.pen.x), [0, 10], 'V origin = x[0] + adv0(A) + kern(A,V) = 12 - 2 = 10');
  assert.equal(av.width, 21, 'width = adv0(A) + adv0(V) + kern(A,V) = 12 + 11 - 2 = 21');
  assert.equal(av.pen.firstLineWidth, 21);
  assert.deepEqual(Array.from(av.pen.widths), [12, 9], 'widths are prefix-difference advances W(AV)-W(A)=9');
  assert.equal(Array.from(av.pen.widths).reduce((a, b) => a + b, 0), av.width);
  assert.deepEqual(Array.from(av.pen.stepOrigins), [10, 11], 'origin-to-origin steps: A->V is 10, last glyph advance is 11');
  assert.equal(Math.fround(av.pen.x[1] + av.pen.widths[0] - av.pen.widths[1]), 13);

  const avt = measureSlotText(avtSpec({ kerningTable: kernTable }), 'AVT');
  assert.equal(avt.tier, 1);
  assert.deepEqual(Array.from(avt.pen.x), [0, 10, 18], 'x[1]=12-2=10, x[2]=10+11-3=18');
  assert.equal(avt.width, 28, 'total width = 12+11+10-2-3 = 28 = x[2] + adv0(T) = 18+10');
  assert.deepEqual(Array.from(avt.pen.widths), [12, 9, 7], 'adv[2] = adv0(T) + kern(V,T) = 10-3 = 7');
  assert.deepEqual(Array.from(avt.pen.stepOrigins), [10, 8, 10]);
  assert.equal(Array.from(avt.pen.widths).reduce((a, b) => a + b, 0), avt.width);

  const viaAdvanceCache = penRun({
    ...avtSpec({
      advancesRef: new AdvanceCache({
        advanceTable: new Map([[65, 12], [86, 11], [84, 10]]),
        kerningTable: kernTable,
      }),
    }),
    text: 'AVT',
  });
  assert.equal(viaAdvanceCache.tier, 1);
  assert.deepEqual(Array.from(viaAdvanceCache.x), [0, 10, 18]);
  assert.equal(viaAdvanceCache.width, 28);

  const lsAvt = penRun(avtSpec({ kerningTable: kernTable, letterSpacing: 1, text: 'AVT' }));
  assert.equal(lsAvt.tier, 1);
  assert.deepEqual(Array.from(lsAvt.x), [0, 11, 20]);
  assert.equal(lsAvt.width, 31);
  assert.equal(Array.from(lsAvt.widths).reduce((a, b) => a + b, 0), 31);
});

test('P1-1: compact kern table lookup in penRun is identical to AdvanceCache (AV string key, l:r, numeric, nested, per-font buckets)', () => {
  const pairKey = kerningPairKey(65, 86);
  const tables = [
    new Map([['AV', -2]]),
    new Map([['65:86', -2]]),
    new Map([['65,86', -2]]),
    new Map([[pairKey, -2]]),
    new Map([[65, new Map([[86, -2]])]]),
    new Map([[1, new Map([[pairKey, -2]])]]),
    new Map([['1', new Map([['AV', -2]])]]),
  ];

  for (const table of tables) {
    const cache = new AdvanceCache({ kerningTable: table });
    assert.equal(cache.advance(65, 86, 1), -2, `AdvanceCache finds kern for ${String(table.keys().next().value)}`);
    const r = penRun(avtSpec({ fontKeyId: 1, kerningTable: table, text: 'AV' }));
    assert.equal(r.tier, 1);
    assert.deepEqual(Array.from(r.x), [0, 10], 'penRun must find the same kern instead of silently dropping to 0');
    assert.equal(r.width, 21);
  }

  const fontBucketOnly = new Map([[2, new Map([['AV', -4]])]]);
  const rFont1 = penRun(avtSpec({ fontKeyId: 1, kerningTable: fontBucketOnly, text: 'AV' }));
  assert.deepEqual(Array.from(rFont1.x), [0, 12], 'fontKeyId 1 does not read bucket 2 kern');
  const rFont2 = penRun(avtSpec({ fontKeyId: 2, kerningTable: fontBucketOnly, text: 'AV' }));
  assert.deepEqual(Array.from(rFont2.x), [0, 8], 'fontKeyId 2 reads its own bucket kern -4');
});

test('P1-2: measureSlotText rejects L1 after verifyFontProfile failure or controller.invalidate() and diffPenPositions blocks cross-generation patches', () => {
  const probes = [{ probeString: '0', advance: 10 }, { probeString: '2', advance: 10 }];
  const ctrl = new FontGenerationController({
    referenceProbes: probes,
    metricsRev: 5,
    epoch: 1,
    prebakedVerified: true,
    measureProbe: () => 20,
  });

  const slot = {
    advancesRef: new Map([[50, 10]]),
    fontKeyId: 1,
    availWidth: 100,
    fixedWidth: true,
    intrinsicWidthIsolation: true,
    whiteSpace: 'nowrap',
    fontMetricsRev: 5,
  };

  const beforeVerify = measureSlotText(slot, '2', { generation: ctrl });
  assert.equal(beforeVerify.tier, 1, 'explicitly prebakedVerified:true controller with matching epoch allows L1');
  assert.equal(beforeVerify.pen.epoch, 1);
  assert.equal(beforeVerify.pen.metricsRev, 5);

  const badVerify = ctrl.verifyFontProfile(undefined, 0);
  assert.equal(badVerify.match, false);
  assert.equal(ctrl.prebakedVerified, false);
  assert.equal(ctrl.metricsRev, 5);

  const afterFail = measureSlotText(slot, '2', { generation: ctrl });
  assert.equal(afterFail.tier, 2, 'static prebaked advancesRef must not enter L1 when prebakedVerified=false');
  assert.equal(afterFail.needsLayout, true);
  assert.equal(afterFail.reason, 'font-profile-unverified');

  const ctrl2 = new FontGenerationController({
    referenceProbes: probes,
    metricsRev: 5,
    epoch: 1,
    prebakedVerified: true,
  });
  const boundCache = new AdvanceCache({
    generation: ctrl2,
    advanceTable: new Map([[50, 10]]),
  });
  const slotWithCache = { ...slot, advancesRef: boundCache };
  const preInvalidate = measureSlotText(slotWithCache, '2', { generation: ctrl2 });
  assert.equal(preInvalidate.tier, 1);

  ctrl2.invalidate('late-font');
  assert.equal(ctrl2.epoch, 2);
  assert.equal(ctrl2.metricsRev, 5, 'metricsRev unchanged on plain invalidate()');
  assert.equal(ctrl2.prebakedVerified, false);

  const afterInvalidate = measureSlotText(slotWithCache, '2', { generation: ctrl2 });
  assert.equal(afterInvalidate.tier, 2);
  assert.ok(afterInvalidate.reason === 'font-generation-mismatch' || afterInvalidate.reason === 'font-profile-unverified');

  const slotExplicitEpoch = measureSlotText({ ...slot, epoch: 1 }, '2', { generation: ctrl2 });
  assert.equal(slotExplicitEpoch.tier, 2);
  assert.equal(slotExplicitEpoch.reason, 'font-generation-mismatch');

  const slotPrevEpoch = measureSlotText({ ...slot, previousPen: preInvalidate.pen }, '2', { generation: ctrl2 });
  assert.equal(slotPrevEpoch.tier, 2);

  const diffDirect = diffPenPositions(preInvalidate.pen, afterInvalidate.pen);
  assert.equal(diffDirect.canPatch, false);
  assert.equal(diffDirect.changed, true);
  assert.equal(diffDirect.reason, 'generation-changed');

  const diffMetricsRev = diffPenPositions(
    { ...preInvalidate.pen, epoch: 2, metricsRev: 5 },
    { ...preInvalidate.pen, epoch: 2, metricsRev: 6 },
  );
  assert.equal(diffMetricsRev.canPatch, false);
  assert.equal(diffMetricsRev.changed, true);
  assert.equal(diffMetricsRev.reason, 'generation-changed');
});

test('P2-1: 1-arg (ch) resolver receives single-character string matching WebIDL measureText semantics; never guesses fontKeyId', () => {
  const charWidths = { '2': 10, ':': 5, '5': 10, '7': 10 };
  const fakeMeasureText = (input) => {
    const s = String(input);
    let w = 0;
    for (const ch of s) w += charWidths[ch] ?? 0;
    return { width: w };
  };
  const received = [];
  const advanceProvider = (ch) => {
    received.push(ch);
    return fakeMeasureText(ch).width;
  };

  const r = measureSlotText({
    fontKeyId: 50,
    advanceProvider,
    fixedWidth: true,
    intrinsicWidthIsolation: true,
    availWidth: 100,
    whiteSpace: 'nowrap',
  }, '2:57');

  assert.equal(r.tier, 1);
  assert.equal(r.width, 35, 'must sum adv0(2)+adv0(:)+adv0(5)+adv0(7) = 35, not measureText("50") widths');
  assert.deepEqual(Array.from(r.pen.widths), [10, 5, 10, 10]);
  assert.deepEqual(received, ['2', ':', '5', '7'], 'every resolver call received single-character strings');
});

test('P2-1: multi-arg resolvers use explicit advanceResolverArg and never blindly receive numeric fontKeyId', () => {
  const byCp = new Map([[50, 10], [58, 5], [53, 10], [55, 10]]);
  const cpPrevFn = (cp, prevCp) => {
    assert.equal(typeof cp, 'number');
    return byCp.get(cp);
  };
  const badGuess = penRun({
    text: '2:57',
    fontKeyId: 50,
    advancesRef: cpPrevFn,
    availWidth: 100,
    fixedWidth: true,
  });
  assert.equal(badGuess.tier, 2, 'undeclared 2-arg (cp, prevCp) must not silently tier-1 with wrong fontKeyId data');
  assert.equal(badGuess.reason, 'advance-missing');

  const declaredCpPrev = penRun({
    text: '2:57',
    fontKeyId: 50,
    advancesRef: cpPrevFn,
    advanceResolverArg: 'cp_prev',
    availWidth: 100,
    fixedWidth: true,
  });
  assert.equal(declaredCpPrev.tier, 1);
  assert.equal(declaredCpPrev.width, 35);

  const fontCpFn = (fontKeyId, cp) => (fontKeyId === 50 ? byCp.get(cp) : undefined);
  const declaredFontCp = penRun({
    text: '2:57',
    fontKeyId: 50,
    advancesRef: fontCpFn,
    advanceResolverArg: 'fontKeyId_cp',
    availWidth: 100,
    fixedWidth: true,
  });
  assert.equal(declaredFontCp.tier, 1);
  assert.equal(declaredFontCp.width, 35);

  const measureSim = (ch) => ({ width: (String(ch).length * 20) });
  assert.equal(callAdvanceResolver(measureSim, 50, 50, -1), 20, 'default ch call measures "2" not "50" or "5050"');

  const textOptsM20Style = (text) => ({ width: fakeWidthOfWholeText(String(text)) });
  function fakeWidthOfWholeText(s) {
    let sum = 0;
    for (const c of s) sum += c === ':' ? 5 : 10;
    return sum;
  }
  const m20AsText = measureSlotText({
    fontKeyId: 50,
    advanceProvider: textOptsM20Style,
    providerKind: 'text',
    availWidth: 100,
    fixedWidth: true,
    intrinsicWidthIsolation: true,
  }, '2:57');
  assert.equal(m20AsText.tier, 2, 'explicit providerKind:text M20 whole-string provider must never be stuffed into per-glyph L1');
  assert.equal(m20AsText.reason, 'whole-text-provider-not-char-advance');
  assert.equal(m20AsText.usedMeasureText, false);
});

test('P2-2: AdvanceCache.getRun defaults to exact _boundMetricsRev when metricsRev argument is omitted', () => {
  const c = new AdvanceCache({ generation: { metricsRev: 11 } });
  c.setRun('abc', 1, 0, 10, { rev: 10 });
  c.setRun('abc', 1, 0, 11, { rev: 11 });

  const gotDefault = c.getRun('abc', 1, 0);
  assert.deepEqual(gotDefault, { rev: 11 });
  assert.deepEqual(c.getRun('abc', 1, 0, 10), { rev: 10 });
  assert.deepEqual(c.getRun('abc', 1, 0, 11), { rev: 11 });

  c.setRun('abc', { fontKeyId: 1, letterSpacing: 2 }, 77);
  assert.equal(c.getRun('abc', { fontKeyId: 1, letterSpacing: 2 }), 77);
  assert.equal(c.getRun('abc', { fontKeyId: 1, letterSpacing: 2, metricsRev: 10 }), undefined);
});

test('minor: fillAdvances throws RangeError instead of silently truncating when out is shorter than codePoint count', () => {
  const cache = new AdvanceCache({ advanceTable: new Map([[50, 10], [58, 5], [53, 10], [55, 10]]) });
  assert.throws(() => cache.fillAdvances(1, '2:57', new Float32Array(2)), RangeError);
  assert.throws(() => cache.fillAdvances(1, 'a😀', new Float32Array(1)), RangeError);

  const exact = new Float32Array(4);
  assert.equal(cache.fillAdvances(1, '2:57', exact), 4);
  assert.deepEqual(Array.from(exact), [10, 5, 10, 10]);

  const larger = new Float32Array(6).fill(-1);
  assert.equal(cache.fillAdvances(1, '2:57', larger), 4);
  assert.equal(larger[4], -1, 'elements past codePoint count remain untouched');
});

test('minor: ctrl.matchFontProfile(ctrl.fontProfileHash) samples controller.referenceProbes via measureProbe and compares hash', () => {
  const refs = [
    { probeString: '0', advance: 50 },
    { probeString: '中', advance: 100 },
    { probeString: '😀', advance: 99 },
  ];
  const measured = new Map(refs.map((r) => [r.probeString, r.advance]));
  const ctrl = new FontGenerationController({
    referenceProbes: refs,
    measureProbe: (s) => measured.get(s),
  });

  const ok = ctrl.matchFontProfile(ctrl.fontProfileHash);
  assert.equal(ok.match, true, `hash self-check should match, got ${JSON.stringify(ok)}`);
  assert.equal(ok.reason, 'ok');

  measured.set('中', 120);
  const bad = ctrl.matchFontProfile(ctrl.fontProfileHash);
  assert.equal(bad.match, false);
  assert.equal(bad.reason, 'profile-hash-mismatch');

  measured.set('中', 100);
  let sampledCount = 0;
  const standalone = ctrl.matchFontProfile(ctrl.fontProfileHash, 0, (s) => {
    sampledCount += 1;
    return measured.get(s);
  });
  assert.equal(standalone.match, true, 'controller fallback probes also feed a standalone measureFn argument');
  assert.equal(sampledCount, refs.length);

  const standaloneWithoutController = matchFontProfile(ctrl.fontProfileHash, 0, (s) => measured.get(s));
  assert.equal(standaloneWithoutController.match, false, 'without any probe list, a bare hash string alone cannot reconstruct probe strings');
  const standaloneWithProbeList = matchFontProfile(ctrl.fontProfileHash, 0, Object.assign((s) => measured.get(s), { probes: refs }));
  assert.equal(standaloneWithProbeList.match, true, 'bare hash string with measureFn carrying .probes list matches');

  assert.equal(computeFontProfileHash(refs), ctrl.fontProfileHash);
});

test('P2-1: single-arg numeric codePoint table lookup also works via safe fallback without touching fontKeyId', () => {
  const mapByCp = new Map([[50, 10], [58, 5], [53, 10], [55, 10]]);
  const r = penRun({
    text: '2:57',
    fontKeyId: 99,
    advancesRef: (cp) => mapByCp.get(cp),
    availWidth: 100,
    fixedWidth: true,
  });
  assert.equal(r.tier, 1);
  assert.equal(r.width, 35);
  assert.deepEqual(Array.from(r.widths), [10, 5, 10, 10]);
});
