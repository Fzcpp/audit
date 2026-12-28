// M443 tests: M1 formal runner/launcher bootPrewarmMs disclosure + engine-level
// zero-template kernel compile warmup hook (docs/06 §2.4.3 / ADR-025).
//
// Pure Node, synthetic fixtures + committed layout-kernel wasm only; no
// browser/Playwright/child_process, no reports/ writes, no real .team locks
// (temp team dirs in os.tmpdir(), lock released by ownership rename), no wx
// files touched. M430 wx-engine-boot naming is mirrored (moduleLoadMs /
// wasmLayoutMs / wasmFontMs / kernelEmptyStepMs + webglShaderMs).

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  M1_BOOT_PREWARM_BOUNDARY,
  M1_BOOT_PREWARM_ERROR_CODES,
  M1_BOOT_PREWARM_ITEMS,
  M1_BOOT_PREWARM_KERNEL_WARMUP_KIND,
  M1_BOOT_PREWARM_KERNEL_WARMUP_SCHEMA_VERSION,
  M1_BOOT_PREWARM_KERNEL_WARMUP_TOOL,
  M1_BOOT_PREWARM_KIND,
  M1_BOOT_PREWARM_NEGATIVE_KEYS,
  M1_BOOT_PREWARM_SCHEMA_VERSION,
  M1_BOOT_PREWARM_TIMING_KEYS,
  M1_BOOT_PREWARM_TOOL,
  M1_BOOT_PREWARM_TREE_KEY,
  M1_BOOT_PREWARM_VIEWPORT,
  M1_FORMAL_WINDOW_RUN,
  M1_FORMAL_WINDOW_RUN_EXIT_CODES,
  buildM1BootPrewarmDisclosure,
  buildM1FormalWindowRunPlan,
  runM1FormalWindowRunner,
  runM1KernelCompileWarmup,
  validateM1BootPrewarmDescriptor,
} from '../../tools/m1/formal-window-run.mjs';
import {
  M1_FORMAL_WINDOW_LAUNCH,
  M1_FORMAL_WINDOW_LAUNCH_EXIT_CODES,
  buildM1FormalWindowLaunchPlan,
  runM1FormalWindowLaunch,
} from '../../tools/m1/formal-window-launch.mjs';
import { createM1FormalWindowDrivers } from '../../tools/m1/formal-window-drivers.mjs';
import {
  FIXED_GENERATED_AT,
  assertDeepFrozen,
  cloneJson,
  makeFakeCallbacks,
  makeOutcomeFacts,
  makeRunnerDeps,
  makeSpyFs,
  makeTempTeam,
  makeTrackedDrivers,
  makeVirtualClock,
  releasedLockFiles,
} from './m421-helpers.mjs';

const AUDIT_DIR = fileURLToPath(new URL('../..', import.meta.url));
const RUNNER_PATH = path.join(AUDIT_DIR, 'tools', 'm1', 'formal-window-run.mjs');
const LAUNCH_PATH = path.join(AUDIT_DIR, 'tools', 'm1', 'formal-window-launch.mjs');
const LAYOUT_WASM_PATH = path.join(AUDIT_DIR, 'crates', 'audit-layout-kernel', 'dist', 'audit_layout_kernel.wasm');
const TOKEN = 'm443-boot-token-0123456789abcdef01234567';

const RUNNER_RESULT_KEYS_LITERAL = [
  'schemaVersion', 'kind', 'tool', 'dryRun', 'executed', 'stage', 'ok', 'windowValid',
  'formalPass', 'overallPass', 'exitCode', 'windowId', 'generatedAt', 'plan', 'preLockPrep',
  'lockProtocol', 'outerMeta', 'outerMetaVerification', 'orchestrator', 'bundle', 'report',
  'verdict', 'verdictCrossCheck', 'errors', 'warnings', 'notes',
];

function makeBootPrewarm(overrides = {}) {
  return {
    bootPrewarmMs: 12.5,
    moduleLoadMs: 4.5,
    wasmLayoutMs: 1.25,
    wasmFontMs: 2,
    kernelEmptyStepMs: 3.75,
    webglShaderMs: 1,
    templateLevelWarmupPoints: 0,
    wasmInstantiateCallsDuringMountIR: 0,
    templateDataTouched: false,
    templatesCompiled: 0,
    glyphAtlasBuilt: false,
    includedIn20msGate: false,
    countedInColdMountSyncMs: false,
    completedBeforeFirstMount: true,
    clock: 'injected',
    ...overrides,
  };
}

function makeM430ShapedBootPrewarm() {
  return {
    ok: true,
    bootPrewarmMs: 12.5,
    timingsMs: {
      moduleLoadMs: 4.5,
      wasmLayoutMs: 1.25,
      wasmFontMs: 2,
      kernelEmptyStepMs: 3.75,
      webglShaderMs: 1,
    },
    negativeVerification: {
      templateLevelWarmupPoints: 0,
      wasmInstantiateCallsDuringMountIR: 0,
      templateDataTouched: false,
      templatesCompiled: 0,
      glyphAtlasBuilt: false,
    },
    boundary: {
      templateDataTouched: false,
      templatesCompiled: 0,
      templateLayoutPerformed: false,
      templateDrawPerformed: false,
      glyphAtlasBuilt: false,
      includedIn20msGate: false,
      countedInColdMountSyncMs: false,
      completedBeforeFirstMount: true,
    },
    clock: 'injected',
  };
}

function makeLockRuntime(overrides = {}) {
  const clock = makeVirtualClock();
  const { fs: spyFs, calls } = makeSpyFs();
  return {
    clock,
    spyFs,
    fsCalls: calls,
    lock: {
      fs: spyFs,
      now: clock.now,
      sleep: clock.sleep,
      token: TOKEN,
      pid: 4321,
      healthPollMs: 0,
      drainPollMs: 10000,
      drainMaxMs: 20000,
      setTimeout: () => 1,
      clearTimeout: () => {},
      ...overrides,
    },
  };
}

function makeFakeKernelSession(overrides = {}) {
  const state = { mounted: new Set(), mountCalls: [], disposeCalls: [], disposeAllCalls: 0, freed: 0 };
  const defaultMount = (treeKey, descriptor) => {
    state.mountCalls.push({ treeKey, descriptor });
    state.mounted.add(treeKey);
    return { status: 0, boxCount: 1, needsFull: false };
  };
  const defaultInfo = (treeKey) => (state.mounted.has(treeKey)
    ? { treeKey, live: true, nodeCount: 0, internedStyleCount: 1 }
    : null);
  const defaultDispose = (treeKey) => {
    state.disposeCalls.push(treeKey);
    if (!state.mounted.has(treeKey)) return false;
    state.mounted.delete(treeKey);
    state.freed += 1;
    return true;
  };
  const session = {
    mountTree: overrides.mountTree ? (k, d) => overrides.mountTree(k, d, state, defaultMount) : defaultMount,
    sessionInfo: overrides.sessionInfo ? (k) => overrides.sessionInfo(k, state, defaultInfo) : defaultInfo,
    dispose: overrides.dispose ? (k) => overrides.dispose(k, state, defaultDispose) : defaultDispose,
    disposeAll: overrides.disposeAll ? () => overrides.disposeAll(state) : (() => { state.disposeAllCalls += 1; }),
    get stats() {
      if (overrides.stats !== undefined) return typeof overrides.stats === 'function' ? overrides.stats(state) : overrides.stats;
      return { fullCount: state.mountCalls.length, deltaCount: 0, resyncCount: 0, sessionFreeCount: state.freed };
    },
  };
  return { session, state };
}

function collectCodes(disclosure) {
  return new Set((disclosure.errors || []).map((e) => e.code));
}

function makeValidRunnerOptions(extra = {}) {
  const tracked = makeTrackedDrivers(makeRunnerDeps());
  return {
    drivers: tracked.drivers,
    teamDir: path.join(os.tmpdir(), 'm443-plan-only-team'),
    lock: { probeChrome: async () => 0, probeBaseline: 100 },
    ...extra,
  };
}

// ---------------------------------------------------------------------------
// 1. constants + source hygiene
// ---------------------------------------------------------------------------

test('m443 constants and source hygiene: M430-aligned timing keys, zero-template tree key, LF-only, no browser/child_process/wx changes', () => {
  const runSrc = fs.readFileSync(RUNNER_PATH, 'utf8');
  const launchSrc = fs.readFileSync(LAUNCH_PATH, 'utf8');
  assert.equal(runSrc.includes('\r'), false, 'formal-window-run.mjs must be LF-only');
  assert.equal(launchSrc.includes('\r'), false, 'formal-window-launch.mjs must be LF-only');
  for (const [label, src] of [['runner', runSrc], ['launcher', launchSrc]]) {
    assert.equal(/\bfrom\s+['"][^'"]*child_process['"]/.test(src), false, `${label}: 不得导入 child_process`);
    assert.equal(/\bplaywright\b|\bpuppeteer\b|\.launch\s*\(/.test(src), false, `${label}: 不得启动浏览器`);
    assert.equal(/\bunlinkSync\b|\brmSync\b/.test(src), false, `${label}: 不得删除文件`);
    assert.equal(/\bfrom\s+['"][^'"]*(?:platform\/wx|wx-engine-boot)/.test(src), false, `${label}: M443 不导入/修改 wx 文件`);
  }
  assert.equal(/\bwriteFileSync\b|\bmkdirSync\b/.test(launchSrc), false, 'launcher 不得直接写盘/建目录');
  assert.equal(runSrc.includes('writeOutputFile('), true, 'runner 仅 CLI 输出函数写盘（reports/ 守卫保留）');
  assert.equal(runSrc.includes("from '../../kernel/session.mjs'"), false, 'must not import removed v1 kernel session');
  const warmupSessionPath = path.join(AUDIT_DIR, 'tools', 'm1', 'v2-kernel-warmup-session.mjs');
  const warmupSrc = fs.readFileSync(warmupSessionPath, 'utf8');
  assert.ok(runSrc.includes("from './v2-kernel-warmup-session.mjs'"), '必须经 v2 预热会话模块驱动真实内核');
  assert.ok(warmupSrc.includes('air_layout_abi_version'), '必须使用 ABI v2 内核预热');
  assert.ok(warmupSrc.includes('air_layout_set_tree'), '必须使用 ABI v2 set_tree');
  assert.equal(warmupSrc.includes("kernel/session"), false, 'v2 预热会话不得引用旧 kernel/session');
  assert.ok(runSrc.includes('runM1KernelCompileWarmup'), '必须提供引擎级零模板内核编译预热 hook');
  assert.ok(runSrc.includes("'__boot_prewarm__'"), '必须使用与 M430 一致的 __boot_prewarm__ tree key');
  assert.ok(launchSrc.includes('buildM1BootPrewarmDisclosure'), 'launcher 必须接入 bootPrewarm 分项校验/披露');

  assert.equal(M1_BOOT_PREWARM_SCHEMA_VERSION, 'audit-m1-boot-prewarm-disclosure/1');
  assert.equal(M1_BOOT_PREWARM_KIND, 'audit-m1-boot-prewarm-disclosure');
  assert.equal(M1_BOOT_PREWARM_TOOL, 'audit-m1-boot-prewarm');
  assert.equal(M1_BOOT_PREWARM_KERNEL_WARMUP_SCHEMA_VERSION, 'audit-m1-boot-prewarm-kernel-warmup/1');
  assert.equal(M1_BOOT_PREWARM_KERNEL_WARMUP_KIND, 'audit-m1-boot-prewarm-kernel-warmup');
  assert.equal(M1_BOOT_PREWARM_KERNEL_WARMUP_TOOL, 'audit-m1-boot-prewarm-kernel-warmup');
  assert.equal(M1_BOOT_PREWARM_TREE_KEY, '__boot_prewarm__');
  assert.deepEqual({ ...M1_BOOT_PREWARM_VIEWPORT }, { width: 390, height: 844, dpr: 2 });
  assert.deepEqual([...M1_BOOT_PREWARM_TIMING_KEYS], ['moduleLoadMs', 'wasmLayoutMs', 'wasmFontMs', 'kernelEmptyStepMs', 'webglShaderMs']);
  assert.deepEqual([...M1_BOOT_PREWARM_ITEMS].map((i) => i.msKey), [...M1_BOOT_PREWARM_TIMING_KEYS]);
  assert.deepEqual([...M1_BOOT_PREWARM_NEGATIVE_KEYS], [
    'templateLevelWarmupPoints', 'wasmInstantiateCallsDuringMountIR', 'templateDataTouched', 'templatesCompiled', 'glyphAtlasBuilt',
  ]);
  assert.equal(M1_BOOT_PREWARM_BOUNDARY.includedIn20msGate, false);
  assert.equal(M1_BOOT_PREWARM_BOUNDARY.countedInColdMountSyncMs, false);
  assert.equal(M1_BOOT_PREWARM_BOUNDARY.completedBeforeFirstMount, true);
  assert.equal(M1_BOOT_PREWARM_ERROR_CODES.TEMPLATE_LEVEL_WARMUP_FORBIDDEN, 'M1_BOOT_PREWARM_TEMPLATE_LEVEL_WARMUP_FORBIDDEN');
  assert.equal(M1_BOOT_PREWARM_ERROR_CODES.WASM_INSTANTIATE_DURING_MOUNT_IR, 'M1_BOOT_PREWARM_WASM_INSTANTIATE_DURING_MOUNT_IR');
  assert.deepEqual([...M1_FORMAL_WINDOW_RUN.bootPrewarm.timingKeys], [...M1_BOOT_PREWARM_TIMING_KEYS]);
  assert.equal(M1_FORMAL_WINDOW_RUN.bootPrewarm.treeKey, '__boot_prewarm__');
  assert.ok(M1_FORMAL_WINDOW_LAUNCH.allowedKeys.includes('bootPrewarm'));
  assert.ok(M1_FORMAL_WINDOW_LAUNCH.callbackKeys.includes('bootPrewarm'));
  assert.ok(Object.isFrozen(M1_FORMAL_WINDOW_RUN.bootPrewarm));
});

// ---------------------------------------------------------------------------
// 2. disclosure validation: unmeasured / measured / fail-closed negative checks
// ---------------------------------------------------------------------------

test('m443 disclosure unmeasured: undefined/null => measured=false, all bootPrewarmMs/timings/negative fields null (never fabricated 0)', () => {
  for (const input of [undefined, null]) {
    const d = buildM1BootPrewarmDisclosure(input, { source: 'none' });
    assertDeepFrozen(d);
    assert.equal(d.schemaVersion, M1_BOOT_PREWARM_SCHEMA_VERSION);
    assert.equal(d.ok, true);
    assert.equal(d.status, 'unmeasured');
    assert.equal(d.measured, false);
    assert.equal(d.verified, false);
    assert.equal(d.bootPrewarmMs, null, '未测不得伪造成 0');
    assert.equal(d.includedIn20msGate, false);
    assert.equal(d.excludedFrom20msGate, true);
    assert.equal(d.countedInColdMountSyncMs, false);
    for (const key of M1_BOOT_PREWARM_TIMING_KEYS) assert.equal(d.timingsMs[key], null, key);
    assert.equal(d.items.length, 5);
    for (const item of d.items) assert.equal(item.ms, null);
    assert.equal(d.negativeVerification.templateLevelWarmupPoints, null);
    assert.equal(d.negativeVerification.wasmInstantiateCallsDuringMountIR, null);
    assert.equal(d.negativeVerification.templateDataTouched, null);
    assert.equal(d.negativeVerification.templatesCompiled, null);
    assert.equal(d.negativeVerification.glyphAtlasBuilt, null);
    assert.equal(d.negativeVerification.verified, false);
    for (const key of M1_BOOT_PREWARM_TIMING_KEYS) assert.ok(d.missing.includes(key));
    assert.ok(d.missing.includes('bootPrewarmMs'));
    assert.deepEqual(d.errors, []);
  }
  const pending = buildM1BootPrewarmDisclosure(undefined, { source: 'provider', pending: true });
  assert.equal(pending.source, 'provider');
  assert.equal(pending.providerPending, true);
  assert.equal(pending.bootPrewarmMs, null);
});

test('m443 disclosure measured: flat and M430-shaped (timingsMs/negativeVerification/boundary) both verify all five items + negative zeros', () => {
  for (const raw of [makeBootPrewarm(), makeM430ShapedBootPrewarm()]) {
    const d = buildM1BootPrewarmDisclosure(raw, { source: 'option' });
    assertDeepFrozen(d);
    assert.equal(d.ok, true, JSON.stringify(d.errors));
    assert.equal(d.status, 'verified');
    assert.equal(d.measured, true);
    assert.equal(d.verified, true);
    assert.equal(d.source, 'option');
    assert.equal(d.bootPrewarmMs, 12.5);
    assert.deepEqual({ ...d.timingsMs }, {
      moduleLoadMs: 4.5, wasmLayoutMs: 1.25, wasmFontMs: 2, kernelEmptyStepMs: 3.75, webglShaderMs: 1,
    });
    assert.deepEqual(d.items.map((i) => i.ms), [4.5, 1.25, 2, 3.75, 1]);
    assert.equal(d.negativeVerification.templateLevelWarmupPoints, 0);
    assert.equal(d.negativeVerification.wasmInstantiateCallsDuringMountIR, 0);
    assert.equal(d.negativeVerification.templateDataTouched, false);
    assert.equal(d.negativeVerification.templatesCompiled, 0);
    assert.equal(d.negativeVerification.glyphAtlasBuilt, false);
    assert.equal(d.negativeVerification.verified, true);
    assert.equal(d.boundary.scope, 'engine-level-zero-template-boot-prewarm');
    assert.equal(d.boundary.templateDataTouched, false);
    assert.equal(d.boundary.templatesCompiled, 0);
    assert.equal(d.boundary.glyphAtlasBuilt, false);
    assert.equal(d.boundary.includedIn20msGate, false);
    assert.equal(d.boundary.countedInColdMountSyncMs, false);
    assert.equal(d.boundary.completedBeforeFirstMount, true);
    assert.equal(d.includedIn20msGate, false);
    assert.equal(d.excludedFrom20msGate, true);
    assert.equal(d.countedInColdMountSyncMs, false);
    assert.equal(d.clock, 'injected');
    assert.deepEqual(d.errors, []);
    // idempotent: a disclosure output fed back as provider input stays verified
    const again = buildM1BootPrewarmDisclosure(d, { source: 'option' });
    assert.equal(again.ok, true, JSON.stringify(again.errors));
    assert.equal(again.bootPrewarmMs, 12.5);
  }
});

test('m443 disclosure fail-closed: missing/mistyped/negative values are rejected with zero fabrication (never 0)', () => {
  for (const key of M1_BOOT_PREWARM_TIMING_KEYS) {
    const raw = makeBootPrewarm();
    delete raw[key];
    const d = buildM1BootPrewarmDisclosure(raw, { source: 'option' });
    assert.equal(d.ok, false, `${key} missing must fail closed`);
    assert.equal(d.measured, false);
    assert.equal(d.status, 'invalid');
    assert.equal(d.bootPrewarmMs, null, `${key}: 失败输出不得保留/伪造数值`);
    for (const k of M1_BOOT_PREWARM_TIMING_KEYS) assert.equal(d.timingsMs[k], null, `${key} failure: timingsMs.${k} must be null`);
    assert.ok(d.errors.some((e) => e.code === M1_BOOT_PREWARM_ERROR_CODES.MISSING_ITEM && e.path === `timingsMs.${key}`), JSON.stringify(d.errors));
  }
  for (const bad of [null, '1.25', -1, Number.NaN, Number.POSITIVE_INFINITY, true, {}]) {
    const d = buildM1BootPrewarmDisclosure(makeBootPrewarm({ wasmLayoutMs: bad }), { source: 'option' });
    assert.equal(d.ok, false, `invalid timing ${String(bad)} must fail closed`);
    assert.ok(d.errors.some((e) => e.code === M1_BOOT_PREWARM_ERROR_CODES.INVALID_ITEM && e.path === 'timingsMs.wasmLayoutMs'), JSON.stringify(d.errors));
    assert.equal(d.timingsMs.wasmLayoutMs, null);
  }
  const noBootMs = makeBootPrewarm();
  delete noBootMs.bootPrewarmMs;
  assert.ok(collectCodes(buildM1BootPrewarmDisclosure(noBootMs)).has(M1_BOOT_PREWARM_ERROR_CODES.MISSING_ITEM));
  for (const bad of [null, '12.5', -0.5, Number.POSITIVE_INFINITY, Number.NaN]) {
    const d = buildM1BootPrewarmDisclosure(makeBootPrewarm({ bootPrewarmMs: bad }), { source: 'option' });
    assert.equal(d.ok, false);
    assert.ok(d.errors.some((e) => e.code === M1_BOOT_PREWARM_ERROR_CODES.INVALID_ITEM && e.path === 'bootPrewarmMs'), JSON.stringify(d.errors));
    assert.equal(d.bootPrewarmMs, null);
  }
  // only bootPrewarmMs number without breakdown: fail-closed missing all five items + negative fields
  const numberOnly = buildM1BootPrewarmDisclosure({ bootPrewarmMs: 9.5 }, { source: 'prepare-disclosure' });
  assert.equal(numberOnly.ok, false);
  const missingItemErrors = numberOnly.errors.filter((e) => e.code === M1_BOOT_PREWARM_ERROR_CODES.MISSING_ITEM);
  for (const key of M1_BOOT_PREWARM_TIMING_KEYS) {
    assert.ok(missingItemErrors.some((e) => e.path === `timingsMs.${key}`), `number-only must fail closed on ${key}`);
  }
  assert.equal(numberOnly.bootPrewarmMs, null, '缺项时不得保留部分 bootPrewarmMs');
  for (const badInput of [42, 'x', [], true]) {
    const d = buildM1BootPrewarmDisclosure(badInput, { source: 'option' });
    assert.equal(d.ok, false);
    assert.equal(d.bootPrewarmMs, null);
    assert.ok(collectCodes(d).has(M1_BOOT_PREWARM_ERROR_CODES.INVALID_INPUT));
  }
});

test('m443 negative verification has teeth: templateLevelWarmupPoints=0 / wasmInstantiateCallsDuringMountIR=0 / zero-template & gate boundary enforced', () => {
  const cases = [
    ['templateLevelWarmupPoints=1', { templateLevelWarmupPoints: 1 }, M1_BOOT_PREWARM_ERROR_CODES.TEMPLATE_LEVEL_WARMUP_FORBIDDEN],
    ['templateLevelWarmupPoints=0.5', { templateLevelWarmupPoints: 0.5 }, M1_BOOT_PREWARM_ERROR_CODES.INVALID_ITEM],
    ['templateLevelWarmupPoints missing', { templateLevelWarmupPoints: undefined }, M1_BOOT_PREWARM_ERROR_CODES.MISSING_ITEM, true],
    ['wasmInstantiateCallsDuringMountIR=1', { wasmInstantiateCallsDuringMountIR: 1 }, M1_BOOT_PREWARM_ERROR_CODES.WASM_INSTANTIATE_DURING_MOUNT_IR],
    ['wasmInstantiateCallsDuringMountIR missing', { wasmInstantiateCallsDuringMountIR: undefined }, M1_BOOT_PREWARM_ERROR_CODES.MISSING_ITEM, true],
    ['templateDataTouched=true', { templateDataTouched: true }, M1_BOOT_PREWARM_ERROR_CODES.TEMPLATE_DATA_TOUCHED],
    ['templateDataTouched non-bool', { templateDataTouched: 'false' }, M1_BOOT_PREWARM_ERROR_CODES.INVALID_ITEM],
    ['templatesCompiled=1', { templatesCompiled: 1 }, M1_BOOT_PREWARM_ERROR_CODES.TEMPLATE_DATA_TOUCHED],
    ['glyphAtlasBuilt=true', { glyphAtlasBuilt: true }, M1_BOOT_PREWARM_ERROR_CODES.TEMPLATE_DATA_TOUCHED],
    ['templateLayoutPerformed=true', { templateLayoutPerformed: true }, M1_BOOT_PREWARM_ERROR_CODES.TEMPLATE_DATA_TOUCHED],
    ['templateDrawPerformed=true', { templateDrawPerformed: true }, M1_BOOT_PREWARM_ERROR_CODES.TEMPLATE_DATA_TOUCHED],
    ['includedIn20msGate=true', { includedIn20msGate: true }, M1_BOOT_PREWARM_ERROR_CODES.GATE_INCLUSION_FORBIDDEN],
    ['countedInColdMountSyncMs=true', { countedInColdMountSyncMs: true }, M1_BOOT_PREWARM_ERROR_CODES.GATE_INCLUSION_FORBIDDEN],
    ['completedBeforeFirstMount=false', { completedBeforeFirstMount: false }, M1_BOOT_PREWARM_ERROR_CODES.GATE_INCLUSION_FORBIDDEN],
  ];
  for (const [label, patch, expectCode, isDelete] of cases) {
    const raw = makeBootPrewarm(patch);
    if (isDelete) delete raw[Object.keys(patch)[0]];
    const d = buildM1BootPrewarmDisclosure(raw, { source: 'option' });
    assert.equal(d.ok, false, `${label}: must fail closed`);
    assert.equal(d.measured, false, `${label}: measured must stay false`);
    assert.equal(d.bootPrewarmMs, null, `${label}: invalid disclosure must null bootPrewarmMs`);
    assert.equal(d.negativeVerification.templateLevelWarmupPoints, null, `${label}: negative fields must be null on rejection`);
    assert.ok(collectCodes(d).has(expectCode), `${label}: expected ${expectCode}, got ${JSON.stringify([...collectCodes(d)])}`);
  }
  for (const key of ['templateLevelWarmupPoints', 'wasmInstantiateCallsDuringMountIR', 'templateDataTouched', 'templatesCompiled', 'glyphAtlasBuilt', 'includedIn20msGate', 'countedInColdMountSyncMs', 'completedBeforeFirstMount']) {
    const raw = makeBootPrewarm();
    delete raw[key];
    const d = buildM1BootPrewarmDisclosure(raw, { source: 'option' });
    assert.equal(d.ok, false, `${key} missing must fail closed`);
    assert.ok(collectCodes(d).has(M1_BOOT_PREWARM_ERROR_CODES.MISSING_ITEM), `${key} missing must report MISSING_ITEM: ${JSON.stringify(d.errors)}`);
  }
});

test('m443 zero-template descriptor predicate: only { viewport } is allowed; template/IR keys are rejected', () => {
  assert.deepEqual(validateM1BootPrewarmDescriptor({ viewport: { width: 390, height: 844, dpr: 2 } }), []);
  for (const forbidden of [
    { viewport: { width: 390, height: 844, dpr: 2 }, nodes: [] },
    { viewport: { width: 390, height: 844, dpr: 2 }, templates: ['real-card'] },
    { viewport: { width: 390, height: 844, dpr: 2 }, components: [] },
    { viewport: { width: 390, height: 844, dpr: 2 }, ir: {} },
    { viewport: { width: 390, height: 844, dpr: 2, nodes: [] } },
  ]) {
    const errors = validateM1BootPrewarmDescriptor(forbidden);
    assert.ok(errors.length > 0, JSON.stringify(forbidden));
    assert.ok(errors.every((e) => e.code === M1_BOOT_PREWARM_ERROR_CODES.TEMPLATE_DATA_TOUCHED || e.code === M1_BOOT_PREWARM_ERROR_CODES.INVALID_INPUT), JSON.stringify(errors));
    if (!Object.prototype.hasOwnProperty.call(forbidden.viewport, 'nodes')) {
      assert.ok(errors.some((e) => e.code === M1_BOOT_PREWARM_ERROR_CODES.TEMPLATE_DATA_TOUCHED), JSON.stringify(errors));
    }
  }
  assert.ok(validateM1BootPrewarmDescriptor({ viewport: { width: 0, height: 844, dpr: 2 } }).some((e) => e.code === M1_BOOT_PREWARM_ERROR_CODES.INVALID_INPUT));
  assert.ok(validateM1BootPrewarmDescriptor(null).some((e) => e.code === M1_BOOT_PREWARM_ERROR_CODES.INVALID_INPUT));
});

// ---------------------------------------------------------------------------
// 3. kernel compile warmup hook: real kernel session empty descriptor + negatives
// ---------------------------------------------------------------------------

test('m443 kernel warmup hook: real kernel session (committed layout wasm) empty descriptor mountTree(__boot_prewarm__) prewarm + timing', async () => {
  assert.ok(fs.existsSync(LAYOUT_WASM_PATH), 'committed audit_layout_kernel.wasm must exist');
  const bytes = fs.readFileSync(LAYOUT_WASM_PATH);

  // layoutBytes path 读三次钟：instantiate 前、instantiate 后(=kernelEmptyStepMs
  // 计时起点)、teardown 后。instantiate 区间 [1000,1010] 单列 wasmInstantiateMs，
  // 不得进入 kernelEmptyStepMs 桶（P2-1）。
  const ticks = [1000, 1010, 1013.75];
  const clockCalls = [];
  const res = await runM1KernelCompileWarmup({
    layoutBytes: new Uint8Array(bytes),
    clock: () => {
      const v = ticks.shift();
      clockCalls.push(v);
      return v;
    },
  });
  assertDeepFrozen(res);
  assert.equal(res.ok, true, JSON.stringify(res.error || res.errors));
  assert.equal(res.schemaVersion, M1_BOOT_PREWARM_KERNEL_WARMUP_SCHEMA_VERSION);
  assert.equal(res.kind, M1_BOOT_PREWARM_KERNEL_WARMUP_KIND);
  assert.equal(res.tool, M1_BOOT_PREWARM_KERNEL_WARMUP_TOOL);
  assert.equal(res.treeKey, '__boot_prewarm__');
  assert.deepEqual([...res.descriptorKeys], ['viewport']);
  assert.deepEqual(cloneJson(res.descriptor), { viewport: { width: 390, height: 844, dpr: 2 } });
  assert.equal(res.descriptorNodeCount, 0);
  assert.equal(res.mountStatus, 0);
  assert.equal(res.boxCount, 1);
  assert.equal(res.needsFull, false);
  assert.equal(res.internedStyleCount, 1);
  assert.equal(res.disposeResult, true);
  assert.equal(res.fullCount, 1);
  assert.equal(res.sessionFreeCount, 1);
  assert.equal(res.kernelEmptyStepMs, 3.75);
  assert.equal(res.timingMs, 3.75);
  assert.equal(res.wasmInstantiateMs, 10, 'layout wasm instantiate duration must be reported separately, never folded into the kernel bucket');
  assert.equal(res.clock, 'injected');
  assert.equal(res.templateTouches, 0);
  assert.deepEqual(res.templateTouchCounters, { before: {}, after: {} });
  assert.equal(res.negativeVerification.templateLevelWarmupPoints, 0);
  assert.equal(res.negativeVerification.templateDataTouched, false);
  assert.equal(res.negativeVerification.templatesCompiled, 0);
  assert.equal(res.negativeVerification.kernelFullSteps, 1);
  assert.equal(res.negativeVerification.kernelBoxCount, 1);
  assert.equal(res.negativeVerification.verified, true);
  assert.equal(res.boundary.scope, 'engine-level-zero-template-kernel-compile-warmup');
  assert.equal(res.boundary.templateDataTouched, false);
  assert.equal(res.boundary.glyphAtlasBuilt, false);
  assert.equal(res.boundary.includedIn20msGate, false);
  assert.equal(res.boundary.countedInColdMountSyncMs, false);
  assert.equal(res.boundary.completedBeforeFirstMount, true);
  assert.deepEqual(res.errors, []);
  assert.deepEqual(clockCalls, [1000, 1010, 1013.75]);

  // layoutExports path + default clock: real session, finite non-negative timing
  const instantiated = await WebAssembly.instantiate(bytes, {});
  const withExports = await runM1KernelCompileWarmup({ layoutExports: instantiated.instance.exports });
  assert.equal(withExports.ok, true, JSON.stringify(withExports.error || withExports.errors));
  assert.equal(withExports.fullCount, 1);
  assert.equal(withExports.sessionFreeCount, 1);
  assert.equal(withExports.boxCount, 1);
  assert.ok(['performance', 'date'].includes(withExports.clock));
  assert.ok(typeof withExports.kernelEmptyStepMs === 'number' && Number.isFinite(withExports.kernelEmptyStepMs) && withExports.kernelEmptyStepMs >= 0);
});

test('m443 P2-1 kernelEmptyStepMs excludes layout wasm instantiate time on the layoutBytes path (advancing clock across instantiate)', async () => {
  assert.ok(fs.existsSync(LAYOUT_WASM_PATH), 'committed audit_layout_kernel.wasm must exist');
  const bytes = fs.readFileSync(LAYOUT_WASM_PATH);
  const origInstantiate = WebAssembly.instantiate;
  let clockNow = 1000;
  const clockReads = [];
  const instantiateCalls = [];
  // Advancing clock across instantiate: the wrapped instantiate consumes
  // 100ms of clock time, which must land ONLY in wasmInstantiateMs and never
  // in kernelEmptyStepMs (docs/06 §2.4.3 buckets must not be mixed; M430
  // kernelEmptyStepMs = afterKernel - afterFont).
  WebAssembly.instantiate = async (source, importsArg) => {
    instantiateCalls.push({ sourceBytes: source.byteLength, imports: importsArg });
    clockNow += 100;
    return origInstantiate(source, importsArg);
  };
  try {
    const res = await runM1KernelCompileWarmup({
      layoutBytes: new Uint8Array(bytes),
      clock: () => {
        clockReads.push(clockNow);
        return clockNow;
      },
    });
    assert.equal(res.ok, true, JSON.stringify(res.error || res.errors));
    assert.equal(instantiateCalls.length, 1, 'exactly one layout wasm instantiate must happen');
    assert.equal(instantiateCalls[0].sourceBytes, bytes.byteLength);
    assert.equal(res.wasmInstantiateMs, 100, 'instantiate duration must be reported separately');
    assert.equal(res.kernelEmptyStepMs, 0, 'instantiate time must not enter the kernel bucket');
    assert.equal(res.timingMs, 0);
    assert.ok(res.kernelEmptyStepMs < res.wasmInstantiateMs, 'instantiate time must not leak into the kernel bucket');
    // Three reads: instantiate start, instantiate end (= kernel start,
    // mirroring M430 afterFont), end. The 100ms advance happens between
    // reads 1 and 2 and must land only in wasmInstantiateMs.
    assert.deepEqual(clockReads, [1000, 1100, 1100]);
    assert.equal(res.fullCount, 1);
    assert.equal(res.boxCount, 1);
    assert.equal(res.treeKey, '__boot_prewarm__');
  } finally {
    WebAssembly.instantiate = origInstantiate;
  }

  // layoutExports path: no instantiate happens at all, so wasmInstantiateMs
  // stays null (never fabricated) and the clock is read exactly twice.
  const instantiated = await origInstantiate(bytes, {});
  let exportsClockReads = 0;
  const withExports = await runM1KernelCompileWarmup({
    layoutExports: instantiated.instance.exports,
    clock: () => {
      exportsClockReads += 1;
      return 2000;
    },
  });
  assert.equal(withExports.ok, true, JSON.stringify(withExports.error || withExports.errors));
  assert.equal(withExports.wasmInstantiateMs, null);
  assert.equal(withExports.kernelEmptyStepMs, 0);
  assert.equal(exportsClockReads, 2, 'exports path reads the clock exactly twice (kernel start + end)');
});

test('m443 kernel warmup hook negatives: template options/descriptors rejected, template-touch counters & empty-step invariants fail closed', async () => {
  let factoryCalls = 0;
  const spyFactory = () => { factoryCalls += 1; throw new Error('factory must not be called when options are rejected'); };
  for (const bogus of [
    { descriptor: { viewport: { width: 390, height: 844, dpr: 2 }, nodes: [{}] }, createKernelSession: spyFactory },
    { templateData: { templates: ['card'] }, createKernelSession: spyFactory },
    { nodes: [], createKernelSession: spyFactory },
    { treeKey: 'real-template-tree', createKernelSession: spyFactory },
    { treeKey: 7, createKernelSession: spyFactory },
    { layoutExports: {}, createKernelSession: spyFactory, viewport: null },
  ]) {
    const res = await runM1KernelCompileWarmup(bogus);
    assert.deepEqual(res.ok, false, JSON.stringify(bogus));
    assert.equal(res.kernelEmptyStepMs, null, 'rejected options must never report a timing');
    assert.equal(res.error.code, M1_BOOT_PREWARM_ERROR_CODES.INVALID_INPUT, JSON.stringify(res.error));
  }
  assert.equal(factoryCalls, 0, 'rejected options must fail before any session/factory invocation');

  // default factory without any wasm source fails closed
  const noSource = await runM1KernelCompileWarmup({});
  assert.equal(noSource.ok, false);
  assert.equal(noSource.error.code, M1_BOOT_PREWARM_ERROR_CODES.INVALID_INPUT);

  // fake session returning boxCount>0 (template layout touched) fails with TEMPLATE_DATA_TOUCHED
  const boxTouch = makeFakeKernelSession({
    mountTree: (k, d, state) => {
      state.mountCalls.push({ treeKey: k, descriptor: d });
      state.mounted.add(k);
      return { status: 0, boxCount: 2, needsFull: false };
    },
  });
  const boxRes = await runM1KernelCompileWarmup({ createKernelSession: () => boxTouch.session, clock: () => 0 });
  assert.equal(boxRes.ok, false);
  assert.equal(boxRes.error.code, M1_BOOT_PREWARM_ERROR_CODES.TEMPLATE_DATA_TOUCHED);
  assert.equal(boxTouch.state.disposeAllCalls, 1, 'failure path must still attempt cleanup');
  assert.equal(boxRes.kernelEmptyStepMs, null);

  // fake session whose template touch counter increments during mountTree fails closed
  const counterSession = {
    templateTouches: 0,
    mountTree(treeKey, descriptor, state) {
      this._mounted = new Set([treeKey]);
      this._calls = (this._calls || 0) + 1;
      this._desc = descriptor;
      this.templateTouches += 1;
      return { status: 0, boxCount: 1, needsFull: false };
    },
    sessionInfo(treeKey) {
      return this._mounted && this._mounted.has(treeKey) ? { treeKey, internedStyleCount: 1, nodeCount: 0 } : null;
    },
    dispose(treeKey) {
      if (!this._mounted || !this._mounted.has(treeKey)) return false;
      this._mounted.delete(treeKey);
      this._freed = 1;
      return true;
    },
    disposeAll() { this._disposedAll = true; },
    get stats() { return { fullCount: this._calls || 0, sessionFreeCount: this._freed || 0 }; },
  };
  const counterRes = await runM1KernelCompileWarmup({ createKernelSession: () => counterSession, clock: () => 0 });
  assert.equal(counterRes.ok, false);
  assert.equal(counterRes.error.code, M1_BOOT_PREWARM_ERROR_CODES.TEMPLATE_DATA_TOUCHED);
  assert.ok(counterRes.errors[0].message.includes('templateTouches'), JSON.stringify(counterRes.errors));

  // missing FULL step / false dispose / wrong internedStyleCount / missing methods all fail closed
  const noFull = makeFakeKernelSession({ stats: { fullCount: 0, deltaCount: 0, resyncCount: 0, sessionFreeCount: 1 } });
  assert.equal((await runM1KernelCompileWarmup({ createKernelSession: () => noFull.session, clock: () => 0 })).ok, false);
  const badDispose = makeFakeKernelSession({ dispose: () => false });
  const badDisposeRes = await runM1KernelCompileWarmup({ createKernelSession: () => badDispose.session, clock: () => 0 });
  assert.equal(badDisposeRes.ok, false);
  assert.equal(badDisposeRes.error.code, M1_BOOT_PREWARM_ERROR_CODES.KERNEL_WARMUP_FAILED);
  const badInfo = makeFakeKernelSession({ sessionInfo: (k, state) => (state.mounted.has(k) ? { treeKey: k, internedStyleCount: 2 } : null) });
  assert.equal((await runM1KernelCompileWarmup({ createKernelSession: () => badInfo.session, clock: () => 0 })).ok, false);
  const missingMethod = { sessionInfo: () => null, dispose: () => true, disposeAll: () => {}, stats: { fullCount: 0, sessionFreeCount: 0 } };
  const missingMethodRes = await runM1KernelCompileWarmup({ createKernelSession: () => missingMethod, clock: () => 0 });
  assert.equal(missingMethodRes.ok, false);
  assert.equal(missingMethodRes.error.code, M1_BOOT_PREWARM_ERROR_CODES.KERNEL_WARMUP_FAILED);

  // default factory on invalid exports fails closed at create-session
  const badExports = await runM1KernelCompileWarmup({ layoutExports: {}, clock: () => 0 });
  assert.equal(badExports.ok, false);
  assert.equal(badExports.error.stage, 'create-session');

  // clock failures: non-monotonic and throwing clock
  const goodFake = makeFakeKernelSession();
  const backwardsTicks = [100, 99];
  const backwards = await runM1KernelCompileWarmup({ createKernelSession: () => goodFake.session, clock: () => backwardsTicks.shift() });
  assert.equal(backwards.ok, false);
  assert.equal(backwards.error.code, M1_BOOT_PREWARM_ERROR_CODES.CLOCK_INVALID);
  const throwingClock = await runM1KernelCompileWarmup({
    createKernelSession: () => makeFakeKernelSession().session,
    clock: () => { throw new Error('clock exploded'); },
  });
  assert.equal(throwingClock.ok, false);
  assert.equal(throwingClock.error.code, M1_BOOT_PREWARM_ERROR_CODES.CLOCK_INVALID);

  // layoutBytes path: non-monotonic clock across the instantiate interval fails closed
  // instead of reporting a negative wasmInstantiateMs.
  const instantiateBackwardsTicks = [500, 499];
  const instantiateBackwards = await runM1KernelCompileWarmup({
    layoutBytes: new Uint8Array(fs.readFileSync(LAYOUT_WASM_PATH)),
    clock: () => instantiateBackwardsTicks.shift(),
  });
  assert.equal(instantiateBackwards.ok, false);
  assert.equal(instantiateBackwards.error.code, M1_BOOT_PREWARM_ERROR_CODES.CLOCK_INVALID);
  assert.equal(instantiateBackwards.kernelEmptyStepMs, null);

  // good fake session (no wasm source): descriptor passed is exactly { viewport }
  const fake = makeFakeKernelSession();
  const ticks = [10, 12.5];
  const okFake = await runM1KernelCompileWarmup({ createKernelSession: () => fake.session, clock: () => ticks.shift() });
  assert.equal(okFake.ok, true, JSON.stringify(okFake.error || okFake.errors));
  assert.equal(okFake.kernelEmptyStepMs, 2.5);
  assert.equal(okFake.wasmInstantiateMs, null, 'no bytes were instantiated on the custom-factory path; wasmInstantiateMs must be null, never fabricated');
  assert.equal(fake.state.mountCalls.length, 1);
  assert.equal(fake.state.mountCalls[0].treeKey, '__boot_prewarm__');
  assert.deepEqual(cloneJson(fake.state.mountCalls[0].descriptor), { viewport: { width: 390, height: 844, dpr: 2 } });
  assert.equal(fake.state.disposeAllCalls, 1);
  assert.equal(Object.isFrozen(fake.state.mountCalls[0].descriptor), true, 'descriptor must be frozen (template data cannot be attached)');
});

// ---------------------------------------------------------------------------
// 4. runner plan / preflight / static + driverDeps channels
// ---------------------------------------------------------------------------

test('m443 runner dry-run: plan.bootPrewarm carries explicit object; result top-level keys unchanged (M402 pinned); provider not invoked in dry-run', async () => {
  const options = makeValidRunnerOptions({ bootPrewarm: makeBootPrewarm() });
  const plan = buildM1FormalWindowRunPlan(options);
  assertDeepFrozen(plan);
  assert.equal(plan.ok, true, JSON.stringify(plan.errors));
  assert.deepEqual(plan.missing, { drivers: [], lock: [] });
  assert.equal(plan.bootPrewarm.measured, true);
  assert.equal(plan.bootPrewarm.source, 'option');
  assert.equal(plan.bootPrewarm.bootPrewarmMs, 12.5);
  assert.equal(plan.bootPrewarm.negativeVerification.templateLevelWarmupPoints, 0);
  assert.equal(plan.bootPrewarm.negativeVerification.wasmInstantiateCallsDuringMountIR, 0);
  assert.equal(plan.bootPrewarm.includedIn20msGate, false);
  assert.deepEqual([...plan.bootPrewarm.items].map((i) => i.ms), [4.5, 1.25, 2, 3.75, 1]);

  const res = await runM1FormalWindowRunner(options);
  assertDeepFrozen(res);
  assert.deepEqual(Object.keys(res), RUNNER_RESULT_KEYS_LITERAL, 'M388 result top-level keys must stay identical (M402 pins exact keys)');
  assert.equal('bootPrewarmMs' in res, false, 'bootPrewarmMs must not be added to M388 result top-level');
  assert.equal(res.dryRun, true);
  assert.equal(res.ok, true);
  assert.equal(res.exitCode, 0);
  assert.equal(res.plan.bootPrewarm.bootPrewarmMs, 12.5);

  let providerCalls = 0;
  const providerPlan = buildM1FormalWindowRunPlan(makeValidRunnerOptions({
    bootPrewarm: async () => { providerCalls += 1; return makeBootPrewarm(); },
  }));
  assert.equal(providerPlan.ok, true, JSON.stringify(providerPlan.errors));
  assert.equal(providerCalls, 0, 'dry-run plan 不得调用 bootPrewarm provider');
  assert.equal(providerPlan.bootPrewarm.source, 'provider');
  assert.equal(providerPlan.bootPrewarm.providerPending, true);
  assert.equal(providerPlan.bootPrewarm.measured, false);
  assert.equal(providerPlan.bootPrewarm.bootPrewarmMs, null);
  assert.equal(providerPlan.bootPrewarm.negativeVerification.templateLevelWarmupPoints, null);

  const dry = await runM1FormalWindowRunner(makeValidRunnerOptions({
    bootPrewarm: async () => { providerCalls += 1; return makeBootPrewarm(); },
  }));
  assert.equal(providerCalls, 0, 'dry-run runner 不得调用 bootPrewarm provider');
  assert.equal(dry.ok, true);
  assert.equal(dry.plan.bootPrewarm.measured, false);
  assert.equal(dry.plan.bootPrewarm.providerPending, true);
});

test('m443 runner preflight: invalid bootPrewarm object fails closed exit 2 before drivers/lock; driverDeps prepare.disclosure channel is validated', async () => {
  let driverCalls = 0;
  const tracked = makeTrackedDrivers(makeRunnerDeps());
  const base = makeValidRunnerOptions();
  const drivers = {};
  for (const name of Object.keys(tracked.drivers)) {
    drivers[name] = (...args) => { driverCalls += 1; return tracked.drivers[name](...args); };
  }
  for (const [label, raw, expectCode] of [
    ['missing webglShaderMs', (() => { const b = makeBootPrewarm(); delete b.webglShaderMs; return b; })(), M1_BOOT_PREWARM_ERROR_CODES.MISSING_ITEM],
    ['templateLevelWarmupPoints=1', makeBootPrewarm({ templateLevelWarmupPoints: 1 }), M1_BOOT_PREWARM_ERROR_CODES.TEMPLATE_LEVEL_WARMUP_FORBIDDEN],
    ['wasmInstantiateCallsDuringMountIR=1', makeBootPrewarm({ wasmInstantiateCallsDuringMountIR: 1 }), M1_BOOT_PREWARM_ERROR_CODES.WASM_INSTANTIATE_DURING_MOUNT_IR],
  ]) {
    const plan = buildM1FormalWindowRunPlan({ ...base, drivers, bootPrewarm: raw });
    assert.equal(plan.ok, false, `${label}: plan.ok must be false`);
    const err = plan.errors.find((e) => e.code === 'boot-prewarm-invalid');
    assert.ok(err, `${label}: missing boot-prewarm-invalid error: ${JSON.stringify(plan.errors)}`);
    assert.equal(err.path, 'bootPrewarm', label);
    assert.ok(err.details && Array.isArray(err.details.errors), label);
    assert.ok(err.details.errors.some((e) => e.code === expectCode), `${label}: ${JSON.stringify(err.details.errors)}`);
    assert.equal(plan.bootPrewarm.ok, false);
    assert.equal(plan.bootPrewarm.measured, false);
    assert.equal(plan.bootPrewarm.bootPrewarmMs, null, `${label}: 不得伪造成 0`);

    const run = await runM1FormalWindowRunner({ ...base, drivers, dryRun: false, bootPrewarm: raw });
    assert.equal(run.ok, false, label);
    assert.equal(run.exitCode, M1_FORMAL_WINDOW_RUN_EXIT_CODES.USAGE_ERROR, label);
    assert.equal(run.stage, 'preflight', label);
    assert.equal(run.executed, false, label);
    assert.ok(run.errors.some((e) => e.code === 'boot-prewarm-invalid'), JSON.stringify(run.errors));
    assert.equal(driverCalls, 0, `${label}: preflight failure must not call drivers`);
  }

  // driverDeps prepare.disclosure.bootPrewarm (drivers/env channel) static extraction
  const deps = makeRunnerDeps();
  deps.prepare.disclosure.bootPrewarm = makeBootPrewarm();
  const fromDeps = buildM1FormalWindowRunPlan({ driverDeps: deps });
  assert.equal(fromDeps.ok, true, JSON.stringify(fromDeps.errors));
  assert.equal(fromDeps.bootPrewarm.measured, true);
  assert.equal(fromDeps.bootPrewarm.source, 'driverDeps-disclosure');
  assert.equal(fromDeps.bootPrewarm.bootPrewarmMs, 12.5);

  const badDeps = makeRunnerDeps();
  badDeps.prepare.disclosure.bootPrewarm = { bootPrewarmMs: 9 };
  const badStatic = buildM1FormalWindowRunPlan({ driverDeps: badDeps });
  assert.equal(badStatic.ok, false);
  const staticErr = badStatic.errors.find((e) => e.code === 'boot-prewarm-invalid');
  assert.ok(staticErr, JSON.stringify(badStatic.errors));
  assert.equal(staticErr.path, 'driverDeps.prepare.disclosure.bootPrewarm');
  assert.ok(staticErr.details.errors.some((e) => e.code === M1_BOOT_PREWARM_ERROR_CODES.MISSING_ITEM), JSON.stringify(staticErr.details.errors));
  assert.equal(badStatic.bootPrewarm.bootPrewarmMs, null);
});

// ---------------------------------------------------------------------------
// 5. launcher envelope: bootPrewarmMs / negative verification fields single-listed
// ---------------------------------------------------------------------------

test('m443 launcher dry-run: explicit object / callbacks.bootPrewarm single-lists bootPrewarmMs + negative zeros; invalid fails closed exit 2', async (t) => {
  const team = makeTempTeam(t, 'm443-launch-dry-');
  const tracked = makeTrackedDrivers(makeRunnerDeps());
  const base = () => ({
    teamDir: team.teamDir,
    generatedAt: FIXED_GENERATED_AT,
    drivers: tracked.drivers,
    callbacks: makeFakeCallbacks(),
  });

  const res = await runM1FormalWindowLaunch({ ...base(), bootPrewarm: makeBootPrewarm() });
  assertDeepFrozen(res);
  assert.equal(res.ok, true, JSON.stringify(res.errors));
  assert.equal(res.dryRun, true);
  assert.equal(res.executed, false);
  assert.equal(res.exitCode, M1_FORMAL_WINDOW_LAUNCH_EXIT_CODES.PASS);
  assert.equal(res.bootPrewarmMs, 12.5);
  assert.equal(res.templateLevelWarmupPoints, 0);
  assert.equal(res.wasmInstantiateCallsDuringMountIR, 0);
  assert.equal(res.bootPrewarmSource, 'option');
  assert.equal(res.bootPrewarm.measured, true);
  assert.equal(res.bootPrewarm.negativeVerification.templateLevelWarmupPoints, 0);
  assert.equal(res.bootPrewarm.negativeVerification.wasmInstantiateCallsDuringMountIR, 0);
  assert.equal(res.bootPrewarm.includedIn20msGate, false);
  assert.equal(res.runner.plan.bootPrewarm.bootPrewarmMs, 12.5);
  assert.equal(tracked.calls.length, 0, 'dry-run 不得调用驱动');
  assert.deepEqual(releasedLockFiles(team.teamDir), []);
  assert.equal(fs.existsSync(team.lockPath), false);

  const fromCallbacks = await runM1FormalWindowLaunch({
    ...base(),
    callbacks: { ...makeFakeCallbacks(), bootPrewarm: makeBootPrewarm() },
  });
  assert.equal(fromCallbacks.ok, true, JSON.stringify(fromCallbacks.errors));
  assert.equal(fromCallbacks.bootPrewarmSource, 'option', 'runner 统一以 option 来源披露 callbacks.bootPrewarm 分项');
  assert.equal(fromCallbacks.bootPrewarmMs, 12.5);
  assert.equal(fromCallbacks.templateLevelWarmupPoints, 0);
  assert.equal(fromCallbacks.wasmInstantiateCallsDuringMountIR, 0);
  const cbPlan = await buildM1FormalWindowLaunchPlan({
    ...base(),
    callbacks: { ...makeFakeCallbacks(), bootPrewarm: makeBootPrewarm() },
  });
  assert.equal(cbPlan.ok, true, JSON.stringify(cbPlan.errors));
  assert.equal(cbPlan.summary.bootPrewarmSource, 'callbacks-option');
  assert.equal(cbPlan.summary.bootPrewarm.measured, true);
  assert.equal(cbPlan.summary.bootPrewarm.bootPrewarmMs, 12.5);

  // invalid object: missing item / negative violation -> preflight exit 2, runner null, no fabricated fields
  const missingItem = makeBootPrewarm();
  delete missingItem.webglShaderMs;
  const invalidCases = [
    ['missing item', missingItem, M1_BOOT_PREWARM_ERROR_CODES.MISSING_ITEM],
    ['templateLevelWarmupPoints=1', makeBootPrewarm({ templateLevelWarmupPoints: 1 }), M1_BOOT_PREWARM_ERROR_CODES.TEMPLATE_LEVEL_WARMUP_FORBIDDEN],
    ['wasmInstantiateCallsDuringMountIR=2', makeBootPrewarm({ wasmInstantiateCallsDuringMountIR: 2 }), M1_BOOT_PREWARM_ERROR_CODES.WASM_INSTANTIATE_DURING_MOUNT_IR],
    ['includedIn20msGate=true', makeBootPrewarm({ includedIn20msGate: true }), M1_BOOT_PREWARM_ERROR_CODES.GATE_INCLUSION_FORBIDDEN],
  ];
  for (const [label, raw, expectCode] of invalidCases) {
    let runnerCalls = 0;
    const bad = await runM1FormalWindowLaunch({
      ...base(),
      bootPrewarm: raw,
      runnerFn: async () => { runnerCalls += 1; return {}; },
    });
    assertDeepFrozen(bad);
    assert.equal(bad.ok, false, label);
    assert.equal(bad.exitCode, 2, label);
    assert.equal(bad.stage, 'preflight', label);
    assert.equal(bad.runner, null, label);
    assert.equal(runnerCalls, 0, `${label}: preflight failure must not call runner`);
    assert.equal(bad.bootPrewarmMs, null, `${label}: bootPrewarmMs must stay null (no fabricated 0)`);
    assert.equal(bad.templateLevelWarmupPoints, null, label);
    assert.equal(bad.wasmInstantiateCallsDuringMountIR, null, label);
    assert.equal(bad.bootPrewarm.ok, false, label);
    const err = bad.errors.find((e) => e.code === 'boot-prewarm-invalid');
    assert.ok(err, `${label}: ${JSON.stringify(bad.errors)}`);
    assert.ok(err.details.errors.some((e) => e.code === expectCode), `${label}: ${JSON.stringify(err.details.errors)}`);
  }

  // duplicate source top-level + callbacks.bootPrewarm -> duplicate-option
  const dup = await runM1FormalWindowLaunch({
    ...base(),
    bootPrewarm: makeBootPrewarm(),
    callbacks: { ...makeFakeCallbacks(), bootPrewarm: makeBootPrewarm() },
  });
  assert.equal(dup.ok, false);
  assert.equal(dup.exitCode, 2);
  assert.ok(dup.errors.some((e) => e.code === 'duplicate-option' && e.path === 'bootPrewarm'), JSON.stringify(dup.errors));

  // invalid type
  const badType = await runM1FormalWindowLaunch({ ...base(), bootPrewarm: 42 });
  assert.equal(badType.ok, false);
  assert.equal(badType.exitCode, 2);
  assert.ok(badType.errors.some((e) => e.code === 'invalid-option' && e.path === 'bootPrewarm'), JSON.stringify(badType.errors));

  // provider function: dry-run does not invoke it; envelope fields stay null (not 0)
  let providerCalls = 0;
  const pending = await runM1FormalWindowLaunch({
    ...base(),
    bootPrewarm: async () => { providerCalls += 1; throw new Error('dry-run must not invoke bootPrewarm provider'); },
  });
  assert.equal(providerCalls, 0, 'dry-run 不得调用 bootPrewarm provider');
  assert.equal(pending.ok, true, JSON.stringify(pending.errors));
  assert.equal(pending.bootPrewarmMs, null);
  assert.equal(pending.templateLevelWarmupPoints, null);
  assert.equal(pending.wasmInstantiateCallsDuringMountIR, null);
  assert.equal(pending.bootPrewarmSource, 'provider');
  assert.equal(pending.bootPrewarm.providerPending, true);
  assert.equal(pending.bootPrewarm.measured, false);

  const plan = await buildM1FormalWindowLaunchPlan({ ...base(), bootPrewarm: makeBootPrewarm() });
  assert.equal(plan.ok, true);
  assert.equal(plan.runnerOptions.bootPrewarm.bootPrewarmMs, 12.5);
  assert.equal(plan.summary.bootPrewarm.measured, true);
  assert.deepEqual(releasedLockFiles(team.teamDir), []);
});

// ---------------------------------------------------------------------------
// 6. launcher executed: provider (real kernel warmup hook) before lock,
//    report disclosure carries bootPrewarm, outerMeta strict snapshot untouched
// ---------------------------------------------------------------------------

test('m443 launcher executed: bootPrewarm provider runs once before lock with real kernel empty-descriptor warmup; report/launch disclose, outerMeta untouched', async (t) => {
  assert.ok(fs.existsSync(LAYOUT_WASM_PATH), 'committed audit_layout_kernel.wasm must exist');
  const wasmBytes = fs.readFileSync(LAYOUT_WASM_PATH);
  const team = makeTempTeam(t, 'm443-launch-green-');
  const runtime = makeLockRuntime();
  const tracked = makeTrackedDrivers(makeRunnerDeps());
  const events = [];
  const origOpen = runtime.lock.fs.openSync;
  runtime.lock.fs.openSync = (target, flags, ...rest) => {
    if (flags === 'wx') events.push('lock-wx');
    return origOpen(target, flags, ...rest);
  };
  const providerCalls = [];
  let warmupSeen = null;
  const provider = async (ctx) => {
    events.push('provider');
    providerCalls.push(ctx);
    const warmup = await runM1KernelCompileWarmup({ layoutBytes: wasmBytes, clock: () => 0 });
    assert.equal(warmup.ok, true, JSON.stringify(warmup.error || warmup.errors));
    warmupSeen = warmup;
    return makeBootPrewarm({
      kernelEmptyStepMs: 3.75,
      bootPrewarmMs: 12.5,
      source: 'm443-test-provider',
      kernelWarmup: {
        treeKey: warmup.treeKey,
        descriptorKeys: [...warmup.descriptorKeys],
        boxCount: warmup.boxCount,
        fullCount: warmup.fullCount,
      },
    });
  };
  const res = await runM1FormalWindowLaunch({
    dryRun: false,
    teamDir: team.teamDir,
    windowId: 'win-m443-green',
    generatedAt: FIXED_GENERATED_AT,
    drivers: tracked.drivers,
    callbacks: makeFakeCallbacks(),
    outcomeFacts: makeOutcomeFacts(),
    lock: runtime.lock,
    bootPrewarm: provider,
  });
  assertDeepFrozen(res);
  assert.equal(res.ok, true, JSON.stringify(res.errors));
  assert.equal(res.windowValid, true);
  assert.equal(res.formalPass, true);
  assert.equal(res.overallPass, true);
  assert.equal(res.exitCode, 0);
  assert.equal(providerCalls.length, 1, 'bootPrewarm provider must run exactly once');
  assert.equal(Object.isFrozen(providerCalls[0]), true, 'provider ctx must be frozen');
  assert.equal(providerCalls[0].phaseId, 'pre-lock-prep');
  assert.equal(providerCalls[0].inWindow, false);
  assert.equal(providerCalls[0].lockHeld, false);
  assert.equal(events.indexOf('provider') >= 0, true);
  assert.equal(events.indexOf('lock-wx') >= 0, true);
  assert.ok(events.indexOf('provider') < events.indexOf('lock-wx'), `provider must run before lock creation: ${events.join(',')}`);
  assert.equal(events.filter((e) => e === 'lock-wx').length, 1, '只允许一次 wx 建锁');
  assert.ok(warmupSeen && warmupSeen.ok === true);
  assert.equal(warmupSeen.treeKey, '__boot_prewarm__');
  assert.equal(warmupSeen.boxCount, 1);

  assert.equal(res.bootPrewarmMs, 12.5);
  assert.equal(res.templateLevelWarmupPoints, 0);
  assert.equal(res.wasmInstantiateCallsDuringMountIR, 0);
  assert.equal(res.bootPrewarmSource, 'provider');
  assert.equal(res.bootPrewarm.measured, true);
  assert.equal(res.bootPrewarm.negativeVerification.templateLevelWarmupPoints, 0);
  assert.equal(res.bootPrewarm.negativeVerification.wasmInstantiateCallsDuringMountIR, 0);
  assert.equal(res.bootPrewarm.boundary.templateDataTouched, false);
  assert.equal(res.bootPrewarm.includedIn20msGate, false);
  assert.equal(res.bootPrewarm.excludedFrom20msGate, true);

  // runner plan updated with runtime disclosure; report disclosure carries it; outerMeta stays the 27-field strict snapshot
  assert.equal(res.runner.plan.bootPrewarm.source, 'provider');
  assert.equal(res.runner.plan.bootPrewarm.measured, true);
  assert.equal(res.runner.plan.bootPrewarm.bootPrewarmMs, 12.5);
  assert.ok(res.runner.report && res.runner.report.disclosure && res.runner.report.disclosure.bootPrewarm, '报告 disclosure 必须写入 bootPrewarm 分项（§2.4.3）');
  assert.deepEqual(cloneJson(res.runner.report.disclosure.bootPrewarm), cloneJson(res.bootPrewarm));
  assert.equal(res.runner.report.disclosure.bootPrewarm.includedIn20msGate, false);
  assert.equal('bootPrewarmMs' in res.runner.outerMeta, false, 'outerMeta 严格快照不得被注入新字段（M397 钉死）');
  assert.equal('templateLevelWarmupPoints' in res.runner.outerMeta, false);
  assert.equal('wasmInstantiateCallsDuringMountIR' in res.runner.outerMeta, false);
  assert.deepEqual(res.runner.report.outerMeta, res.runner.outerMeta);
  assert.equal(res.runner.outerMeta.lockCreatedByWrapper, true);
  assert.equal(res.runner.outerMeta.lockReleased, true);
  assert.equal(res.runner.outerMeta.lockExistsAfterRelease, false);

  // lock released via ownership rename, never unlink; drivers called once in order
  assert.equal(fs.existsSync(team.lockPath), false);
  assert.equal(releasedLockFiles(team.teamDir).length, 1);
  assert.equal(runtime.fsCalls.unlinkSync, 0);
  assert.deepEqual(tracked.calls.map((c) => c.name), [
    'prepareWindow', 'runColdMountArm', 'runHudL1Arm', 'runBoxArm', 'runVsChromeArm',
    'runIrVsOldArm', 'runGlDrawArm', 'runScrollArm',
  ]);
});

test('m443 launcher executed provider failure modes: throw/missing item/template warmup/wasm instantiate violation fail closed before lock (zero arms, no chrome.lock)', async (t) => {
  const team = makeTempTeam(t, 'm443-launch-bootfail-');
  const cases = [
    ['provider throws', async () => { throw new Error('boot prewarm exploded'); }, 'boot-prewarm-provider-threw', null],
    ['missing webglShaderMs', async () => {
      const b = makeBootPrewarm();
      delete b.webglShaderMs;
      return b;
    }, 'boot-prewarm-invalid', M1_BOOT_PREWARM_ERROR_CODES.MISSING_ITEM],
    ['templateLevelWarmupPoints=1', async () => makeBootPrewarm({ templateLevelWarmupPoints: 1 }), 'boot-prewarm-invalid', M1_BOOT_PREWARM_ERROR_CODES.TEMPLATE_LEVEL_WARMUP_FORBIDDEN],
    ['wasmInstantiateCallsDuringMountIR=1', async () => makeBootPrewarm({ wasmInstantiateCallsDuringMountIR: 1 }), 'boot-prewarm-invalid', M1_BOOT_PREWARM_ERROR_CODES.WASM_INSTANTIATE_DURING_MOUNT_IR],
  ];
  for (const [label, provider, expectCode, expectDetailCode] of cases) {
    const runtime = makeLockRuntime();
    const tracked = makeTrackedDrivers(makeRunnerDeps());
    const res = await runM1FormalWindowLaunch({
      dryRun: false,
      teamDir: team.teamDir,
      generatedAt: FIXED_GENERATED_AT,
      drivers: tracked.drivers,
      callbacks: makeFakeCallbacks(),
      outcomeFacts: makeOutcomeFacts(),
      lock: runtime.lock,
      bootPrewarm: provider,
    });
    assertDeepFrozen(res);
    assert.equal(res.ok, false, label);
    assert.equal(res.exitCode, 1, label);
    assert.equal(res.stage, 'pre-lock-prep', label);
    assert.equal(res.windowValid, false, label);
    assert.equal(res.formalPass, false, label);
    assert.equal(res.runner.executed, true, label);
    assert.equal(res.runner.preLockPrep, true, label);
    assert.equal(res.bootPrewarmMs, null, `${label}: 不得伪造成 0`);
    assert.equal(res.templateLevelWarmupPoints, null, label);
    assert.equal(res.wasmInstantiateCallsDuringMountIR, null, label);
    assert.equal(res.bootPrewarm.ok, false, label);
    assert.equal(res.bootPrewarm.measured, false, label);
    const err = res.errors.find((e) => e.code === expectCode);
    assert.ok(err, `${label}: expected ${expectCode}, got ${JSON.stringify(res.errors.map((e) => e.code))}`);
    if (expectDetailCode !== null) {
      assert.ok(Array.isArray(err.details.errors), label);
      assert.ok(err.details.errors.some((e) => e.code === expectDetailCode), `${label}: ${JSON.stringify(err.details.errors)}`);
    }
    assert.equal(tracked.calls.length, 0, `${label}: provider failure 发生在锁外，不得调用 prepareWindow/窗内臂`);
    assert.equal(runtime.fsCalls.openSync.filter((c) => c.flags === 'wx').length, 0, `${label}: 不得创建 chrome.lock`);
    assert.equal(fs.existsSync(team.lockPath), false, label);
    assert.deepEqual(releasedLockFiles(team.teamDir), [], label);
    assert.equal(runtime.fsCalls.unlinkSync, 0, label);
  }
});

// ---------------------------------------------------------------------------
// 7. drivers/env channel: prepareWindow disclosure.bootPrewarm + invalid cases
// ---------------------------------------------------------------------------

test('m443 execute prepareWindow disclosure.bootPrewarm channel: valid disclosure flows to report/launch; missing/invalid disclosure fails closed before lock', async (t) => {
  // (a) valid disclosure inside prepare.disclosure (drivers channel, no explicit bootPrewarm option)
  {
    const team = makeTempTeam(t, 'm443-prep-disclosure-');
    const runtime = makeLockRuntime();
    const deps = makeRunnerDeps();
    deps.prepare.disclosure.bootPrewarm = makeBootPrewarm();
    const tracked = makeTrackedDrivers(deps);
    const res = await runM1FormalWindowLaunch({
      dryRun: false,
      teamDir: team.teamDir,
      generatedAt: FIXED_GENERATED_AT,
      drivers: tracked.drivers,
      callbacks: makeFakeCallbacks(),
      outcomeFacts: makeOutcomeFacts(),
      lock: runtime.lock,
    });
    assertDeepFrozen(res);
    assert.equal(res.ok, true, JSON.stringify(res.errors));
    assert.equal(res.exitCode, 0);
    assert.equal(res.windowValid, true);
    assert.equal(res.formalPass, true);
    assert.equal(res.bootPrewarmMs, 12.5);
    assert.equal(res.templateLevelWarmupPoints, 0);
    assert.equal(res.wasmInstantiateCallsDuringMountIR, 0);
    assert.equal(res.bootPrewarmSource, 'prepare-disclosure');
    assert.equal(res.bootPrewarm.measured, true);
    assert.equal(res.runner.plan.bootPrewarm.source, 'prepare-disclosure');
    assert.deepEqual(cloneJson(res.runner.report.disclosure.bootPrewarm), cloneJson(res.bootPrewarm));
    assert.equal('bootPrewarmMs' in res.runner.outerMeta, false);
    assert.equal(fs.existsSync(team.lockPath), false);
    assert.equal(releasedLockFiles(team.teamDir).length, 1);
    assert.equal(runtime.fsCalls.openSync.filter((c) => c.flags === 'wx').length, 1);
  }

  // (b) prepareWindow returns disclosure.bootPrewarm with only bootPrewarmMs number -> fail closed missing items
  {
    const team = makeTempTeam(t, 'm443-prep-invalid-');
    const runtime = makeLockRuntime();
    const deps = makeRunnerDeps();
    const baseDrivers = createM1FormalWindowDrivers(deps);
    let armCalls = 0;
    const drivers = {
      ...baseDrivers,
      prepareWindow: async () => ({
        manifest: cloneJson(deps.prepare.manifest),
        environment: cloneJson(deps.prepare.environment),
        evidenceLayers: cloneJson(deps.prepare.evidenceLayers),
        disclosure: { ...cloneJson(deps.prepare.disclosure), bootPrewarm: { bootPrewarmMs: 9 } },
      }),
      runColdMountArm: async (ctx) => { armCalls += 1; return baseDrivers.runColdMountArm(ctx); },
    };
    const res = await runM1FormalWindowLaunch({
      dryRun: false,
      teamDir: team.teamDir,
      generatedAt: FIXED_GENERATED_AT,
      drivers,
      callbacks: makeFakeCallbacks(),
      outcomeFacts: makeOutcomeFacts(),
      lock: runtime.lock,
    });
    assertDeepFrozen(res);
    assert.equal(res.ok, false);
    assert.equal(res.exitCode, 1);
    assert.equal(res.stage, 'pre-lock-prep');
    assert.equal(res.bootPrewarmMs, null);
    assert.equal(res.templateLevelWarmupPoints, null);
    assert.equal(res.wasmInstantiateCallsDuringMountIR, null);
    assert.equal(res.bootPrewarm.ok, false);
    assert.equal(res.bootPrewarm.status, 'invalid');
    const err = res.errors.find((e) => e.code === 'boot-prewarm-invalid');
    assert.ok(err, JSON.stringify(res.errors));
    assert.equal(err.driver, 'prepareWindow');
    assert.ok(err.details.errors.some((e) => e.code === M1_BOOT_PREWARM_ERROR_CODES.MISSING_ITEM && e.path === 'timingsMs.moduleLoadMs'), JSON.stringify(err.details.errors));
    assert.equal(armCalls, 0, 'disclosure 非法时不得进入窗内臂');
    assert.equal(runtime.fsCalls.openSync.filter((c) => c.flags === 'wx').length, 0, '不得创建 chrome.lock');
    assert.equal(fs.existsSync(team.lockPath), false);
    assert.deepEqual(releasedLockFiles(team.teamDir), []);
  }

  // (c) prepareWindow disclosure.bootPrewarm violates negative verification -> fail closed before lock
  {
    const team = makeTempTeam(t, 'm443-prep-negative-');
    const runtime = makeLockRuntime();
    const deps = makeRunnerDeps();
    const baseDrivers = createM1FormalWindowDrivers(deps);
    const drivers = {
      ...baseDrivers,
      prepareWindow: async () => ({
        manifest: cloneJson(deps.prepare.manifest),
        environment: cloneJson(deps.prepare.environment),
        evidenceLayers: cloneJson(deps.prepare.evidenceLayers),
        disclosure: { ...cloneJson(deps.prepare.disclosure), bootPrewarm: makeBootPrewarm({ wasmInstantiateCallsDuringMountIR: 3 }) },
      }),
    };
    const res = await runM1FormalWindowLaunch({
      dryRun: false,
      teamDir: team.teamDir,
      generatedAt: FIXED_GENERATED_AT,
      drivers,
      callbacks: makeFakeCallbacks(),
      outcomeFacts: makeOutcomeFacts(),
      lock: runtime.lock,
    });
    assert.equal(res.ok, false);
    assert.equal(res.exitCode, 1);
    assert.equal(res.bootPrewarmMs, null);
    const err = res.errors.find((e) => e.code === 'boot-prewarm-invalid');
    assert.ok(err, JSON.stringify(res.errors));
    assert.ok(err.details.errors.some((e) => e.code === M1_BOOT_PREWARM_ERROR_CODES.WASM_INSTANTIATE_DURING_MOUNT_IR), JSON.stringify(err.details.errors));
    assert.equal(runtime.fsCalls.openSync.filter((c) => c.flags === 'wx').length, 0);
    assert.equal(fs.existsSync(team.lockPath), false);
  }
});

test('m443 launcher report disclosure cross-check: mismatched/missing report disclosure.bootPrewarm fails closed (fake runner)', async (t) => {
  const team = makeTempTeam(t, 'm443-launch-mismatch-');
  const tracked = makeTrackedDrivers(makeRunnerDeps());
  const baseOptions = {
    teamDir: team.teamDir,
    generatedAt: FIXED_GENERATED_AT,
    drivers: tracked.drivers,
    callbacks: makeFakeCallbacks(),
    bootPrewarm: makeBootPrewarm(),
  };
  const measuredPlan = {
    dryRun: true,
    executed: false,
    stage: 'dry-run',
    ok: true,
    windowValid: false,
    formalPass: false,
    overallPass: false,
    exitCode: 0,
    errors: [],
    warnings: [],
    plan: { bootPrewarm: buildM1BootPrewarmDisclosure(makeBootPrewarm(), { source: 'option' }) },
  };
  const mismatch = await runM1FormalWindowLaunch({
    ...baseOptions,
    runnerFn: async () => ({
      ...measuredPlan,
      report: { disclosure: { bootPrewarm: buildM1BootPrewarmDisclosure(makeBootPrewarm({ bootPrewarmMs: 99 }), { source: 'option' }) } },
    }),
  });
  assertDeepFrozen(mismatch);
  assert.equal(mismatch.ok, false);
  assert.equal(mismatch.exitCode, 1);
  assert.ok(mismatch.errors.some((e) => e.code === 'boot-prewarm-report-mismatch'), JSON.stringify(mismatch.errors));

  const missingInReport = await runM1FormalWindowLaunch({
    ...baseOptions,
    runnerFn: async () => ({
      ...measuredPlan,
      executed: true,
      stage: 'completed',
      ok: true,
      windowValid: true,
      formalPass: true,
      overallPass: true,
      report: { disclosure: { tierCounts: {} } },
    }),
  });
  assert.equal(missingInReport.ok, false);
  assert.equal(missingInReport.exitCode, 1);
  assert.ok(missingInReport.errors.some((e) => e.code === 'boot-prewarm-report-missing'), JSON.stringify(missingInReport.errors));

  const matched = await runM1FormalWindowLaunch({
    ...baseOptions,
    runnerFn: async () => ({
      ...measuredPlan,
      report: { disclosure: { bootPrewarm: buildM1BootPrewarmDisclosure(makeBootPrewarm(), { source: 'option' }) } },
    }),
  });
  assert.equal(matched.ok, true, JSON.stringify(matched.errors));
  assert.equal(matched.bootPrewarmMs, 12.5);
  assert.equal(matched.templateLevelWarmupPoints, 0);
  assert.equal(matched.wasmInstantiateCallsDuringMountIR, 0);
  assert.deepEqual(releasedLockFiles(team.teamDir), []);
});
