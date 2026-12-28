// M336 contract tests for the M1 formal gate glDraw / scroll arms in the mountir bundle:
// tools/mountir/m1-gl-scroll-arms.mjs + run-mountir wiring + mountir-bundle mapping +
// render-report section. Pure Node, zero browser.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

import {
  evaluateM1GlArm,
  buildM1GlArmDprAdapterInput,
  buildM1ScrollSection,
  normalizeM1GlArmDprEvidence,
  normalizeM1GlPixelComparison,
  normalizeM1GlOverheadSamples,
  summarizeGlDrawFrames,
  MOUNTIR_GL_ARM_SCENARIO_CONTRACT,
  M1_GL_ARM_SCENARIO_KEYS,
  M1_GL_ARM_MEASURABLE_SCENARIO_KEYS,
  M1_GL_ARM_NOT_MEASURED_CODE,
  M1_SCROLL_BACKDROP_NOT_MEASURED_CODE,
  MOUNTIR_GL_COUNTING_ATTESTATION,
} from '../../tools/mountir/m1-gl-scroll-arms.mjs';
import {
  M1_GL_SCENARIO_KEYS,
} from '../../tools/gl-gate/m1-evidence-adapter.mjs';
import { GL_GATE_THRESHOLDS } from '../../tools/gl-gate/gl-gate-evaluator.mjs';
import { buildAuditGlCounterInitScript, AUDIT_GL_GATE_GLOBAL } from '../../tools/gl-gate/gl-counter-init.mjs';
import {
  buildMountirMeasurementBundle,
  renderMeasurementBundleMarkdown,
  MOUNTIR_REFERENCE_WINDOW_DECLARATION,
} from '../../tools/mountir/mountir-bundle.mjs';
import { buildMarkdownReport } from '../../tools/mountir/render-report.mjs';
import { normalizeM1MeasurementBundle } from '../../tools/m1/formal-gate-producer.mjs';
import * as runMountir from '../../tools/mountir/run-mountir.mjs';

const AUDIT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const COMMITTED_RESULTS = JSON.parse(fs.readFileSync(path.join(AUDIT_DIR, 'reports', 'mountir', 'mountir-results.json'), 'utf8'));

// ---------------------------------------------------------------------------
// gl-counter-init harness (real M101 wrapper in a vm sandbox + mock WebGL2 context)
// ---------------------------------------------------------------------------

function createCounterHarness() {
  const proto = {
    drawArrays() {},
    drawElements() {},
    drawArraysInstanced() {},
    drawElementsInstanced() {},
    bindFramebuffer() {},
    useProgram() {},
    uniform1f() {},
    texImage2D() {},
    readPixels() {},
  };
  const sandbox = { Uint8Array, Float32Array, WeakMap, WeakSet };
  vm.runInNewContext(
    buildAuditGlCounterInitScript({ patchPrototype: false, patchGetContext: false, autoWrapPrototype: false }),
    sandbox,
  );
  const api = sandbox[AUDIT_GL_GATE_GLOBAL];
  const gl = Object.create(proto);
  Object.assign(gl, {
    FRAMEBUFFER: 0x8D40, DRAW_FRAMEBUFFER: 0x8CA9, READ_FRAMEBUFFER: 0x8CA8, ARRAY_BUFFER: 0x8892, TRIANGLES: 0x0004,
  });
  api.wrapContext(gl, { mode: 'instance' });
  // Serialize like the runner's JSON persistence (vm objects -> plain host objects).
  const selfCheck = JSON.parse(JSON.stringify(api.wrapSelfCheck(gl)));
  return { api, gl, selfCheck };
}

function captureFrames(harness, uiDrawsPerFrame, { otherDrawsPerFrame = 7, kind = 'batch' } = {}) {
  const { api, gl } = harness;
  const counts = Array.isArray(uiDrawsPerFrame) ? uiDrawsPerFrame : [uiDrawsPerFrame];
  const out = [];
  for (const ui of counts) {
    api.resetCounters();
    for (let i = 0; i < otherDrawsPerFrame; i += 1) gl.drawArrays(gl.TRIANGLES, 0, 3); // outside any uiPass -> otherDrawCalls
    api.runInUiPass(kind, () => {
      for (let i = 0; i < ui; i += 1) gl.drawArraysInstanced(gl.TRIANGLES, 0, 4, 4);
    });
    out.push(JSON.parse(JSON.stringify(api.snapshotCounters())));
  }
  return out;
}

const BOXES = Object.freeze([
  { id: 'hud::0::0', x: 0, y: 0, width: 390, height: 84 },
  { id: 'hand::0::1', x: 20, y: 654, width: 64, height: 86 },
]);
const TRAJECTORY = Object.freeze({ scenario: 'battleNoBackdrop', frames: 3, componentCount: 6 });

function makeDprEvidence(harness, uiDrawsPerFrame, overrides = {}) {
  return {
    off: { boxes: overrides.offBoxes || BOXES, pageErrors: [], trajectoryEndState: overrides.trajectory || TRAJECTORY },
    on: { boxes: overrides.onBoxes || BOXES, pageErrors: [], trajectoryEndState: overrides.trajectory || TRAJECTORY },
    pixelComparison: overrides.pixelComparison !== undefined
      ? overrides.pixelComparison
      : { deltaGt4Pixels: 0, maxDelta: 0, diffAnyPixels: 0, alphaDiffPixels: 0, width: 390, height: 844, totalPixels: 390 * 844 },
    uiPassFrames: overrides.uiPassFrames !== undefined ? overrides.uiPassFrames : captureFrames(harness, uiDrawsPerFrame),
    overheadSamples: overrides.overheadSamples !== undefined
      ? overrides.overheadSamples
      : { offSamplesMs: [10, 10, 10], onSamplesMs: [10.05, 10.05, 10.05] },
    wrapperSelfCheck: overrides.wrapperSelfCheck !== undefined ? overrides.wrapperSelfCheck : harness.selfCheck,
    uiPassDepthBalanced: overrides.uiPassDepthBalanced !== undefined ? overrides.uiPassDepthBalanced : true,
  };
}

function makeGlArmFixture({ dpr1 = [5, 5, 5], dpr2 = [7, 7, 7], mutate } = {}) {
  const harness = createCounterHarness();
  const byDpr = {
    1: makeDprEvidence(harness, dpr1),
    2: makeDprEvidence(harness, dpr2),
  };
  const arm = {
    schema: 'mountir-m1-gl-arm/1',
    kind: 'mountir-m1-gl-arm',
    framesPerDpr: 3,
    counting: { ...MOUNTIR_GL_COUNTING_ATTESTATION, threeExcluded: true },
    scenarios: {
      battleNoBackdrop: { scenario: 'mountir hud preset', formalGateScenario: 'battleNoBackdrop', measured: true, byDpr },
      battleTwoBackdrops: { measured: false, notMeasured: { code: M1_GL_ARM_NOT_MEASURED_CODE, reason: 'prototype has no backdrop pass' } },
      scrollPrebakedBackdrop: { measured: false, notMeasured: { code: M1_GL_ARM_NOT_MEASURED_CODE, reason: 'prototype has no backdrop pass' } },
      scrollLiveBackdrop: { measured: false, notMeasured: { code: M1_GL_ARM_NOT_MEASURED_CODE, reason: 'prototype has no backdrop pass' } },
    },
    scrollNoBackdrop: {
      measured: true,
      formalGate: false,
      byDpr: {
        1: { uiPassFrames: captureFrames(harness, [2, 2, 2]), capturedFrames: 3, expectedFrames: 3, scenarioError: null },
        2: { uiPassFrames: captureFrames(harness, [2, 2, 3]), capturedFrames: 3, expectedFrames: 3, scenarioError: null },
      },
    },
    windowDeclaration: MOUNTIR_REFERENCE_WINDOW_DECLARATION,
  };
  if (mutate) mutate(arm, harness);
  return arm;
}

function makeResults({ withArm = false, withScrollStats = false } = {}) {
  const dprEvidence = {};
  const hudBurst = {};
  const scroll = {};
  const realAir1 = {};
  for (const dpr of ['1', '2']) {
    const d = Number(dpr);
    const samples = d === 1 ? [4.25, 0.31] : [6.5, 0.52];
    const slotSamples = d === 1 ? [0.012, 0.015] : [0.021, 0.024];
    dprEvidence[dpr] = {
      dpr: d,
      coldMount: {
        peakFrameMsWindow: Math.max(...samples),
        frameMsSamplesWithFirstFrame: samples,
        rowT: d === 1 ? 31.5 : 44.25,
        wallToSettled: d === 1 ? 210.5 : 290.25,
        coldSyncMs: d === 1 ? 22.4 : 18.75,
        mountTiming: { syncTotalMs: d === 1 ? 22.5 : 18.8 },
        kernelPathEvidence: { ownKernel: { kernelBoxCount: 211, kernelCounters: { mountTreeCalls: 1 } } },
      },
      viewportActual: {
        innerWidth: 390, innerHeight: 844, devicePixelRatio: d,
        canvasCssWidth: 390, canvasCssHeight: 844,
        canvasBackingWidth: 390 * d, canvasBackingHeight: 844 * d,
        crossOriginIsolated: false,
      },
      gpuInfo: {
        vendor: 'Google Inc. (Google)', renderer: 'WebKit WebGL',
        unmaskedVendor: 'Google Inc. (Google)',
        unmaskedRenderer: 'ANGLE (Google, Vulkan SwiftShader)',
        version: 'WebGL 2.0 (OpenGL ES 3.0 Chromium)',
      },
      kernelModeLive: 'own-rust',
      ownRustBoot: { textProviderKind: 'font-shaper-rs' },
      pageErrors: [],
    };
    hudBurst[dpr] = {
      dpr: d,
      iterations: 600,
      kernelPathEvidence: {
        wasmInstantiateCallsTotal: 1, wasmInstantiateStreamingCallsTotal: 0,
        kernelStepWrappedCallsTotal: 0, canvasMeasureTextCallsTotalDuringScenario: 0,
        runtimeMetricsDelta: { l1: 1200, l2: 0, l3: 0, patchSlots: 1200, kernelSteps: 0, measureTextCalls: 0 },
      },
      batchAmortizedK100: {
        runs: slotSamples.map((v, idx) => ({ repetition: idx, K: 100, totalMs: v * 100, amortizedPerSlotMs: v })),
        amortizedMsStats: { mean: 0.013, max: Math.max(...slotSamples) },
      },
      burst600TierCountsDelta: {
        l1: 1200, l2: 0, l3: 0, patchSlots: 1200, kernelSteps: 0, measureTextCalls: 0, pinnedComponents: 0, circuitOpened: 0, fullTreeScans: 0,
      },
      ownKernelEvidence: {
        kernelLoaded: true,
        source: 'own-kernel-controller counters (MountIRKernelBridge.snapshotCounters)',
        countersBefore600Burst: { mountTreeCalls: 1, updateDeltaCalls: 0, auditStepCalls: 1 },
        countersAfter600Burst: { mountTreeCalls: 1, updateDeltaCalls: 0, auditStepCalls: 1 },
        deltaDuring600Burst: { mountTreeCalls: 0, updateDeltaCalls: 0, auditStepCalls: 0 },
        totalCallsDuring600Burst: 0, maxPerFrameCallsDelta: 0,
        deltaDuringBatchK100: { updateDeltaCalls: 0, auditStepCalls: 0, mountTreeCalls: 0 },
        deltaDuringCalibrationK1000: { updateDeltaCalls: 0, auditStepCalls: 0, mountTreeCalls: 0 },
      },
      pageBoot: { kernelModeLive: 'own-rust', ownRustBoot: { textProviderKind: 'font-shaper-rs' } },
      pageErrors: [],
    };
    scroll[dpr] = withScrollStats
      ? {
        dpr: d,
        drawMsStats: { n: 30, mean: d === 1 ? 0.44 : 0.79, p50: 0.4, p95: 0.9, p99: 0.9, min: 0, max: 0.9 },
        gpuMsStats: { n: 0, mean: null, p50: null, p95: null, p99: null, min: null, max: null },
        finalGlFinishGpuMs: d === 2 ? 1.25 : null,
        frameIntervalStatsMs: { n: 30, mean: 100, p50: 100, p95: d === 1 ? 116.7 : 716.6, p99: 116.7, min: 83.2, max: 116.7 },
      }
      : { dpr: d };
    realAir1[dpr] = { clashRoyaleAir1: { magic: 'AIR1' } };
  }
  const results = {
    schema: 'audit-m35-mountir-results/v2',
    generatedAt: '2026-12-26T12:00:00.000Z',
    kernelMode: 'own-rust',
    windowDeclaration: '本地 Windows 非独占参考窗实测；非正式达标窗。',
    browserVersion: '140.0.7339.16',
    chromeExecutable: 'playwright-default',
    environment: { platform: 'win32', release: 'test', node: 'v22.14.0', host: 'test-host' },
    slot: { lockScope: 'local-windows-.team/slots' },
    ownRust: {
      kernelMode: 'own-rust',
      kernelWasm: { path: 'crates/audit-layout-kernel/dist/audit_layout_kernel.wasm', bytes: 677514, sha256: 'f'.repeat(64) },
      fontShaperWasm: { path: 'crates/audit-font-shaper/dist/audit_font_shaper.wasm', bytes: 120527, sha256: 'e'.repeat(64) },
      font: { path: '/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf', bytes: 759720, sha256: 'd'.repeat(64), source: 'os-system-font (read-only, not committed)' },
      textProviderKind: 'font-shaper-rs',
    },
    dprEvidence,
    hudBurst,
    scroll,
    realAir1,
  };
  if (withArm) results.m1GlArm = JSON.parse(JSON.stringify(makeGlArmFixture()));
  return results;
}

// ---------------------------------------------------------------------------
// Contract pins
// ---------------------------------------------------------------------------

test('M336 contract: glDraw 4 tiers map to frozen thresholds and only battleNoBackdrop is measurable on the mountIR prototype', () => {
  assert.deepEqual([...M1_GL_ARM_SCENARIO_KEYS], [...M1_GL_SCENARIO_KEYS]);
  assert.deepEqual([...M1_GL_ARM_SCENARIO_KEYS], ['battleNoBackdrop', 'battleTwoBackdrops', 'scrollPrebakedBackdrop', 'scrollLiveBackdrop']);
  assert.deepEqual([...M1_GL_ARM_MEASURABLE_SCENARIO_KEYS], ['battleNoBackdrop']);
  const byKey = Object.fromEntries(MOUNTIR_GL_ARM_SCENARIO_CONTRACT.map((entry) => [entry.reportKey, entry]));
  assert.equal(byKey.battleNoBackdrop.threshold, 40);
  assert.equal(byKey.battleTwoBackdrops.threshold, 120);
  assert.equal(byKey.scrollPrebakedBackdrop.threshold, 45);
  assert.equal(byKey.scrollLiveBackdrop.threshold, 100);
  assert.equal(byKey.battleNoBackdrop.threshold, GL_GATE_THRESHOLDS.battleNoBackdrop);
  assert.equal(byKey.battleTwoBackdrops.threshold, GL_GATE_THRESHOLDS.battleTwoLiveBackdrop);
  assert.equal(byKey.scrollPrebakedBackdrop.threshold, GL_GATE_THRESHOLDS.deckScrollPrebaked);
  assert.equal(byKey.scrollLiveBackdrop.threshold, GL_GATE_THRESHOLDS.deckScrollLive);
  assert.equal(byKey.battleTwoBackdrops.evaluatorKey, 'battleTwoLiveBackdrop');
  assert.equal(byKey.scrollPrebakedBackdrop.evaluatorKey, 'deckScrollPrebaked');
  assert.equal(byKey.scrollLiveBackdrop.evaluatorKey, 'deckScrollLive');
  for (const key of ['battleTwoBackdrops', 'scrollPrebakedBackdrop', 'scrollLiveBackdrop']) {
    assert.equal(byKey[key].measurable, false, `${key} must stay not-measured on the prototype`);
    assert.equal(byKey[key].mountirScene, null);
  }
  assert.equal(byKey.battleNoBackdrop.measurable, true);
  assert.match(byKey.battleNoBackdrop.mountirScene, /battleHud/);
  assert.match(byKey.battleNoBackdrop.mountirScene, /backdropMode=none/);
  assert.match(MOUNTIR_GL_COUNTING_ATTESTATION.method, /uiPassDepth>0/);
  assert.match(MOUNTIR_GL_COUNTING_ATTESTATION.method, /otherDrawCalls/);
  assert.equal(M1_GL_ARM_NOT_MEASURED_CODE.length > 0, true);
  assert.equal(M1_SCROLL_BACKDROP_NOT_MEASURED_CODE.length > 0, true);
});

// ---------------------------------------------------------------------------
// glDraw attribution (uiPass-scoped) + adapter projection
// ---------------------------------------------------------------------------

test('M336 glDraw attribution: uiPass-scoped UI draws become glDrawCallsUi; non-UI draws stay in otherDrawCalls and never enter the gate value', () => {
  const harness = createCounterHarness();
  assert.equal(harness.selfCheck.pass, true, JSON.stringify(harness.selfCheck));
  const frames = captureFrames(harness, [5, 5, 5], { otherDrawsPerFrame: 7 });
  assert.equal(frames.length, 3);
  for (const frame of frames) {
    assert.equal(frame.glDrawCallsUi, 5, 'only draws inside uiPassDepth>0 are UI draws');
    assert.equal(frame.otherDrawCalls, 7, 'draws outside any uiPass go to the excluded bucket (Three/non-UI)');
    assert.equal(frame.allGlDrawCalls, 12);
    assert.equal(frame.uiPassDepth, 0);
    assert.equal(frame.uiPassDepthBalanced, true);
  }

  const arm = makeGlArmFixture({ dpr1: [5, 5, 5], dpr2: [6, 6, 6] });
  const res = evaluateM1GlArm(arm);
  assert.equal(res.section.battleNoBackdrop, 6, 'conservative max over DPRs; 12 total draws per frame would be fabrication');
  assert.deepEqual(res.section.measured.battleNoBackdrop.perDprValues, { 1: 5, 2: 6 });
  const d1 = res.section.measured.battleNoBackdrop.perDpr['1'];
  assert.equal(d1.mean, 5);
  assert.equal(d1.median, 5);
  assert.equal(d1.max, 5);
  assert.equal(d1.uiFrameCount, 3);
  assert.equal(d1.threshold, 40);
  assert.equal(d1.scenarioLosslessGateStatus, 'pass');
  assert.equal(d1.scenarioLosslessPass, true);
  assert.equal(res.section.adapterStatus.perDpr['1'].wrapperSelfCheckPass, true);
  assert.equal(res.section.counting.threeExcluded, true);

  // value = max(mean, median): a median spike cannot hide behind a passing mean
  const spike = evaluateM1GlArm(makeGlArmFixture({ dpr1: [5, 50, 50], dpr2: [5, 50, 50] }));
  assert.equal(spike.section.battleNoBackdrop, 50);
  assert.equal(spike.section.measured.battleNoBackdrop.perDpr['1'].mean, 35);
  assert.equal(spike.section.measured.battleNoBackdrop.perDpr['1'].median, 50);
  assert.equal(spike.section.measured.battleNoBackdrop.perDpr['1'].pass, false, 'reference window flags keep the scenario gate invalid/fail; never pass');
});

test('M336 honesty: non-measurable backdrop tiers stay explicit null even when evidence is smuggled in; window flags forced false; adapter pass stays false', () => {
  const harness = createCounterHarness();
  const fakeScenario = { byDpr: { 1: makeDprEvidence(harness, 10), 2: makeDprEvidence(harness, 10) } };
  const arm = makeGlArmFixture();
  arm.scenarios.battleTwoBackdrops = fakeScenario;
  arm.scenarios.scrollPrebakedBackdrop = fakeScenario;
  arm.scenarios.scrollLiveBackdrop = fakeScenario;
  const res = evaluateM1GlArm(arm);
  assert.equal(res.section.battleNoBackdrop, 7);
  assert.equal(res.section.battleTwoBackdrops, null);
  assert.equal(res.section.scrollPrebakedBackdrop, null);
  assert.equal(res.section.scrollLiveBackdrop, null);
  for (const key of ['battleTwoBackdrops', 'scrollPrebakedBackdrop', 'scrollLiveBackdrop']) {
    assert.equal(res.section.notMeasured[key].code, M1_GL_ARM_NOT_MEASURED_CODE);
    assert.ok(res.section.notMeasured[key].reason.length > 10);
  }
  assert.equal(Object.prototype.hasOwnProperty.call(res.section.notMeasured, 'battleNoBackdrop'), false, 'measured tier carries no not-measured note');

  const status = res.section.adapterStatus.perDpr['1'];
  assert.equal(status.pass, false, 'reference window / prototype page can never pass the formal GL gate');
  assert.equal(status.formalWindow, false);
  assert.equal(status.formalM1GlGateRunOnRealGames, false);
  assert.equal(status.realGameRun, false);
  assert.equal(res.section.adapterStatus.referenceWindow.windowValid, false);
  assert.equal(res.section.adapterStatus.referenceWindow.chromeLockHeld, false);

  const input = buildM1GlArmDprAdapterInput(arm.scenarios.battleNoBackdrop.byDpr['1'], { threeExcluded: true });
  assert.equal(input.windowValid, false);
  assert.equal(input.chromeLockHeld, false);
  assert.equal(input.realGameRun, false);
  assert.equal(input.uiPassDepthBalanced, true);
  assert.equal(Object.prototype.hasOwnProperty.call(input, 'thresholds'), false, 'threshold overrides are never forwarded');
  assert.equal(Object.prototype.hasOwnProperty.call(input, 'statRule'), false);
  assert.deepEqual(Object.keys(input.scenarios), ['battleNoBackdrop'], 'only measurable tier is fed to the adapter');
});

// ---------------------------------------------------------------------------
// Fail-closed / malformed / hostile inputs
// ---------------------------------------------------------------------------

test('M336 fail-closed: missing/malformed/hostile gl arm inputs map to null instead of fabricated numbers', () => {
  for (const bad of [null, undefined, 'arm', 42, [], true]) {
    assert.equal(evaluateM1GlArm(bad).section, null, `non-plain input ${String(bad)} -> null section`);
  }
  const inherited = Object.create({ scenarios: makeGlArmFixture().scenarios });
  assert.equal(evaluateM1GlArm(inherited).section, null, 'Object.create(proto) rejected as non-plain');
  const nullProto = Object.create(null);
  nullProto.scenarios = null;
  const np = evaluateM1GlArm(nullProto);
  assert.ok(np.section, 'null-prototype object accepted as plain');
  assert.equal(np.section.battleNoBackdrop, null);

  const hostile = { get scenarios() { throw new Error('boom'); } };
  let hostileRes;
  assert.doesNotThrow(() => { hostileRes = evaluateM1GlArm(hostile); });
  assert.equal(hostileRes.section.battleNoBackdrop, null);
  assert.ok(hostileRes.section.notMeasured.battleNoBackdrop);

  // DPR coverage: both DPRs required, one missing -> combined null (per-DPR value still disclosed)
  const oneDpr = makeGlArmFixture();
  delete oneDpr.scenarios.battleNoBackdrop.byDpr['2'];
  const rOne = evaluateM1GlArm(oneDpr);
  assert.equal(rOne.section.battleNoBackdrop, null);
  assert.equal(rOne.section.measured.battleNoBackdrop.perDprValues['1'], 5);
  assert.ok(rOne.section.notMeasured.battleNoBackdrop);

  const harness = createCounterHarness();

  // invalid snapshot frame (uiPassDepth != 0) fails closed to null
  const badDepthFrames = captureFrames(harness, [5, 5, 5]);
  badDepthFrames[1].uiPassDepth = 1;
  const badDepth = makeGlArmFixture({ mutate: (arm) => { arm.scenarios.battleNoBackdrop.byDpr['2'].uiPassFrames = badDepthFrames; } });
  assert.equal(evaluateM1GlArm(badDepth).section.battleNoBackdrop, null);

  // missing required snapshot field
  const missingFieldFrames = captureFrames(harness, [5, 5, 5]);
  delete missingFieldFrames[0].glDrawCallsUi;
  const missingField = makeGlArmFixture({ mutate: (arm) => { arm.scenarios.battleNoBackdrop.byDpr['1'].uiPassFrames = missingFieldFrames; } });
  assert.equal(evaluateM1GlArm(missingField).section.battleNoBackdrop, null);

  // NaN / negative / Infinity / string / fractional draw counts
  for (const mutateValue of [
    (f) => { f.glDrawCallsUi = NaN; },
    (f) => { f.glDrawCallsUi = -1; },
    (f) => { f.glDrawCallsUi = Infinity; },
    (f) => { f.glDrawCallsUi = '5'; },
    (f) => { f.glDrawCallsUi = 1.5; },
  ]) {
    const frames = captureFrames(harness, [5, 5, 5]);
    mutateValue(frames[0]);
    const arm = makeGlArmFixture({ mutate: (a) => { a.scenarios.battleNoBackdrop.byDpr['1'].uiPassFrames = frames; } });
    assert.equal(evaluateM1GlArm(arm).section.battleNoBackdrop, null);
  }

  // zero UI draws in every frame -> null, never silent 0
  const zeroFrames = captureFrames(harness, [0, 0, 0]);
  const zeroArm = makeGlArmFixture({ mutate: (a) => { a.scenarios.battleNoBackdrop.byDpr['1'].uiPassFrames = zeroFrames; a.scenarios.battleNoBackdrop.byDpr['2'].uiPassFrames = zeroFrames; } });
  assert.equal(evaluateM1GlArm(zeroArm).section.battleNoBackdrop, null);

  // non-array frames
  const strFrames = makeGlArmFixture({ mutate: (a) => { a.scenarios.battleNoBackdrop.byDpr['1'].uiPassFrames = 'not-array'; } });
  assert.equal(evaluateM1GlArm(strFrames).section.battleNoBackdrop, null);

  // duplicate camelCase + snake_case alias is ambiguous -> rejected
  const dup = makeGlArmFixture();
  dup.scenarios.battleNoBackdrop.byDpr['1'].ui_pass_frames = dup.scenarios.battleNoBackdrop.byDpr['1'].uiPassFrames;
  assert.equal(normalizeM1GlArmDprEvidence(dup.scenarios.battleNoBackdrop.byDpr['1']), null);
  assert.equal(evaluateM1GlArm(dup).section.battleNoBackdrop, null);

  // malformed pixelComparison -> dropped; lossless invalid disclosed while the draw count itself stays honest
  const badPc = makeGlArmFixture({ mutate: (a) => { a.scenarios.battleNoBackdrop.byDpr['1'].pixelComparison = { deltaGt4Pixels: 0, maxDelta: NaN }; } });
  const rPc = evaluateM1GlArm(badPc);
  const d1 = rPc.section.measured.battleNoBackdrop.perDpr['1'];
  assert.equal(d1.scenarioLosslessGateStatus, 'invalid');
  assert.equal(d1.scenarioLosslessPass, false);
  assert.equal(rPc.section.adapterStatus.perDpr['1'].pass, false);
  assert.equal(rPc.section.battleNoBackdrop, 7, 'draw count measurement is not fabricated, but lossless stays disclosed invalid');

  // lossless box mismatch fails that scenario's lossless gate (teeth)
  const badBox = makeGlArmFixture({ mutate: (a) => { a.scenarios.battleNoBackdrop.byDpr['2'].on.boxes = BOXES.map((b, i) => (i === 0 ? { ...b, x: b.x + 1 } : b)); } });
  const rBox = evaluateM1GlArm(badBox);
  assert.equal(rBox.section.measured.battleNoBackdrop.perDpr['2'].scenarioLosslessGateStatus, 'fail');
  assert.equal(rBox.section.adapterStatus.perDpr['2'].pass, false);

  // wrapperSelfCheck pass=false -> adapter baseline flags wrapperSelfCheckPass=false
  const badSelf = makeGlArmFixture({ mutate: (a) => { a.scenarios.battleNoBackdrop.byDpr['1'].wrapperSelfCheck = { ...harness.selfCheck, pass: false }; } });
  const rSelf = evaluateM1GlArm(badSelf);
  assert.equal(rSelf.section.adapterStatus.perDpr['1'].wrapperSelfCheckPass, false);
  assert.equal(rSelf.section.adapterStatus.perDpr['1'].pass, false);

  // counting not attested -> threeExcluded stays false (never upgraded by the bundle)
  const noAttest = makeGlArmFixture({ mutate: (a) => { a.counting.threeExcluded = false; } });
  const rNoAttest = evaluateM1GlArm(noAttest);
  assert.equal(rNoAttest.section.counting.threeExcluded, false);
  assert.ok(rNoAttest.section.adapterStatus.perDpr['1'].reasonCodes.includes('gl-counting-three-excluded-not-attested'));
});

test('M336 normalizers: -0 canonicalized, NaN/Infinity/negative fail closed, snake_case aliases accepted, getters/prototype pollution do not throw', () => {
  const pc = normalizeM1GlPixelComparison({ deltaGt4Pixels: 0, maxDelta: -0, diffAnyPixels: 0 });
  assert.deepEqual(pc, { deltaGt4Pixels: 0, maxDelta: 0, diffAnyPixels: 0 });
  assert.equal(Object.is(pc.maxDelta, 0), true, '-0 canonicalized to +0');
  assert.deepEqual(normalizeM1GlPixelComparison({ delta_gt4_pixels: 1, max_delta: 2, diff_any_pixels: 3 }), { deltaGt4Pixels: 1, maxDelta: 2, diffAnyPixels: 3 });
  assert.equal(normalizeM1GlPixelComparison({ deltaGt4Pixels: 0, delta_gt4_pixels: 0, maxDelta: 0 }), null, 'duplicate alias fails closed');
  for (const bad of [
    null, undefined, 'x', [], {},
    { deltaGt4Pixels: 0 },
    { maxDelta: 0 },
    { deltaGt4Pixels: -1, maxDelta: 0 },
    { deltaGt4Pixels: 0.5, maxDelta: 0 },
    { deltaGt4Pixels: 0, maxDelta: Infinity },
    { deltaGt4Pixels: 0, maxDelta: NaN },
    { deltaGt4Pixels: 0, maxDelta: -1 },
  ]) {
    assert.equal(normalizeM1GlPixelComparison(bad), null, JSON.stringify(bad));
  }

  const oh = normalizeM1GlOverheadSamples({ offSamplesMs: [10, -0], onSamplesMs: [10.1, 10.2] });
  assert.deepEqual(oh, { offSamplesMs: [10, 0], onSamplesMs: [10.1, 10.2] });
  assert.equal(Object.is(oh.offSamplesMs[1], 0), true);
  assert.deepEqual(normalizeM1GlOverheadSamples({ off_samples_ms: [1], on_samples_ms: [1.01] }), { offSamplesMs: [1], onSamplesMs: [1.01] });
  assert.equal(normalizeM1GlOverheadSamples({ offSamplesMs: [1], off_samples_ms: [1], onSamplesMs: [1] }), null);
  for (const bad of [
    null, {},
    { offSamplesMs: [], onSamplesMs: [1] },
    { offSamplesMs: [1], onSamplesMs: [NaN] },
    { offSamplesMs: [1], onSamplesMs: [-1] },
    { offSamplesMs: [1], onSamplesMs: [Infinity] },
  ]) {
    assert.equal(normalizeM1GlOverheadSamples(bad), null);
  }
  assert.equal(normalizeM1GlOverheadSamples({ get offSamplesMs() { throw new Error('boom'); }, onSamplesMs: [1] }), null);
  assert.equal(normalizeM1GlArmDprEvidence({ get uiPassFrames() { throw new Error('boom'); } }), null);

  // prototype-inherited evidence is not plain -> rejected
  assert.equal(normalizeM1GlArmDprEvidence(Object.create({ uiPassFrames: [1] })), null);
  // JSON __proto__ pollution cannot inject fields
  const pollution = JSON.parse('{"__proto__":{"uiPassFrames":[{"glDrawCallsUi":5}]},"uiPassDepthBalanced":true}');
  const normPollution = normalizeM1GlArmDprEvidence(pollution);
  assert.ok(normPollution);
  assert.equal(normPollution.uiPassFrames, undefined);
  assert.equal(Object.prototype.hasOwnProperty.call(normPollution, '__proto__'), false);
});

test('M336 immutability: evaluateM1GlArm/buildM1ScrollSection never mutate deeply frozen inputs and return fresh copies', () => {
  const deepFreeze = (value, seen = new Set()) => {
    if (value === null || typeof value !== 'object' || seen.has(value)) return value;
    seen.add(value);
    for (const key of Object.keys(value)) deepFreeze(value[key], seen);
    return Object.freeze(value);
  };
  const arm = deepFreeze(JSON.parse(JSON.stringify(makeGlArmFixture())));
  const res1 = evaluateM1GlArm(arm);
  assert.equal(res1.section.battleNoBackdrop, 7, 'frozen input accepted without mutation');
  // returned artifacts are fresh copies: mutating them cannot leak into a second evaluation
  res1.section.measured.battleNoBackdrop.value = 999;
  res1.section.measured.battleNoBackdrop.perDprValues['1'] = 999;
  res1.section.counting.threeExcluded = false;
  res1.section.notMeasured.battleTwoBackdrops.reason = 'tampered';
  const res2 = evaluateM1GlArm(arm);
  assert.equal(res2.section.battleNoBackdrop, 7);
  assert.equal(res2.section.measured.battleNoBackdrop.perDprValues['1'], 5);
  assert.equal(res2.section.counting.threeExcluded, true);
  assert.notEqual(res2.section.notMeasured.battleTwoBackdrops.reason, 'tampered');

  const scroll = deepFreeze(JSON.parse(JSON.stringify(COMMITTED_RESULTS.scroll)));
  const scrollSec = buildM1ScrollSection(scroll);
  assert.equal(COMMITTED_RESULTS.scroll['1'].drawMsStats.mean, 0.33, 'committed DPR1 drawMsStats.mean');
  assert.equal(COMMITTED_RESULTS.scroll['2'].drawMsStats.mean, 0.3, 'committed DPR2 drawMsStats.mean');
  const expectedDrawMsMean = Math.max(COMMITTED_RESULTS.scroll['1'].drawMsStats.mean, COMMITTED_RESULTS.scroll['2'].drawMsStats.mean);
  assert.equal(expectedDrawMsMean, 0.33, 'independent conservative max over committed DPR1/DPR2 drawMsStats.mean');
  assert.equal(scrollSec.measuredNoBackdrop.drawMsMean, expectedDrawMsMean, 'frozen scroll input accepted without mutation');
  scrollSec.liveBackdrop.drawMsMean = 0.1;
  const scrollSec2 = buildM1ScrollSection(scroll);
  assert.equal(scrollSec2.liveBackdrop.drawMsMean, null, 'not-measured backdrop tier cannot be mutated into a value');
});

// ---------------------------------------------------------------------------
// Non-gate scroll UI-draw summary
// ---------------------------------------------------------------------------

test('M336 summarizeGlDrawFrames + scrollNoBackdrop: UI-drawing frames only, invalid frames fail closed, never mapped to formal tiers', () => {
  const harness = createCounterHarness();
  const frames = captureFrames(harness, [2, 0, 3, 0]);
  const summary = summarizeGlDrawFrames(frames);
  assert.equal(summary.uiFrameCount, 2, 'glDrawCallsUi == 0 frames are not UI-drawing frames');
  assert.equal(summary.frameCount, 4);
  assert.equal(summary.mean, 2.5);
  assert.equal(summary.median, 2.5);
  assert.equal(summary.max, 3);
  assert.equal(summary.value, 2.5);
  assert.equal(summary.invalidFrameCount, 0);

  const spike = summarizeGlDrawFrames(captureFrames(harness, [5, 50, 50]));
  assert.equal(spike.value, 50);
  assert.equal(spike.mean, 35);

  const badFrames = captureFrames(harness, [2, 2]);
  badFrames[0].uiPassDepth = 1;
  assert.equal(summarizeGlDrawFrames(badFrames).value, null);
  assert.equal(summarizeGlDrawFrames(badFrames).invalidFrameCount, 1);
  assert.equal(summarizeGlDrawFrames([]).value, null);
  assert.equal(summarizeGlDrawFrames(null).value, null);
  assert.equal(summarizeGlDrawFrames(captureFrames(harness, [0, 0])).value, null, 'no UI-drawing frame -> null, never 0');
  assert.equal(summarizeGlDrawFrames(frames.map((f) => JSON.stringify(f))).value, 2.5, 'JSON string snapshots accepted');

  const res = evaluateM1GlArm(makeGlArmFixture());
  const sn = res.section.scrollNoBackdrop;
  assert.ok(sn);
  assert.equal(sn.formalGate, false);
  assert.match(sn.note, /NOT one of the four formal glDraw tiers/);
  // DPR2 [2,2,3]: mean 7/3=2.333333 > median 2 -> value 2.333333 > DPR1 [2,2,2]=2
  assert.equal(sn.value, 2.333333);
  assert.equal(res.section.scrollPrebakedBackdrop, null);
  assert.equal(res.section.scrollLiveBackdrop, null);
});

// ---------------------------------------------------------------------------
// scroll backdrop-split section
// ---------------------------------------------------------------------------

test('M336 scroll section: measured no-backdrop drawMsMean/gpuMs/frameIntervalP95 pass through honestly; live/prebaked split stays null with reasons', () => {
  const committed = buildM1ScrollSection(COMMITTED_RESULTS.scroll);
  assert.ok(committed);
  assert.equal(committed.liveBackdrop.drawMsMean, null);
  assert.equal(committed.prebakedBackdrop.drawMsMean, null);
  assert.equal(committed.liveBackdrop.measured, false);
  assert.equal(committed.prebakedBackdrop.measured, false);
  assert.equal(committed.liveBackdrop.notMeasuredCode, M1_SCROLL_BACKDROP_NOT_MEASURED_CODE);
  assert.equal(committed.prebakedBackdrop.notMeasuredCode, M1_SCROLL_BACKDROP_NOT_MEASURED_CODE);
  assert.equal(committed.backdropSplitMeasured, false);
  assert.equal(committed.measuredNoBackdrop.formalGate, false);
  assert.equal(committed.measuredNoBackdrop.backdropMode, 'none');
  const scroll1 = COMMITTED_RESULTS.scroll['1'];
  const scroll2 = COMMITTED_RESULTS.scroll['2'];
  assert.equal(scroll1.drawMsStats.mean, 0.33, 'committed DPR1 drawMsStats.mean');
  assert.equal(scroll2.drawMsStats.mean, 0.3, 'committed DPR2 drawMsStats.mean');
  const expectedDrawMsMean = Math.max(scroll1.drawMsStats.mean, scroll2.drawMsStats.mean);
  assert.equal(expectedDrawMsMean, 0.33, 'independent conservative max over committed DPR1/DPR2 drawMsStats.mean');
  assert.equal(committed.measuredNoBackdrop.drawMsMean, expectedDrawMsMean, 'conservative max over DPR1/DPR2 from committed results');
  assert.equal(committed.measuredNoBackdrop.drawMsMean, 0.33);
  // Committed gpuMsStats have n=0 on both DPRs, so the reader falls back to the measured
  // gl.finish settle-frame GPU timer value (0 ms on both DPRs; a measured zero stays 0).
  assert.equal(scroll1.gpuMsStats.n, 0);
  assert.equal(scroll2.gpuMsStats.n, 0);
  assert.equal(scroll1.finalGlFinishGpuMs, 0, 'committed DPR1 finalGlFinishGpuMs measured zero');
  assert.equal(scroll2.finalGlFinishGpuMs, 0, 'committed DPR2 finalGlFinishGpuMs measured zero');
  const expectedGpuMs = Math.max(scroll1.finalGlFinishGpuMs, scroll2.finalGlFinishGpuMs);
  assert.equal(expectedGpuMs, 0, 'independent conservative max of committed gl.finish settle-frame GPU timer values');
  assert.equal(committed.measuredNoBackdrop.gpuMs, expectedGpuMs, 'measured zero gl.finish GPU timer passes through as 0');
  assert.equal(committed.gpuMs, expectedGpuMs);
  assert.equal(committed.measuredNoBackdrop.perDpr['1'].gpuMsBasis, 'scroll.finalGlFinishGpuMs (gl.finish settle frame GPU timer query)');
  assert.equal(committed.measuredNoBackdrop.perDpr['2'].gpuMsBasis, 'scroll.finalGlFinishGpuMs (gl.finish settle frame GPU timer query)');
  assert.equal(scroll1.frameIntervalStatsMs.p95, 20.1, 'committed DPR1 frameIntervalStatsMs.p95');
  assert.equal(scroll2.frameIntervalStatsMs.p95, 20.1, 'committed DPR2 frameIntervalStatsMs.p95');
  const expectedFrameIntervalP95 = Math.max(scroll1.frameIntervalStatsMs.p95, scroll2.frameIntervalStatsMs.p95);
  assert.equal(expectedFrameIntervalP95, 20.1, 'independent conservative max over committed DPR1/DPR2 frameIntervalStatsMs.p95');
  assert.equal(committed.frameIntervalP95, expectedFrameIntervalP95);
  assert.equal(committed.measuredNoBackdrop.frameIntervalP95, expectedFrameIntervalP95);
  assert.equal(committed.measuredNoBackdrop.perDpr['1'].drawMsMean, scroll1.drawMsStats.mean);
  assert.equal(committed.measuredNoBackdrop.perDpr['2'].drawMsMean, scroll2.drawMsStats.mean);
  assert.ok(committed.liveBackdrop.drawMsMean !== committed.measuredNoBackdrop.drawMsMean, 'no-backdrop mean must never be relabelled as a backdrop tier');
  assert.equal(committed.notMeasured.liveBackdrop.code, M1_SCROLL_BACKDROP_NOT_MEASURED_CODE);

  const synth = {
    1: { drawMsStats: { n: 30, mean: 1.5 }, gpuMsStats: { n: 3, mean: 2.25 }, finalGlFinishGpuMs: 9, frameIntervalStatsMs: { n: 30, p95: 20.5 } },
    2: { drawMsStats: { n: 30, mean: 0.5 }, gpuMsStats: { n: 0, mean: null }, finalGlFinishGpuMs: 3.5, frameIntervalStatsMs: { n: 30, p95: 18 } },
  };
  const s = buildM1ScrollSection(synth);
  assert.equal(s.measuredNoBackdrop.drawMsMean, 1.5, 'conservative max over DPRs');
  assert.equal(s.gpuMs, 3.5, 'DPR1 uses per-frame gpuMsStats.mean (2.25); DPR2 falls back to finalGlFinishGpuMs (3.5)');
  assert.match(s.measuredNoBackdrop.perDpr['1'].gpuMsBasis, /gpuMsStats\.mean/);
  assert.match(s.measuredNoBackdrop.perDpr['2'].gpuMsBasis, /finalGlFinishGpuMs/);
  assert.equal(s.frameIntervalP95, 20.5);
  assert.match(s.gpuMsBasis, /conservative max over DPR1\/DPR2/);

  assert.equal(buildM1ScrollSection(null), null);
  assert.equal(buildM1ScrollSection(undefined), null);
  assert.equal(buildM1ScrollSection({}), null);
  assert.equal(buildM1ScrollSection({ 1: { dpr: 1 }, 2: { dpr: 2 } }), null, 'legacy results without scroll stats stay null');
  assert.equal(buildM1ScrollSection(Object.create({ 1: synth['1'], 2: synth['2'] })), null, 'prototype-inherited rejected');

  const hostile = { get 1() { throw new Error('boom'); }, 2: synth['2'] };
  let hostileRes;
  assert.doesNotThrow(() => { hostileRes = buildM1ScrollSection(hostile); });
  // M336-R2 P2-3: both DPRs are required for any conservative-max claim. A throwing DPR1
  // getter fails the whole section closed instead of silently keeping only DPR2.
  assert.equal(hostileRes, null, 'throwing DPR1 getter -> missing DPR -> null section (no single-DPR max claimed as DPR1/DPR2)');

  // M336-R2 P2-3: one DPR missing drawMsMean -> null section, even when the other DPR
  // (and the missing one's gpuMs/frameIntervalP95) carry real numbers.
  const oneDpr = structuredClone(synth);
  delete oneDpr['1'].drawMsStats;
  assert.equal(buildM1ScrollSection(oneDpr), null, 'single-DPR drawMsMean coverage fails closed');
  const oneDpr2 = structuredClone(synth);
  oneDpr2['2'].drawMsStats.mean = '0.5';
  assert.equal(buildM1ScrollSection(oneDpr2), null, 'non-numeric DPR2 drawMsMean fails closed');

  const neg = structuredClone(synth);
  neg['1'].drawMsStats.mean = -1;
  neg['2'].drawMsStats.mean = NaN;
  assert.equal(buildM1ScrollSection(neg), null, 'negative/NaN drawMsMean fail closed -> null section');

  const inf = structuredClone(synth);
  inf['1'].frameIntervalStatsMs.p95 = Infinity;
  inf['2'].frameIntervalStatsMs.p95 = -0;
  const infSec = buildM1ScrollSection(inf);
  assert.equal(Object.is(infSec.frameIntervalP95, 0), true, 'Infinity rejected on DPR1; -0 canonicalized to 0');
  // collectMax only reads DPRs with valid drawMsMean coverage (both here); a DPR whose
  // drawMsMean is invalid no longer donates its gpuMs/p95 to the section maxima.
  const partial = structuredClone(synth);
  partial['1'].drawMsStats.mean = -1;
  partial['1'].gpuMsStats = { n: 3, mean: 99 };
  partial['1'].frameIntervalStatsMs.p95 = 999;
  assert.equal(buildM1ScrollSection(partial), null, 'invalid DPR1 drawMsMean nulls the section; its gpuMs/p95 never leak in');

  const badGpu = structuredClone(synth);
  badGpu['1'].gpuMsStats.mean = NaN;
  badGpu['1'].gpuMsStats.n = 2;
  badGpu['1'].finalGlFinishGpuMs = 5;
  const badGpuSec = buildM1ScrollSection(badGpu);
  assert.equal(badGpuSec.measuredNoBackdrop.perDpr['1'].gpuMs, null, 'malformed per-frame gpu mean fails closed (no fallback)');
  assert.equal(badGpuSec.gpuMs, 3.5);
});

// ---------------------------------------------------------------------------
// Bundle mapping + legacy compatibility + fail-closed
// ---------------------------------------------------------------------------

test('M336 bundle mapping: glDraw/scroll arms map into the measurement bundle; legacy results stay honest null', () => {
  const legacyBundle = buildMountirMeasurementBundle(makeResults({ withArm: false, withScrollStats: false }));
  assert.equal(legacyBundle.glDraw, null);
  assert.equal(legacyBundle.scroll, null);
  assert.ok(legacyBundle.unmeasuredSections.glDraw);
  assert.ok(legacyBundle.unmeasuredSections.scroll);
  assert.equal(legacyBundle.disclosure.glCounting, null);
  assert.ok(legacyBundle.evidenceLayers.unverified.some((s) => s.includes('box / vsChrome / irVsOld / glDraw / scroll')));
  const legacyMd = renderMeasurementBundleMarkdown(legacyBundle);
  assert.equal(legacyMd.includes('M336'), false, 'legacy bundle markdown carries no new M336 token');
  assert.ok(legacyMd.includes('`glDraw` = null'), 'legacy bundle markdown keeps glDraw under 未测量段');
  assert.ok(legacyMd.includes('`scroll` = null'));
  const legacyNorm = normalizeM1MeasurementBundle(legacyBundle);
  assert.equal(legacyNorm.identityOk, true, JSON.stringify(legacyNorm.errors));
  assert.equal(legacyNorm.ok, false, 'non-exclusive reference window rejected by design');

  const bundle = buildMountirMeasurementBundle(makeResults({ withArm: true, withScrollStats: true }));
  assert.ok(bundle.glDraw);
  assert.equal(bundle.glDraw.battleNoBackdrop, 7);
  assert.equal(bundle.glDraw.battleTwoBackdrops, null);
  assert.equal(bundle.glDraw.scrollPrebakedBackdrop, null);
  assert.equal(bundle.glDraw.scrollLiveBackdrop, null);
  assert.equal(bundle.glDraw.measured.battleNoBackdrop.threshold, 40);
  assert.equal(bundle.glDraw.adapterStatus.perDpr['1'].pass, false);
  assert.equal(bundle.glDraw.scrollNoBackdrop.formalGate, false);
  assert.ok(bundle.scroll);
  assert.equal(bundle.scroll.liveBackdrop.drawMsMean, null);
  assert.equal(bundle.scroll.prebakedBackdrop.drawMsMean, null);
  assert.equal(bundle.scroll.measuredNoBackdrop.drawMsMean, 0.79);
  assert.equal(bundle.scroll.gpuMs, 1.25);
  assert.equal(bundle.scroll.frameIntervalP95, 716.6);
  assert.equal(bundle.disclosure.glCounting.threeExcluded, true);
  assert.match(bundle.disclosure.glCounting.method, /uiPassDepth>0/);
  assert.equal(bundle.unmeasuredSections.glDraw, undefined);
  assert.equal(bundle.unmeasuredSections.scroll, undefined);
  assert.ok(bundle.unmeasuredSections.box && bundle.unmeasuredSections.vsChrome && bundle.unmeasuredSections.irVsOld);
  assert.ok(bundle.evidenceLayers.measured.some((s) => s.includes('M336 GL draw')));
  assert.ok(bundle.evidenceLayers.measured.some((s) => s.includes('M336 卡组滚动')));
  assert.ok(bundle.evidenceLayers.unverified.some((s) => s.includes('M336 glDraw 四档硬门')));
  assert.equal(bundle.evidenceLayers.unverified.some((s) => s.includes('box / vsChrome / irVsOld / glDraw / scroll')), false);

  // producer identity + forbidden-exemption scan stay clean with the extra section keys
  const norm = normalizeM1MeasurementBundle(bundle);
  assert.equal(norm.identityOk, true, JSON.stringify(norm.errors));
  assert.equal(norm.errors.some((e) => e.code === 'forbidden-exemption-field'), false);
  assert.equal(norm.errors.some((e) => e.code === 'bundle-schema-unsupported'), false);
  const stripped = structuredClone(bundle);
  for (const key of ['windowDeclaration', 'windowValid', 'exclusiveWindow', 'chromeLockHeld', 'formalWindow', 'formalM1MilestoneGate']) delete stripped[key];
  const strippedNorm = normalizeM1MeasurementBundle(stripped);
  assert.equal(strippedNorm.ok, true, JSON.stringify(strippedNorm.errors));
  assert.equal(strippedNorm.measurements.glDraw.battleNoBackdrop, 7);
  assert.equal(strippedNorm.measurements.glDraw.battleTwoBackdrops, null);
  assert.equal(strippedNorm.measurements.scroll.measuredNoBackdrop.drawMsMean, 0.79);

  const md = renderMeasurementBundleMarkdown(bundle);
  assert.ok(md.includes('M336'));
  assert.ok(md.includes('glDraw.battleNoBackdrop (M336)'));
  assert.ok(md.includes('scroll.measuredNoBackdrop'));
  assert.ok(md.includes('部分可测臂的诚实 not-measured 字段（M336）'));
  assert.ok(md.includes('`glDraw.battleTwoBackdrops` = null'));
});

test('M336 bundle fail-closed: stored gl arm evidence is re-validated through the adapter; tampered metrics never pass', () => {
  const tampered = makeResults({ withArm: true, withScrollStats: true });
  tampered.m1GlArm.scenarios.battleNoBackdrop.byDpr['1'].uiPassFrames[0].uiPassDepth = 2;
  const b = buildMountirMeasurementBundle(tampered);
  assert.ok(b.glDraw);
  assert.equal(b.glDraw.battleNoBackdrop, null, 'invalid DPR1 snapshot -> combined value fail-closed to null');
  assert.equal(b.glDraw.measured.battleNoBackdrop.perDprValues['2'], 7, 'valid DPR2 still disclosed per-DPR');
  assert.ok(b.glDraw.notMeasured.battleNoBackdrop);
  // M336-R2 P2-1: an arm that fail-closed to null must not be described as measured.
  assert.equal(
    b.evidenceLayers.measured.some((s) => s.includes('M336 GL draw')),
    false,
    'fail-closed battleNoBackdrop stays out of evidenceLayers.measured',
  );
  assert.equal(
    b.evidenceLayers.estimatedOrInference.some((s) => s.includes('M336 glDraw.battleNoBackdrop 取自')),
    false,
    'fail-closed battleNoBackdrop carries no max(mean,median) basis claim',
  );
  assert.ok(
    b.evidenceLayers.unverified.some((s) => s.includes('已采集但 battleNoBackdrop fail-closed 为 null')),
    'fail-closed reason is disclosed in unverified',
  );

  const garbage = makeResults({ withArm: true, withScrollStats: true });
  garbage.m1GlArm = 'garbage';
  const bGarbage = buildMountirMeasurementBundle(garbage);
  assert.equal(bGarbage.glDraw, null);
  assert.equal(bGarbage.disclosure.glCounting, null);

  const badScroll = makeResults({ withArm: false, withScrollStats: true });
  badScroll.scroll['1'].drawMsStats.mean = NaN;
  badScroll.scroll['2'].drawMsStats.mean = -5;
  assert.equal(buildMountirMeasurementBundle(badScroll).scroll, null, 'malformed scroll stats -> null instead of fabricated numbers');

  // legacy results that DO carry scroll stats still map the measured no-backdrop scroll honestly
  const legacyStats = buildMountirMeasurementBundle(makeResults({ withArm: false, withScrollStats: true }));
  assert.equal(legacyStats.glDraw, null);
  assert.ok(legacyStats.scroll);
  assert.equal(legacyStats.scroll.measuredNoBackdrop.drawMsMean, 0.79);
  assert.equal(legacyStats.scroll.liveBackdrop.drawMsMean, null);
});

// ---------------------------------------------------------------------------
// Report rendering
// ---------------------------------------------------------------------------

test('M336 report: committed results render byte-identical with the M336 section; legacy results without the arm omit it; malformed arm does not throw', () => {
  const committedMd = buildMarkdownReport(structuredClone(COMMITTED_RESULTS));
  const onDisk = fs.readFileSync(path.join(AUDIT_DIR, 'reports', 'mountir', 'MOUNTIR-PROTOTYPE-REPORT.md'), 'utf8').replace(/\r\n?/g, '\n');
  assert.equal(committedMd, onDisk, 'committed results keep rendering byte-identical to the on-disk report');
  assert.ok(committedMd.includes('## 7A. M336 正式门 glDraw / scroll 两臂接线'), 'committed results (with m1GlArm) render the M336 section');
  const committedScrollDrawMean = Math.max(
    COMMITTED_RESULTS.scroll['1'].drawMsStats.mean,
    COMMITTED_RESULTS.scroll['2'].drawMsStats.mean,
  );
  assert.ok(committedMd.includes(`drawMsMean=${committedScrollDrawMean.toFixed(4)}ms`), 'M336 scroll row reflects committed scroll values');

  // Legacy pre-M336 shape: results with no m1GlArm (and no m1GlArmError) render no M336 section.
  const legacy = structuredClone(COMMITTED_RESULTS);
  delete legacy.m1GlArm;
  delete legacy.m1GlArmError;
  const legacyMd = buildMarkdownReport(legacy);
  assert.equal(legacyMd.includes('M336'), false, 'legacy results without the gl arm carry no M336 section');
  assert.equal(legacyMd.includes('## 7A.'), false, 'legacy results carry no 7A section');
  assert.notEqual(legacyMd, onDisk, 'the committed M336 section is conditional on the committed arm evidence');

  const augmented = structuredClone(COMMITTED_RESULTS);
  augmented.m1GlArm = JSON.parse(JSON.stringify(makeGlArmFixture()));
  const md = buildMarkdownReport(augmented);
  assert.ok(md.includes('## 7A. M336 正式门 glDraw / scroll 两臂接线'));
  assert.ok(md.includes('glDraw.battleNoBackdrop = 7'));
  assert.ok(md.includes('battleTwoBackdrops'));
  assert.ok(md.includes('measuredNoBackdrop'));
  assert.ok(md.includes('scroll.liveBackdrop.drawMsMean'));
  assert.ok(md.includes('not-measured'));

  const malformed = structuredClone(COMMITTED_RESULTS);
  malformed.m1GlArm = 'broken-arm';
  let malMd;
  assert.doesNotThrow(() => { malMd = buildMarkdownReport(malformed); });
  assert.ok(malMd.includes('未能映射为有效 glDraw 证据'));
  const malformedShape = structuredClone(COMMITTED_RESULTS);
  malformedShape.m1GlArm = { scenarios: 'broken', counting: 42 };
  let malShapeMd;
  assert.doesNotThrow(() => { malShapeMd = buildMarkdownReport(malformedShape); });
  assert.ok(malShapeMd.includes('glDraw.battleNoBackdrop = n/a'), 'malformed arm evidence renders honest n/a instead of fabricating');

  // M336-R2 P2-2: runner collection failure renders the honest error, not "未能映射".
  // The failure shape has m1GlArmError without a collected arm (the committed JSON now
  // carries m1GlArm, so remove it to reproduce the runner's collection-failure results).
  const failed = structuredClone(COMMITTED_RESULTS);
  delete failed.m1GlArm;
  failed.m1GlArmError = 'Error: page.goto timeout\n    at runM1GlArm (run-mountir.mjs:1:1)';
  let failedMd;
  assert.doesNotThrow(() => { failedMd = buildMarkdownReport(failed); });
  assert.ok(failedMd.includes('gl arm collection failed: Error: page.goto timeout'));
  assert.equal(failedMd.includes('未能映射为有效 glDraw 证据'), false, 'collection failure is not dressed up as unmapped evidence');
});

// ---------------------------------------------------------------------------
// M336-R2 P2-2: results.m1GlArmError bundle disclosure (collection failed, not "not wired")
// ---------------------------------------------------------------------------

test('M336-R2 bundle: m1GlArmError surfaces as gl arm collection failed in JSON + markdown (never the legacy not-wired wording)', () => {
  const failed = makeResults({ withArm: false, withScrollStats: false });
  failed.m1GlArmError = 'Error: page.goto timeout of 30000ms exceeded\n    at runM1GlArm (run-mountir.mjs:1155:3)\n    at main (run-mountir.mjs:2193:1)';
  const b = buildMountirMeasurementBundle(failed);
  assert.equal(b.glDraw, null);
  assert.equal(b.glArmError, 'Error: page.goto timeout of 30000ms exceeded', 'only the first line is persisted');
  assert.match(b.unmeasuredSections.glDraw, /gl arm collection failed: Error: page\.goto timeout/);
  assert.equal(b.unmeasuredSections.glDraw.includes('not wired into mountIR prototype'), false, 'failure is not dressed up as "not wired"');
  assert.ok(b.evidenceLayers.unverified.some((s) => s.includes('gl arm 采集失败')), 'unverified layer names the collection failure');
  assert.equal(b.evidenceLayers.unverified.some((s) => s.includes('无 M1 GL 包装器四档 draw 场景')), false);

  const md = renderMeasurementBundleMarkdown(b);
  assert.ok(md.includes('gl arm collection failed: Error: page.goto timeout'));
  assert.ok(md.includes('glDraw 采集失败 (M336-R2)'));

  // malformed error payloads fail closed to null but still disclose that collection failed
  const bad = makeResults({ withArm: false, withScrollStats: false });
  bad.m1GlArmError = 42;
  const bBad = buildMountirMeasurementBundle(bad);
  assert.equal(bBad.glArmError, null);
  assert.match(bBad.unmeasuredSections.glDraw, /gl arm collection failed:/);
  const bBadMd = renderMeasurementBundleMarkdown(bBad);
  assert.ok(bBadMd.includes('glDraw 采集失败 (M336-R2)'));
});

// ---------------------------------------------------------------------------
// M336-R2 P2-3: scrollNoBackdrop completeness fail-closed + counting getter hardening
// ---------------------------------------------------------------------------

test('M336-R2 scrollNoBackdrop: partial capture / scenarioError nulls the value but keeps diagnostics; missing completeness fields fail closed', () => {
  const incomplete = makeGlArmFixture({
    mutate: (arm) => {
      arm.scrollNoBackdrop.byDpr['1'].capturedFrames = 2;
      arm.scrollNoBackdrop.byDpr['1'].expectedFrames = 3;
      arm.scrollNoBackdrop.byDpr['2'].scenarioError = 'Error: renderFrame exploded\n    at harness (x)';
    },
  });
  const res = evaluateM1GlArm(incomplete);
  const sn = res.section.scrollNoBackdrop;
  assert.ok(sn);
  assert.equal(sn.complete, false);
  assert.equal(sn.value, null, 'partial capture never contributes a conservative-max value');
  assert.equal(sn.perDpr['1'].complete, false);
  assert.equal(sn.perDpr['1'].capturedFrames, 2);
  assert.equal(sn.perDpr['1'].expectedFrames, 3);
  assert.equal(sn.perDpr['1'].value, null);
  assert.equal(sn.perDpr['1'].mean, 2, 'frames were captured and stay disclosed for diagnosis');
  assert.equal(sn.perDpr['2'].scenarioError, 'Error: renderFrame exploded', 'only the first error line is disclosed');
  assert.equal(sn.perDpr['2'].complete, false);

  // legacy arm records without completeness fields fail closed too (no silent single-arm pass)
  const legacy = makeGlArmFixture({
    mutate: (arm) => {
      delete arm.scrollNoBackdrop.byDpr['1'].capturedFrames;
      delete arm.scrollNoBackdrop.byDpr['1'].expectedFrames;
      delete arm.scrollNoBackdrop.byDpr['2'].capturedFrames;
      delete arm.scrollNoBackdrop.byDpr['2'].expectedFrames;
    },
  });
  const rLegacy = evaluateM1GlArm(legacy);
  assert.equal(rLegacy.section.scrollNoBackdrop.complete, false);
  assert.equal(rLegacy.section.scrollNoBackdrop.value, null);
  assert.equal(rLegacy.section.scrollNoBackdrop.perDpr['1'].capturedFrames, null);

  // complete capture still yields the conservative max (happy path unchanged)
  const ok = evaluateM1GlArm(makeGlArmFixture());
  assert.equal(ok.section.scrollNoBackdrop.complete, true);
  assert.equal(ok.section.scrollNoBackdrop.value, 2.333333);
});

test('M336-R2 counting getters: throwing counting.source/method/threeExcluded fall back to attestation defaults instead of escaping', () => {
  const hostileCount = makeGlArmFixture({
    mutate: (arm) => {
      arm.counting = {
        get source() { throw new Error('boom-source'); },
        get method() { throw new Error('boom-method'); },
        get threeExcluded() { throw new Error('boom-three'); },
      };
    },
  });
  let res;
  assert.doesNotThrow(() => { res = evaluateM1GlArm(hostileCount); });
  assert.equal(res.section.counting.source, MOUNTIR_GL_COUNTING_ATTESTATION.source);
  assert.equal(res.section.counting.method, MOUNTIR_GL_COUNTING_ATTESTATION.method);
  assert.equal(res.section.counting.threeExcluded, false);
  assert.equal(res.section.battleNoBackdrop, 7, 'draw measurement itself is unaffected');

  // direct adapter-input path hardens the same way
  const harness = createCounterHarness();
  let input;
  assert.doesNotThrow(() => {
    input = buildM1GlArmDprAdapterInput(
      makeDprEvidence(harness, [5, 5, 5]),
      { get source() { throw new Error('boom'); }, threeExcluded: true },
    );
  });
  assert.equal(input.counting.source, MOUNTIR_GL_COUNTING_ATTESTATION.source);
  assert.equal(input.counting.threeExcluded, true);
});

// ---------------------------------------------------------------------------
// Runner wiring (source-level teeth, no browser)
// ---------------------------------------------------------------------------

test('M336 runner wiring: gl-counter-init script is injected on wrapper-ON arm pages, uiPass marks wrap renderFrame, post checks fail closed', () => {
  const src = fs.readFileSync(path.join(AUDIT_DIR, 'tools', 'mountir', 'run-mountir.mjs'), 'utf8');
  assert.ok(src.includes("from '../gl-gate/gl-counter-init.mjs'"));
  assert.ok(src.includes('buildAuditGlCounterInitScript({'));
  assert.ok(src.includes('patchPrototype: false') && src.includes('patchGetContext: false') && src.includes('autoWrapPrototype: false'));
  assert.ok(src.includes('export const GL_COUNTER_INIT_SCRIPT'));
  const initInstalls = src.split('addInitScript(GL_COUNTER_INIT_SCRIPT)').length - 1;
  assert.ok(initInstalls >= 2, `wrapper must be installed on battle ON page and scroll ON page (got ${initInstalls})`);
  assert.ok(src.includes("api.wrapContext(renderer.gl, { mode: 'instance' })"));
  assert.ok(src.includes('api.wrapSelfCheck(renderer.gl)'));
  assert.ok(src.includes("api.beginUiPass('batch')"));
  assert.ok(src.includes('api.endUiPass()'));
  assert.ok(src.includes('api.snapshotCounters()'));
  assert.ok(src.includes('compareWrapperPixels('));
  assert.ok(src.includes('normalizeM1GlArmDprEvidence('));
  assert.ok(src.includes('results.m1GlArm = await runM1GlArm('));
  assert.ok(src.includes('results.m1GlArmError'));
  assert.ok(src.includes("name: 'm1GlArmBattleNoBackdropMeasured'"));
  assert.ok(src.includes("name: 'm1GlArmWrapperSelfCheckAllPass'"));
  assert.ok(src.includes('wrapperOn: false'));
  assert.ok(src.includes('wrapperOn: true'));
  assert.equal(typeof runMountir.GL_COUNTER_INIT_SCRIPT, 'string');
  assert.ok(runMountir.GL_COUNTER_INIT_SCRIPT.includes(AUDIT_GL_GATE_GLOBAL));
  assert.ok(runMountir.GL_COUNTER_INIT_SCRIPT.includes('var PATCH_PROTOTYPE = false;'));
  assert.ok(runMountir.GL_COUNTER_INIT_SCRIPT.includes('var PATCH_GET_CONTEXT = false;'));
  assert.ok(runMountir.GL_COUNTER_INIT_SCRIPT.includes('var AUTO_WRAP_PROTOTYPE = false;'));
  // remote staging subset must carry the new module + its gl-gate imports
  const files = runMountir.computeAuditSubsetFileList();
  for (const rel of [
    'tools/mountir/m1-gl-scroll-arms.mjs',
    'tools/gl-gate/gl-counter-init.mjs',
    'tools/gl-gate/baseline-integration.mjs',
    'tools/gl-gate/m1-evidence-adapter.mjs',
    'tools/gl-gate/gl-gate-evaluator.mjs',
  ]) {
    assert.ok(files.includes(rel), `remote staging subset must include ${rel}`);
  }
});
