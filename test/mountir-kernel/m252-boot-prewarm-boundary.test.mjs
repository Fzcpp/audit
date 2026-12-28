import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  createMountIRPageApi,
  createEnginePlaceholderDrawPlan,
  createEnginePlaceholderBundle,
  ENGINE_INSTANCE_BUFFER_CAPACITY,
  ENGINE_PLACEHOLDER_BUNDLE_ID,
} from '../../prototypes/mountir/mountir.mjs';
import { createSyntheticAdvanceTable } from '../../prototypes/mountir/font-metrics-provider.mjs';
import {
  createFullSceneBundle,
  buildDeckShellInstances,
  buildDeckCardInstances,
  buildHudInstances,
} from '../../prototypes/mountir/presets.mjs';
import {
  ENGINE_BOOT_PREWARM_ALLOWED,
  ENGINE_BOOT_PREWARM_ALLOWED_IDS,
  ENGINE_BOOT_PREWARM_FORBIDDEN,
  ENGINE_BOOT_PREWARM_FORBIDDEN_IDS,
  BOOT_PREWARM_GATE_POLICY,
  MOUNTIR_BOOT_PREWARM_SCHEMA,
  createBootPrewarmRecord,
  findBootPrewarmBoundaryViolations,
  buildBootPrewarmDisclosure,
  buildResultsBootPrewarmSummary,
  readBootPrewarmRecordFromResults,
} from '../../tools/mountir/boot-prewarm-manifest.mjs';
import {
  buildMountirMeasurementBundle,
  renderMeasurementBundleMarkdown,
} from '../../tools/mountir/mountir-bundle.mjs';
import { buildMarkdownReport } from '../../tools/mountir/render-report.mjs';
import * as runMountir from '../../tools/mountir/run-mountir.mjs';
import { normalizeM1MeasurementBundle } from '../../tools/m1/formal-gate-producer.mjs';
import { validateM1ReportSchema } from '../../tools/m1/formal-gate-schema.mjs';
import { makeGoodReport } from '../m1-gate/helpers.mjs';
import { readOwnKernelWasm } from './helpers.mjs';

const AUDIT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const FIXED_GENERATED_AT = '2026-12-25T12:00:00.000Z';
const GPU_TEXT = 'ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device (Subzero) (0x0000C0DE)), SwiftShader driver)';

function syntheticProvider() {
  return createSyntheticAdvanceTable({ fontSizePx: 24, digitAdvance: 12, colonAdvance: 6, defaultAdvance: 11 });
}

function fullSceneInstances() {
  return [...buildDeckShellInstances(), ...buildDeckCardInstances({ count: 22 }), ...buildHudInstances({ handCount: 5 })];
}

function makeBootRecord({ bootPrewarmMs, kernelMode = 'own-rust', performed, evidence = {} }) {
  return createBootPrewarmRecord({
    kernelMode,
    bootPrewarmMs,
    stageTimingsMs: {
      'module-load': 12.5,
      'module-graph-load': 4.5,
      'font-shaper-open': 18.25,
      'engine-init': 2.5,
      'webgl-context-shader-compile-link': 24.75,
      'wasm-compile-instantiate': 31.5,
    },
    performed: performed || [
      'module-load',
      'wasm-compile',
      'wasm-instantiate',
      'font-shaper-open',
      'webgl-context-shader-compile-link',
      'gl-pipeline-static-resources',
      'engine-init',
    ],
    evidence: {
      kernelMode,
      documentAvailable: true,
      webglPipelineCreated: true,
      mountIRCallCountAtBoot: 0,
      targetMountTreeCallsAtBoot: 0,
      targetUpdateDeltaCallsAtBoot: 0,
      targetAuditStepCallsAtBoot: 0,
      targetAuditStepFullCallsAtBoot: 0,
      targetStyleTextEncodeCallsAtBoot: 0,
      styleTextEncodeProbe: 'own-kernel-session._cacheStats',
      styleTextEncodeCountersAtBoot: { styleRecordEncodes: 0, textBundleEncodes: 0, tagEncodes: 0 },
      targetTemplatesCompiledAtBoot: false,
      targetDrawPlanConstructedAtBoot: false,
      targetInstancePoolAllocatedAtBoot: false,
      enginePlaceholderDrawPlanOnly: true,
      glyphAtlasBuiltAtBoot: false,
      glyphAtlasDeferredToFirstMountIR: true,
      glTargetDataUploadsAtBoot: 0,
      glBufferSubDataCallsAtBoot: 0,
      glTexImage2DFromCanvasCallsAtBoot: 0,
      glBufferDataCallsAtBoot: 1,
      glBufferDataBytesAtBoot: 32,
      glInstanceBufferAllocatedAtBoot: false,
      glInstanceBufferBytesAtBoot: 0,
      glTexImage2DCallsAtBoot: 2,
      glTexImage2DBytesAtBoot: 20,
      glTexImage2DLargeCallsAtBoot: 0,
      glParamTextureAllocatedAtBoot: false,
      wasmKernelCompiledInPageBoot: true,
      wasmCompileInstantiateStageMs: 31.5,
      wasmInstantiateCallsAtBoot: 1,
      wasmInstantiateCallsTotalSeenByProbe: 1,
      kernelBundleAtBootIsEnginePlaceholder: true,
      kernelCountersBeforeFirstMount: { mountTreeCalls: 0, updateDeltaCalls: 0, auditStepCalls: 0, auditStepFullCalls: 0 },
      moduleLoadStageMeasured: true,
      moduleLoadStartSource: 'index-inline-pre-module-script',
      ...evidence,
    },
  });
}

function makeOwnRustResults({ withBootPrewarm = true } = {}) {
  const dprEvidence = {};
  const hudBurst = {};
  for (const dpr of ['1', '2']) {
    const d = Number(dpr);
    const samples = d === 1 ? [4.25, 0.31, 0.28, 0.33] : [6.5, 0.52, 0.47, 0.5];
    const slotSamples = d === 1 ? [0.012, 0.015, 0.011, 0.014] : [0.021, 0.024, 0.02, 0.022];
    dprEvidence[dpr] = {
      dpr: d,
      coldMount: {
        peakFrameMsWindow: Math.max(...samples),
        frameMsSamplesWithFirstFrame: samples,
        rowT: d === 1 ? 31.5 : 44.25,
        wallToSettled: d === 1 ? 210.5 : 290.25,
        coldSyncMs: d === 1 ? 22.4 : 18.75,
        mountTiming: {
          syncTotalMs: d === 1 ? 22.5 : 18.8,
          ...(withBootPrewarm ? { timingStart: 'mountIR-invocation' } : {}),
          bootPrewarmIncludedInSyncMs: false,
        },
        kernelPathEvidence: { ownKernel: { kernelBoxCount: 211, kernelCounters: { mountTreeCalls: 1 } } },
      },
      viewportActual: {
        innerWidth: 390,
        innerHeight: 844,
        devicePixelRatio: d,
        canvasCssWidth: 390,
        canvasCssHeight: 844,
        canvasBackingWidth: 390 * d,
        canvasBackingHeight: 844 * d,
        crossOriginIsolated: false,
      },
      gpuInfo: {
        vendor: 'Google Inc. (Google)',
        renderer: 'WebKit WebGL',
        unmaskedVendor: 'Google Inc. (Google)',
        unmaskedRenderer: GPU_TEXT,
        version: 'WebGL 2.0 (OpenGL ES 3.0 Chromium)',
      },
      kernelModeLive: 'own-rust',
      ownRustBoot: {
        kernelMode: 'own-rust',
        kernelWasmUrl: '/crates/audit-layout-kernel/dist/audit_layout_kernel.wasm',
        fontShaperWasmUrl: '/crates/audit-font-shaper/dist/audit_font_shaper.wasm',
        fontSource: '/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf',
        textProviderKind: 'font-shaper-rs',
      },
      bootPrewarm: withBootPrewarm ? makeBootRecord({ bootPrewarmMs: d === 1 ? 412.5 : 368.25 }) : undefined,
      pageErrors: [],
    };
    if (!withBootPrewarm) delete dprEvidence[dpr].bootPrewarm;
    hudBurst[dpr] = {
      dpr: d,
      iterations: 600,
      kernelPathEvidence: {
        wasmInstantiateCallsTotal: 1,
        wasmInstantiateStreamingCallsTotal: 0,
        kernelStepWrappedCallsTotal: 0,
        canvasMeasureTextCallsTotalDuringScenario: 0,
        runtimeMetricsDelta: { l1: 1200, l2: 0, l3: 0, patchSlots: 1200, kernelSteps: 0, measureTextCalls: 0 },
      },
      batchAmortizedK100: {
        runs: slotSamples.map((v, idx) => ({ repetition: idx, K: 100, totalMs: v * 100, amortizedPerSlotMs: v })),
        amortizedMsStats: { mean: slotSamples.reduce((a, b) => a + b, 0) / slotSamples.length, max: Math.max(...slotSamples) },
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
        totalCallsDuring600Burst: 0,
        maxPerFrameCallsDelta: 0,
        deltaDuringBatchK100: { updateDeltaCalls: 0, auditStepCalls: 0, mountTreeCalls: 0 },
        deltaDuringCalibrationK1000: { updateDeltaCalls: 0, auditStepCalls: 0, mountTreeCalls: 0 },
      },
      pageBoot: {
        kernelModeLive: 'own-rust',
        ownRustBoot: { textProviderKind: 'font-shaper-rs' },
      },
      pageErrors: [],
    };
  }
  const results = {
    schema: 'audit-m35-mountir-results/v2',
    generatedAt: FIXED_GENERATED_AT,
    kernelMode: 'own-rust',
    windowDeclaration: '腾讯云 Linux (audit-tencent) 非独占参考窗实测（远端一次只开 1 个 Chromium，不占用本机 Windows chrome.lock / slots）；非正式达标窗。',
    browserVersion: '140.0.7339.16',
    chromeExecutable: 'playwright-default',
    environment: {
      platform: 'linux',
      release: '6.8.0-45-generic',
      node: 'v22.14.0',
      host: 'VM-0-15-ubuntu',
      remoteLinux: true,
      browserLockWrapper: 'audit-with-browser-lock',
      executionHost: 'audit-tencent',
    },
    slot: { lockScope: 'remote audit-with-browser-lock (flock /tmp/audit-remote-browser.lock); local Windows .team/slots and chrome.lock untouched' },
    ownRust: {
      kernelMode: 'own-rust',
      kernelWasm: { path: 'crates/audit-layout-kernel/dist/audit_layout_kernel.wasm', bytes: 677514, sha256: 'f'.repeat(64) },
      fontShaperWasm: { path: 'crates/audit-font-shaper/dist/audit_font_shaper.wasm', bytes: 120527, sha256: 'e'.repeat(64) },
      font: { path: '/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf', bytes: 759720, sha256: 'd'.repeat(64), source: 'os-system-font (read-only, not committed)' },
      textProviderKind: 'font-shaper-rs',
    },
    dprEvidence,
    hudBurst,
  };
  if (withBootPrewarm) results.bootPrewarm = buildResultsBootPrewarmSummary(results);
  return results;
}

test('M252 manifest boundary: engine-level boot prewarm allowed list and target/component-level forbidden list are disjoint and cover the user decision', () => {
  assert.ok(ENGINE_BOOT_PREWARM_ALLOWED_IDS.includes('module-load'));
  assert.ok(ENGINE_BOOT_PREWARM_ALLOWED_IDS.includes('wasm-compile'));
  assert.ok(ENGINE_BOOT_PREWARM_ALLOWED_IDS.includes('wasm-instantiate'));
  assert.ok(ENGINE_BOOT_PREWARM_ALLOWED_IDS.includes('font-shaper-open'));
  assert.ok(ENGINE_BOOT_PREWARM_ALLOWED_IDS.includes('webgl-context-shader-compile-link'));
  assert.ok(ENGINE_BOOT_PREWARM_ALLOWED_IDS.includes('gl-pipeline-static-resources'));
  assert.ok(ENGINE_BOOT_PREWARM_ALLOWED_IDS.includes('engine-init'));
  assert.equal(ENGINE_BOOT_PREWARM_ALLOWED.every((item) => typeof item.label === 'string' && item.label.length > 0), true);

  for (const id of [
    'template-compile-target-bundle',
    'mount-tree-target-template',
    'audit-step-target-template',
    'style-text-encode-target-template',
    'text-shaping-target-strings',
    'draw-plan-target-template',
    'instance-pool-target-instances',
    'glyph-atlas-rasterize',
    'gl-buffer-upload-target-data',
  ]) {
    assert.ok(ENGINE_BOOT_PREWARM_FORBIDDEN_IDS.includes(id), `forbidden manifest must include ${id}`);
  }
  assert.equal(ENGINE_BOOT_PREWARM_FORBIDDEN.every((item) => typeof item.label === 'string' && item.label.length > 0), true);
  const allowedSet = new Set(ENGINE_BOOT_PREWARM_ALLOWED_IDS);
  assert.equal(ENGINE_BOOT_PREWARM_FORBIDDEN_IDS.some((id) => allowedSet.has(id)), false, 'allowed/forbidden must be disjoint');

  // Gate policy: boot prewarm excluded from the 20ms gate; clock starts at mountIR; conservative frameMs rule.
  assert.equal(BOOT_PREWARM_GATE_POLICY.includedIn20msGate, false);
  assert.equal(BOOT_PREWARM_GATE_POLICY.countedInColdMountSyncMs, false);
  assert.equal(BOOT_PREWARM_GATE_POLICY.coldMountGateTimingStart, 'mountIR-invocation');
  assert.match(BOOT_PREWARM_GATE_POLICY.coldMountFrameMsRule, /max\(raw rAF frameMs samples/);
  assert.match(BOOT_PREWARM_GATE_POLICY.note, /NOT counted toward the M1 cold-mount <=20ms gate/);

  const good = makeBootRecord({ bootPrewarmMs: 123.5 });
  assert.equal(good.schema, MOUNTIR_BOOT_PREWARM_SCHEMA);
  assert.equal(good.includedIn20msGate, false);
  assert.deepEqual(good.boundaryViolations, []);
  assert.deepEqual(good.allowed, [...ENGINE_BOOT_PREWARM_ALLOWED_IDS]);
  assert.deepEqual(good.forbidden, [...ENGINE_BOOT_PREWARM_FORBIDDEN_IDS]);
  assert.deepEqual(good.forbiddenPerformed, []);

  // Negative controls: any component-level/target prewarm at boot is a boundary violation.
  assert.ok(findBootPrewarmBoundaryViolations(makeBootRecord({ bootPrewarmMs: 10, evidence: { targetMountTreeCallsAtBoot: 1 } })).some((v) => /mountTree/.test(v)));
  assert.ok(findBootPrewarmBoundaryViolations(makeBootRecord({ bootPrewarmMs: 10, evidence: { targetAuditStepCallsAtBoot: 2 } })).some((v) => /audit_step/.test(v)));
  assert.ok(findBootPrewarmBoundaryViolations(makeBootRecord({ bootPrewarmMs: 10, evidence: { targetStyleTextEncodeCallsAtBoot: 1 } })).some((v) => /style\/text/.test(v)));
  assert.ok(findBootPrewarmBoundaryViolations(makeBootRecord({ bootPrewarmMs: 10, evidence: { targetTemplatesCompiledAtBoot: true } })).some((v) => /template bundle/.test(v)));
  assert.ok(findBootPrewarmBoundaryViolations(makeBootRecord({ bootPrewarmMs: 10, evidence: { targetDrawPlanConstructedAtBoot: true } })).some((v) => /MountDrawPlan/.test(v)));
  assert.ok(findBootPrewarmBoundaryViolations(makeBootRecord({ bootPrewarmMs: 10, evidence: { targetInstancePoolAllocatedAtBoot: true } })).some((v) => /instance pool/.test(v)));
  assert.ok(findBootPrewarmBoundaryViolations(makeBootRecord({ bootPrewarmMs: 10, evidence: { glyphAtlasBuiltAtBoot: true } })).some((v) => /glyph atlas/.test(v)));
  assert.ok(findBootPrewarmBoundaryViolations(makeBootRecord({ bootPrewarmMs: 10, evidence: { glTargetDataUploadsAtBoot: 3 } })).some((v) => /GL buffers/.test(v)));
  assert.ok(findBootPrewarmBoundaryViolations(makeBootRecord({ bootPrewarmMs: 10, evidence: { kernelCountersBeforeFirstMount: { mountTreeCalls: 1 } } })).some((v) => /kernel counter mountTreeCalls/.test(v)));
  assert.ok(findBootPrewarmBoundaryViolations(makeBootRecord({ bootPrewarmMs: 10, performed: ['glyph-atlas-rasterize'] })).some((v) => /non-engine-level/.test(v)));
});

test('M252 own-rust page boot prewarm: engine resources only (wasm compile/instantiate), zero target template/component work before mountIR', async () => {
  const tBefore = performance.now();
  const page = createMountIRPageApi({
    kernelMode: 'own-rust',
    kernelWasmBytes: readOwnKernelWasm(),
    textProvider: syntheticProvider(),
  });
  assert.equal(page.bootPrewarm, null, 'async engine wasm boot record must not finalize before ready');
  await page.ready;
  const afterReadyWallMs = performance.now() - tBefore;
  const bp = page.bootPrewarm;
  assert.ok(bp, 'boot prewarm record must exist after ready');
  assert.equal(bp.schema, MOUNTIR_BOOT_PREWARM_SCHEMA);
  assert.equal(bp.kernelMode, 'own-rust');
  assert.equal(bp.stage, 'engine-level-boot-prewarm');
  assert.equal(typeof bp.bootPrewarmMs, 'number');
  assert.ok(bp.bootPrewarmMs >= 0 && bp.bootPrewarmMs <= afterReadyWallMs + 1, `bootPrewarmMs=${bp.bootPrewarmMs} bounded by wall ${afterReadyWallMs}`);
  assert.equal(bp.includedIn20msGate, false);
  assert.equal(bp.gate.includedIn20msGate, false);
  assert.equal(bp.completedBeforeFirstMountIR, true);
  assert.deepEqual(bp.boundaryViolations, []);
  assert.deepEqual(bp.allowed, [...ENGINE_BOOT_PREWARM_ALLOWED_IDS]);
  assert.deepEqual(bp.forbidden, [...ENGINE_BOOT_PREWARM_FORBIDDEN_IDS]);

  // Allowed engine-level prewarm happened at boot: kernel wasm compile/instantiate + engine init.
  // Node API call has no module-load stage, so module-load must not be claimed in performed.
  assert.equal(bp.performed.includes('module-load'), false);
  assert.equal(bp.evidence.moduleLoadStageMeasured, false);
  assert.equal(bp.evidence.moduleLoadStartSource, 'not-measured');
  assert.ok(bp.performed.includes('wasm-compile'));
  assert.ok(bp.performed.includes('wasm-instantiate'));
  assert.ok(bp.performed.includes('engine-init'));
  assert.equal(bp.performed.some((id) => ENGINE_BOOT_PREWARM_FORBIDDEN_IDS.includes(id)), false);
  assert.equal(typeof bp.stageTimingsMs['wasm-compile-instantiate'], 'number');
  assert.ok(bp.stageTimingsMs['wasm-compile-instantiate'] > 0);

  // Zero target/component-level prewarm evidence at boot.
  const ev = bp.evidence;
  assert.equal(ev.mountIRCallCountAtBoot, 0);
  assert.equal(ev.targetMountTreeCallsAtBoot, 0);
  assert.equal(ev.targetUpdateDeltaCallsAtBoot, 0);
  assert.equal(ev.targetAuditStepCallsAtBoot, 0);
  assert.equal(ev.targetAuditStepFullCallsAtBoot, 0);
  assert.equal(ev.targetStyleTextEncodeCallsAtBoot, 0);
  assert.equal(ev.styleTextEncodeProbe, 'own-kernel-session._cacheStats');
  assert.deepEqual(ev.styleTextEncodeCountersAtBoot, { styleRecordEncodes: 0, textBundleEncodes: 0, tagEncodes: 0 });
  assert.equal(ev.targetTemplatesCompiledAtBoot, false);
  assert.equal(ev.targetDrawPlanConstructedAtBoot, false);
  assert.equal(ev.targetInstancePoolAllocatedAtBoot, false);
  assert.equal(ev.glyphAtlasBuiltAtBoot, false);
  assert.equal(ev.glTargetDataUploadsAtBoot, 0);
  assert.equal(ev.glBufferDataCallsAtBoot, 0);
  assert.equal(ev.glBufferDataBytesAtBoot, 0);
  assert.equal(ev.glInstanceBufferAllocatedAtBoot, false);
  assert.equal(ev.glInstanceBufferBytesAtBoot, 0);
  assert.equal(ev.glTexImage2DLargeCallsAtBoot, 0);
  assert.equal(ev.wasmKernelCompiledInPageBoot, true);
  assert.ok(ev.kernelCountersBeforeFirstMount, 'own-rust boot captures kernel counters before first mount');
  for (const key of ['mountTreeCalls', 'updateDeltaCalls', 'auditStepCalls', 'auditStepFullCalls', 'auditStepDeltaCalls']) {
    assert.equal(ev.kernelCountersBeforeFirstMount[key], 0, `kernel counter ${key} must be 0 before first mount`);
  }
  const liveCounters = page.getKernelCounters();
  for (const key of ['mountTreeCalls', 'updateDeltaCalls', 'auditStepCalls', 'auditStepFullCalls']) {
    assert.equal(liveCounters[key], 0, `live kernel counter ${key} must be 0 before first mountIR`);
  }
  assert.equal(page.state.mountCallCount, 0);
  assert.equal(page.state.current, null);
  assert.equal(page.drawPlan, null);
  assert.equal(page.state.drawPlan, null);
  assert.equal(page.runtime, null);

  // Glyph atlas is forbidden at boot and not built in Node/headless (pure fallback metrics kept).
  assert.equal(page.glyphAtlasState.built, false);
  assert.equal(page.glyphAtlasState.builtAt, null);
  assert.ok(page.glyphAtlasState.metrics, 'fallback glyph metrics remain available for headless layout math');
});

test('M252 own-rust mountIR: timing starts at mountIR invocation with cold template state; target mountTree/audit_step happen inside timed mount, boot prewarm excluded', async () => {
  const page = createMountIRPageApi({
    kernelMode: 'own-rust',
    kernelWasmBytes: readOwnKernelWasm(),
    textProvider: syntheticProvider(),
  });
  await page.ready;
  const bp = page.bootPrewarm;
  const tWall0 = performance.now();
  const res = page.mountIR(createFullSceneBundle(), fullSceneInstances());
  const tWall1 = performance.now();
  const mt = res.info.mountTiming;

  // Timing start metadata + timing covers normalize -> first frame (sum of phases == syncTotalMs).
  assert.equal(mt.timingStart, 'mountIR-invocation');
  assert.match(mt.coldTemplateState, /fresh-normalizeBundle-inside-mountIR/);
  assert.ok(mt.normalizeMs > 0, 'target template bundle compiled inside mountIR (cold template state)');
  assert.ok(mt.runtimeAndTemplatePrepMs > 0);
  assert.ok(mt.mountInstancesMs > 0);
  assert.ok(mt.syncTotalMs > 0);
  assert.ok(mt.syncTotalMs <= (tWall1 - tWall0) + 0.5, `syncTotalMs=${mt.syncTotalMs} must sit inside mountIR wall ${tWall1 - tWall0}`);
  const phaseSum = mt.normalizeMs + mt.runtimeAndTemplatePrepMs + mt.mountInstancesMs + mt.gpuParamUploadMs + mt.firstFrameSubmitMs;
  assert.ok(Math.abs(phaseSum - mt.syncTotalMs) <= 0.05, `phase sum ${phaseSum} must equal syncTotalMs ${mt.syncTotalMs} (timing starts at mountIR t0)`);

  // Boot prewarm is reported separately and flagged as not included in syncMs.
  assert.equal(mt.bootPrewarmMs, bp.bootPrewarmMs);
  assert.equal(mt.bootPrewarmIncludedInSyncMs, false);
  assert.equal(res.info.mountTiming.glyphAtlasBuiltThisMount, false, 'Node/headless has no canvas glyph atlas');

  // Target kernel work happened during mountIR (not at boot): mountTree=1, audit_step(FULL)=1.
  const own = res.info.kernelPathEvidence.ownKernel;
  assert.ok(own.kernelCounters.mountTreeCalls >= 1);
  assert.ok(own.kernelCounters.auditStepCalls >= 1);
  assert.ok(own.kernelCounters.auditStepFullCalls >= 1);
  assert.equal(res.info.kernelPathEvidence.wasmInstantiateCallsDuringMountIR, 0, 'engine wasm instantiate happened at boot, not inside mountIR');
  assert.equal(res.info.kernelPathEvidence.ownKernel.kernelBoxCount > 100, true);

  // Second mount compiles a fresh target bundle again (no boot/template cache).
  const res2 = page.mountIR(createFullSceneBundle(), fullSceneInstances());
  assert.ok(res2.info.mountTiming.normalizeMs > 0);
  assert.ok(res2.info.mountTiming.syncTotalMs > 0);
});

test('M252 boot prewarm window is not added into syncMs: inflated bootPrewarmMs leaves cold mount syncMs independent', async () => {
  const fakeBootStart = performance.now() - 500;
  const page = createMountIRPageApi({
    kernelMode: 'own-rust',
    kernelWasmBytes: readOwnKernelWasm(),
    textProvider: syntheticProvider(),
    bootPrewarmStartedAt: fakeBootStart,
  });
  await page.ready;
  const bp = page.bootPrewarm;
  assert.ok(bp.bootPrewarmMs >= 500, `bootPrewarmMs=${bp.bootPrewarmMs} must include the 500ms early start`);
  // syncTotalMs is mountIR's internally measured wall time (performance.now), so one mount can be
  // inflated by an OS preemption pause under full parallel test load. Sample several fresh cold
  // mounts (each compiles a fresh target bundle, no boot/template cache) and take the minimum:
  // absorbing the 500ms boot prewarm window would put every sample >= 500ms, so the <250ms
  // threshold keeps its teeth while contention pauses on an individual sample cannot flake it.
  const syncSamples = [];
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const res = page.mountIR(createFullSceneBundle(), fullSceneInstances());
    const mt = res.info.mountTiming;
    assert.equal(mt.bootPrewarmMs, bp.bootPrewarmMs);
    assert.equal(mt.bootPrewarmIncludedInSyncMs, false);
    assert.ok(mt.syncTotalMs > 0, `attempt ${attempt}: syncTotalMs=${mt.syncTotalMs} must be positive`);
    syncSamples.push(mt.syncTotalMs);
  }
  const bestSyncTotalMs = Math.min(...syncSamples);
  assert.ok(bestSyncTotalMs < 250, `best-of-5 syncTotalMs=${bestSyncTotalMs} (samples=[${syncSamples.join(', ')}]) must not absorb the 500ms boot prewarm window`);
  assert.ok(Array.isArray(bp.boundaryViolations) && bp.boundaryViolations.length === 0);
});

test('M252 engine placeholder plan/bundle: no target bundle compile, no target instance pool, no segments/GL uploads; source boots engine-level only', () => {
  const plan = createEnginePlaceholderDrawPlan();
  assert.equal(plan.enginePlaceholder, true);
  assert.equal(plan.targetBundleCompiled, false);
  assert.equal(plan.bundleId, ENGINE_PLACEHOLDER_BUNDLE_ID);
  assert.equal(plan.pool.capacity, 0, 'placeholder carries no target instance pool capacity (GPU buffer allocated in mountIR)');
  assert.equal(plan.pool.slotCount, 0);
  assert.equal(plan.pool.slotF32, null, 'placeholder must not allocate the 16384x52 (3.25MiB) target instance pool');
  assert.equal(ENGINE_INSTANCE_BUFFER_CAPACITY, 16384);
  assert.deepEqual(plan.getDrawSegments(), []);
  assert.deepEqual(plan.flushUploads(), []);
  assert.deepEqual(plan.components, []);
  assert.equal(plan.handlesByKey.size, 0);

  const bundle = createEnginePlaceholderBundle();
  assert.deepEqual(bundle.order, []);
  assert.deepEqual(Object.keys(bundle.templates), []);
  assert.deepEqual(bundle.paramRows.rows, []);

  const src = fs.readFileSync(path.join(AUDIT_DIR, 'prototypes', 'mountir', 'mountir.mjs'), 'utf8');
  assert.equal(src.includes('normalizeBundle(createFullSceneBundle())'), false, 'boot must not compile the target full-scene bundle');
  assert.equal((src.match(/new MountDrawPlan\(/g) || []).length, 1, 'only the timed mountIR call constructs a target MountDrawPlan');
  assert.equal((src.match(/buildGlyphAtlas\s*\(/g) || []).length, 1, 'exactly one glyph-atlas bake call site exists (M262 subset bake inside mountIR); a zero-arg full-charset buildGlyphAtlas() would fail this count');
  assert.ok(src.includes('bakeGlyphsIntoAtlas('), 'incremental glyph bake exists only on the lazy mount/update path (M262)');
  assert.ok(src.includes('createEnginePlaceholderDrawPlan()'), 'boot renderer uses the inert engine placeholder plan');
  assert.ok(src.includes('const glyphAtlasThisMount = ensureGlyphAtlasForMount(bundle, instancesData);'), 'glyph atlas is built inside mountIR');
  assert.ok(src.includes("glyphCanvas: null"), 'boot creates a blank glyph texture; atlas content is uploaded during first mountIR');
  assert.ok(src.includes('createBootPrewarmRecord'), 'boot prewarm record is built via the shared manifest (carries gate disclosure)');
  assert.ok(src.includes('bootPrewarmIncludedInSyncMs: false'));

  // Static timing-start check: tTrigger immediately before the real mountIR invocation.
  assert.match(src, /const tTrigger = performance\.now\(\);\n\s*const mountRes = mountIR\(fullBundle, instances/, 'cold mount timing must start at the mountIR call');
  assert.match(src, /coldSyncMs: round6\(tAfterMountSync - tTrigger\)/);
  assert.match(src, /coldSyncMsDefinition: '[^']*immediately before window\.mountIR\(fullBundle, instances\)/);
  assert.match(src, /bootPrewarmIncludedInSyncMs: false/);
});

test('M252 prototype branch stays compatible: boot prewarm record exists with engine-only performed list; mountIR still works', () => {
  const page = createMountIRPageApi({ kernelMode: 'prototype' });
  const bp = page.bootPrewarm;
  assert.ok(bp, 'prototype boot prewarm record must finalize synchronously');
  assert.equal(bp.kernelMode, 'prototype');
  assert.equal(bp.includedIn20msGate, false);
  assert.deepEqual(bp.boundaryViolations, []);
  assert.deepEqual(bp.performed, ['engine-init']);
  assert.equal(bp.evidence.moduleLoadStageMeasured, false);
  assert.equal(bp.performed.some((id) => ENGINE_BOOT_PREWARM_FORBIDDEN_IDS.includes(id)), false);
  assert.equal(bp.evidence.targetTemplatesCompiledAtBoot, false);
  assert.equal(bp.evidence.targetDrawPlanConstructedAtBoot, false);
  assert.equal(bp.evidence.glyphAtlasBuiltAtBoot, false);
  assert.equal(bp.evidence.mountIRCallCountAtBoot, 0);
  assert.equal(page.state.mountCallCount, 0);

  const res = page.mountIR({ preset: 'hud' }, buildHudInstances({ handCount: 5 }));
  assert.equal(res.ok, true);
  assert.equal(res.info.kernelPathEvidence.ownKernel, null);
  assert.equal(res.info.mountTiming.timingStart, 'mountIR-invocation');
  assert.equal(res.info.mountTiming.bootPrewarmMs, bp.bootPrewarmMs);
  assert.equal(res.info.mountTiming.bootPrewarmIncludedInSyncMs, false);
  assert.equal(page.state.mountCallCount, 1);
});

test('M252 runColdMountScenario timing/direct disclosure: coldSyncMs uses tTrigger before mountIR, cold template state, bootPrewarm excluded', async () => {
  const prevWindow = globalThis.window;
  const prevRaf = globalThis.requestAnimationFrame;
  globalThis.window = { devicePixelRatio: 1 };
  let rafQueue = [];
  globalThis.requestAnimationFrame = (cb) => { rafQueue.push(cb); return rafQueue.length; };
  const flushRaf = () => {
    const q = rafQueue;
    rafQueue = [];
    for (const cb of q) cb(performance.now());
  };
  try {
    const page = createMountIRPageApi({
      kernelMode: 'own-rust',
      kernelWasmBytes: readOwnKernelWasm(),
      textProvider: syntheticProvider(),
    });
    await page.ready;
    const pending = page.runColdMountScenario({ rafWindowFrames: 4 });
    for (let i = 0; i < 80; i += 1) {
      await Promise.resolve();
      flushRaf();
      if (rafQueue.length === 0 && i > 10) break;
    }
    const res = await pending;
    assert.equal(res.scenario, 'm1-cold-mount-prototype');
    assert.equal(res.templateState, 'cold-fresh');
    assert.match(res.coldTemplateStateDefinition, /compiled inside this mountIR call/);
    assert.equal(res.bootPrewarmIncludedInSyncMs, false);
    assert.ok(res.bootPrewarm, 'scenario carries the finalized boot prewarm record');
    assert.equal(res.bootPrewarm.includedIn20msGate, false);
    assert.equal(res.mountTiming.bootPrewarmMs, res.bootPrewarm.bootPrewarmMs);
    assert.ok(res.bootPrewarm.bootPrewarmMs >= 0);
    assert.ok(res.coldSyncMs > 0);
    assert.ok(res.mountTiming.syncTotalMs > 0);
    assert.ok(res.coldSyncMs >= res.mountTiming.syncTotalMs, 'coldSyncMs wraps the whole mountIR call including tail accounting');
    assert.ok(res.mountTiming.syncTotalMs <= res.coldSyncMs + 1e-6);
    assert.match(res.coldSyncMsDefinition, /tTrigger/);
    assert.match(res.coldSyncMsDefinition, /excludes engine-level boot prewarm/);
    assert.match(res.rowTDefinition, /tTrigger before mountIR/);
  } finally {
    if (prevWindow === undefined) delete globalThis.window; else globalThis.window = prevWindow;
    if (prevRaf === undefined) delete globalThis.requestAnimationFrame; else globalThis.requestAnimationFrame = prevRaf;
  }
});

test('M252 bundle disclosure: bootPrewarm allowed/forbidden manifest + includedIn20msGate=false + conservative coldMount.frameMs.max untouched', () => {
  const results = makeOwnRustResults({ withBootPrewarm: true });
  const bundle = buildMountirMeasurementBundle(results);
  const bp = bundle.disclosure.bootPrewarm;
  assert.ok(bp, 'disclosure.bootPrewarm must exist');
  assert.equal(bp.includedIn20msGate, false);
  assert.equal(bp.excludedFrom20msGate, true);
  assert.equal(bp.countedInColdMountSyncMs, false);
  assert.equal(bp.countedInColdMountFrameMs, false);
  assert.equal(bp.coldMountGateTimingStart, 'mountIR-invocation');
  assert.match(bp.coldMountFrameMsRule, /max\(raw rAF frameMs samples/);
  assert.equal(bp.coldMountFrameMsStillConservativeMax, true);
  assert.equal(bp.measured, true);
  assert.equal(bp.bootPrewarmMs, 412.5);
  assert.deepEqual(bp.bootPrewarmMsPerDpr, { 1: 412.5, 2: 368.25 });
  assert.deepEqual(bp.allowed, [...ENGINE_BOOT_PREWARM_ALLOWED_IDS]);
  assert.deepEqual(bp.forbidden, [...ENGINE_BOOT_PREWARM_FORBIDDEN_IDS]);
  assert.deepEqual(bp.performed, [...ENGINE_BOOT_PREWARM_ALLOWED_IDS]);
  assert.deepEqual(bp.forbiddenPerformed, []);
  assert.equal(bp.perDpr['1'].bootPrewarmMs, 412.5);
  assert.equal(bp.perDpr['2'].bootPrewarmMs, 368.25);
  assert.equal(bp.perDpr['1'].evidence.targetMountTreeCallsAtBoot, 0);
  assert.equal(bp.perDpr['1'].evidence.glyphAtlasBuiltAtBoot, false);
  assert.equal(bp.gate.includedIn20msGate, false);

  // Boot prewarm never leaks into the 20ms gate: huge bootPrewarmMs does not change conservative frameMs.max.
  assert.equal(bundle.coldMount.frameMs.max, 22.4);
  assert.equal(bundle.coldMount.frameMs.rawRenderOnlyMax, 6.5);
  assert.equal(bundle.coldMount.syncMs, 22.4);
  assert.equal(bundle.coldMount.perDpr['1'].bootPrewarmMs, 412.5);
  assert.equal(bundle.coldMount.perDpr['2'].bootPrewarmMs, 368.25);
  assert.match(bundle.coldMount.definitions.bootPrewarm, /NOT counted toward the 20ms cold-mount gate/);
  assert.match(bundle.coldMount.definitions.bootPrewarm, /disclosed separately as disclosure\.bootPrewarm\.bootPrewarmMs/);
  assert.ok(bundle.evidenceLayers.measured.some((line) => /engine-level boot prewarm/.test(line) && /不计入 20ms 冷挂载门/.test(line)));
  assert.ok(bundle.evidenceLayers.estimatedOrInference.some((line) => /bootPrewarmMs/.test(line)));

  const md = renderMeasurementBundleMarkdown(bundle);
  assert.ok(md.includes('引擎级 boot prewarm 披露（单列，不计入 20ms 冷挂载门）'));
  assert.ok(md.includes('includedIn20msGate=false'));
  assert.ok(md.includes('bootPrewarmMs=412.5 ms'));
  assert.ok(md.includes('glyph-atlas-rasterize'));
  assert.ok(md.includes('mount-tree-target-template'));

  // M219/M237 schema compatibility: extra disclosure key is accepted by producer identity + report schema.
  const norm = normalizeM1MeasurementBundle(bundle);
  assert.equal(norm.identityOk, true);
  assert.equal(norm.errors.some((e) => e.code === 'forbidden-exemption-field'), false);
  assert.equal(norm.errors.some((e) => e.code === 'bundle-schema-unsupported'), false);
  const report = makeGoodReport();
  report.disclosure.bootPrewarm = structuredClone(bp);
  const schema = validateM1ReportSchema(report);
  assert.equal(schema.ok, true, `disclosure.bootPrewarm must satisfy M237 schema: ${JSON.stringify(schema.errors)}`);
});

// Pre-M252 legacy results carry no boot prewarm record in any slot that
// readBootPrewarmRecordFromResults inspects (dprEvidence/coldMount/ownRustBoot/pageBoot
// and the top-level results.bootPrewarm summary). Strip exactly those fields from a clone.
function stripLegacyBootPrewarmFields(results) {
  const legacy = structuredClone(results);
  delete legacy.bootPrewarm;
  for (const dpr of ['1', '2']) {
    const ev = legacy.dprEvidence[dpr];
    delete ev.bootPrewarm;
    if (ev.coldMount && typeof ev.coldMount === 'object') delete ev.coldMount.bootPrewarm;
    if (ev.ownRustBoot && typeof ev.ownRustBoot === 'object') delete ev.ownRustBoot.bootPrewarm;
    if (ev.pageBoot && typeof ev.pageBoot === 'object') delete ev.pageBoot.bootPrewarm;
  }
  return legacy;
}

test('M252 bundle legacy compatibility: results without bootPrewarm still build with policy-only disclosure (measured=false, no fabricated ms)', () => {
  const results = makeOwnRustResults({ withBootPrewarm: false });
  assert.equal(results.bootPrewarm, undefined);
  const bundle = buildMountirMeasurementBundle(results);
  const bp = bundle.disclosure.bootPrewarm;
  assert.ok(bp, 'legacy bundle still carries boot prewarm policy disclosure');
  assert.equal(bp.measured, false);
  assert.equal(bp.bootPrewarmMs, null);
  assert.deepEqual(bp.bootPrewarmMsPerDpr, { 1: null, 2: null });
  assert.equal(bp.includedIn20msGate, false);
  assert.deepEqual(bp.allowed, [...ENGINE_BOOT_PREWARM_ALLOWED_IDS]);
  assert.deepEqual(bp.forbidden, [...ENGINE_BOOT_PREWARM_FORBIDDEN_IDS]);
  assert.equal(bundle.coldMount.frameMs.max, 22.4, 'conservative cold-mount value unchanged for legacy results');
  assert.equal(bundle.coldMount.perDpr['1'].bootPrewarmMs, null);
  assert.ok(bundle.evidenceLayers.unverified.some((line) => /未记录 engine-level boot prewarm/.test(line)));
  const md = renderMeasurementBundleMarkdown(bundle);
  assert.ok(md.includes('measured=false'));
  assert.ok(md.includes('n/a（旧结果未记录）'));

  // Legacy committed M35 results (no boot prewarm) render byte-identical (no new boot lines injected).
  // The committed JSON now carries refreshed M252 bootPrewarm records, so build an explicit
  // pre-M252 legacy fixture by stripping those fields instead of assuming they are absent.
  const committed = JSON.parse(fs.readFileSync(path.join(AUDIT_DIR, 'reports', 'mountir', 'mountir-results.json'), 'utf8'));
  const legacyResults = stripLegacyBootPrewarmFields(committed);
  assert.equal(legacyResults.bootPrewarm, undefined, 'legacy fixture has no top-level bootPrewarm summary');
  for (const dpr of ['1', '2']) {
    assert.equal(legacyResults.dprEvidence[dpr].bootPrewarm, undefined, `legacy fixture has no DPR${dpr} bootPrewarm record`);
    assert.equal(legacyResults.dprEvidence[dpr].coldMount.bootPrewarm, undefined, `legacy fixture has no DPR${dpr} coldMount.bootPrewarm record`);
  }
  assert.equal(readBootPrewarmRecordFromResults(legacyResults, '1'), null);
  assert.equal(readBootPrewarmRecordFromResults(legacyResults, '2'), null);
  const legacyMd = buildMarkdownReport(legacyResults);
  assert.equal(legacyMd.includes('引擎级 boot prewarm'), false, 'legacy report must not gain fabricated boot prewarm rows');

  // Current committed results DO carry bootPrewarm records: the renderer must disclose them
  // with the committed values and render byte-identical to the on-disk report.
  const committedBoot1 = readBootPrewarmRecordFromResults(committed, '1');
  const committedBoot2 = readBootPrewarmRecordFromResults(committed, '2');
  assert.ok(committedBoot1 && committedBoot2, 'committed results carry per-DPR bootPrewarm records');
  assert.equal(committedBoot1.bootPrewarmMs, 489.4, 'committed DPR1 bootPrewarmMs');
  assert.equal(committedBoot2.bootPrewarmMs, 112, 'committed DPR2 bootPrewarmMs');
  const currentMd = buildMarkdownReport(structuredClone(committed));
  const onDiskMd = fs.readFileSync(path.join(AUDIT_DIR, 'reports', 'mountir', 'MOUNTIR-PROTOTYPE-REPORT.md'), 'utf8').replace(/\r\n?/g, '\n');
  assert.equal(currentMd, onDiskMd, 'committed results render byte-identical to the on-disk report');
  assert.ok(
    currentMd.includes(`| 引擎级 boot prewarm（单列披露，**不计入 20ms 冷挂载门**） | ${committedBoot1.bootPrewarmMs.toFixed(4)} ms | ${committedBoot2.bootPrewarmMs} ms |`),
    'committed report renders the boot prewarm row with committed values',
  );
  assert.ok(currentMd.includes('引擎级 boot prewarm 单列披露（M252）'), 'committed report renders the M252 boot prewarm evidence line');
  assert.ok(currentMd.includes(`DPR1 \`bootPrewarmMs=${committedBoot1.bootPrewarmMs.toFixed(4)}ms\`、DPR2 \`bootPrewarmMs=${committedBoot2.bootPrewarmMs}ms\``));
  assert.ok(currentMd.includes('target templates compiled at boot=false'));
  assert.ok(currentMd.includes('glyph atlas at boot=false'));
  assert.notEqual(legacyMd, currentMd, 'boot prewarm rows are conditional on committed bootPrewarm records');

  // New results with boot prewarm records render the disclosure in the prototype report too.
  const augmented = structuredClone(committed);
  augmented.dprEvidence['1'].bootPrewarm = makeBootRecord({ bootPrewarmMs: 380.5 });
  augmented.dprEvidence['2'].bootPrewarm = makeBootRecord({ bootPrewarmMs: 355.25 });
  augmented.bootPrewarm = buildResultsBootPrewarmSummary(augmented);
  const mdNew = buildMarkdownReport(augmented);
  assert.ok(mdNew.includes('引擎级 boot prewarm（单列披露，**不计入 20ms 冷挂载门**）'));
  assert.ok(mdNew.includes('380.5'));
  assert.ok(mdNew.includes('355.25'));
  assert.ok(mdNew.includes('不计入 M1 冷挂载 ≤20ms 门'));
  assert.ok(mdNew.includes('target templates compiled at boot=false'));
  assert.ok(mdNew.includes('glyph atlas at boot=false'));
});

test('M252 bundle fails closed on component-level boot prewarm evidence, forbidden performed items or malformed bootPrewarmMs', () => {
  const withTargetCompile = makeOwnRustResults({ withBootPrewarm: false });
  withTargetCompile.dprEvidence['1'].bootPrewarm = makeBootRecord({ bootPrewarmMs: 99, evidence: { targetTemplatesCompiledAtBoot: true } });
  withTargetCompile.dprEvidence['2'].bootPrewarm = makeBootRecord({ bootPrewarmMs: 88 });
  assert.throws(() => buildMountirMeasurementBundle(withTargetCompile), /boot prewarm boundary violated.*target template bundle/);

  const withMountTree = makeOwnRustResults({ withBootPrewarm: false });
  withMountTree.dprEvidence['1'].bootPrewarm = makeBootRecord({ bootPrewarmMs: 99, evidence: { targetMountTreeCallsAtBoot: 1 } });
  withMountTree.dprEvidence['2'].bootPrewarm = makeBootRecord({ bootPrewarmMs: 88 });
  assert.throws(() => buildMountirMeasurementBundle(withMountTree), /boot prewarm boundary violated.*mountTree/);

  const withAtlas = makeOwnRustResults({ withBootPrewarm: false });
  withAtlas.dprEvidence['1'].bootPrewarm = makeBootRecord({ bootPrewarmMs: 99, evidence: { glyphAtlasBuiltAtBoot: true } });
  withAtlas.dprEvidence['2'].bootPrewarm = makeBootRecord({ bootPrewarmMs: 88 });
  assert.throws(() => buildMountirMeasurementBundle(withAtlas), /boot prewarm boundary violated.*glyph atlas/);

  const withForbiddenPerformed = makeOwnRustResults({ withBootPrewarm: false });
  withForbiddenPerformed.dprEvidence['1'].bootPrewarm = makeBootRecord({ bootPrewarmMs: 99, performed: ['module-load', 'glyph-atlas-rasterize'] });
  withForbiddenPerformed.dprEvidence['2'].bootPrewarm = makeBootRecord({ bootPrewarmMs: 88 });
  assert.throws(() => buildMountirMeasurementBundle(withForbiddenPerformed), /boot prewarm boundary violated.*non-engine-level/);

  const missingMs = makeOwnRustResults({ withBootPrewarm: false });
  const bad = makeBootRecord({ bootPrewarmMs: 99 });
  bad.bootPrewarmMs = null;
  missingMs.dprEvidence['1'].bootPrewarm = bad;
  missingMs.dprEvidence['2'].bootPrewarm = makeBootRecord({ bootPrewarmMs: 88 });
  assert.throws(() => buildMountirMeasurementBundle(missingMs), /bootPrewarmMs must be a finite number/);

  // Disclosure builder itself refuses a record whose boundary was violated.
  assert.throws(() => buildBootPrewarmDisclosure({ perDpr: { 1: makeBootRecord({ bootPrewarmMs: 99, evidence: { targetAuditStepCallsAtBoot: 1 } }), 2: null } }), /boot prewarm boundary violated/);
});

test('M252 runner wiring: results summarize boot prewarm per DPR, stage list is bundled for remote runs, files stay LF and browser-safe', () => {
  const results = makeOwnRustResults({ withBootPrewarm: true });
  const summary = buildResultsBootPrewarmSummary(results);
  assert.equal(summary.schema, 'mountir-boot-prewarm-results/1');
  assert.equal(summary.includedIn20msGate, false);
  assert.equal(summary.bootPrewarmMsMax, 412.5);
  assert.deepEqual(summary.bootPrewarmMsPerDpr, { 1: 412.5, 2: 368.25 });
  assert.equal(summary.disclosure.includedIn20msGate, false);
  assert.equal(readBootPrewarmRecordFromResults(results, '1').bootPrewarmMs, 412.5);
  assert.equal(buildResultsBootPrewarmSummary(makeOwnRustResults({ withBootPrewarm: false })), null);

  // Remote staging subset must include the shared boot prewarm manifest imported by mountir.mjs.
  const files = runMountir.computeAuditSubsetFileList();
  assert.ok(files.includes('tools/mountir/boot-prewarm-manifest.mjs'), 'staging subset includes boot-prewarm-manifest.mjs');

  const lfFiles = [
    'tools/mountir/boot-prewarm-manifest.mjs',
    'tools/mountir/mountir-bundle.mjs',
    'tools/mountir/run-mountir.mjs',
    'tools/mountir/render-report.mjs',
    'prototypes/mountir/mountir.mjs',
    'prototypes/mountir/renderer.mjs',
    'prototypes/mountir/index.html',
    'test/mountir-kernel/m252-boot-prewarm-boundary.test.mjs',
    'test/mountir-kernel/m252-r2-p1-p2-regressions.test.mjs',
  ];
  for (const rel of lfFiles) {
    const raw = fs.readFileSync(path.join(AUDIT_DIR, rel), 'utf8');
    assert.equal(raw.includes('\r'), false, `${rel} must use LF line endings`);
  }
  const manifestSrc = fs.readFileSync(path.join(AUDIT_DIR, 'tools', 'mountir', 'boot-prewarm-manifest.mjs'), 'utf8');
  assert.doesNotMatch(manifestSrc, /from\s+['"]node:/);
  assert.equal(/(?:^|[^\w$])eval\s*\(/.test(manifestSrc), false);
  assert.equal(/new\s+Function\b/.test(manifestSrc), false);
  const mountirSrc = fs.readFileSync(path.join(AUDIT_DIR, 'prototypes', 'mountir', 'mountir.mjs'), 'utf8');
  assert.ok(mountirSrc.includes("from '../../tools/mountir/boot-prewarm-manifest.mjs'"));
  const html = fs.readFileSync(path.join(AUDIT_DIR, 'prototypes', 'mountir', 'index.html'), 'utf8');
  assert.ok(html.includes('bootPrewarmStartedAt'));
  assert.ok(html.includes('bootPrewarmStages'));
  assert.ok(html.includes("bootPrewarmStages['font-shaper-open']"));
  assert.ok(html.includes('window.__mountIRBootPrewarm'));
  assert.ok(html.includes('bootPrewarmMs: bootPrewarm ? bootPrewarm.bootPrewarmMs : null'));
});
