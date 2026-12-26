// M421 tests: seven-arm drivers-module binding (delegates M373/M379; no
// threshold inlining; pure Node, temp dirs only, no browser/lock).

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  M1_FORMAL_WINDOW_DRIVER_TOP_LEVEL_KEYS,
  M1_FORMAL_WINDOW_DRIVERS_MODULE,
  M1_FORMAL_WINDOW_DRIVERS_MODULE_KIND,
  M1_FORMAL_WINDOW_DRIVERS_MODULE_SCHEMA_VERSION,
  M1_FORMAL_WINDOW_DRIVERS_MODULE_TOOL,
  M1_FORMAL_WINDOW_RUNNER_INPUT_ENV,
  buildM1FormalWindowDriverDeps,
  buildM1FormalWindowRunnerInput,
  loadM1FormalWindowRunnerInputFromFile,
  runnerInput,
} from '../../tools/m1/formal-window-drivers-module.mjs';
import { createM1FormalWindowDrivers } from '../../tools/m1/formal-window-drivers.mjs';
import { buildM1FormalWindowRunPlan } from '../../tools/m1/formal-window-run.mjs';
import {
  FIXED_GENERATED_AT,
  assertDeepFrozen,
  cloneJson,
  makeEnvFacts,
  makeEnvManifest,
  makeOutcomeFacts,
  makeRunnerDeps,
  makeTempTeam,
} from './m421-helpers.mjs';

const AUDIT_DIR = fileURLToPath(new URL('../..', import.meta.url));
const MODULE_PATH = path.join(AUDIT_DIR, 'tools', 'm1', 'formal-window-drivers-module.mjs');

test('m421 drivers-module: delegates M373/M379/env-builder/outcome, no threshold inlining, LF-only', () => {
  const source = fs.readFileSync(MODULE_PATH, 'utf8');
  assert.equal(source.includes('\r'), false, 'must be LF-only');
  assert.ok(source.includes("from './formal-window-drivers.mjs'"), '必须委托 M373 驱动工厂');
  assert.ok(source.includes('createM1FormalWindowDrivers('), '必须用 M373 校验/装配 deps');
  assert.ok(source.includes("from './official-golden-metrics-run.mjs'"), '必须委托 M379 official-golden 指标 runner');
  assert.ok(source.includes('runOfficialGoldenMetrics'), '必须引用/调用既有 runOfficialGoldenMetrics');
  assert.ok(source.includes('includeArm: true'), '必须强制 includeArm:true 产出 M335 official-golden arm');
  assert.ok(source.includes('runImpl('), '必须通过委托调用 M379 runner');
  assert.ok(source.includes("from './formal-env-manifest-builder.mjs'"), '必须委托 M421 环境清单 builder');
  assert.ok(source.includes('buildM1FormalEnvManifest('), '必须调用环境清单 builder');
  assert.ok(source.includes("from './formal-window-outcome.mjs'"), '必须委托 M421 windowOutcome 聚合器');
  assert.ok(source.includes('aggregateM1FormalWindowOutcome('), '必须调用 windowOutcome 聚合器');
  assert.equal(/\bfrom\s+['"]node:child_process['"]/.test(source), false, '不得导入 child_process');
  assert.equal(/\bplaywright\b|\bpuppeteer\b|\.launch\s*\(/.test(source), false, '不得启动浏览器');
  assert.equal(/\bM1_THRESHOLDS\b/.test(source), false, '不得引用/内联硬门阈值');
  assert.equal(/\bGOLDEN_THRESHOLDS\b|\bpaintMax\b|\bblobMax\b|\binkMax\b|\binkMassMax\b/.test(source), false, '不得内联像素/墨迹阈值');
  assert.equal(/\bcoldMountFrameMs\b|\bslotJsMs\s*[:=]\s*0\.05\b/.test(source), false, '不得内联硬门阈值数字');
  assert.equal(/\bopenSync\b|\bmkdirSync\b|\bwriteFileSync\b|\bunlinkSync\b|\brmSync\b/.test(source), false, '除 runnerInput 配置读取外不得写盘（模块本身无写盘）');
  assert.ok(source.includes("from 'node:fs'") && source.includes('readFileSync'), '仅配置加载允许只读 fs');

  assert.equal(M1_FORMAL_WINDOW_DRIVERS_MODULE_SCHEMA_VERSION, 'audit-m1-formal-window-drivers-module/1');
  assert.equal(M1_FORMAL_WINDOW_DRIVERS_MODULE_KIND, 'audit-m1-formal-window-drivers-module');
  assert.equal(M1_FORMAL_WINDOW_DRIVERS_MODULE_TOOL, 'audit-m1-formal-window-drivers-module');
  assert.equal(M1_FORMAL_WINDOW_RUNNER_INPUT_ENV, 'M1_FORMAL_WINDOW_RUNNER_INPUT');
  assert.deepEqual([...M1_FORMAL_WINDOW_DRIVER_TOP_LEVEL_KEYS], [
    'prepare', 'mountir', 'coldMount', 'hudL1', 'box', 'vsChrome', 'irVsOld', 'glDraw', 'scroll',
  ]);
  assert.deepEqual([...M1_FORMAL_WINDOW_DRIVERS_MODULE.runnerInputKeys], ['driverDeps', 'drivers', 'windowOutcome']);
  assert.ok(M1_FORMAL_WINDOW_DRIVERS_MODULE.forbiddenKeys.includes('thresholds'));
  assert.ok(Object.isFrozen(M1_FORMAL_WINDOW_DRIVERS_MODULE));
  assert.equal(typeof runnerInput, 'function');
});

test('m421 drivers-module: builds M373 driverDeps + runnerInput from captured artifacts and reaches M388 dry-run plan ready', async () => {
  const manifest = makeEnvManifest();
  const depsInput = makeRunnerDeps(manifest);
  const snapshot = cloneJson(depsInput);

  const built = buildM1FormalWindowDriverDeps(depsInput);
  assert.equal(built.ok, true, JSON.stringify(built.errors));
  assertDeepFrozen(built);
  assert.deepEqual(depsInput, snapshot, '不得修改调用方输入');
  assert.equal(built.summary.prepareManifestSource, 'manifest');
  assert.equal(built.summary.delegatedOfficialGoldenRun, false);
  assert.deepEqual([...built.summary.arms].sort(), [
    'box', 'coldMount', 'glDraw', 'hudL1', 'irVsOld', 'prepare', 'scroll', 'vsChrome',
  ]);
  const drivers = createM1FormalWindowDrivers(built.deps);
  assert.equal(typeof drivers.prepareWindow, 'function');
  assert.equal(typeof drivers.runScrollArm, 'function');

  const outcomeFacts = makeOutcomeFacts();
  const runnerBuilt = buildM1FormalWindowRunnerInput({ ...depsInput, outcomeFacts });
  assert.equal(runnerBuilt.ok, true, JSON.stringify(runnerBuilt.errors));
  assertDeepFrozen(runnerBuilt);
  assert.deepEqual(Object.keys(runnerBuilt.runnerInput).sort(), ['driverDeps', 'windowOutcome']);
  assert.equal(runnerBuilt.summary.outcome.complete, true);
  assert.deepEqual(runnerBuilt.runnerInput.windowOutcome.sampleCounts, outcomeFacts.sampleCounts);

  const plan = buildM1FormalWindowRunPlan({
    teamDir: path.join(os.tmpdir(), 'm421-plan-team'),
    driverDeps: runnerBuilt.runnerInput.driverDeps,
    windowOutcome: runnerBuilt.runnerInput.windowOutcome,
    lock: { probeChrome: async () => 0, probeBaseline: 100 },
    generatedAt: FIXED_GENERATED_AT,
  });
  assert.equal(plan.ok, true, JSON.stringify(plan.errors));
  assert.equal(plan.ready, true, JSON.stringify(plan.missing));
  assert.equal(plan.drivers.source, 'driverDeps');
  assert.equal(plan.windowOutcome.provided, true);
  assert.equal(plan.windowOutcome.kind, 'object');
  assert.equal(plan.missing.drivers.length, 0);
  assert.equal(plan.missing.lock.length, 0);
});

test('m421 drivers-module: prepare can build manifest from envFacts; non-compliant/manifest conflicts fail closed', () => {
  const depsInput = makeRunnerDeps();
  const withFacts = {
    ...cloneJson(depsInput),
    prepare: {
      envFacts: makeEnvFacts(),
      environment: cloneJson(depsInput.prepare.environment),
      evidenceLayers: cloneJson(depsInput.prepare.evidenceLayers),
      disclosure: cloneJson(depsInput.prepare.disclosure),
    },
  };
  const built = buildM1FormalWindowDriverDeps(withFacts);
  assert.equal(built.ok, true, JSON.stringify(built.errors));
  assert.equal(built.summary.prepareManifestSource, 'envFacts');
  assert.equal(built.deps.prepare.manifest.chrome.version, '159.0.8154.113');
  assert.equal('envFacts' in built.deps.prepare, false, 'envFacts 不得透传给 M373');

  const badFacts = makeEnvFacts();
  badFacts.os = { platform: 'linux', arch: 'x64' };
  const badEnv = buildM1FormalWindowDriverDeps({
    ...cloneJson(depsInput),
    prepare: { ...withFacts.prepare, envFacts: badFacts },
  });
  assert.equal(badEnv.ok, false);
  assert.equal(badEnv.deps, null);
  assert.ok(badEnv.errors.some((e) => e.path.startsWith('prepare.envFacts') && e.code === 'env-mismatch'), JSON.stringify(badEnv.errors));

  const bothSources = buildM1FormalWindowDriverDeps({
    ...cloneJson(depsInput),
    prepare: { ...depsInput.prepare, envFacts: makeEnvFacts() },
  });
  assert.equal(bothSources.ok, false);
  assert.ok(bothSources.errors.some((e) => e.code === 'conflicting-sources'));

  const missingManifest = buildM1FormalWindowDriverDeps({
    ...cloneJson(depsInput),
    prepare: { environment: cloneJson(depsInput.prepare.environment) },
  });
  assert.equal(missingManifest.ok, false);
  assert.ok(missingManifest.errors.some((e) => e.code === 'missing-dependency' && e.path === 'prepare.manifest'));

  const invalidManifest = cloneJson(depsInput);
  invalidManifest.prepare.manifest.gpu.unmaskedRenderer = 'ANGLE (Google, Vulkan 1.3.0 SwiftShader)';
  const badManifest = buildM1FormalWindowDriverDeps(invalidManifest);
  assert.equal(badManifest.ok, false);
  assert.ok(badManifest.errors.some((e) => e.path.startsWith('prepare.manifest') && e.code === 'env-mismatch'), JSON.stringify(badManifest.errors));

  const providerInput = cloneJson(depsInput);
  providerInput.prepare.manifest = async () => makeEnvManifest();
  const providerBuilt = buildM1FormalWindowDriverDeps(providerInput);
  assert.equal(providerBuilt.ok, true, JSON.stringify(providerBuilt.errors));
  assert.equal(providerBuilt.summary.prepareManifestSource, 'provider');
});

test('m421 drivers-module: missing arm sources and threshold/outerMeta smuggling are rejected pre-lock', () => {
  const base = () => makeRunnerDeps();
  const missingCases = [
    ['box', (d) => { delete d.box; }, 'box'],
    ['irVsOld', (d) => { delete d.irVsOld; }, 'irVsOld'],
    ['vsChrome', (d) => { delete d.vsChrome; }, 'vsChrome'],
    ['empty box section', (d) => { d.box = {}; }, 'box'],
    ['no mountir/no coldMount', (d) => { delete d.coldMount; }, 'coldMount'],
    ['no mountir/no scroll', (d) => { delete d.scroll; }, 'scroll'],
  ];
  for (const [label, mutate, expectPath] of missingCases) {
    const input = base();
    mutate(input);
    const res = buildM1FormalWindowDriverDeps(input);
    assert.equal(res.ok, false, label);
    assert.equal(res.deps, null, label);
    assert.ok(res.errors.some((e) => e.path === expectPath || e.path.startsWith(`${expectPath}.`)), `${label}: ${JSON.stringify(res.errors)}`);
  }

  const withMountir = base();
  delete withMountir.coldMount;
  delete withMountir.hudL1;
  delete withMountir.glDraw;
  delete withMountir.scroll;
  withMountir.mountir = { results: { browserVersion: '159.0.8154.113', dprEvidence: {}, hudBurst: {} } };
  const mountirRes = buildM1FormalWindowDriverDeps(withMountir);
  assert.equal(mountirRes.ok, true, JSON.stringify(mountirRes.errors));
  assert.ok(mountirRes.summary.arms.includes('mountir'));

  for (const key of ['thresholds', 'windowPolicy', 'outerMeta', 'outerMetaPath', 'maxLoadPct', 'windowValid']) {
    const input = base();
    input[key] = { override: true };
    const res = buildM1FormalWindowDriverDeps(input);
    assert.equal(res.ok, false, key);
    assert.ok(res.errors.some((e) => e.path === key), `${key}: ${JSON.stringify(res.errors)}`);
  }

  const unknown = base();
  unknown.extraArm = {};
  const unknownRes = buildM1FormalWindowDriverDeps(unknown);
  assert.equal(unknownRes.ok, false);
  assert.ok(unknownRes.errors.some((e) => e.code === 'unexpected-field' && e.path === 'extraArm'));

  const badSection = base();
  badSection.box = { arm: base().box.arm, extra: true };
  const badSectionRes = buildM1FormalWindowDriverDeps(badSection);
  assert.equal(badSectionRes.ok, false);
  assert.ok(badSectionRes.errors.some((e) => e.path === 'box.extra' && e.code === 'unexpected-field'));

  const thresholdArm = base();
  thresholdArm.box.thresholds = { maxBoxDelta: 999 };
  const thresholdRes = buildM1FormalWindowDriverDeps(thresholdArm);
  assert.equal(thresholdRes.ok, false);
  assert.ok(thresholdRes.errors.some((e) => e.code === 'threshold-override-rejected'));
});

test('m421 drivers-module: per-section conflicting sources fail closed pre-lock (P2-1), M379 not called on officialGoldenRun conflict', () => {
  const base = () => makeRunnerDeps();
  const sectionConflicts = [
    ['coldMount', (d) => { d.coldMount.runner = async () => cloneJson(d.coldMount.section); }],
    ['hudL1', (d) => { d.hudL1.runner = async () => cloneJson(d.hudL1.section); }],
    ['glDraw', (d) => { d.glDraw.runner = async () => cloneJson(d.glDraw.section); }],
    ['scroll', (d) => { d.scroll.runner = async () => cloneJson(d.scroll.section); }],
    ['box', (d) => { d.box.runner = async () => cloneJson(d.box.arm); }],
    ['irVsOld', (d) => { d.irVsOld.runner = async () => cloneJson(d.irVsOld.arm); }],
    ['mountir', (d) => { d.mountir = { results: { browserVersion: '159.0.8154.113' }, runner: async () => ({}) }; }],
  ];
  for (const [section, mutate] of sectionConflicts) {
    const input = base();
    mutate(input);
    const res = buildM1FormalWindowDriverDeps(input);
    assert.equal(res.ok, false, section);
    assert.equal(res.deps, null, section);
    assert.ok(
      res.errors.some((e) => e.code === 'conflicting-sources' && e.path === section),
      `${section}: ${JSON.stringify(res.errors)}`,
    );
    // runnerInput path must fail pre-lock too (before any M388 plan/lock).
    const viaInput = buildM1FormalWindowRunnerInput(input);
    assert.equal(viaInput.ok, false, section);
    assert.equal(viaInput.runnerInput, null, section);
  }

  // vsChrome non-officialGoldenRun pairs must conflict pre-lock (M373 would
  // otherwise reject only after the lock, inside runVsChromeArm).
  const corpus = {
    manifest: { schemaVersion: 'audit-m1-official-golden-corpus/1' },
    environment: cloneJson(base().prepare.manifest),
    entries: [{ evidence: {}, goldenImage: 'g.png', candidateImage: 'c.png' }],
    pixelmatch: () => 0,
  };
  const vsPairs = [
    ['arm+officialGolden', (d) => { d.vsChrome.arm = cloneJson(d.vsChrome.officialGolden); }],
    ['arm+officialGoldenCorpus', (d) => { d.vsChrome.arm = {}; d.vsChrome.officialGoldenCorpus = cloneJson(corpus); }],
    ['officialGolden+officialGoldenCorpus', (d) => { d.vsChrome.officialGoldenCorpus = cloneJson(corpus); }],
    ['runner+officialGolden', (d) => { d.vsChrome.runner = async () => cloneJson(d.vsChrome.officialGolden); }],
    ['runner+officialGoldenCorpus', (d) => { d.vsChrome = { runner: async () => ({}), officialGoldenCorpus: cloneJson(corpus) }; }],
  ];
  for (const [label, mutate] of vsPairs) {
    const input = base();
    mutate(input);
    const res = buildM1FormalWindowDriverDeps(input);
    assert.equal(res.ok, false, label);
    assert.equal(res.deps, null, label);
    assert.ok(
      res.errors.some((e) => e.code === 'conflicting-sources' && e.path === 'vsChrome'),
      `${label}: ${JSON.stringify(res.errors)}`,
    );
  }

  // officialGoldenRun conflicting with another vsChrome source must reject
  // WITHOUT invoking the injected M379 runner.
  const goldenRun = {
    corpusDir: 'C:/fake/official-golden-corpus',
    candidates: [{ scene: 'battle', dpr: 1, path: 'C:/fake/b1.png' }],
    pixelmatch: () => 0,
  };
  for (const other of ['arm', 'officialGoldenCorpus']) {
    let metricsCalls = 0;
    const input = base();
    input.vsChrome = { officialGoldenRun: cloneJson(goldenRun) };
    // cloneJson drops functions; re-inject the pixelmatch function.
    input.vsChrome.officialGoldenRun.pixelmatch = () => 0;
    if (other === 'arm') input.vsChrome.arm = cloneJson(base().vsChrome.officialGolden);
    else input.vsChrome.officialGoldenCorpus = cloneJson(corpus);
    const res = buildM1FormalWindowDriverDeps(input, {
      runOfficialGoldenMetrics: () => { metricsCalls += 1; return { arm: {} }; },
    });
    assert.equal(res.ok, false, other);
    assert.equal(metricsCalls, 0, `officialGoldenRun+${other} 不得调用 M379 runner`);
    assert.ok(res.errors.some((e) => e.code === 'conflicting-sources'), JSON.stringify(res.errors));
  }
});

test('m421 drivers-module: vsChrome.officialGoldenRun delegates to M379 runOfficialGoldenMetrics (includeArm=true) and propagates failures', () => {
  const base = makeRunnerDeps();
  const fakeArm = { goldenKind: 'official-golden', goldenProvenance: 'official-chrome', marker: 'delegated-arm' };
  const calls = [];
  const input = {
    ...cloneJson(base),
    vsChrome: {
      officialGoldenRun: {
        corpusDir: 'C:/fake/official-golden-corpus',
        candidates: [{ scene: 'battle', dpr: 1, path: 'C:/fake/b1.png' }],
        pixelmatch: () => 0,
        generatedAt: FIXED_GENERATED_AT,
      },
    },
  };
  const res = buildM1FormalWindowDriverDeps(input, {
    runOfficialGoldenMetrics: (options) => {
      calls.push(options);
      return { schemaVersion: 'audit-m1-official-golden-metrics-run/1', pass: true, arm: fakeArm };
    },
  });
  assert.equal(res.ok, true, JSON.stringify(res.errors));
  assert.equal(res.summary.delegatedOfficialGoldenRun, true);
  assert.deepEqual(res.deps.vsChrome, { arm: fakeArm });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].includeArm, true);
  assert.equal(calls[0].corpusDir, 'C:/fake/official-golden-corpus');
  assert.equal(typeof calls[0].pixelmatch, 'function');
  assert.equal(calls[0].candidates[0].scene, 'battle');

  // Missing arm in M379 result fails closed.
  const noArm = buildM1FormalWindowDriverDeps(input, {
    runOfficialGoldenMetrics: () => ({ schemaVersion: 'x', pass: false, arm: null }),
  });
  assert.equal(noArm.ok, false);
  assert.ok(noArm.errors.some((e) => e.code === 'official-golden-arm-missing'));

  // M379 failure fails closed.
  const threw = buildM1FormalWindowDriverDeps(input, {
    runOfficialGoldenMetrics: () => { throw new Error('corpus verify failed'); },
  });
  assert.equal(threw.ok, false);
  assert.ok(threw.errors.some((e) => e.code === 'official-golden-run-failed'));

  // Missing injected pixelmatch rejects before invoking M379.
  let called = 0;
  const inInput = {
    ...cloneJson(base),
    vsChrome: { officialGoldenRun: { corpusDir: 'C:/fake' } },
  };
  const noPixelRes = buildM1FormalWindowDriverDeps(inInput, {
    runOfficialGoldenMetrics: () => { called += 1; return { arm: fakeArm }; },
  });
  assert.equal(noPixelRes.ok, false);
  assert.equal(called, 0);
  assert.ok(noPixelRes.errors.some((e) => e.path === 'vsChrome.officialGoldenRun.pixelmatch'));

  // Unknown key / mixed with arm / non-plain config rejected.
  const extraKey = cloneJson(input);
  extraKey.vsChrome.officialGoldenRun.thresholds = {};
  const extraKeyRes = buildM1FormalWindowDriverDeps(extraKey, { runOfficialGoldenMetrics: () => ({ arm: fakeArm }) });
  assert.equal(extraKeyRes.ok, false);
  assert.ok(extraKeyRes.errors.some((e) => e.path === 'vsChrome.officialGoldenRun.thresholds'));

  const mixed = cloneJson(input);
  mixed.vsChrome.arm = cloneJson(base.vsChrome.officialGolden);
  const mixedRes = buildM1FormalWindowDriverDeps(mixed, { runOfficialGoldenMetrics: () => ({ arm: fakeArm }) });
  assert.equal(mixedRes.ok, false);
  assert.ok(mixedRes.errors.some((e) => e.code === 'conflicting-sources'));

  const nonPlain = cloneJson({ ...base, vsChrome: { officialGoldenRun: 'corpus' } });
  const nonPlainRes = buildM1FormalWindowDriverDeps(nonPlain);
  assert.equal(nonPlainRes.ok, false);
  assert.ok(nonPlainRes.errors.some((e) => e.path === 'vsChrome.officialGoldenRun' && e.code === 'invalid-type'));

  const badOptions = buildM1FormalWindowDriverDeps(base, { thresholds: {} });
  assert.equal(badOptions.ok, false);
  assert.ok(badOptions.errors.some((e) => e.code === 'unexpected-option'));
});

test('m421 drivers-module: runnerInput builder aggregates outcomeFacts fail-closed (missing kept absent; invalid rejected)', () => {
  const base = makeRunnerDeps();
  const partial = buildM1FormalWindowRunnerInput({ ...base, outcomeFacts: { exitCode: 0, pageErrorsTotal: 0 } });
  assert.equal(partial.ok, true, JSON.stringify(partial.errors));
  assert.deepEqual(partial.runnerInput.windowOutcome, { exitCode: 0, pageErrorsTotal: 0 });
  assert.equal(partial.summary.outcome.complete, false);
  assert.ok(partial.summary.outcome.missing.includes('functionalPass'));
  assert.equal('functionalPass' in partial.runnerInput.windowOutcome, false);
  assert.equal('sampleCounts' in partial.runnerInput.windowOutcome, false);

  const invalid = buildM1FormalWindowRunnerInput({ ...base, outcomeFacts: { exitCode: -1 } });
  assert.equal(invalid.ok, false);
  assert.equal(invalid.runnerInput, null);
  assert.ok(invalid.errors.some((e) => e.path === 'outcomeFacts.exitCode'), JSON.stringify(invalid.errors));

  const forbidden = buildM1FormalWindowRunnerInput({ ...base, thresholds: { coldMountFrameMs: 999 } });
  assert.equal(forbidden.ok, false);
  assert.ok(forbidden.errors.some((e) => e.path === 'thresholds'));

  const unknown = buildM1FormalWindowRunnerInput({ ...base, extra: 1 });
  assert.equal(unknown.ok, false);
  assert.ok(unknown.errors.some((e) => e.code === 'unexpected-field'));

  const noOutcome = buildM1FormalWindowRunnerInput(base);
  assert.equal(noOutcome.ok, true);
  assert.deepEqual(Object.keys(noOutcome.runnerInput), ['driverDeps']);
});

test('m421 drivers-module: config file loader + runnerInput env loader (temp dirs only, explicit env required)', async (t) => {
  const team = makeTempTeam(t, 'm421-drivers-config-');
  const configPath = path.join(team.root, 'runner-input.json');
  const config = { ...makeRunnerDeps(), outcomeFacts: makeOutcomeFacts() };
  fs.writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`, 'utf8');

  const loaded = await loadM1FormalWindowRunnerInputFromFile(configPath);
  assert.equal(loaded.ok, true, JSON.stringify(loaded.errors));
  assertDeepFrozen(loaded);
  assert.deepEqual(Object.keys(loaded.runnerInput).sort(), ['driverDeps', 'windowOutcome']);
  assert.equal(loaded.runnerInput.windowOutcome.browserRootPid, 4321);

  const relativeLoaded = await loadM1FormalWindowRunnerInputFromFile(configPath, {
    buildOptions: {},
  });
  assert.equal(relativeLoaded.ok, true);

  const badFile = path.join(team.root, 'bad.json');
  fs.writeFileSync(badFile, '{not json', 'utf8');
  const badLoaded = await loadM1FormalWindowRunnerInputFromFile(badFile);
  assert.equal(badLoaded.ok, false);
  assert.ok(badLoaded.errors.some((e) => e.code === 'config-parse-failed'));

  const missingFile = await loadM1FormalWindowRunnerInputFromFile(path.join(team.root, 'missing.json'));
  assert.equal(missingFile.ok, false);
  assert.ok(missingFile.errors.some((e) => e.code === 'config-read-failed'));

  const emptyPath = await loadM1FormalWindowRunnerInputFromFile('');
  assert.equal(emptyPath.ok, false);

  const previous = process.env[M1_FORMAL_WINDOW_RUNNER_INPUT_ENV];
  try {
    delete process.env[M1_FORMAL_WINDOW_RUNNER_INPUT_ENV];
    await assert.rejects(() => runnerInput(), /M1_FORMAL_WINDOW_RUNNER_INPUT/);

    process.env[M1_FORMAL_WINDOW_RUNNER_INPUT_ENV] = configPath;
    const fromEnv = await runnerInput();
    assert.deepEqual(Object.keys(fromEnv).sort(), ['driverDeps', 'windowOutcome']);

    const badConfigPath = path.join(team.root, 'bad-input.json');
    fs.writeFileSync(badConfigPath, JSON.stringify({ ...makeRunnerDeps(), box: undefined }), 'utf8');
    // box omitted -> missing arm source -> runnerInput() throws fail-closed.
    const broken = makeRunnerDeps();
    delete broken.box;
    fs.writeFileSync(badConfigPath, JSON.stringify(broken), 'utf8');
    process.env[M1_FORMAL_WINDOW_RUNNER_INPUT_ENV] = badConfigPath;
    await assert.rejects(() => runnerInput(), /runner input 构建失败/);
  } finally {
    if (previous === undefined) delete process.env[M1_FORMAL_WINDOW_RUNNER_INPUT_ENV];
    else process.env[M1_FORMAL_WINDOW_RUNNER_INPUT_ENV] = previous;
  }
});
