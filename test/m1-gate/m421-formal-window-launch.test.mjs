// M421 tests: in-process M1 formal window launcher (fake deps + real
// M388/M378 chain in temp dirs; no browser, no real lock, no reports writes,
// no nested wrapper)

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  M1_FORMAL_WINDOW_LAUNCH,
  M1_FORMAL_WINDOW_LAUNCH_DEFAULTS,
  M1_FORMAL_WINDOW_LAUNCH_EXIT_CODES,
  M1_FORMAL_WINDOW_LAUNCH_KIND,
  M1_FORMAL_WINDOW_LAUNCH_SCHEMA_VERSION,
  M1_FORMAL_WINDOW_LAUNCH_TOOL,
  buildM1FormalWindowLaunchPlan,
  runM1FormalWindowLaunch,
} from '../../tools/m1/formal-window-launch.mjs';
import { M1_WINDOW_DRIVER_NAMES } from '../../tools/m1/formal-window-orchestrator.mjs';
import {
  FIXED_GENERATED_AT,
  assertDeepFrozen,
  cloneJson,
  makeEnvFacts,
  makeEnvManifest,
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
const LAUNCH_PATH = path.join(AUDIT_DIR, 'tools', 'm1', 'formal-window-launch.mjs');
const TOKEN = 'm421-launch-token-0123456789abcdef01234567';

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

test('m421 launcher: pure Node module (no wrapper/child_process/browser/writes), LF-only, locked constants', () => {
  const source = fs.readFileSync(LAUNCH_PATH, 'utf8');
  assert.equal(source.includes('\r'), false, 'must be LF-only');
  assert.ok(source.includes("from './formal-window-run.mjs'"), '必须接入 M388 runM1FormalWindowRunner');
  assert.ok(source.includes('runM1FormalWindowRunner('), '必须进程内调用 M388 runner');
  assert.ok(source.includes("from './formal-window-lock-callbacks.mjs'"), '必须接入锁回调装配');
  assert.ok(source.includes('createM1FormalLockCallbacks('), '必须装配真实锁回调');
  assert.ok(source.includes("from './formal-window-drivers-module.mjs'"), '必须接入七臂驱动绑定');
  assert.ok(source.includes('buildM1FormalWindowRunnerInput('), '必须支持 input -> runnerInput 绑定');
  assert.ok(source.includes("from './formal-window-outcome.mjs'"), '必须接入 windowOutcome 聚合器');
  assert.ok(source.includes('aggregateM1FormalWindowOutcome('), '必须调用 windowOutcome 聚合器');
  assert.ok(source.includes('lock-target-conflict'), '必须自行拒绝矛盾锁目标');
  assert.equal(/\bfrom\s+['"][^'"]*child_process['"]/.test(source), false, '不得导入 child_process');
  assert.equal(/\bfrom\s+['"][^'"]*wrapper\.mjs['"]|\brunWrapper\s*\(/.test(source), false, '不得导入/调用 M238 wrapper（避免嵌套 chrome.lock）');
  assert.equal(/\bplaywright\b|\bpuppeteer\b|\.launch\s*\(/.test(source), false, '不得启动浏览器');
  assert.equal(/\bwriteFileSync\b|\bmkdirSync\b|\bunlinkSync\b|\brmSync\b|\bopenSync\b/.test(source), false, 'launcher 不得直接写盘/建锁');
  assert.equal(/path\.join\([^)]*['"]\.team/.test(source), false, '不得默认解析真实 .team 目录');
  assert.equal(/\bprocess\.env\b|\bprocess\.exit\b/.test(source), false, '不得读取 env 或退出进程');

  assert.equal(M1_FORMAL_WINDOW_LAUNCH_SCHEMA_VERSION, 'audit-m1-formal-window-launch/1');
  assert.equal(M1_FORMAL_WINDOW_LAUNCH_KIND, 'audit-m1-formal-window-launch');
  assert.equal(M1_FORMAL_WINDOW_LAUNCH_TOOL, 'audit-m1-formal-window-launch');
  assert.deepEqual({ ...M1_FORMAL_WINDOW_LAUNCH_EXIT_CODES }, { PASS: 0, FAIL: 1, USAGE_ERROR: 2 });
  assert.deepEqual({ ...M1_FORMAL_WINDOW_LAUNCH_DEFAULTS }, { dryRun: true, owner: 'audit-m1-formal-launcher', task: 'M1' });
  assert.ok(M1_FORMAL_WINDOW_LAUNCH.allowedKeys.includes('callbacks'));
  assert.ok(M1_FORMAL_WINDOW_LAUNCH.forbiddenKeys.includes('thresholds'));
  assert.ok(Object.isFrozen(M1_FORMAL_WINDOW_LAUNCH));
});

test('m421 launcher: defaults to dry-run with zero probe/driver/fs/clock/outcome invocation and no lock/team dir created', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'm421-launch-dry-'));
  t.after(() => { try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* ignore */ } });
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
  for (const name of M1_WINDOW_DRIVER_NAMES) {
    throwingDrivers[name] = () => { driverInvoked += 1; throw new Error(`dry-run must not invoke ${name}`); };
  }
  let fsInvoked = 0;
  const hostileFs = {};
  for (const method of ['existsSync', 'readFileSync', 'openSync', 'writeFileSync', 'writeSync', 'closeSync', 'renameSync', 'readdirSync']) {
    hostileFs[method] = () => { fsInvoked += 1; throw new Error('dry-run must not touch fs'); };
  }
  let outcomeInvoked = 0;
  const res = await runM1FormalWindowLaunch({
    windowId: 'win-m421-dry',
    teamDir,
    generatedAt: FIXED_GENERATED_AT,
    drivers: throwingDrivers,
    callbacks: throwingCallbacks,
    windowOutcome: () => { outcomeInvoked += 1; throw new Error('dry-run must not invoke outcome'); },
    lock: {
      fs: hostileFs,
      now: () => { throw new Error('dry-run must not read clock'); },
      sleep: async () => { throw new Error('dry-run must not sleep'); },
      token: TOKEN,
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
  assert.equal(driverInvoked, 0, 'dry-run 不得调用七臂/准备驱动');
  assert.equal(fsInvoked, 0, 'dry-run 不得触碰 fs');
  assert.equal(outcomeInvoked, 0, 'dry-run 不得调用 windowOutcome');
  assert.equal(fs.existsSync(teamDir), false, 'dry-run 不得创建 teamDir/chrome.lock');
  assert.deepEqual(fs.readdirSync(root), [], 'dry-run 不得写任何文件');
  assert.equal(res.runner.dryRun, true);
  assert.equal(res.runner.plan.ok, true, JSON.stringify(res.runner.plan.errors));
  assert.equal(res.runner.plan.ready, true, JSON.stringify(res.runner.plan.missing));
  assert.equal(res.runner.plan.windowId, 'win-m421-dry');
  assert.equal(res.runner.plan.drivers.source, 'drivers');
  assert.equal(res.runner.plan.lockProtocol.probeChromeProvided, true);
  assert.equal(res.runner.plan.lockProtocol.probeBaselineProvided, true);
  assert.equal(res.runner.plan.lockProtocol.paths.explicit, true);
  assert.equal(res.runner.plan.windowOutcome.provided, true);
  assert.equal(res.runner.report, null);
  assert.equal(res.runner.verdict, null);
  assert.equal(res.lock.callbacksSource.probeChrome, 'injected');
  assert.equal(res.lock.callbacksSource.probeBaseline, 'explicit');
  assert.equal(res.lock.probeBaselineProvided, true);
  assert.equal(res.drivers.source, 'drivers');
  assert.equal(res.windowOutcome.source, 'windowOutcome');
  assert.equal(res.windowOutcome.provided, true);
});

test('m421 launcher: rejects conflicting lock targets before any runner/callback invocation', async (t) => {
  const team = makeTempTeam(t, 'm421-launch-conflict-');
  let runnerCalls = 0;
  const res = await runM1FormalWindowLaunch({
    teamDir: team.teamDir,
    lockPath: path.join(team.root, 'other', 'chrome.lock'),
    slotsDir: path.join(team.root, 'other', 'slots'),
    drivers: makeTrackedDrivers(makeRunnerDeps()).drivers,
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

test('m421 launcher: preflight rejects forbidden/duplicate/invalid options fail-closed with exit 2 and runner=null', async (t) => {
  const team = makeTempTeam(t, 'm421-launch-preflight-');
  const deps = makeRunnerDeps();
  const tracked = makeTrackedDrivers(deps);
  const baseOptions = () => ({
    teamDir: team.teamDir,
    generatedAt: FIXED_GENERATED_AT,
    drivers: tracked.drivers,
    callbacks: makeFakeCallbacks(),
  });

  const cases = [
    ['top-level thresholds', () => ({ ...baseOptions(), thresholds: { coldMountFrameMs: 999 } }), 'threshold-override-rejected'],
    ['top-level windowPolicy', () => ({ ...baseOptions(), windowPolicy: {} }), 'threshold-override-rejected'],
    ['top-level outerMeta', () => ({ ...baseOptions(), outerMeta: {} }), 'threshold-override-rejected'],
    ['unknown option', () => ({ ...baseOptions(), surprise: true }), 'unexpected-option'],
    ['lock thresholds', () => ({ ...baseOptions(), lock: { thresholds: {} } }), 'threshold-override-rejected'],
    ['lock reserved probeChrome', () => ({ ...baseOptions(), lock: { probeChrome: async () => 0 } }), 'reserved-lock-option'],
    ['lock reserved paths', () => ({ ...baseOptions(), lock: { lockPath: team.lockPath } }), 'reserved-lock-option'],
    ['lock unknown key', () => ({ ...baseOptions(), lock: { surprise: true } }), 'unexpected-lock-option'],
    ['callbacks unknown key', () => ({ ...baseOptions(), callbacks: { ...makeFakeCallbacks(), thresholds: {} } }), 'unexpected-callback-option'],
    ['callbacks non-function probeChrome', () => ({ ...baseOptions(), callbacks: { ...makeFakeCallbacks(), probeChrome: 42 } }), 'invalid-option'],
    ['duplicate driver sources', () => ({ ...baseOptions(), driverDeps: deps }), 'duplicate-driver-source'],
    ['duplicate outcome sources', () => ({ ...baseOptions(), windowOutcome: makeOutcomeFacts(), outcomeFacts: makeOutcomeFacts() }), 'duplicate-outcome-source'],
    ['invalid outcomeFacts', () => ({ ...baseOptions(), outcomeFacts: { exitCode: -1 } }), 'invalid-outcome-facts'],
    ['invalid windowOutcome type', () => ({ ...baseOptions(), windowOutcome: 42 }), 'invalid-option'],
    ['invalid input (missing arm)', () => {
      const broken = cloneJson(deps);
      delete broken.box;
      return {
        teamDir: team.teamDir,
        generatedAt: FIXED_GENERATED_AT,
        callbacks: makeFakeCallbacks(),
        input: broken,
      };
    }, 'invalid-runner-input'],
    ['invalid callbacks container', () => ({ ...baseOptions(), callbacks: [] }), 'invalid-option'],
    ['invalid lockDriver', () => ({ ...baseOptions(), lockDriver: 42 }), 'invalid-option'],
    ['duplicate probeBaseline', () => ({ ...baseOptions(), probeBaseline: 100, callbacks: { ...makeFakeCallbacks(), probeBaseline: 100 } }), 'duplicate-option'],
  ];

  for (const [label, buildOptions, expectCode] of cases) {
    let runnerCalls = 0;
    const options = { ...buildOptions(), runnerFn: async () => { runnerCalls += 1; return {}; } };
    const res = await runM1FormalWindowLaunch(options);
    assert.equal(res.ok, false, `${label}: ok 必须 false`);
    assert.equal(res.exitCode, 2, `${label}: exitCode 必须 2`);
    assert.equal(res.stage, 'preflight', label);
    assert.equal(res.runner, null, label);
    assert.equal(runnerCalls, 0, `${label}: 预检失败不得调用 runner`);
    assertDeepFrozen(res);
    assert.ok(
      res.errors.some((e) => e.code === expectCode),
      `${label}: 期望错误 ${expectCode}，实际 ${JSON.stringify(res.errors.map((e) => e.code))}`,
    );
  }

  // Invalid runnerFn cannot be swapped for a spy; it fails closed at preflight.
  const badRunnerFn = await runM1FormalWindowLaunch({ ...baseOptions(), runnerFn: 42 });
  assert.equal(badRunnerFn.ok, false);
  assert.equal(badRunnerFn.exitCode, 2);
  assert.equal(badRunnerFn.runner, null);
  assert.ok(badRunnerFn.errors.some((e) => e.code === 'invalid-option' && e.path === 'runnerFn'));

  assert.deepEqual(releasedLockFiles(team.teamDir), []);
});

test('m421 launcher: executes the real M388/M378 chain in a temp team dir with fake callbacks (green, lock released by rename, drivers called once in order)', async (t) => {
  const team = makeTempTeam(t, 'm421-launch-green-');
  const runtime = makeLockRuntime();
  const manifest = makeEnvManifest();
  const tracked = makeTrackedDrivers(makeRunnerDeps(manifest));
  const callCounts = { probeChrome: 0, runProbes: 0, runHostLoad: 0, runOuterProbe: 0 };
  const callbacks = {
    probeChrome: async () => { callCounts.probeChrome += 1; return 0; },
    runProbes: async (phase) => { callCounts.runProbes += 1; assert.ok(['preLock', 'preWindow', 'postWindow'].includes(phase)); return 100; },
    runHostLoad: async () => { callCounts.runHostLoad += 1; return 12; },
    runOuterProbe: async (phase) => { callCounts.runOuterProbe += 1; assert.ok(['outerPre', 'outerPost'].includes(phase)); return 1000; },
    probeBaseline: 100,
  };
  const res = await runM1FormalWindowLaunch({
    dryRun: false,
    teamDir: team.teamDir,
    windowId: 'win-m421-green',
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
  assert.equal(res.stage, 'completed');
  assert.equal(res.windowValid, true);
  assert.equal(res.formalPass, true);
  assert.equal(res.overallPass, true);
  assert.equal(res.exitCode, 0, JSON.stringify(res.errors));
  assert.equal(res.inProcess, true);
  assert.equal(res.wrapperNested, false);

  // Full M388 runner result is embedded, with report/verdict present.
  assert.equal(res.runner.ok, true);
  assert.equal(res.runner.windowValid, true);
  assert.equal(res.runner.formalPass, true);
  assert.ok(res.runner.outerMeta);
  assert.ok(res.runner.report);
  assert.ok(res.runner.verdict);
  assert.equal(res.runner.outerMeta.scriptExitCode, 0);
  assert.equal(res.runner.outerMeta.pageErrorsTotal, 0);
  assert.equal(res.runner.outerMeta.contextsOpenAtEnd, 0);
  assert.equal(res.runner.outerMeta.openContextsAfterClose, 0);
  assert.equal(res.runner.outerMeta.contextTrackingValid, true);
  assert.equal(res.runner.outerMeta.functionalPass, true);
  assert.deepEqual(res.runner.outerMeta.sampleCounts, {
    'cold-deck': 16,
    'cold-battle': 16,
    'steady-deck': 32,
    'steady-battle': 32,
  });
  assert.equal(res.runner.outerMeta.browserRootPid, 4321);
  assert.deepEqual(res.runner.outerMeta.loadSamples, [12.5, 14, 12], 'windowOutcome loadSamples + runHostLoad 12');
  assert.equal(res.runner.outerMeta.lockCreatedByWrapper, true);
  assert.equal(res.runner.outerMeta.lockReleased, true);
  assert.equal(res.runner.outerMeta.lockExistsAfterRelease, false);
  assert.equal(res.runner.outerMeta.foreignChromeMax, 0);
  assert.equal(res.runner.lockProtocol.release.released, true);

  // Lock released by ownership rename, never unlinked/deleted.
  assert.equal(fs.existsSync(team.lockPath), false, 'chrome.lock 必须已按归属 rename 释放');
  assert.equal(releasedLockFiles(team.teamDir).length, 1);
  assert.equal(runtime.fsCalls.unlinkSync, 0);
  assert.equal(runtime.fsCalls.rmSync, 0);
  assert.equal(runtime.fsCalls.openSync.filter((c) => c.flags === 'wx').length, 1, '只允许一次 wx 建锁（无嵌套双锁）');

  // prepareWindow + seven arms each invoked exactly once, in locked order.
  assert.deepEqual(tracked.calls.map((c) => c.name), [
    'prepareWindow',
    'runColdMountArm',
    'runHudL1Arm',
    'runBoxArm',
    'runVsChromeArm',
    'runIrVsOldArm',
    'runGlDrawArm',
    'runScrollArm',
  ]);
  for (const call of tracked.calls) {
    assert.equal(call.frozen, true);
    assert.equal(call.inWindow, call.name !== 'prepareWindow');
  }
  assert.equal(callCounts.runProbes, 3, 'preLock + preWindow + postWindow');
  assert.equal(callCounts.runOuterProbe, 2, 'outerPre + outerPost');
  assert.equal(callCounts.runHostLoad, 1);
  assert.ok(callCounts.probeChrome > 0);
  assert.equal(res.windowOutcome.source, 'outcomeFacts');
  assert.equal(res.windowOutcome.complete, true);
  assert.equal(res.lock.probeBaselineProvided, true);
  assert.equal(res.lock.callbacksSource.runProbes, 'injected');
});

test('m421 launcher: executed run with missing outcome fields fails closed (outerMeta nulls, windowValid=false, lock still released)', async (t) => {
  const team = makeTempTeam(t, 'm421-launch-missing-outcome-');
  const runtime = makeLockRuntime();
  const tracked = makeTrackedDrivers(makeRunnerDeps(makeEnvManifest()));
  const res = await runM1FormalWindowLaunch({
    dryRun: false,
    teamDir: team.teamDir,
    generatedAt: FIXED_GENERATED_AT,
    drivers: tracked.drivers,
    callbacks: makeFakeCallbacks(),
    outcomeFacts: { exitCode: 0, pageErrorsTotal: 0 },
    lock: runtime.lock,
  });
  assertDeepFrozen(res);
  assert.equal(res.ok, false);
  assert.equal(res.windowValid, false);
  assert.equal(res.formalPass, false);
  assert.equal(res.exitCode, 1);
  assert.equal(res.runner.bundle, null);
  assert.equal(res.runner.report, null);
  assert.equal(res.runner.verdict, null);
  assert.equal(res.runner.outerMeta.windowValid, false);
  assert.equal(res.runner.outerMeta.scriptExitCode, 0);
  assert.equal(res.runner.outerMeta.pageErrorsTotal, 0);
  assert.equal(res.runner.outerMeta.functionalPass, null, '缺 functionalPass 不得伪造 true/false');
  assert.equal(res.runner.outerMeta.contextTrackingValid, null);
  assert.equal(res.runner.outerMeta.sampleCounts, null, '缺 sampleCounts 不得伪造 0/{}');
  assert.equal(res.runner.outerMeta.browserRootPid, null);
  assert.ok(res.errors.some((e) => e.code === 'lock-protocol-window-invalid'), JSON.stringify(res.errors.map((e) => e.code)));
  assert.ok(res.warnings.some((w) => w.includes('outcomeFacts 缺少字段')), JSON.stringify(res.warnings));
  assert.equal(res.windowOutcome.source, 'outcomeFacts');
  assert.equal(res.windowOutcome.complete, false);
  assert.ok(res.windowOutcome.missing.includes('functionalPass'));
  // Lock was still released by rename on the fail-closed path.
  assert.equal(fs.existsSync(team.lockPath), false);
  assert.equal(releasedLockFiles(team.teamDir).length, 1);
  assert.equal(runtime.fsCalls.unlinkSync, 0);
});

test('m421 launcher: executed run aborts pre-lock when probe deviates (no chrome.lock created, no in-window arm invoked)', async (t) => {
  const team = makeTempTeam(t, 'm421-launch-probe-abort-');
  const runtime = makeLockRuntime();
  const tracked = makeTrackedDrivers(makeRunnerDeps(makeEnvManifest()));
  let probeCalls = 0;
  let outcomeCalled = 0;
  const res = await runM1FormalWindowLaunch({
    dryRun: false,
    teamDir: team.teamDir,
    generatedAt: FIXED_GENERATED_AT,
    drivers: tracked.drivers,
    callbacks: {
      ...makeFakeCallbacks(),
      runProbes: async () => { probeCalls += 1; return 200; },
    },
    windowOutcome: async () => { outcomeCalled += 1; return makeOutcomeFacts(); },
    lock: runtime.lock,
  });
  assertDeepFrozen(res);
  assert.equal(res.ok, false);
  assert.equal(res.windowValid, false);
  assert.equal(res.exitCode, 1);
  assert.equal(res.runner.lockProtocol.aborted, 'pre-lock-probe-failed');
  assert.equal(res.runner.lockProtocol.release.mode, 'rename');
  assert.equal(res.runner.lockProtocol.release.released, false);
  assert.equal(probeCalls, 1, 'preLock 探针失败后不得重跑/继续');
  assert.deepEqual(tracked.calls.map((c) => c.name), ['prepareWindow'], '锁未建立不得调用窗内臂');
  assert.equal(fs.existsSync(team.lockPath), false, '探针失败不得创建 chrome.lock');
  assert.deepEqual(releasedLockFiles(team.teamDir), [], '不得有已释放锁文件');
  assert.equal(runtime.fsCalls.openSync.filter((c) => c.flags === 'wx').length, 0);
  assert.equal(outcomeCalled, 0);
});

test('m421 launcher: runnerFn spy receives assembled lock callbacks/drivers/outcome; runner throw is fail-closed', async (t) => {
  const team = makeTempTeam(t, 'm421-launch-spy-');
  const tracked = makeTrackedDrivers(makeRunnerDeps());
  const spyCallbacks = makeFakeCallbacks({ probeBaseline: 77 });
  const captured = [];
  const fakeRunnerResult = {
    dryRun: true, executed: false, stage: 'dry-run', ok: true, windowValid: false,
    formalPass: false, overallPass: false, exitCode: 0, errors: [], warnings: [],
  };
  const res = await runM1FormalWindowLaunch({
    teamDir: team.teamDir,
    generatedAt: FIXED_GENERATED_AT,
    drivers: tracked.drivers,
    callbacks: spyCallbacks,
    outcomeFacts: makeOutcomeFacts(),
    lock: { healthPollMs: 0, drainPollMs: 10000, drainMaxMs: 20000, token: TOKEN, pid: 4321 },
    runnerFn: async (options) => {
      captured.push(options);
      return fakeRunnerResult;
    },
  });
  assert.equal(captured.length, 1);
  assert.equal(res.ok, true);
  assert.equal(res.exitCode, 0);
  assert.equal(res.runner, fakeRunnerResult);
  const options = captured[0];
  assert.equal(options.dryRun, true);
  assert.equal(options.teamDir, path.resolve(team.teamDir));
  assert.equal(options.lock.probeChrome, spyCallbacks.probeChrome);
  assert.equal(options.lock.runProbes, spyCallbacks.runProbes);
  assert.equal(options.lock.runHostLoad, spyCallbacks.runHostLoad);
  assert.equal(options.lock.runOuterProbe, spyCallbacks.runOuterProbe);
  assert.equal(options.lock.probeBaseline, 77);
  assert.equal(options.lock.token, TOKEN);
  assert.equal(options.lock.owner, 'audit-m1-formal-launcher');
  assert.equal(options.lock.task, 'M1');
  assert.equal(typeof options.drivers.prepareWindow, 'function');
  assert.equal(typeof options.windowOutcome, 'object');
  assert.equal(options.windowOutcome.browserRootPid, 4321);
  assert.equal('thresholds' in options, false);
  assert.equal('windowPolicy' in options, false);

  const thrown = await runM1FormalWindowLaunch({
    teamDir: team.teamDir,
    drivers: tracked.drivers,
    callbacks: makeFakeCallbacks(),
    runnerFn: async () => { throw new Error('runner exploded'); },
  });
  assertDeepFrozen(thrown);
  assert.equal(thrown.ok, false);
  assert.equal(thrown.exitCode, 1);
  assert.equal(thrown.stage, 'runner');
  assert.equal(thrown.runner, null);
  assert.ok(thrown.errors.some((e) => e.code === 'runner-threw'));
});

test('m421 launcher: input pipeline binds M379/delegated official golden arm + outcomeFacts and plans ready', async (t) => {
  const team = makeTempTeam(t, 'm421-launch-input-');
  const manifest = makeEnvManifest();
  const deps = makeRunnerDeps(manifest);
  const fakeArm = { goldenKind: 'official-golden', goldenProvenance: 'official-chrome', marker: 'launcher-delegated' };
  let metricsCalls = 0;
  const input = {
    ...cloneJson(deps),
    prepare: {
      envFacts: makeEnvFacts(),
      environment: cloneJson(deps.prepare.environment),
      evidenceLayers: cloneJson(deps.prepare.evidenceLayers),
      disclosure: cloneJson(deps.prepare.disclosure),
    },
    vsChrome: {
      officialGoldenRun: {
        corpusDir: 'C:/fake/official-golden',
        candidates: [{ scene: 'battle', dpr: 1, path: 'C:/fake/b.png' }],
        pixelmatch: () => 0,
      },
    },
    outcomeFacts: makeOutcomeFacts(),
  };
  const res = await runM1FormalWindowLaunch({
    teamDir: team.teamDir,
    generatedAt: FIXED_GENERATED_AT,
    input,
    runOfficialGoldenMetrics: () => {
      metricsCalls += 1;
      return { arm: fakeArm };
    },
    callbacks: makeFakeCallbacks(),
  });
  assertDeepFrozen(res);
  assert.equal(metricsCalls, 1);
  assert.equal(res.ok, true, JSON.stringify(res.errors));
  assert.equal(res.dryRun, true);
  assert.equal(res.runner.plan.ok, true);
  assert.equal(res.runner.plan.drivers.source, 'driverDeps');
  assert.equal(res.runner.plan.drivers.ready, true);
  assert.equal(res.runner.plan.ready, true, JSON.stringify(res.runner.plan.missing));
  assert.equal(res.drivers.source, 'input');
  assert.equal(res.windowOutcome.source, 'input');
  assert.equal(res.windowOutcome.provided, true);
  assert.equal(res.windowOutcome.complete, true);
  assert.equal(res.runner.plan.windowOutcome.provided, true);
});

test('m421 launcher: buildM1FormalWindowLaunchPlan does not call runnerFn; incomplete split lock target is caught by M388 preflight', async () => {
  let runnerCalls = 0;
  const lockPath = path.join(os.tmpdir(), 'only-lock-m421', 'chrome.lock');
  const drivers = makeTrackedDrivers(makeRunnerDeps()).drivers;
  const plan = await buildM1FormalWindowLaunchPlan({
    lockPath,
    drivers,
    callbacks: makeFakeCallbacks(),
    runnerFn: async () => { runnerCalls += 1; return {}; },
  });
  assert.equal(plan.ok, true);
  assert.equal(runnerCalls, 0);
  assert.equal(plan.runnerOptions.dryRun, true);
  assert.equal(plan.runnerOptions.lockPath, lockPath);
  assert.equal('slotsDir' in plan.runnerOptions, false);

  const res = await runM1FormalWindowLaunch({
    lockPath,
    drivers,
    callbacks: makeFakeCallbacks(),
  });
  assert.equal(res.ok, true, 'dry-run 计划只反映配置错误；缺锁路径在 plan.missing 中');
  assert.equal(res.exitCode, 0);
  assert.equal(res.stage, 'dry-run');
  assert.equal(res.runner.plan.ready, false);
  assert.equal(res.runner.plan.ok, true);
  assert.ok(res.runner.plan.missing.lock.some((m) => m.id === 'lock-paths'), JSON.stringify(res.runner.plan.missing.lock));

  const exec = await runM1FormalWindowLaunch({
    dryRun: false,
    lockPath,
    drivers,
    callbacks: makeFakeCallbacks(),
  });
  assert.equal(exec.ok, false);
  assert.equal(exec.exitCode, 2, '--run 预检拒绝不完整锁目标（无 slotsDir），零落盘零建锁');
  assert.equal(exec.stage, 'preflight');
  assert.ok(exec.errors.some((e) => e.code === 'missing-lock-config'), JSON.stringify(exec.errors));
  assert.ok(exec.runner);
  assert.equal(exec.runner.stage, 'preflight');
  assert.equal(exec.runner.executed, false);
  assert.equal(exec.runner.exitCode, 2);
  assert.equal(fs.existsSync(path.dirname(lockPath)), false, '预检失败不得创建锁目录');
});
