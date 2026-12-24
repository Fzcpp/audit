import test from 'node:test';
import assert from 'node:assert/strict';
import {
  FontGenerationController,
} from '../../src/text-l1/font-generation.mjs';
import { AdvanceCache } from '../../src/text-l1/advance-cache.mjs';
import {
  PenRunPlanner,
  createTextAdvanceProvider,
  measureSlotText,
} from '../../src/text-l1/pen-run.mjs';

test('FontGenerationController.matchFontProfile with referenceProbes compares offline expected against injected runtime advances without measureText inside pen layer', () => {
  const offlineRef = [
    { probeString: '0', advance: 50 },
    { probeString: '8', advance: 50 },
    { probeString: ':', advance: 25 },
    { probeString: 'W', advance: 75 },
  ];
  const ctrl = new FontGenerationController({
    referenceProbes: offlineRef,
    metricsRev: 2,
    measureProbe: (s) => (s === ':' ? 25.5 : 50),
  });

  const viaMeasureProbe = ctrl.matchFontProfile(undefined, 0);
  assert.equal(viaMeasureProbe.match, false);
  assert.equal(viaMeasureProbe.failedProbeIndex, 2, "':' advance differs 25 vs 25.5");

  const sameEnv = ctrl.matchFontProfile(offlineRef, { bits: 4 }, offlineRef);
  assert.equal(sameEnv.match, true);

  const runtimeMeasured = offlineRef.map((p) => ({ ...p }));
  const viaDirectActual = ctrl.matchFontProfile(undefined, 0, runtimeMeasured);
  assert.equal(viaDirectActual.match, true, 'explicit (undefined, tol, measuredList) compares controller.referenceProbes against measuredList');

  runtimeMeasured[3].advance += 1;
  const viaDirectActualMiss = ctrl.matchFontProfile(ctrl.referenceProbes, 0, runtimeMeasured);
  assert.equal(viaDirectActualMiss.match, false);
  assert.equal(viaDirectActualMiss.failedProbeIndex, 3);

  ctrl.invalidate();
  const sample = ctrl.sampleReferenceProbes((s) => (s === 'W' ? 80 : (s === ':' ? 25 : 50)));
  assert.equal(sample.profileHash !== ctrl.fontProfileHash, true, 'runtime font profile hash differs from offline hash');
  const cachedSampleMatch = ctrl.matchFontProfile(offlineRef, 0, { useCachedProbes: true });
  assert.equal(cachedSampleMatch.match, false, 'explicit useCachedProbes uses cached currentProbes from last sampleReferenceProbes');
  assert.equal(cachedSampleMatch.failedProbeIndex, 3);
});

function simulateM20UpdateTextSlot(instanceState, slot, text, options = {}) {
  const metrics = { kernelStepCalls: 0, measureTextCalls: 0, slotWrites: 0 };
  if (slot.intrinsicWidthIsolation !== true) {
    return { tier: 2, reason: 'intrinsic-width-not-isolated', changed: false, metrics };
  }
  const provider = options.advanceProvider;
  if (typeof provider !== 'function') {
    return { tier: 2, reason: 'advance-provider-missing', changed: false, metrics };
  }
  const measured = provider(text, { slot, metricsRev: slot.metricsRev });
  const rawWidth = typeof measured === 'number' ? measured : (measured && typeof measured.width === 'number' ? measured.width : NaN);
  const width = Math.fround(rawWidth);
  if (!Number.isFinite(width) || width < 0) {
    return { tier: 2, reason: 'advance-provider-missing', changed: false, metrics };
  }
  if (width !== instanceState.f32Width) {
    return { tier: 2, reason: 'width-changed', changed: false, metrics, currentWidth: instanceState.f32Width, nextWidth: width };
  }
  if (instanceState.text === text) {
    return { tier: 1, reason: 'same-value', changed: false, width, metrics };
  }
  instanceState.text = text;
  metrics.slotWrites += 2;
  return { tier: 1, reason: 'ok', changed: true, width, metrics };
}

test('M20 slots-update integration via createTextAdvanceProvider: fixed tabular HUD stays tier 1 with zero measureText and zero kernel_step; non-isolated or overflow routes tier 2 without corrupting instance', () => {
  let measureTextCalls = 0;
  const measuringProviderSpy = () => {
    measureTextCalls += 1;
    return 999;
  };

  const digitWidths = new Map([[50, 10], [51, 10], [52, 10], [53, 10], [54, 10], [55, 10], [56, 10], [57, 10], [58, 5]]);
  const generation = new FontGenerationController({ epoch: 1, metricsRev: 1, prebakedVerified: true });
  const cache = new AdvanceCache({
    generation,
    advanceTable: digitWidths,
    advanceResolver: undefined,
  });

  const slotSpec = {
    fontKeyId: 11,
    advancesRef: cache,
    fixedWidth: true,
    intrinsicWidthIsolation: true,
    availWidth: 120,
    whiteSpace: 'nowrap',
    textAlign: 'right',
    letterSpacing: 0,
    lineHeight: 20,
    baselineY: 16,
    fontMetricsRev: 1,
  };

  const m20Provider = createTextAdvanceProvider(slotSpec, { generation, cache });
  const instanceState = { f32Width: Math.fround(25), text: '2:5' };
  const slot = { intrinsicWidthIsolation: true, metricsRev: 1 };

  const u1 = simulateM20UpdateTextSlot(instanceState, slot, '3:8', { advanceProvider: m20Provider });
  assert.equal(u1.tier, 1);
  assert.equal(u1.reason, 'ok');
  assert.equal(instanceState.text, '3:8');
  assert.equal(u1.metrics.kernelStepCalls, 0);
  assert.equal(u1.metrics.measureTextCalls, 0);
  assert.equal(measureTextCalls, 0);

  const u2 = simulateM20UpdateTextSlot(instanceState, slot, '2:57', { advanceProvider: m20Provider });
  assert.equal(u2.tier, 2, 'M20 same-width predicate routes width change to tier 2');
  assert.equal(instanceState.text, '3:8', 'instance text untouched on tier 2');
  assert.equal(u2.metrics.kernelStepCalls, 0);
  assert.equal(u2.metrics.measureTextCalls, 0);

  const nonIsoSpec = { ...slotSpec, intrinsicWidthIsolation: false };
  const nonIsoProvider = createTextAdvanceProvider(nonIsoSpec, { generation, cache });
  assert.equal(Number.isNaN(nonIsoProvider('2:5', {})), true, 'non-isolated slot provider returns NaN so M20 rejects L1');
  const u3 = measureSlotText(nonIsoSpec, '2:5', { generation, measureText: measuringProviderSpy });
  assert.equal(u3.tier, 2);
  assert.equal(u3.usedMeasureText, false);
  assert.equal(measureTextCalls, 0);

  generation.bumpMetricsRev();
  assert.equal(cache.getCharAdvance(11, 50), undefined, 'generation bump drops cached advance values');
  assert.equal(cache.generationDrops, 1);
});

test('PenRunPlanner continuous HUD string updates output exact position-delta byte ranges compatible with byte buffer subData patching', () => {
  const advanceTable = new Map();
  for (let cp = 48; cp <= 57; cp += 1) advanceTable.set(cp, 10);

  const planner = new PenRunPlanner({
    fontKeyId: 4,
    advancesRef: advanceTable,
    availWidth: 64,
    fixedWidth: true,
    intrinsicWidthIsolation: true,
    whiteSpace: 'nowrap',
    textAlign: 'left',
    lineHeight: 20,
    baselineY: 16,
  });

  planner.plan({}, '1234');
  const shiftRight = planner.plan({ textAlign: 'right' }, '1234');
  assert.equal(shiftRight.tier, 1);
  assert.equal(shiftRight.delta.translationOnly, true);
  assert.equal(shiftRight.delta.dx, 24);
  assert.deepEqual(shiftRight.delta.ranges, [[0, 4]]);

  const byteDeltas = planner.plan({ textAlign: 'center' }, '5678', {
    diffOptions: { floatsPerGlyph: 8, byteOffset: 256 },
  });
  assert.equal(byteDeltas.delta.sameGlyphCount, true);
  assert.equal(byteDeltas.delta.sameTopology, true);
  assert.equal(byteDeltas.delta.sameCodePoints, false, 'different digits -> UV updated but count fixed');
  assert.ok(byteDeltas.delta.ranges.length >= 1);
  assert.ok(byteDeltas.delta.byteRanges.length >= 1);
  assert.ok(byteDeltas.delta.byteRanges[0].start >= 256);
});
