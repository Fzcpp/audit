// M369 tests: M1 formal single-window run orchestrator (pure Node, fake drivers).
//
// Every fixture here is a SYNTHETIC test fixture (built from the real arm
// builders so the module contracts stay honest) and is explicitly NOT real
// measured evidence: no Chrome is launched, no reports/ file is written, no
// lock/slot is touched and no hard-gate threshold is relaxed.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

import {
  M1_WINDOW_ORCHESTRATOR_SCHEMA_VERSION,
  M1_WINDOW_ORCHESTRATOR_KIND,
  M1_WINDOW_PLAN_SCHEMA_VERSION,
  M1_WINDOW_PLAN_KIND,
  M1_WINDOW_STATE_SCHEMA_VERSION,
  M1_WINDOW_DEFAULT_PHASE_TIMEOUT_MS,
  M1_WINDOW_DEFAULT_WINDOW_ID,
  M1_WINDOW_PHASES,
  M1_WINDOW_PHASE_IDS,
  M1_WINDOW_DRIVER_NAMES,
  M1_WINDOW_DRIVER_PHASE_MAP,
  M1_WINDOW_IN_WINDOW_PHASE_IDS,
  M1_WINDOW_ORCHESTRATOR,
  buildM1WindowPlan,
  createM1WindowStateMachine,
  verifyM1WindowOuterMeta,
  runM1FormalWindow,
} from '../../tools/m1/formal-window-orchestrator.mjs';

import {
  M1_FORMAL_REQUIRED_OUTER_META_FIELDS,
  M1_FORMAL_GOLDEN_KIND,
} from '../../tools/m1/formal-gate-schema.mjs';
import { M1_GATE_IDS, M1_THRESHOLDS } from '../../src/perf-gate/evaluator.mjs';
import { assembleM1FormalMeasurementBundle } from '../../tools/m1/formal-bundle-assembly.mjs';
import {
  normalizeM1MeasurementBundle,
  produceM1FormalGateReport,
} from '../../tools/m1/formal-gate-producer.mjs';
import {
  evaluateM1FormalGateReport,
  M1_FORMAL_REQUIRED_GATE_COUNT,
  M1_FORMAL_VERDICT_SCHEMA_VERSION,
} from '../../tools/m1/formal-gate-evaluator.mjs';
import {
  makeFormalEnvManifest,
  makeGoodReport,
  makeValidMeasurementBundle,
  makeValidOuterMeta,
} from './helpers.mjs';

const AUDIT_DIR = fileURLToPath(new URL('../..', import.meta.url));
const FIXED_GENERATED_AT = '2026-12-26T00:00:00.000Z';
const SYNTHETIC_DISCLAIMER = 'synthetic fixture only (not real measured evidence)';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function cloneJson(value) {
  return JSON.parse(JSON.stringify(value));
}

function deepFreezeValue(value, seen = new Set()) {
  if (value === null || typeof value !== 'object' || seen.has(value)) return value;
  seen.add(value);
  if (!Object.isFrozen(value)) {
    for (const key of Object.keys(value)) deepFreezeValue(value[key], seen);
    Object.freeze(value);
  }
  return value;
}

function assertDeepFrozen(value, seen = new Set()) {
  if (value === null || typeof value !== 'object' || seen.has(value)) return;
  seen.add(value);
  assert.equal(Object.isFrozen(value), true, '输出对象必须深冻结');
  if (Array.isArray(value)) {
    for (const item of value) assertDeepFrozen(item, seen);
    return;
  }
  for (const key of Object.keys(value)) assertDeepFrozen(value[key], seen);
}

function collectCodes(result) {
  const codes = new Set();
  const visit = (list) => {
    if (!Array.isArray(list)) return;
    for (const e of list) {
      if (e && typeof e.code === 'string') codes.add(e.code);
    }
  };
  visit(result.errors);
  for (const e of result.errors || []) {
    if (e && e.details) visit(e.details.errors);
  }
  if (result.outerMetaVerification && Array.isArray(result.outerMetaVerification.errors)) {
    visit(result.outerMetaVerification.errors);
  }
  return codes;
}

function assertFailClosed(result, label, expectedCode) {
  assert.equal(result.ok, false, `${label}: ok 必须 false`);
  assert.equal(result.dryRun, false, `${label}: dryRun 必须 false`);
  assert.equal(result.executed, true, `${label}: executed 必须 true`);
  assert.equal(result.formalPass, false, `${label}: formalPass 必须 false`);
  assert.equal(result.overallPass, false, `${label}: overallPass 必须 false`);
  assert.equal(result.bundle, null, `${label}: bundle 必须 null`);
  assert.equal(result.report, null, `${label}: report 必须 null`);
  assert.equal(result.verdict, null, `${label}: verdict 必须 null`);
  assert.equal(result.verdictCrossCheck, null, `${label}: verdictCrossCheck 必须 null`);
  assert.ok(Array.isArray(result.errors) && result.errors.length > 0, `${label}: 必须给出结构化错误`);
  assert.ok(result.state && result.state.status === 'failed', `${label}: 状态机必须 failed`);
  assert.equal(result.state.overallPass, false, label);
  assert.equal(result.state.phases.some((p) => p.status === 'blocked'), true, `${label}: 失败后的后续阶段必须 blocked`);
  assertDeepFrozen(result);
  if (expectedCode !== undefined) {
    const codes = collectCodes(result);
    assert.ok(codes.has(expectedCode), `${label}: 期望错误代码 ${expectedCode}，实际 ${JSON.stringify([...codes])}`);
  }
}

function assertPreflightFailure(result, label) {
  assert.equal(result.ok, false, `${label}: ok 必须 false`);
  assert.equal(result.executed, false, `${label}: executed 必须 false`);
  assert.equal(result.dryRun, false, `${label}: dryRun 必须 false`);
  assert.equal(result.formalPass, false, label);
  assert.equal(result.overallPass, false, label);
  assert.equal(result.state, null, label);
  assert.equal(result.bundle, null, label);
  assert.equal(result.report, null, label);
  assert.equal(result.verdict, null, label);
  assert.ok(Array.isArray(result.errors) && result.errors.length > 0, `${label}: 必须给出 preflight 错误`);
  assert.ok(result.phases.every((p) => p.status === 'blocked'), `${label}: preflight 失败后所有阶段 blocked`);
  assertDeepFrozen(result);
}

// ---------------------------------------------------------------------------
// Synthetic fixtures (built from the real arm helpers; NOT measured evidence)
// ---------------------------------------------------------------------------

function makePrep(overrides = {}) {
  const good = makeGoodReport();
  const prep = {
    manifest: makeFormalEnvManifest(),
    environment: structuredClone(good.environment),
    evidenceLayers: {
      measured: [SYNTHETIC_DISCLAIMER],
      estimatedOrInference: [],
      unverified: ['synthetic fixture only; no real browser window claims'],
    },
    disclosure: structuredClone(good.disclosure),
  };
  return { ...prep, ...overrides };
}

function makeColdMount() {
  return structuredClone(makeValidMeasurementBundle().coldMount);
}

function makeHudL1() {
  return structuredClone(makeValidMeasurementBundle().hudL1);
}

function makeBoxArm(manifest = makeFormalEnvManifest()) {
  return {
    source: 'chrome-dom-boxes',
    environment: structuredClone(manifest),
    perDpr: {
      1: { maxBoxDelta: 0.25, rectDiffCount: 0, onlyReference: 0, onlyAdapted: 0, compared: 211, textMismatches: 0 },
      2: { maxBoxDelta: 0.25, rectDiffCount: 0, onlyReference: 0, onlyAdapted: 0, compared: 211, textMismatches: 0 },
    },
  };
}

function makeVsChromeArm(manifest = makeFormalEnvManifest()) {
  return {
    goldenProvenance: 'official-chrome',
    goldenKind: 'official-golden',
    goldenEnvironment: structuredClone(manifest),
    perDpr: {
      1: { paint: 0.001, blob: 0, ink: 0.1, inkMass: 0.05, textRectsCount: 5, evaluatedInkMassBands: 3, textMismatches: 0 },
      2: { paint: 0.001, blob: 0, ink: 0.1, inkMass: 0.05, textRectsCount: 5, evaluatedInkMassBands: 3, textMismatches: 0 },
    },
  };
}

function makeIrVsOldArm(manifest = makeFormalEnvManifest()) {
  return {
    arm: 'old-pipeline',
    settled: true,
    environment: structuredClone(manifest),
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
  return structuredClone(makeValidMeasurementBundle().scroll);
}

function makeGreenOuterMeta(overrides = {}) {
  return {
    ...structuredClone(makeValidOuterMeta()),
    windowValid: true,
    exclusiveWindow: true,
    windowValidFailedChecks: [],
    ...overrides,
  };
}

function makeFakeDrivers(overrides = {}) {
  const calls = [];
  const base = {
    prepareWindow: async (ctx) => { calls.push(['prepareWindow', ctx]); return makePrep(); },
    runColdMountArm: async (ctx) => { calls.push(['runColdMountArm', ctx]); return makeColdMount(); },
    runHudL1Arm: async (ctx) => { calls.push(['runHudL1Arm', ctx]); return makeHudL1(); },
    runBoxArm: async (ctx) => { calls.push(['runBoxArm', ctx]); return makeBoxArm(); },
    runVsChromeArm: async (ctx) => { calls.push(['runVsChromeArm', ctx]); return makeVsChromeArm(); },
    runIrVsOldArm: async (ctx) => { calls.push(['runIrVsOldArm', ctx]); return makeIrVsOldArm(); },
    runGlDrawArm: async (ctx) => { calls.push(['runGlDrawArm', ctx]); return makeGlDraw(); },
    runScrollArm: async (ctx) => { calls.push(['runScrollArm', ctx]); return makeScroll(); },
    readOuterMeta: async (ctx) => { calls.push(['readOuterMeta', ctx]); return makeGreenOuterMeta(); },
  };
  const drivers = { ...base };
  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined) delete drivers[key];
    else drivers[key] = value;
  }
  return { drivers, calls };
}

function runWithDrivers(drivers, extra = {}) {
  return runM1FormalWindow({
    dryRun: false,
    generatedAt: FIXED_GENERATED_AT,
    windowId: 'win-m369',
    drivers,
    ...extra,
  });
}

// ---------------------------------------------------------------------------
// 1. Purity & locked constants
// ---------------------------------------------------------------------------

test('m369: module is pure JS (no node:* imports / disk / browser / lock), LF-only, exports locked constants', () => {
  const source = fs.readFileSync(`${AUDIT_DIR}/tools/m1/formal-window-orchestrator.mjs`, 'utf8');
  assert.ok(!/\bfrom\s+['"]node:/.test(source), '不得导入 node:* 内置模块');
  assert.ok(!/\brequire\s*\(/.test(source), '不得使用 require');
  assert.ok(!/\bwriteFile|\bappendFile|\bmkdir|\bcreateWriteStream|\bchild_process|\bplaywright|\blaunch\s*\(|chrome\.lock/.test(source), '不得写盘/起浏览器/碰锁');
  assert.ok(!source.includes('\r'), 'formal-window-orchestrator.mjs 必须为纯 LF');
  assert.ok(!/process\.env|process\.exit/.test(source), '不得读取环境变量或退出进程');
  assert.ok(!/\bfrom\s+['"](fs|path)['"]/.test(source), '不得导入 fs/path（无写盘能力）');

  assert.equal(M1_WINDOW_ORCHESTRATOR_SCHEMA_VERSION, 'audit-m1-window-orchestrator/1');
  assert.equal(M1_WINDOW_ORCHESTRATOR_KIND, 'audit-m1-window-orchestrator');
  assert.equal(M1_WINDOW_PLAN_SCHEMA_VERSION, 'audit-m1-window-plan/1');
  assert.equal(M1_WINDOW_PLAN_KIND, 'audit-m1-window-plan');
  assert.equal(M1_WINDOW_STATE_SCHEMA_VERSION, 'audit-m1-window-state/1');
  assert.equal(M1_WINDOW_DEFAULT_PHASE_TIMEOUT_MS, 300000);
  assert.equal(M1_WINDOW_DEFAULT_WINDOW_ID, 'm1-formal-window');

  assert.deepEqual(M1_WINDOW_PHASE_IDS, [
    'pre-lock-prep', 'cold-mount', 'hud-l1', 'box', 'vs-chrome', 'ir-vs-old',
    'gl-draw', 'scroll', 'outer-meta', 'bundle-assembly', 'producer', 'evaluator',
  ]);
  assert.deepEqual(M1_WINDOW_DRIVER_NAMES, [
    'prepareWindow', 'runColdMountArm', 'runHudL1Arm', 'runBoxArm', 'runVsChromeArm',
    'runIrVsOldArm', 'runGlDrawArm', 'runScrollArm', 'readOuterMeta',
  ]);
  assert.deepEqual(M1_WINDOW_IN_WINDOW_PHASE_IDS, [
    'cold-mount', 'hud-l1', 'box', 'vs-chrome', 'ir-vs-old', 'gl-draw', 'scroll',
  ]);
  assert.equal(M1_WINDOW_PHASES.length, 12);
  assert.deepEqual(M1_WINDOW_DRIVER_PHASE_MAP, {
    prepareWindow: 'pre-lock-prep',
    runColdMountArm: 'cold-mount',
    runHudL1Arm: 'hud-l1',
    runBoxArm: 'box',
    runVsChromeArm: 'vs-chrome',
    runIrVsOldArm: 'ir-vs-old',
    runGlDrawArm: 'gl-draw',
    runScrollArm: 'scroll',
    readOuterMeta: 'outer-meta',
  });
  for (let i = 0; i < M1_WINDOW_PHASES.length; i += 1) {
    assert.equal(M1_WINDOW_PHASES[i].order, i, '阶段 order 必须严格线性递增');
  }
  assert.equal(M1_WINDOW_PHASES.filter((p) => p.driver === null).map((p) => p.id).join(','), 'bundle-assembly,producer,evaluator');
  assert.equal(M1_WINDOW_PHASES.find((p) => p.id === 'pre-lock-prep').inWindow, false);
  assert.equal(M1_WINDOW_PHASES.find((p) => p.id === 'outer-meta').inWindow, false);

  // locked thresholds mirror the official frozen M1_THRESHOLDS (no redefinition/relaxation).
  const lt = M1_WINDOW_ORCHESTRATOR.lockedThresholds;
  assert.equal(lt.coldMountFrameMs, M1_THRESHOLDS.coldMountFrameMs);
  assert.equal(lt.coldMountFrameMs, 20);
  assert.equal(lt.hudL1.kernelStep, M1_THRESHOLDS.hudL1.kernelStep);
  assert.equal(lt.hudL1.measureText, M1_THRESHOLDS.hudL1.measureText);
  assert.equal(lt.hudL1.slotJsMs, M1_THRESHOLDS.hudL1.slotJsMs);
  assert.equal(lt.hudL1.slotJsMs, 0.05);
  assert.equal(lt.box, M1_THRESHOLDS.box);
  assert.equal(lt.box, 0.5);
  assert.equal(lt.vsChrome.paint, M1_THRESHOLDS.vsChrome.paint);
  assert.equal(lt.vsChrome.blob, M1_THRESHOLDS.vsChrome.blob);
  assert.equal(lt.vsChrome.inkMass, M1_THRESHOLDS.vsChrome.inkMass);
  assert.equal(lt.vsChrome.ink, M1_THRESHOLDS.vsChrome.ink);
  assert.equal(lt.irVsOld.deltaGt4, M1_THRESHOLDS.irVsOld.deltaGt4);
  assert.equal(lt.irVsOld.maxDelta, M1_THRESHOLDS.irVsOld.maxDelta);
  assert.equal(lt.glDraw.battleNoBackdrop, M1_THRESHOLDS.glDraw.battleNoBackdrop);
  assert.equal(lt.glDraw.battleTwoBackdrops, M1_THRESHOLDS.glDraw.battleTwoBackdrops);
  assert.equal(lt.glDraw.scrollPrebakedBackdrop, M1_THRESHOLDS.glDraw.scrollPrebakedBackdrop);
  assert.equal(lt.glDraw.scrollLiveBackdrop, M1_THRESHOLDS.glDraw.scrollLiveBackdrop);
  assert.equal(lt.scrollDrawMsMean.liveBackdrop, M1_THRESHOLDS.scrollDrawMsMean.liveBackdrop);
  assert.equal(lt.scrollDrawMsMean.prebakedBackdrop, M1_THRESHOLDS.scrollDrawMsMean.prebakedBackdrop);
  assert.equal(M1_FORMAL_REQUIRED_OUTER_META_FIELDS.length, 27);
  assert.equal(Object.keys(M1_GATE_IDS).length, 17);
  assert.equal(M1_FORMAL_REQUIRED_GATE_COUNT, 17);
  assert.equal(M1_FORMAL_GOLDEN_KIND, 'official-golden');

  assert.ok(Object.isFrozen(M1_WINDOW_ORCHESTRATOR));
  assert.ok(Object.isFrozen(M1_WINDOW_ORCHESTRATOR.lockedThresholds));
  assert.ok(Object.isFrozen(M1_WINDOW_ORCHESTRATOR.lockedThresholds.hudL1));
  assert.ok(Object.isFrozen(M1_WINDOW_ORCHESTRATOR.phases));
  assert.ok(Object.isFrozen(M1_WINDOW_ORCHESTRATOR.phases[0].dependsOn));
});

// ---------------------------------------------------------------------------
// 2. Dry-run & plan (never invokes a driver)
// ---------------------------------------------------------------------------

test('m369: runM1FormalWindow defaults to dry-run; explicit dryRun also never invokes drivers (even throwing ones)', async () => {
  let invoked = 0;
  const throwingDrivers = {};
  for (const name of M1_WINDOW_DRIVER_NAMES) {
    throwingDrivers[name] = () => {
      invoked += 1;
      throw new Error(`driver ${name} must never be called in dry-run`);
    };
  }

  const defaultResult = await runM1FormalWindow({ drivers: throwingDrivers });
  assert.equal(invoked, 0, '默认 dry-run 不得调用任何驱动');
  assert.equal(defaultResult.ok, true, JSON.stringify(defaultResult.errors));
  assert.equal(defaultResult.dryRun, true);
  assert.equal(defaultResult.executed, false);
  assert.equal(defaultResult.ready, true);
  assert.equal(defaultResult.plan.schemaVersion, M1_WINDOW_PLAN_SCHEMA_VERSION);
  assert.equal(defaultResult.plan.kind, M1_WINDOW_PLAN_KIND);
  assert.equal(defaultResult.plan.mode, 'dry-run');
  assert.equal(defaultResult.plan.dryRun, true);
  assert.equal(defaultResult.plan.goldenKind, 'official-golden');
  assert.deepEqual(defaultResult.plan.requiredOuterMetaFields, M1_FORMAL_REQUIRED_OUTER_META_FIELDS);
  assert.deepEqual(defaultResult.plan.guards, {
    browserLaunchedByOrchestrator: false,
    reportsWrite: false,
    hardGateOverridesAccepted: false,
    strictPhaseOrder: true,
  });
  assert.equal(defaultResult.state, null);
  assert.deepEqual(defaultResult.phases.map((p) => `${p.id}:${p.status}`), M1_WINDOW_PHASE_IDS.map((id) => `${id}:pending`));
  assert.deepEqual(defaultResult.artifacts, {
    prep: null, coldMount: null, hudL1: null, boxArm: null, vsChromeArm: null, irVsOldArm: null, glDraw: null, scroll: null,
  });
  assert.equal(defaultResult.outerMetaVerification, null);
  assert.equal(defaultResult.bundle, null);
  assert.equal(defaultResult.report, null);
  assert.equal(defaultResult.verdict, null);
  assert.equal(defaultResult.verdictCrossCheck, null);
  assert.equal(defaultResult.formalPass, false);
  assert.equal(defaultResult.overallPass, false);
  assertDeepFrozen(defaultResult);

  const explicitDry = await runM1FormalWindow({ dryRun: true, drivers: throwingDrivers, windowId: 'win-dry' });
  assert.equal(invoked, 0, '显式 dryRun:true 不得调用任何驱动');
  assert.equal(explicitDry.ok, true);
  assert.equal(explicitDry.executed, false);
  assert.equal(explicitDry.windowId, 'win-dry');
  assert.equal(explicitDry.overallPass, false);
  assertDeepFrozen(explicitDry);
});

test('m369: dry-run without drivers lists every required driver as missing and never reports ready', async () => {
  const result = await runM1FormalWindow();
  assert.equal(result.ok, true);
  assert.equal(result.executed, false);
  assert.equal(result.ready, false);
  assert.equal(result.plan.ready, false);
  assert.deepEqual(result.plan.drivers.missing, M1_WINDOW_DRIVER_NAMES);
  for (const name of M1_WINDOW_DRIVER_NAMES) {
    assert.equal(result.plan.drivers.provided[name], false);
  }
  assert.equal(result.overallPass, false);
  assertDeepFrozen(result);
});

test('m369: buildM1WindowPlan({ drivers }) reports readiness and NEVER invokes any driver', () => {
  let invoked = 0;
  const drivers = {};
  for (const name of M1_WINDOW_DRIVER_NAMES) {
    drivers[name] = () => { invoked += 1; };
  }
  const plan = buildM1WindowPlan({ drivers, windowId: 'win-plan', phaseTimeoutMs: 1234, generatedAt: FIXED_GENERATED_AT });
  assert.equal(invoked, 0, 'buildM1WindowPlan 不得调用任何驱动');
  assert.equal(plan.ok, true);
  assert.equal(plan.ready, true);
  assert.equal(plan.drivers.ready, true);
  assert.deepEqual(plan.drivers.missing, []);
  assert.equal(plan.mode, 'dry-run');
  assert.equal(plan.dryRun, true);
  assert.equal(plan.windowId, 'win-plan');
  assert.equal(plan.phaseTimeoutMs, 1234);
  assert.equal(plan.generatedAt, FIXED_GENERATED_AT);
  assert.ok(plan.phases.every((p) => p.status === 'pending' && p.failure === null));
  assert.equal(plan.phases.length, 12);
  assertDeepFrozen(plan);
});

test('m369: plan rejects threshold/window-policy overrides, unknown options, bad drivers and bad option types', () => {
  const goodDrivers = makeFakeDrivers().drivers;
  for (const key of ['thresholds', 'thresholdsOverride', 'thresholdsOverrideInput', 'windowPolicy', 'policy', 'maxLoadPct', 'minSampleCounts', 'requireExclusiveWindow', 'requireOuterMeta', 'outerMeta', 'bundle', 'report', 'approvals']) {
    const plan = buildM1WindowPlan({ [key]: { anything: true } });
    assert.equal(plan.ok, false, `${key} 必须被拒绝`);
    assert.ok(plan.errors.some((e) => e.code === 'threshold-override-rejected' && e.path === key), `${key}: ${JSON.stringify(plan.errors)}`);
  }
  const unknown = buildM1WindowPlan({ bogusOption: 1 });
  assert.equal(unknown.ok, false);
  assert.ok(unknown.errors.some((e) => e.code === 'unexpected-option' && e.path === 'bogusOption'));

  const badOptions = [
    ['windowId 空串', { windowId: '' }, 'windowId'],
    ['windowId 空白', { windowId: '   ' }, 'windowId'],
    ['windowId 数字', { windowId: 42 }, 'windowId'],
    ['phaseTimeoutMs 0', { phaseTimeoutMs: 0 }, 'phaseTimeoutMs'],
    ['phaseTimeoutMs 负数', { phaseTimeoutMs: -5 }, 'phaseTimeoutMs'],
    ['phaseTimeoutMs 非整数', { phaseTimeoutMs: 1.5 }, 'phaseTimeoutMs'],
    ['phaseTimeoutMs 字符串', { phaseTimeoutMs: '100' }, 'phaseTimeoutMs'],
    ['generatedAt 不可解析', { generatedAt: 'not-a-date' }, 'generatedAt'],
    ['generatedAt 空串', { generatedAt: '   ' }, 'generatedAt'],
    ['dryRun 非布尔', { dryRun: 'yes' }, 'dryRun'],
    ['drivers 数组', { drivers: [] }, 'drivers'],
    ['drivers 字符串', { drivers: 'x' }, 'drivers'],
    ['drivers 未知驱动', { drivers: { ...goodDrivers, bogusDriver: async () => ({}) } }, 'drivers.bogusDriver'],
    ['drivers 非函数驱动', { drivers: { ...goodDrivers, runBoxArm: 'not-a-function' } }, 'drivers.runBoxArm'],
  ];
  for (const [label, options, path] of badOptions) {
    const plan = buildM1WindowPlan(options);
    assert.equal(plan.ok, false, `${label} 必须被拒绝`);
    assert.ok(plan.errors.some((e) => e.path === path), `${label}: 期望 path=${path}，实际 ${JSON.stringify(plan.errors)}`);
  }
  const invalidDriverPlan = buildM1WindowPlan({ drivers: { ...goodDrivers, runBoxArm: 42 } });
  assert.ok(invalidDriverPlan.errors.some((e) => e.code === 'invalid-driver' && e.path === 'drivers.runBoxArm'));
  assert.deepEqual(invalidDriverPlan.drivers.missing, ['runBoxArm']);
  assert.equal(invalidDriverPlan.ready, false);
});

test('m369: executed run with illegal options (threshold override) or missing drivers fails preflight without invoking any driver', async () => {
  {
    let invoked = 0;
    const { drivers } = makeFakeDrivers();
    const wrapped = {};
    for (const [name, fn] of Object.entries(drivers)) wrapped[name] = (...args) => { invoked += 1; return fn(...args); };
    const result = await runWithDrivers(wrapped, { thresholds: { vsChrome: { ink: 99 } } });
    assertPreflightFailure(result, 'threshold override preflight');
    assert.equal(invoked, 0, 'preflight 失败不得调用任何驱动');
    assert.ok(result.errors.some((e) => e.phase === 'preflight' && e.code === 'threshold-override-rejected' && e.path === 'thresholds'));
  }
  {
    let invoked = 0;
    const { drivers } = makeFakeDrivers({
      runScrollArm: undefined,
      readOuterMeta: undefined,
    });
    const wrapped = {};
    for (const [name, fn] of Object.entries(drivers)) wrapped[name] = (...args) => { invoked += 1; return fn(...args); };
    const result = await runWithDrivers(wrapped);
    assertPreflightFailure(result, 'missing drivers preflight');
    assert.equal(invoked, 0, '缺驱动时不得调用其余驱动');
    const missing = result.errors.filter((e) => e.code === 'missing-driver').map((e) => e.driver).sort();
    assert.deepEqual(missing, ['readOuterMeta', 'runScrollArm']);
    assert.ok(result.errors.every((e) => e.phase === M1_WINDOW_DRIVER_PHASE_MAP[e.driver]));
  }
  {
    const result = await runM1FormalWindow({ dryRun: false, generatedAt: FIXED_GENERATED_AT, windowId: 'win-none' });
    assertPreflightFailure(result, 'no drivers preflight');
    assert.equal(result.errors.filter((e) => e.code === 'missing-driver').length, M1_WINDOW_DRIVER_NAMES.length);
    assert.equal(result.phases.length, 12);
  }
  {
    const result = await runM1FormalWindow({ dryRun: false, generatedAt: FIXED_GENERATED_AT, phaseTimeoutMs: 0 });
    assertPreflightFailure(result, 'bad option with dryRun:false');
    assert.ok(result.errors.some((e) => e.code === 'invalid-option' && e.path === 'phaseTimeoutMs'));
  }
});

test('m369: non-object options fail closed and hostile option getters become structured errors (never thrown)', async () => {
  for (const bad of [null, [], 'x', 42, () => {}]) {
    let result;
    assert.doesNotThrow(() => { result = buildM1WindowPlan(bad); });
    assert.equal(result.ok, false);
    assert.ok(result.errors.some((e) => e.code === 'invalid-options'));
  }
  for (const bad of [null, [], 'x', 42]) {
    const result = await runM1FormalWindow(bad);
    assert.equal(result.ok, false);
    assert.equal(result.executed, false);
    assert.equal(result.formalPass, false);
    assert.ok(result.errors.some((e) => e.code === 'invalid-options'));
    assertDeepFrozen(result);
  }

  {
    const hostile = { dryRun: false };
    Object.defineProperty(hostile, 'windowId', {
      enumerable: true,
      configurable: true,
      get() { throw new Error('getter-explodes'); },
    });
    let plan;
    assert.doesNotThrow(() => { plan = buildM1WindowPlan(hostile); });
    assert.equal(plan.ok, false);
    assert.ok(plan.errors.some((e) => e.code === 'invalid-option' && e.path === 'windowId'));
  }
  {
    const hostile = { dryRun: false };
    Object.defineProperty(hostile, 'drivers', {
      enumerable: true,
      configurable: true,
      get() { throw new Error('getter-explodes'); },
    });
    const result = await runM1FormalWindow(hostile);
    assertPreflightFailure(result, 'hostile drivers getter');
    assert.ok(result.errors.some((e) => e.code === 'invalid-option' && e.path === 'drivers'));
  }
  {
    const hostile = {};
    Object.defineProperty(hostile, 'dryRun', {
      enumerable: true,
      configurable: true,
      get() { throw new Error('getter-explodes'); },
    });
    const result = await runM1FormalWindow(hostile);
    assert.equal(result.ok, false);
    assert.equal(result.executed, false);
    assert.ok(result.errors.some((e) => e.code === 'invalid-option' && e.path === 'dryRun'));
  }
});

// ---------------------------------------------------------------------------
// 3. State machine (strict order, no repeats, fail stops the run)
// ---------------------------------------------------------------------------

function readyPlan() {
  return buildM1WindowPlan({ drivers: makeFakeDrivers().drivers, windowId: 'win-sm', generatedAt: FIXED_GENERATED_AT });
}

test('m369: state machine starts idle, rejects out-of-order/unknown starts, and never mutates on refusal', () => {
  const sm = createM1WindowStateMachine(readyPlan());
  const initial = sm.state();
  assert.equal(initial.schemaVersion, M1_WINDOW_STATE_SCHEMA_VERSION);
  assert.equal(initial.status, 'idle');
  assert.equal(initial.currentPhaseId, null);
  assert.equal(initial.failedPhaseId, null);
  assert.equal(initial.nextPhaseId, 'pre-lock-prep');
  assert.equal(initial.overallPass, false);
  assert.equal(initial.totalCount, 12);
  assert.equal(initial.pendingCount, 12);
  assert.equal(initial.passedCount, 0);
  assert.equal(initial.failedCount, 0);
  assert.equal(initial.blockedCount, 0);
  assert.equal(initial.runningCount, 0);
  assert.deepEqual(initial.phases.map((p) => p.id), M1_WINDOW_PHASE_IDS);
  assert.ok(initial.phases.every((p) => p.status === 'pending' && p.failure === null));
  assertDeepFrozen(initial);

  const outOfOrder = sm.start('cold-mount');
  assert.equal(outOfOrder.ok, false);
  assert.equal(outOfOrder.code, 'phase-order-violation');
  assert.equal(outOfOrder.expected, 'pre-lock-prep');
  const unknown = sm.start('not-a-phase');
  assert.equal(unknown.ok, false);
  assert.equal(unknown.code, 'unknown-phase');
  const unknownEmpty = sm.start('');
  assert.equal(unknownEmpty.ok, false);
  assert.equal(unknownEmpty.code, 'unknown-phase');
  assert.deepEqual(sm.state().phases.map((p) => p.status), M1_WINDOW_PHASE_IDS.map(() => 'pending'), '拒绝不得改变状态');
  assert.equal(sm.state().status, 'idle');

  const canOutOfOrder = sm.canStart('box');
  assert.equal(canOutOfOrder.ok, false);
  assert.equal(canOutOfOrder.code, 'phase-order-violation');
  assert.equal(sm.canStart('pre-lock-prep').ok, true);
  assertDeepFrozen(outOfOrder);
  assertDeepFrozen(canOutOfOrder);
});

test('m369: state machine rejects repeated start/pass of the same phase and enforces pass-only-on-running', () => {
  const sm = createM1WindowStateMachine(readyPlan());
  const started = sm.start('pre-lock-prep');
  assert.equal(started.ok, true);
  assert.deepEqual(started, { ok: true, phaseId: 'pre-lock-prep', order: 0 });
  assert.equal(sm.state().currentPhaseId, 'pre-lock-prep');
  assert.equal(sm.state().status, 'running');
  assert.equal(sm.state().runningCount, 1);

  const repeatStart = sm.start('pre-lock-prep');
  assert.equal(repeatStart.ok, false);
  assert.equal(repeatStart.code, 'phase-repeat');
  assert.equal(sm.canStart('pre-lock-prep').code, 'phase-repeat');
  const midRunNext = sm.canStart('cold-mount');
  assert.equal(midRunNext.ok, false);
  assert.equal(midRunNext.code, 'dependency-unmet');
  assert.deepEqual(midRunNext.unmet, ['pre-lock-prep']);

  const passWrong = sm.pass('cold-mount');
  assert.equal(passWrong.ok, false);
  assert.equal(passWrong.code, 'phase-not-running');
  const passUnknown = sm.pass('bogus');
  assert.equal(passUnknown.code, 'unknown-phase');

  const passed = sm.pass('pre-lock-prep');
  assert.equal(passed.ok, true);
  assert.equal(passed.status, 'passed');
  assert.equal(passed.runStatus, 'running');
  assert.equal(sm.state().passedCount, 1);
  assert.equal(sm.state().currentPhaseId, null);
  assert.equal(sm.state().nextPhaseId, 'cold-mount');
  assert.equal(sm.pass('pre-lock-prep').code, 'phase-not-running');
  assert.equal(sm.start('pre-lock-prep').code, 'phase-repeat');

  // Jumping ahead is still refused with phase-order-violation.
  const jump = sm.start('evaluator');
  assert.equal(jump.ok, false);
  assert.equal(jump.code, 'phase-order-violation');
  assert.equal(jump.expected, 'cold-mount');
  assert.equal(sm.state().pendingCount, 11);
});

test('m369: after a phase fail the state machine blocks remaining phases and refuses to continue or fake a pass', () => {
  const sm = createM1WindowStateMachine(readyPlan());
  assert.equal(sm.fail('cold-mount', { code: 'x', message: 'y' }).code, 'phase-not-running');

  sm.start('pre-lock-prep');
  const failed = sm.fail('pre-lock-prep', { code: 'driver-threw', message: 'boom', details: { errors: [{ code: 'inner', path: 'x', message: 'm' }] } });
  assert.equal(failed.ok, true);
  assert.equal(failed.failedPhaseId, 'pre-lock-prep');
  const st = sm.state();
  assert.equal(st.status, 'failed');
  assert.equal(st.failedPhaseId, 'pre-lock-prep');
  assert.equal(st.failedCount, 1);
  assert.equal(st.passedCount, 0);
  assert.equal(st.blockedCount, 11);
  assert.equal(st.pendingCount, 0);
  assert.equal(st.overallPass, false);
  assert.deepEqual(st.phases[0].failure, {
    code: 'driver-threw',
    message: 'boom',
    details: { errors: [{ code: 'inner', path: 'x', message: 'm' }] },
  });

  assert.equal(sm.start('cold-mount').code, 'run-failed');
  assert.equal(sm.pass('pre-lock-prep').code, 'run-failed');
  assert.equal(sm.fail('pre-lock-prep', { code: 'again' }).code, 'run-failed');
  assert.equal(sm.start('evaluator').code, 'run-failed');
  assert.equal(sm.state().status, 'failed');
});

test('m369: full linear start/pass reaches passed (overallPass=true); post-pass operations are refused', () => {
  const sm = createM1WindowStateMachine(readyPlan());
  for (const id of M1_WINDOW_PHASE_IDS) {
    const started = sm.start(id);
    assert.equal(started.ok, true, `start ${id}: ${JSON.stringify(started)}`);
    assert.equal(sm.state().currentPhaseId, id);
    const passed = sm.pass(id);
    assert.equal(passed.ok, true, `pass ${id}: ${JSON.stringify(passed)}`);
  }
  const st = sm.state();
  assert.equal(st.status, 'passed');
  assert.equal(st.overallPass, true);
  assert.equal(st.passedCount, 12);
  assert.equal(st.pendingCount, 0);
  assert.equal(st.failedCount, 0);
  assert.equal(st.blockedCount, 0);
  assert.equal(st.currentPhaseId, null);
  assert.equal(st.failedPhaseId, null);
  assert.equal(st.nextPhaseId, null);
  assert.ok(st.phases.every((p) => p.status === 'passed' && p.failure === null));
  assert.equal(sm.pass('evaluator').code, 'phase-not-running');
  assert.equal(sm.start('evaluator').code, 'phase-repeat');
  assert.equal(sm.start('pre-lock-prep').code, 'phase-repeat');
  assert.equal(sm.fail('evaluator', { code: 'late' }).code, 'phase-not-running');
  assertDeepFrozen(st);
});

test('m369: forged/tampered plans are rejected by createM1WindowStateMachine (TypeError)', () => {
  const base = readyPlan();
  const cases = [
    ['null plan', null],
    ['数组 plan', []],
    ['schemaVersion 篡改', (() => { const p = cloneJson(base); p.schemaVersion = 'audit-m1-window-plan/0'; return p; })()],
    ['kind 篡改', (() => { const p = cloneJson(base); p.kind = 'other'; return p; })()],
    ['阶段数减少', (() => { const p = cloneJson(base); p.phases.pop(); return p; })()],
    ['阶段调序', (() => { const p = cloneJson(base); [p.phases[1], p.phases[2]] = [p.phases[2], p.phases[1]]; return p; })()],
    ['阶段 id 篡改', (() => { const p = cloneJson(base); p.phases[3].id = 'forged-box'; return p; })()],
    ['阶段 order 篡改', (() => { const p = cloneJson(base); p.phases[3].order = 99; return p; })()],
    ['阶段 inWindow 篡改', (() => { const p = cloneJson(base); p.phases[2].inWindow = false; return p; })()],
    ['阶段 driver 篡改', (() => { const p = cloneJson(base); p.phases[7].driver = 'forgedDriver'; return p; })()],
    ['阶段 dependsOn 篡改', (() => { const p = cloneJson(base); p.phases[5].dependsOn = []; return p; })()],
    ['phases 非数组', (() => { const p = cloneJson(base); p.phases = {}; return p; })()],
  ];
  for (const [label, plan] of cases) {
    assert.throws(() => createM1WindowStateMachine(plan), TypeError, label);
  }
});

// ---------------------------------------------------------------------------
// 4. Full green path (synthetic fixtures; explicit non-measured disclaimer)
// ---------------------------------------------------------------------------

test('m369: 全绿合成路径（非实测）产出 bundle 通过 M347 装配 / M1 producer / M1 evaluator 17/17', async () => {
  const { drivers, calls } = makeFakeDrivers();
  const options = { dryRun: false, generatedAt: FIXED_GENERATED_AT, windowId: 'win-m369-green', drivers };
  const result = await runM1FormalWindow(options);

  assert.equal(result.ok, true, JSON.stringify(result.errors));
  assert.equal(result.schemaVersion, M1_WINDOW_ORCHESTRATOR_SCHEMA_VERSION);
  assert.equal(result.kind, M1_WINDOW_ORCHESTRATOR_KIND);
  assert.equal(result.dryRun, false);
  assert.equal(result.executed, true);
  assert.equal(result.windowId, 'win-m369-green');
  assert.equal(result.generatedAt, FIXED_GENERATED_AT);
  assert.equal(result.formalPass, true, JSON.stringify(result.verdict ? result.verdict.rejectedReasons : result.errors));
  assert.equal(result.overallPass, true);
  assert.deepEqual(result.errors, []);
  assert.deepEqual(result.warnings, []);
  assert.equal(result.state.status, 'passed');
  assert.equal(result.state.overallPass, true);
  assert.equal(result.state.passedCount, 12);
  assert.ok(result.phases.every((p) => p.status === 'passed' && p.failure === null));
  assert.deepEqual(result.phases.map((p) => p.id), M1_WINDOW_PHASE_IDS);
  assert.deepEqual(calls.map(([name]) => name), M1_WINDOW_DRIVER_NAMES);

  assert.equal(result.outerMetaVerification.ok, true);
  assert.equal(result.outerMetaVerification.windowValid, true);
  assert.equal(result.outerMetaVerification.exclusiveWindow, true);
  assert.equal(result.outerMetaVerification.structureOk, true);
  assert.deepEqual(result.outerMetaVerification.failedChecks, []);
  assert.deepEqual(result.outerMetaVerification.errors, []);

  // artifacts are the raw phase outputs (synthetic fixtures)
  assert.equal(result.artifacts.prep.manifest.os.platform, 'win32');
  assert.equal(result.artifacts.prep.environment.chrome.version, '159.0.8154.113');
  assert.equal(result.artifacts.coldMount.frameMs.max, 18.25);
  assert.equal(result.artifacts.hudL1.kernelStep, 0);
  assert.equal(result.artifacts.boxArm.source, 'chrome-dom-boxes');
  assert.equal(result.artifacts.vsChromeArm.goldenKind, 'official-golden');
  assert.equal(result.artifacts.irVsOldArm.arm, 'old-pipeline');
  assert.equal(result.artifacts.glDraw.battleNoBackdrop, 12);
  assert.deepEqual(result.artifacts.glDraw.counting.threeExcluded, true);
  assert.equal(result.artifacts.scroll.liveBackdrop.drawMsMean, 1.4);

  // bundle identity: canonical audit-m1-measurement-bundle/1, no window claims embedded
  assert.equal(result.bundle.schemaVersion, 'audit-m1-measurement-bundle/1');
  assert.equal(result.bundle.generatedAt, FIXED_GENERATED_AT);
  assert.deepEqual(Object.keys(result.bundle), [
    'schemaVersion', 'generatedAt', 'environment', 'evidenceLayers', 'disclosure',
    'coldMount', 'hudL1', 'box', 'vsChrome', 'irVsOld', 'glDraw', 'scroll',
  ]);
  assert.equal('outerMeta' in result.bundle, false, 'outerMeta 必须由 producer 单独传入');
  assert.equal('windowValid' in result.bundle, false);
  assert.equal('exclusiveWindow' in result.bundle, false);
  assert.equal(result.bundle.disclosure.golden.goldenKind, 'official-golden');
  assert.equal(result.bundle.disclosure.glCounting.threeExcluded, true);
  assert.deepEqual(result.bundle.box, { maxBoxDelta: 0.25, rectDiffCount: 0, onlyReference: 0, onlyAdapted: 0 });
  assert.deepEqual(result.bundle.vsChrome, { paint: 0.001, blob: 0, inkMass: 0.05, ink: 0.1 });
  assert.deepEqual(result.bundle.irVsOld, { deltaGt4: 0, maxDelta: 1 });
  assert.equal(result.bundle.glDraw.battleNoBackdrop, 12);
  assert.equal(result.bundle.glDraw.battleTwoBackdrops, 60);
  assert.equal(result.bundle.glDraw.scrollPrebakedBackdrop, 20);
  assert.equal(result.bundle.glDraw.scrollLiveBackdrop, 48);
  assert.equal(result.bundle.glDraw.counting.threeExcluded, true);

  // report identity
  assert.equal(result.report.schemaVersion, 'audit-m1-formal-gate-report/1');
  assert.equal(result.report.kind, 'audit-m1-formal-gate-report');
  assert.equal(result.report.milestone, 'M1');
  assert.equal(result.report.generatedAt, FIXED_GENERATED_AT);
  assert.equal(result.report.windowValid, true);
  assert.equal(result.report.exclusiveWindow, true);
  assert.deepEqual(result.report.outerMeta, makeGreenOuterMeta());
  assert.deepEqual(result.report.disclosure.golden, { provenance: 'official-chrome', goldenKind: 'official-golden' });
  assert.deepEqual(result.report.evidenceLayers.measured, [SYNTHETIC_DISCLAIMER], '证据分层必须保留合成声明（非实测）');

  // verdict identity
  assert.equal(result.verdict.verdictSchemaVersion, M1_FORMAL_VERDICT_SCHEMA_VERSION);
  assert.equal(result.verdict.formalPass, true);
  assert.equal(result.verdict.accepted, true);
  assert.equal(result.verdict.gates.length, M1_FORMAL_REQUIRED_GATE_COUNT);
  assert.equal(result.verdict.summary.totalCount, 17);
  assert.equal(result.verdict.summary.passedCount, 17);
  assert.equal(result.verdict.summary.failedCount, 0);
  assert.equal(result.verdict.summary.missingCount, 0);
  assert.equal(result.verdict.summary.notMeasuredCount, 0);
  assert.equal(result.verdict.summary.notApplicableCount, 0);
  assert.equal(result.verdict.summary.windowValid, true);
  assert.equal(result.verdict.summary.exclusiveWindow, true);
  assert.equal(result.verdict.summary.windowEvidenceSource, 'outerMeta-verified');
  assert.equal(result.verdict.summary.goldenKind, 'official-golden');
  assert.equal(result.verdict.summary.goldenProvenance, 'official-chrome');
  assert.equal(result.verdict.window.windowValid, true);
  assert.equal(result.verdict.window.exclusiveWindow, true);
  assert.equal(result.verdict.window.source, 'outerMeta-verified');
  assert.equal(result.verdict.window.conflict, false);
  assert.equal(result.verdict.window.outerMetaPresent, true);
  assert.deepEqual(result.verdict.window.failedChecks, []);
  assert.deepEqual(result.verdict.rejectedReasons, []);
  assert.deepEqual(result.verdictCrossCheck, {
    performed: true,
    match: true,
    producerFormalPass: true,
    evaluatorFormalPass: true,
  });

  assertDeepFrozen(result);

  // Independent re-verification of the emitted bundle through the whole M1 chain.
  const normalized = normalizeM1MeasurementBundle(result.bundle);
  assert.equal(normalized.ok, true, JSON.stringify(normalized.errors));
  const produced = produceM1FormalGateReport({
    outerMeta: result.report.outerMeta,
    bundle: result.bundle,
    generatedAt: FIXED_GENERATED_AT,
  });
  assert.equal(produced.ok, true, JSON.stringify(produced.errors));
  assert.equal(produced.schema.ok, true, JSON.stringify(produced.schema.errors));
  assert.equal(produced.verdict.formalPass, true, JSON.stringify(produced.verdict.rejectedReasons));
  assert.equal(produced.verdict.summary.passedCount, M1_FORMAL_REQUIRED_GATE_COUNT);
  const direct = evaluateM1FormalGateReport(result.report);
  assert.equal(direct.formalPass, true);
  assert.equal(direct.window.source, 'outerMeta-verified');

  // The synthetic disclaimer means this green path is NOT real measured evidence.
  assert.equal(result.report.evidenceLayers.measured.length, 1);
  assert.equal(result.report.evidenceLayers.measured[0], SYNTHETIC_DISCLAIMER);
  // options/drivers were not mutated.
  assert.equal(options.drivers, drivers);
  assert.equal(options.dryRun, false);
});

test('m369: driver context carries windowId / inWindow flags / locked timeout and is frozen; calls stay in order', async () => {
  const { drivers, calls } = makeFakeDrivers();
  const result = await runWithDrivers(drivers, { windowId: 'win-ctx', phaseTimeoutMs: 4321 });
  assert.equal(result.ok, true, JSON.stringify(result.errors));
  assert.equal(calls.length, 9);
  const expectedInWindow = {
    prepareWindow: false,
    runColdMountArm: true,
    runHudL1Arm: true,
    runBoxArm: true,
    runVsChromeArm: true,
    runIrVsOldArm: true,
    runGlDrawArm: true,
    runScrollArm: true,
    readOuterMeta: false,
  };
  for (const [name, ctx] of calls) {
    assert.equal(ctx.windowId, 'win-ctx', name);
    assert.equal(ctx.inWindow, expectedInWindow[name], name);
    assert.equal(ctx.phaseId, M1_WINDOW_DRIVER_PHASE_MAP[name], name);
    assert.equal(ctx.timeoutMs, 4321, name);
    assert.deepEqual(Object.keys(ctx).sort(), ['inWindow', 'phaseId', 'timeoutMs', 'windowId'], name);
    assertDeepFrozen(ctx);
  }
  assert.deepEqual(calls.map(([name]) => name), M1_WINDOW_DRIVER_NAMES);
  assert.equal(calls.filter(([, ctx]) => ctx.inWindow === true).length, 7);
});

test('m369: repeated runs with fixed generatedAt are deterministic and do not mutate plan/drivers', async () => {
  const { drivers: driversA } = makeFakeDrivers();
  const { drivers: driversB } = makeFakeDrivers();
  const r1 = await runWithDrivers(driversA);
  const r2 = await runWithDrivers(driversB);
  assert.equal(r1.formalPass, true);
  assert.equal(r2.formalPass, true);
  assert.equal(JSON.stringify(r1.report), JSON.stringify(r2.report));
  assert.equal(JSON.stringify(r1.bundle), JSON.stringify(r2.bundle));
  assert.equal(JSON.stringify(r1.verdict.summary), JSON.stringify(r2.verdict.summary));
  assert.equal(JSON.stringify(r1.verdict.gates), JSON.stringify(r2.verdict.gates));
  assert.equal(r1.generatedAt, FIXED_GENERATED_AT);
  assert.equal(r2.generatedAt, FIXED_GENERATED_AT);
});

// ---------------------------------------------------------------------------
// 5. Driver failures / timeout / honest evaluator reject
// ---------------------------------------------------------------------------

test('m369: async driver throw fails its phase, blocks the rest, and stops calling later drivers', async () => {
  let laterCalled = 0;
  const { drivers, calls } = makeFakeDrivers({
    runBoxArm: async () => { throw new Error('box boom'); },
    runVsChromeArm: async () => { laterCalled += 1; return makeVsChromeArm(); },
    runIrVsOldArm: async () => { laterCalled += 1; return makeIrVsOldArm(); },
  });
  const result = await runWithDrivers(drivers);
  assertFailClosed(result, 'async box throw', 'driver-threw');
  assert.equal(laterCalled, 0, '失败后的驱动不得再被调用');
  assert.equal(result.state.failedPhaseId, 'box');
  assert.equal(result.errors[0].phase, 'box');
  assert.match(result.errors[0].message, /box boom/);
  assert.deepEqual(calls.map(([name]) => name), ['prepareWindow', 'runColdMountArm', 'runHudL1Arm']);
  const statuses = Object.fromEntries(result.phases.map((p) => [p.id, p.status]));
  assert.equal(statuses['pre-lock-prep'], 'passed');
  assert.equal(statuses['cold-mount'], 'passed');
  assert.equal(statuses['hud-l1'], 'passed');
  assert.equal(statuses.box, 'failed');
  for (const id of M1_WINDOW_PHASE_IDS.slice(4)) assert.equal(statuses[id], 'blocked', id);
});

test('m369: synchronous driver throw fails the scroll phase fail-closed', async () => {
  const { drivers } = makeFakeDrivers({
    runScrollArm: () => { throw new Error('sync scroll boom'); },
  });
  const result = await runWithDrivers(drivers);
  assertFailClosed(result, 'sync scroll throw', 'driver-threw');
  assert.equal(result.state.failedPhaseId, 'scroll');
  assert.equal(result.errors[0].phase, 'scroll');
  assert.match(result.errors[0].message, /sync scroll boom/);
});

test('m369: driver timeout (over-budget phase) fails closed with phase-timeout and stops the run', async () => {
  const { drivers } = makeFakeDrivers({
    runHudL1Arm: () => new Promise(() => {}),
  });
  const result = await runWithDrivers(drivers, { phaseTimeoutMs: 40 });
  assertFailClosed(result, 'hud-l1 timeout', 'phase-timeout');
  assert.equal(result.state.failedPhaseId, 'hud-l1');
  assert.equal(result.errors[0].phase, 'hud-l1');
  assert.equal(result.errors[0].timeoutMs, 40);
  const statuses = Object.fromEntries(result.phases.map((p) => [p.id, p.status]));
  assert.equal(statuses['cold-mount'], 'passed');
  assert.equal(statuses['hud-l1'], 'failed');
  assert.equal(statuses.box, 'blocked');
  assert.equal(statuses.evaluator, 'blocked');
});

test('m369: a driver that resolves within its phase budget is not timed out (timeout budget is honored)', async () => {
  const { drivers } = makeFakeDrivers({
    runGlDrawArm: () => new Promise((resolve) => setTimeout(() => resolve(makeGlDraw()), 10)),
  });
  const result = await runWithDrivers(drivers, { phaseTimeoutMs: 800 });
  assert.equal(result.ok, true, JSON.stringify(result.errors));
  assert.equal(result.formalPass, true, JSON.stringify(result.verdict ? result.verdict.rejectedReasons : result.errors));
  assert.equal(result.phases.find((p) => p.id === 'gl-draw').status, 'passed');
});

test('m369: pipeline-complete 但 evaluator REJECT 的诚实报告不得转绿（ok=true 仅表示编排完成，formalPass/overallPass 由 evaluator 裁决）', async () => {
  const overCold = makeColdMount();
  overCold.frameMs = { max: 25.5, samples: [20, 22, 25.5] };
  const overVs = makeVsChromeArm();
  overVs.perDpr[1].ink = 0.9;
  overVs.perDpr[2].ink = 0.9;
  const { drivers } = makeFakeDrivers({
    runColdMountArm: async () => overCold,
    runVsChromeArm: async () => overVs,
  });
  const result = await runWithDrivers(drivers);
  assert.equal(result.ok, true, JSON.stringify(result.errors));
  assert.equal(result.executed, true);
  assert.equal(result.state.status, 'passed');
  assert.equal(result.state.passedCount, 12);
  assert.ok(result.bundle !== null);
  assert.ok(result.report !== null);
  assert.ok(result.verdict !== null);
  assert.equal(result.verdict.formalPass, false);
  assert.equal(result.verdict.accepted, false);
  assert.equal(result.formalPass, false);
  assert.equal(result.overallPass, false);
  assert.deepEqual(result.verdictCrossCheck, {
    performed: true,
    match: true,
    producerFormalPass: false,
    evaluatorFormalPass: false,
  });
  assert.ok(result.verdict.rejectedReasons.some((r) => r.code === 'gate-failed'), JSON.stringify(result.verdict.rejectedReasons));
  assert.equal(result.verdict.summary.passedCount, 15);
  assert.equal(result.verdict.summary.failedCount, 2);
  assert.deepEqual(
    result.verdict.gates.filter((g) => g.status === 'fail').map((g) => g.gateId).sort(),
    [M1_GATE_IDS.coldMountFrameMs, M1_GATE_IDS.vsChromeInk].sort(),
  );
  assert.equal(result.bundle.coldMount.frameMs.max, 25.5, '超硬门数值照实输出，不洗绿');
  assert.equal(result.bundle.vsChrome.ink, 0.9);
  assertDeepFrozen(result);
});

// ---------------------------------------------------------------------------
// 6. Non-JSON driver outputs (strict snapshot)
// ---------------------------------------------------------------------------

test('m369: non-JSON driver outputs (undefined, NaN, throwing getter, class instance, __proto__, sparse array, undefined field) are rejected', async () => {
  {
    const { drivers } = makeFakeDrivers({ prepareWindow: async () => undefined });
    const result = await runWithDrivers(drivers);
    assertFailClosed(result, 'undefined prep', 'invalid-output');
    assert.equal(result.errors[0].phase, 'pre-lock-prep');
    assert.equal(result.errors[0].details.errors[0].code, 'invalid-type');
  }
  {
    const bad = makeColdMount();
    bad.frameMs.max = Number.NaN;
    const { drivers } = makeFakeDrivers({ runColdMountArm: async () => bad });
    const result = await runWithDrivers(drivers);
    assertFailClosed(result, 'NaN nested', 'invalid-output');
    assert.equal(result.errors[0].phase, 'cold-mount');
    assert.equal(result.errors[0].details.errors[0].code, 'invalid-number');
  }
  {
    const { drivers } = makeFakeDrivers({
      runBoxArm: async () => {
        const raw = makeBoxArm();
        Object.defineProperty(raw, 'source', {
          enumerable: true,
          configurable: true,
          get() { throw new Error('getter-explodes'); },
        });
        return raw;
      },
    });
    const result = await runWithDrivers(drivers);
    assertFailClosed(result, 'throwing getter', 'invalid-output');
    assert.equal(result.errors[0].phase, 'box');
    assert.equal(result.errors[0].details.errors[0].code, 'unreadable-field');
  }
  {
    class FakeScroll {
      constructor() {
        Object.assign(this, makeScroll());
      }
    }
    const { drivers } = makeFakeDrivers({ runScrollArm: async () => new FakeScroll() });
    const result = await runWithDrivers(drivers);
    assertFailClosed(result, 'class instance', 'invalid-output');
    assert.equal(result.errors[0].phase, 'scroll');
    assert.equal(result.errors[0].details.errors[0].code, 'non-plain-object');
  }
  {
    const prep = makePrep();
    Object.defineProperty(prep, '__proto__', { value: { polluted: true }, enumerable: true, configurable: true, writable: true });
    const { drivers } = makeFakeDrivers({ prepareWindow: async () => prep });
    const result = await runWithDrivers(drivers);
    assertFailClosed(result, '__proto__ own key', 'invalid-output');
    assert.equal(result.errors[0].phase, 'pre-lock-prep');
    assert.equal(result.errors[0].details.errors[0].code, 'forbidden-key');
  }
  {
    const bad = makeColdMount();
    // eslint-disable-next-line no-sparse-arrays
    bad.frameMs.samples = [1, , 2];
    const { drivers } = makeFakeDrivers({ runColdMountArm: async () => bad });
    const result = await runWithDrivers(drivers);
    assertFailClosed(result, 'sparse samples array', 'invalid-output');
    assert.equal(result.errors[0].phase, 'cold-mount');
    assert.equal(result.errors[0].details.errors[0].code, 'invalid-type');
  }
  {
    const bad = makeGlDraw();
    bad.battleTwoBackdrops = undefined;
    const { drivers } = makeFakeDrivers({ runGlDrawArm: async () => bad });
    const result = await runWithDrivers(drivers);
    assertFailClosed(result, 'own undefined field', 'invalid-output');
    assert.equal(result.errors[0].phase, 'gl-draw');
    assert.equal(result.errors[0].details.errors[0].code, 'invalid-type');
  }
  {
    const cyc = makeHudL1();
    cyc.self = cyc;
    const { drivers } = makeFakeDrivers({ runHudL1Arm: async () => cyc });
    const result = await runWithDrivers(drivers);
    assertFailClosed(result, 'cyclic output', 'invalid-output');
    assert.equal(result.errors[0].phase, 'hud-l1');
    assert.equal(result.errors[0].details.errors[0].code, 'cyclic-input');
  }
});

// ---------------------------------------------------------------------------
// 7. Arm validator mutation tables (per-phase fail-closed structure)
// ---------------------------------------------------------------------------

function runMutationTable(mutations) {
  return (async () => {
    for (const m of mutations) {
      const { drivers } = makeFakeDrivers(m.override);
      const result = await runWithDrivers(drivers);
      assertFailClosed(result, m.label, m.expectedCode);
      assert.equal(result.errors[0].phase, m.expectedPhase, `${m.label}: 失败阶段应为 ${m.expectedPhase}，实际 ${result.errors[0].phase}`);
      assert.equal(result.state.failedPhaseId, m.expectedPhase, m.label);
    }
  })();
}

test('m369: pre-lock-prep 校验——缺字段/禁止窗口与阈值/非正式环境 manifest 全部 fail-closed', async () => {
  const mutations = [
    {
      label: 'prep 缺 manifest',
      override: { prepareWindow: async () => { const p = makePrep(); delete p.manifest; return p; } },
      expectedCode: 'pre-lock-prep-missing-field', expectedPhase: 'pre-lock-prep',
    },
    {
      label: 'prep 缺 disclosure',
      override: { prepareWindow: async () => { const p = makePrep(); delete p.disclosure; return p; } },
      expectedCode: 'pre-lock-prep-missing-field', expectedPhase: 'pre-lock-prep',
    },
    {
      label: 'prep 夹带 outerMeta',
      override: { prepareWindow: async () => ({ ...makePrep(), outerMeta: makeGreenOuterMeta() }) },
      expectedCode: 'pre-lock-prep-forbidden-field', expectedPhase: 'pre-lock-prep',
    },
    {
      label: 'prep 夹带 windowValid',
      override: { prepareWindow: async () => ({ ...makePrep(), windowValid: true }) },
      expectedCode: 'pre-lock-prep-forbidden-field', expectedPhase: 'pre-lock-prep',
    },
    {
      label: 'prep 夹带 thresholds',
      override: { prepareWindow: async () => ({ ...makePrep(), thresholds: { box: 99 } }) },
      expectedCode: 'pre-lock-prep-forbidden-field', expectedPhase: 'pre-lock-prep',
    },
    {
      label: 'prep 夹带冷挂载臂数据',
      override: { prepareWindow: async () => ({ ...makePrep(), coldMount: makeColdMount() }) },
      expectedCode: 'pre-lock-prep-forbidden-field', expectedPhase: 'pre-lock-prep',
    },
    {
      label: 'prep 未知字段',
      override: { prepareWindow: async () => ({ ...makePrep(), extraField: 1 }) },
      expectedCode: 'pre-lock-prep-unexpected-field', expectedPhase: 'pre-lock-prep',
    },
    {
      label: 'prep environment 非对象',
      override: { prepareWindow: async () => ({ ...makePrep(), environment: null }) },
      expectedCode: 'pre-lock-prep-invalid-output', expectedPhase: 'pre-lock-prep',
    },
    {
      label: 'manifest os.platform=linux',
      override: {
        prepareWindow: async () => {
          const p = makePrep();
          p.manifest.os = { platform: 'linux', arch: 'x64' };
          return p;
        },
      },
      expectedCode: 'pre-lock-prep-invalid-manifest', expectedPhase: 'pre-lock-prep',
    },
    {
      label: 'manifest chrome 140',
      override: {
        prepareWindow: async () => {
          const p = makePrep();
          p.manifest.chrome = { version: '140.0.7339.16', headless: true };
          return p;
        },
      },
      expectedCode: 'pre-lock-prep-invalid-manifest', expectedPhase: 'pre-lock-prep',
    },
    {
      label: 'manifest GPU SwiftShader',
      override: {
        prepareWindow: async () => {
          const p = makePrep();
          p.manifest.gpu.unmaskedRenderer = 'ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device (Subzero) (0x0000C0DE)), SwiftShader driver)';
          return p;
        },
      },
      expectedCode: 'pre-lock-prep-invalid-manifest', expectedPhase: 'pre-lock-prep',
    },
    {
      label: 'manifest 缺字体指纹',
      override: {
        prepareWindow: async () => {
          const p = makePrep();
          delete p.manifest.fonts;
          return p;
        },
      },
      expectedCode: 'pre-lock-prep-invalid-manifest', expectedPhase: 'pre-lock-prep',
    },
    {
      label: 'manifest 缺 viewport',
      override: {
        prepareWindow: async () => {
          const p = makePrep();
          delete p.manifest.viewport;
          return p;
        },
      },
      expectedCode: 'pre-lock-prep-invalid-manifest', expectedPhase: 'pre-lock-prep',
    },
    {
      label: 'manifest viewport.width=0',
      override: {
        prepareWindow: async () => {
          const p = makePrep();
          p.manifest.viewport.width = 0;
          return p;
        },
      },
      expectedCode: 'pre-lock-prep-invalid-manifest', expectedPhase: 'pre-lock-prep',
    },
    {
      label: 'manifest dprs 缺 DPR2',
      override: {
        prepareWindow: async () => {
          const p = makePrep();
          p.manifest.dprs = [1];
          return p;
        },
      },
      expectedCode: 'pre-lock-prep-invalid-manifest', expectedPhase: 'pre-lock-prep',
    },
  ];
  await runMutationTable(mutations);
});

test('m369: coldMount / hudL1 测量段畸形、缺失、夹带窗口声明全部 fail-closed', async () => {
  const mutations = [
    {
      label: 'coldMount frameMs=null',
      override: { runColdMountArm: async () => { const c = makeColdMount(); c.frameMs = null; return c; } },
      expectedCode: 'invalid-type', expectedPhase: 'cold-mount',
    },
    {
      label: 'coldMount frameMs.max 负值',
      override: { runColdMountArm: async () => { const c = makeColdMount(); c.frameMs = { max: -1, samples: [1] }; return c; } },
      expectedCode: 'invalid-value', expectedPhase: 'cold-mount',
    },
    {
      label: 'coldMount frameMs.samples 空数组',
      override: { runColdMountArm: async () => { const c = makeColdMount(); c.frameMs.samples = []; return c; } },
      expectedCode: 'invalid-value', expectedPhase: 'cold-mount',
    },
    {
      label: 'coldMount frameMs 缺 max',
      override: { runColdMountArm: async () => { const c = makeColdMount(); delete c.frameMs.max; return c; } },
      expectedCode: 'missing-field', expectedPhase: 'cold-mount',
    },
    {
      label: 'coldMount rowT 负值',
      override: { runColdMountArm: async () => { const c = makeColdMount(); c.rowT = -1; return c; } },
      expectedCode: 'invalid-value', expectedPhase: 'cold-mount',
    },
    {
      label: 'coldMount wallToSettled 字符串',
      override: { runColdMountArm: async () => { const c = makeColdMount(); c.wallToSettled = '45.6'; return c; } },
      expectedCode: 'invalid-type', expectedPhase: 'cold-mount',
    },
    {
      label: 'coldMount 缺 syncMs',
      override: { runColdMountArm: async () => { const c = makeColdMount(); delete c.syncMs; return c; } },
      expectedCode: 'missing-field', expectedPhase: 'cold-mount',
    },
    {
      label: 'coldMount 夹带 windowValid 自报',
      override: { runColdMountArm: async () => ({ ...makeColdMount(), windowValid: true }) },
      expectedCode: 'window-claim-forbidden', expectedPhase: 'cold-mount',
    },
    {
      label: 'coldMount 夹带豁免声明 capabilities',
      override: { runColdMountArm: async () => ({ ...makeColdMount(), capabilities: { textRendering: false } }) },
      expectedCode: 'forbidden-exemption-field', expectedPhase: 'cold-mount',
    },
    {
      label: 'coldMount 夹带阈值覆盖',
      override: { runColdMountArm: async () => ({ ...makeColdMount(), thresholds: { coldMountFrameMs: 99 } }) },
      expectedCode: 'threshold-override-rejected', expectedPhase: 'cold-mount',
    },
    {
      label: 'hudL1.kernelStep 非整数',
      override: { runHudL1Arm: async () => { const h = makeHudL1(); h.kernelStep = 0.5; return h; } },
      expectedCode: 'invalid-value', expectedPhase: 'hud-l1',
    },
    {
      label: 'hudL1.measureText 负值',
      override: { runHudL1Arm: async () => { const h = makeHudL1(); h.measureText = -1; return h; } },
      expectedCode: 'invalid-value', expectedPhase: 'hud-l1',
    },
    {
      label: 'hudL1.slotJsMs=null',
      override: { runHudL1Arm: async () => { const h = makeHudL1(); h.slotJsMs = null; return h; } },
      expectedCode: 'invalid-type', expectedPhase: 'hud-l1',
    },
    {
      label: 'hudL1.slotJsMs.samples 空数组',
      override: { runHudL1Arm: async () => { const h = makeHudL1(); h.slotJsMs.samples = []; return h; } },
      expectedCode: 'invalid-value', expectedPhase: 'hud-l1',
    },
    {
      label: 'hudL1.slotJsMs.median 字符串',
      override: { runHudL1Arm: async () => { const h = makeHudL1(); h.slotJsMs.median = '0.012'; return h; } },
      expectedCode: 'invalid-type', expectedPhase: 'hud-l1',
    },
    {
      label: 'hudL1.slotJsMs 缺 samples',
      override: { runHudL1Arm: async () => { const h = makeHudL1(); delete h.slotJsMs.samples; return h; } },
      expectedCode: 'missing-field', expectedPhase: 'hud-l1',
    },
    {
      label: 'hudL1 夹带 windowValid 自报',
      override: { runHudL1Arm: async () => ({ ...makeHudL1(), windowValid: true }) },
      expectedCode: 'window-claim-forbidden', expectedPhase: 'hud-l1',
    },
  ];
  await runMutationTable(mutations);
});

test('m369: box / vsChrome / irVsOld 视觉三臂缺失、畸形、非官方 golden、跨环境声明全部 fail-closed', async () => {
  const mutations = [
    {
      label: 'box.source 公式自洽',
      override: { runBoxArm: async () => { const b = makeBoxArm(); b.source = 'formula-self-consistency'; return b; } },
      expectedCode: 'box-source-invalid', expectedPhase: 'box',
    },
    {
      label: 'box 缺 environment',
      override: { runBoxArm: async () => { const b = makeBoxArm(); delete b.environment; return b; } },
      expectedCode: 'missing-field', expectedPhase: 'box',
    },
    {
      label: 'box.perDpr 缺失',
      override: { runBoxArm: async () => { const b = makeBoxArm(); delete b.perDpr; return b; } },
      expectedCode: 'missing-field', expectedPhase: 'box',
    },
    {
      label: 'box 缺 DPR2',
      override: { runBoxArm: async () => { const b = makeBoxArm(); delete b.perDpr[2]; return b; } },
      expectedCode: 'missing-dpr', expectedPhase: 'box',
    },
    {
      label: 'box.perDpr.1.maxBoxDelta 负值',
      override: { runBoxArm: async () => { const b = makeBoxArm(); b.perDpr[1].maxBoxDelta = -0.1; return b; } },
      expectedCode: 'invalid-value', expectedPhase: 'box',
    },
    {
      label: 'box.perDpr.1.rectDiffCount 非整数',
      override: { runBoxArm: async () => { const b = makeBoxArm(); b.perDpr[1].rectDiffCount = 1.5; return b; } },
      expectedCode: 'invalid-value', expectedPhase: 'box',
    },
    {
      label: 'box.perDpr.1.onlyReference 字符串',
      override: { runBoxArm: async () => { const b = makeBoxArm(); b.perDpr[1].onlyReference = '0'; return b; } },
      expectedCode: 'invalid-type', expectedPhase: 'box',
    },
    {
      label: 'box.perDpr.1.textMismatches > 0',
      override: { runBoxArm: async () => { const b = makeBoxArm(); b.perDpr[1].textMismatches = 2; return b; } },
      expectedCode: 'text-mismatch', expectedPhase: 'box',
    },
    {
      label: 'box.perDpr.1.textMismatches 非整数',
      override: { runBoxArm: async () => { const b = makeBoxArm(); b.perDpr[1].textMismatches = 1.5; return b; } },
      expectedCode: 'invalid-metric', expectedPhase: 'box',
    },
    {
      label: 'box 夹带 windowValid 自报',
      override: { runBoxArm: async () => ({ ...makeBoxArm(), windowValid: true }) },
      expectedCode: 'window-claim-forbidden', expectedPhase: 'box',
    },
    {
      label: 'vsChrome.goldenKind=dom-mirror',
      override: { runVsChromeArm: async () => { const v = makeVsChromeArm(); v.goldenKind = 'dom-mirror'; return v; } },
      expectedCode: 'golden-kind-invalid', expectedPhase: 'vs-chrome',
    },
    {
      label: 'vsChrome.goldenKind 缺失',
      override: { runVsChromeArm: async () => { const v = makeVsChromeArm(); delete v.goldenKind; return v; } },
      expectedCode: 'golden-kind-missing', expectedPhase: 'vs-chrome',
    },
    {
      label: 'vsChrome.goldenKind 非字符串',
      override: { runVsChromeArm: async () => { const v = makeVsChromeArm(); v.goldenKind = true; return v; } },
      expectedCode: 'golden-kind-invalid', expectedPhase: 'vs-chrome',
    },
    {
      label: 'vsChrome.goldenProvenance=dom-mirror',
      override: { runVsChromeArm: async () => { const v = makeVsChromeArm(); v.goldenProvenance = 'dom-mirror'; return v; } },
      expectedCode: 'golden-provenance-invalid', expectedPhase: 'vs-chrome',
    },
    {
      label: 'vsChrome 缺 goldenEnvironment',
      override: { runVsChromeArm: async () => { const v = makeVsChromeArm(); delete v.goldenEnvironment; return v; } },
      expectedCode: 'missing-field', expectedPhase: 'vs-chrome',
    },
    {
      label: 'vsChrome.goldenSource 非字符串',
      override: { runVsChromeArm: async () => { const v = makeVsChromeArm(); v.goldenSource = 42; return v; } },
      expectedCode: 'invalid-type', expectedPhase: 'vs-chrome',
    },
    {
      label: 'vsChrome.perDpr.1.paint 负值',
      override: { runVsChromeArm: async () => { const v = makeVsChromeArm(); v.perDpr[1].paint = -0.001; return v; } },
      expectedCode: 'invalid-value', expectedPhase: 'vs-chrome',
    },
    {
      label: 'vsChrome.perDpr.1.blob 非整数',
      override: { runVsChromeArm: async () => { const v = makeVsChromeArm(); v.perDpr[1].blob = 1.5; return v; } },
      expectedCode: 'invalid-value', expectedPhase: 'vs-chrome',
    },
    {
      label: 'vsChrome.perDpr.2.ink 字符串',
      override: { runVsChromeArm: async () => { const v = makeVsChromeArm(); v.perDpr[2].ink = '0.1'; return v; } },
      expectedCode: 'invalid-type', expectedPhase: 'vs-chrome',
    },
    {
      label: 'vsChrome.perDpr.1.inkMass 缺失',
      override: { runVsChromeArm: async () => { const v = makeVsChromeArm(); delete v.perDpr[1].inkMass; return v; } },
      expectedCode: 'missing-field', expectedPhase: 'vs-chrome',
    },
    {
      label: 'vsChrome.perDpr.1.textRectsCount=0',
      override: { runVsChromeArm: async () => { const v = makeVsChromeArm(); v.perDpr[1].textRectsCount = 0; return v; } },
      expectedCode: 'ink-unmeasured', expectedPhase: 'vs-chrome',
    },
    {
      label: 'vsChrome.perDpr.1.textRectsCount 缺失',
      override: { runVsChromeArm: async () => { const v = makeVsChromeArm(); delete v.perDpr[1].textRectsCount; return v; } },
      expectedCode: 'ink-unmeasured', expectedPhase: 'vs-chrome',
    },
    {
      label: 'vsChrome.perDpr.2.evaluatedInkMassBands=0',
      override: { runVsChromeArm: async () => { const v = makeVsChromeArm(); v.perDpr[2].evaluatedInkMassBands = 0; return v; } },
      expectedCode: 'ink-unmeasured', expectedPhase: 'vs-chrome',
    },
    {
      label: 'vsChrome.perDpr.1.evaluatedInkMassBands 非整数',
      override: { runVsChromeArm: async () => { const v = makeVsChromeArm(); v.perDpr[1].evaluatedInkMassBands = 1.5; return v; } },
      expectedCode: 'invalid-metric', expectedPhase: 'vs-chrome',
    },
    {
      label: 'vsChrome.perDpr.1.textMismatches=1',
      override: { runVsChromeArm: async () => { const v = makeVsChromeArm(); v.perDpr[1].textMismatches = 1; return v; } },
      expectedCode: 'text-mismatch', expectedPhase: 'vs-chrome',
    },
    {
      label: 'vsChrome 缺 DPR2',
      override: { runVsChromeArm: async () => { const v = makeVsChromeArm(); delete v.perDpr[2]; return v; } },
      expectedCode: 'missing-dpr', expectedPhase: 'vs-chrome',
    },
    {
      label: 'vsChrome 夹带豁免字段 inkApplicable',
      override: { runVsChromeArm: async () => ({ ...makeVsChromeArm(), inkApplicable: false }) },
      expectedCode: 'forbidden-exemption-field', expectedPhase: 'vs-chrome',
    },
    {
      label: 'irVsOld.settled=false',
      override: { runIrVsOldArm: async () => { const i = makeIrVsOldArm(); i.settled = false; return i; } },
      expectedCode: 'irvsold-not-settled', expectedPhase: 'ir-vs-old',
    },
    {
      label: 'irVsOld.settled 缺失',
      override: { runIrVsOldArm: async () => { const i = makeIrVsOldArm(); delete i.settled; return i; } },
      expectedCode: 'irvsold-not-settled', expectedPhase: 'ir-vs-old',
    },
    {
      label: 'irVsOld.arm=l1-self',
      override: { runIrVsOldArm: async () => { const i = makeIrVsOldArm(); i.arm = 'l1-self'; return i; } },
      expectedCode: 'irvsold-arm-invalid', expectedPhase: 'ir-vs-old',
    },
    {
      label: 'irVsOld 缺 environment',
      override: { runIrVsOldArm: async () => { const i = makeIrVsOldArm(); delete i.environment; return i; } },
      expectedCode: 'missing-field', expectedPhase: 'ir-vs-old',
    },
    {
      label: 'irVsOld.perDpr.1.deltaGt4 非整数',
      override: { runIrVsOldArm: async () => { const i = makeIrVsOldArm(); i.perDpr[1].deltaGt4 = 1.5; return i; } },
      expectedCode: 'invalid-value', expectedPhase: 'ir-vs-old',
    },
    {
      label: 'irVsOld.perDpr.2.maxDelta 负值',
      override: { runIrVsOldArm: async () => { const i = makeIrVsOldArm(); i.perDpr[2].maxDelta = -1; return i; } },
      expectedCode: 'invalid-value', expectedPhase: 'ir-vs-old',
    },
    {
      label: 'irVsOld.perDpr 缺失',
      override: { runIrVsOldArm: async () => { const i = makeIrVsOldArm(); delete i.perDpr; return i; } },
      expectedCode: 'missing-field', expectedPhase: 'ir-vs-old',
    },
  ];
  await runMutationTable(mutations);
});

test('m369: glDraw / scroll 臂 not-measured null、缺失、类型错误、未剔除 Three 全部 fail-closed', async () => {
  const mutations = [
    {
      label: 'glDraw battleTwoBackdrops=null（M336 原型 not-measured）',
      override: { runGlDrawArm: async () => { const g = makeGlDraw(); g.battleTwoBackdrops = null; return g; } },
      expectedCode: 'invalid-type', expectedPhase: 'gl-draw',
    },
    {
      label: 'glDraw scrollPrebakedBackdrop=null',
      override: { runGlDrawArm: async () => { const g = makeGlDraw(); g.scrollPrebakedBackdrop = null; return g; } },
      expectedCode: 'invalid-type', expectedPhase: 'gl-draw',
    },
    {
      label: 'glDraw scrollLiveBackdrop=null',
      override: { runGlDrawArm: async () => { const g = makeGlDraw(); g.scrollLiveBackdrop = null; return g; } },
      expectedCode: 'invalid-type', expectedPhase: 'gl-draw',
    },
    {
      label: 'glDraw 缺 battleNoBackdrop',
      override: { runGlDrawArm: async () => { const g = makeGlDraw(); delete g.battleNoBackdrop; return g; } },
      expectedCode: 'missing-field', expectedPhase: 'gl-draw',
    },
    {
      label: 'glDraw battleNoBackdrop 字符串',
      override: { runGlDrawArm: async () => { const g = makeGlDraw(); g.battleNoBackdrop = '12'; return g; } },
      expectedCode: 'invalid-type', expectedPhase: 'gl-draw',
    },
    {
      label: 'glDraw battleNoBackdrop 负值',
      override: { runGlDrawArm: async () => { const g = makeGlDraw(); g.battleNoBackdrop = -1; return g; } },
      expectedCode: 'invalid-value', expectedPhase: 'gl-draw',
    },
    {
      label: 'glDraw.counting.threeExcluded=false',
      override: {
        runGlDrawArm: async () => {
          const g = makeGlDraw();
          g.counting.threeExcluded = false;
          return g;
        },
      },
      expectedCode: 'gl-three-not-excluded', expectedPhase: 'gl-draw',
    },
    {
      label: 'glDraw.counting.threeExcluded 字符串',
      override: {
        runGlDrawArm: async () => {
          const g = makeGlDraw();
          g.counting.threeExcluded = 'true';
          return g;
        },
      },
      expectedCode: 'invalid-type', expectedPhase: 'gl-draw',
    },
    {
      label: 'glDraw.counting 非对象',
      override: { runGlDrawArm: async () => ({ ...makeGlDraw(), counting: 'x' }) },
      expectedCode: 'invalid-type', expectedPhase: 'gl-draw',
    },
    {
      label: 'glDraw 夹带 windowValid 自报',
      override: { runGlDrawArm: async () => ({ ...makeGlDraw(), windowValid: true }) },
      expectedCode: 'window-claim-forbidden', expectedPhase: 'gl-draw',
    },
    {
      label: 'scroll.liveBackdrop.drawMsMean=null',
      override: { runScrollArm: async () => { const s = makeScroll(); s.liveBackdrop.drawMsMean = null; return s; } },
      expectedCode: 'invalid-type', expectedPhase: 'scroll',
    },
    {
      label: 'scroll.prebakedBackdrop.drawMsMean=null',
      override: { runScrollArm: async () => { const s = makeScroll(); s.prebakedBackdrop.drawMsMean = null; return s; } },
      expectedCode: 'invalid-type', expectedPhase: 'scroll',
    },
    {
      label: 'scroll 缺 liveBackdrop',
      override: { runScrollArm: async () => { const s = makeScroll(); delete s.liveBackdrop; return s; } },
      expectedCode: 'missing-field', expectedPhase: 'scroll',
    },
    {
      label: 'scroll.prebakedBackdrop.drawMsMean 负值',
      override: { runScrollArm: async () => { const s = makeScroll(); s.prebakedBackdrop.drawMsMean = -0.1; return s; } },
      expectedCode: 'invalid-value', expectedPhase: 'scroll',
    },
    {
      label: 'scroll.gpuMs=null',
      override: { runScrollArm: async () => { const s = makeScroll(); s.gpuMs = null; return s; } },
      expectedCode: 'invalid-type', expectedPhase: 'scroll',
    },
    {
      label: 'scroll 缺 gpuMs',
      override: { runScrollArm: async () => { const s = makeScroll(); delete s.gpuMs; return s; } },
      expectedCode: 'missing-field', expectedPhase: 'scroll',
    },
    {
      label: 'scroll.frameIntervalP95 字符串',
      override: { runScrollArm: async () => { const s = makeScroll(); s.frameIntervalP95 = '20'; return s; } },
      expectedCode: 'invalid-type', expectedPhase: 'scroll',
    },
    {
      label: 'scroll 夹带阈值覆盖',
      override: { runScrollArm: async () => ({ ...makeScroll(), thresholds: { scrollDrawMsMean: { liveBackdrop: 99 } } }) },
      expectedCode: 'threshold-override-rejected', expectedPhase: 'scroll',
    },
  ];
  await runMutationTable(mutations);
});

// ---------------------------------------------------------------------------
// 8. outerMeta same-window verification (unit + phase)
// ---------------------------------------------------------------------------

test('m369: verifyM1WindowOuterMeta clean summary is frozen and exact; archived attempt-5 accepted / attempt-1 rejected', () => {
  const clean = verifyM1WindowOuterMeta(makeGreenOuterMeta());
  assert.equal(clean.ok, true, JSON.stringify(clean.errors));
  assert.equal(clean.windowValid, true);
  assert.equal(clean.exclusiveWindow, true);
  assert.equal(clean.structureOk, true);
  assert.deepEqual(clean.failedChecks, []);
  assert.deepEqual(clean.errors, []);
  assert.deepEqual(clean.warnings, []);
  assert.ok(clean.checks && clean.checks.probesPass === true);
  assert.equal(clean.checks.sampleCountsMeetMinimum, true);
  assertDeepFrozen(clean);

  const archived5 = JSON.parse(fs.readFileSync(`${AUDIT_DIR}/reports/baseline/outerMeta-attempt-5.json`, 'utf8'));
  const v5 = verifyM1WindowOuterMeta(archived5);
  assert.equal(v5.ok, true, JSON.stringify(v5.errors));
  assert.equal(v5.windowValid, true);
  assert.equal(v5.exclusiveWindow, true);
  assert.equal(v5.structureOk, true);

  const archived1 = JSON.parse(fs.readFileSync(`${AUDIT_DIR}/reports/baseline/outerMeta-attempt-1.json`, 'utf8'));
  const v1 = verifyM1WindowOuterMeta(archived1);
  assert.equal(v1.ok, false);
  assert.equal(v1.windowValid, false);
  const v1Codes = new Set(v1.errors.map((e) => e.code));
  assert.ok(v1Codes.has('outer-meta-field-missing'), JSON.stringify([...v1Codes]));
  assert.ok(v1Codes.has('outer-meta-window-invalid'));
  assert.ok(v1.failedChecks.includes('probesPass'));
  assertDeepFrozen(v1);
});

test('m369: verifyM1WindowOuterMeta shape checks (missing/invalid 27-field guarantees) fail closed', () => {
  const cases = [
    ['缺 preLockProbeRequired', (m) => { delete m.preLockProbeRequired; }, 'outer-meta-field-missing', 'outerMeta.preLockProbeRequired'],
    ['缺 probes', (m) => { delete m.probes; }, 'outer-meta-field-missing', 'outerMeta.probes'],
    ['缺 drainTimedOut', (m) => { delete m.drainTimedOut; }, 'outer-meta-field-missing', 'outerMeta.drainTimedOut'],
    ['缺 functionalPass', (m) => { delete m.functionalPass; }, 'outer-meta-field-missing', 'outerMeta.functionalPass'],
    ['缺 sampleCounts', (m) => { delete m.sampleCounts; }, 'outer-meta-field-missing', 'outerMeta.sampleCounts'],
    ['sampleCounts 缺 steady-battle', (m) => { delete m.sampleCounts['steady-battle']; }, 'outer-meta-field-missing', 'outerMeta.sampleCounts.steady-battle'],
    ['sampleCounts.cold-deck 负值', (m) => { m.sampleCounts['cold-deck'] = -1; }, 'outer-meta-field-invalid', 'outerMeta.sampleCounts.cold-deck'],
    ['preChromeCount 字符串', (m) => { m.preChromeCount = '0'; }, 'outer-meta-field-invalid', 'outerMeta.preChromeCount'],
    ['postSlotsBeforeRelease=1', (m) => { m.postSlotsBeforeRelease = 1; }, 'outer-meta-field-invalid', 'outerMeta.postSlotsBeforeRelease'],
    ['outerLockMissingCount=1', (m) => { m.outerLockMissingCount = 1; }, 'outer-meta-field-invalid', 'outerMeta.outerLockMissingCount'],
    ['foreignAccountingConsistent=false', (m) => { m.foreignAccountingConsistent = false; }, 'outer-meta-field-invalid', 'outerMeta.foreignAccountingConsistent'],
    ['preLockProbeRequired=false', (m) => { m.preLockProbeRequired = false; }, 'outer-meta-field-invalid', 'outerMeta.preLockProbeRequired'],
    ['maxLoadPctObserved 负值', (m) => { m.maxLoadPctObserved = -1; }, 'outer-meta-field-invalid', 'outerMeta.maxLoadPctObserved'],
    ['drainTimedOut 字符串', (m) => { m.drainTimedOut = 'false'; }, 'outer-meta-field-invalid', 'outerMeta.drainTimedOut'],
    ['lockHeldThroughout 字符串', (m) => { m.lockHeldThroughout = 'yes'; }, 'outer-meta-field-invalid', 'outerMeta.lockHeldThroughout'],
    ['postDriftRatio=0', (m) => { m.postDriftRatio = 0; }, 'outer-meta-field-invalid', 'outerMeta.postDriftRatio'],
    ['probes.preWindow.pass 字符串', (m) => { m.probes.preWindow.pass = 'true'; }, 'outer-meta-field-invalid', 'outerMeta.probes.preWindow.pass'],
    ['probes.postWindow.ratioValues 空', (m) => { m.probes.postWindow.ratioValues = []; }, 'outer-meta-field-invalid', 'outerMeta.probes.postWindow.ratioValues'],
    ['probes.preLock 缺 maxDeviationPct', (m) => { delete m.probes.preLock.maxDeviationPct; }, 'outer-meta-field-missing', 'outerMeta.probes.preLock.maxDeviationPct'],
    ['probes 缺 preWindow', (m) => { delete m.probes.preWindow; }, 'outer-meta-field-missing', 'outerMeta.probes.preWindow'],
  ];
  for (const [label, mutate, code, path] of cases) {
    const meta = makeGreenOuterMeta();
    mutate(meta);
    let summary;
    assert.doesNotThrow(() => { summary = verifyM1WindowOuterMeta(meta); }, label);
    assert.equal(summary.ok, false, label);
    assert.equal(summary.structureOk, false, label);
    assert.ok(
      summary.errors.some((e) => e.code === code && e.path === path),
      `${label}: 期望 ${code}@${path}，实际 ${JSON.stringify(summary.errors.map((e) => `${e.code}@${e.path}`).slice(0, 8))}`,
    );
    assertDeepFrozen(summary);
  }
  // lockHeldThroughoutOuterRun alias satisfies the lockHeldThroughout requirement
  const aliasMeta = makeGreenOuterMeta();
  delete aliasMeta.lockHeldThroughout;
  aliasMeta.lockHeldThroughoutOuterRun = true;
  const aliasSummary = verifyM1WindowOuterMeta(aliasMeta);
  assert.equal(aliasSummary.ok, true, JSON.stringify(aliasSummary.errors));
});

test('m369: verifyM1WindowOuterMeta rejects self-report conflicts, declaration conflicts, dirty windows, fatal errors', () => {
  const cases = [
    ['preChromeCount=2 (自报 windowValid=true)', (m) => { m.preChromeCount = 2; }, 'outer-meta-self-report-conflict', false],
    ['preChromeCount=2 且 windowValidChecks 自报 preChromeCountZero=true', (m) => { m.preChromeCount = 2; m.windowValidChecks = { preChromeCountZero: true }; }, 'outer-meta-self-report-conflict', false],
    ['windowValid=false 自报非正式', (m) => { m.windowValid = false; }, 'outer-meta-window-declaration-conflict', true],
    ['exclusiveWindow=false 自报非独占', (m) => { m.exclusiveWindow = false; }, 'outer-meta-exclusive-window-declaration-conflict', true],
    ['windowValid 非布尔', (m) => { m.windowValid = 'true'; }, 'outer-meta-self-report-invalid', true],
    ['exclusiveWindow 非布尔', (m) => { m.exclusiveWindow = 1; }, 'outer-meta-self-report-invalid', true],
    ['windowValidChecks 含 false', (m) => { m.windowValidChecks = { probesPass: false }; }, 'outer-meta-failed-checks-conflict', true],
    ['windowValidChecks 非对象', (m) => { m.windowValidChecks = []; }, 'outer-meta-failed-checks-conflict', true],
    ['windowValidFailedChecks 非空', (m) => { m.windowValidFailedChecks = ['probesPass']; }, 'outer-meta-failed-checks-conflict', true],
    ['windowValidFailedChecks 非数组', (m) => { m.windowValidFailedChecks = 'none'; }, 'outer-meta-failed-checks-conflict', true],
    ['postWindow 探针超限 (probesPass 自报 true)', (m) => { m.probes.postWindow = { pass: true, ratioValues: [1.4] }; }, 'outer-meta-self-report-conflict', false],
    ['postWindow 探针超限 (windowValidChecks 自报 true)', (m) => { m.probes.postWindow = { pass: true, ratioValues: [1.4] }; m.windowValidChecks = { postWindowProbeWithin25Pct: true }; }, 'outer-meta-self-report-conflict', false],
    ['postWindow 探针超限 (windowValidFailedChecks 自报空)', (m) => { m.probes.postWindow = { pass: true, ratioValues: [1.4] }; m.windowValidFailedChecks = []; }, 'outer-meta-self-report-conflict', false],
    ['maxLoadPctObserved=70 (allLoadsOk 自报 true)', (m) => { m.maxLoadPctObserved = 70; }, 'outer-meta-self-report-conflict', false],
    ['probesPass 自报 false', (m) => { m.probesPass = false; }, 'outer-meta-self-report-conflict', false],
    ['fatalError 非空', (m) => { m.fatalError = 'boom'; }, 'outer-meta-fatal-error', true],
    ['probes 缺失但 probesPass=true', (m) => { delete m.probes; }, 'outer-meta-field-missing', false],
    ['lockReleased=false', (m) => { m.lockReleased = false; }, 'outer-meta-self-report-conflict', false],
    ['scriptExitCode=1', (m) => { m.scriptExitCode = 1; }, 'outer-meta-self-report-conflict', false],
    ['contextTrackingValid=false', (m) => { m.contextTrackingValid = false; }, 'outer-meta-self-report-conflict', false],
  ];
  for (const [label, mutate, expectedCode, expectedWindowValid] of cases) {
    const meta = makeGreenOuterMeta();
    mutate(meta);
    const summary = verifyM1WindowOuterMeta(meta);
    assert.equal(summary.ok, false, label);
    assert.equal(summary.windowValid, expectedWindowValid, `${label}: 复核 windowValid 应为 ${expectedWindowValid}`);
    assert.ok(
      summary.errors.some((e) => e.code === expectedCode),
      `${label}: 期望 ${expectedCode}，实际 ${JSON.stringify(summary.errors.map((e) => `${e.code}@${e.path}`).slice(0, 10))}`,
    );
    if (expectedWindowValid === false) {
      assert.ok(summary.failedChecks.length > 0, `${label}: 脏窗必须列出 failedChecks`);
    }
    assertDeepFrozen(summary);
  }

  // exclusiveWindow 独立失败：lockCreatedByWrapper=false 会同时破坏独占证据与 windowValid
  const noLock = makeGreenOuterMeta({ lockCreatedByWrapper: false });
  const noLockSummary = verifyM1WindowOuterMeta(noLock);
  assert.equal(noLockSummary.ok, false);
  assert.equal(noLockSummary.exclusiveWindow, false);
  assert.ok(noLockSummary.errors.some((e) => e.code === 'outer-meta-exclusive-window-invalid'));
});

test('m369: verifyM1WindowOuterMeta hostile inputs (null/array/non-plain/throws/cyclic/NaN) never throw and fail closed', () => {
  const hostileCases = [
    ['null', null, 'outer-meta-invalid-type'],
    ['array', [], 'outer-meta-invalid-type'],
    ['number', 42, 'outer-meta-invalid-type'],
  ];
  for (const [label, input, code] of hostileCases) {
    let summary;
    assert.doesNotThrow(() => { summary = verifyM1WindowOuterMeta(input); }, label);
    assert.equal(summary.ok, false, label);
    assert.equal(summary.structureOk, false, label);
    assert.ok(summary.errors.some((e) => e.code === code), `${label}: ${JSON.stringify(summary.errors)}`);
    assertDeepFrozen(summary);
  }
  {
    const inherited = Object.create(makeGreenOuterMeta());
    const summary = verifyM1WindowOuterMeta(inherited);
    assert.equal(summary.ok, false);
    assert.ok(summary.errors.some((e) => e.code === 'non-plain-object'));
  }
  {
    const nullProto = Object.assign(Object.create(null), makeGreenOuterMeta());
    const summary = verifyM1WindowOuterMeta(nullProto);
    assert.equal(summary.ok, false);
    assert.ok(summary.errors.some((e) => e.code === 'non-plain-object'));
  }
  {
    const meta = makeGreenOuterMeta();
    Object.defineProperty(meta, 'probesPass', {
      enumerable: true,
      configurable: true,
      get() { throw new Error('boom'); },
    });
    let summary;
    assert.doesNotThrow(() => { summary = verifyM1WindowOuterMeta(meta); });
    assert.equal(summary.ok, false);
    assert.ok(summary.errors.some((e) => e.code === 'unreadable-field' && e.path === 'probesPass'));
  }
  {
    const meta = makeGreenOuterMeta();
    meta.self = meta;
    const summary = verifyM1WindowOuterMeta(meta);
    assert.equal(summary.ok, false);
    assert.ok(summary.errors.some((e) => e.code === 'cyclic-input'));
  }
  {
    const meta = makeGreenOuterMeta();
    meta.probes.preWindow.ratioValues[0] = Number.NaN;
    const summary = verifyM1WindowOuterMeta(meta);
    assert.equal(summary.ok, false);
    assert.ok(summary.errors.some((e) => e.code === 'invalid-number'));
  }
});

test('m369: outerMeta 无效/自报冲突/致命错误在 outer-meta 阶段 fail-closed，且不再进入装配阶段', async () => {
  const cases = [
    ['outerMeta null', async () => null, 'outer-meta-invalid-type'],
    ['outerMeta 数组', async () => [], 'outer-meta-invalid-type'],
    ['preChromeCount=2 自报 windowValid=true', async () => makeGreenOuterMeta({ preChromeCount: 2 }), 'outer-meta-self-report-conflict'],
    ['windowValid=false', async () => makeGreenOuterMeta({ windowValid: false }), 'outer-meta-window-declaration-conflict'],
    ['exclusiveWindow=false', async () => makeGreenOuterMeta({ exclusiveWindow: false }), 'outer-meta-exclusive-window-declaration-conflict'],
    ['postWindow 探针超限', async () => makeGreenOuterMeta({ probes: { ...makeGreenOuterMeta().probes, postWindow: { pass: true, ratioValues: [1.4] } } }), 'outer-meta-self-report-conflict'],
    ['maxLoadPctObserved=70', async () => makeGreenOuterMeta({ maxLoadPctObserved: 70 }), 'outer-meta-self-report-conflict'],
    ['fatalError=boom', async () => makeGreenOuterMeta({ fatalError: 'boom' }), 'outer-meta-fatal-error'],
    ['缺 preLockProbeRequired', async () => { const m = makeGreenOuterMeta(); delete m.preLockProbeRequired; return m; }, 'outer-meta-field-missing'],
    ['缺 probes', async () => { const m = makeGreenOuterMeta(); delete m.probes; return m; }, 'outer-meta-field-missing'],
    ['windowValidChecks 含 false', async () => makeGreenOuterMeta({ windowValidChecks: { probesPass: false } }), 'outer-meta-failed-checks-conflict'],
    ['windowValidFailedChecks 非空', async () => makeGreenOuterMeta({ windowValidFailedChecks: ['probesPass'] }), 'outer-meta-failed-checks-conflict'],
  ];
  for (const [label, readOuterMeta, expectedCode] of cases) {
    const { drivers } = makeFakeDrivers({ readOuterMeta });
    const result = await runWithDrivers(drivers);
    assertFailClosed(result, label, expectedCode);
    assert.equal(result.errors[0].phase, 'outer-meta', `${label}: 失败阶段应为 outer-meta，实际 ${result.errors[0].phase}`);
    assert.equal(result.state.failedPhaseId, 'outer-meta', label);
    assert.ok(result.outerMetaVerification !== null, `${label}: 必须保留 outerMetaVerification 复核摘要`);
    assert.equal(result.outerMetaVerification.ok, false, label);
    assertDeepFrozen(result.outerMetaVerification);
    const statuses = Object.fromEntries(result.phases.map((p) => [p.id, p.status]));
    assert.equal(statuses['outer-meta'], 'failed', label);
    for (const id of ['bundle-assembly', 'producer', 'evaluator']) {
      assert.equal(statuses[id], 'blocked', `${label}: ${id} 必须 blocked（不得进入装配/裁决）`);
    }
  }
});

// ---------------------------------------------------------------------------
// 9. Assembly-stage fail-closed mutations (arm/env/companion/cross-window)
// ---------------------------------------------------------------------------

test('m369: 变异表——过臂校验但破坏环境指纹/golden 溯源/伴生披露的输入在 M347 装配阶段整体 fail-closed', async () => {
  const mutations = [
    {
      label: '伴生 environment chrome 140 环境冲突',
      override: {
        prepareWindow: async () => {
          const p = makePrep();
          p.environment.chrome = { version: '140.0.7339.16', headless: true };
          return p;
        },
      },
    },
    {
      label: '伴生 disclosure.golden.goldenKind=dom-mirror',
      override: {
        prepareWindow: async () => {
          const p = makePrep();
          p.disclosure.golden.goldenKind = 'dom-mirror';
          return p;
        },
      },
    },
    {
      label: '伴生 disclosure.golden.provenance=dom-mirror',
      override: {
        prepareWindow: async () => {
          const p = makePrep();
          p.disclosure.golden.provenance = 'dom-mirror';
          return p;
        },
      },
    },
    {
      label: '伴生 disclosure.dprReadback.2.renderScale 篡改',
      override: {
        prepareWindow: async () => {
          const p = makePrep();
          p.disclosure.dprReadback['2'].renderScale = 1.5;
          return p;
        },
      },
    },
    {
      label: '伴生 disclosure.glCounting.threeExcluded=false',
      override: {
        prepareWindow: async () => {
          const p = makePrep();
          p.disclosure.glCounting.threeExcluded = false;
          return p;
        },
      },
    },
    {
      label: '伴生 evidenceLayers.measured 空数组',
      override: {
        prepareWindow: async () => {
          const p = makePrep();
          p.evidenceLayers.measured = [];
          return p;
        },
      },
    },
    {
      label: 'box.environment chrome 版本与 manifest 不一致',
      override: {
        runBoxArm: async () => {
          const b = makeBoxArm();
          b.environment.chrome.version = '159.0.8154.999';
          return b;
        },
      },
    },
    {
      label: 'vsChrome.goldenEnvironment GPU 为 SwiftShader',
      override: {
        runVsChromeArm: async () => {
          const v = makeVsChromeArm();
          v.goldenEnvironment.gpu.unmaskedRenderer = 'ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device (Subzero) (0x0000C0DE)), SwiftShader driver)';
          return v;
        },
      },
    },
    {
      label: 'irVsOld.environment os.platform=linux',
      override: {
        runIrVsOldArm: async () => {
          const i = makeIrVsOldArm();
          i.environment.os = { platform: 'linux', arch: 'x64' };
          return i;
        },
      },
    },
    {
      label: 'goldenSource 在臂与 disclosure 间不一致',
      override: {
        runVsChromeArm: async () => {
          const v = makeVsChromeArm();
          v.goldenSource = 'corpus://official-a';
          return v;
        },
        prepareWindow: async () => {
          const p = makePrep();
          p.disclosure.golden.goldenSource = 'corpus://official-b';
          return p;
        },
      },
    },
    {
      label: 'manifest 完整版本与臂环境版本不一致（major 仍 159）',
      override: {
        prepareWindow: async () => {
          const p = makePrep();
          p.manifest.chrome.version = '159.0.8154.999';
          return p;
        },
      },
    },
    {
      label: '伴生 environment 带 unknown 豁免字段 textMode',
      override: {
        prepareWindow: async () => {
          const p = makePrep();
          p.disclosure.textMode = 'disabled';
          return p;
        },
      },
    },
  ];
  for (const m of mutations) {
    const { drivers } = makeFakeDrivers(m.override);
    const result = await runWithDrivers(drivers);
    assertFailClosed(result, m.label, 'bundle-assembly-rejected');
    assert.equal(result.errors[0].phase, 'bundle-assembly', `${m.label}: 失败阶段应为 bundle-assembly，实际 ${result.errors[0].phase}`);
    assert.equal(result.state.failedPhaseId, 'bundle-assembly', m.label);
    const statuses = Object.fromEntries(result.phases.map((p) => [p.id, p.status]));
    assert.equal(statuses['bundle-assembly'], 'failed', m.label);
    assert.equal(statuses.producer, 'blocked', m.label);
    assert.equal(statuses.evaluator, 'blocked', m.label);
  }
});

// ---------------------------------------------------------------------------
// 10. Copy / freeze discipline: driver fixtures stay untouched, result is independent
// ---------------------------------------------------------------------------

test('m369: driver-returned fixtures are snapshotted (never mutated or frozen); the frozen result holds independent copies', async () => {
  const prep = makePrep();
  const coldMount = makeColdMount();
  const hudL1 = makeHudL1();
  const boxArm = makeBoxArm();
  const vsChromeArm = makeVsChromeArm();
  const irVsOldArm = makeIrVsOldArm();
  const glDraw = makeGlDraw();
  const scroll = makeScroll();
  const outerMeta = makeGreenOuterMeta();
  const fixtures = { prep, coldMount, hudL1, boxArm, vsChromeArm, irVsOldArm, glDraw, scroll, outerMeta };
  const before = JSON.stringify(fixtures);
  const drivers = {
    prepareWindow: async () => prep,
    runColdMountArm: async () => coldMount,
    runHudL1Arm: async () => hudL1,
    runBoxArm: async () => boxArm,
    runVsChromeArm: async () => vsChromeArm,
    runIrVsOldArm: async () => irVsOldArm,
    runGlDrawArm: async () => glDraw,
    runScrollArm: async () => scroll,
    readOuterMeta: async () => outerMeta,
  };
  const result = await runWithDrivers(drivers);
  assert.equal(result.ok, true, JSON.stringify(result.errors));
  assert.equal(result.formalPass, true, JSON.stringify(result.verdict ? result.verdict.rejectedReasons : result.errors));
  assert.equal(JSON.stringify(fixtures), before, '驱动返回对象不得被编排器修改');
  for (const obj of Object.values(fixtures)) {
    assert.equal(Object.isFrozen(obj), false, '编排器不得冻结调用方/驱动持有的对象');
  }
  assertDeepFrozen(result);

  assert.throws(() => { result.report.box.maxBoxDelta = 99; }, TypeError);
  assert.throws(() => { result.bundle.scroll.gpuMs = 9; }, TypeError);
  assert.throws(() => { result.report.outerMeta.preChromeCount = 9; }, TypeError);
  assert.throws(() => { result.verdict.formalPass = false; }, TypeError);
  assert.throws(() => { result.artifacts.vsChromeArm.goldenKind = 'dom-mirror'; }, TypeError);

  // Post-run mutations of the driver fixtures must not leak into the frozen result.
  outerMeta.preChromeCount = 9;
  outerMeta.probes.preWindow.pass = false;
  boxArm.perDpr[1].maxBoxDelta = 9;
  coldMount.rowT = 99;
  glDraw.battleNoBackdrop = 999;
  scroll.liveBackdrop.drawMsMean = 99;
  prep.disclosure.golden.goldenKind = 'dom-mirror';
  assert.equal(result.report.outerMeta.preChromeCount, 0);
  assert.equal(result.report.outerMeta.probes.preWindow.pass, true);
  assert.equal(result.report.box.maxBoxDelta, 0.25);
  assert.equal(result.report.coldMount.rowT, 23.4);
  assert.equal(result.report.glDraw.battleNoBackdrop, 12);
  assert.equal(result.report.scroll.liveBackdrop.drawMsMean, 1.4);
  assert.equal(result.report.disclosure.golden.goldenKind, 'official-golden');
  assert.equal(result.state.overallPass, true);
  assert.equal(result.verdict.formalPass, true);
});

// ---------------------------------------------------------------------------
// 11. Sanity: the fixtures themselves are what makes the green path green
// ---------------------------------------------------------------------------

test('m369: 夹具自检——M347 装配 / M1 producer / M1 evaluator 对绿色合成夹具自洽 17/17（明确非实测）', () => {
  const manifest = makeFormalEnvManifest();
  const prep = makePrep();
  const bundleResult = assembleM1FormalMeasurementBundle({
    outerMeta: makeGreenOuterMeta(),
    generatedAt: FIXED_GENERATED_AT,
    manifest,
    box: makeBoxArm(manifest),
    vsChrome: makeVsChromeArm(manifest),
    irVsOld: makeIrVsOldArm(manifest),
    coldMount: makeColdMount(),
    hudL1: makeHudL1(),
    glDraw: makeGlDraw(),
    scroll: makeScroll(),
    environment: prep.environment,
    evidenceLayers: prep.evidenceLayers,
    disclosure: prep.disclosure,
  });
  assert.equal(bundleResult.ok, true, JSON.stringify(bundleResult.errors));
  assert.equal(bundleResult.bundle.schemaVersion, 'audit-m1-measurement-bundle/1');

  const produced = produceM1FormalGateReport({
    outerMeta: bundleResult.outerMeta,
    bundle: bundleResult.bundle,
    generatedAt: FIXED_GENERATED_AT,
  });
  assert.equal(produced.ok, true, JSON.stringify(produced.errors));
  assert.equal(produced.schema.ok, true, JSON.stringify(produced.schema.errors));
  assert.equal(produced.verdict.formalPass, true, JSON.stringify(produced.verdict.rejectedReasons));
  assert.equal(produced.verdict.summary.totalCount, M1_FORMAL_REQUIRED_GATE_COUNT);
  assert.equal(produced.verdict.summary.passedCount, M1_FORMAL_REQUIRED_GATE_COUNT);
  assert.equal(produced.verdict.window.source, 'outerMeta-verified');

  const direct = evaluateM1FormalGateReport(produced.report);
  assert.equal(direct.formalPass, true);
  assert.equal(direct.summary.passedCount, 17);
  assert.deepEqual(direct.rejectedReasons, []);

  const outerMeta = makeGreenOuterMeta();
  for (const field of M1_FORMAL_REQUIRED_OUTER_META_FIELDS) {
    assert.ok(Object.prototype.hasOwnProperty.call(outerMeta, field), `outerMeta 夹具必须含 27 字段：${field}`);
  }
  assert.equal(verifyM1WindowOuterMeta(outerMeta).ok, true);
  assert.equal(JSON.stringify(produced.report.evidenceLayers.measured), JSON.stringify([SYNTHETIC_DISCLAIMER]));
});

test('m369: 冻结结果与解锁的独立副本语义（result 与 plan/artifacts 互不共享可变引用）', async () => {
  const { drivers } = makeFakeDrivers();
  const result = await runWithDrivers(drivers, { windowId: 'win-copy' });
  assert.equal(result.ok, true, JSON.stringify(result.errors));
  assert.deepEqual(Object.keys(result.artifacts), [
    'prep', 'coldMount', 'hudL1', 'boxArm', 'vsChromeArm', 'irVsOldArm', 'glDraw', 'scroll',
  ]);
  assert.equal(Object.isFrozen(result.plan), true);
  assert.equal(Object.isFrozen(result.artifacts), true);
  assert.equal(Object.isFrozen(result.outerMetaVerification), true);
  assert.equal(Object.isFrozen(result.bundle), true);
  assert.equal(Object.isFrozen(result.report), true);
  assert.equal(Object.isFrozen(result.verdict), true);
  assert.equal(Object.isFrozen(result.phases), true);
  assert.equal(Object.isFrozen(result.state), true);
  // bundle is an independent copy: mutating the driver prep fixture never changes it
  const snap = JSON.stringify(result.bundle);
  assert.equal(snap.includes('synthetic fixture only'), true);
  assert.equal(snap.includes('official-golden'), true);
  assert.notEqual(result.bundle.box, result.artifacts.boxArm);
});
