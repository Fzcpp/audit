// M427 tests: in-process M2 formal window launcher (fake deps + real
// M387/M378/M360 chain in temp team dirs; no browser, no real lock, no
// reports writes, no nested wrapper).

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  M2_FORMAL_WINDOW_LAUNCH,
  M2_FORMAL_WINDOW_LAUNCH_DEFAULTS,
  M2_FORMAL_WINDOW_LAUNCH_EXIT_CODES,
  M2_FORMAL_WINDOW_LAUNCH_KIND,
  M2_FORMAL_WINDOW_LAUNCH_SCHEMA_VERSION,
  M2_FORMAL_WINDOW_LAUNCH_TOOL,
  buildM2FormalWindowLaunchPlan,
  runM2FormalWindowLaunch,
} from '../../tools/m2/formal-window-launch.mjs';
import {
  M2_WINDOW_DRIVER_NAMES,
  M2_WINDOW_PHASE_IDS,
  verifyWindowOuterMeta,
} from '../../tools/m2/formal-window-orchestrator.mjs';
import { createM2FormalWindowDrivers } from '../../tools/m2/formal-window-drivers.mjs';
import {
  FIXED_GENERATED_AT,
  M427_TOKEN,
  SYNTHETIC_DISCLAIMER,
  assertDeepFrozen,
  cloneJson,
  listTree,
  makeDriverDeps,
  makeFakeCallbacks,
  makeInputConfig,
  makeLockRuntime,
  makeOutcomeFacts,
  makeTempDir,
  makeTempTeam,
  makeTrackedDrivers,
  releasedLockFiles,
} from './m427-helpers.mjs';

const AUDIT_DIR = fileURLToPath(new URL('../..', import.meta.url));
const LAUNCH_PATH = path.join(AUDIT_DIR, 'tools', 'm2', 'formal-window-launch.mjs');
const AUDIT_REPORTS_ROOT = path.join(AUDIT_DIR, 'reports');
const REPORTS_TREE_AT_LOAD = listTree(AUDIT_REPORTS_ROOT);

const SIX_DRIVERS = [...M2_WINDOW_DRIVER_NAMES];

function makeCountingCallbacks() {
  const calls = { probeChrome: 0, runProbes: [], runHostLoad: [], runOuterProbe: [] };
  const callbacks = {
    probeChrome: async () => {
      calls.probeChrome += 1;
      return 0;
    },
    runProbes: async (phase) => {
      calls.runProbes.push(phase);
      return 100;
    },
    runHostLoad: async (phase) => {
      calls.runHostLoad.push(phase);
      return 12;
    },
    runOuterProbe: async (phase) => {
      calls.runOuterProbe.push(phase);
      return 1000;
    },
    probeBaseline: 100,
  };
  return { callbacks, calls };
}

test('m427 launcher: pure Node module (no wrapper/child_process/fs/browser/writes), LF-only, locked constants', () => {
  const source = fs.readFileSync(LAUNCH_PATH, 'utf8');
  assert.equal(source.includes('\r'), false, 'formal-window-launch.mjs 必须为纯 LF');
  assert.ok(source.includes("from './formal-window-run.mjs'"), '必须接入 M387 runner 模块');
  assert.ok(source.includes('runM2FormalWindowEndToEnd'), '必须引用 M387 runM2FormalWindowEndToEnd');
  assert.ok(source.includes('plan.runnerFn(plan.runnerOptions)'), '必须进程内调用 M387 runner（或注入的 runnerFn）');
  assert.ok(source.includes('buildM2FormalWindowRunPlan('), '必须用 M387 自身计划器交叉复核装配选项');
  assert.ok(source.includes("from './formal-window-lock-callbacks.mjs'"), '必须接入锁回调装配');
  assert.ok(source.includes('createM2FormalLockCallbacks('), '必须装配真实锁回调');
  assert.ok(source.includes("from './formal-window-drivers-module.mjs'"), '必须接入 M2 驱动绑定模块');
  assert.ok(source.includes('buildM2FormalWindowRunnerInput('), '必须支持 input -> runnerInput 绑定');
  assert.ok(source.includes("from './formal-window-outcome.mjs'"), '必须接入 windowOutcome 聚合器');
  assert.ok(source.includes('aggregateM2FormalWindowOutcome('), '必须调用 windowOutcome 聚合器');
  assert.ok(source.includes('toM2FormalRunnerOutcomeOptions('), '必须把校验后的 windowOutcome 映射到 runner 选项');
  assert.ok(source.includes("from './formal-window-drivers.mjs'"), '必须用 M364 校验直接 driverDeps');
  assert.ok(source.includes('createM2FormalWindowDrivers('), '必须调用 M364 驱动工厂');
  assert.ok(source.includes('lock-target-conflict'), '必须自行拒绝矛盾锁目标');
  assert.equal(/\bfrom\s+['"][^'"]*child_process['"]/.test(source), false, '不得导入 child_process');
  assert.equal(/\bfrom\s+['"][^'"]*node:fs['"]/.test(source), false, 'launcher 不得导入 fs（零写盘/零触碰 .team）');
  assert.equal(/from\s+['"][^'"]*wrapper\.mjs['"]|\brunWrapper\s*\(/.test(source), false, '不得导入/调用 M238 wrapper（避免嵌套 chrome.lock）');
  assert.equal(/\bplaywright\b|\bpuppeteer\b|\.launch\s*\(/.test(source), false, '不得启动浏览器');
  assert.equal(/\bwriteFileSync\b|\bmkdirSync\b|\bunlinkSync\b|\brmSync\b|\bopenSync\b/.test(source), false, 'launcher 不得直接写盘/建锁/删文件');
  assert.equal(/path\.join\([^)]*['"]\.team/.test(source), false, '不得默认解析真实 .team 目录');
  assert.equal(/\bprocess\.env\b|\bprocess\.exit\b/.test(source), false, '不得读取 env 或退出进程');
  assert.equal(/\bnew Function\b|\beval\s*\(/.test(source), false, '不得动态求值');

  assert.equal(M2_FORMAL_WINDOW_LAUNCH_SCHEMA_VERSION, 'audit-m2-formal-window-launch/1');
  assert.equal(M2_FORMAL_WINDOW_LAUNCH_KIND, 'audit-m2-formal-window-launch');
  assert.equal(M2_FORMAL_WINDOW_LAUNCH_TOOL, 'audit-m2-formal-window-launch');
  assert.deepEqual({ ...M2_FORMAL_WINDOW_LAUNCH_EXIT_CODES }, { PASS: 0, EVALUATOR_REJECT: 1, USAGE_ERROR: 2 });
  assert.deepEqual({ ...M2_FORMAL_WINDOW_LAUNCH_DEFAULTS }, { dryRun: true, owner: 'audit-m2-formal-launcher', task: 'M2' });
  assert.ok(M2_FORMAL_WINDOW_LAUNCH.allowedKeys.includes('callbacks'));
  assert.ok(M2_FORMAL_WINDOW_LAUNCH.allowedKeys.includes('lock'));
  assert.ok(M2_FORMAL_WINDOW_LAUNCH.allowedKeys.includes('outcomeFacts'));
  assert.ok(M2_FORMAL_WINDOW_LAUNCH.allowedKeys.includes('input'));
  assert.ok(M2_FORMAL_WINDOW_LAUNCH.forbiddenKeys.includes('thresholds'));
  assert.ok(M2_FORMAL_WINDOW_LAUNCH.forbiddenKeys.includes('approvals'));
  assert.ok(M2_FORMAL_WINDOW_LAUNCH.forbiddenKeys.includes('outerMeta'));
  assert.deepEqual([...M2_FORMAL_WINDOW_LAUNCH.callbackKeys], ['probeChrome', 'runProbes', 'runHostLoad', 'runOuterProbe', 'probeBaseline']);
  assert.ok(M2_FORMAL_WINDOW_LAUNCH.lockPassThroughKeys.includes('fs'));
  assert.ok(M2_FORMAL_WINDOW_LAUNCH.lockPassThroughKeys.includes('token'));
  assert.ok(M2_FORMAL_WINDOW_LAUNCH.lockReservedKeys.includes('teamDir'));
  assert.ok(M2_FORMAL_WINDOW_LAUNCH.lockReservedKeys.includes('probeChrome'));
  assert.ok(M2_FORMAL_WINDOW_LAUNCH.lockReservedKeys.includes('drivers'));
  assert.ok(Object.isFrozen(M2_FORMAL_WINDOW_LAUNCH));
  assertDeepFrozen(M2_FORMAL_WINDOW_LAUNCH);
});

test('m427 launcher: defaults to dry-run with zero probe/driver/fs/clock/outcome invocation and no lock/team dir created', async (t) => {
  const root = makeTempDir(t, 'm427-launch-dry-');
  const teamDir = path.join(root, 'team');
  let callbacksInvoked = 0;
  const throwingCallbacks = {
    probeChrome: () => { callbacksInvoked += 1; throw new Error('dry-run must not probe chrome'); },
    runProbes: () => { callbacksInvoked += 1; throw new Error('dry-run must not run probes'); },
    runHostLoad: () => { callbacksInvoked += 1; throw new Error('dry-run must not sample host load'); },
    runOuterProbe: () => { callbacksInvoked += 1; throw new Error('dry-run must not run outer probe'); },
    probeBaseline: 100,
  };
  let driverInvoked = 0;
  const throwingDrivers = {};
  for (const name of SIX_DRIVERS) {
    throwingDrivers[name] = () => { driverInvoked += 1; throw new Error(`dry-run must not invoke ${name}`); };
  }
  let fsInvoked = 0;
  const hostileFs = {};
  for (const method of ['existsSync', 'readFileSync', 'openSync', 'writeFileSync', 'writeSync', 'closeSync', 'renameSync', 'readdirSync']) {
    hostileFs[method] = () => { fsInvoked += 1; throw new Error('dry-run must not touch fs'); };
  }
  let outcomeInvoked = 0;
  const res = await runM2FormalWindowLaunch({
    windowId: 'win-m427-dry',
    teamDir,
    generatedAt: FIXED_GENERATED_AT,
    drivers: throwingDrivers,
    callbacks: throwingCallbacks,
    windowOutcome: () => { outcomeInvoked += 1; throw new Error('dry-run must not invoke outcome'); },
    lock: {
      fs: hostileFs,
      now: () => { throw new Error('dry-run must not read clock'); },
      sleep: async () => { throw new Error('dry-run must not sleep'); },
      token: M427_TOKEN,
      pid: 4321,
    },
  });
  assertDeepFrozen(res);
  assert.equal(res.dryRun, true);
  assert.equal(res.executed, false);
  assert.equal(res.stage, 'dry-run');
  assert.equal(res.ok, true, JSON.stringify(res.errors));
  assert.equal(res.exitCode, 0);
  assert.equal(res.windowValid, false);
  assert.equal(res.formalPass, false);
  assert.equal(res.inProcess, true);
  assert.equal(res.wrapperNested, false);
  assert.equal(callbacksInvoked, 0, 'dry-run 不得调用锁回调');
  assert.equal(driverInvoked, 0, 'dry-run 不得调用六驱动');
  assert.equal(fsInvoked, 0, 'dry-run 不得触碰 fs');
  assert.equal(outcomeInvoked, 0, 'dry-run 不得调用 windowOutcome');
  assert.equal(fs.existsSync(teamDir), false, 'dry-run 不得创建 teamDir/chrome.lock');
  assert.deepEqual(fs.readdirSync(root), [], 'dry-run 不得写任何文件');

  assert.equal(res.runner.dryRun, true);
  assert.equal(res.runner.plan.ok, true, JSON.stringify(res.runner.plan.errors));
  assert.equal(res.runner.plan.ready, true, JSON.stringify(res.runner.plan.missing));
  assert.equal(res.runner.plan.windowId, 'win-m427-dry');
  assert.equal(res.runner.plan.drivers.ready, true);
  const preconditions = Object.fromEntries(res.runner.plan.lockProtocol.preconditions.map((p) => [p.id, p.satisfied]));
  assert.equal(preconditions['explicit-lock-target'], true);
  assert.equal(preconditions['probe-chrome-injected'], true);
  assert.equal(preconditions['probe-baseline-positive'], true);
  assert.equal(preconditions['drivers-ready'], true);
  assert.equal(res.runner.plan.lockProtocol.lockTarget.lockPath, path.resolve(teamDir, 'chrome.lock'));
  assert.equal(res.runner.report, null);
  assert.equal(res.runner.verdict, null);

  assert.equal(res.lock.target.explicit, true);
  assert.equal(res.lock.target.teamDir, path.resolve(teamDir));
  assert.equal(res.lock.target.lockPath, path.resolve(teamDir, 'chrome.lock'));
  assert.equal(res.lock.target.slotsDir, path.resolve(teamDir, 'slots'));
  assert.deepEqual(res.lock.callbacksSource, {
    probeChrome: 'injected',
    runProbes: 'injected',
    runHostLoad: 'injected',
    runOuterProbe: 'injected',
    probeBaseline: 'explicit',
  });
  assert.equal(res.lock.probeBaselineProvided, true);
  assert.equal(res.lock.probeBaselineSource, 'explicit');
  assert.equal(res.drivers.source, 'drivers');
  assert.equal(res.drivers.provided, true);
  assert.equal(res.windowOutcome.source, 'windowOutcome');
  assert.equal(res.windowOutcome.provided, true);
  assert.equal(res.windowOutcome.kind, 'function');
  assert.equal(res.runnerPlan.ok, true);
  assert.equal(res.runnerPlan.ready, true);
  assert.equal(res.runnerPlan.mode, 'dry-run');
});

test('m427 launcher: rejects conflicting lock targets before any runner/callback invocation', async (t) => {
  const team = makeTempTeam(t, 'm427-launch-conflict-');
  let runnerCalls = 0;
  const res = await runM2FormalWindowLaunch({
    teamDir: team.teamDir,
    lockPath: path.join(team.root, 'other', 'chrome.lock'),
    slotsDir: path.join(team.root, 'other', 'slots'),
    drivers: makeTrackedDrivers(makeDriverDeps()).drivers,
    callbacks: makeFakeCallbacks(),
    runnerFn: async () => { runnerCalls += 1; throw new Error('runner must not be called on lock-target-conflict'); },
  });
  assertDeepFrozen(res);
  assert.equal(runnerCalls, 0);
  assert.equal(res.ok, false);
  assert.equal(res.exitCode, 2);
  assert.equal(res.stage, 'preflight');
  assert.equal(res.runner, null);
  assert.equal(res.lock.conflict, true);
  assert.ok(res.errors.some((e) => e.code === 'lock-target-conflict'), JSON.stringify(res.errors));
  assert.deepEqual(releasedLockFiles(team.teamDir), [], '不得创建/释放任何锁');
  assert.equal(fs.existsSync(path.join(team.root, 'other')), false, '不得创建矛盾锁目标目录');
});

test('m427 launcher: preflight rejects forbidden/duplicate/invalid options fail-closed with exit 2 and runner=null', async (t) => {
  const team = makeTempTeam(t, 'm427-launch-preflight-');
  const deps = makeDriverDeps();
  const tracked = makeTrackedDrivers(deps);
  const baseOptions = () => ({
    teamDir: team.teamDir,
    generatedAt: FIXED_GENERATED_AT,
    drivers: tracked.drivers,
    callbacks: makeFakeCallbacks(),
  });
  const withoutDrivers = () => {
    const { drivers: _drop, ...rest } = baseOptions();
    return rest;
  };

  const cases = [
    ['top-level thresholds', () => ({ ...baseOptions(), thresholds: { frameMs: 999 } }), 'threshold-override-rejected', 'thresholds'],
    ['top-level windowPolicy', () => ({ ...baseOptions(), windowPolicy: {} }), 'threshold-override-rejected', 'windowPolicy'],
    ['top-level outerMeta', () => ({ ...baseOptions(), outerMeta: {} }), 'threshold-override-rejected', 'outerMeta'],
    ['top-level approvals', () => ({ ...baseOptions(), approvals: {} }), 'threshold-override-rejected', 'approvals'],
    ['top-level accepted', () => ({ ...baseOptions(), accepted: true }), 'threshold-override-rejected', 'accepted'],
    ['unknown option', () => ({ ...baseOptions(), surprise: true }), 'unexpected-option', 'surprise'],
    ['invalid signal', () => ({ ...baseOptions(), signal: {} }), 'invalid-option', 'signal'],
    ['lock thresholds', () => ({ ...baseOptions(), lock: { thresholds: {} } }), 'threshold-override-rejected', 'lock.thresholds'],
    ['lock runInWindow', () => ({ ...baseOptions(), lock: { runInWindow: async () => ({}) } }), 'threshold-override-rejected', 'lock.runInWindow'],
    ['lock reserved probeChrome', () => ({ ...baseOptions(), lock: { probeChrome: async () => 0 } }), 'reserved-lock-option', 'lock.probeChrome'],
    ['lock reserved paths', () => ({ ...baseOptions(), lock: { lockPath: team.lockPath } }), 'reserved-lock-option', 'lock.lockPath'],
    ['lock reserved drivers', () => ({ ...baseOptions(), lock: { drivers: {} } }), 'reserved-lock-option', 'lock.drivers'],
    ['lock unknown key', () => ({ ...baseOptions(), lock: { surprise: true } }), 'unexpected-lock-option', 'lock.surprise'],
    ['lock invalid container', () => ({ ...baseOptions(), lock: [] }), 'invalid-option', 'lock'],
    ['lock invalid loadSamples (runner plan)', () => ({ ...baseOptions(), lock: { loadSamples: ['bad'] } }), 'invalid-option', 'loadSamples'],
    ['lock invalid probeAggregate (runner plan)', () => ({ ...baseOptions(), lock: { probeAggregate: 'bogus' } }), 'invalid-option', 'probeAggregate'],
    ['callbacks unknown key', () => ({ ...baseOptions(), callbacks: { ...makeFakeCallbacks(), thresholds: {} } }), 'unexpected-callback-option', 'callbacks.thresholds'],
    ['callbacks non-function probeChrome', () => ({ ...baseOptions(), callbacks: { ...makeFakeCallbacks(), probeChrome: 42 } }), 'invalid-option', 'callbacks.probeChrome'],
    ['callbacks non-function runOuterProbe', () => ({ ...baseOptions(), callbacks: { ...makeFakeCallbacks(), runOuterProbe: 5 } }), 'invalid-option', 'callbacks.runOuterProbe'],
    ['callbacks invalid probeBaseline', () => ({ ...baseOptions(), callbacks: { ...makeFakeCallbacks(), probeBaseline: 0 } }), 'invalid-option', 'callbacks.probeBaseline'],
    ['invalid callbacks container', () => ({ ...baseOptions(), callbacks: [] }), 'invalid-option', 'callbacks'],
    ['duplicate probeBaseline', () => ({ ...baseOptions(), probeBaseline: 100, callbacks: { ...makeFakeCallbacks(), probeBaseline: 100 } }), 'duplicate-option', 'probeBaseline'],
    ['invalid rootPid', () => ({ ...baseOptions(), rootPid: -5 }), 'lock-callbacks-invalid', 'callbacks.rootPid'],
    ['duplicate driver sources', () => ({ ...baseOptions(), driverDeps: deps }), 'duplicate-driver-source', 'driverDeps'],
    ['driverDeps with outerMeta', () => ({ ...withoutDrivers(), driverDeps: { ...deps, outerMeta: {} }, callbacks: makeFakeCallbacks() }), 'outermeta-injection-rejected', 'driverDeps.outerMeta'],
    ['driverDeps invalid', () => ({ ...withoutDrivers(), driverDeps: { ...deps, surprise: 1 }, callbacks: makeFakeCallbacks() }), 'invalid-driver-deps', 'driverDeps'],
    ['drivers invalid container', () => ({ ...withoutDrivers(), drivers: 42, callbacks: makeFakeCallbacks() }), 'invalid-option', 'drivers'],
    ['drivers unknown key (runner plan)', () => ({ ...withoutDrivers(), drivers: { ...tracked.drivers, surprise: async () => ({}) }, callbacks: makeFakeCallbacks() }), 'unexpected-driver', 'drivers.surprise'],
    ['runnerInput unknown key', () => ({ ...withoutDrivers(), runnerInput: { drivers: tracked.drivers, surprise: 1 }, callbacks: makeFakeCallbacks() }), 'unexpected-field', 'runnerInput.surprise'],
    ['runnerInput duplicate drivers', () => ({ ...withoutDrivers(), runnerInput: { drivers: tracked.drivers, driverDeps: deps }, callbacks: makeFakeCallbacks() }), 'duplicate-driver-source', 'runnerInput'],
    ['runnerInput outerMeta', () => ({ ...withoutDrivers(), runnerInput: { drivers: tracked.drivers, outerMeta: {} }, callbacks: makeFakeCallbacks() }), 'outermeta-injection-rejected', 'runnerInput.outerMeta'],
    ['duplicate outcome sources', () => ({ ...baseOptions(), windowOutcome: makeOutcomeFacts(), outcomeFacts: makeOutcomeFacts() }), 'duplicate-outcome-source', 'windowOutcome'],
    ['invalid outcomeFacts type', () => ({ ...baseOptions(), outcomeFacts: { exitCode: -1 } }), 'invalid-outcome-facts', 'outcomeFacts'],
    ['invalid outcomeFacts forbidden key', () => ({ ...baseOptions(), outcomeFacts: { thresholds: {} } }), 'invalid-outcome-facts', 'outcomeFacts'],
    ['invalid windowOutcome type', () => ({ ...baseOptions(), windowOutcome: 42 }), 'invalid-outcome-facts', 'windowOutcome'],
    ['invalid input (missing coldDeck)', () => {
      const broken = makeInputConfig();
      delete broken.coldDeck;
      return { ...withoutDrivers(), callbacks: makeFakeCallbacks(), input: broken };
    }, 'invalid-runner-input', 'input.deps.coldDeck'],
    ['invalid input (non-compliant env)', () => {
      const facts = { ...makeInputConfig().prepare.envFacts, os: { platform: 'linux' } };
      const broken = { ...makeInputConfig(), prepare: { bundle: makeInputConfig().prepare.bundle, envFacts: facts } };
      return { ...withoutDrivers(), callbacks: makeFakeCallbacks(), input: broken };
    }, 'invalid-runner-input', 'input.deps.prepare.envFacts.os.platform'],
    ['input with outerMeta', () => ({ ...withoutDrivers(), callbacks: makeFakeCallbacks(), input: { ...makeInputConfig(), outerMeta: {} } }), 'outermeta-injection-rejected', 'input.outerMeta'],
    ['invalid input type', () => ({ ...withoutDrivers(), callbacks: makeFakeCallbacks(), input: 42 }), 'invalid-option', 'input'],
  ];

  for (const [label, buildOptions, expectCode, expectPath] of cases) {
    let runnerCalls = 0;
    const allOptions = { ...buildOptions(), runnerFn: async () => { runnerCalls += 1; return {}; } };
    const res = await runM2FormalWindowLaunch(allOptions);
    assert.equal(res.ok, false, `${label}: ok 必须 false`);
    assert.equal(res.exitCode, 2, `${label}: exitCode 必须 2`);
    assert.equal(res.stage, 'preflight', label);
    assert.equal(res.runner, null, label);
    assert.equal(runnerCalls, 0, `${label}: 预检失败不得调用 runner`);
    assertDeepFrozen(res);
    assert.ok(
      res.errors.some((e) => e.code === expectCode && e.path === expectPath),
      `${label}: 期望 ${expectCode}@${expectPath}，实际 ${JSON.stringify(res.errors.map((e) => `${e.code}@${e.path}`))}`,
    );
  }

  // Invalid runnerFn cannot be swapped for a spy; it fails closed at preflight.
  const badRunnerFn = await runM2FormalWindowLaunch({ ...baseOptions(), runnerFn: 42 });
  assert.equal(badRunnerFn.ok, false);
  assert.equal(badRunnerFn.exitCode, 2);
  assert.equal(badRunnerFn.runner, null);
  assert.ok(badRunnerFn.errors.some((e) => e.code === 'invalid-option' && e.path === 'runnerFn'));

  assert.deepEqual(releasedLockFiles(team.teamDir), []);
});

test('m427 launcher: executes the real M387/M378/M360 chain in a temp team dir with fake callbacks (green, lock released by rename, six drivers once in order)', async (t) => {
  const team = makeTempTeam(t, 'm427-launch-green-');
  const runtime = makeLockRuntime();
  const tracked = makeTrackedDrivers(makeDriverDeps());
  const { callbacks, calls } = makeCountingCallbacks();

  const res = await runM2FormalWindowLaunch({
    dryRun: false,
    teamDir: team.teamDir,
    windowId: 'win-m427-green',
    phaseTimeoutMs: 30000,
    generatedAt: FIXED_GENERATED_AT,
    drivers: tracked.drivers,
    callbacks,
    outcomeFacts: makeOutcomeFacts(),
    lock: runtime.lock,
  });
  assertDeepFrozen(res);
  assert.equal(res.ok, true, JSON.stringify(res.errors));
  assert.equal(res.dryRun, false);
  assert.equal(res.executed, true);
  assert.equal(res.stage, 'complete');
  assert.equal(res.windowValid, true);
  assert.equal(res.formalPass, true);
  assert.equal(res.exitCode, 0, JSON.stringify(res.errors));
  assert.equal(res.inProcess, true);
  assert.equal(res.wrapperNested, false);

  // Full M387 runner result is embedded, with report/verdict/bundle present.
  assert.equal(res.runner.ok, true);
  assert.equal(res.runner.windowValid, true);
  assert.equal(res.runner.formalPass, true);
  assert.equal(res.runner.exitCode, 0);
  assert.ok(res.runner.outerMeta);
  assert.ok(res.runner.report);
  assert.ok(res.runner.verdict);
  assert.ok(res.runner.bundle);

  // 27-field outerMeta from M378 bound with the aggregated windowOutcome.
  const meta = res.runner.outerMeta;
  assert.equal(meta.windowValid, true);
  assert.equal(meta.exclusiveWindow, true);
  assert.equal(meta.scriptExitCode, 0);
  assert.equal(meta.pageErrorsTotal, 0);
  assert.equal(meta.contextsOpenAtEnd, 0);
  assert.equal(meta.openContextsAfterClose, 0);
  assert.equal(meta.contextLeakMax, 0);
  assert.equal(meta.contextTrackingValid, true);
  assert.equal(meta.functionalPass, true);
  assert.equal(meta.fatalError, false);
  assert.deepEqual(meta.sampleCounts, {
    'cold-deck': 16, 'cold-battle': 16, 'steady-deck': 32, 'steady-battle': 32,
  });
  assert.deepEqual(meta.loadSamples, [12.5, 14, 12], 'windowOutcome loadSamples + runHostLoad 12');
  assert.equal(meta.allLoadsOk, true);
  assert.equal(meta.maxLoadPctObserved, 14);
  assert.equal(meta.lockCreatedByWrapper, true);
  assert.equal(meta.lockHeldThroughout, true);
  assert.equal(meta.lockReleased, true);
  assert.equal(meta.lockExistsAfterRelease, false);
  assert.equal(meta.foreignChromeMax, 0);
  assert.equal(meta.probesPass, true);
  assert.equal(meta.preLockProbeRequired, true);
  assert.equal(meta.preLockProbePass, true);
  const direct = verifyWindowOuterMeta(meta, { expectedColdSamples: 16 });
  assert.equal(direct.ok, true, JSON.stringify(direct.errors));
  assert.equal(direct.windowValid, true);
  assert.equal(res.runner.outerMetaConsistency.consistent, true);

  // Report env fixture flowed from the M2 env manifest builder through M359/M364.
  assert.equal(res.runner.report.env.fixture, SYNTHETIC_DISCLAIMER);
  assert.equal(res.runner.report.env.os.platform, 'win32');
  assert.equal(res.runner.report.env.chrome.version, '159.0.8154.113');
  assert.equal(res.runner.verdict.formalPass, true, JSON.stringify(res.runner.verdict.rejectedReasons));

  // Lock released by ownership rename, never unlinked/deleted.
  assert.equal(fs.existsSync(team.lockPath), false, 'chrome.lock 必须已按归属 rename 释放');
  assert.equal(releasedLockFiles(team.teamDir).length, 1);
  assert.equal(runtime.fsCalls.unlinkSync, 0);
  assert.equal(runtime.fsCalls.rmSync, 0);
  assert.equal(runtime.fsCalls.openSync.length, 1, '只允许一次 wx 建锁（无嵌套双锁）');
  assert.equal(runtime.fsCalls.openSync[0].flags, 'wx');
  assert.equal(runtime.fsCalls.renameSync.length, 1, '只允许一次归属释放 rename');
  assert.equal(runtime.fsCalls.renameSync[0][0], team.lockPath);
  assert.ok(runtime.fsCalls.renameSync[0][1].startsWith(`${team.lockPath}.released-`));
  assert.equal(runtime.fsCalls.mkdirSync, 0, '库模式不得创建目录/写其它文件');

  // Lock callbacks invoked by M378 in protocol order.
  assert.ok(calls.probeChrome > 0);
  assert.deepEqual(calls.runProbes, ['preLock', 'preWindow', 'postWindow']);
  assert.deepEqual(calls.runOuterProbe, ['outerPre', 'outerPost']);
  assert.deepEqual(calls.runHostLoad, ['postWindow']);

  // prepareWindow + four in-window arms each invoked once; readOuterMeta never.
  assert.deepEqual(tracked.calls.map((c) => c.name), [
    'prepareWindow', 'runColdDeckArm', 'runOptinDual', 'runPageErrorSweep', 'runCircuitDrill',
  ]);
  for (const call of tracked.calls) {
    assert.equal(call.frozen, true);
    assert.equal(call.inWindow, call.name !== 'prepareWindow');
  }
  assert.deepEqual(res.runner.orchestrator.phases.map((p) => p.id), [...M2_WINDOW_PHASE_IDS]);

  assert.equal(res.windowOutcome.source, 'outcomeFacts');
  assert.equal(res.windowOutcome.complete, true);
  assert.deepEqual(res.windowOutcome.missing, []);
  assert.equal(res.lock.probeBaselineProvided, true);
  assert.equal(res.lock.callbacksSource.runProbes, 'injected');
  assert.equal(res.drivers.source, 'drivers');
  assert.equal(res.runnerPlan.ready, true);
});

test('m427 launcher: input config path (envFacts -> env manifest, outcomeFacts -> windowOutcome) executes green', async (t) => {
  const team = makeTempTeam(t, 'm427-launch-input-');
  const runtime = makeLockRuntime();
  const { callbacks } = makeCountingCallbacks();
  const res = await runM2FormalWindowLaunch({
    dryRun: false,
    teamDir: team.teamDir,
    windowId: 'win-m427-input',
    phaseTimeoutMs: 30000,
    generatedAt: FIXED_GENERATED_AT,
    input: { ...makeInputConfig(), outcomeFacts: makeOutcomeFacts() },
    callbacks,
    lock: runtime.lock,
  });
  assertDeepFrozen(res);
  assert.equal(res.ok, true, JSON.stringify(res.errors));
  assert.equal(res.exitCode, 0, JSON.stringify(res.errors));
  assert.equal(res.windowValid, true);
  assert.equal(res.formalPass, true);
  assert.equal(res.drivers.source, 'input');
  assert.equal(res.windowOutcome.source, 'input');
  assert.equal(res.windowOutcome.complete, true);
  assert.equal(res.windowOutcome.kind, 'facts');
  assert.equal(res.lock.callbacksSource.probeBaseline, 'explicit');
  assert.equal(res.runner.report.env.fixture, SYNTHETIC_DISCLAIMER, 'envFacts 的合成披露必须一路流到 report.env');
  assert.equal(res.runner.outerMeta.contextTrackingValid, true);
  assert.deepEqual(res.runner.outerMeta.sampleCounts, {
    'cold-deck': 16, 'cold-battle': 16, 'steady-deck': 32, 'steady-battle': 32,
  });
  assert.equal(fs.existsSync(team.lockPath), false);
  assert.equal(releasedLockFiles(team.teamDir).length, 1);
  assert.equal(runtime.fsCalls.openSync.length, 1);
  assert.equal(runtime.fsCalls.unlinkSync, 0);
});

test('m427 launcher: executed run with missing outcome fields fails closed (outerMeta nulls, windowValid=false, lock still released)', async (t) => {
  const team = makeTempTeam(t, 'm427-launch-missing-outcome-');
  const runtime = makeLockRuntime();
  const tracked = makeTrackedDrivers(makeDriverDeps());
  const { callbacks } = makeCountingCallbacks();
  const res = await runM2FormalWindowLaunch({
    dryRun: false,
    teamDir: team.teamDir,
    windowId: 'win-m427-missing-outcome',
    phaseTimeoutMs: 30000,
    generatedAt: FIXED_GENERATED_AT,
    drivers: tracked.drivers,
    callbacks,
    outcomeFacts: { contextsOpenAtEnd: 0, openContextsAfterClose: 0 },
    lock: runtime.lock,
  });
  assertDeepFrozen(res);
  assert.equal(res.ok, false);
  assert.equal(res.dryRun, false);
  assert.equal(res.executed, true);
  assert.equal(res.windowValid, false);
  assert.equal(res.formalPass, false);
  assert.equal(res.exitCode, 2, JSON.stringify(res.errors));
  assert.ok(res.errors.length > 0);
  assert.equal(res.runner.bundle, null);
  assert.equal(res.runner.report, null);
  assert.equal(res.runner.verdict, null);

  const meta = res.runner.outerMeta;
  assert.ok(meta, 'M378 outerMeta 必须存在以供诊断');
  assert.equal(meta.windowValid, false);
  assert.equal(meta.contextTrackingValid, null, '缺失的 contextTrackingValid 必须保持 null，绝不伪造 true');
  assert.equal(meta.scriptExitCode, 0);
  assert.equal(meta.functionalPass, true);
  assert.deepEqual(meta.sampleCounts, {
    'cold-deck': 16, 'cold-battle': 0, 'steady-deck': 0, 'steady-battle': 0,
  }, '缺测块如实记 0 + missing 溯源，不伪造样本数');
  assert.deepEqual(res.runner.sampleCountsMissingBlocks, ['cold-battle', 'steady-deck', 'steady-battle']);
  assert.equal(res.runner.sampleCountsProvenance['cold-deck'], 'measured:cold-deck-samples');
  assert.equal(res.runner.sampleCountsProvenance['cold-battle'], 'missing-recorded-as-0');
  assert.equal(meta.lockReleased, true);
  assert.equal(meta.lockExistsAfterRelease, false);
  assert.equal(fs.existsSync(team.lockPath), false);
  assert.equal(releasedLockFiles(team.teamDir).length, 1);
  assert.equal(runtime.fsCalls.openSync.length, 1);
  assert.equal(res.windowOutcome.source, 'outcomeFacts');
  assert.equal(res.windowOutcome.complete, false);
  assert.ok(res.windowOutcome.missing.includes('contextTrackingValid'));
  assert.ok(res.windowOutcome.missing.includes('sampleCounts.steady-deck'));
  assert.ok(res.warnings.some((w) => typeof w === 'string' && w.includes('缺少字段')));
  assert.deepEqual(tracked.calls.map((c) => c.name), [
    'prepareWindow', 'runColdDeckArm', 'runOptinDual', 'runPageErrorSweep', 'runCircuitDrill',
  ]);
});

test('m427 launcher: executed run with empty outcomeFacts fails closed (no telemetry, windowValid=false, lock still released)', async (t) => {
  const team = makeTempTeam(t, 'm427-launch-empty-outcome-');
  const runtime = makeLockRuntime();
  const tracked = makeTrackedDrivers(makeDriverDeps());
  const res = await runM2FormalWindowLaunch({
    dryRun: false,
    teamDir: team.teamDir,
    windowId: 'win-m427-empty-outcome',
    phaseTimeoutMs: 30000,
    generatedAt: FIXED_GENERATED_AT,
    drivers: tracked.drivers,
    callbacks: makeCountingCallbacks().callbacks,
    outcomeFacts: {},
    lock: runtime.lock,
  });
  assertDeepFrozen(res);
  assert.equal(res.ok, false);
  assert.equal(res.exitCode, 2);
  assert.equal(res.windowValid, false);
  assert.equal(res.formalPass, false);
  assert.equal(res.runner.report, null);
  const meta = res.runner.outerMeta;
  assert.equal(meta.windowValid, false);
  assert.equal(meta.contextTrackingValid, null);
  assert.equal(meta.contextsOpenAtEnd, null);
  assert.equal(meta.openContextsAfterClose, null);
  assert.equal(meta.lockReleased, true);
  assert.equal(fs.existsSync(team.lockPath), false);
  assert.equal(releasedLockFiles(team.teamDir).length, 1);
  assert.equal(res.windowOutcome.complete, false);
  assert.equal(res.windowOutcome.missing.length, 8);
});

test('m427 launcher: executed run aborts pre-lock when probe deviates (no chrome.lock created, no in-window arm invoked)', async (t) => {
  const team = makeTempTeam(t, 'm427-launch-probe-');
  const runtime = makeLockRuntime();
  const tracked = makeTrackedDrivers(makeDriverDeps());
  const probePhases = [];
  const callbacks = {
    ...makeFakeCallbacks(),
    runProbes: async (phase) => {
      probePhases.push(phase);
      return phase === 'preLock' ? 200 : 100;
    },
  };
  const res = await runM2FormalWindowLaunch({
    dryRun: false,
    teamDir: team.teamDir,
    windowId: 'win-m427-probe',
    phaseTimeoutMs: 30000,
    generatedAt: FIXED_GENERATED_AT,
    drivers: tracked.drivers,
    callbacks,
    outcomeFacts: makeOutcomeFacts(),
    lock: runtime.lock,
  });
  assertDeepFrozen(res);
  assert.equal(res.ok, false);
  assert.equal(res.exitCode, 2);
  assert.equal(res.windowValid, false);
  assert.equal(res.formalPass, false);
  assert.equal(res.runner.bundle, null);
  assert.equal(res.runner.report, null);
  assert.equal(res.runner.verdict, null);
  assert.deepEqual(probePhases, ['preLock'], 'preLock 探针超差后不得继续 preWindow/postWindow');
  assert.deepEqual(tracked.calls.map((c) => c.name), ['prepareWindow'], '锁外 prepareWindow 之后不得进入任何窗内臂');
  assert.equal(fs.existsSync(team.lockPath), false, 'preLock 探针失败不得创建 chrome.lock');
  assert.deepEqual(releasedLockFiles(team.teamDir), []);
  assert.equal(runtime.fsCalls.openSync.length, 0);
  assert.equal(runtime.fsCalls.renameSync.length, 0);
  assert.equal(runtime.fsCalls.unlinkSync, 0);
  assert.equal(res.runner.lock.windowValid, false);
});

test('m427 launcher: runnerFn spy receives assembled flat runner options (callbacks/drivers/outcome/pass-through), defaults token/owner/task', async (t) => {
  const team = makeTempTeam(t, 'm427-launch-spy-');
  const runtime = makeLockRuntime({ token: undefined });
  const tracked = makeTrackedDrivers(makeDriverDeps());
  const { callbacks } = makeCountingCallbacks();
  const controller = new AbortController();
  let received = null;
  let calls = 0;
  const runnerFn = async (options) => {
    calls += 1;
    received = options;
    return {
      dryRun: false,
      executed: true,
      stage: 'complete',
      ok: true,
      windowValid: true,
      formalPass: true,
      exitCode: 0,
      errors: [],
      warnings: ['synthetic runner warning'],
    };
  };
  const res = await runM2FormalWindowLaunch({
    dryRun: false,
    teamDir: team.teamDir,
    windowId: 'win-m427-spy',
    phaseTimeoutMs: 12345,
    generatedAt: FIXED_GENERATED_AT,
    drivers: tracked.drivers,
    callbacks,
    outcomeFacts: makeOutcomeFacts(),
    signal: controller.signal,
    rootPid: 777,
    lock: {
      ...runtime.lock,
      token: undefined,
      loadSamples: [9],
      drainMaxMs: 4321,
    },
    runnerFn,
  });
  assertDeepFrozen(res);
  assert.equal(calls, 1);
  assert.equal(res.ok, true);
  assert.equal(res.exitCode, 0);
  assert.equal(res.windowValid, true);
  assert.equal(res.formalPass, true);
  assert.equal(res.stage, 'complete');
  assert.equal(res.runner.warnings[0], 'synthetic runner warning');
  assert.ok(res.warnings.includes('synthetic runner warning'));
  assertDeepFrozen(res);

  assert.equal(received.dryRun, false);
  assert.equal(received.windowId, 'win-m427-spy');
  assert.equal(received.phaseTimeoutMs, 12345);
  assert.equal(received.generatedAt, FIXED_GENERATED_AT);
  assert.equal(received.teamDir, team.teamDir);
  assert.equal(received.probeChrome, callbacks.probeChrome);
  assert.equal(received.runProbes, callbacks.runProbes);
  assert.equal(received.runHostLoad, callbacks.runHostLoad);
  assert.equal(received.runOuterProbe, callbacks.runOuterProbe);
  assert.equal(received.probeBaseline, 100);
  assert.equal(received.drivers, tracked.drivers);
  assert.equal(received.fs, runtime.lock.fs);
  assert.equal(received.now, runtime.lock.now);
  assert.equal(received.sleep, runtime.lock.sleep);
  assert.equal(received.pid, 4321);
  assert.equal(received.owner, 'm427-test');
  assert.equal(received.task, 'M427');
  assert.equal(typeof received.token, 'string');
  assert.match(received.token, /^[0-9a-f]{32}$/, '缺省 token 必须随机生成 16 字节 hex，绝不固定常量');
  assert.deepEqual(received.loadSamples, [9]);
  assert.equal(received.drainMaxMs, 4321);
  assert.equal(received.rootPid, 777, '顶层 rootPid 同时作为 M378 initialRootPid 透传');
  assert.equal(received.signal, controller.signal);
  assert.deepEqual(received.windowTelemetry, {
    contextsOpenAtEnd: 0,
    openContextsAfterClose: 0,
    contextLeakMax: 0,
    contextTrackingValid: true,
    loadSamples: [12.5, 14],
  });
  assert.deepEqual(received.sampleCounts, {
    'cold-deck': 16, 'cold-battle': 16, 'steady-deck': 32, 'steady-battle': 32,
  });
  assert.equal('lock' in received, false, 'M387 runner options 必须是扁平结构（无嵌套 lock）');
  assert.equal('driverDeps' in received, false);
  assert.equal('windowOutcome' in received, false);
  assert.equal('callbacks' in received, false);
  assert.equal(runtime.fsCalls.openSync.length, 0, 'spy runner 路径不得触碰 fs');
  assert.equal(res.lock.probeBaselineSource, 'explicit');

  // Default owner/task when lock passes neither.
  let defaults = null;
  const res2 = await runM2FormalWindowLaunch({
    teamDir: team.teamDir,
    drivers: tracked.drivers,
    callbacks,
    lock: { token: 'fixed-token' },
    runnerFn: async (options) => {
      defaults = options;
      return { dryRun: true, executed: false, stage: 'dry-run', ok: true, exitCode: 0, errors: [], warnings: [] };
    },
  });
  assert.equal(res2.ok, true);
  assert.equal(res2.dryRun, true);
  assert.equal(defaults.owner, 'audit-m2-formal-launcher');
  assert.equal(defaults.task, 'M2');
  assert.equal(defaults.probeChrome, callbacks.probeChrome);
});

test('m427 launcher: windowOutcome function/object and runnerInput/driverDeps sources map to runner options; outerMeta injection rejected', async (t) => {
  const team = makeTempTeam(t, 'm427-launch-spy2-');
  const runtime = makeLockRuntime();
  const tracked = makeTrackedDrivers(makeDriverDeps());
  const okResult = { dryRun: true, executed: false, stage: 'dry-run', ok: true, exitCode: 0, errors: [], warnings: [] };
  const runCapture = async (overrides) => {
    let received = null;
    const res = await runM2FormalWindowLaunch({
      teamDir: team.teamDir,
      windowId: 'win-m427-spy2',
      generatedAt: FIXED_GENERATED_AT,
      callbacks: makeFakeCallbacks(),
      lock: { ...runtime.lock, token: M427_TOKEN },
      ...overrides,
      runnerFn: async (options) => { received = options; return okResult; },
    });
    return { res, received };
  };

  // 1. explicit windowOutcome function -> windowTelemetry function pass-through
  const fn = async () => ({ contextsOpenAtEnd: 0 });
  const fnCase = await runCapture({ drivers: tracked.drivers, windowOutcome: fn });
  assert.equal(fnCase.res.ok, true, JSON.stringify(fnCase.res.errors));
  assert.equal(fnCase.received.windowTelemetry, fn);
  assert.equal('sampleCounts' in fnCase.received, false);
  assert.equal(fnCase.res.windowOutcome.kind, 'function');
  assert.equal(fnCase.res.windowOutcome.source, 'windowOutcome');

  // 2. explicit windowOutcome object (canonical facts) -> mapped telemetry + sampleCounts
  const objectCase = await runCapture({ drivers: tracked.drivers, windowOutcome: makeOutcomeFacts() });
  assert.equal(objectCase.res.ok, true, JSON.stringify(objectCase.res.errors));
  assert.deepEqual(objectCase.received.windowTelemetry, {
    contextsOpenAtEnd: 0,
    openContextsAfterClose: 0,
    contextLeakMax: 0,
    contextTrackingValid: true,
    loadSamples: [12.5, 14],
  });
  assert.deepEqual(objectCase.received.sampleCounts, {
    'cold-deck': 16, 'cold-battle': 16, 'steady-deck': 32, 'steady-battle': 32,
  });
  assert.equal(objectCase.res.windowOutcome.kind, 'object');
  assert.equal(objectCase.res.windowOutcome.complete, true);

  // 3. runnerInput { driverDeps, windowOutcome }
  const deps = makeDriverDeps();
  const riCase = await runCapture({ runnerInput: { driverDeps: deps, windowOutcome: makeOutcomeFacts() } });
  assert.equal(riCase.res.ok, true, JSON.stringify(riCase.res.errors));
  assert.deepEqual(Object.keys(riCase.received.drivers), SIX_DRIVERS);
  for (const name of SIX_DRIVERS) assert.equal(typeof riCase.received.drivers[name], 'function');
  assert.deepEqual(riCase.received.sampleCounts, {
    'cold-deck': 16, 'cold-battle': 16, 'steady-deck': 32, 'steady-battle': 32,
  });
  assert.equal(riCase.res.drivers.source, 'runnerInput');
  assert.equal(riCase.res.windowOutcome.source, 'runnerInput');

  // 4. driverDeps direct -> converted to drivers
  const depsCase = await runCapture({ driverDeps: deps });
  assert.equal(depsCase.res.ok, true, JSON.stringify(depsCase.res.errors));
  assert.deepEqual(Object.keys(depsCase.received.drivers), SIX_DRIVERS);
  assert.equal(depsCase.res.drivers.source, 'driverDeps');
  assert.equal('windowTelemetry' in depsCase.received, false);
  assert.equal('sampleCounts' in depsCase.received, false);

  // 5. runnerInput { drivers } direct
  const riDriversCase = await runCapture({ runnerInput: { drivers: tracked.drivers } });
  assert.equal(riDriversCase.res.ok, true, JSON.stringify(riDriversCase.res.errors));
  assert.equal(riDriversCase.received.drivers, tracked.drivers);
  assert.equal(riDriversCase.res.drivers.source, 'runnerInput');

  // 6. launcher preflight does not call runner during buildPlan
  let planRunnerCalls = 0;
  const plan = await buildM2FormalWindowLaunchPlan({
    teamDir: team.teamDir,
    drivers: tracked.drivers,
    callbacks: makeFakeCallbacks(),
    runnerFn: async () => { planRunnerCalls += 1; return okResult; },
  });
  assert.equal(plan.ok, true, JSON.stringify(plan.errors));
  assert.equal(planRunnerCalls, 0, 'buildM2FormalWindowLaunchPlan 不得调用 runnerFn');
  assert.equal(plan.runnerOptions.dryRun, true);
  assert.equal(plan.summary.lock.target.explicit, true);
  assert.equal(plan.summary.lock.callbacksSource.probeChrome, 'injected');
});

test('m427 launcher: runner throw / invalid result / invalid exitCode / evaluator reject mirror fail-closed', async (t) => {
  const team = makeTempTeam(t, 'm427-launch-runner-fail-');
  const tracked = makeTrackedDrivers(makeDriverDeps());
  const base = () => ({
    teamDir: team.teamDir,
    drivers: tracked.drivers,
    callbacks: makeFakeCallbacks(),
  });

  const thrown = await runM2FormalWindowLaunch({ ...base(), runnerFn: async () => { throw new Error('synthetic runner boom'); } });
  assertDeepFrozen(thrown);
  assert.equal(thrown.ok, false);
  assert.equal(thrown.stage, 'runner');
  assert.equal(thrown.exitCode, 2);
  assert.equal(thrown.windowValid, false);
  assert.equal(thrown.formalPass, false);
  assert.equal(thrown.runner, null);
  assert.ok(thrown.errors.some((e) => e.code === 'runner-threw'));

  for (const badResult of [null, 'text', 42, []]) {
    const res = await runM2FormalWindowLaunch({ ...base(), runnerFn: async () => badResult });
    assert.equal(res.ok, false);
    assert.equal(res.stage, 'runner');
    assert.equal(res.exitCode, 2);
    assert.equal(res.runner, null);
    assert.ok(res.errors.some((e) => e.code === 'runner-invalid-result'));
  }

  const badExit = await runM2FormalWindowLaunch({
    ...base(),
    runnerFn: async () => ({ dryRun: false, executed: true, stage: 'complete', ok: true, windowValid: true, formalPass: true, exitCode: 7, errors: [], warnings: [] }),
  });
  assert.equal(badExit.ok, false);
  assert.equal(badExit.exitCode, 2);
  assert.equal(badExit.runner, null);
  assert.ok(badExit.errors.some((e) => e.code === 'runner-invalid-result' && e.path === 'exitCode'));

  // Executed + evaluator REJECT (exit 1, ok=true) mirrors 1/formalPass=false.
  const rejected = await runM2FormalWindowLaunch({
    ...base(),
    runnerFn: async () => ({ dryRun: false, executed: true, stage: 'complete', ok: true, windowValid: true, formalPass: false, exitCode: 1, errors: [], warnings: [] }),
  });
  assert.equal(rejected.ok, true);
  assert.equal(rejected.windowValid, true);
  assert.equal(rejected.formalPass, false);
  assert.equal(rejected.exitCode, 1);
  assert.equal(rejected.stage, 'complete');
  assert.ok(rejected.runner);
});

test('m427 launcher: incomplete split lock target (lockPath only) plans not-ready and execute refuses preflight with zero side effects', async (t) => {
  const root = makeTempDir(t, 'm427-launch-split-');
  const lockPath = path.join(root, 'team', 'chrome.lock');
  const runtime = makeLockRuntime();
  const tracked = makeTrackedDrivers(makeDriverDeps());

  const plan = await buildM2FormalWindowLaunchPlan({
    lockPath,
    drivers: tracked.drivers,
    callbacks: makeFakeCallbacks(),
    lock: runtime.lock,
  });
  assert.equal(plan.ok, true, JSON.stringify(plan.errors));
  assert.equal(plan.summary.lock.target.explicit, false);
  assert.equal(plan.summary.lock.target.lockPath, path.resolve(lockPath));
  assert.equal(plan.summary.runnerPlan.ready, false);
  assert.ok(plan.summary.runnerPlan.missing.some((m) => m.code === 'missing-lock-target'));

  const dry = await runM2FormalWindowLaunch({
    lockPath,
    drivers: tracked.drivers,
    callbacks: makeFakeCallbacks(),
    lock: runtime.lock,
  });
  assertDeepFrozen(dry);
  assert.equal(dry.ok, true, JSON.stringify(dry.errors));
  assert.equal(dry.dryRun, true);
  assert.equal(dry.exitCode, 0);
  assert.equal(dry.windowValid, false);
  assert.equal(dry.runner.plan.ready, false);
  assert.ok(dry.runner.plan.readiness.missing.some((m) => m.code === 'missing-lock-target'));
  assert.equal(fs.existsSync(path.join(root, 'team')), false);

  const exec = await runM2FormalWindowLaunch({
    dryRun: false,
    lockPath,
    drivers: tracked.drivers,
    callbacks: makeFakeCallbacks(),
    lock: runtime.lock,
  });
  assertDeepFrozen(exec);
  assert.equal(exec.ok, false);
  assert.equal(exec.exitCode, 2);
  assert.equal(exec.stage, 'preflight');
  assert.equal(exec.executed, false);
  assert.equal(exec.windowValid, false);
  assert.equal(exec.formalPass, false);
  assert.equal(exec.runner.stage, 'preflight');
  assert.equal(exec.runner.bundle, null);
  assert.equal(exec.runner.report, null);
  assert.equal(exec.runner.verdict, null);
  assert.ok(exec.errors.some((e) => e.code === 'missing-lock-target'));
  assert.deepEqual(tracked.calls, [], '执行预检失败不得调用任何驱动');
  assert.equal(fs.existsSync(path.join(root, 'team')), false, '绝不创建锁目标目录或默认真实 .team/');
  assert.equal(runtime.fsCalls.openSync.length, 0);
  assert.equal(runtime.fsCalls.mkdirSync, 0);
});

test('m427 launcher: no writes under audit/reports; all lock/slot files stay in temp dirs and are released by rename', () => {
  assert.deepEqual(listTree(AUDIT_REPORTS_ROOT), REPORTS_TREE_AT_LOAD, 'launcher/测试不得写入 audit/reports');
  assert.equal(fs.existsSync(path.join(AUDIT_DIR, 'out', 'm427-probe')), false);
});
