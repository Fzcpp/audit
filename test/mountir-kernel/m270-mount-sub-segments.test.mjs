// M270: mount sub-segment instrumentation — field existence, finite/non-negative
// values, hierarchy sanity, and gate-unchanged behaviour (pure Node).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

import { createMountIRPageApi } from '../../prototypes/mountir/mountir.mjs';
import { createFontShaperTextProvider, createSyntheticAdvanceTable } from '../../prototypes/mountir/font-metrics-provider.mjs';
import { createFullSceneBundle, buildDeckCardInstances, buildDeckShellInstances, buildHudInstances } from '../../prototypes/mountir/presets.mjs';
import {
  emptyBridgeLayoutFullSegments,
  timeKernelFullSubSegments,
  estimatePerfNowOverheadMsPerCall,
} from '../../prototypes/mountir/own-kernel-bridge.mjs';
import { emptyControllerMountSegments, estimateControllerPerfNowOverheadMs } from '../../prototypes/mountir/own-kernel-session.mjs';
import {
  ATLAS_GLYPH_COUNT,
  bakeGlyphsIntoAtlas,
  emptyGlyphAtlasBuildSegments,
} from '../../prototypes/mountir/text-atlas.mjs';
import { buildMountirMeasurementBundle, renderMeasurementBundleMarkdown, summarizeMountSubSegments } from '../../tools/mountir/mountir-bundle.mjs';
import { findSystemFontPath, readFontShaperWasm, readOwnKernelWasm } from './helpers.mjs';

function assertFiniteNonNegative(obj, keys, label) {
  for (const k of keys) {
    assert.equal(typeof obj[k], 'number', `${label}.${k} must be a number`);
    assert.ok(Number.isFinite(obj[k]), `${label}.${k} must be finite`);
    assert.ok(obj[k] >= 0, `${label}.${k} must be >= 0 (got ${obj[k]})`);
  }
}

const BRIDGE_KEYS = ['totalMs', 'toLayoutModelMs', 'describeMs', 'mountTreeMs', 'buildModelMs', 'runCanonicalFullMs', 'buildFullRecordsMs', 'writeStyleBufferMs', 'writeBuffersToWasmMs', 'auditStepMs', 'commitMs', 'sessionOtherMs', 'wrapMs', 'cloneMs'];
const CTRL_KEYS = ['totalMs', 'drawPlanMountMs', 'expandComponentListMs', 'bridgeLayoutFullMs', 'mirrorSyncMs', 'poolSyncMs', 'applyKernelDrawListMs', 'poolSyncExcludingApplyMs', 'otherMs'];
const ATLAS_KEYS = ['totalMs', 'canvasInitMs', 'contextInitMs', 'bakeMs', 'measureTextMs', 'fillTextMs', 'getImageDataMs', 'glyphCount'];

test('M270: empty segment factories expose finite non-negative fields', () => {
  assertFiniteNonNegative(emptyBridgeLayoutFullSegments(), BRIDGE_KEYS, 'bridge');
  assertFiniteNonNegative(emptyControllerMountSegments(), CTRL_KEYS, 'controller');
  assertFiniteNonNegative(emptyGlyphAtlasBuildSegments(), ATLAS_KEYS, 'atlas');
  const overhead = estimatePerfNowOverheadMsPerCall();
  assert.ok(typeof overhead === 'number' && Number.isFinite(overhead) && overhead >= 0, `timer overhead estimate finite >= 0 (got ${overhead})`);
  const ctrlOverhead = estimateControllerPerfNowOverheadMs();
  assert.ok(typeof ctrlOverhead === 'number' && Number.isFinite(ctrlOverhead) && ctrlOverhead >= 0, `controller timer overhead estimate finite >= 0 (got ${ctrlOverhead})`);
});

test('M270-R2: both overhead estimators are module-cached (repeat calls run no extra 2000-call loop)', () => {
  // Warm the process-level caches first, then prove repeat calls spend no
  // further 2000-call loops by counting performance.now invocations.
  estimatePerfNowOverheadMsPerCall();
  estimateControllerPerfNowOverheadMs();
  const origNow = performance.now.bind(performance);
  let calls = 0;
  performance.now = () => { calls += 1; return origNow(); };
  try {
    const b1 = estimatePerfNowOverheadMsPerCall();
    const b2 = estimatePerfNowOverheadMsPerCall();
    const c1 = estimateControllerPerfNowOverheadMs();
    const c2 = estimateControllerPerfNowOverheadMs();
    assert.equal(b2, b1, 'bridge overhead cached');
    assert.equal(c2, c1, 'controller overhead cached');
    assert.ok(calls <= 4, `repeat estimator calls must not re-run 2000-call loops (saw ${calls} perfNow calls)`);
  } finally {
    performance.now = origNow;
  }
});

test('M270-R2: buildGlyphAtlas never calls getImageData (bake path must not read pixels back)', () => {
  const src = fs.readFileSync(new URL('../../prototypes/mountir/text-atlas.mjs', import.meta.url), 'utf8');
  // The field assignment stays (fixed 0, documented); the probe CALL must be gone.
  assert.ok(!/\.getImageData\s*\(/.test(src), 'text-atlas.mjs must contain no .getImageData( call');
  assert.ok(src.includes('seg.getImageDataMs = 0'), 'getImageDataMs stays as a fixed-0 documented field');
});

test('M270: bakeGlyphsIntoAtlas timed segments sum within bake total and count glyphs', () => {
  const ctx = {
    font: '', fillStyle: '', textBaseline: '', textAlign: '',
    measureText() { return { width: 12 }; },
    fillText() {},
  };
  const metrics = { advances: new Float64Array(ATLAS_GLYPH_COUNT), bakedSlots: new Uint8Array(ATLAS_GLYPH_COUNT), measureTextCallsAtBuild: 0 };
  const seg = emptyGlyphAtlasBuildSegments();
  const r = bakeGlyphsIntoAtlas(ctx, metrics, [0x41, 0x41, 0x42, 0x20], seg);
  assert.equal(r.measureTextCalls, 3);
  assert.equal(r.bakedSlots.length, 3);
  assertFiniteNonNegative(seg, ATLAS_KEYS, 'atlasSeg');
  assert.equal(seg.glyphCount, 3);
  assert.ok(seg.measureTextMs + seg.fillTextMs <= seg.bakeMs + 1, `measure+fill (${seg.measureTextMs + seg.fillTextMs}) <= bake (${seg.bakeMs}) + jitter`);
  // Backward compat: no segmentsOut still returns the same shape.
  const metrics2 = { advances: new Float64Array(ATLAS_GLYPH_COUNT), bakedSlots: new Uint8Array(ATLAS_GLYPH_COUNT), measureTextCallsAtBuild: 0 };
  const r2 = bakeGlyphsIntoAtlas(ctx, metrics2, [0x43]);
  assert.deepEqual(r2.bakedSlots, [0x43 - 0x20]);
  assert.equal(r2.measureTextCalls, 1);
});

test('M270: timeKernelFullSubSegments wraps, times, restores, and rethrows identically', () => {
  const fake = {
    exports: { audit_step() { return 0; } },
    _buildModelFromDescriptor() { return { ok: true }; },
    _runCanonicalFull() {
      this._buildFullRecords();
      this._writeStyleBuffer();
      this._writeBuffersToWasm();
      return this.exports.audit_step();
    },
    _buildFullRecords() { return [1, 2, 3]; },
    _writeStyleBuffer() { return 42; },
    _writeBuffersToWasm() { return 7; },
  };
  const origBuild = fake._buildFullRecords;
  const origStep = fake.exports.audit_step;
  const origCanonical = fake._runCanonicalFull;
  const { result, segments } = timeKernelFullSubSegments(fake, () => {
    fake._buildModelFromDescriptor();
    return fake._runCanonicalFull();
  });
  assert.equal(result, 0);
  assertFiniteNonNegative(segments, BRIDGE_KEYS, 'wrapped');
  assert.ok(segments.runCanonicalFullMs >= segments.buildFullRecordsMs, 'canonical >= records');
  assert.ok(segments.runCanonicalFullMs >= segments.auditStepMs, 'canonical >= audit_step');
  assert.equal(fake._buildFullRecords, origBuild, 'session method restored');
  assert.equal(fake._runCanonicalFull, origCanonical, 'canonical method restored');
  assert.equal(fake.exports.audit_step, origStep, 'exports.audit_step restored');
  // Error path: segments still finite and session restored.
  assert.throws(() => timeKernelFullSubSegments(fake, () => { throw new Error('boom'); }), /boom/);
  assert.equal(fake._buildFullRecords, origBuild, 'session method restored after throw');
  // Foreign session without internals: still returns result with zeroed segments.
  // M270-R2: runCanonicalFullMs must be exactly 0 when _runCanonicalFull is missing,
  // never the whole fn() wall time.
  const plain = timeKernelFullSubSegments({}, () => 123);
  assert.equal(plain.result, 123);
  assert.equal(plain.segments.runCanonicalFullMs, 0, 'foreign session without _runCanonicalFull must report runCanonicalFullMs = 0');
  assertFiniteNonNegative(plain.segments, BRIDGE_KEYS, 'plain');
  // Foreign session with other methods but no canonical: canonical stays 0 too.
  const noCanon = timeKernelFullSubSegments({ _buildFullRecords() { return []; } }, () => 7);
  assert.equal(noCanon.result, 7);
  assert.equal(noCanon.segments.runCanonicalFullMs, 0, 'missing _runCanonicalFull -> runCanonicalFullMs = 0');
});

test('M270-R2: timeKernelFullSubSegments restores original property shape (no permanent own-property shadowing)', () => {
  // Prototype methods: wrap must not leave own properties on the instance.
  const proto = {
    _buildModelFromDescriptor() { return {}; },
    _runCanonicalFull() { this._buildFullRecords(); },
    _buildFullRecords() { return []; },
    _writeStyleBuffer() {},
    _writeBuffersToWasm() {},
  };
  const inst = Object.create(proto);
  inst.exports = { audit_step() { return 0; } };
  const origStepDesc = Object.getOwnPropertyDescriptor(inst.exports, 'audit_step');
  assert.equal(Object.prototype.hasOwnProperty.call(inst, '_buildFullRecords'), false, 'precondition: method inherited');
  const { segments } = timeKernelFullSubSegments(inst, () => inst._runCanonicalFull());
  assertFiniteNonNegative(segments, BRIDGE_KEYS, 'protoWrapped');
  for (const k of ['_buildModelFromDescriptor', '_runCanonicalFull', '_buildFullRecords', '_writeStyleBuffer', '_writeBuffersToWasm']) {
    assert.equal(Object.prototype.hasOwnProperty.call(inst, k), false, `${k} must not remain an own property after unwrap`);
    assert.equal(inst[k], proto[k], `${k} resolves to prototype original`);
  }
  // audit_step on a writable exports object: restored to the original descriptor value.
  assert.equal(inst.exports.audit_step, origStepDesc.value, 'exports.audit_step restored to original function');

  // Own-property session: unwrap must restore the own descriptor (value + writability).
  const own = {
    exports: { audit_step() { return 0; } },
    _runCanonicalFull() {},
  };
  const origOwnDesc = Object.getOwnPropertyDescriptor(own, '_runCanonicalFull');
  timeKernelFullSubSegments(own, () => own._runCanonicalFull());
  const restored = Object.getOwnPropertyDescriptor(own, '_runCanonicalFull');
  assert.ok(restored, 'own property still present after unwrap');
  assert.equal(restored.value, origOwnDesc.value, 'own method value restored');
  assert.equal(restored.writable, origOwnDesc.writable, 'own method writability preserved');
});

async function makeOwnRustHarness() {
  const sysFont = findSystemFontPath();
  const tp = sysFont
    ? await createFontShaperTextProvider({ fontBytes: fs.readFileSync(sysFont), fontShaperWasmBytes: readFontShaperWasm(), fontSizePx: 24 })
    : createSyntheticAdvanceTable({ fontSizePx: 24, digitAdvance: 12, colonAdvance: 6, defaultAdvance: 11, lineHeightPx: 28 });
  const h = createMountIRPageApi({ kernelMode: 'own-rust', kernelWasmBytes: readOwnKernelWasm(), textProvider: tp });
  await h.ready;
  return h;
}

test('M270: own-rust mountIR exposes nested subSegmentsMs with hierarchy sanity and unchanged syncTotalMs semantics', async () => {
  const h = await makeOwnRustHarness();
  const res = h.mountIR(createFullSceneBundle(), [...buildDeckShellInstances(), ...buildHudInstances({ handCount: 5 })]);
  assert.equal(res.ok, true);
  const mt = res.info.mountTiming;
  assert.ok(mt && typeof mt === 'object', 'mountTiming present');
  for (const k of ['syncTotalMs', 'normalizeMs', 'runtimeAndTemplatePrepMs', 'mountInstancesMs', 'gpuParamUploadMs', 'glyphAtlasBuildMs']) {
    assert.ok(typeof mt[k] === 'number' && Number.isFinite(mt[k]) && mt[k] >= 0, `legacy field ${k} intact (got ${mt[k]})`);
  }
  const sub = mt.subSegmentsMs;
  assert.ok(sub && typeof sub === 'object', 'subSegmentsMs present');
  assert.equal(sub.source, 'mountir.m270-sub-segments');
  assert.equal(sub.timer, 'performance.now()');
  assert.ok(typeof sub.overheadMsPerCall === 'number' && Number.isFinite(sub.overheadMsPerCall) && sub.overheadMsPerCall >= 0, 'overhead disclosed');
  assert.ok(typeof sub.overheadNote === 'string' && sub.overheadNote.includes('outside the mountIR timing window'), 'overhead note discloses boot-time estimation outside the mount window');

  const ctrl = sub.controller;
  assert.ok(ctrl && typeof ctrl === 'object', 'controller segments present');
  assertFiniteNonNegative(ctrl, CTRL_KEYS, 'controller');
  assert.ok(ctrl.bridgeLayoutFullMs >= 0, 'bridge layoutFull segment finite (no wall-clock positivity is assumed on fast hosts)');
  assert.ok(ctrl.totalMs >= ctrl.bridgeLayoutFullMs, 'controller total >= bridge');
  assert.ok(ctrl.poolSyncMs >= ctrl.applyKernelDrawListMs, 'poolSync >= applyKernelDrawList');
  const partsSum = ctrl.drawPlanMountMs + ctrl.expandComponentListMs + ctrl.bridgeLayoutFullMs + ctrl.mirrorSyncMs + ctrl.poolSyncMs + ctrl.otherMs;
  assert.ok(Math.abs(partsSum - ctrl.totalMs) <= 1, `controller parts sum ${partsSum} ~= total ${ctrl.totalMs}`);

  const bridge = ctrl.bridge;
  assert.ok(bridge && typeof bridge === 'object', 'bridge segments nested under controller');
  assertFiniteNonNegative(bridge, BRIDGE_KEYS, 'bridge');
  assert.ok(bridge.mountTreeMs >= 0, 'mountTree segment finite (no wall-clock positivity is assumed on fast hosts)');
  assert.ok(bridge.runCanonicalFullMs >= bridge.buildFullRecordsMs, 'canonical >= records');
  assert.ok(bridge.runCanonicalFullMs >= bridge.auditStepMs, 'canonical >= audit_step');
  assert.ok(bridge.mountTreeMs >= 0 && bridge.totalMs >= bridge.mountTreeMs - 1, 'bridge total covers mountTree');

  const atlas = sub.glyphAtlas;
  assert.ok(atlas && typeof atlas === 'object', 'glyph atlas segments present');
  assertFiniteNonNegative(atlas, ATLAS_KEYS, 'atlas');
  assert.ok(atlas.measureTextMs + atlas.fillTextMs <= atlas.bakeMs + 1, 'atlas measure+fill <= bake + jitter');

  // Gate inputs unchanged: syncTotalMs still the sum of the legacy top-level segments
  // (normalize + prep + mountInstances + gpu + firstFrameSubmit) within rounding, and
  // mountInstancesMs still equals the ownController.mount wall time recorded by the
  // controller total. firstFrameSubmitMs is a measured renderer frame segment, so on a
  // slow host the phase identity needs room beyond pure rounding jitter (mirrors the
  // M252 phase-sum check); the controller-total identity is a pure sub-timer, tighter.
  const legacySum = mt.normalizeMs + mt.runtimeAndTemplatePrepMs + mt.mountInstancesMs + mt.gpuParamUploadMs + mt.firstFrameSubmitMs;
  assert.ok(Math.abs(legacySum - mt.syncTotalMs) <= 5, `legacy sum ${legacySum} ~= syncTotalMs ${mt.syncTotalMs}`);
  assert.ok(Math.abs(ctrl.totalMs - mt.mountInstancesMs) <= 1.5, `controller total ${ctrl.totalMs} ~= mountInstancesMs ${mt.mountInstancesMs}`);
});

test('M270: bundle passes subSegments through and markdown renders them; legacy results without subSegments stay valid', () => {
  assert.equal(summarizeMountSubSegments(null), null);
  assert.equal(summarizeMountSubSegments({}), null);
  const fakeSub = {
    overheadMsPerCall: 0.001,
    controller: { totalMs: 10, drawPlanMountMs: 2, expandComponentListMs: 1, bridgeLayoutFullMs: 5, mirrorSyncMs: 0.5, poolSyncMs: 1.5, applyKernelDrawListMs: 1 },
    bridge: { totalMs: 5, toLayoutModelMs: 1, describeMs: 0.5, mountTreeMs: 3.5, buildModelMs: 1, runCanonicalFullMs: 2.5, buildFullRecordsMs: 0.5, writeStyleBufferMs: 0.5, writeBuffersToWasmMs: 0.5, auditStepMs: 1, sessionOtherMs: 0, commitMs: 0, wrapMs: 0.1, cloneMs: 0 },
    glyphAtlas: { totalMs: 2, canvasInitMs: 0.2, contextInitMs: 0.3, bakeMs: 1.5, measureTextMs: 0.7, fillTextMs: 0.8, getImageDataMs: 0.01, glyphCount: 11 },
  };
  const summary = summarizeMountSubSegments(fakeSub);
  assert.ok(summary.includes('poolSync=1.5ms'), 'summary includes pool sync');
  assert.ok(summary.includes('audit_step=1ms'), 'summary includes audit_step');
  assert.ok(summary.includes('glyphs=11'), 'summary includes glyph count');
  // M270-R2 transparency labels: residuals and the _wrapResult timing must be named,
  // and getImageData must no longer be presented as a live probe.
  assert.ok(summary.includes('sessionOther(residual)'), 'sessionOther labelled residual');
  assert.ok(summary.includes('commit(residual'), 'commit labelled residual with coverage');
  assert.ok(summary.includes('wrap(_wrapResult'), 'wrap labelled _wrapResult');
  assert.ok(summary.includes('getImageDataMs=0.01ms(bake-path-never-reads-pixels'), 'getImageData labelled never-reads-pixels');
  assert.ok(!summary.includes('getImageData(probe)'), 'stale probe label removed');
});

function makeMinimalResults(subSegmentsMs) {
  // Legacy results without bootPrewarm records: buildMountirMeasurementBundle
  // accepts them (measured=false disclosure) as long as mountTiming has no
  // timingStart='mountIR-invocation' marker. Keep this fixture legacy-shaped so
  // the M270 passthrough is tested without forging a full boot-prewarm record.
  const dprEvidence = {};
  const hudBurst = {};
  for (const dpr of ['1', '2']) {
    const d = Number(dpr);
    dprEvidence[dpr] = {
      coldMount: {
        peakFrameMsWindow: 1,
        frameMsSamplesWithFirstFrame: [1],
        rowT: 10,
        wallToSettled: 20,
        coldSyncMs: 15,
        mountTiming: { syncTotalMs: 15, ...(subSegmentsMs ? { subSegmentsMs } : {}) },
        kernelPathEvidence: { ownKernel: { kernelBoxCount: 10, kernelCounters: {} } },
      },
      viewportActual: { devicePixelRatio: d, canvasCssWidth: 390, canvasCssHeight: 844, canvasBackingWidth: 390 * d, canvasBackingHeight: 844 * d },
      gpuInfo: { unmaskedRenderer: 'ANGLE test' },
      kernelModeLive: 'own-rust',
      pageErrors: [],
    };
    hudBurst[dpr] = {
      kernelPathEvidence: { canvasMeasureTextCallsTotalDuringScenario: 0, kernelStepWrappedCallsTotal: 0 },
      batchAmortizedK100: { runs: [{ amortizedPerSlotMs: 0.01 }] },
      burst600TierCountsDelta: { l1: 100, l2: 0, l3: 0, patchSlots: 100, kernelSteps: 0, measureTextCalls: 0, pinnedComponents: 0, circuitOpened: 0, fullTreeScans: 0 },
      ownKernelEvidence: { kernelLoaded: true, totalCallsDuring600Burst: 0, maxPerFrameCallsDelta: 0 },
      pageBoot: { kernelModeLive: 'own-rust', ownRustBoot: { textProviderKind: 'font-shaper-rs' } },
    };
  }
  return {
    browserVersion: '159.0.0.0',
    kernelMode: 'own-rust',
    dprEvidence,
    hudBurst,
    ownRust: { kernelWasm: null, fontShaperWasm: null, font: null, textProviderKind: 'font-shaper-rs' },
    environment: {},
    slot: {},
    generatedAt: '2026-12-25T00:00:00.000Z',
    windowDeclaration: 'test',
  };
}

test('M270: buildMountirMeasurementBundle carries subSegments per DPR without changing frameMs.max gate', () => {
  const fakeSub = {
    source: 'mountir.m270-sub-segments',
    overheadMsPerCall: 0.001,
    controller: { totalMs: 9, drawPlanMountMs: 2, expandComponentListMs: 1, bridgeLayoutFullMs: 5, mirrorSyncMs: 0, poolSyncMs: 1, applyKernelDrawListMs: 0.5, poolSyncExcludingApplyMs: 0.5, otherMs: 0, bridge: null },
    bridge: null,
    glyphAtlas: { totalMs: 1, canvasInitMs: 0, contextInitMs: 0, bakeMs: 1, measureTextMs: 0.5, fillTextMs: 0.5, getImageDataMs: 0, glyphCount: 3 },
  };
  const withSub = buildMountirMeasurementBundle(makeMinimalResults(fakeSub));
  assert.deepEqual(withSub.coldMount.perDpr['1'].subSegments, fakeSub);
  assert.equal(withSub.coldMount.frameMs.max, 15, 'gate max unchanged by sub-segments');
  assert.equal(withSub.coldMount.syncMs, 15);
  // fakeSub.bridge is null in this fixture (top-level bridge absent), so the
  // bundle markdown row carries only controller+atlas lines; the bridge residual
  // labels are asserted via summarizeMountSubSegments above and via the
  // render-report test below (which injects a full bridge segment).
  const md = renderMeasurementBundleMarkdown(withSub);
  assert.ok(md.includes('subSegments (M270)'), 'markdown renders M270 rows');
  assert.ok(md.includes('bake-path-never-reads-pixels'), 'bundle markdown labels getImageData never-reads-pixels');
  assert.ok(!md.includes('getImageData(probe)'), 'bundle markdown has no stale probe label');

  const legacy = buildMountirMeasurementBundle(makeMinimalResults(null));
  assert.equal(legacy.coldMount.perDpr['1'].subSegments, null);
  assert.equal(legacy.coldMount.frameMs.max, 15, 'legacy bundle gate unchanged');
});

// Pre-M270 legacy results have no mount sub-segment instrumentation anywhere:
// cold-mount mountTiming.subSegmentsMs and the HUD infoMountTiming mirror are both absent.
function stripLegacyMountSubSegments(results) {
  const legacy = structuredClone(results);
  for (const dpr of ['1', '2']) {
    delete legacy.dprEvidence[dpr].coldMount.mountTiming.subSegmentsMs;
    delete legacy.hudBurst[dpr].infoMountTiming.subSegmentsMs;
  }
  return legacy;
}

function hasKeyDeep(node, key) {
  if (node === null || typeof node !== 'object') return false;
  if (Object.prototype.hasOwnProperty.call(node, key)) return true;
  return Object.values(node).some((value) => hasKeyDeep(value, key));
}

test('M270-R2: render-report labels residuals/_wrapResult/getImageData honestly and keeps legacy reports byte-stable', async () => {
  const { buildMarkdownReport } = await import('../../tools/mountir/render-report.mjs');
  // buildMarkdownReport requires the full committed report shape; clone it and
  // inject fake M270 sub-segments into both DPR cold mounts.
  const committed = JSON.parse(fs.readFileSync(new URL('../../reports/mountir/mountir-results.json', import.meta.url), 'utf8'));
  const fakeSub = {
    source: 'mountir.m270-sub-segments',
    overheadMsPerCall: 0.001,
    controller: { totalMs: 10, drawPlanMountMs: 2, expandComponentListMs: 1, bridgeLayoutFullMs: 5, mirrorSyncMs: 0.5, poolSyncMs: 1.5, applyKernelDrawListMs: 1 },
    bridge: { totalMs: 5, toLayoutModelMs: 1, describeMs: 0.5, mountTreeMs: 3.5, buildModelMs: 1, runCanonicalFullMs: 2.5, buildFullRecordsMs: 0.5, writeStyleBufferMs: 0.5, writeBuffersToWasmMs: 0.5, auditStepMs: 1, sessionOtherMs: 0, commitMs: 0, wrapMs: 0.1, cloneMs: 0 },
    glyphAtlas: { totalMs: 2, canvasInitMs: 0.2, contextInitMs: 0.3, bakeMs: 1.5, measureTextMs: 0.7, fillTextMs: 0.8, getImageDataMs: 0, glyphCount: 11 },
  };
  const withSub = structuredClone(committed);
  withSub.dprEvidence['1'].coldMount.mountTiming.subSegmentsMs = fakeSub;
  withSub.dprEvidence['2'].coldMount.mountTiming.subSegmentsMs = fakeSub;
  const mdWith = buildMarkdownReport(withSub);
  assert.ok(mdWith.includes('sessionOther(残差)'), 'render-report labels sessionOther residual');
  assert.ok(mdWith.includes('commit(残差'), 'render-report labels commit residual with coverage');
  assert.ok(mdWith.includes('wrap(_wrapResult'), 'render-report labels wrap as _wrapResult:SoA转Map');
  assert.ok(mdWith.includes('getImageDataMs(烘焙路径不回读像素,恒0)=0ms'), 'render-report labels getImageDataMs always-0');
  assert.ok(!mdWith.includes('getImageData探针'), 'render-report dropped stale probe label');
  // Legacy results (no subSegmentsMs) must render byte-identically to the pre-M270
  // shape: the M270 row is omitted entirely. The committed JSON now carries refreshed
  // M270 sub-segments, so strip them explicitly to build the legacy fixture.
  const legacyResults = stripLegacyMountSubSegments(committed);
  assert.equal(hasKeyDeep(legacyResults, 'subSegmentsMs'), false, 'legacy fixture has no subSegmentsMs anywhere');
  const legacyMd = buildMarkdownReport(legacyResults);
  assert.ok(!legacyMd.includes('M270 mount 子分段'), 'legacy report omits the M270 row');

  // Current committed results DO carry subSegmentsMs: render the M270 row from the
  // committed per-DPR segments and match the on-disk report byte-for-byte.
  const sub1 = committed.dprEvidence['1'].coldMount.mountTiming.subSegmentsMs;
  const sub2 = committed.dprEvidence['2'].coldMount.mountTiming.subSegmentsMs;
  assert.ok(sub1 && sub2, 'committed results carry per-DPR M270 sub-segments');
  assert.equal(sub1.bridge, null, 'committed DPR1 sub-segments have no bridge segment');
  assert.equal(sub2.bridge, null, 'committed DPR2 sub-segments have no bridge segment');
  assert.equal(sub1.controller.totalMs, 0, 'committed DPR1 controller totalMs');
  assert.equal(sub2.controller.totalMs, 0, 'committed DPR2 controller totalMs');
  assert.equal(sub1.glyphAtlas.totalMs, 6.7, 'committed DPR1 glyphAtlas totalMs');
  assert.equal(sub2.glyphAtlas.totalMs, 6.5, 'committed DPR2 glyphAtlas totalMs');
  assert.equal(sub1.glyphAtlas.measureTextMs, 4.4, 'committed DPR1 glyphAtlas measureTextMs');
  assert.equal(sub2.glyphAtlas.measureTextMs, 4.2, 'committed DPR2 glyphAtlas measureTextMs');
  const currentMd = buildMarkdownReport(structuredClone(committed));
  const onDiskMd = fs.readFileSync(new URL('../../reports/mountir/MOUNTIR-PROTOTYPE-REPORT.md', import.meta.url), 'utf8').replace(/\r\n?/g, '\n');
  assert.equal(currentMd, onDiskMd, 'committed results render byte-identical to the on-disk report');
  const subCell = (sub) => {
    const ctrl = sub.controller;
    const atlas = sub.glyphAtlas;
    return `ctrl=${ctrl.totalMs}ms[drawPlan=${ctrl.drawPlanMountMs}ms expand=${ctrl.expandComponentListMs}ms bridge=${ctrl.bridgeLayoutFullMs}ms mirror=${ctrl.mirrorSyncMs}ms pool=${ctrl.poolSyncMs}ms(apply=${ctrl.applyKernelDrawListMs}ms)]; bridge=n/a[toLayout=n/a mountTree=n/a(buildModel=n/a canonical=n/a[records=n/a style=n/a write=n/a audit_step=n/a sessionOther(残差)=n/a] commit(残差:_commitModel+_makeResult+其余未计时部分)=n/a) wrap(_wrapResult:SoA转Map)=n/a clone=n/a]; atlas=${atlas.totalMs}ms[canvas=${atlas.canvasInitMs}ms ctx=${atlas.contextInitMs}ms bake=${atlas.bakeMs}ms(measure=${atlas.measureTextMs}ms fill=${atlas.fillTextMs}ms) getImageDataMs(烘焙路径不回读像素,恒0)=${atlas.getImageDataMs}ms]`;
  };
  assert.ok(
    currentMd.includes(`| M270 mount 子分段 \`mountTiming.subSegmentsMs\`（仅计量，不改 syncMs/门值） | ${subCell(sub1)} | ${subCell(sub2)} |`),
    'committed report renders the M270 sub-segment row with committed per-DPR values',
  );
  assert.notEqual(legacyMd, currentMd, 'M270 row is conditional on committed subSegmentsMs');
});

test('M270-R2: prototype mode does not run the overhead loop and mounts with zeroed sub-segments', async () => {
  const origNow = performance.now.bind(performance);
  let calls = 0;
  performance.now = () => { calls += 1; return origNow(); };
  let page;
  try {
    page = createMountIRPageApi({ kernelMode: 'prototype' });
  } finally {
    performance.now = origNow;
  }
  assert.ok(calls < 10, `prototype boot must not run 2000-call overhead loops (saw ${calls} perfNow calls)`);
  await page.ready;
  const res = page.mountIR({ preset: 'hud' }, buildHudInstances({ handCount: 5 }));
  assert.equal(res.ok, true);
  const sub = res.info.mountTiming.subSegmentsMs;
  assert.ok(sub && typeof sub === 'object', 'prototype mount still carries subSegmentsMs');
  assert.equal(sub.overheadMsPerCall, 0, 'prototype mode pays no timer-overhead estimate');
  assertFiniteNonNegative(sub.controller, CTRL_KEYS, 'prototype controller');
  assert.equal(sub.bridge, null, 'prototype mode has no bridge segment');
});

test('M270-R2: mountTiming bridge snapshot is frozen against later getTreeModel cloneMs backfill', async () => {
  const h = await makeOwnRustHarness();
  const res = h.mountIR(createFullSceneBundle(), [...buildDeckShellInstances(), ...buildHudInstances({ handCount: 5 })]);
  assert.equal(res.ok, true);
  const bridgeSeg = res.info.mountTiming.subSegmentsMs.bridge;
  assert.ok(bridgeSeg && typeof bridgeSeg === 'object', 'bridge snapshot present');
  const snapshotBefore = { ...res.info.mountTiming.subSegmentsMs.bridge };
  const ctrl = h.ownKernelController;
  assert.ok(ctrl && ctrl.bridge, 'own controller bridge reachable');
  const treeKey = res.info.kernelPathEvidence.ownKernel.treeKey;
  const model = ctrl.bridge.getTreeModel(treeKey);
  assert.ok(model, 'getTreeModel returned a model');
  // The live bridge result gains cloneMs; the mountTiming snapshot must not move.
  const live = ctrl.bridge._lastResults.get(treeKey);
  assert.ok(live && live.timingSegments, 'live bridge result carries timingSegments');
  assert.deepEqual(res.info.mountTiming.subSegmentsMs.bridge, snapshotBefore, 'mountTiming bridge snapshot untouched by getTreeModel backfill');
  assert.notEqual(res.info.mountTiming.subSegmentsMs.bridge, live.timingSegments, 'snapshot is a copy, not the live object');
  ctrl.dispose();
});

test('M270-R3: mountTiming controller segment is frozen against getTreeModel cloneMs backfill', async () => {
  const h = await makeOwnRustHarness();
  const res = h.mountIR(createFullSceneBundle(), [...buildDeckShellInstances(), ...buildHudInstances({ handCount: 5 })]);
  assert.equal(res.ok, true);
  const sub = res.info.mountTiming.subSegmentsMs;
  assert.ok(sub.controller && typeof sub.controller === 'object', 'controller snapshot present');
  assert.ok(sub.controller.bridge && typeof sub.controller.bridge === 'object', 'controller.bridge snapshot present');
  // The two duplicated bridge copies inside one snapshot must agree immediately.
  assert.deepEqual(sub.controller.bridge, sub.bridge, 'controller.bridge and top-level bridge agree right after mount');
  const bridgeBefore = { ...sub.bridge };
  const ctrlBridgeBefore = { ...sub.controller.bridge };
  const ctrl = h.ownKernelController;
  assert.ok(ctrl && ctrl.bridge, 'own controller bridge reachable');
  const treeKey = res.info.kernelPathEvidence.ownKernel.treeKey;
  const model = ctrl.bridge.getTreeModel(treeKey);
  assert.ok(model, 'getTreeModel returned a model');
  const live = ctrl.bridge._lastResults.get(treeKey);
  assert.ok(live && live.timingSegments, 'live bridge result carries timingSegments');
  // R2 gap: controller.bridge must neither alias the live object nor move when the live
  // cloneMs backfill lands; the controller's own lastMountSegments must stay frozen too.
  assert.notEqual(sub.controller.bridge, live.timingSegments, 'controller.bridge is a snapshot copy, not the live object');
  assert.notEqual(sub.controller.bridge, sub.bridge, 'controller.bridge is its own copy, not the top-level bridge object');
  assert.notEqual(sub.controller, ctrl.lastMountSegments, 'controller snapshot is its own copy, not the live lastMountSegments');
  assert.deepEqual(sub.controller.bridge, ctrlBridgeBefore, 'controller.bridge snapshot untouched by getTreeModel backfill');
  assert.deepEqual(sub.bridge, bridgeBefore, 'top-level bridge snapshot untouched by getTreeModel backfill');
  assert.deepEqual(sub.controller.bridge, sub.bridge, 'the two bridge copies still agree after getTreeModel');
  assert.ok(ctrl.lastMountSegments && typeof ctrl.lastMountSegments === 'object', 'controller lastMountSegments reachable');
  assert.notEqual(ctrl.lastMountSegments.bridge, live.timingSegments, 'controller lastMountSegments.bridge is a source copy, not the live object');
  assert.deepEqual(ctrl.lastMountSegments.bridge, bridgeBefore, 'controller lastMountSegments.bridge untouched by getTreeModel backfill');
  ctrl.dispose();
});

// M270-R3: supplemental-bake regression. The fake-DOM pattern mirrors
// m262-glyph-atlas-subset.test.mjs (installFakeDom) so the first HUD mount bakes the
// 6-glyph subset and the second full-scene mount lazily bakes the 5 missing glyphs.
// The atlas sub-segment of the second mount must report the supplemental bake (never the
// initial buildSegments), and neither mount's snapshot may be mutated by the later mount.
function installFakeDom() {
  const prev = {
    window: globalThis.window,
    document: globalThis.document,
    CanvasRenderingContext2D: globalThis.CanvasRenderingContext2D,
    probe: globalThis.__mountIRMeasureTextProbe,
  };
  class FakeCanvasRenderingContext2D {
    constructor() {
      this.font = '';
      this.fillStyle = '';
      this.textBaseline = '';
      this.textAlign = '';
      this.widthByChar = new Map();
    }
    measureText(ch) {
      return { width: 8 + (String(ch).charCodeAt(0) % 7) };
    }
    fillText() {}
    clearRect() {}
  }
  const ctx2d = new FakeCanvasRenderingContext2D();
  const makeCanvas = () => ({
    width: 0,
    height: 0,
    style: {},
    getContext(kind) { return kind === '2d' ? ctx2d : null; },
  });
  globalThis.CanvasRenderingContext2D = FakeCanvasRenderingContext2D;
  globalThis.window = globalThis;
  globalThis.window.devicePixelRatio = 1;
  globalThis.document = {
    createElement(tag) { return tag === 'canvas' ? makeCanvas() : {}; },
    getElementById() { return null; },
    body: { appendChild() {} },
  };
  delete globalThis.__mountIRMeasureTextProbe;
  const restore = () => {
    if (prev.window === undefined) delete globalThis.window; else globalThis.window = prev.window;
    if (prev.document === undefined) delete globalThis.document; else globalThis.document = prev.document;
    if (prev.CanvasRenderingContext2D === undefined) delete globalThis.CanvasRenderingContext2D; else globalThis.CanvasRenderingContext2D = prev.CanvasRenderingContext2D;
    if (prev.probe === undefined) delete globalThis.__mountIRMeasureTextProbe; else globalThis.__mountIRMeasureTextProbe = prev.probe;
  };
  return { restore, ctx2d, makeCanvas };
}

test('M270-R3: second mount with supplemental bake reports lazy segments and leaves the first snapshot untouched', async () => {
  const dom = installFakeDom();
  try {
    const page = createMountIRPageApi({ kernelMode: 'prototype', headless: true, canvas: dom.makeCanvas() });
    const first = page.mountIR({ preset: 'hud' }, buildHudInstances({ handCount: 5 }));
    assert.equal(first.ok, true);
    const firstAtlas = first.info.mountTiming.subSegmentsMs.glyphAtlas;
    assert.ok(firstAtlas && typeof firstAtlas === 'object', 'first mount atlas segments present');
    assertFiniteNonNegative(firstAtlas, ATLAS_KEYS, 'first atlas');
    // HUD subset is {0,1,2,3,5,:}; the initial bake covers exactly those 6 glyphs.
    assert.equal(firstAtlas.glyphCount, 6, 'first mount reports the initial HUD subset bake');
    const firstAtlasBefore = { ...firstAtlas };
    const firstBuildMs = first.info.mountTiming.glyphAtlasBuildMs;
    assert.ok(Math.abs(firstAtlas.totalMs - firstBuildMs) <= 0.5, `first atlas totalMs ${firstAtlas.totalMs} tracks buildMs ${firstBuildMs}`);

    const fullInstances = [...buildDeckShellInstances(), ...buildDeckCardInstances({ count: 22 }), ...buildHudInstances({ handCount: 5 })];
    const second = page.mountIR(createFullSceneBundle(), fullInstances);
    assert.equal(second.ok, true);
    const secondAtlas = second.info.mountTiming.subSegmentsMs.glyphAtlas;
    assert.ok(secondAtlas && typeof secondAtlas === 'object', 'second mount atlas segments present');
    assertFiniteNonNegative(secondAtlas, ATLAS_KEYS, 'second atlas');
    // Full-scene subset adds {.,/,4,6,8} beyond the HUD bake: only those 5 are baked now.
    assert.equal(second.info.mountTiming.glyphAtlasSupplementalBakeMeasureTextCallsThisMount, 5, 'second mount supplementally bakes 5 new glyphs');
    assert.equal(secondAtlas.glyphCount, 5, 'second mount reports the supplemental bake, not the initial-bake glyph count');
    const secondBuildMs = second.info.mountTiming.glyphAtlasBuildMs;
    assert.ok(Math.abs(secondAtlas.totalMs - secondBuildMs) <= 0.5, `second atlas totalMs ${secondAtlas.totalMs} tracks supplemental buildMs ${secondBuildMs}`);
    assert.ok(secondAtlas.totalMs >= secondAtlas.bakeMs - 0.5, `second atlas totalMs ${secondAtlas.totalMs} covers bakeMs ${secondAtlas.bakeMs}`);
    assert.equal(secondAtlas.canvasInitMs, 0, 'supplemental bake creates no canvas');
    assert.equal(secondAtlas.contextInitMs, 0, 'supplemental bake creates no context');
    // The pivot of the R2 finding: the first mount's snapshot object must not have moved.
    assert.deepEqual(firstAtlas, firstAtlasBefore, 'first mount atlas snapshot untouched by the second mount');
    assert.notEqual(secondAtlas, firstAtlas, 'second mount atlas is its own snapshot object');
    const state = page.glyphAtlasState;
    assert.notEqual(state.buildSegments, firstAtlas, 'shared initial segments object is not the snapshot');
    assert.notEqual(state.lastLazyBakeSegments, secondAtlas, 'shared lazy segments object is not the snapshot');
  } finally {
    dom.restore();
  }
});
