// M239 contract tests for tools/gl-gate/m1-evidence-adapter.mjs
// (pure Node, zero browser). Pins the M1 GL evidence adapter that maps the four-tier
// scenario evidence (battleNoBackdrop / battleTwoBackdrops / scrollPrebakedBackdrop /
// scrollLiveBackdrop; wrapper OFF/ON arms + uiPass-scoped frames + overhead samples)
// through the M218 lossless/overhead/baseline integrators and evaluateGlGates into
// M1 report fields { glDraw.*, disclosure.glCounting, lossless, overhead }.
// Missing scenarios must fail closed (null, never silent 0).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

import {
  adaptM1GlEvidence,
  M1_GL_SCENARIO_KEYS,
  M1_GL_SCENARIO_CONTRACT,
  M1_GL_SCENARIO_TO_EVALUATOR,
  M1_GL_EVALUATOR_TO_SCENARIO,
  M1_GL_COUNTING_SOURCE_DEFAULT,
  M1_GL_COUNTING_METHOD_DEFAULT,
} from '../../tools/gl-gate/m1-evidence-adapter.mjs';
import { GL_GATE_THRESHOLDS } from '../../tools/gl-gate/gl-gate-evaluator.mjs';
import { buildAuditGlCounterInitScript, AUDIT_GL_GATE_GLOBAL } from '../../tools/gl-gate/gl-counter-init.mjs';
import { WRAPPER_SELF_CHECK_REQUIRED_CHECKS } from '../../tools/gl-gate/baseline-integration.mjs';
import { M1_FORMAL_GATE_FIELDS } from '../../tools/m1/formal-gate-schema.mjs';

const ADAPTER_PATH = fileURLToPath(new URL('../../tools/gl-gate/m1-evidence-adapter.mjs', import.meta.url));

const COUNTING = Object.freeze({
  source: 'test-runner/m101-gl-counter-init',
  method: 'WebGL2 wrapper: draws inside uiPassDepth>0 are glDrawCallsUi; external draws (Three) are counted in otherDrawCalls only',
  threeExcluded: true,
});

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

function makePixelBuffer(width, height, rgb = [10, 20, 30], alpha = 255) {
  const data = new Uint8Array(width * height * 4);
  for (let i = 0; i < width * height; i += 1) {
    const p = i * 4;
    data[p] = rgb[0];
    data[p + 1] = rgb[1];
    data[p + 2] = rgb[2];
    data[p + 3] = alpha;
  }
  return { width, height, data };
}

function clonePixels(buf) {
  return { width: buf.width, height: buf.height, data: new Uint8Array(buf.data) };
}

function defaultBoxes() {
  return [
    { id: 'hud-a', x: 10, y: 12, width: 100, height: 24 },
    { id: 'hud-b', x: 0.25, y: 2.5, width: 50, height: 18 },
  ];
}

function defaultTrajectory() {
  return { scrollTop: 320, items: ['c1', 'c2', 'c3'], screen: 'deck', done: true };
}

function makeLosslessArms(overrides = {}) {
  const offPixels = overrides.offPixels || makePixelBuffer(4, 4);
  const onPixels = overrides.onPixels || clonePixels(offPixels);
  const off = {
    pixels: offPixels,
    boxes: overrides.offBoxes || defaultBoxes(),
    pageErrors: overrides.offPageErrors || [],
    trajectoryEndState: overrides.offTrajectory !== undefined ? overrides.offTrajectory : defaultTrajectory(),
  };
  const on = {
    pixels: onPixels,
    boxes: overrides.onBoxes || defaultBoxes(),
    pageErrors: overrides.onPageErrors || [],
    trajectoryEndState: overrides.onTrajectory !== undefined ? overrides.onTrajectory : defaultTrajectory(),
  };
  if (overrides.omitTrajectories) {
    delete off.trajectoryEndState;
    delete on.trajectoryEndState;
  }
  return { off, on };
}

let sharedWrapper = null;
function sharedWrapperContext() {
  if (sharedWrapper) return sharedWrapper;
  const proto = {
    drawArrays() {}, drawElements() {}, drawArraysInstanced() {}, drawElementsInstanced() {},
    bindFramebuffer() {}, useProgram() {}, uniform1f() {},
  };
  const sb = { Uint8Array, Float32Array, WeakMap, WeakSet };
  vm.runInNewContext(
    buildAuditGlCounterInitScript({ patchPrototype: false, patchGetContext: false, autoWrapPrototype: false }),
    sb,
  );
  const api = sb[AUDIT_GL_GATE_GLOBAL];
  const gl = Object.create(proto);
  Object.assign(gl, {
    FRAMEBUFFER: 0x8D40, DRAW_FRAMEBUFFER: 0x8CA9, READ_FRAMEBUFFER: 0x8CA8, ARRAY_BUFFER: 0x8892,
  });
  api.wrapContext(gl);
  api.resetAllStateForTesting();
  sharedWrapper = { api, gl };
  return sharedWrapper;
}

function wrappedFrames(uiDrawsPerFrame, { otherPerFrame = 7, kind = 'batch' } = {}) {
  const { api, gl } = sharedWrapperContext();
  const counts = Array.isArray(uiDrawsPerFrame) ? uiDrawsPerFrame : [uiDrawsPerFrame];
  const out = [];
  for (const ui of counts) {
    api.resetCounters();
    for (let i = 0; i < otherPerFrame; i += 1) gl.drawArrays(4, 0, 3);
    api.runInUiPass(kind, () => {
      for (let i = 0; i < ui; i += 1) gl.drawArraysInstanced(4, 0, 3, 4);
    });
    out.push(api.snapshotCounters());
  }
  return out;
}

function makeWrapperSelfCheck(overrides = {}) {
  const proto = {
    drawArrays() {}, drawElements() {}, drawArraysInstanced() {}, drawElementsInstanced() {},
    bindFramebuffer() {}, useProgram() {}, uniform1f() {}, texImage2D() {}, readPixels() {},
    getParameter() { return 8192; }, getError() { return 0; },
  };
  const sb = { Uint8Array, Float32Array, WeakMap, WeakSet };
  vm.runInNewContext(
    buildAuditGlCounterInitScript({ patchPrototype: false, patchGetContext: false, autoWrapPrototype: false }),
    sb,
  );
  const api = sb[AUDIT_GL_GATE_GLOBAL];
  const gl = Object.create(proto);
  Object.assign(gl, {
    FRAMEBUFFER: 0x8D40, DRAW_FRAMEBUFFER: 0x8CA9, READ_FRAMEBUFFER: 0x8CA8, ARRAY_BUFFER: 0x8892,
  });
  api.wrapContext(gl);
  const sc = api.wrapSelfCheck(gl);
  assert.equal(sc.pass, true, JSON.stringify(sc));
  const checks = {};
  for (const key of WRAPPER_SELF_CHECK_REQUIRED_CHECKS) checks[key] = true;
  return {
    ...sc,
    ...overrides,
    checks: { ...checks, ...(overrides.checks || {}) },
    info: { ...sc.info, ...(overrides.info || {}) },
  };
}

const GOOD_SELF_CHECK = makeWrapperSelfCheck();

function goodOverhead(overrides = {}) {
  return { offSamplesMs: [10, 10, 10], onSamplesMs: [10.1, 10.1, 10.1], ...overrides };
}

function goodScenario({ uiDraws = 5, frames, overhead, arms } = {}) {
  return {
    ...makeLosslessArms(arms || {}),
    uiPassFrames: frames !== undefined ? frames : wrappedFrames(uiDraws),
    overheadSamples: overhead !== undefined ? overhead : goodOverhead(),
  };
}

function goodEvidence() {
  return {
    scenarios: {
      battleNoBackdrop: goodScenario({ uiDraws: 5 }),
      battleTwoBackdrops: goodScenario({ uiDraws: 5 }),
      scrollPrebakedBackdrop: goodScenario({ uiDraws: 5 }),
      scrollLiveBackdrop: goodScenario({ uiDraws: 5 }),
    },
    wrapperSelfCheck: makeWrapperSelfCheck(),
    windowValid: true,
    chromeLockHeld: true,
    uiPassDepthBalanced: true,
    realGameRun: true,
    counting: { ...COUNTING },
  };
}

// ---------------------------------------------------------------------------
// Contract pins
// ---------------------------------------------------------------------------

test('M239 contract: four-tier scenario contract maps M1 report keys to evaluator canonical keys and frozen thresholds', () => {
  assert.deepEqual([...M1_GL_SCENARIO_KEYS], [
    'battleNoBackdrop',
    'battleTwoBackdrops',
    'scrollPrebakedBackdrop',
    'scrollLiveBackdrop',
  ]);
  assert.deepEqual({ ...M1_GL_SCENARIO_TO_EVALUATOR }, {
    battleNoBackdrop: 'battleNoBackdrop',
    battleTwoBackdrops: 'battleTwoLiveBackdrop',
    scrollPrebakedBackdrop: 'deckScrollPrebaked',
    scrollLiveBackdrop: 'deckScrollLive',
  });
  assert.deepEqual({ ...M1_GL_EVALUATOR_TO_SCENARIO }, {
    battleNoBackdrop: 'battleNoBackdrop',
    battleTwoLiveBackdrop: 'battleTwoBackdrops',
    deckScrollPrebaked: 'scrollPrebakedBackdrop',
    deckScrollLive: 'scrollLiveBackdrop',
  });
  assert.equal(M1_GL_SCENARIO_CONTRACT.length, 4);
  for (const entry of M1_GL_SCENARIO_CONTRACT) {
    assert.equal(entry.threshold, GL_GATE_THRESHOLDS[entry.evaluatorKey]);
    assert.equal(M1_GL_SCENARIO_TO_EVALUATOR[entry.reportKey], entry.evaluatorKey);
  }
  assert.deepEqual(M1_GL_SCENARIO_CONTRACT.map((e) => e.threshold), [40, 120, 45, 100]);
  // M1 report schema paths must align 1:1 with the adapter report keys.
  assert.equal(M1_FORMAL_GATE_FIELDS.glDrawBattleNoBackdrop.path, 'glDraw.battleNoBackdrop');
  assert.equal(M1_FORMAL_GATE_FIELDS.glDrawBattleTwoBackdrops.path, 'glDraw.battleTwoBackdrops');
  assert.equal(M1_FORMAL_GATE_FIELDS.glDrawScrollPrebakedBackdrop.path, 'glDraw.scrollPrebakedBackdrop');
  assert.equal(M1_FORMAL_GATE_FIELDS.glDrawScrollLiveBackdrop.path, 'glDraw.scrollLiveBackdrop');
  for (const entry of M1_GL_SCENARIO_CONTRACT) {
    assert.equal(M1_FORMAL_GATE_FIELDS[`glDraw${entry.reportKey[0].toUpperCase()}${entry.reportKey.slice(1)}`].limit, entry.threshold);
  }
});

test('M239 hygiene: adapter source is pure LF, browser-safe (no node: imports, no eval/new Function), and deterministic defaults are non-empty', () => {
  const source = fs.readFileSync(ADAPTER_PATH, 'utf8');
  assert.equal(source.includes('\r'), false, 'adapter must be LF-only');
  assert.equal(/from\s+['"]node:/.test(source), false, 'adapter must not import node:*');
  assert.equal(/\beval\s*\(/.test(source), false, 'adapter must not use eval');
  assert.equal(/new\s+Function\s*\(/.test(source), false, 'adapter must not use new Function');
  assert.equal(typeof M1_GL_COUNTING_SOURCE_DEFAULT, 'string');
  assert.ok(M1_GL_COUNTING_SOURCE_DEFAULT.length > 0);
  assert.equal(typeof M1_GL_COUNTING_METHOD_DEFAULT, 'string');
  assert.ok(M1_GL_COUNTING_METHOD_DEFAULT.length > 0);
  assert.equal(/three/i.test(M1_GL_COUNTING_METHOD_DEFAULT), true);
});

// ---------------------------------------------------------------------------
// Positive path
// ---------------------------------------------------------------------------

test('M239 positive: four-scenario evidence maps to {glDraw.*, disclosure.glCounting, lossless, overhead} and formal pass only with full evidence', () => {
  const result = adaptM1GlEvidence(goodEvidence());
  assert.equal(result.gateStatus, 'pass', JSON.stringify(result.reasonCodes));
  assert.equal(result.pass, true);
  assert.equal(result.formalM1GlGateRunOnRealGames, true);
  assert.equal(result.formalWindow, true);
  assert.deepEqual(result.reasonCodes, ['ok']);

  assert.deepEqual(Object.keys(result.glDraw), [...M1_GL_SCENARIO_KEYS]);
  assert.deepEqual(result.glDraw, {
    battleNoBackdrop: 5,
    battleTwoBackdrops: 5,
    scrollPrebakedBackdrop: 5,
    scrollLiveBackdrop: 5,
  });
  for (const key of M1_GL_SCENARIO_KEYS) {
    assert.equal(typeof result.glDraw[key], 'number');
    assert.ok(Number.isFinite(result.glDraw[key]));
    assert.ok(result.glDraw[key] >= 0);
    const detail = result.glDrawDetails[key];
    assert.equal(detail.value, 5);
    assert.equal(detail.mean, 5);
    assert.equal(detail.median, 5);
    assert.equal(detail.max, 5);
    assert.equal(detail.uiInstancesDrawnTotal.count, 1);
    assert.equal(detail.uiInstancesDrawnTotal.mean, 20);
    assert.equal(detail.uiInstancesDrawnTotal.median, 20);
    assert.equal(detail.uiInstancesDrawnTotal.max, 20);
    assert.equal(detail.uiInstancesDrawnTotal.sum, 20);
    assert.equal(detail.threshold, GL_GATE_THRESHOLDS[M1_GL_SCENARIO_TO_EVALUATOR[key]]);
    assert.equal(detail.gateStatus, 'pass');
    assert.equal(detail.framesValid, true);
  }

  assert.deepEqual(result.disclosure.glCounting, {
    source: COUNTING.source,
    threeExcluded: true,
    method: COUNTING.method,
  });

  assert.equal(result.lossless.pass, true);
  assert.equal(result.lossless.gateStatus, 'pass');
  assert.equal(result.lossless.aggregate.pass, true);
  assert.equal(result.lossless.aggregate.gateStatus, 'pass');
  assert.equal(result.lossless.aggregate.pixels.deltaGt4Pixels, 0);
  assert.equal(result.lossless.aggregate.pixels.maxDelta, 0);
  assert.equal(result.lossless.aggregate.boxes.maxBoxDelta, 0);
  assert.equal(result.lossless.scenarios.battleNoBackdrop.pass, true);
  assert.equal(result.lossless.scenarios.scrollLiveBackdrop.pass, true);

  assert.equal(result.overhead.pass, true);
  assert.equal(result.overhead.gateStatus, 'pass');
  assert.ok(M1_GL_SCENARIO_KEYS.includes(result.overhead.worstScenario));
  for (const key of M1_GL_SCENARIO_KEYS) {
    assert.equal(result.overhead.scenarios[key].gateStatus, 'pass');
    assert.equal(result.overhead.scenarios[key].formalWindow, true);
  }

  assert.equal(result.glGate.gateStatus, 'pass');
  assert.equal(result.glGate.fullM1FourScenarioCertificate, true);
  assert.deepEqual(result.missingScenarios, []);
  assert.deepEqual(result.invalidScenarios, []);
  assert.equal(result.baseline.formalM1GlGateRunOnRealGames, true);
  assert.equal(result.baseline.readiness.baselineGlIntegrationReady, true);
  assert.equal(result.baseline.overheadGateSource, 'raw-samples');
});

// ---------------------------------------------------------------------------
// Honesty / fail-closed
// ---------------------------------------------------------------------------

test('M239 honesty: non-real-game run or missing Three-exclusion attestation never yields formal pass', () => {
  const nonReal = goodEvidence();
  nonReal.realGameRun = false;
  const r1 = adaptM1GlEvidence(nonReal);
  assert.equal(r1.pass, false);
  assert.equal(r1.gateStatus, 'invalid');
  assert.equal(r1.formalM1GlGateRunOnRealGames, false);
  assert.equal(r1.baseline.realGameRun, false);
  assert.deepEqual(r1.glDraw, {
    battleNoBackdrop: 5, battleTwoBackdrops: 5, scrollPrebakedBackdrop: 5, scrollLiveBackdrop: 5,
  });
  assert.ok(r1.reasonCodes.includes('real-game-run-not-declared'));

  const noCounting = goodEvidence();
  delete noCounting.counting;
  const r2 = adaptM1GlEvidence(noCounting);
  assert.equal(r2.pass, false);
  assert.equal(r2.gateStatus, 'invalid');
  assert.equal(r2.formalM1GlGateRunOnRealGames, false);
  assert.equal(r2.disclosure.glCounting.threeExcluded, false);
  assert.ok(r2.reasonCodes.includes('counting-evidence-missing'));

  const notAttested = goodEvidence();
  notAttested.counting = { ...COUNTING, threeExcluded: false };
  const r3 = adaptM1GlEvidence(notAttested);
  assert.equal(r3.pass, false);
  assert.equal(r3.gateStatus, 'invalid');
  assert.equal(r3.disclosure.glCounting.threeExcluded, false);
  assert.ok(r3.reasonCodes.includes('gl-counting-three-excluded-not-attested'));
});

test('M239 fail-closed: missing scenario leaves glDraw null (never silent 0) and invalidates the whole gate', () => {
  const missingOne = goodEvidence();
  delete missingOne.scenarios.scrollLiveBackdrop;
  const r = adaptM1GlEvidence(missingOne);
  assert.equal(r.pass, false);
  assert.equal(r.gateStatus, 'invalid');
  assert.equal(r.formalM1GlGateRunOnRealGames, false);
  assert.equal(r.glDraw.scrollLiveBackdrop, null);
  assert.notEqual(r.glDraw.scrollLiveBackdrop, 0);
  assert.equal(r.glDraw.battleNoBackdrop, 5);
  assert.deepEqual(r.missingScenarios, ['scrollLiveBackdrop']);
  assert.ok(r.reasonCodes.includes('missing-scenario:scrollLiveBackdrop'));
  assert.equal(r.glGate.missingScenarios.includes('deckScrollLive'), true);
  assert.equal(r.lossless.pass, false);
  assert.equal(r.overhead.pass, false);

  const none = goodEvidence();
  none.scenarios = {};
  const rAll = adaptM1GlEvidence(none);
  assert.equal(rAll.pass, false);
  assert.equal(rAll.gateStatus, 'invalid');
  for (const key of M1_GL_SCENARIO_KEYS) assert.equal(rAll.glDraw[key], null);
  assert.deepEqual(rAll.missingScenarios, [...M1_GL_SCENARIO_KEYS]);

  const emptyFrames = goodEvidence();
  emptyFrames.scenarios.battleTwoBackdrops.uiPassFrames = [];
  const rEmpty = adaptM1GlEvidence(emptyFrames);
  assert.equal(rEmpty.pass, false);
  assert.equal(rEmpty.gateStatus, 'invalid');
  assert.equal(rEmpty.glDraw.battleTwoBackdrops, null);
  assert.equal(rEmpty.glDraw.battleNoBackdrop, 5);
  assert.ok(rEmpty.reasonCodes.includes('ui-pass-frames-empty:battleTwoBackdrops'));
  assert.equal(rEmpty.invalidScenarios.includes('battleTwoBackdrops'), true);

  const noUiFrames = goodEvidence();
  noUiFrames.scenarios.battleNoBackdrop.uiPassFrames = wrappedFrames(0);
  const rNoUi = adaptM1GlEvidence(noUiFrames);
  assert.equal(rNoUi.pass, false);
  assert.equal(rNoUi.gateStatus, 'invalid');
  assert.equal(rNoUi.glDraw.battleNoBackdrop, null);
  assert.notEqual(rNoUi.glDraw.battleNoBackdrop, 0);
  assert.equal(rNoUi.invalidScenarios.includes('battleNoBackdrop'), true);
  assert.equal(rNoUi.glGate.scenarios.battleNoBackdrop.reasonCodes.includes('insufficient-ui-draw-frames'), true);
});

test('M239 thresholds: over-limit scenarios fail with disclosed measured value; glDraw value is max(mean, median) so a median spike cannot hide', () => {
  const spike = goodEvidence();
  // mean = 35 (<= 40), median = 50 (> 40): only max(mean, median) preserves the mean-and-median gate.
  spike.scenarios.battleNoBackdrop = goodScenario({ frames: wrappedFrames([5, 50, 50]) });
  const r1 = adaptM1GlEvidence(spike);
  assert.equal(r1.pass, false);
  assert.equal(r1.gateStatus, 'fail');
  assert.equal(r1.formalM1GlGateRunOnRealGames, false);
  assert.equal(r1.glDraw.battleNoBackdrop, 50);
  assert.equal(r1.glDrawDetails.battleNoBackdrop.mean, 35);
  assert.equal(r1.glDrawDetails.battleNoBackdrop.median, 50);
  assert.equal(r1.glDrawDetails.battleNoBackdrop.value, 50);
  assert.equal(r1.glDrawDetails.battleNoBackdrop.gateStatus, 'fail');
  assert.equal(r1.glDraw.battleTwoBackdrops, 5);
  assert.ok(r1.reasonCodes.includes('threshold-exceeded:median>40'));

  const overTwo = goodEvidence();
  overTwo.scenarios.battleTwoBackdrops = goodScenario({ uiDraws: 121 });
  const r2 = adaptM1GlEvidence(overTwo);
  assert.equal(r2.pass, false);
  assert.equal(r2.gateStatus, 'fail');
  assert.equal(r2.glDraw.battleTwoBackdrops, 121);
  assert.ok(r2.reasonCodes.includes('threshold-exceeded:mean>120'));
  assert.ok(r2.reasonCodes.includes('threshold-exceeded:median>120'));

  const overPrebaked = goodEvidence();
  overPrebaked.scenarios.scrollPrebakedBackdrop = goodScenario({ uiDraws: 46 });
  const r3 = adaptM1GlEvidence(overPrebaked);
  assert.equal(r3.gateStatus, 'fail');
  assert.equal(r3.glDraw.scrollPrebakedBackdrop, 46);

  const overLive = goodEvidence();
  overLive.scenarios.scrollLiveBackdrop = goodScenario({ uiDraws: 101 });
  const r4 = adaptM1GlEvidence(overLive);
  assert.equal(r4.gateStatus, 'fail');
  assert.equal(r4.glDraw.scrollLiveBackdrop, 101);

  const atLimit = goodEvidence();
  atLimit.scenarios.battleNoBackdrop = goodScenario({ uiDraws: 40 });
  atLimit.scenarios.battleTwoBackdrops = goodScenario({ uiDraws: 120 });
  atLimit.scenarios.scrollPrebakedBackdrop = goodScenario({ uiDraws: 45 });
  atLimit.scenarios.scrollLiveBackdrop = goodScenario({ uiDraws: 100 });
  const r5 = adaptM1GlEvidence(atLimit);
  assert.equal(r5.gateStatus, 'pass', JSON.stringify(r5.reasonCodes));
  assert.deepEqual(r5.glDraw, {
    battleNoBackdrop: 40, battleTwoBackdrops: 120, scrollPrebakedBackdrop: 45, scrollLiveBackdrop: 100,
  });
});

test('M239 lossless: OFF/ON pixel, box and trajectory violations fail; missing lossless evidence is invalid', () => {
  const badPixel = goodEvidence();
  const arms = makeLosslessArms();
  arms.on.pixels.data[0] += 10;
  badPixel.scenarios.battleNoBackdrop = { ...arms, uiPassFrames: wrappedFrames(5), overheadSamples: goodOverhead() };
  const r1 = adaptM1GlEvidence(badPixel);
  assert.equal(r1.pass, false);
  assert.equal(r1.gateStatus, 'fail');
  assert.equal(r1.lossless.pass, false);
  assert.equal(r1.lossless.aggregate.gateStatus, 'fail');
  assert.equal(r1.lossless.scenarios.battleNoBackdrop.gateStatus, 'fail');
  assert.ok(r1.lossless.scenarios.battleNoBackdrop.violations.some((v) => v.startsWith('pixels-delta-gt4:')));
  assert.equal(r1.baseline.wrapperLosslessPass, false);
  assert.equal(r1.baseline.formalM1GlGateRunOnRealGames, false);
  assert.equal(r1.glDraw.battleNoBackdrop, 5);

  const badBox = goodEvidence();
  const boxArms = makeLosslessArms();
  boxArms.on.boxes = boxArms.off.boxes.map((b, i) => (i === 0 ? { ...b, x: b.x + 1 } : b));
  badBox.scenarios.scrollPrebakedBackdrop = { ...boxArms, uiPassFrames: wrappedFrames(5), overheadSamples: goodOverhead() };
  const r2 = adaptM1GlEvidence(badBox);
  assert.equal(r2.gateStatus, 'fail');
  assert.equal(r2.lossless.scenarios.scrollPrebakedBackdrop.gateStatus, 'fail');
  assert.ok(r2.lossless.scenarios.scrollPrebakedBackdrop.violations.some((v) => v.startsWith('boxes-max-delta-gt-0.5:')));

  const noTraj = goodEvidence();
  const noTrajArms = makeLosslessArms({ omitTrajectories: true });
  noTraj.scenarios.scrollLiveBackdrop = { ...noTrajArms, uiPassFrames: wrappedFrames(5), overheadSamples: goodOverhead() };
  const r3 = adaptM1GlEvidence(noTraj);
  assert.equal(r3.pass, false);
  assert.equal(r3.gateStatus, 'invalid');
  assert.equal(r3.lossless.aggregate.gateStatus, 'invalid');
  assert.equal(r3.lossless.scenarios.scrollLiveBackdrop.gateStatus, 'invalid');
  assert.ok(r3.lossless.scenarios.scrollLiveBackdrop.invalidReasons.includes('trajectory-end-state-missing'));
});

test('M239 overhead: strict <3% OR <0.2ms boundary is never relaxed; failing overhead fails the adapter', () => {
  const atThreePct = goodEvidence();
  atThreePct.scenarios.battleNoBackdrop.overheadSamples = { offSamplesMs: [100, 100, 100], onSamplesMs: [103, 103, 103] };
  const r1 = adaptM1GlEvidence(atThreePct);
  assert.equal(r1.pass, false);
  assert.equal(r1.gateStatus, 'fail');
  assert.equal(r1.overhead.pass, false);
  assert.equal(r1.overhead.gateStatus, 'fail');
  assert.equal(r1.overhead.scenarios.battleNoBackdrop.gateStatus, 'fail');
  assert.equal(r1.overhead.scenarios.battleNoBackdrop.meetsTarget, false);
  assert.ok(r1.overhead.scenarios.battleNoBackdrop.reasonCodes.some((r) => r.startsWith('overhead-delta-pct-not-met:')));
  assert.equal(r1.formalM1GlGateRunOnRealGames, false);
  assert.equal(r1.baseline.formalM1GlGateRunOnRealGames, false);

  const msCriterion = goodEvidence();
  // +4% but +0.04ms < 0.2ms => OR criterion passes.
  msCriterion.scenarios.battleTwoBackdrops.overheadSamples = { offSamplesMs: [1, 1, 1], onSamplesMs: [1.04, 1.04, 1.04] };
  const r2 = adaptM1GlEvidence(msCriterion);
  assert.equal(r2.overhead.scenarios.battleTwoBackdrops.meetsPctCriterion, false);
  assert.equal(r2.overhead.scenarios.battleTwoBackdrops.meetsMsCriterion, true);
  assert.equal(r2.overhead.scenarios.battleTwoBackdrops.gateStatus, 'pass');
  assert.equal(r2.gateStatus, 'pass', JSON.stringify(r2.reasonCodes));

  const clearFail = goodEvidence();
  clearFail.scenarios.scrollLiveBackdrop.overheadSamples = { offSamplesMs: [10, 10, 10], onSamplesMs: [10.5, 10.5, 10.5] };
  const r3 = adaptM1GlEvidence(clearFail);
  assert.equal(r3.pass, false);
  assert.equal(r3.gateStatus, 'fail');
  assert.equal(r3.overhead.scenarios.scrollLiveBackdrop.gateStatus, 'fail');
  assert.equal(r3.overhead.worstScenario, 'scrollLiveBackdrop');

  const missingSamples = goodEvidence();
  delete missingSamples.scenarios.battleNoBackdrop.overheadSamples;
  const r4 = adaptM1GlEvidence(missingSamples);
  assert.equal(r4.pass, false);
  assert.equal(r4.gateStatus, 'invalid');
  assert.equal(r4.overhead.pass, false);
  assert.equal(r4.overhead.gateStatus, 'invalid');
  assert.ok(r4.reasonCodes.includes('overhead-samples-missing:battleNoBackdrop'));
});

test('M239 window/selfcheck: invalid window flags, unbalanced uiPassDepth frames or bad wrapperSelfCheck are never formal pass', () => {
  for (const flag of ['windowValid', 'chromeLockHeld', 'uiPassDepthBalanced']) {
    const ev = goodEvidence();
    ev[flag] = false;
    const r = adaptM1GlEvidence(ev);
    assert.equal(r.pass, false, flag);
    assert.equal(r.gateStatus, 'invalid', flag);
    assert.equal(r.formalM1GlGateRunOnRealGames, false, flag);
    assert.equal(r.glGate.window[flag], false, flag);
    assert.equal(r.glGate.gateStatus, 'invalid', flag);
    for (const key of M1_GL_SCENARIO_KEYS) {
      assert.equal(r.overhead.scenarios[key].gateStatus, 'invalid', `${flag}:${key}`);
      assert.equal(r.overhead.scenarios[key].formalWindow, false, `${flag}:${key}`);
    }
  }

  const badDepth = goodEvidence();
  const badFrame = { ...wrappedFrames(5)[0], uiPassDepth: 1 };
  badDepth.scenarios.battleNoBackdrop.uiPassFrames = [badFrame];
  const rDepth = adaptM1GlEvidence(badDepth);
  assert.equal(rDepth.pass, false);
  assert.equal(rDepth.gateStatus, 'invalid');
  assert.equal(rDepth.glDraw.battleNoBackdrop, null);
  assert.equal(rDepth.invalidScenarios.includes('battleNoBackdrop'), true);
  assert.equal(rDepth.glGate.reasonCodes.includes('ui-pass-depth-not-zero'), true);
  assert.equal(rDepth.glDraw.battleTwoBackdrops, 5);

  const noSelfCheck = goodEvidence();
  delete noSelfCheck.wrapperSelfCheck;
  const rNoSc = adaptM1GlEvidence(noSelfCheck);
  assert.equal(rNoSc.pass, false);
  assert.equal(rNoSc.gateStatus, 'invalid');
  assert.equal(rNoSc.baseline.wrapperSelfCheckPass, false);
  assert.equal(rNoSc.formalM1GlGateRunOnRealGames, false);
  assert.ok(rNoSc.reasonCodes.includes('wrapper-self-check-missing'));

  const badSelfCheck = goodEvidence();
  badSelfCheck.wrapperSelfCheck = { ...GOOD_SELF_CHECK, pass: false, checks: { ...GOOD_SELF_CHECK.checks, wrapperInstallOk: false }, errors: ['wrapper-install-not-ok'] };
  const rBadSc = adaptM1GlEvidence(badSelfCheck);
  assert.equal(rBadSc.pass, false);
  assert.equal(rBadSc.gateStatus, 'invalid');
  assert.equal(rBadSc.baseline.wrapperSelfCheckPass, false);
  assert.ok(rBadSc.reasonCodes.includes('wrapper-self-check-not-pass'));
});

test('M239 aliases: evaluator canonical names accepted; duplicate aliases and unknown scenario keys are rejected fail-closed', () => {
  const canonical = goodEvidence();
  canonical.scenarios = {
    battleNoBackdrop: goodScenario({ uiDraws: 5 }),
    battleTwoLiveBackdrop: goodScenario({ uiDraws: 6 }),
    deckScrollPrebaked: goodScenario({ uiDraws: 7 }),
    deckScrollLive: goodScenario({ uiDraws: 8 }),
  };
  const r1 = adaptM1GlEvidence(canonical);
  assert.equal(r1.gateStatus, 'pass', JSON.stringify(r1.reasonCodes));
  assert.equal(r1.pass, true);
  assert.deepEqual(r1.glDraw, {
    battleNoBackdrop: 5, battleTwoBackdrops: 6, scrollPrebakedBackdrop: 7, scrollLiveBackdrop: 8,
  });
  assert.deepEqual(r1.missingScenarios, []);

  const dup = goodEvidence();
  dup.scenarios.battleTwoLiveBackdrop = goodScenario({ uiDraws: 100 });
  const r2 = adaptM1GlEvidence(dup);
  assert.equal(r2.pass, false);
  assert.equal(r2.gateStatus, 'invalid');
  assert.equal(r2.glDraw.battleTwoBackdrops, null);
  assert.ok(r2.reasonCodes.includes('duplicate-scenario-alias-conflict:battleTwoBackdrops'));
  // A conflicted tier must not expose a passing per-scenario lossless gate (fail-closed across fragments).
  const conflictedLossless = r2.lossless.scenarios.battleTwoBackdrops;
  assert.equal(conflictedLossless === null || conflictedLossless.gateStatus === 'invalid', true,
    'conflicted tier must not expose a passing lossless gate: ' + JSON.stringify(conflictedLossless));
  assert.equal(r2.lossless.scenarios.battleTwoBackdrops, null);
  assert.equal(r2.lossless.aggregate.scenarios.battleTwoBackdrops, null);
  assert.equal(r2.lossless.aggregate.gateStatus, 'invalid');
  assert.equal(r2.lossless.aggregate.pass, false);
  // Non-conflicted tiers keep their per-scenario gates.
  assert.equal(r2.lossless.scenarios.battleNoBackdrop.gateStatus, 'pass');

  const unknown = goodEvidence();
  unknown.scenarios.battleThreeBackdrops = goodScenario({ uiDraws: 5 });
  const r3 = adaptM1GlEvidence(unknown);
  assert.equal(r3.pass, false);
  assert.equal(r3.gateStatus, 'invalid');
  assert.deepEqual(r3.unknownScenarioKeys, ['battleThreeBackdrops']);
  assert.ok(r3.reasonCodes.includes('unknown-scenario-key:battleThreeBackdrops'));
  assert.equal(r3.glDraw.battleNoBackdrop, 5);

  const notObject = goodEvidence();
  notObject.scenarios.battleNoBackdrop = [];
  const r4 = adaptM1GlEvidence(notObject);
  assert.equal(r4.pass, false);
  assert.equal(r4.gateStatus, 'invalid');
  assert.equal(r4.glDraw.battleNoBackdrop, null);
  assert.ok(r4.reasonCodes.includes('scenario-evidence-not-object:battleNoBackdrop'));
  assert.equal(r4.invalidScenarios.includes('battleNoBackdrop'), true);
  assert.ok(r4.reasonCodes.includes('ui-pass-frames-missing:battleNoBackdrop'));
});

test('M239 arm aliases: on.uiPassFrames and overhead alias work; ambiguous duplicate locations are rejected', () => {
  const onAlias = goodEvidence();
  const sc = goodScenario({ uiDraws: 5 });
  sc.on = { ...sc.on, uiPassFrames: sc.uiPassFrames };
  delete sc.uiPassFrames;
  onAlias.scenarios.battleNoBackdrop = sc;
  const r1 = adaptM1GlEvidence(onAlias);
  assert.equal(r1.gateStatus, 'pass', JSON.stringify(r1.reasonCodes));
  assert.equal(r1.glDraw.battleNoBackdrop, 5);

  const ambiguousFrames = goodEvidence();
  const amb = goodScenario({ uiDraws: 5 });
  amb.on = { ...amb.on, uiPassFrames: wrappedFrames(5) };
  ambiguousFrames.scenarios.battleNoBackdrop = amb;
  const r2 = adaptM1GlEvidence(ambiguousFrames);
  assert.equal(r2.pass, false);
  assert.equal(r2.gateStatus, 'invalid');
  assert.equal(r2.glDraw.battleNoBackdrop, null);
  assert.ok(r2.reasonCodes.includes('ambiguous-ui-pass-frames:battleNoBackdrop'));

  const overheadAlias = goodEvidence();
  const ohSc = goodScenario({ uiDraws: 5 });
  ohSc.overhead = ohSc.overheadSamples;
  delete ohSc.overheadSamples;
  overheadAlias.scenarios.scrollLiveBackdrop = ohSc;
  const r3 = adaptM1GlEvidence(overheadAlias);
  assert.equal(r3.gateStatus, 'pass', JSON.stringify(r3.reasonCodes));

  const ambiguousOverhead = goodEvidence();
  const ambOh = goodScenario({ uiDraws: 5 });
  ambOh.overhead = goodOverhead();
  ambiguousOverhead.scenarios.battleTwoBackdrops = ambOh;
  const r4 = adaptM1GlEvidence(ambiguousOverhead);
  assert.equal(r4.pass, false);
  assert.equal(r4.gateStatus, 'invalid');
  assert.ok(r4.reasonCodes.includes('ambiguous-overhead-samples:battleTwoBackdrops'));
});

test('M239 disclosure: defaults fill source/method only when counting is attested; malformed counting is invalid', () => {
  const defaults = goodEvidence();
  defaults.counting = { threeExcluded: true };
  const r1 = adaptM1GlEvidence(defaults);
  assert.equal(r1.pass, true, JSON.stringify(r1.reasonCodes));
  assert.deepEqual(r1.disclosure.glCounting, {
    source: M1_GL_COUNTING_SOURCE_DEFAULT,
    threeExcluded: true,
    method: M1_GL_COUNTING_METHOD_DEFAULT,
  });
  assert.deepEqual(Object.keys(r1.disclosure.glCounting).sort(), ['method', 'source', 'threeExcluded']);

  const custom = goodEvidence();
  custom.counting = { source: 'custom-src', method: 'custom-method', threeExcluded: true };
  const r2 = adaptM1GlEvidence(custom);
  assert.equal(r2.disclosure.glCounting.source, 'custom-src');
  assert.equal(r2.disclosure.glCounting.method, 'custom-method');

  const malformed = goodEvidence();
  malformed.counting = 'yes';
  const r3 = adaptM1GlEvidence(malformed);
  assert.equal(r3.pass, false);
  assert.equal(r3.gateStatus, 'invalid');
  assert.equal(r3.disclosure.glCounting.threeExcluded, false);
  assert.ok(r3.reasonCodes.includes('invalid-counting-object'));

  const badSource = goodEvidence();
  badSource.counting = { source: '', method: 'ok', threeExcluded: true };
  const r4 = adaptM1GlEvidence(badSource);
  assert.equal(r4.pass, false);
  assert.equal(r4.disclosure.glCounting.source, M1_GL_COUNTING_SOURCE_DEFAULT);
  assert.ok(r4.reasonCodes.includes('invalid-counting-source'));
});

test('M239 thresholds override: stricter override honored, loosening rejected, measurement still disclosed', () => {
  const stricter = goodEvidence();
  stricter.thresholds = { battleNoBackdrop: 4 };
  const r1 = adaptM1GlEvidence(stricter);
  assert.equal(r1.pass, false);
  assert.equal(r1.gateStatus, 'fail');
  assert.equal(r1.glDraw.battleNoBackdrop, 5);
  assert.equal(r1.glDrawDetails.battleNoBackdrop.threshold, 4);
  assert.equal(r1.glDrawDetails.battleNoBackdrop.thresholdSource, 'stricter-override');
  assert.ok(r1.reasonCodes.includes('threshold-exceeded:mean>4'));

  const looser = goodEvidence();
  looser.thresholds = { battleNoBackdrop: 100 };
  const r2 = adaptM1GlEvidence(looser);
  assert.equal(r2.pass, false);
  assert.equal(r2.gateStatus, 'invalid');
  assert.equal(r2.glGate.thresholds.battleNoBackdrop, 40);
  assert.equal(r2.glDraw.battleNoBackdrop, 5);
  assert.ok(r2.reasonCodes.includes('threshold-loosening-attempt:battleNoBackdrop'));
});

test('M239 adversarial: non-object and hostile-accessor inputs return invalid without throwing and never emit zero glDraw', () => {
  for (const input of [null, undefined, 'text', 42, [], true]) {
    const r = adaptM1GlEvidence(input);
    assert.equal(r.pass, false);
    assert.equal(r.gateStatus, 'invalid');
    assert.equal(r.formalM1GlGateRunOnRealGames, false);
    assert.equal(r.disclosure.glCounting.threeExcluded, false);
    for (const key of M1_GL_SCENARIO_KEYS) {
      assert.equal(r.glDraw[key], null);
      assert.notEqual(r.glDraw[key], 0);
    }
    assert.ok(r.reasonCodes.length > 0);
  }

  const hostileTop = {};
  Object.defineProperty(hostileTop, 'scenarios', {
    enumerable: true,
    get() { throw new Error('boom-top'); },
  });
  const h1 = adaptM1GlEvidence(hostileTop);
  assert.equal(h1.pass, false);
  assert.equal(h1.gateStatus, 'invalid');
  assert.ok(h1.reasonCodes.some((r) => r.startsWith('input-threw:')));
  for (const key of M1_GL_SCENARIO_KEYS) assert.equal(h1.glDraw[key], null);

  const hostileFrameEv = goodEvidence();
  const baseFrame = wrappedFrames(5)[0];
  const hostileFrame = { ...baseFrame };
  Object.defineProperty(hostileFrame, 'glDrawCallsUi', {
    enumerable: true,
    get() { throw new Error('boom-frame'); },
  });
  hostileFrameEv.scenarios.battleNoBackdrop.uiPassFrames = [hostileFrame];
  const h2 = adaptM1GlEvidence(hostileFrameEv);
  assert.equal(h2.pass, false);
  assert.equal(h2.gateStatus, 'invalid');
  assert.equal(h2.glDraw.battleNoBackdrop, null);
  assert.equal(h2.invalidScenarios.includes('battleNoBackdrop'), true);
  // A throwing accessor makes evaluateGlGates reject the whole run: never report partial/zero draws.
  assert.equal(h2.glDraw.scrollLiveBackdrop, null);
  assert.equal(h2.glGate.gateStatus, 'invalid');
  assert.ok(h2.reasonCodes.some((r) => r.startsWith('accessor-threw:') || r.startsWith('invalid-frame:accessor-threw:')));
});
