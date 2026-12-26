// M373 tests: M1 formal window default driver bindings (pure Node, fake arm deps).
//
// Every fixture here is a SYNTHETIC test fixture: no Chrome/Playwright process
// is launched, no reports/ or out/ file is written, no lock/slot is touched,
// no file is written to disk at all (outerMeta JSON paths go through an
// injected reader) and no hard-gate threshold is relaxed.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  M1_FORMAL_WINDOW_DRIVERS_SCHEMA_VERSION,
  M1_FORMAL_WINDOW_DRIVERS_KIND,
  M1_FORMAL_WINDOW_DRIVER_NAMES,
  M1_FORMAL_WINDOW_DRIVER_PHASE_MAP,
  M1_FORMAL_WINDOW_DRIVERS,
  M1FormalWindowDriverError,
  createM1FormalWindowDrivers,
} from '../../tools/m1/formal-window-drivers.mjs';
import {
  M1_WINDOW_DRIVER_NAMES,
  M1_WINDOW_DRIVER_PHASE_MAP,
  buildM1WindowPlan,
  runM1FormalWindow,
} from '../../tools/m1/formal-window-orchestrator.mjs';
import { assembleM1FormalMeasurementBundle } from '../../tools/m1/formal-bundle-assembly.mjs';
import { produceM1FormalGateReport } from '../../tools/m1/formal-gate-producer.mjs';
import {
  evaluateM1FormalGateReport,
  M1_FORMAL_REQUIRED_GATE_COUNT,
} from '../../tools/m1/formal-gate-evaluator.mjs';
import { buildMountirMeasurementBundle } from '../../tools/mountir/mountir-bundle.mjs';
import { buildOfficialGoldenVsChromeArm } from '../../tools/m1/official-golden-capture.mjs';
import {
  makeFormalEnvManifest,
  makeLinuxReferenceEnvManifest,
  makeGoodReport,
  makeValidOuterMeta,
} from './helpers.mjs';

const AUDIT_DIR = fileURLToPath(new URL('../..', import.meta.url));
const FIXED_GENERATED_AT = '2026-12-26T00:00:00.000Z';
const SYNTHETIC_DISCLAIMER = 'synthetic fixture only (not real measured evidence)';
const GOLDEN_SOURCE = 'synthetic official golden corpus fixture (m373 non-measured)';
const CORPUS_HASH = 'a'.repeat(64);

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

async function expectDriverError(fn, code, driver) {
  let error;
  try {
    await fn();
  } catch (caught) {
    error = caught;
  }
  assert.ok(error instanceof M1FormalWindowDriverError, `expected M1FormalWindowDriverError, got ${error && error.stack ? error.stack : String(error)}`);
  assert.equal(error.code, code, `error code mismatch: ${error.message}`);
  if (driver !== undefined) assert.equal(error.driver, driver, `error driver mismatch: ${error.message}`);
  assert.ok(error.message.startsWith(`[m1-driver:${code}]`), `message must carry structured prefix: ${error.message}`);
  return error;
}

function assertDeepFrozen(value, seen = new Set()) {
  if (value === null || typeof value !== 'object' || seen.has(value)) return;
  seen.add(value);
  assert.equal(Object.isFrozen(value), true, '返回值必须深冻结');
  if (Array.isArray(value)) {
    for (const item of value) assertDeepFrozen(item, seen);
    return;
  }
  for (const key of Object.keys(value)) assertDeepFrozen(value[key], seen);
}

function cloneJson(value) {
  return JSON.parse(JSON.stringify(value));
}

// ---------------------------------------------------------------------------
// Synthetic fixtures (built from the real arm builders' shapes; NOT measured)
// ---------------------------------------------------------------------------

function makeMountirResults({ withScroll = false } = {}) {
  const dprEvidence = {};
  const hudBurst = {};
  for (const dpr of ['1', '2']) {
    const d = Number(dpr);
    dprEvidence[dpr] = {
      coldMount: {
        frameMsSamplesWithFirstFrame: [12.5, 13.5],
        peakFrameMsWindow: 13.5,
        rowT: 23.4 + d,
        wallToSettled: 45.6 + d,
        coldSyncMs: 5.1,
        kernelPathEvidence: { measureTextCallsDuringMountIR: 0 },
      },
      viewportActual: {
        devicePixelRatio: d,
        canvasCssWidth: 390,
        canvasCssHeight: 844,
        canvasBackingWidth: 390 * d,
        canvasBackingHeight: 844 * d,
        innerWidth: 390,
        innerHeight: 844,
      },
      gpuInfo: {
        vendor: 'Google Inc. (AMD)',
        unmaskedVendor: 'Google Inc. (AMD)',
        renderer: 'WebKit WebGL',
        unmaskedRenderer: 'ANGLE (AMD, AMD Radeon(TM) Graphics (0x00001638) Direct3D11 vs_5_0 ps_5_0, D3D11)',
        version: 'WebGL 2.0',
      },
      pageErrors: [],
      texSubImage2DCalls: 0,
    };
    hudBurst[dpr] = {
      kernelPathEvidence: { canvasMeasureTextCallsTotalDuringScenario: 0, kernelStepWrappedCallsTotal: 0 },
      batchAmortizedK100: { runs: [{ amortizedPerSlotMs: 0.012 }, { amortizedPerSlotMs: 0.015 }] },
      burst600TierCountsDelta: {
        l1: 50 * d,
        l2: 4 * d,
        l3: 0,
        patchSlots: 50 * d,
        kernelSteps: 0,
        measureTextCalls: 0,
        pinnedComponents: 0,
        circuitOpened: 0,
        fullTreeScans: 10 * d,
      },
    };
  }
  const results = {
    browserVersion: '159.0.8154.113',
    environment: { platform: 'win32', remoteLinux: false },
    dprEvidence,
    hudBurst,
    generatedAt: FIXED_GENERATED_AT,
  };
  if (withScroll) {
    results.scroll = {
      1: {
        drawMsStats: { mean: 1.4, n: 30 },
        gpuMsStats: { mean: 1.1, n: 30 },
        frameIntervalStatsMs: { p95: 20.1, n: 30 },
      },
      2: {
        drawMsStats: { mean: 1.5, n: 30 },
        gpuMsStats: { mean: 1.2, n: 30 },
        frameIntervalStatsMs: { p95: 21.2, n: 30 },
      },
    };
  }
  return results;
}

function makeColdMountSection() {
  return { frameMs: { max: 18.25, samples: [16.2, 17.1, 18.25] }, rowT: 23.4, wallToSettled: 45.6, syncMs: 5.1 };
}

function makeHudL1Section() {
  return { kernelStep: 0, measureText: 0, slotJsMs: { median: 0.012, max: 0.031, samples: [0.008, 0.01, 0.012, 0.031] } };
}

function makeBoxArm(manifest = makeFormalEnvManifest()) {
  return {
    source: 'chrome-dom-boxes',
    environment: cloneJson(manifest),
    perDpr: {
      1: { maxBoxDelta: 0.25, rectDiffCount: 0, onlyReference: 0, onlyAdapted: 0, compared: 211, textMismatches: 0 },
      2: { maxBoxDelta: 0.25, rectDiffCount: 0, onlyReference: 0, onlyAdapted: 0, compared: 211, textMismatches: 0 },
    },
  };
}

function makeVsChromePerDprMetrics(overrides = {}) {
  return {
    1: { paint: 0.001, blob: 0, ink: 0.1, inkMass: 0.05, textRectsCount: 5, evaluatedInkMassBands: 3, textMismatches: 0, ...overrides },
    2: { paint: 0.001, blob: 0, ink: 0.1, inkMass: 0.05, textRectsCount: 5, evaluatedInkMassBands: 3, textMismatches: 0, ...overrides },
  };
}

function makeOfficialGoldenManifest(overrides = {}) {
  return {
    schemaVersion: 'audit-m1-official-golden-corpus/1',
    kind: 'audit-m1-official-golden-corpus',
    goldenKind: 'official-golden',
    goldenProvenance: 'official-chrome',
    goldenSource: GOLDEN_SOURCE,
    corpusHash: CORPUS_HASH,
    ...overrides,
  };
}

function makeOfficialGoldenInput(manifest = makeFormalEnvManifest(), overrides = {}) {
  return {
    manifest: makeOfficialGoldenManifest(),
    environment: cloneJson(manifest),
    perDprMetrics: makeVsChromePerDprMetrics(),
    ...overrides,
  };
}

function makeVsChromeArm(manifest = makeFormalEnvManifest()) {
  return {
    goldenProvenance: 'official-chrome',
    goldenKind: 'official-golden',
    goldenSource: GOLDEN_SOURCE,
    goldenEnvironment: cloneJson(manifest),
    goldenCorpusHash: CORPUS_HASH,
    perDpr: makeVsChromePerDprMetrics(),
  };
}

function makeIrVsOldArm(manifest = makeFormalEnvManifest()) {
  return {
    arm: 'old-pipeline',
    settled: true,
    environment: cloneJson(manifest),
    perDpr: {
      1: { deltaGt4: 0, maxDelta: 1 },
      2: { deltaGt4: 0, maxDelta: 1 },
    },
  };
}

function makeGlDraw() {
  return {
    battleNoBackdrop: 12,
    battleTwoBackdrops: 60,
    scrollPrebakedBackdrop: 20,
    scrollLiveBackdrop: 48,
    counting: {
      source: 'm1-gl-counter-init wrapped-context synthetic fixture',
      method: 'uiPassDepth scope around drawArrays/drawArraysInstanced; Three draws excluded',
      threeExcluded: true,
    },
  };
}

function makeScroll() {
  return {
    liveBackdrop: { drawMsMean: 1.4 },
    prebakedBackdrop: { drawMsMean: 0.8 },
    gpuMs: 1.1,
    frameIntervalP95: 20.1,
  };
}

function makePrep() {
  const good = makeGoodReport();
  return {
    manifest: makeFormalEnvManifest(),
    environment: structuredClone(good.environment),
    evidenceLayers: {
      measured: [SYNTHETIC_DISCLAIMER],
      estimatedOrInference: [],
      unverified: ['synthetic fixture only; no real browser window claims'],
    },
    disclosure: structuredClone(good.disclosure),
  };
}

function makeGreenOuterMeta(overrides = {}) {
  return {
    ...cloneJson(makeValidOuterMeta()),
    windowValid: true,
    exclusiveWindow: true,
    windowValidFailedChecks: [],
    ...overrides,
  };
}

function makeFullDeps() {
  const prep = makePrep();
  const manifest = prep.manifest;
  const deps = {
    prepare: {
      manifest: cloneJson(manifest),
      environment: cloneJson(prep.environment),
      evidenceLayers: cloneJson(prep.evidenceLayers),
      disclosure: cloneJson(prep.disclosure),
    },
    mountir: { results: makeMountirResults() },
    box: { arm: makeBoxArm(manifest) },
    vsChrome: { officialGolden: makeOfficialGoldenInput(manifest) },
    irVsOld: { arm: makeIrVsOldArm(manifest) },
    glDraw: { section: makeGlDraw() },
    scroll: { section: makeScroll() },
    outerMeta: makeGreenOuterMeta(),
  };
  return { deps, manifest, prep };
}

// ---------------------------------------------------------------------------
// 1. Purity, exports and factory mapping
// ---------------------------------------------------------------------------

test('m373: module is pure Node binding (read-only fs only, no writes/browser/launch), LF-only, exports locked names', () => {
  const source = fs.readFileSync(path.join(AUDIT_DIR, 'tools', 'm1', 'formal-window-drivers.mjs'), 'utf8');
  assert.equal(source.includes('\r'), false, 'must be LF-only');
  assert.equal(/\bwriteFile|\bappendFile|\bmkdir|\bcreateWriteStream|\brenameSync|\bunlinkSync|\bcopyFileSync|\brmSync/.test(source), false, 'must not write to disk');
  assert.equal(/\bchild_process\b|\bnode:http\b|\bnode:https\b|\bprocess\.exit\b|\bprocess\.env\b/.test(source), false, 'must not spawn/exit/read env');
  assert.equal(/\.launch\s*\(/.test(source), false, 'must not call chromium.launch directly');
  assert.equal(/chrome\.lock/.test(source), false, 'must not touch chrome.lock');
  assert.equal(/\bplaywright\b/.test(source), false, 'must not reference playwright');
  const nodeImports = [...source.matchAll(/from\s+['"](node:[^'"]+)['"]/g)].map((m) => m[1]);
  assert.deepEqual(nodeImports, ['node:fs'], 'only read-only node:fs import allowed');
  assert.ok(/import\s*\{\s*readFileSync\s*\}\s*from\s*'node:fs'/.test(source), 'node:fs import must be readFileSync only');
  assert.equal(/M1_THRESHOLDS/.test(source), false, '驱动层不得引用/内联硬门阈值');
  assert.equal(/coldMountFrameMs\s*[:=]|slotJsMs\s*[:=]\s*0\.05|paintMax|inkMassMax/.test(source), false, '驱动层不得内联硬门阈值');
  // M382: runVsChromeArm corpus 路径必须委托 M374 official-golden-metrics 桥（不得内联指标公式/阈值）。
  assert.ok(source.includes("from './official-golden-metrics.mjs'"), '必须导入 M374 official-golden-metrics 桥');
  assert.ok(source.includes('computeOfficialGoldenVsChromeMetrics('), '必须调用 M374 computeOfficialGoldenVsChromeMetrics');
  assert.ok(source.includes('buildOfficialGoldenVsChromeArmFromResults('), '必须调用 M374 buildOfficialGoldenVsChromeArmFromResults');
  assert.equal(/computePaintBlob|computeInkShift|computeInkMass|GOLDEN_THRESHOLDS|compare-metrics/.test(source), false, '驱动层不得内联 M374/compare-metrics 指标公式或阈值');

  assert.equal(M1_FORMAL_WINDOW_DRIVERS_SCHEMA_VERSION, 'audit-m1-formal-window-drivers/1');
  assert.equal(M1_FORMAL_WINDOW_DRIVERS_KIND, 'audit-m1-formal-window-drivers');
  assert.deepEqual([...M1_FORMAL_WINDOW_DRIVER_NAMES], [...M1_WINDOW_DRIVER_NAMES]);
  assert.deepEqual(M1_FORMAL_WINDOW_DRIVER_PHASE_MAP, M1_WINDOW_DRIVER_PHASE_MAP);
  assert.deepEqual(M1_FORMAL_WINDOW_DRIVERS.driverNames, M1_WINDOW_DRIVER_NAMES);
  assert.deepEqual(M1_FORMAL_WINDOW_DRIVERS.driverPhaseMap, M1_WINDOW_DRIVER_PHASE_MAP);
  assert.equal(M1_FORMAL_WINDOW_DRIVERS.goldenKind, 'official-golden');
  assert.equal(M1_FORMAL_WINDOW_DRIVERS.goldenProvenance, 'official-chrome');
  assert.equal(M1_FORMAL_WINDOW_DRIVERS.boxSource, 'chrome-dom-boxes');
  assert.equal(M1_FORMAL_WINDOW_DRIVERS.irVsOldArm, 'old-pipeline');
  assert.deepEqual([...M1_FORMAL_WINDOW_DRIVERS.mountirSections], ['coldMount', 'hudL1', 'glDraw', 'scroll']);
  assert.ok(Object.isFrozen(M1_FORMAL_WINDOW_DRIVERS));
  assert.ok(Object.isFrozen(M1_FORMAL_WINDOW_DRIVERS.mountirSections));
});

test('m373: createM1FormalWindowDrivers() returns EXACTLY the nine M369 drivers and M369 plan reports ready without invoking anything', async () => {
  let providerCalls = 0;
  let runnerCalls = 0;
  const drivers = createM1FormalWindowDrivers({
    prepare: { manifest: async () => { providerCalls += 1; return makeFormalEnvManifest(); } },
    mountir: { runner: async () => { runnerCalls += 1; return makeMountirResults(); } },
    outerMetaReadFile: () => { runnerCalls += 1; return '{}'; },
  });
  assert.equal(Object.isFrozen(drivers), true);
  assert.deepEqual(Object.keys(drivers), [...M1_WINDOW_DRIVER_NAMES]);
  for (const name of M1_WINDOW_DRIVER_NAMES) assert.equal(typeof drivers[name], 'function');
  assert.equal(Array.isArray(drivers), false);
  assert.equal(providerCalls, 0);
  assert.equal(runnerCalls, 0);

  const plan = buildM1WindowPlan({ drivers, windowId: 'win-m373-dry' });
  assert.equal(plan.ok, true, JSON.stringify(plan.errors));
  assert.equal(plan.ready, true);
  assert.deepEqual(plan.drivers.missing, []);
  for (const name of M1_WINDOW_DRIVER_NAMES) assert.equal(plan.drivers.provided[name], true);
  assert.deepEqual(plan.drivers.required, [...M1_WINDOW_DRIVER_NAMES]);
  assert.equal(plan.errors.some((e) => e.code === 'unexpected-driver'), false);

  // dry-run via the real orchestrator never invokes any driver or provider/runner.
  const dry = await runM1FormalWindow({ drivers });
  assert.equal(dry.dryRun, true);
  assert.equal(dry.executed, false);
  assert.equal(dry.ok, true);
  assert.equal(dry.overallPass, false);
  assert.equal(providerCalls, 0);
  assert.equal(runnerCalls, 0);
});

test('m373: factory rejects malformed deps fail-closed (unknown/snake keys, bad section types, conflicting outerMeta sources)', async () => {
  const cases = [
    [null, /普通对象/],
    [[], /普通对象/],
    ['deps', /普通对象/],
    [new Map(), /普通对象/],
    [{ unknown: {} }, /未知 deps 字段 unknown/],
    [{ prepare_window: {} }, /未知 deps 字段 prepare_window/],
    [{ thresholds: {} }, /deps\.thresholds 被拒绝/],
    [{ windowPolicy: {} }, /deps\.windowPolicy 被拒绝/],
    [{ prepare: 'nope' }, /deps\.prepare 必须为普通对象/],
    [{ mountir: [] }, /deps\.mountir 必须为普通对象/],
    [{ coldMount: null }, /deps\.coldMount 必须为普通对象/],
    [{ hudL1: 1 }, /deps\.hudL1 必须为普通对象/],
    [{ box: 'x' }, /deps\.box 必须为普通对象/],
    [{ vsChrome: [] }, /deps\.vsChrome 必须为普通对象/],
    [{ irVsOld: 0 }, /deps\.irVsOld 必须为普通对象/],
    [{ glDraw: [] }, /deps\.glDraw 必须为普通对象/],
    [{ scroll: true }, /deps\.scroll 必须为普通对象/],
    [{ outerMeta: 42 }, /deps\.outerMeta 必须为 raw outerMeta 普通对象或 JSON 文件路径字符串/],
    [{ outerMeta: '' }, /deps\.outerMeta 路径字符串不能为空/],
    [{ outerMeta: () => ({}) }, /deps\.outerMeta 必须为/],
    [{ outerMeta: [] }, /deps\.outerMeta 必须为/],
    [{ outerMetaPath: '' }, /deps\.outerMetaPath 必须为非空 JSON 文件路径字符串/],
    [{ outerMetaPath: 42 }, /deps\.outerMetaPath 必须为非空 JSON 文件路径字符串/],
    [{ outerMeta: { a: 1 }, outerMetaPath: 'x.json' }, /只能提供其一/],
    [{ outerMetaReadFile: 'nope' }, /deps\.outerMetaReadFile 若提供必须为函数/],
  ];
  for (const [deps, re] of cases) {
    const err = await expectDriverError(() => createM1FormalWindowDrivers(deps), 'invalid-deps', 'createM1FormalWindowDrivers');
    assert.match(err.message, re, `deps=${JSON.stringify(deps)}`);
  }
  const hostile = {};
  Object.defineProperty(hostile, 'prepare', { enumerable: true, configurable: true, get() { throw new Error('deps getter boom'); } });
  const errGetter = await expectDriverError(() => createM1FormalWindowDrivers(hostile), 'invalid-deps', 'createM1FormalWindowDrivers');
  assert.match(errGetter.message, /deps getter boom/);
  const withSymbol = {};
  withSymbol[Symbol('x')] = 1;
  await expectDriverError(() => createM1FormalWindowDrivers(withSymbol), 'invalid-deps', 'createM1FormalWindowDrivers');
});

test('m373: every driver fails closed with structured missing-dependency when its deps section is absent; creation stays safe', async () => {
  const drivers = createM1FormalWindowDrivers({});
  await expectDriverError(() => drivers.prepareWindow({}), 'missing-dependency', 'prepareWindow');
  await expectDriverError(() => drivers.runColdMountArm({}), 'missing-dependency', 'runColdMountArm');
  await expectDriverError(() => drivers.runHudL1Arm({}), 'missing-dependency', 'runHudL1Arm');
  await expectDriverError(() => drivers.runBoxArm({}), 'missing-dependency', 'runBoxArm');
  await expectDriverError(() => drivers.runVsChromeArm({}), 'missing-dependency', 'runVsChromeArm');
  await expectDriverError(() => drivers.runIrVsOldArm({}), 'missing-dependency', 'runIrVsOldArm');
  await expectDriverError(() => drivers.runGlDrawArm({}), 'missing-dependency', 'runGlDrawArm');
  await expectDriverError(() => drivers.runScrollArm({}), 'missing-dependency', 'runScrollArm');
  await expectDriverError(() => drivers.readOuterMeta({}), 'missing-dependency', 'readOuterMeta');
});

test('m373: factory does not touch the filesystem or arm modules at creation time (outerMeta reader runs only when invoked)', async () => {
  const missingPath = path.join(os.tmpdir(), `m373-does-not-exist-${process.pid}-${Date.now()}.json`);
  const drivers = createM1FormalWindowDrivers({ outerMetaPath: missingPath });
  assert.equal(Object.keys(drivers).length, 9);
  const err = await expectDriverError(() => drivers.readOuterMeta({}), 'outer-meta-read-failed', 'readOuterMeta');
  assert.match(err.message, /does-not-exist/);
  let readerCalls = 0;
  const custom = createM1FormalWindowDrivers({
    outerMetaPath: 'virtual://outerMeta.json',
    outerMetaReadFile: (filePath) => { readerCalls += 1; assert.equal(filePath, 'virtual://outerMeta.json'); return '{}'; },
  });
  assert.equal(readerCalls, 0);
  assert.deepEqual(await custom.readOuterMeta({}), {});
  assert.equal(readerCalls, 1);
});

// ---------------------------------------------------------------------------
// 2. prepareWindow -> manifest + companions + disclosure
// ---------------------------------------------------------------------------

test('m373: prepareWindow returns explicit manifest/environment/evidenceLayers/disclosure as frozen independent copies; providers receive ctx', async () => {
  const prep = makePrep();
  const providerCalls = [];
  const drivers = createM1FormalWindowDrivers({
    prepare: {
      manifest: async (ctx) => { providerCalls.push(['manifest', ctx]); return prep.manifest; },
      environment: prep.environment,
      evidenceLayers: async (ctx) => { providerCalls.push(['evidenceLayers', ctx]); return prep.evidenceLayers; },
      disclosure: prep.disclosure,
    },
  });
  const ctx = { windowId: 'win-m373-prep' };
  const out = await drivers.prepareWindow(ctx);
  assertDeepFrozen(out);
  assert.deepEqual(Object.keys(out).sort(), ['disclosure', 'environment', 'evidenceLayers', 'manifest']);
  assert.deepEqual(out, prep);
  assert.deepEqual(providerCalls.map(([name]) => name), ['manifest', 'evidenceLayers']);
  assert.equal(providerCalls[0][1], ctx);
  assert.equal(providerCalls[1][1], ctx);
  assert.notEqual(out.manifest, prep.manifest);
  assert.notEqual(out.environment, prep.environment);
  assert.notEqual(out.disclosure, prep.disclosure);
  // Calling again yields fresh objects from fresh provider reads.
  const again = await drivers.prepareWindow(ctx);
  assert.equal(providerCalls.length, 4);
  assert.deepEqual(again, out);
  assert.notEqual(again.manifest, out.manifest);
  assert.notEqual(again.disclosure, out.disclosure);
  // Mutating caller inputs after the calls cannot alter either frozen result.
  prep.manifest.os.platform = 'linux';
  prep.environment.chrome.version = '140.0.7339.16';
  prep.disclosure.tierCounts.slotPatch = 999;
  prep.evidenceLayers.measured[0] = 'tampered';
  assert.equal(out.manifest.os.platform, 'win32');
  assert.equal(out.environment.chrome.version, '159.0.8154.113');
  assert.equal(out.disclosure.tierCounts.slotPatch, 120);
  assert.equal(out.evidenceLayers.measured[0], SYNTHETIC_DISCLAIMER);
  assert.equal(again.manifest.os.platform, 'win32');
  assert.equal(again.environment.chrome.version, '159.0.8154.113');
  assert.equal(again.disclosure.tierCounts.slotPatch, 120);
  assert.notEqual(again.manifest, out.manifest);
});

test('m373: prepareWindow derives environment/evidenceLayers and assembles disclosure from real static arm sources', async () => {
  const manifest = makeFormalEnvManifest();
  const results = makeMountirResults();
  const officialGolden = makeOfficialGoldenInput(manifest);
  const gl = makeGlDraw();
  const drivers = createM1FormalWindowDrivers({
    prepare: { manifest },
    mountir: { results },
    vsChrome: { officialGolden },
    glDraw: { section: gl },
  });
  const out = await drivers.prepareWindow({ windowId: 'win-derived' });
  assertDeepFrozen(out);
  const expectedBundle = buildMountirMeasurementBundle(results);
  assert.deepEqual(out.environment, cloneJson(expectedBundle.environment));
  assert.deepEqual(out.evidenceLayers, expectedBundle.evidenceLayers);
  assert.deepEqual(out.disclosure.tierCounts, expectedBundle.disclosure.tierCounts);
  assert.deepEqual(out.disclosure.dprReadback, {
    1: { devicePixelRatio: 1, renderScale: 1 },
    2: { devicePixelRatio: 2, renderScale: 2 },
  });
  assert.deepEqual(out.disclosure.golden, {
    provenance: 'official-chrome',
    goldenKind: 'official-golden',
    goldenSource: GOLDEN_SOURCE,
    goldenCorpusHash: CORPUS_HASH,
  });
  assert.deepEqual(out.disclosure.glCounting, gl.counting);

  // Deriving golden from a static raw vsChrome arm (instead of officialGolden).
  const driversFromArm = createM1FormalWindowDrivers({
    prepare: { manifest },
    mountir: { results },
    vsChrome: { arm: makeVsChromeArm(manifest) },
    glDraw: { section: gl },
  });
  const outArm = await driversFromArm.prepareWindow({});
  assert.deepEqual(outArm.disclosure.golden, out.disclosure.golden);

  // Explicit parts (prepare.golden / prepare.glCounting) work without vsChrome/glDraw sections.
  const driversWithParts = createM1FormalWindowDrivers({
    prepare: {
      manifest,
      golden: { provenance: 'official-chrome', goldenKind: 'official-golden' },
      glCounting: gl.counting,
    },
    mountir: { results },
  });
  const outParts = await driversWithParts.prepareWindow({});
  assert.deepEqual(outParts.disclosure.golden, { provenance: 'official-chrome', goldenKind: 'official-golden' });
  assert.deepEqual(outParts.disclosure.glCounting, gl.counting);
});

test('m373: prepareWindow manifest mutations fail closed (formal-clean manifest + viewport + dual DPR required)', async () => {
  const mutations = [
    ['manifest null', () => null],
    ['manifest 数组', () => []],
    ['manifest 字符串', () => 'manifest'],
    ['os.platform=linux', (m) => { m.os = { platform: 'linux', arch: 'x64' }; return m; }],
    ['chrome 140', (m) => { m.chrome = { version: '140.0.7339.16', headless: true }; return m; }],
    ['GPU SwiftShader', (m) => { m.gpu.unmaskedRenderer = 'ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device (Subzero) (0x0000C0DE)), SwiftShader driver)'; return m; }],
    ['缺字体指纹', (m) => { delete m.fonts; return m; }],
    ['缺 viewport', (m) => { delete m.viewport; return m; }],
    ['viewport.width=0', (m) => { m.viewport.width = 0; return m; }],
    ['dprs 缺 DPR2', (m) => { m.dprs = [1]; return m; }],
    ['cycle', (m) => { m.self = m; return m; }],
    ['NaN 嵌套', (m) => { m.viewport.width = Number.NaN; return m; }],
    ['class 实例', () => new (class Manifest { constructor() { Object.assign(this, makeFormalEnvManifest()); } })()],
  ];
  for (const [label, mutate] of mutations) {
    const prep = makePrep();
    const manifest = mutate(cloneJson(makeFormalEnvManifest()));
    const drivers = createM1FormalWindowDrivers({
      prepare: {
        manifest,
        environment: prep.environment,
        evidenceLayers: prep.evidenceLayers,
        disclosure: prep.disclosure,
      },
    });
    await expectDriverError(() => drivers.prepareWindow({}), 'prepare-manifest-invalid', 'prepareWindow');
    void label;
  }
  // throwing getter on manifest field becomes a structured failure (never thrown raw)
  const hostile = cloneJson(makeFormalEnvManifest());
  Object.defineProperty(hostile, 'chrome', { enumerable: true, configurable: true, get() { throw new Error('manifest getter boom'); } });
  const driversHostile = createM1FormalWindowDrivers({
    prepare: { manifest: hostile, environment: makePrep().environment, evidenceLayers: makePrep().evidenceLayers, disclosure: makePrep().disclosure },
  });
  const errGetter = await expectDriverError(() => driversHostile.prepareWindow({}), 'prepare-manifest-invalid', 'prepareWindow');
  assert.ok(errGetter.details.errors.some((e) => e.code === 'unreadable-field'));
  // provider throws -> structured provider error
  const driversThrows = createM1FormalWindowDrivers({ prepare: { manifest: async () => { throw new Error('manifest provider boom'); } } });
  const errProvider = await expectDriverError(() => driversThrows.prepareWindow({}), 'prepare-manifest-provider-threw', 'prepareWindow');
  assert.match(errProvider.message, /manifest provider boom/);
  // explicit missing manifest -> missing-dependency
  await expectDriverError(
    () => createM1FormalWindowDrivers({ prepare: { environment: makePrep().environment } }).prepareWindow({}),
    'missing-dependency',
    'prepareWindow',
  );
});

test('m373: prepareWindow environment/evidenceLayers mutations fail closed and cross-arm env mismatches reject', async () => {
  const manifest = makeFormalEnvManifest();
  const build = (overrides = {}) => {
    const prep = makePrep();
    return createM1FormalWindowDrivers({
      prepare: {
        manifest,
        environment: prep.environment,
        evidenceLayers: prep.evidenceLayers,
        disclosure: prep.disclosure,
        ...overrides,
      },
    });
  };
  const envCases = [
    ['env chrome 版本不一致', { environment: (() => { const p = makePrep(); p.environment.chrome = { version: '159.0.8154.999', headless: true }; return p.environment; })() }, 'environment-mismatch'],
    ['env GPU SwiftShader 指纹', { environment: (() => { const p = makePrep(); p.environment.gpu.unmaskedRenderer = 'ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device (Subzero) (0x0000C0DE)), SwiftShader driver)'; return p.environment; })() }, 'environment-mismatch'],
    ['env os.platform=linux', { environment: (() => { const p = makePrep(); p.environment.os = { platform: 'linux', arch: 'x64' }; return p.environment; })() }, 'environment-mismatch'],
    ['env viewport 不一致', { environment: (() => { const p = makePrep(); p.environment.viewport = { width: 800, height: 600 }; return p.environment; })() }, 'environment-mismatch'],
    ['env dprs 缺 DPR2', { environment: (() => { const p = makePrep(); p.environment.dprs = [1]; return p.environment; })() }, 'environment-invalid'],
    ['env 缺 gpu', { environment: (() => { const p = makePrep(); delete p.environment.gpu; return p.environment; })() }, 'environment-invalid'],
    ['env null', { environment: null }, 'environment-invalid'],
    ['env 数组', { environment: [] }, 'environment-invalid'],
    ['env 带豁免字段 textMode', { environment: (() => { const p = makePrep(); p.environment.textMode = 'disabled'; return p.environment; })() }, 'forbidden-exemption-field'],
  ];
  for (const [label, overrides, expectedCode] of envCases) {
    const drivers = build(overrides);
    await expectDriverError(() => drivers.prepareWindow({}), expectedCode, 'prepareWindow');
    void label;
  }
  // hostile env getter -> strict snapshot failure
  const hostileEnv = makePrep().environment;
  Object.defineProperty(hostileEnv, 'chrome', { enumerable: true, configurable: true, get() { throw new Error('env getter boom'); } });
  await expectDriverError(() => build({ environment: hostileEnv }).prepareWindow({}), 'environment-invalid', 'prepareWindow');
  // provider throw
  await expectDriverError(
    () => build({ environment: async () => { throw new Error('env provider boom'); } }).prepareWindow({}),
    'prepare-environment-provider-threw',
    'prepareWindow',
  );
  // environment derived from mountir results: browserVersion mismatch -> environment-mismatch
  const resultsMismatch = makeMountirResults();
  resultsMismatch.browserVersion = '159.0.8154.999';
  await expectDriverError(
    () => createM1FormalWindowDrivers({ prepare: { manifest }, mountir: { results: resultsMismatch } }).prepareWindow({}),
    'environment-mismatch',
    'prepareWindow',
  );
  // omitted companions need STATIC deps.mountir.results (prepareWindow never invokes the in-window runner)
  let runnerCalls = 0;
  const runnerOnly = createM1FormalWindowDrivers({
    prepare: { manifest },
    mountir: { runner: async () => { runnerCalls += 1; return makeMountirResults(); } },
  });
  const errRunner = await expectDriverError(() => runnerOnly.prepareWindow({}), 'missing-dependency', 'prepareWindow');
  assert.equal(runnerCalls, 0, 'prepareWindow must never invoke the in-window mountir runner pre-lock');
  assert.match(errRunner.message, /静态/);

  // evidenceLayers mutations
  const layerCases = [
    ['measured 空数组', (l) => { l.measured = []; return l; }, 'prepare-evidence-layers-invalid'],
    ['estimatedOrInference 缺键', (l) => { delete l.estimatedOrInference; return l; }, 'prepare-evidence-layers-invalid'],
    ['measured 非字符串条目', (l) => { l.measured = [42]; return l; }, 'prepare-evidence-layers-invalid'],
    ['snake 别名 estimated_or_inference', (l) => { l.estimated_or_inference = l.estimatedOrInference; return l; }, 'snake-case-alias'],
    ['豁免字段 textMode', (l) => { l.textMode = 'disabled'; return l; }, 'forbidden-exemption-field'],
  ];
  for (const [label, mutate, expectedCode] of layerCases) {
    const layers = mutate(cloneJson(makePrep().evidenceLayers));
    const drivers = build({ evidenceLayers: layers });
    await expectDriverError(() => drivers.prepareWindow({}), expectedCode, 'prepareWindow');
    void label;
  }
  await expectDriverError(
    () => build({ evidenceLayers: async () => { throw new Error('layers provider boom'); } }).prepareWindow({}),
    'prepare-evidence-layers-provider-threw',
    'prepareWindow',
  );
});

test('m373: prepareWindow disclosure mutations fail closed (golden/DPR/tierCounts/glCounting/snake/exemption/incomplete)', async () => {
  const manifest = makeFormalEnvManifest();
  const build = (mutateDisclosure, extra = {}) => {
    const prep = makePrep();
    const disclosure = mutateDisclosure(cloneJson(prep.disclosure));
    return createM1FormalWindowDrivers({
      prepare: {
        manifest,
        environment: prep.environment,
        evidenceLayers: prep.evidenceLayers,
        disclosure,
        ...extra,
      },
    });
  };
  const cases = [
    ['golden 缺失', (d) => { delete d.golden; return d; }, 'prepare-disclosure-invalid'],
    ['golden provenance=dom-mirror', (d) => { d.golden.provenance = 'dom-mirror'; return d; }, 'golden-provenance-invalid'],
    ['golden goldenKind=dom-mirror', (d) => { d.golden.goldenKind = 'dom-mirror'; return d; }, 'golden-kind-invalid'],
    ['golden kind 缺失', (d) => { delete d.golden.goldenKind; return d; }, 'golden-kind-missing'],
    ['golden goldenSource=42', (d) => { d.golden.goldenSource = 42; return d; }, 'prepare-disclosure-invalid'],
    ['dprReadback.2.renderScale=1.5', (d) => { d.dprReadback[2].renderScale = 1.5; return d; }, 'dpr-readback-mismatch'],
    ['dprReadback.1.devicePixelRatio=3', (d) => { d.dprReadback[1].devicePixelRatio = 3; return d; }, 'prepare-disclosure-invalid'],
    ['dprReadback 缺 DPR2', (d) => { delete d.dprReadback[2]; return d; }, 'prepare-disclosure-invalid'],
    ['tierCounts 负值', (d) => { d.tierCounts.slotPatch = -1; return d; }, 'prepare-disclosure-invalid'],
    ['tierCounts 非整数', (d) => { d.tierCounts.componentLocal = 1.5; return d; }, 'prepare-disclosure-invalid'],
    ['tierCounts 缺 pinnedL3', (d) => { delete d.tierCounts.pinnedL3; return d; }, 'prepare-disclosure-invalid'],
    ['glCounting.threeExcluded=false', (d) => { d.glCounting.threeExcluded = false; return d; }, 'gl-three-not-excluded'],
    ['glCounting.threeExcluded 字符串', (d) => { d.glCounting.threeExcluded = 'true'; return d; }, 'prepare-disclosure-invalid'],
    ['glCounting 非法', (d) => { d.glCounting = 'x'; return d; }, 'prepare-disclosure-invalid'],
    ['顶层 snake 别名 tier_counts', (d) => { d.tier_counts = d.tierCounts; return d; }, 'snake-case-alias'],
    ['golden snake 别名 golden_kind', (d) => { delete d.golden.goldenKind; d.golden.golden_kind = 'official-golden'; return d; }, 'snake-case-alias'],
    ['tierCounts snake 别名 slot_patch', (d) => { delete d.tierCounts.slotPatch; d.tierCounts.slot_patch = 1; return d; }, 'snake-case-alias'],
    ['dprReadback snake 别名 render_scale', (d) => { delete d.dprReadback[1].renderScale; d.dprReadback[1].render_scale = 1; return d; }, 'snake-case-alias'],
    ['glCounting snake 别名 three_excluded', (d) => { delete d.glCounting.threeExcluded; d.glCounting.three_excluded = true; return d; }, 'snake-case-alias'],
    ['豁免字段 textMode 注入 disclosure', (d) => { d.textMode = 'disabled'; return d; }, 'forbidden-exemption-field'],
  ];
  for (const [label, mutate, expectedCode] of cases) {
    const drivers = build(mutate);
    const err = await expectDriverError(() => drivers.prepareWindow({}), expectedCode, 'prepareWindow');
    assert.ok(Array.isArray(err.details.errors) && err.details.errors.length > 0, label);
  }
  // hostile getter inside disclosure -> structured snapshot failure
  const prepHostile = makePrep();
  Object.defineProperty(prepHostile.disclosure, 'golden', { enumerable: true, configurable: true, get() { throw new Error('golden getter boom'); } });
  const driversHostile = createM1FormalWindowDrivers({
    prepare: { manifest, environment: prepHostile.environment, evidenceLayers: prepHostile.evidenceLayers, disclosure: prepHostile.disclosure },
  });
  await expectDriverError(() => driversHostile.prepareWindow({}), 'prepare-disclosure-invalid', 'prepareWindow');
  // explicit disclosure + part keys are conflicting sources
  await expectDriverError(
    () => build((d) => d, { tierCounts: makePrep().disclosure.tierCounts }).prepareWindow({}),
    'invalid-option',
    'prepareWindow',
  );
  // auto-assembly: no sources -> prepare-disclosure-incomplete listing all four parts
  const prepIncomplete = makePrep();
  const incomplete = await expectDriverError(
    () => createM1FormalWindowDrivers({
      prepare: {
        manifest,
        environment: prepIncomplete.environment,
        evidenceLayers: prepIncomplete.evidenceLayers,
      },
    }).prepareWindow({}),
    'prepare-disclosure-incomplete',
    'prepareWindow',
  );
  assert.deepEqual(incomplete.details.missing, ['tierCounts', 'dprReadback', 'golden', 'glCounting']);
  // auto-assembly: mountir results derive tierCounts/dprReadback, only golden missing when no golden source exists
  const partial = await expectDriverError(
    () => createM1FormalWindowDrivers({ prepare: { manifest, glCounting: makeGlDraw().counting }, mountir: { results: makeMountirResults() } }).prepareWindow({}),
    'prepare-disclosure-incomplete',
    'prepareWindow',
  );
  assert.deepEqual(partial.details.missing, ['golden']);
  // provider throws for parts
  await expectDriverError(
    () => createM1FormalWindowDrivers({ prepare: { manifest, golden: async () => { throw new Error('golden provider boom'); }, glCounting: makeGlDraw().counting }, mountir: { results: makeMountirResults() } }).prepareWindow({}),
    'prepare-golden-provider-threw',
    'prepareWindow',
  );
  // disclosure provider throws
  await expectDriverError(
    () => build((d) => d, { disclosure: async () => { throw new Error('disclosure provider boom'); } }).prepareWindow({}),
    'prepare-disclosure-provider-threw',
    'prepareWindow',
  );
});

// ---------------------------------------------------------------------------
// 3. runColdMountArm / runHudL1Arm -> real M243 buildMountirMeasurementBundle
// ---------------------------------------------------------------------------

test('m373: runColdMountArm / runHudL1Arm delegate to real M243 buildMountirMeasurementBundle (exact sections, frozen copies)', async () => {
  const manifest = makeFormalEnvManifest();
  const results = makeMountirResults();
  const expected = buildMountirMeasurementBundle(results);
  const drivers = createM1FormalWindowDrivers({ prepare: { manifest }, mountir: { results } });
  const cold = await drivers.runColdMountArm({ windowId: 'win-m373' });
  const coldExpected = buildMountirMeasurementBundle(results).coldMount;
  assertDeepFrozen(cold);
  assert.deepEqual(cold, coldExpected);
  assert.equal(cold.frameMs.max, 13.5);
  assert.equal(cold.rowT, 25.4);
  assert.equal(cold.wallToSettled, 47.6);
  assert.equal(cold.syncMs, 5.1);
  assert.notEqual(cold, coldExpected);
  const coldAgain = await drivers.runColdMountArm({});
  assert.deepEqual(coldAgain, cold);
  assert.notEqual(coldAgain, cold, 'each driver invocation returns a fresh frozen copy');

  const hud = await drivers.runHudL1Arm({ windowId: 'win-m373' });
  assertDeepFrozen(hud);
  assert.deepEqual(hud, expected.hudL1);
  assert.equal(hud.kernelStep, 0);
  assert.equal(hud.measureText, 0);
  assert.equal(hud.slotJsMs.median, 0.0135);
  assert.equal(hud.slotJsMs.max, 0.015);
  assert.deepEqual(hud.slotJsMs.samples, [0.012, 0.015, 0.012, 0.015]);
});

test('m373: mountir runner is invoked at most once per window run, receives ctx, and prepareWindow resets the run scope', async () => {
  const manifest = makeFormalEnvManifest();
  const prep = makePrep();
  const calls = [];
  const drivers = createM1FormalWindowDrivers({
    prepare: {
      manifest,
      environment: prep.environment,
      evidenceLayers: prep.evidenceLayers,
      disclosure: prep.disclosure,
    },
    mountir: { runner: async (ctx) => { calls.push(ctx); return makeMountirResults(); } },
  });
  const ctx = { windowId: 'win-run' };
  await drivers.runColdMountArm(ctx);
  await drivers.runHudL1Arm(ctx);
  await drivers.runGlDrawArm(ctx).catch(() => {});
  await drivers.runScrollArm(ctx).catch(() => {});
  assert.equal(calls.length, 1, 'coldMount/hudL1/glDraw/scroll share one run-mountir invocation per window run');
  assert.equal(calls[0], ctx);
  await drivers.prepareWindow(ctx);
  await drivers.runColdMountArm(ctx);
  assert.equal(calls.length, 2, 'prepareWindow starts a new window run scope');
  assert.equal(calls[1], ctx);
});

test('m373: coldMount/hudL1 fail closed on mountir bundle rejections, non-JSON results, runner throws and option violations', async () => {
  const manifest = makeFormalEnvManifest();
  // real M243 builder rejects missing dprEvidence / negative numbers
  const missingEvidence = makeMountirResults();
  delete missingEvidence.dprEvidence;
  await expectDriverError(
    () => createM1FormalWindowDrivers({ prepare: { manifest }, mountir: { results: missingEvidence } }).runColdMountArm({}),
    'mountir-bundle-failed',
    'runColdMountArm',
  );
  const negativeRowT = makeMountirResults();
  negativeRowT.dprEvidence[1].coldMount.rowT = -5;
  await expectDriverError(
    () => createM1FormalWindowDrivers({ prepare: { manifest }, mountir: { results: negativeRowT } }).runHudL1Arm({}),
    'mountir-bundle-failed',
    'runHudL1Arm',
  );
  // strict snapshot rejects NaN / getter / cycle
  const nanResults = makeMountirResults();
  nanResults.dprEvidence[1].coldMount.rowT = Number.NaN;
  await expectDriverError(
    () => createM1FormalWindowDrivers({ prepare: { manifest }, mountir: { results: nanResults } }).runColdMountArm({}),
    'invalid-output',
    'runColdMountArm',
  );
  const hostileResults = makeMountirResults();
  Object.defineProperty(hostileResults, 'browserVersion', { enumerable: true, configurable: true, get() { throw new Error('results getter boom'); } });
  await expectDriverError(
    () => createM1FormalWindowDrivers({ prepare: { manifest }, mountir: { results: hostileResults } }).runColdMountArm({}),
    'invalid-output',
    'runColdMountArm',
  );
  const cyclicResults = makeMountirResults();
  cyclicResults.self = cyclicResults;
  await expectDriverError(
    () => createM1FormalWindowDrivers({ prepare: { manifest }, mountir: { results: cyclicResults } }).runHudL1Arm({}),
    'invalid-output',
    'runHudL1Arm',
  );
  // runner validation
  await expectDriverError(
    () => createM1FormalWindowDrivers({ prepare: { manifest }, mountir: { runner: 'nope' } }).runColdMountArm({}),
    'invalid-option',
    'runColdMountArm',
  );
  const thrown = await expectDriverError(
    () => createM1FormalWindowDrivers({ prepare: { manifest }, mountir: { runner: async () => { throw new Error('mountir runner boom'); } } }).runColdMountArm({}),
    'mountir-runner-threw',
    'runColdMountArm',
  );
  assert.match(thrown.message, /mountir runner boom/);
  await expectDriverError(
    () => createM1FormalWindowDrivers({ prepare: { manifest }, mountir: { results: makeMountirResults(), runner: async () => makeMountirResults() } }).runColdMountArm({}),
    'invalid-option',
    'runColdMountArm',
  );
  await expectDriverError(
    () => createM1FormalWindowDrivers({ prepare: { manifest }, mountir: { results: makeMountirResults(), thresholds: { coldMountFrameMs: 99 } } }).runColdMountArm({}),
    'threshold-override-rejected',
    'runColdMountArm',
  );
  await expectDriverError(
    () => createM1FormalWindowDrivers({ prepare: { manifest }, mountir: { results: makeMountirResults(), bogus: 1 } }).runColdMountArm({}),
    'unexpected-option',
    'runColdMountArm',
  );
});

test('m373: coldMount/hudL1 explicit section/runner overrides validate shapes and fail closed', async () => {
  const cold = makeColdMountSection();
  const coldDrivers = createM1FormalWindowDrivers({ coldMount: { section: cold } });
  const out = await coldDrivers.runColdMountArm({});
  assertDeepFrozen(out);
  assert.deepEqual(out, cold);
  assert.notEqual(out, cold);
  let seenCtx = null;
  const runnerOut = await createM1FormalWindowDrivers({
    coldMount: { runner: async (ctx) => { seenCtx = ctx; return makeColdMountSection(); } },
  }).runColdMountArm({ windowId: 'win-cold-runner' });
  assert.equal(seenCtx.windowId, 'win-cold-runner');
  assert.deepEqual(runnerOut, makeColdMountSection());

  const sql = makeHudL1Section();
  const hudOut = await createM1FormalWindowDrivers({ hudL1: { section: sql } }).runHudL1Arm({});
  assertDeepFrozen(hudOut);
  assert.deepEqual(hudOut, sql);

  const coldMutations = [
    ['frameMs null', { ...makeColdMountSection(), frameMs: null }, 'invalid-output'],
    ['frameMs.max 负值', { ...makeColdMountSection(), frameMs: { max: -1, samples: [1] } }, 'invalid-output'],
    ['frameMs.samples 空数组', { ...makeColdMountSection(), frameMs: { max: 1, samples: [] } }, 'invalid-output'],
    ['缺 rowT', (() => { const c = makeColdMountSection(); delete c.rowT; return c; })(), 'invalid-output'],
    ['wallToSettled 字符串', { ...makeColdMountSection(), wallToSettled: '45.6' }, 'invalid-output'],
    ['缺 syncMs', (() => { const c = makeColdMountSection(); delete c.syncMs; return c; })(), 'invalid-output'],
    ['windowValid 自报', { ...makeColdMountSection(), windowValid: true }, 'window-claim-forbidden'],
    ['capabilities 豁免', { ...makeColdMountSection(), capabilities: { textRendering: false } }, 'forbidden-exemption-field'],
    ['thresholds 覆盖', { ...makeColdMountSection(), thresholds: { coldMountFrameMs: 99 } }, 'threshold-override-rejected'],
    ['snake 别名 row_t', { ...makeColdMountSection(), row_t: 1 }, 'snake-case-alias'],
  ];
  for (const [label, section, expectedCode] of coldMutations) {
    const err = await expectDriverError(() => createM1FormalWindowDrivers({ coldMount: { section } }).runColdMountArm({}), expectedCode, 'runColdMountArm');
    assert.equal(err.driver, 'runColdMountArm', label);
  }
  await expectDriverError(
    () => createM1FormalWindowDrivers({ coldMount: { section: { ...makeColdMountSection(), windowValid: false } } }).runColdMountArm({}),
    'window-claim-forbidden',
    'runColdMountArm',
  );
  await expectDriverError(
    () => createM1FormalWindowDrivers({ coldMount: { section: makeColdMountSection(), runner: async () => makeColdMountSection() } }).runColdMountArm({}),
    'invalid-option',
    'runColdMountArm',
  );
  await expectDriverError(
    () => createM1FormalWindowDrivers({ coldMount: { runner: async () => { throw new Error('cold runner boom'); } } }).runColdMountArm({}),
    'cold-mount-runner-threw',
    'runColdMountArm',
  );
  await expectDriverError(
    () => createM1FormalWindowDrivers({ coldMount: {} }).runColdMountArm({}),
    'missing-dependency',
    'runColdMountArm',
  );
  // hostile getter inside explicit section -> strict snapshot failure
  const hostileSection = makeColdMountSection();
  Object.defineProperty(hostileSection, 'rowT', { enumerable: true, configurable: true, get() { throw new Error('cold getter boom'); } });
  await expectDriverError(
    () => createM1FormalWindowDrivers({ coldMount: { section: hostileSection } }).runColdMountArm({}),
    'invalid-output',
    'runColdMountArm',
  );

  const hudMutations = [
    ['kernelStep 非整数', { ...makeHudL1Section(), kernelStep: 0.5 }],
    ['measureText 负值', { ...makeHudL1Section(), measureText: -1 }],
    ['slotJsMs null', { ...makeHudL1Section(), slotJsMs: null }],
    ['slotJsMs.samples 空数组', { ...makeHudL1Section(), slotJsMs: { median: 0.01, max: 0.02, samples: [] } }],
    ['slotJsMs.median 字符串', { ...makeHudL1Section(), slotJsMs: { median: '0.012', max: 0.02, samples: [0.01] } }],
    ['slotJsMs 缺 samples', { ...makeHudL1Section(), slotJsMs: { median: 0.01, max: 0.02 } }],
  ];
  for (const [label, section] of hudMutations) {
    const err = await expectDriverError(() => createM1FormalWindowDrivers({ hudL1: { section } }).runHudL1Arm({}), 'invalid-output', 'runHudL1Arm');
    assert.equal(err.driver, 'runHudL1Arm', label);
  }
  await expectDriverError(
    () => createM1FormalWindowDrivers({ hudL1: { section: { ...makeHudL1Section(), windowValid: true } } }).runHudL1Arm({}),
    'window-claim-forbidden',
    'runHudL1Arm',
  );
  await expectDriverError(
    () => createM1FormalWindowDrivers({ hudL1: { section: { ...makeHudL1Section(), kernel_step: 0 } } }).runHudL1Arm({}),
    'snake-case-alias',
    'runHudL1Arm',
  );
  await expectDriverError(
    () => createM1FormalWindowDrivers({ hudL1: { runner: async () => { throw new Error('hud runner boom'); } } }).runHudL1Arm({}),
    'hud-l1-runner-threw',
    'runHudL1Arm',
  );
});

// ---------------------------------------------------------------------------
// 4. Visual evidence arms: box / vsChrome / irVsOld
// ---------------------------------------------------------------------------

test('m373: runBoxArm delegates static arm / runner, anchors environment to the manifest and returns frozen copies', async () => {
  const manifest = makeFormalEnvManifest();
  const arm = makeBoxArm(manifest);
  const drivers = createM1FormalWindowDrivers({ prepare: { manifest }, box: { arm } });
  const out = await drivers.runBoxArm({ windowId: 'win-box' });
  assertDeepFrozen(out);
  assert.deepEqual(out, arm);
  assert.notEqual(out, arm);
  assert.equal(out.source, 'chrome-dom-boxes');
  assert.equal(out.perDpr[1].compared, 211, 'measured extra arm fields are preserved');

  // runner injection receives ctx
  let seenCtx = null;
  const runnerOut = await createM1FormalWindowDrivers({
    prepare: { manifest },
    box: { runner: async (ctx) => { seenCtx = ctx; return makeBoxArm(manifest); } },
  }).runBoxArm({ windowId: 'win-box-runner' });
  assert.equal(seenCtx.windowId, 'win-box-runner');
  assert.deepEqual(runnerOut, makeBoxArm(manifest));

  // anchor from prepareWindow (provider-based manifest) works after prepareWindow runs
  const prep = makePrep();
  const driversProvider = createM1FormalWindowDrivers({
    prepare: {
      manifest: async () => makeFormalEnvManifest(),
      environment: prep.environment,
      evidenceLayers: prep.evidenceLayers,
      disclosure: prep.disclosure,
    },
    box: { arm: makeBoxArm(manifest) },
  });
  const anchorErr = await expectDriverError(() => driversProvider.runBoxArm({}), 'missing-dependency', 'runBoxArm');
  assert.match(anchorErr.message, /锚点/);
  await driversProvider.prepareWindow({});
  const afterPrepare = await driversProvider.runBoxArm({});
  assert.equal(afterPrepare.source, 'chrome-dom-boxes');
});

test('m373: runBoxArm mutations fail closed (source/env/perDpr/metrics/text/claims/snake/runner)', async () => {
  const manifest = makeFormalEnvManifest();
  const run = (arm) => createM1FormalWindowDrivers({ prepare: { manifest }, box: { arm } }).runBoxArm({});
  const mutate = (fn) => { const arm = makeBoxArm(manifest); fn(arm); return arm; };
  const cases = [
    ['source 公式自洽', (a) => { a.source = 'formula-self-consistency'; }, 'box-source-invalid'],
    ['缺 environment', (a) => { delete a.environment; }, 'environment-invalid'],
    ['environment 非对象', (a) => { a.environment = 'x'; }, 'environment-invalid'],
    ['environment linux', (a) => { a.environment.os = { platform: 'linux', arch: 'x64' }; }, 'environment-invalid'],
    ['environment 缺字体指纹', (a) => { delete a.environment.fonts; }, 'environment-invalid'],
    ['environment chrome 版本不一致', (a) => { a.environment.chrome.version = '159.0.8154.999'; }, 'environment-mismatch'],
    ['environment GPU 不一致（仍 formal-clean）', (a) => { a.environment.gpu.unmaskedRenderer = 'ANGLE (AMD, AMD Radeon(TM) Graphics (0x00001699) Direct3D11 vs_5_0 ps_5_0, D3D11)'; }, 'environment-mismatch'],
    ['environment viewport 不一致', (a) => { a.environment.viewport = { width: 800, height: 600 }; }, 'environment-mismatch'],
    ['environment dprs 不一致', (a) => { a.environment.dprs = [1, 2, 3]; }, 'environment-mismatch'],
    ['缺 perDpr', (a) => { delete a.perDpr; }, 'invalid-output'],
    ['缺 DPR2', (a) => { delete a.perDpr[2]; }, 'invalid-output'],
    ['perDpr 非对象', (a) => { a.perDpr = []; }, 'invalid-output'],
    ['maxBoxDelta 负值', (a) => { a.perDpr[1].maxBoxDelta = -0.1; }, 'invalid-output'],
    ['rectDiffCount 非整数', (a) => { a.perDpr[1].rectDiffCount = 1.5; }, 'invalid-output'],
    ['onlyReference 字符串', (a) => { a.perDpr[1].onlyReference = '0'; }, 'invalid-output'],
    ['textMismatches>0', (a) => { a.perDpr[1].textMismatches = 2; }, 'text-mismatch'],
    ['textMismatches 非整数', (a) => { a.perDpr[1].textMismatches = 1.5; }, 'invalid-output'],
    ['windowValid 自报', (a) => { a.windowValid = true; }, 'window-claim-forbidden'],
    ['豁免字段 capabilities', (a) => { a.capabilities = { textRendering: false }; }, 'forbidden-exemption-field'],
    ['豁免字段 inkApplicable', (a) => { a.inkApplicable = false; }, 'forbidden-exemption-field'],
    ['thresholds 覆盖', (a) => { a.thresholds = { box: 99 }; }, 'threshold-override-rejected'],
    ['snake 别名 per_dpr', (a) => { a.per_dpr = a.perDpr; delete a.perDpr; }, 'snake-case-alias'],
    ['perDpr snake 别名 max_box_delta', (a) => { a.perDpr[1].max_box_delta = 0.25; }, 'snake-case-alias'],
  ];
  for (const [label, fn, expectedCode] of cases) {
    await expectDriverError(() => run(mutate(fn)), expectedCode, 'runBoxArm');
    void label;
  }
  // hostile getter + runner throw + conflicting sources
  const hostile = makeBoxArm(manifest);
  Object.defineProperty(hostile, 'source', { enumerable: true, configurable: true, get() { throw new Error('box getter boom'); } });
  const errGetter = await expectDriverError(() => run(hostile), 'invalid-output', 'runBoxArm');
  assert.ok(errGetter.details.errors.some((e) => e.code === 'unreadable-field'));
  await expectDriverError(
    () => createM1FormalWindowDrivers({ prepare: { manifest }, box: { runner: async () => { throw new Error('box runner boom'); } } }).runBoxArm({}),
    'box-runner-threw',
    'runBoxArm',
  );
  await expectDriverError(
    () => createM1FormalWindowDrivers({ prepare: { manifest }, box: {} }).runBoxArm({}),
    'missing-dependency',
    'runBoxArm',
  );
  await expectDriverError(
    () => createM1FormalWindowDrivers({ prepare: { manifest }, box: { arm: makeBoxArm(manifest), runner: async () => makeBoxArm(manifest) } }).runBoxArm({}),
    'invalid-option',
    'runBoxArm',
  );
  await expectDriverError(
    () => createM1FormalWindowDrivers({ prepare: { manifest }, box: { arm: makeBoxArm(manifest), thresholds: {} } }).runBoxArm({}),
    'threshold-override-rejected',
    'runBoxArm',
  );
});

test('m373: runVsChromeArm delegates officialGolden input to real M335 buildOfficialGoldenVsChromeArm and returns its exact arm', async () => {
  const manifest = makeFormalEnvManifest();
  const og = makeOfficialGoldenInput(manifest);
  const expected = buildOfficialGoldenVsChromeArm(cloneJson(og));
  const drivers = createM1FormalWindowDrivers({ prepare: { manifest }, vsChrome: { officialGolden: og } });
  const out = await drivers.runVsChromeArm({ windowId: 'win-vs' });
  assertDeepFrozen(out);
  assert.deepEqual(out, cloneJson(expected));
  assert.equal(out.goldenKind, 'official-golden');
  assert.equal(out.goldenProvenance, 'official-chrome');
  assert.equal(out.goldenSource, GOLDEN_SOURCE);
  assert.equal(out.goldenCorpusHash, CORPUS_HASH);
  assert.deepEqual(out.goldenEnvironment, manifest);
  assert.notEqual(out, expected);

  // direct raw arm + runner paths are validated and returned as frozen copies
  const arm = makeVsChromeArm(manifest);
  const direct = await createM1FormalWindowDrivers({ prepare: { manifest }, vsChrome: { arm } }).runVsChromeArm({});
  assert.deepEqual(direct, arm);
  assert.notEqual(direct, arm);
  let seenCtx = null;
  const viaRunner = await createM1FormalWindowDrivers({
    prepare: { manifest },
    vsChrome: { runner: async (ctx) => { seenCtx = ctx; return makeVsChromeArm(manifest); } },
  }).runVsChromeArm({ windowId: 'win-vs-runner' });
  assert.equal(seenCtx.windowId, 'win-vs-runner');
  assert.equal(viaRunner.goldenKind, 'official-golden');
});

test('m373: runVsChromeArm officialGolden input failures are structured (corpus/goldenKind/env/perDpr/missing/unknown)', async () => {
  const manifest = makeFormalEnvManifest();
  const run = (og) => createM1FormalWindowDrivers({ prepare: { manifest }, vsChrome: { officialGolden: og } }).runVsChromeArm({});
  const mutateOg = (fn) => { const og = makeOfficialGoldenInput(manifest); fn(og); return og; };
  const cases = [
    ['corpusHash 缺失（M335 builder 输出 null）', (og) => { delete og.manifest.corpusHash; }, 'golden-corpus-hash-missing'],
    ['manifest goldenKind=dom-mirror', (og) => { og.manifest.goldenKind = 'dom-mirror'; }, 'official-golden-arm-invalid'],
    ['manifest goldenProvenance=dom-mirror', (og) => { og.manifest.goldenProvenance = 'dom-mirror'; }, 'official-golden-arm-invalid'],
    ['manifest goldenSource 缺失', (og) => { delete og.manifest.goldenSource; }, 'official-golden-arm-invalid'],
    ['manifest corpusHash 非 64-hex', (og) => { og.manifest.corpusHash = 'not-a-hash'; }, 'official-golden-arm-invalid'],
    ['environment 非 formal-clean (linux)', (og) => { og.environment = makeLinuxReferenceEnvManifest(); }, 'official-golden-arm-invalid'],
    ['environment 缺字体指纹', (og) => { delete og.environment.fonts; }, 'official-golden-arm-invalid'],
    ['perDprMetrics 缺 DPR2', (og) => { delete og.perDprMetrics[2]; }, 'official-golden-arm-invalid'],
    ['perDprMetrics paint 负值', (og) => { og.perDprMetrics[1].paint = -0.01; }, 'official-golden-arm-invalid'],
    ['perDprMetrics inkMass 缺失', (og) => { delete og.perDprMetrics[2].inkMass; }, 'official-golden-arm-invalid'],
    ['perDprMetrics textRectsCount=0', (og) => { og.perDprMetrics[1].textRectsCount = 0; }, 'official-golden-arm-invalid'],
    ['perDprMetrics textRectsCount 缺失', (og) => { delete og.perDprMetrics[2].textRectsCount; }, 'official-golden-arm-invalid'],
    ['perDprMetrics blob 非整数', (og) => { og.perDprMetrics[1].blob = 1.5; }, 'official-golden-arm-invalid'],
    ['perDprMetrics 非对象', (og) => { og.perDprMetrics = 'x'; }, 'official-golden-arm-invalid'],
  ];
  for (const [label, fn, expectedCode] of cases) {
    await expectDriverError(() => run(mutateOg(fn)), expectedCode, 'runVsChromeArm');
    void label;
  }
  await expectDriverError(() => run(mutateOg((og) => { delete og.perDprMetrics; })), 'missing-dependency', 'runVsChromeArm');
  await expectDriverError(() => run(mutateOg((og) => { og.bogus = 1; })), 'unexpected-option', 'runVsChromeArm');
  await expectDriverError(() => run(mutateOg((og) => { og.thresholds = { ink: 99 }; })), 'threshold-override-rejected', 'runVsChromeArm');
  await expectDriverError(() => run(null), 'invalid-dependency', 'runVsChromeArm');
  // formal-clean environment that differs from the manifest anchor -> environment-mismatch
  const mismatchOg = makeOfficialGoldenInput(manifest);
  mismatchOg.environment.gpu.unmaskedRenderer = 'ANGLE (AMD, AMD Radeon(TM) Graphics (0x00001699) Direct3D11 vs_5_0 ps_5_0, D3D11)';
  await expectDriverError(() => run(mismatchOg), 'environment-mismatch', 'runVsChromeArm');
  // officialGolden + arm / runner are conflicting sources
  await expectDriverError(
    () => createM1FormalWindowDrivers({ prepare: { manifest }, vsChrome: { officialGolden: makeOfficialGoldenInput(manifest), arm: makeVsChromeArm(manifest) } }).runVsChromeArm({}),
    'invalid-option',
    'runVsChromeArm',
  );
  await expectDriverError(
    () => createM1FormalWindowDrivers({ prepare: { manifest }, vsChrome: { officialGolden: makeOfficialGoldenInput(manifest), runner: async () => makeVsChromeArm(manifest) } }).runVsChromeArm({}),
    'invalid-option',
    'runVsChromeArm',
  );
  // M382: officialGoldenCorpus + any other vsChrome source is a conflicting source.
  await expectDriverError(
    () => createM1FormalWindowDrivers({
      prepare: { manifest },
      vsChrome: {
        officialGolden: makeOfficialGoldenInput(manifest),
        officialGoldenCorpus: { manifest: makeOfficialGoldenManifest(), environment: cloneJson(manifest), entries: [], pixelmatch: () => 0 },
      },
    }).runVsChromeArm({}),
    'invalid-option',
    'runVsChromeArm',
  );
  await expectDriverError(
    () => createM1FormalWindowDrivers({ prepare: { manifest }, vsChrome: { arm: makeVsChromeArm(manifest), officialGoldenCorpus: {} } }).runVsChromeArm({}),
    'invalid-option',
    'runVsChromeArm',
  );
});

test('m373: runVsChromeArm raw arm mutations fail closed (golden provenance/kind/env/metrics/ink-unmeasured/snake/claims)', async () => {
  const manifest = makeFormalEnvManifest();
  const run = (arm) => createM1FormalWindowDrivers({ prepare: { manifest }, vsChrome: { arm } }).runVsChromeArm({});
  const mutate = (fn) => { const arm = makeVsChromeArm(manifest); fn(arm); return arm; };
  const cases = [
    ['goldenProvenance=dom-mirror', (a) => { a.goldenProvenance = 'dom-mirror'; }, 'golden-provenance-invalid'],
    ['goldenProvenance 缺失', (a) => { delete a.goldenProvenance; }, 'golden-provenance-invalid'],
    ['goldenKind=dom-mirror', (a) => { a.goldenKind = 'dom-mirror'; }, 'golden-kind-invalid'],
    ['goldenKind 缺失', (a) => { delete a.goldenKind; }, 'golden-kind-missing'],
    ['goldenKind 非字符串', (a) => { a.goldenKind = true; }, 'golden-kind-invalid'],
    ['goldenCorpusHash null', (a) => { a.goldenCorpusHash = null; }, 'golden-corpus-hash-missing'],
    ['goldenCorpusHash 缺失', (a) => { delete a.goldenCorpusHash; }, 'golden-corpus-hash-missing'],
    ['goldenSource 缺失', (a) => { delete a.goldenSource; }, 'invalid-output'],
    ['goldenSource 非字符串', (a) => { a.goldenSource = 42; }, 'invalid-output'],
    ['goldenEnvironment 缺失', (a) => { delete a.goldenEnvironment; }, 'environment-invalid'],
    ['goldenEnvironment linux', (a) => { a.goldenEnvironment.os = { platform: 'linux', arch: 'x64' }; }, 'environment-invalid'],
    ['goldenEnvironment GPU SwiftShader', (a) => { a.goldenEnvironment.gpu.unmaskedRenderer = 'ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device (Subzero) (0x0000C0DE)), SwiftShader driver)'; }, 'environment-invalid'],
    ['goldenEnvironment chrome 不一致', (a) => { a.goldenEnvironment.chrome.version = '159.0.8154.999'; }, 'environment-mismatch'],
    ['缺 perDpr', (a) => { delete a.perDpr; }, 'invalid-output'],
    ['缺 DPR2', (a) => { delete a.perDpr[2]; }, 'invalid-output'],
    ['paint 负值', (a) => { a.perDpr[1].paint = -0.001; }, 'invalid-output'],
    ['blob 非整数', (a) => { a.perDpr[1].blob = 1.5; }, 'invalid-output'],
    ['ink 字符串', (a) => { a.perDpr[2].ink = '0.1'; }, 'invalid-output'],
    ['inkMass 缺失', (a) => { delete a.perDpr[1].inkMass; }, 'invalid-output'],
    ['textRectsCount=0', (a) => { a.perDpr[1].textRectsCount = 0; }, 'ink-unmeasured'],
    ['textRectsCount 缺失', (a) => { delete a.perDpr[1].textRectsCount; }, 'ink-unmeasured'],
    ['evaluatedInkMassBands=0', (a) => { a.perDpr[2].evaluatedInkMassBands = 0; }, 'ink-unmeasured'],
    ['evaluatedInkMassBands 非整数', (a) => { a.perDpr[1].evaluatedInkMassBands = 1.5; }, 'invalid-output'],
    ['textMismatches=1', (a) => { a.perDpr[1].textMismatches = 1; }, 'text-mismatch'],
    ['豁免字段 inkApplicable', (a) => { a.inkApplicable = false; }, 'forbidden-exemption-field'],
    ['windowValid 自报', (a) => { a.windowValid = true; }, 'window-claim-forbidden'],
    ['thresholds 覆盖', (a) => { a.thresholds = { vsChrome: { ink: 99 } }; }, 'threshold-override-rejected'],
    ['snake 别名 golden_kind', (a) => { a.golden_kind = 'official-golden'; }, 'snake-case-alias'],
    ['snake 别名 per_dpr', (a) => { a.per_dpr = a.perDpr; }, 'snake-case-alias'],
    ['perDpr snake 别名 ink_mass', (a) => { a.perDpr[1].ink_mass = 0.1; }, 'snake-case-alias'],
  ];
  for (const [label, fn, expectedCode] of cases) {
    await expectDriverError(() => run(mutate(fn)), expectedCode, 'runVsChromeArm');
    void label;
  }
  await expectDriverError(
    () => createM1FormalWindowDrivers({ prepare: { manifest }, vsChrome: { runner: async () => { throw new Error('vs runner boom'); } } }).runVsChromeArm({}),
    'vs-chrome-runner-threw',
    'runVsChromeArm',
  );
  // runner(ctx) 路径同样强制 goldenCorpusHash/goldenSource 存在且非空（P2-1）
  await expectDriverError(
    () => createM1FormalWindowDrivers({
      prepare: { manifest },
      vsChrome: {
        runner: async () => {
          const a = makeVsChromeArm(manifest);
          delete a.goldenCorpusHash;
          return a;
        },
      },
    }).runVsChromeArm({}),
    'golden-corpus-hash-missing',
    'runVsChromeArm',
  );
  await expectDriverError(
    () => createM1FormalWindowDrivers({
      prepare: { manifest },
      vsChrome: {
        runner: async () => {
          const a = makeVsChromeArm(manifest);
          delete a.goldenSource;
          return a;
        },
      },
    }).runVsChromeArm({}),
    'invalid-output',
    'runVsChromeArm',
  );
});

test('m373: runIrVsOldArm validates old-pipeline settled arm + environment and fails closed on mutations', async () => {
  const manifest = makeFormalEnvManifest();
  const arm = makeIrVsOldArm(manifest);
  const drivers = createM1FormalWindowDrivers({ prepare: { manifest }, irVsOld: { arm } });
  const out = await drivers.runIrVsOldArm({ windowId: 'win-ir' });
  assertDeepFrozen(out);
  assert.deepEqual(out, arm);
  assert.notEqual(out, arm);
  let seenCtx = null;
  await createM1FormalWindowDrivers({
    prepare: { manifest },
    irVsOld: { runner: async (ctx) => { seenCtx = ctx; return makeIrVsOldArm(manifest); } },
  }).runIrVsOldArm({ windowId: 'win-ir-runner' });
  assert.equal(seenCtx.windowId, 'win-ir-runner');

  const run = (a) => createM1FormalWindowDrivers({ prepare: { manifest }, irVsOld: { arm: a } }).runIrVsOldArm({});
  const mutate = (fn) => { const a = makeIrVsOldArm(manifest); fn(a); return a; };
  const cases = [
    ['arm=l1-self', (a) => { a.arm = 'l1-self'; }, 'irvsold-arm-invalid'],
    ['arm 缺失', (a) => { delete a.arm; }, 'irvsold-arm-invalid'],
    ['settled=false', (a) => { a.settled = false; }, 'irvsold-not-settled'],
    ['settled 缺失', (a) => { delete a.settled; }, 'irvsold-not-settled'],
    ['environment 缺失', (a) => { delete a.environment; }, 'environment-invalid'],
    ['environment os=linux', (a) => { a.environment.os = { platform: 'linux', arch: 'x64' }; }, 'environment-invalid'],
    ['environment chrome 不一致', (a) => { a.environment.chrome.version = '159.0.8154.999'; }, 'environment-mismatch'],
    ['perDpr 缺失', (a) => { delete a.perDpr; }, 'invalid-output'],
    ['缺 DPR2', (a) => { delete a.perDpr[2]; }, 'invalid-output'],
    ['deltaGt4 非整数', (a) => { a.perDpr[1].deltaGt4 = 1.5; }, 'invalid-output'],
    ['maxDelta 负值', (a) => { a.perDpr[2].maxDelta = -1; }, 'invalid-output'],
    ['snake 别名 delta_gt4', (a) => { a.perDpr[1].delta_gt4 = 0; }, 'snake-case-alias'],
    ['snake 别名 per_dpr', (a) => { a.per_dpr = a.perDpr; }, 'snake-case-alias'],
    ['windowValid 自报', (a) => { a.windowValid = true; }, 'window-claim-forbidden'],
    ['thresholds 覆盖', (a) => { a.thresholds = {}; }, 'threshold-override-rejected'],
  ];
  for (const [label, fn, expectedCode] of cases) {
    await expectDriverError(() => run(mutate(fn)), expectedCode, 'runIrVsOldArm');
    void label;
  }
  await expectDriverError(
    () => createM1FormalWindowDrivers({ prepare: { manifest }, irVsOld: { runner: async () => { throw new Error('ir runner boom'); } } }).runIrVsOldArm({}),
    'ir-vs-old-runner-threw',
    'runIrVsOldArm',
  );
  await expectDriverError(
    () => createM1FormalWindowDrivers({ prepare: { manifest }, irVsOld: { arm: makeIrVsOldArm(manifest), runner: async () => makeIrVsOldArm(manifest) } }).runIrVsOldArm({}),
    'invalid-option',
    'runIrVsOldArm',
  );
});

// ---------------------------------------------------------------------------
// 5. glDraw / scroll arms (explicit formal sections or mountIR-derived)
// ---------------------------------------------------------------------------

test('m373: runGlDrawArm accepts explicit formal 4-tier sections / runner and fails closed on mutations and mountIR partial arms', async () => {
  const manifest = makeFormalEnvManifest();
  const section = makeGlDraw();
  const drivers = createM1FormalWindowDrivers({ glDraw: { section } });
  const out = await drivers.runGlDrawArm({ windowId: 'win-gl' });
  assertDeepFrozen(out);
  assert.deepEqual(out, section);
  assert.notEqual(out, section);
  assert.equal(out.counting.threeExcluded, true);
  let seenCtx = null;
  await createM1FormalWindowDrivers({
    glDraw: { runner: async (ctx) => { seenCtx = ctx; return makeGlDraw(); } },
  }).runGlDrawArm({ windowId: 'win-gl-runner' });
  assert.equal(seenCtx.windowId, 'win-gl-runner');

  const run = (s) => createM1FormalWindowDrivers({ glDraw: { section: s } }).runGlDrawArm({});
  const mutate = (fn) => { const s = makeGlDraw(); fn(s); return s; };
  const cases = [
    ['battleTwoBackdrops=null', (s) => { s.battleTwoBackdrops = null; }, 'gl-draw-not-measured'],
    ['scrollPrebakedBackdrop=null', (s) => { s.scrollPrebakedBackdrop = null; }, 'gl-draw-not-measured'],
    ['scrollLiveBackdrop=null', (s) => { s.scrollLiveBackdrop = null; }, 'gl-draw-not-measured'],
    ['缺 battleNoBackdrop', (s) => { delete s.battleNoBackdrop; }, 'invalid-output'],
    ['battleNoBackdrop 字符串', (s) => { s.battleNoBackdrop = '12'; }, 'invalid-output'],
    ['battleNoBackdrop 负值', (s) => { s.battleNoBackdrop = -1; }, 'invalid-output'],
    ['counting.threeExcluded=false', (s) => { s.counting.threeExcluded = false; }, 'gl-three-not-excluded'],
    ['counting.threeExcluded 字符串', (s) => { s.counting.threeExcluded = 'true'; }, 'invalid-output'],
    ['counting 非对象', (s) => { s.counting = 'x'; }, 'invalid-output'],
    ['windowValid 自报', (s) => { s.windowValid = true; }, 'window-claim-forbidden'],
    ['thresholds 覆盖', (s) => { s.thresholds = { glDraw: { battleNoBackdrop: 99 } }; }, 'threshold-override-rejected'],
    ['snake 别名 battle_no_backdrop', (s) => { s.battle_no_backdrop = 12; }, 'snake-case-alias'],
    ['counting snake 别名 three_excluded', (s) => { s.counting.three_excluded = true; }, 'snake-case-alias'],
  ];
  for (const [label, fn, expectedCode] of cases) {
    await expectDriverError(() => run(mutate(fn)), expectedCode, 'runGlDrawArm');
    void label;
  }
  await expectDriverError(
    () => createM1FormalWindowDrivers({ glDraw: { runner: async () => { throw new Error('gl runner boom'); } } }).runGlDrawArm({}),
    'gl-draw-runner-threw',
    'runGlDrawArm',
  );
  await expectDriverError(
    () => createM1FormalWindowDrivers({ glDraw: { section: makeGlDraw(), runner: async () => makeGlDraw() } }).runGlDrawArm({}),
    'invalid-option',
    'runGlDrawArm',
  );
  await expectDriverError(
    () => createM1FormalWindowDrivers({ glDraw: {} }).runGlDrawArm({}),
    'missing-dependency',
    'runGlDrawArm',
  );
  // mountIR derived: results.m1GlArm absent -> evaluateM1GlArm section null -> fail closed
  const errDerived = await expectDriverError(
    () => createM1FormalWindowDrivers({ prepare: { manifest }, mountir: { results: makeMountirResults() } }).runGlDrawArm({}),
    'gl-draw-not-measured',
    'runGlDrawArm',
  );
  assert.match(errDerived.message, /m1GlArm|evaluateM1GlArm/);
});

test('m373: runScrollArm accepts explicit formal sections / runner and fails closed on not-measured nulls and mutations', async () => {
  const manifest = makeFormalEnvManifest();
  const section = makeScroll();
  const drivers = createM1FormalWindowDrivers({ scroll: { section } });
  const out = await drivers.runScrollArm({ windowId: 'win-scroll' });
  assertDeepFrozen(out);
  assert.deepEqual(out, section);
  assert.notEqual(out, section);
  let seenCtx = null;
  await createM1FormalWindowDrivers({
    scroll: { runner: async (ctx) => { seenCtx = ctx; return makeScroll(); } },
  }).runScrollArm({ windowId: 'win-scroll-runner' });
  assert.equal(seenCtx.windowId, 'win-scroll-runner');

  const run = (s) => createM1FormalWindowDrivers({ scroll: { section: s } }).runScrollArm({});
  const mutate = (fn) => { const s = makeScroll(); fn(s); return s; };
  const cases = [
    ['liveBackdrop.drawMsMean=null', (s) => { s.liveBackdrop.drawMsMean = null; }, 'scroll-not-measured'],
    ['prebakedBackdrop.drawMsMean=null', (s) => { s.prebakedBackdrop.drawMsMean = null; }, 'scroll-not-measured'],
    ['gpuMs=null', (s) => { s.gpuMs = null; }, 'scroll-not-measured'],
    ['frameIntervalP95=null', (s) => { s.frameIntervalP95 = null; }, 'scroll-not-measured'],
    ['缺 liveBackdrop', (s) => { delete s.liveBackdrop; }, 'invalid-output'],
    ['prebakedBackdrop drawMsMean 负值', (s) => { s.prebakedBackdrop.drawMsMean = -0.1; }, 'invalid-output'],
    ['缺 gpuMs', (s) => { delete s.gpuMs; }, 'invalid-output'],
    ['frameIntervalP95 字符串', (s) => { s.frameIntervalP95 = '20'; }, 'invalid-output'],
    ['windowValid 自报', (s) => { s.windowValid = true; }, 'window-claim-forbidden'],
    ['thresholds 覆盖', (s) => { s.thresholds = { scrollDrawMsMean: { liveBackdrop: 99 } }; }, 'threshold-override-rejected'],
    ['snake 别名 live_backdrop', (s) => { s.live_backdrop = s.liveBackdrop; }, 'snake-case-alias'],
    ['segment snake 别名 draw_ms_mean', (s) => { s.liveBackdrop.draw_ms_mean = 1.4; }, 'snake-case-alias'],
  ];
  for (const [label, fn, expectedCode] of cases) {
    await expectDriverError(() => run(mutate(fn)), expectedCode, 'runScrollArm');
    void label;
  }
  await expectDriverError(
    () => createM1FormalWindowDrivers({ scroll: { runner: async () => { throw new Error('scroll runner boom'); } } }).runScrollArm({}),
    'scroll-runner-threw',
    'runScrollArm',
  );
  await expectDriverError(
    () => createM1FormalWindowDrivers({ scroll: { section: makeScroll(), runner: async () => makeScroll() } }).runScrollArm({}),
    'invalid-option',
    'runScrollArm',
  );
  await expectDriverError(
    () => createM1FormalWindowDrivers({ scroll: {} }).runScrollArm({}),
    'missing-dependency',
    'runScrollArm',
  );
  // mountIR derived: scroll section exists but live/prebaked backdrop drawMsMean are null -> reject
  const results = makeMountirResults({ withScroll: true });
  const bundleScroll = buildMountirMeasurementBundle(results).scroll;
  assert.ok(bundleScroll !== null);
  assert.equal(bundleScroll.liveBackdrop.drawMsMean, null);
  await expectDriverError(
    () => createM1FormalWindowDrivers({ prepare: { manifest }, mountir: { results } }).runScrollArm({}),
    'scroll-not-measured',
    'runScrollArm',
  );
  // mountIR results without scroll stats -> buildM1ScrollSection null -> scroll-not-measured
  await expectDriverError(
    () => createM1FormalWindowDrivers({ prepare: { manifest }, mountir: { results: makeMountirResults() } }).runScrollArm({}),
    'scroll-not-measured',
    'runScrollArm',
  );
});

// ---------------------------------------------------------------------------
// 6. readOuterMeta -> raw object / JSON path, strict single-read snapshot
// ---------------------------------------------------------------------------

test('m373: readOuterMeta reads an object exactly once (stateful getter), returns a frozen independent copy, never fabricates window claims', async () => {
  let reads = 0;
  const raw = makeGreenOuterMeta();
  Object.defineProperty(raw, 'windowValid', {
    enumerable: true,
    configurable: true,
    get() { reads += 1; return true; },
  });
  const drivers = createM1FormalWindowDrivers({ outerMeta: raw });
  const result = await drivers.readOuterMeta({});
  assert.equal(reads, 1, 'each outerMeta field must be read exactly once');
  assert.deepEqual(result, makeGreenOuterMeta());
  assertDeepFrozen(result);
  assert.notEqual(result, raw);
  // Later getter flip cannot alter the snapshot already returned; a second call performs a fresh single read.
  Object.defineProperty(raw, 'windowValid', {
    enumerable: true,
    configurable: true,
    get() { reads += 1; return false; },
  });
  assert.equal(result.windowValid, true);
  const second = await drivers.readOuterMeta({});
  assert.equal(reads, 2);
  assert.equal(second.windowValid, false);
  // A dirty-window outerMeta is returned verbatim as a raw snapshot; the
  // clean-window verdict is adjudicated by M369 verifyM1WindowOuterMeta, never here.
  const dirty = makeGreenOuterMeta({ preChromeCount: 2, windowValidFailedChecks: ['preChromeCountZero'] });
  const dirtyOut = await createM1FormalWindowDrivers({ outerMeta: dirty }).readOuterMeta({});
  assert.equal(dirtyOut.preChromeCount, 2);
  assert.equal(dirtyOut.windowValid, true);
  assert.deepEqual(dirtyOut.windowValidFailedChecks, ['preChromeCountZero']);
});

test('m373: readOuterMeta reads a JSON path once via the injected reader (outerMetaPath / outerMeta string, BOM tolerated)', async () => {
  const meta = makeGreenOuterMeta({ preChromeCount: 0 });
  const calls = [];
  const reader = (filePath) => {
    calls.push(filePath);
    if (filePath === 'virtual://bad.json') return '{ not json';
    if (filePath === 'virtual://bom.json') return `\uFEFF${JSON.stringify(meta)}`;
    if (filePath === 'virtual://throws.json') throw new Error('reader boom');
    if (filePath === 'virtual://nonstring.json') return 42;
    if (filePath === 'virtual://array.json') return '[1,2,3]';
    if (filePath === 'virtual://null.json') return 'null';
    return JSON.stringify(meta);
  };
  const byPath = createM1FormalWindowDrivers({ outerMetaPath: 'virtual://outerMeta.json', outerMetaReadFile: reader });
  const r1 = await byPath.readOuterMeta({});
  assert.deepEqual(r1, meta);
  assertDeepFrozen(r1);
  assert.deepEqual(calls, ['virtual://outerMeta.json']);
  const byString = createM1FormalWindowDrivers({ outerMeta: 'virtual://outerMeta.json', outerMetaReadFile: reader });
  const r2 = await byString.readOuterMeta({});
  assert.deepEqual(r2, meta);
  const r3 = await createM1FormalWindowDrivers({ outerMetaPath: 'virtual://bom.json', outerMetaReadFile: reader }).readOuterMeta({});
  assert.equal(r3.windowValid, true);
  await expectDriverError(
    () => createM1FormalWindowDrivers({ outerMetaPath: 'virtual://bad.json', outerMetaReadFile: reader }).readOuterMeta({}),
    'outer-meta-parse-failed',
    'readOuterMeta',
  );
  const errRead = await expectDriverError(
    () => createM1FormalWindowDrivers({ outerMetaPath: 'virtual://throws.json', outerMetaReadFile: reader }).readOuterMeta({}),
    'outer-meta-read-failed',
    'readOuterMeta',
  );
  assert.match(errRead.message, /reader boom/);
  await expectDriverError(
    () => createM1FormalWindowDrivers({ outerMetaPath: 'virtual://nonstring.json', outerMetaReadFile: reader }).readOuterMeta({}),
    'outer-meta-read-failed',
    'readOuterMeta',
  );
  await expectDriverError(
    () => createM1FormalWindowDrivers({ outerMetaPath: 'virtual://array.json', outerMetaReadFile: reader }).readOuterMeta({}),
    'outer-meta-invalid',
    'readOuterMeta',
  );
  await expectDriverError(
    () => createM1FormalWindowDrivers({ outerMetaPath: 'virtual://null.json', outerMetaReadFile: reader }).readOuterMeta({}),
    'outer-meta-invalid',
    'readOuterMeta',
  );
  // Default reader: a missing path fails closed without writing anything.
  const missing = path.join(os.tmpdir(), `m373-missing-${process.pid}-${Date.now()}.json`);
  await expectDriverError(
    () => createM1FormalWindowDrivers({ outerMetaPath: missing }).readOuterMeta({}),
    'outer-meta-read-failed',
    'readOuterMeta',
  );
});

test('m373: readOuterMeta rejects non-plain / non-JSON / hostile outerMeta fail-closed (no fabrication, no raw throw)', async () => {
  const hostileCases = [
    ['throwing getter', (() => { const o = makeGreenOuterMeta(); Object.defineProperty(o, 'probes', { enumerable: true, configurable: true, get() { throw new Error('getter boom'); } }); return o; })()],
    ['NaN', (() => { const o = makeGreenOuterMeta(); o.bad = Number.NaN; return o; })()],
    ['Infinity', (() => { const o = makeGreenOuterMeta(); o.bad = Number.POSITIVE_INFINITY; return o; })()],
    ['undefined', (() => { const o = makeGreenOuterMeta(); o.bad = undefined; return o; })()],
    ['function', (() => { const o = makeGreenOuterMeta(); o.fn = () => 1; return o; })()],
    ['cycle', (() => { const o = makeGreenOuterMeta(); const c = {}; c.self = c; o.cycle = c; return o; })()],
    ['Date', (() => { const o = makeGreenOuterMeta(); o.date = new Date(); return o; })()],
    ['null prototype', (() => { const o = makeGreenOuterMeta(); o.nullProto = Object.create(null); return o; })()],
    ['__proto__ own key', (() => { const o = makeGreenOuterMeta(); Object.defineProperty(o, '__proto__', { value: { polluted: true }, enumerable: true, configurable: true }); return o; })()],
    ['symbol key', (() => { const o = makeGreenOuterMeta(); o[Symbol('s')] = 1; return o; })()],
    ['sparse array', (() => { const o = makeGreenOuterMeta(); o.arr = [1, , 3]; return o; })()],
  ];
  for (const [label, raw] of hostileCases) {
    const err = await expectDriverError(
      () => createM1FormalWindowDrivers({ outerMeta: raw }).readOuterMeta({}),
      'outer-meta-invalid',
      'readOuterMeta',
    );
    assert.ok(Array.isArray(err.details.errors) && err.details.errors.length > 0, label);
  }
});

// ---------------------------------------------------------------------------
// 7. Direct chain: driver outputs assemble through M347 + M1 producer + evaluator
// ---------------------------------------------------------------------------

test('m373: driver outputs assemble directly through M347 / M1 producer / M1 evaluator 17/17（合成夹具，明确非实测）', async () => {
  const { deps } = makeFullDeps();
  const drivers = createM1FormalWindowDrivers(deps);
  const ctx = { windowId: 'win-m373-direct', inWindow: false, phaseId: 'pre-lock-prep', timeoutMs: 300000 };
  const prep = await drivers.prepareWindow(ctx);
  const coldMount = await drivers.runColdMountArm(ctx);
  const hudL1 = await drivers.runHudL1Arm(ctx);
  const boxArm = await drivers.runBoxArm(ctx);
  const vsChromeArm = await drivers.runVsChromeArm(ctx);
  const irVsOldArm = await drivers.runIrVsOldArm(ctx);
  const glDraw = await drivers.runGlDrawArm(ctx);
  const scroll = await drivers.runScrollArm(ctx);
  const outerMeta = await drivers.readOuterMeta(ctx);

  const assembled = assembleM1FormalMeasurementBundle({
    outerMeta,
    generatedAt: FIXED_GENERATED_AT,
    manifest: prep.manifest,
    box: boxArm,
    vsChrome: vsChromeArm,
    irVsOld: irVsOldArm,
    coldMount,
    hudL1,
    glDraw,
    scroll,
    environment: prep.environment,
    evidenceLayers: prep.evidenceLayers,
    disclosure: prep.disclosure,
  });
  assert.equal(assembled.ok, true, JSON.stringify(assembled.errors));
  assert.equal(assembled.bundle.schemaVersion, 'audit-m1-measurement-bundle/1');
  assert.equal(assembled.bundle.coldMount.frameMs.max, 13.5);
  assert.equal(assembled.bundle.vsChrome.ink, 0.1);
  assert.equal(assembled.bundle.box.maxBoxDelta, 0.25);
  assert.deepEqual(assembled.bundle.glDraw, makeGlDraw());
  assert.deepEqual(assembled.bundle.scroll, makeScroll());

  const produced = produceM1FormalGateReport({
    outerMeta: assembled.outerMeta,
    bundle: assembled.bundle,
    generatedAt: FIXED_GENERATED_AT,
  });
  assert.equal(produced.ok, true, JSON.stringify(produced.errors));
  assert.equal(produced.schema.ok, true, JSON.stringify(produced.schema.errors));
  assert.equal(produced.verdict.formalPass, true, JSON.stringify(produced.verdict.rejectedReasons));
  assert.equal(produced.verdict.summary.passedCount, M1_FORMAL_REQUIRED_GATE_COUNT);
  assert.equal(produced.verdict.window.source, 'outerMeta-verified');
  assert.deepEqual(produced.report.evidenceLayers.measured, [SYNTHETIC_DISCLAIMER]);

  const direct = evaluateM1FormalGateReport(produced.report);
  assert.equal(direct.formalPass, true);
  assert.equal(direct.summary.totalCount, 17);
  assert.equal(direct.summary.passedCount, 17);
  assert.deepEqual(direct.rejectedReasons, []);
});

// ---------------------------------------------------------------------------
// 8. End-to-end with the real M369 runM1FormalWindow (synthetic non-measured)
// ---------------------------------------------------------------------------

test('m373: 端到端——真实 M369 runM1FormalWindow 串本绑定层 + M347 装配 + M1 producer + M1 evaluator（合成夹具，明确非实测）', async () => {
  const { deps } = makeFullDeps();
  const drivers = createM1FormalWindowDrivers(deps);
  const plan = buildM1WindowPlan({ drivers, windowId: 'win-m373-e2e' });
  assert.equal(plan.ok, true, JSON.stringify(plan.errors));
  assert.equal(plan.ready, true);
  assert.deepEqual(plan.drivers.missing, []);

  const result = await runM1FormalWindow({
    dryRun: false,
    generatedAt: FIXED_GENERATED_AT,
    windowId: 'win-m373-e2e',
    drivers,
  });
  assert.equal(result.ok, true, JSON.stringify(result.errors));
  assert.equal(result.executed, true);
  assert.equal(result.dryRun, false);
  assert.equal(result.windowId, 'win-m373-e2e');
  assert.equal(result.generatedAt, FIXED_GENERATED_AT);
  assert.equal(result.formalPass, true, JSON.stringify(result.verdict ? result.verdict.rejectedReasons : result.errors));
  assert.equal(result.overallPass, true);
  assert.deepEqual(result.errors, []);
  assert.equal(result.state.status, 'passed');
  assert.equal(result.state.passedCount, 12);
  assert.ok(result.phases.every((p) => p.status === 'passed' && p.failure === null));

  // artifacts come from the real driver outputs
  assert.equal(result.artifacts.prep.manifest.os.platform, 'win32');
  assert.equal(result.artifacts.prep.environment.chrome.version, '159.0.8154.113');
  assert.equal(result.artifacts.coldMount.frameMs.max, 13.5);
  assert.equal(result.artifacts.hudL1.slotJsMs.median, 0.0135);
  assert.equal(result.artifacts.boxArm.source, 'chrome-dom-boxes');
  assert.equal(result.artifacts.vsChromeArm.goldenKind, 'official-golden');
  assert.equal(result.artifacts.vsChromeArm.goldenProvenance, 'official-chrome');
  assert.equal(result.artifacts.vsChromeArm.goldenSource, GOLDEN_SOURCE);
  assert.equal(result.artifacts.vsChromeArm.goldenCorpusHash, CORPUS_HASH);
  assert.equal(result.artifacts.irVsOldArm.arm, 'old-pipeline');
  assert.equal(result.artifacts.glDraw.battleNoBackdrop, 12);
  assert.equal(result.artifacts.scroll.liveBackdrop.drawMsMean, 1.4);

  // bundle / report / verdict identity
  assert.equal(result.bundle.schemaVersion, 'audit-m1-measurement-bundle/1');
  assert.equal('outerMeta' in result.bundle, false);
  assert.equal(result.bundle.disclosure.golden.goldenKind, 'official-golden');
  assert.equal(result.bundle.disclosure.glCounting.threeExcluded, true);
  assert.equal(result.report.windowValid, true);
  assert.equal(result.report.exclusiveWindow, true);
  assert.deepEqual(result.report.evidenceLayers.measured, [SYNTHETIC_DISCLAIMER]);
  assert.deepEqual(result.report.outerMeta, makeGreenOuterMeta());
  assert.equal(result.verdict.formalPass, true);
  assert.equal(result.verdict.summary.totalCount, 17);
  assert.equal(result.verdict.summary.passedCount, 17);
  assert.equal(result.verdict.summary.failedCount, 0);
  assert.equal(result.verdict.summary.windowEvidenceSource, 'outerMeta-verified');
  assert.equal(result.verdict.summary.goldenKind, 'official-golden');
  assert.equal(result.verdict.summary.goldenProvenance, 'official-chrome');
  assert.deepEqual(result.verdict.rejectedReasons, []);
  assert.deepEqual(result.verdictCrossCheck, {
    performed: true,
    match: true,
    producerFormalPass: true,
    evaluatorFormalPass: true,
  });
  assertDeepFrozen(result);
});

test('m373: 端到端诚实 REJECT——超硬门指标照实进入 report/verdict，不被驱动洗绿', async () => {
  const { deps } = makeFullDeps();
  deps.vsChrome.officialGolden.perDprMetrics[1].ink = 0.9;
  deps.vsChrome.officialGolden.perDprMetrics[2].ink = 0.9;
  const drivers = createM1FormalWindowDrivers(deps);
  const result = await runM1FormalWindow({
    dryRun: false,
    generatedAt: FIXED_GENERATED_AT,
    windowId: 'win-m373-reject',
    drivers,
  });
  assert.equal(result.ok, true, JSON.stringify(result.errors));
  assert.equal(result.executed, true);
  assert.equal(result.state.status, 'passed');
  assert.equal(result.state.passedCount, 12);
  assert.ok(result.bundle !== null && result.report !== null && result.verdict !== null);
  assert.equal(result.verdict.formalPass, false);
  assert.equal(result.verdict.accepted, false);
  assert.equal(result.formalPass, false);
  assert.equal(result.overallPass, false);
  assert.equal(result.bundle.vsChrome.ink, 0.9, '超硬门数值照实输出，不钳制');
  assert.equal(result.report.vsChrome.ink, 0.9);
  assert.ok(result.verdict.rejectedReasons.some((r) => r.code === 'gate-failed'), JSON.stringify(result.verdict.rejectedReasons));
  assert.deepEqual(result.verdictCrossCheck, {
    performed: true,
    match: true,
    producerFormalPass: false,
    evaluatorFormalPass: false,
  });
  assertDeepFrozen(result);
});

test('m373: 端到端 fail-closed——驱动结构化错误/缺 outerMeta/脏窗/未测臂/缺 corpusHash 在对应阶段中止', async () => {
  const runE2e = (mutate) => {
    const { deps } = makeFullDeps();
    mutate(deps);
    const drivers = createM1FormalWindowDrivers(deps);
    return runM1FormalWindow({ dryRun: false, generatedAt: FIXED_GENERATED_AT, windowId: 'win-m373-fail', drivers });
  };
  {
    // box arm env mismatch -> driver throws environment-mismatch at the box phase
    const result = await runE2e((deps) => { deps.box.arm.environment.chrome.version = '159.0.8154.999'; });
    assert.equal(result.ok, false);
    assert.equal(result.executed, true);
    assert.equal(result.formalPass, false);
    assert.equal(result.state.failedPhaseId, 'box');
    assert.equal(result.errors[0].phase, 'box');
    assert.equal(result.errors[0].code, 'driver-threw');
    assert.match(result.errors[0].message, /\[m1-driver:environment-mismatch\] runBoxArm:/);
    assert.equal(result.bundle, null);
    assert.equal(result.report, null);
    assert.equal(result.verdict, null);
    for (const id of ['vs-chrome', 'ir-vs-old', 'gl-draw', 'scroll', 'outer-meta', 'bundle-assembly', 'producer', 'evaluator']) {
      assert.equal(result.phases.find((p) => p.id === id).status, 'blocked', id);
    }
    assertDeepFrozen(result);
  }
  {
    // missing outerMeta -> readOuterMeta fails closed at the outer-meta phase
    const result = await runE2e((deps) => { delete deps.outerMeta; });
    assert.equal(result.ok, false);
    assert.equal(result.formalPass, false);
    assert.equal(result.state.failedPhaseId, 'outer-meta');
    assert.equal(result.errors[0].phase, 'outer-meta');
    assert.equal(result.errors[0].code, 'driver-threw');
    assert.match(result.errors[0].message, /\[m1-driver:missing-dependency\] readOuterMeta:/);
    assert.equal(result.phases.find((p) => p.id === 'bundle-assembly').status, 'blocked');
  }
  {
    // dirty outerMeta: driver returns the raw snapshot; M369 verifyM1WindowOuterMeta rejects
    const result = await runE2e((deps) => { deps.outerMeta = makeGreenOuterMeta({ preChromeCount: 2 }); });
    assert.equal(result.ok, false);
    assert.equal(result.state.failedPhaseId, 'outer-meta');
    assert.equal(result.errors[0].phase, 'outer-meta');
    assert.equal(result.errors[0].code, 'outer-meta-self-report-conflict');
    assert.equal(result.outerMetaVerification.ok, false);
    assert.equal(result.outerMetaVerification.windowValid, false);
    assert.equal(result.artifacts.boxArm.source, 'chrome-dom-boxes', 'earlier phases completed; raw driver outputs stay in artifacts');
    assert.equal(result.phases.find((p) => p.id === 'producer').status, 'blocked');
    assert.equal(result.phases.find((p) => p.id === 'evaluator').status, 'blocked');
  }
  {
    // mountIR-derived glDraw (no m1GlArm) -> gl-draw-not-measured at the gl-draw phase
    const result = await runE2e((deps) => { delete deps.glDraw; });
    assert.equal(result.ok, false);
    assert.equal(result.state.failedPhaseId, 'gl-draw');
    assert.equal(result.errors[0].phase, 'gl-draw');
    assert.equal(result.errors[0].code, 'driver-threw');
    assert.match(result.errors[0].message, /\[m1-driver:gl-draw-not-measured\] runGlDrawArm:/);
  }
  {
    // official golden corpus manifest without corpusHash -> builder emits null -> golden-corpus-hash-missing
    const result = await runE2e((deps) => { delete deps.vsChrome.officialGolden.manifest.corpusHash; });
    assert.equal(result.ok, false);
    assert.equal(result.state.failedPhaseId, 'vs-chrome');
    assert.equal(result.errors[0].phase, 'vs-chrome');
    assert.equal(result.errors[0].code, 'driver-threw');
    assert.match(result.errors[0].message, /\[m1-driver:golden-corpus-hash-missing\] runVsChromeArm:/);
  }
});

// ---------------------------------------------------------------------------
// 9. Copy / freeze discipline
// ---------------------------------------------------------------------------

test('m373: caller inputs stay untouched/unfrozen; returned frozen objects hold independent copies', async () => {
  const { deps } = makeFullDeps();
  const fixtures = {
    prepare: deps.prepare,
    mountir: deps.mountir,
    box: deps.box,
    vsChrome: deps.vsChrome,
    irVsOld: deps.irVsOld,
    glDraw: deps.glDraw,
    scroll: deps.scroll,
    outerMeta: deps.outerMeta,
  };
  const before = JSON.stringify(fixtures);
  const drivers = createM1FormalWindowDrivers(deps);
  const ctx = { windowId: 'win-m373-copy' };
  const prep = await drivers.prepareWindow(ctx);
  const cold = await drivers.runColdMountArm(ctx);
  const hud = await drivers.runHudL1Arm(ctx);
  const box = await drivers.runBoxArm(ctx);
  const vs = await drivers.runVsChromeArm(ctx);
  const ir = await drivers.runIrVsOldArm(ctx);
  const gl = await drivers.runGlDrawArm(ctx);
  const scroll = await drivers.runScrollArm(ctx);
  const outer = await drivers.readOuterMeta(ctx);
  assert.equal(JSON.stringify(fixtures), before, '驱动不得修改调用方输入');
  for (const obj of [fixtures.prepare, fixtures.mountir, fixtures.box, fixtures.vsChrome, fixtures.irVsOld, fixtures.glDraw, fixtures.scroll, fixtures.outerMeta]) {
    assert.equal(Object.isFrozen(obj), false, '驱动不得冻结调用方持有的对象');
  }
  for (const out of [prep, cold, hud, box, vs, ir, gl, scroll, outer]) assertDeepFrozen(out);
  assert.notEqual(prep.manifest, fixtures.prepare.manifest);
  assert.notEqual(prep.disclosure, fixtures.prepare.disclosure);
  assert.notEqual(cold, fixtures.mountir.results);
  assert.notEqual(box, fixtures.box.arm);
  assert.notEqual(vs, fixtures.vsChrome.officialGolden);
  assert.notEqual(ir, fixtures.irVsOld.arm);
  assert.notEqual(gl, fixtures.glDraw.section);
  assert.notEqual(scroll, fixtures.scroll.section);
  assert.notEqual(outer, fixtures.outerMeta);

  // Snapshot values for drift checks, then mutate the caller inputs.
  const snap = {
    prep: JSON.stringify(prep),
    coldFrameMax: cold.frameMs.max,
    hudMedian: hud.slotJsMs.median,
    boxDelta: box.perDpr[1].maxBoxDelta,
    vsInk: vs.perDpr[1].ink,
    vsHash: vs.goldenCorpusHash,
    irDelta: ir.perDpr[1].maxDelta,
    glBattle: gl.battleNoBackdrop,
    scrollLive: scroll.liveBackdrop.drawMsMean,
    outerPreChrome: outer.preChromeCount,
  };
  fixtures.prepare.manifest.os.platform = 'linux';
  fixtures.prepare.disclosure.golden.goldenKind = 'dom-mirror';
  fixtures.prepare.disclosure.tierCounts.slotPatch = 9999;
  fixtures.mountir.results.browserVersion = '140.0.7339.16';
  fixtures.mountir.results.dprEvidence[1].coldMount.rowT = 999;
  fixtures.mountir.results.hudBurst[1].batchAmortizedK100.runs[0].amortizedPerSlotMs = 9;
  fixtures.box.arm.perDpr[1].maxBoxDelta = 9;
  fixtures.vsChrome.officialGolden.perDprMetrics[1].ink = 0.9;
  fixtures.vsChrome.officialGolden.manifest.corpusHash = 'f'.repeat(64);
  fixtures.irVsOld.arm.perDpr[1].maxDelta = 9;
  fixtures.glDraw.section.battleNoBackdrop = 999;
  fixtures.scroll.section.liveBackdrop.drawMsMean = 99;
  fixtures.outerMeta.preChromeCount = 9;
  fixtures.outerMeta.probes.preWindow.pass = false;

  assert.equal(JSON.stringify(prep), snap.prep);
  assert.equal(cold.frameMs.max, snap.coldFrameMax);
  assert.equal(cold.rowT, 25.4);
  assert.equal(hud.slotJsMs.median, snap.hudMedian);
  assert.equal(box.perDpr[1].maxBoxDelta, snap.boxDelta);
  assert.equal(vs.perDpr[1].ink, snap.vsInk);
  assert.equal(vs.goldenCorpusHash, snap.vsHash);
  assert.equal(ir.perDpr[1].maxDelta, snap.irDelta);
  assert.equal(gl.battleNoBackdrop, snap.glBattle);
  assert.equal(scroll.liveBackdrop.drawMsMean, snap.scrollLive);
  assert.equal(outer.preChromeCount, snap.outerPreChrome);

  // Frozen outputs refuse mutation.
  assert.throws(() => { prep.disclosure.golden.goldenKind = 'dom-mirror'; }, TypeError);
  assert.throws(() => { cold.rowT = 99; }, TypeError);
  assert.throws(() => { box.perDpr[1].maxBoxDelta = 99; }, TypeError);
  assert.throws(() => { vs.perDpr[1].ink = 99; }, TypeError);
  assert.throws(() => { gl.battleNoBackdrop = 999; }, TypeError);
  assert.throws(() => { scroll.liveBackdrop.drawMsMean = 99; }, TypeError);
  assert.throws(() => { outer.preChromeCount = 99; }, TypeError);
});

// ---------------------------------------------------------------------------
// 10. Mutation table: every driver fails closed with a structured code/message
// ---------------------------------------------------------------------------

test('m373: 变异表——每个驱动对关键缺陷注入均 fail-closed 且错误带 structured code/message', async () => {
  const fresh = () => makeFullDeps();
  const mutations = [
    ['prepareWindow', () => {
      const { deps } = fresh();
      deps.prepare.manifest = { ...deps.prepare.manifest, os: { platform: 'linux', arch: 'x64' } };
      return createM1FormalWindowDrivers(deps).prepareWindow({});
    }, 'prepare-manifest-invalid'],
    ['runColdMountArm', () => {
      const { deps } = fresh();
      deps.mountir.results.dprEvidence[1].coldMount.rowT = -1;
      return createM1FormalWindowDrivers(deps).runColdMountArm({});
    }, 'mountir-bundle-failed'],
    ['runHudL1Arm', () => {
      const { deps } = fresh();
      deps.hudL1 = { section: { ...makeHudL1Section(), windowValid: true } };
      return createM1FormalWindowDrivers(deps).runHudL1Arm({});
    }, 'window-claim-forbidden'],
    ['runBoxArm', () => {
      const { deps } = fresh();
      deps.box.arm.source = 'formula-self-consistency';
      return createM1FormalWindowDrivers(deps).runBoxArm({});
    }, 'box-source-invalid'],
    ['runVsChromeArm', () => {
      const { deps } = fresh();
      deps.vsChrome.officialGolden.manifest.goldenKind = 'dom-mirror';
      return createM1FormalWindowDrivers(deps).runVsChromeArm({});
    }, 'official-golden-arm-invalid'],
    ['runIrVsOldArm', () => {
      const { deps } = fresh();
      deps.irVsOld.arm.settled = false;
      return createM1FormalWindowDrivers(deps).runIrVsOldArm({});
    }, 'irvsold-not-settled'],
    ['runGlDrawArm', () => {
      const { deps } = fresh();
      deps.glDraw.section.battleTwoBackdrops = null;
      return createM1FormalWindowDrivers(deps).runGlDrawArm({});
    }, 'gl-draw-not-measured'],
    ['runScrollArm', () => {
      const { deps } = fresh();
      deps.scroll.section.prebakedBackdrop.drawMsMean = null;
      return createM1FormalWindowDrivers(deps).runScrollArm({});
    }, 'scroll-not-measured'],
    ['readOuterMeta', () => {
      const { deps } = fresh();
      deps.outerMeta = { ...deps.outerMeta, windowValidFailedChecks: undefined };
      return createM1FormalWindowDrivers(deps).readOuterMeta({});
    }, 'outer-meta-invalid'],
  ];
  for (const [driverName, invoke, code] of mutations) {
    const err = await expectDriverError(invoke, code, driverName);
    assert.ok(err.message.includes(`[m1-driver:${code}] ${driverName}:`), err.message);
  }
  assert.equal(mutations.length, M1_WINDOW_DRIVER_NAMES.length, '变异表必须覆盖 M369 的全部 9 个驱动');
});
