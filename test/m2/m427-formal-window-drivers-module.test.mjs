// M427 tests: M2 drivers-module binding (delegates M364 driver factory, M427
// env builder, M427 windowOutcome aggregator; no threshold inlining; pure JS,
// no browser/lock/reports writes).

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  M2_FORMAL_WINDOW_DRIVER_TOP_LEVEL_KEYS,
  M2_FORMAL_WINDOW_DRIVERS_MODULE,
  M2_FORMAL_WINDOW_DRIVERS_MODULE_KIND,
  M2_FORMAL_WINDOW_DRIVERS_MODULE_SCHEMA_VERSION,
  M2_FORMAL_WINDOW_DRIVERS_MODULE_TOOL,
  M2_FORMAL_WINDOW_PREPARE_KEYS,
  M2_FORMAL_WINDOW_REJECTED_OUTERMETA_KEYS,
  buildM2FormalWindowDriverDeps,
  buildM2FormalWindowRunnerInput,
} from '../../tools/m2/formal-window-drivers-module.mjs';
import { createM2FormalWindowDrivers } from '../../tools/m2/formal-window-drivers.mjs';
import { COLD_DECK_MIN_PER_ARM } from '../../tools/m2/cold-deck-timing.mjs';
import { M2_WINDOW_DRIVER_NAMES } from '../../tools/m2/formal-window-orchestrator.mjs';
import { buildM2FormalWindowRunPlan } from '../../tools/m2/formal-window-run.mjs';
import { toM2FormalRunnerOutcomeOptions } from '../../tools/m2/formal-window-outcome.mjs';
import {
  BUNDLE_INPUT,
  FIXED_GENERATED_AT,
  SYNTHETIC_DISCLAIMER,
  assertDeepFrozen,
  makeEnvFacts,
  makeEnvManifest,
  makeInputConfig,
  makeOutcomeFacts,
} from './m427-helpers.mjs';

const AUDIT_DIR = fileURLToPath(new URL('../..', import.meta.url));
const MODULE_PATH = path.join(AUDIT_DIR, 'tools', 'm2', 'formal-window-drivers-module.mjs');

const SIX_DRIVERS = [...M2_WINDOW_DRIVER_NAMES];

test('m427 drivers-module: delegates M364/M427 builder/outcome, no threshold inlining, pure JS LF-only', () => {
  const source = fs.readFileSync(MODULE_PATH, 'utf8');
  assert.equal(source.includes('\r'), false, 'formal-window-drivers-module.mjs 必须为纯 LF');
  assert.ok(source.includes("from './formal-window-drivers.mjs'"), '必须委托 M364 驱动工厂');
  assert.ok(source.includes('createM2FormalWindowDrivers('), '必须用 M364 校验/装配 deps 与 drivers');
  assert.ok(source.includes("from './formal-env-manifest-builder.mjs'"), '必须委托 M427 环境清单 builder');
  assert.ok(source.includes('buildM2FormalEnvManifest('), '必须调用环境清单 builder 校验 envFacts/manifest/environment');
  assert.ok(source.includes("from './formal-window-outcome.mjs'"), '必须委托 M427 windowOutcome 聚合器');
  assert.ok(source.includes('aggregateM2FormalWindowOutcome('), '必须调用 windowOutcome 聚合器');
  assert.ok(source.includes("from './cold-deck-timing.mjs'"), 'coldDeck pairs 下限必须引用 M344 常量而非内联');
  assert.ok(source.includes('COLD_DECK_MIN_PER_ARM'), '必须引用 M344 COLD_DECK_MIN_PER_ARM');
  assert.equal(/\bfrom\s+['"]node:/.test(source), false, '不得导入 node:* 内置模块');
  assert.equal(/\brequire\s*\(/.test(source), false, '不得使用 require');
  assert.equal(/\bchild_process\b/.test(source), false, '不得导入 child_process');
  assert.equal(/\bplaywright\b|\bpuppeteer\b|\.launch\s*\(/.test(source), false, '不得启动浏览器');
  assert.equal(/\bwriteFileSync\b|\bmkdirSync\b|\bopenSync\b|\bunlinkSync\b|\brmSync\b/.test(source), false, '不得写盘/建锁/删文件');
  assert.equal(/\bM2_THRESHOLDS\b|\bframeMs\b|\bwallToSettled\b/.test(source), false, '不得引用/内联 M2 硬门阈值');
  assert.equal(/\bnew Function\b|\beval\s*\(/.test(source), false, '不得动态求值');

  assert.equal(M2_FORMAL_WINDOW_DRIVERS_MODULE_SCHEMA_VERSION, 'audit-m2-formal-window-drivers-module/1');
  assert.equal(M2_FORMAL_WINDOW_DRIVERS_MODULE_KIND, 'audit-m2-formal-window-drivers-module');
  assert.equal(M2_FORMAL_WINDOW_DRIVERS_MODULE_TOOL, 'audit-m2-formal-window-drivers-module');
  assert.deepEqual([...M2_FORMAL_WINDOW_DRIVER_TOP_LEVEL_KEYS], ['prepare', 'coldDeck', 'dualRun', 'pageErrorSweep', 'circuitDrill']);
  assert.deepEqual([...M2_FORMAL_WINDOW_REJECTED_OUTERMETA_KEYS], ['outerMeta', 'outerMetaPath']);
  assert.deepEqual([...M2_FORMAL_WINDOW_DRIVERS_MODULE.runnerInputKeys], ['drivers', 'driverDeps', 'windowOutcome']);
  assert.deepEqual([...M2_FORMAL_WINDOW_DRIVERS_MODULE.inputKeys], [
    'prepare', 'coldDeck', 'dualRun', 'pageErrorSweep', 'circuitDrill', 'outcomeFacts',
  ]);
  assert.deepEqual([...M2_FORMAL_WINDOW_PREPARE_KEYS], [
    'bundle', 'readback', 'envFacts', 'manifest', 'environment', 'disclosure', 'tierCounts',
  ]);
  assert.equal(M2_FORMAL_WINDOW_DRIVERS_MODULE.minColdDeckPairs, COLD_DECK_MIN_PER_ARM);
  assert.ok(M2_FORMAL_WINDOW_DRIVERS_MODULE.forbiddenKeys.includes('thresholds'));
  assert.ok(M2_FORMAL_WINDOW_DRIVERS_MODULE.forbiddenKeys.includes('approvals'));
  assert.ok(M2_FORMAL_WINDOW_DRIVERS_MODULE.forbiddenKeys.includes('bundle'));
  assert.ok(Object.isFrozen(M2_FORMAL_WINDOW_DRIVERS_MODULE));
  assertDeepFrozen(M2_FORMAL_WINDOW_DRIVERS_MODULE);
  assert.equal(typeof buildM2FormalWindowDriverDeps, 'function');
  assert.equal(typeof buildM2FormalWindowRunnerInput, 'function');
});

test('m427 drivers-module: builds M364 driver deps + runnerInput and reaches M387 dry-run drivers ready', () => {
  const built = buildM2FormalWindowDriverDeps(makeInputConfig());
  assertDeepFrozen(built);
  assert.equal(built.ok, true, JSON.stringify(built.errors));
  assert.deepEqual(built.errors, []);
  assert.deepEqual(Object.keys(built.deps).sort(), ['circuitDrill', 'coldDeck', 'dualRun', 'pageErrorSweep', 'prepare']);
  assert.deepEqual(Object.keys(built.deps.prepare).sort(), ['bundle', 'environment']);
  assert.equal('envFacts' in built.deps.prepare, false, 'envFacts 必须已编译成 environment manifest');
  assert.equal(built.deps.prepare.environment.os.platform, 'win32');
  assert.equal(built.deps.prepare.environment.chrome.version, '159.0.8154.113');
  assert.equal(built.deps.prepare.environment.fixture, SYNTHETIC_DISCLAIMER);
  assert.equal('bundles' in built.deps.prepare.environment, false, 'bundles 由 M359 binding 在 M364 prepare 内绑定');
  assert.equal(built.summary.prepareManifestSource, 'envFacts');
  assert.deepEqual(built.summary.environmentDerived, {
    osPlatform: 'win32', chromeVersion: '159.0.8154.113', chromeMajor: 159, bundlesBound: false,
  });
  assert.deepEqual([...built.summary.arms], ['prepare', 'coldDeck', 'dualRun', 'pageErrorSweep', 'circuitDrill']);
  assert.deepEqual(Object.keys(built.drivers), SIX_DRIVERS);
  for (const name of SIX_DRIVERS) assert.equal(typeof built.drivers[name], 'function', name);

  const plan = buildM2FormalWindowRunPlan({
    dryRun: true,
    teamDir: path.join('D:', 'm427-not-created', 'team'),
    drivers: built.drivers,
  });
  assert.equal(plan.ok, true, JSON.stringify(plan.errors));
  assert.equal(plan.drivers.ready, true, JSON.stringify(plan.drivers));
  assert.deepEqual(plan.drivers.missing, []);
  assert.equal(plan.readiness.checks.driversReady, true);

  const runnerInput = buildM2FormalWindowRunnerInput({ ...makeInputConfig(), outcomeFacts: makeOutcomeFacts() });
  assertDeepFrozen(runnerInput);
  assert.equal(runnerInput.ok, true, JSON.stringify(runnerInput.errors));
  assert.deepEqual(Object.keys(runnerInput.runnerInput).sort(), ['drivers', 'windowOutcome']);
  assert.deepEqual(Object.keys(runnerInput.runnerInput.drivers), SIX_DRIVERS);
  assert.deepEqual(runnerInput.runnerInput.windowOutcome, {
    contextsOpenAtEnd: 0,
    openContextsAfterClose: 0,
    contextLeakMax: 0,
    contextTrackingValid: true,
    sampleCounts: { 'cold-deck': 16, 'cold-battle': 16, 'steady-deck': 32, 'steady-battle': 32 },
    loadSamples: [12.5, 14],
  });
  assert.equal(runnerInput.summary.outcome.complete, true);
  assert.deepEqual(runnerInput.summary.outcome.missing, []);
  assert.deepEqual(runnerInput.summary.outcome.present.slice().sort(), [
    'contextLeakMax', 'contextTrackingValid', 'contextsOpenAtEnd', 'loadSamples', 'openContextsAfterClose',
    'sampleCounts.cold-battle', 'sampleCounts.cold-deck', 'sampleCounts.steady-battle', 'sampleCounts.steady-deck',
  ]);
  assert.deepEqual(runnerInput.warnings, []);

  const mapped = toM2FormalRunnerOutcomeOptions(runnerInput.runnerInput.windowOutcome);
  const plan2 = buildM2FormalWindowRunPlan({ dryRun: true, drivers: runnerInput.runnerInput.drivers, ...mapped });
  assert.equal(plan2.ok, true, JSON.stringify(plan2.errors));
  assert.equal(plan2.drivers.ready, true);
});

test('m427 drivers-module: prepare accepts envFacts / manifest / environment object / provider; conflicting or non-compliant sources fail closed', () => {
  const manifest = makeEnvManifest();

  const fromManifest = buildM2FormalWindowDriverDeps({
    ...makeInputConfig(),
    prepare: { bundle: BUNDLE_INPUT, manifest },
  });
  assert.equal(fromManifest.ok, true, JSON.stringify(fromManifest.errors));
  assert.equal(fromManifest.summary.prepareManifestSource, 'manifest');
  assert.equal(fromManifest.deps.prepare.environment.fixture, SYNTHETIC_DISCLAIMER);

  const fromEnvironment = buildM2FormalWindowDriverDeps({
    ...makeInputConfig(),
    prepare: { bundle: BUNDLE_INPUT, environment: makeEnvFacts() },
  });
  assert.equal(fromEnvironment.ok, true, JSON.stringify(fromEnvironment.errors));
  assert.equal(fromEnvironment.summary.prepareManifestSource, 'environment');

  const provider = async () => manifest;
  const fromProvider = buildM2FormalWindowDriverDeps({
    ...makeInputConfig(),
    prepare: { bundle: BUNDLE_INPUT, environment: provider },
  });
  assert.equal(fromProvider.ok, true, JSON.stringify(fromProvider.errors));
  assert.equal(fromProvider.summary.prepareManifestSource, 'provider');
  assert.equal(fromProvider.deps.prepare.environment, provider, 'provider 函数必须原样转发给 M364（由其在锁外调用/校验）');

  for (const [label, prepare] of [
    ['manifest+envFacts', { bundle: BUNDLE_INPUT, manifest, envFacts: makeEnvFacts() }],
    ['envFacts+environment', { bundle: BUNDLE_INPUT, envFacts: makeEnvFacts(), environment: makeEnvFacts() }],
    ['manifest+environment', { bundle: BUNDLE_INPUT, manifest, environment: makeEnvFacts() }],
  ]) {
    const res = buildM2FormalWindowDriverDeps({ ...makeInputConfig(), prepare });
    assert.equal(res.ok, false, label);
    assert.equal(res.deps, null, label);
    assert.equal(res.drivers, null, label);
    assert.ok(res.errors.some((e) => e.code === 'conflicting-sources'), `${label}: ${JSON.stringify(res.errors)}`);
  }

  const linuxFacts = makeEnvFacts();
  linuxFacts.os = { platform: 'linux', arch: 'x64' };
  const badLinux = buildM2FormalWindowDriverDeps({
    ...makeInputConfig(),
    prepare: { bundle: BUNDLE_INPUT, envFacts: linuxFacts },
  });
  assert.equal(badLinux.ok, false);
  assert.ok(badLinux.errors.some((e) => e.path === 'prepare.envFacts.os.platform' && e.code === 'env-rule-mismatch'), JSON.stringify(badLinux.errors));

  const swiftshader = makeEnvFacts();
  swiftshader.gpu = { vendor: 'Google Inc.', renderer: 'WebKit WebGL', unmaskedRenderer: 'ANGLE (Google, SwiftShader) AMD D3D11' };
  const badGpu = buildM2FormalWindowDriverDeps({
    ...makeInputConfig(),
    prepare: { bundle: BUNDLE_INPUT, envFacts: swiftshader },
  });
  assert.equal(badGpu.ok, false);
  assert.ok(badGpu.errors.some((e) => e.path === 'prepare.envFacts.gpu' && e.code === 'env-rule-mismatch'));

  const badManifest = buildM2FormalWindowDriverDeps({
    ...makeInputConfig(),
    prepare: { bundle: BUNDLE_INPUT, manifest: { ...manifest, chrome: { version: '158.0.0.0' } } },
  });
  assert.equal(badManifest.ok, false);
  assert.ok(badManifest.errors.some((e) => e.path === 'prepare.manifest.chrome.version' && e.code === 'env-rule-mismatch'));

  const badEnvironment = buildM2FormalWindowDriverDeps({
    ...makeInputConfig(),
    prepare: { bundle: BUNDLE_INPUT, environment: { ...makeEnvFacts(), os: { platform: 'linux' } } },
  });
  assert.equal(badEnvironment.ok, false);
  assert.ok(badEnvironment.errors.some((e) => e.path === 'prepare.environment.os.platform' && e.code === 'env-rule-mismatch'));

  const badProviderValue = buildM2FormalWindowDriverDeps({
    ...makeInputConfig(),
    prepare: { bundle: BUNDLE_INPUT, environment: 42 },
  });
  assert.equal(badProviderValue.ok, false);
  assert.ok(badProviderValue.errors.some((e) => e.path === 'prepare.environment' && e.code === 'invalid-manifest'));

  // Pre-bound bundles flow through and are reflected in derived.bundlesBound.
  const withBundles = buildM2FormalWindowDriverDeps({
    ...makeInputConfig(),
    prepare: {
      bundle: BUNDLE_INPUT,
      envFacts: { ...makeEnvFacts(), bundles: { runtimeSha256: 'a'.repeat(64), compatSha256: 'b'.repeat(64) } },
      tierCounts: { slotPatch: 120, domFallback: 0 },
    },
  });
  assert.equal(withBundles.ok, true, JSON.stringify(withBundles.errors));
  assert.equal(withBundles.summary.environmentDerived.bundlesBound, true);
  assert.deepEqual(withBundles.deps.prepare.tierCounts, { slotPatch: 120, domFallback: 0 });
  assert.deepEqual(withBundles.deps.prepare.environment.bundles, { runtimeSha256: 'a'.repeat(64), compatSha256: 'b'.repeat(64) });
});

test('m427 drivers-module: missing sections/sources, threshold smuggling and outerMeta injection are rejected pre-lock', () => {
  const base = () => makeInputConfig();

  for (const key of ['prepare', 'coldDeck', 'dualRun', 'pageErrorSweep', 'circuitDrill']) {
    const input = base();
    delete input[key];
    const res = buildM2FormalWindowDriverDeps(input);
    assert.equal(res.ok, false, `missing ${key}`);
    assert.ok(res.errors.some((e) => e.path === key && e.code === 'missing-dependency'), `${key}: ${JSON.stringify(res.errors)}`);
  }

  const noBundle = buildM2FormalWindowDriverDeps({
    ...base(),
    prepare: { envFacts: makeEnvFacts() },
  });
  assert.equal(noBundle.ok, false);
  assert.ok(noBundle.errors.some((e) => e.path === 'prepare.bundle' && e.code === 'missing-dependency'));

  const badBundle = buildM2FormalWindowDriverDeps({
    ...base(),
    prepare: { bundle: 'not-an-object', envFacts: makeEnvFacts() },
  });
  assert.equal(badBundle.ok, false);
  assert.ok(badBundle.errors.some((e) => e.path === 'prepare.bundle' && e.code === 'invalid-type'));

  const noEnvSource = buildM2FormalWindowDriverDeps({
    ...base(),
    prepare: { bundle: BUNDLE_INPUT },
  });
  assert.equal(noEnvSource.ok, false);
  assert.ok(noEnvSource.errors.some((e) => e.path === 'prepare.environment' && e.code === 'missing-dependency'));

  const badEnvType = buildM2FormalWindowDriverDeps({
    ...base(),
    prepare: { bundle: BUNDLE_INPUT, envFacts: null },
  });
  assert.equal(badEnvType.ok, false);
  assert.ok(badEnvType.errors.some((e) => e.path === 'prepare.envFacts' && e.code === 'invalid-manifest'));

  const coldMissingFns = buildM2FormalWindowDriverDeps({
    ...base(),
    coldDeck: { newContext: async () => ({}) },
  });
  assert.equal(coldMissingFns.ok, false);
  assert.ok(coldMissingFns.errors.some((e) => e.path === 'coldDeck' && e.code === 'missing-dependency'));

  const tooFewPairs = buildM2FormalWindowDriverDeps({
    ...base(),
    coldDeck: { newContext: async () => ({}), measure: async () => ({}), pairs: COLD_DECK_MIN_PER_ARM - 1 },
  });
  assert.equal(tooFewPairs.ok, false);
  assert.ok(tooFewPairs.errors.some((e) => e.path === 'coldDeck.pairs' && e.code === 'invalid-option'));
  const enoughPairs = buildM2FormalWindowDriverDeps({
    ...base(),
    coldDeck: { newContext: async () => ({}), measure: async () => ({}), pairs: COLD_DECK_MIN_PER_ARM },
  });
  assert.equal(enoughPairs.ok, true, JSON.stringify(enoughPairs.errors));
  const badApprovals = buildM2FormalWindowDriverDeps({
    ...base(),
    coldDeck: { newContext: async () => ({}), measure: async () => ({}), approvals: 'yes' },
  });
  assert.equal(badApprovals.ok, false);
  assert.ok(badApprovals.errors.some((e) => e.path === 'coldDeck.approvals' && e.code === 'invalid-option'));

  for (const key of ['thresholds', 'thresholdsOverride', 'windowPolicy', 'policy', 'maxLoadPct', 'minSampleCounts', 'approvals', 'bundle', 'windowValid', 'exclusiveWindow', 'formalPass', 'overallPass', 'windowId', 'report', 'verdict']) {
    const res = buildM2FormalWindowDriverDeps({ ...base(), [key]: {} });
    assert.equal(res.ok, false, key);
    assert.ok(res.errors.some((e) => e.path === key && e.code === 'threshold-override-rejected'), `${key}: ${JSON.stringify(res.errors)}`);
  }
  for (const key of ['outerMeta', 'outerMetaPath']) {
    const res = buildM2FormalWindowDriverDeps({ ...base(), [key]: {} });
    assert.equal(res.ok, false, key);
    assert.ok(res.errors.some((e) => e.path === key && e.code === 'outermeta-injection-rejected'), `${key}: ${JSON.stringify(res.errors)}`);
  }
  const runnerInputOuterMeta = buildM2FormalWindowRunnerInput({ ...base(), outerMeta: {} });
  assert.equal(runnerInputOuterMeta.ok, false);
  assert.ok(runnerInputOuterMeta.errors.some((e) => e.path === 'outerMeta' && e.code === 'outermeta-injection-rejected'));

  for (const [label, key, section, pathLabel] of [
    ['coldDeck.thresholds', 'coldDeck', { ...base().coldDeck, thresholds: {} }, 'coldDeck.thresholds'],
    ['dualRun.windowPolicy', 'dualRun', { runner: async () => ({}), windowPolicy: {} }, 'dualRun.windowPolicy'],
    ['pageErrorSweep.windowValid', 'pageErrorSweep', { windowValid: true }, 'pageErrorSweep.windowValid'],
    ['circuitDrill.outerMeta', 'circuitDrill', { outerMeta: {} }, 'circuitDrill.outerMeta'],
  ]) {
    const input = { ...base(), [key]: section };
    const res = buildM2FormalWindowDriverDeps(input);
    assert.equal(res.ok, false, label);
    assert.ok(res.errors.some((e) => e.path === pathLabel && e.code === 'threshold-override-rejected'), `${label}: ${JSON.stringify(res.errors)}`);
  }

  const snakeSection = buildM2FormalWindowDriverDeps({ ...base(), coldDeck: { new_context: async () => ({}), measure: async () => ({}) } });
  assert.equal(snakeSection.ok, false);
  assert.ok(snakeSection.errors.some((e) => e.path === 'coldDeck.new_context' && e.code === 'invalid-option'));
  const unknownTop = buildM2FormalWindowDriverDeps({ ...base(), surprise: 1 });
  assert.equal(unknownTop.ok, false);
  assert.ok(unknownTop.errors.some((e) => e.path === 'surprise' && e.code === 'unexpected-field'));
  const unknownSection = buildM2FormalWindowDriverDeps({ ...base(), circuitDrill: { surprise: true } });
  assert.equal(unknownSection.ok, false);
  assert.ok(unknownSection.errors.some((e) => e.path === 'circuitDrill.surprise' && e.code === 'unexpected-field'));

  const withOptions = buildM2FormalWindowDriverDeps(base(), { thresholds: {} });
  assert.equal(withOptions.ok, false);
  assert.ok(withOptions.errors.some((e) => e.path === 'options.thresholds' && e.code === 'unexpected-option'));
  for (const badOptions of [null, [], 'x']) {
    const res = buildM2FormalWindowDriverDeps(base(), badOptions);
    assert.equal(res.ok, false);
    assert.ok(res.errors.some((e) => e.path === 'options' && e.code === 'invalid-option'));
  }
  for (const badInput of [null, undefined, [], 42, 'x']) {
    const res = buildM2FormalWindowDriverDeps(badInput);
    assert.equal(res.ok, false);
    assert.ok(res.errors.some((e) => e.path === '$' && e.code === 'invalid-input'));
  }
});

test('m427 drivers-module: hostile inputs never throw (getters/cycles/proxy) and fail closed', () => {
  const getterInput = makeInputConfig();
  Object.defineProperty(getterInput, 'prepare', { enumerable: true, get() { throw new Error('hostile prepare getter'); } });
  const getterRes = buildM2FormalWindowDriverDeps(getterInput);
  assert.equal(getterRes.ok, false);
  assert.ok(getterRes.errors.some((e) => e.path === 'prepare' && e.code === 'unreadable-field'));

  const nestedGetter = makeInputConfig();
  Object.defineProperty(nestedGetter.prepare, 'bundle', { enumerable: true, get() { throw new Error('hostile bundle getter'); } });
  const nestedRes = buildM2FormalWindowDriverDeps(nestedGetter);
  assert.equal(nestedRes.ok, false);
  assert.ok(nestedRes.errors.some((e) => e.path === 'prepare.bundle' && e.code === 'unreadable-field'));

  const cyclic = makeInputConfig();
  const loop = {};
  loop.self = loop;
  cyclic.circuitDrill = { drillOptions: loop };
  const cyclicRes = buildM2FormalWindowDriverDeps(cyclic);
  assert.equal(cyclicRes.ok, false);
  assert.ok(cyclicRes.errors.some((e) => e.code === 'cyclic-input'), JSON.stringify(cyclicRes.errors));

  const proxyInput = new Proxy({}, {
    ownKeys() { throw new Error('ownKeys trap'); },
    getOwnPropertyDescriptor() { throw new Error('gopd trap'); },
  });
  const proxyRes = buildM2FormalWindowDriverDeps(proxyInput);
  assert.equal(proxyRes.ok, false);
  assert.ok(proxyRes.errors.length >= 1);
  assertDeepFrozen(proxyRes);

  const symbolSection = makeInputConfig();
  symbolSection.circuitDrill = { [Symbol('x')]: 1 };
  const symbolRes = buildM2FormalWindowDriverDeps(symbolSection);
  assert.equal(symbolRes.ok, false);
  assert.ok(symbolRes.errors.some((e) => e.path === 'circuitDrill' && e.code === 'invalid-option'));

  for (const bad of [null, [], 42, 'x']) {
    const res = buildM2FormalWindowRunnerInput(bad);
    assert.equal(res.ok, false);
    assert.ok(res.errors.some((e) => e.path === '$' && e.code === 'invalid-input'));
  }
});

test('m427 drivers-module: runnerInput aggregates outcomeFacts fail-closed (missing kept absent; invalid rejected)', () => {
  const missing = buildM2FormalWindowRunnerInput({ ...makeInputConfig(), outcomeFacts: {} });
  assert.equal(missing.ok, true, JSON.stringify(missing.errors));
  assert.deepEqual(missing.runnerInput.windowOutcome, {});
  assert.equal(missing.summary.outcome.complete, false);
  assert.deepEqual([...missing.summary.outcome.missing], [
    'contextsOpenAtEnd', 'openContextsAfterClose', 'contextLeakMax', 'contextTrackingValid',
    'sampleCounts.cold-deck', 'sampleCounts.cold-battle', 'sampleCounts.steady-deck', 'sampleCounts.steady-battle',
  ]);
  assert.equal(missing.warnings.length, 1);
  assert.match(missing.warnings[0], /缺少字段/);

  const partial = buildM2FormalWindowRunnerInput({ ...makeInputConfig(), outcomeFacts: { contextsOpenAtEnd: 0 } });
  assert.equal(partial.ok, true);
  assert.deepEqual(partial.runnerInput.windowOutcome, { contextsOpenAtEnd: 0 });
  assert.ok(partial.summary.outcome.missing.includes('contextTrackingValid'));

  const derivedBlocks = buildM2FormalWindowRunnerInput({
    ...makeInputConfig(),
    outcomeFacts: {
      contextsOpenAtEnd: 0,
      openContextsAfterClose: 0,
      contextTrackingValid: true,
      sampleBlocks: {
        'cold-deck': new Array(16).fill(0),
        'cold-battle': new Array(8).fill(0),
        'steady-deck': new Array(32).fill(0),
        'steady-battle': new Array(32).fill(0),
      },
    },
  });
  assert.equal(derivedBlocks.ok, true, JSON.stringify(derivedBlocks.errors));
  assert.equal(derivedBlocks.summary.outcome.complete, true);
  assert.deepEqual(derivedBlocks.runnerInput.windowOutcome.sampleCounts, {
    'cold-deck': 16, 'cold-battle': 8, 'steady-deck': 32, 'steady-battle': 32,
  });

  for (const [label, outcomeFacts, expectedPath] of [
    ['negative exitCode', { exitCode: -1 }, 'outcomeFacts.exitCode'],
    ['string count', { contextsOpenAtEnd: '0' }, 'outcomeFacts.contextsOpenAtEnd'],
    ['negative sample', { sampleCounts: { 'cold-deck': -1 } }, 'outcomeFacts.sampleCounts.cold-deck'],
    ['forbidden key', { thresholds: {} }, 'outcomeFacts.thresholds'],
    ['unknown key', { surprise: 1 }, 'outcomeFacts.surprise'],
    ['bad load sample', { loadSamples: [200] }, 'outcomeFacts.loadSamples'],
  ]) {
    const res = buildM2FormalWindowRunnerInput({ ...makeInputConfig(), outcomeFacts });
    assert.equal(res.ok, false, label);
    assert.equal(res.runnerInput, null, label);
    assert.ok(res.errors.some((e) => e.path === expectedPath), `${label}: ${JSON.stringify(res.errors)}`);
  }

  const getterOutcome = {};
  Object.defineProperty(getterOutcome, 'contextsOpenAtEnd', { enumerable: true, get() { throw new Error('hostile'); } });
  const getterRes = buildM2FormalWindowRunnerInput({ ...makeInputConfig(), outcomeFacts: getterOutcome });
  assert.equal(getterRes.ok, false);
  assert.ok(getterRes.errors.some((e) => e.path === 'outcomeFacts.contextsOpenAtEnd' && e.code === 'unreadable-field'));

  // input-level forbidden/unknown keys are rejected before deps building.
  const forbiddenTop = buildM2FormalWindowRunnerInput({ ...makeInputConfig(), thresholds: {}, outcomeFacts: makeOutcomeFacts() });
  assert.equal(forbiddenTop.ok, false);
  assert.ok(forbiddenTop.errors.some((e) => e.path === 'thresholds' && e.code === 'threshold-override-rejected'));
  const unknownTop = buildM2FormalWindowRunnerInput({ ...makeInputConfig(), surprise: true });
  assert.equal(unknownTop.ok, false);
  assert.ok(unknownTop.errors.some((e) => e.path === 'surprise' && e.code === 'unexpected-field'));
});
