import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  CLEAN_WINDOW_VERSION,
  CLEAN_WINDOW_DEFAULTS,
  parseLockContent,
  formatLockContent,
  readLockFile,
  lockMatchesOwner,
  createExclusiveLock,
  releaseExclusiveLock,
  listActiveSlots,
  countActiveSlots,
  isChromeProcessName,
  countChromeProcesses,
  computeOwnChromeProcessClosure,
  computeForeignChromeCount,
  normalizeChromeProbeResult,
  drainForExclusiveLock,
  waitForChromeZero,
  aggregateProbeValues,
  evaluateProbeDeviation,
  computeWindowValid,
  runCleanWindow,
} from '../../tools/harness/clean-window.mjs';

function makeTempTeam() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'audit-clean-window-'));
  const teamDir = path.join(root, '.team');
  const slotsDir = path.join(teamDir, 'slots');
  fs.mkdirSync(slotsDir, { recursive: true });
  const lockPath = path.join(teamDir, 'chrome.lock');
  return {
    root,
    teamDir,
    slotsDir,
    lockPath,
    cleanup: () => fs.rmSync(root, { recursive: true, force: true }),
  };
}

function makeClock(start = 1000000) {
  let t = start;
  return {
    now: () => t,
    sleep: async (ms) => { t += ms; },
    advance: (ms) => { t += ms; },
    time: () => t,
  };
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function makeValidRecord(overrides = {}) {
  return {
    drainTimedOut: false,
    slotsBeforeLock: 0,
    preSlotsBeforeLock: 0,
    preChromeCount: 0,
    lockCreatedByWrapper: true,
    lockHeldThroughout: true,
    lockMissingDuringRunCount: 0,
    lockReleased: true,
    lockExistsAfterRelease: false,
    postChromeCount: 0,
    postSlotsBeforeRelease: 0,
    openContextsAfterClose: 0,
    contextsOpenAtEnd: 0,
    foreignChromeMax: 0,
    foreignProbeInvalid: false,
    foreignLockDetected: false,
    scriptExitCode: 0,
    fatalError: false,
    pageErrorsTotal: 0,
    preLockProbePass: true,
    preWindowDrift: 0.02,
    postWindowDrift: 0.08,
    prePostDriftThreshold: 0.25,
    probesPass: true,
    loadAvgMaxPct: 25,
    loadMaxPct: 60,
    allLoadsOk: true,
    ...overrides,
  };
}

function baseRunOptions(team, clock, probeChrome, overrides = {}) {
  return {
    teamDir: team.teamDir,
    owner: 'audit-test',
    task: 'm0b-unit',
    pid: 4321,
    token: 'tok-0123456789abcdef',
    now: clock.now,
    sleep: clock.sleep,
    probeChrome,
    probeBaseline: 100,
    runProbes: async (phase) => ({ preLock: 100, preWindow: 98, postWindow: 92 }[phase]),
    drainConsecutiveClean: 1,
    drainMinCleanIntervalMs: 0,
    drainPollMs: 100,
    drainMaxMs: 1000,
    postChromeWaitMs: 300,
    postChromePollMs: 100,
    ...overrides,
  };
}

function defaultChildResult(extra = {}) {
  return {
    exitCode: 0,
    openContextsAfterClose: 0,
    contextsOpenAtEnd: 0,
    pageErrorsTotal: 0,
    hostLoadSamples: [20, 25],
    ...extra,
  };
}

function baseOkChild(team, clock, probeChrome, childExtras = {}, optionExtras = {}) {
  return runCleanWindow(baseRunOptions(team, clock, probeChrome, {
    runChild: async (ctx) => {
      await ctx.sampleHealth('mid-run');
      return defaultChildResult(childExtras);
    },
    ...optionExtras,
  }));
}

// ---------------------------------------------------------------------------
// 锁文件读写与原子创建 / 按 token 释放
// ---------------------------------------------------------------------------

test('parseLockContent / formatLockContent / lockMatchesOwner：key=value 与 JSON 形式，pid+token 双校验', () => {
  const lock = {
    owner: 'audit',
    task: 'm0b',
    pid: 1234,
    token: 'abc123',
    startIso: '2026-12-24T00:00:00.000Z',
    quiet: 1,
    slotsBeforeLock: 0,
    chromeBeforeLock: 0,
  };
  const formatted = formatLockContent(lock);
  const parsed = parseLockContent(formatted);
  assert.equal(parsed.owner, 'audit');
  assert.equal(parsed.task, 'm0b');
  assert.equal(parsed.pid, 1234);
  assert.equal(parsed.token, 'abc123');
  assert.equal(parsed.quiet, 1);
  assert.equal(parsed.slotsBeforeLock, 0);
  assert.equal(parsed.chromeBeforeLock, 0);
  assert.equal(lockMatchesOwner(parsed, { pid: 1234, token: 'abc123' }), true);
  assert.equal(lockMatchesOwner(parsed, { pid: 1234, token: 'wrong' }), false);
  assert.equal(lockMatchesOwner(parsed, { pid: 9999, token: 'abc123' }), false);
  assert.equal(lockMatchesOwner(parsed, { pid: 1234, token: '' }), false);
  assert.equal(lockMatchesOwner(parsed, null), false);

  const fromJson = parseLockContent(JSON.stringify({ owner: 'a', task: 't', pid: 7, token: 'tok', quiet: 1 }));
  assert.equal(fromJson.pid, 7);
  assert.equal(fromJson.token, 'tok');
  assert.equal(lockMatchesOwner(fromJson, { pid: 7, token: 'tok' }), true);

  assert.equal(parseLockContent(''), null);
  assert.equal(parseLockContent('not a lock'), null);
  assert.equal(parseLockContent('{bad json'), null);
  assert.equal(parseLockContent(null), null);
  assert.equal(CLEAN_WINDOW_VERSION, 1);
});

test('createExclusiveLock wx 原子创建 + releaseExclusiveLock 按 pid/token 改名释放，不碰外来锁', () => {
  const team = makeTempTeam();
  try {
    const created = createExclusiveLock({
      lockPath: team.lockPath,
      owner: 'audit',
      task: 'unit',
      pid: 2222,
      token: 'token-A',
      now: () => 5000,
      slotsBeforeLock: 0,
      chromeBeforeLock: 0,
    });
    assert.equal(created.ok, true);
    assert.equal(created.code, 'LOCK_CREATED');
    assert.equal(created.token, 'token-A');
    assert.equal(created.startIso, new Date(5000).toISOString());
    const read = readLockFile(team.lockPath);
    assert.equal(read.exists, true);
    assert.equal(read.lock.pid, 2222);
    assert.equal(read.lock.token, 'token-A');
    assert.equal(read.lock.quiet, 1);
    assert.equal(read.lock.owner, 'audit');
    assert.equal(read.lock.task, 'unit');
    assert.equal(lockMatchesOwner(read.lock, { pid: 2222, token: 'token-A' }), true);

    // 再次 wx 创建必须失败且不覆盖原内容
    const originalContent = fs.readFileSync(team.lockPath, 'utf8');
    const second = createExclusiveLock({ lockPath: team.lockPath, owner: 'other', task: 'x', pid: 3333, token: 'token-B' });
    assert.equal(second.ok, false);
    assert.equal(second.code, 'LOCK_EXISTS');
    assert.equal(fs.readFileSync(team.lockPath, 'utf8'), originalContent);

    // 错误 token / pid 不得释放或改名外来锁
    const wrongToken = releaseExclusiveLock({ lockPath: team.lockPath, pid: 2222, token: 'token-B', now: () => 6000 });
    assert.equal(wrongToken.released, false);
    assert.equal(wrongToken.code, 'FOREIGN_LOCK');
    assert.equal(wrongToken.foreignLock, true);
    assert.equal(wrongToken.lockExistsAfterRelease, true);
    assert.equal(fs.readFileSync(team.lockPath, 'utf8'), originalContent);

    const wrongPid = releaseExclusiveLock({ lockPath: team.lockPath, pid: 9999, token: 'token-A', now: () => 6000 });
    assert.equal(wrongPid.released, false);
    assert.equal(wrongPid.code, 'FOREIGN_LOCK');
    assert.equal(fs.existsSync(team.lockPath), true);

    // 正确 token+pid：改名释放（非删除）
    const released = releaseExclusiveLock({ lockPath: team.lockPath, pid: 2222, token: 'token-A', now: () => 7000 });
    assert.equal(released.released, true);
    assert.equal(released.code, 'RELEASED');
    assert.equal(released.lockExistsAfterRelease, false);
    assert.equal(fs.existsSync(team.lockPath), false);
    assert.match(released.releasedPath, /chrome\.lock\.released-7000$/);
    assert.equal(fs.existsSync(released.releasedPath), true);
    assert.equal(parseLockContent(fs.readFileSync(released.releasedPath, 'utf8')).token, 'token-A');

    // 再次释放：锁已不存在
    const missing = releaseExclusiveLock({ lockPath: team.lockPath, pid: 2222, token: 'token-A', now: () => 8000 });
    assert.equal(missing.released, false);
    assert.equal(missing.code, 'LOCK_MISSING');
    assert.equal(missing.lockExistsAfterRelease, false);

    // 随机 token 足够长且唯一
    const t1 = createExclusiveLock({ lockPath: team.lockPath });
    assert.equal(t1.ok, true);
    assert.match(t1.token, /^[0-9a-f]{32}$/);
    const token1 = t1.token;
    const l2 = path.join(team.teamDir, 'other.lock');
    const t2 = createExclusiveLock({ lockPath: l2 });
    assert.notEqual(t2.token, token1);

    // 可选 delete 模式
    const del = releaseExclusiveLock({ lockPath: team.lockPath, pid: t1.pid, token: t1.token, mode: 'delete', now: () => 9000 });
    assert.equal(del.released, true);
    assert.equal(del.mode, 'delete');
    assert.equal(fs.existsSync(team.lockPath), false);
  } finally {
    team.cleanup();
  }
});

test('listActiveSlots / countActiveSlots：过滤 released / README / V5-CLEANUP / 隐藏与目录', () => {
  const team = makeTempTeam();
  try {
    assert.deepEqual(listActiveSlots(team.slotsDir), []);
    assert.equal(countActiveSlots(path.join(team.root, 'missing')), 0);
    fs.writeFileSync(path.join(team.slotsDir, 'slot-a-101.lock'), 'owner=a');
    fs.writeFileSync(path.join(team.slotsDir, 'slot-b-202.lock'), 'owner=b');
    fs.writeFileSync(path.join(team.slotsDir, 'released-slot-c-303.lock'), 'old');
    fs.writeFileSync(path.join(team.slotsDir, 'chrome.lock.released-999'), 'old');
    fs.writeFileSync(path.join(team.slotsDir, 'README.md'), '# readme');
    fs.writeFileSync(path.join(team.slotsDir, 'V5-CLEANUP-20261224.md'), 'cleanup');
    fs.writeFileSync(path.join(team.slotsDir, '.hidden'), 'x');
    fs.mkdirSync(path.join(team.slotsDir, 'subdir'));
    const active = listActiveSlots(team.slotsDir);
    assert.deepEqual(active, ['slot-a-101.lock', 'slot-b-202.lock']);
    assert.equal(countActiveSlots(team.slotsDir), 2);
  } finally {
    team.cleanup();
  }
});

// ---------------------------------------------------------------------------
// 进程树闭包 / foreign chrome / probes
// ---------------------------------------------------------------------------

test('chrome 进程名/树闭包/foreign 计算：crashpad 子进程计入 own，foreign = total - own', () => {
  assert.equal(isChromeProcessName('chrome.exe'), true);
  assert.equal(isChromeProcessName('C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'), true);
  assert.equal(isChromeProcessName('chromium'), true);
  assert.equal(isChromeProcessName('Google Chrome'), true);
  assert.equal(isChromeProcessName('node.exe'), false);
  assert.equal(isChromeProcessName(''), false);
  assert.equal(isChromeProcessName(null), false);

  const processes = [
    { pid: 100, ppid: 1, name: 'chrome.exe' },
    { pid: 101, ppid: 100, name: 'chrome.exe' },
    { pid: 102, ppid: 100, name: 'chrome.exe' }, // crashpad / --type=...
    { pid: 103, ppid: 102, name: 'chrome.exe' }, // 孙进程
    { pid: 200, ppid: 1, name: 'chrome.exe' }, // 外来 chrome
    { pid: 300, ppid: 1, name: 'node.exe' },
  ];
  assert.equal(countChromeProcesses(processes), 5);
  const own = computeOwnChromeProcessClosure(processes, 100);
  assert.deepEqual(own.pids.slice().sort((a, b) => a - b), [100, 101, 102, 103]);
  assert.equal(own.count, 4);
  assert.equal(computeForeignChromeCount({ totalChrome: 5, ownChrome: own.count }), 1);
  assert.equal(computeForeignChromeCount({ totalChrome: 4, ownChrome: 4 }), 0);
  assert.equal(computeForeignChromeCount({ totalChrome: 5, ownChrome: 6 }), null, 'own>total 不得静默夹成 0');
  assert.equal(computeForeignChromeCount({ totalChrome: -1, ownChrome: 0 }), null);
  assert.equal(computeOwnChromeProcessClosure(processes, null).count, 0);

  assert.deepEqual(normalizeChromeProbeResult(0), { valid: true, totalChrome: 0, ownChrome: 0, foreignChrome: 0 });
  assert.deepEqual(normalizeChromeProbeResult(3), { valid: true, totalChrome: 3, ownChrome: 0, foreignChrome: 3 });
  assert.deepEqual(normalizeChromeProbeResult(3, { ownChrome: 3 }), { valid: true, totalChrome: 3, ownChrome: 3, foreignChrome: 0 });
  const fromProcs = normalizeChromeProbeResult(processes, { rootPid: 100 });
  assert.equal(fromProcs.valid, true);
  assert.equal(fromProcs.totalChrome, 5);
  assert.equal(fromProcs.ownChrome, 4);
  assert.equal(fromProcs.foreignChrome, 1);
  assert.deepEqual(normalizeChromeProbeResult({ totalChrome: 4, ownChrome: 4 }), { valid: true, totalChrome: 4, ownChrome: 4, foreignChrome: 0 });
  assert.deepEqual(normalizeChromeProbeResult({ totalChrome: 4, foreignChrome: 1 }), { valid: true, totalChrome: 4, ownChrome: 3, foreignChrome: 1 });
  assert.equal(normalizeChromeProbeResult(null).valid, false);
  assert.equal(normalizeChromeProbeResult(-1).valid, false);
});

test('aggregateProbeValues / evaluateProbeDeviation：median 聚合与 ±25% / ±20% 漂移判定', () => {
  assert.equal(aggregateProbeValues([100, 90, 95], 'median'), 95);
  assert.equal(aggregateProbeValues([100, 90], 'median'), 95);
  assert.equal(aggregateProbeValues([100, 90, 95], 'mean'), 95);
  assert.equal(aggregateProbeValues([100, 90, 95], 'min'), 90);
  assert.equal(aggregateProbeValues([100, 90, 95], 'max'), 100);
  assert.equal(aggregateProbeValues([100, 90, 95], 'first'), 100);
  assert.equal(aggregateProbeValues([], 'median'), null);
  assert.equal(aggregateProbeValues([100, NaN], 'median'), null);
  assert.equal(aggregateProbeValues([100, 'x'], 'median'), null);
  assert.throws(() => aggregateProbeValues([1], 'bogus'), /unknown probe aggregate/);

  const d125 = evaluateProbeDeviation(125, 100);
  assert.equal(d125.ratio, 1.25);
  assert.ok(Math.abs(d125.deviation - 0.25) < 1e-12);
  assert.ok(Math.abs(d125.deviationPct - 25) < 1e-12);
  assert.equal(d125.within25, true);
  assert.equal(evaluateProbeDeviation(125.01, 100).within25, false);
  assert.equal(evaluateProbeDeviation(75, 100).within25, true);
  assert.equal(evaluateProbeDeviation(74, 100).within25, false);
  assert.equal(evaluateProbeDeviation(0, 100), null);
  assert.equal(evaluateProbeDeviation(-5, 100), null);
  assert.equal(evaluateProbeDeviation(100, 0), null);
  assert.equal(evaluateProbeDeviation(NaN, 100), null);
});

// ---------------------------------------------------------------------------
// drain / waitForChromeZero
// ---------------------------------------------------------------------------

test('drainForExclusiveLock：干净首轮即通过；lock 存在/槽存在/chrome 非零均阻塞；onSample 回调可模拟槽释放', async () => {
  const team = makeTempTeam();
  try {
    const clock = makeClock();
    const clean = await drainForExclusiveLock({
      teamDir: team.teamDir,
      probeChrome: async () => 0,
      now: clock.now,
      sleep: clock.sleep,
      requiredConsecutiveClean: 1,
      minCleanIntervalMs: 0,
      pollIntervalMs: 100,
      maxWaitMs: 500,
    });
    assert.equal(clean.ok, true);
    assert.equal(clean.drainTimedOut, false);
    assert.equal(clean.samples.length, 1);
    assert.equal(clean.samples[0].lockExists, false);
    assert.equal(clean.samples[0].activeSlots, 0);
    assert.equal(clean.samples[0].chromeProcs, 0);

    // 预置 chrome.lock：必须超时，绝不自行删锁
    fs.writeFileSync(team.lockPath, 'owner=foreign; pid=1; token=abc\n');
    const clock2 = makeClock();
    const blockedLock = await drainForExclusiveLock({
      teamDir: team.teamDir,
      probeChrome: async () => 0,
      now: clock2.now,
      sleep: clock2.sleep,
      requiredConsecutiveClean: 1,
      minCleanIntervalMs: 0,
      pollIntervalMs: 100,
      maxWaitMs: 300,
    });
    assert.equal(blockedLock.ok, false);
    assert.equal(blockedLock.code, 'DRAIN_TIMEOUT');
    assert.equal(blockedLock.drainTimedOut, true);
    assert.ok(blockedLock.samples.length >= 4);
    assert.ok(blockedLock.samples.every((s) => s.lockExists === true));
    assert.equal(fs.readFileSync(team.lockPath, 'utf8'), 'owner=foreign; pid=1; token=abc\n');
    fs.rmSync(team.lockPath);

    // 槽在第一轮样本回调中释放，requiredConsecutiveClean=2 需要连续两轮干净
    const slotFile = path.join(team.slotsDir, 'slot-other-99.lock');
    fs.writeFileSync(slotFile, 'owner=other');
    const clock3 = makeClock();
    const slotReleased = await drainForExclusiveLock({
      teamDir: team.teamDir,
      probeChrome: async () => 0,
      now: clock3.now,
      sleep: clock3.sleep,
      requiredConsecutiveClean: 2,
      minCleanIntervalMs: 100,
      pollIntervalMs: 100,
      maxWaitMs: 1000,
      onSample: (sample) => {
        if (sample.round === 0) fs.rmSync(slotFile);
      },
    });
    assert.equal(slotReleased.ok, true);
    assert.equal(slotReleased.samples.length, 3);
    assert.equal(slotReleased.samples[0].activeSlots, 1);
    assert.equal(slotReleased.samples[1].activeSlots, 0);
    assert.equal(slotReleased.samples[2].activeSlots, 0);

    // chrome 进程数先 2 后 0：连续两轮干净
    const clock4 = makeClock();
    const seq = [2, 0, 0];
    let idx = 0;
    const chromeDrained = await drainForExclusiveLock({
      teamDir: team.teamDir,
      probeChrome: async () => seq[Math.min(idx++, seq.length - 1)],
      now: clock4.now,
      sleep: clock4.sleep,
      requiredConsecutiveClean: 2,
      minCleanIntervalMs: 100,
      pollIntervalMs: 100,
      maxWaitMs: 1000,
    });
    assert.equal(chromeDrained.ok, true);
    assert.deepEqual(chromeDrained.samples.map((s) => s.chromeProcs), [2, 0, 0]);

    // probe 抛错 → 视为非零阻塞到超时
    const clock5 = makeClock();
    const throwing = await drainForExclusiveLock({
      teamDir: team.teamDir,
      probeChrome: async () => { throw new Error('probe failed'); },
      now: clock5.now,
      sleep: clock5.sleep,
      requiredConsecutiveClean: 1,
      minCleanIntervalMs: 0,
      pollIntervalMs: 100,
      maxWaitMs: 200,
    });
    assert.equal(throwing.ok, false);
    assert.ok(throwing.samples.every((s) => s.chromeProcs === null && s.chromeProbeValid === false));

    await assert.rejects(() => drainForExclusiveLock({ teamDir: team.teamDir }), /probeChrome/);
  } finally {
    team.cleanup();
  }
});

test('waitForChromeZero：初值 0 立即成功；轮询归零；超时保持非零；非法探针失败', async () => {
  const clock = makeClock();
  const zero = await waitForChromeZero({ probeChrome: async () => 0, now: clock.now, sleep: clock.sleep, initialCount: 0 });
  assert.equal(zero.ok, true);
  assert.equal(zero.count, 0);
  assert.equal(zero.attempts, 1);
  assert.equal(zero.waitedMs, 0);

  const clock2 = makeClock();
  const seq = [1, 0];
  let i = 0;
  const polled = await waitForChromeZero({
    probeChrome: async () => seq[Math.min(i++, seq.length - 1)],
    initialCount: 2,
    maxWaitMs: 500,
    pollIntervalMs: 100,
    now: clock2.now,
    sleep: clock2.sleep,
  });
  assert.equal(polled.ok, true);
  assert.equal(polled.count, 0);
  assert.equal(polled.attempts, 3);
  assert.equal(polled.waitedMs, 200);
  assert.equal(polled.timedOut, false);

  const clock3 = makeClock();
  const timedOut = await waitForChromeZero({
    probeChrome: async () => 1,
    initialCount: 2,
    maxWaitMs: 200,
    pollIntervalMs: 100,
    now: clock3.now,
    sleep: clock3.sleep,
  });
  assert.equal(timedOut.ok, false);
  assert.equal(timedOut.timedOut, true);
  assert.equal(timedOut.count, 1);
  assert.equal(timedOut.waitedMs, 200);

  const clock4 = makeClock();
  const invalid = await waitForChromeZero({
    probeChrome: async () => null,
    maxWaitMs: 0,
    pollIntervalMs: 100,
    now: clock4.now,
    sleep: clock4.sleep,
  });
  assert.equal(invalid.ok, false);
  assert.equal(invalid.count, null);
  assert.equal(invalid.probeError, 'INVALID_PROBE');
});

// ---------------------------------------------------------------------------
// computeWindowValid：docs/06 §4.3 全条件
// ---------------------------------------------------------------------------

test('computeWindowValid：有效记录通过；逐项破坏任一硬条件必为 false；缺字段/null 不放行', () => {
  const base = makeValidRecord();
  const ok = computeWindowValid(base);
  assert.equal(ok.windowValid, true, JSON.stringify(ok.failed));
  assert.equal(ok.failed.length, 0);
  assert.equal(ok.reasons.length, 0);
  for (const name of [
    'drainTimedOut', 'slotsBeforeLock', 'preSlotsBeforeLock', 'preChromeCount',
    'lockCreatedByWrapper', 'lockHeldThroughout', 'lockMissingDuringRunCount',
    'lockReleased', 'lockExistsAfterRelease', 'postChromeCount', 'postSlotsBeforeRelease',
    'openContextsAfterClose', 'contextsOpenAtEnd', 'foreignChromeMax', 'foreignProbeInvalid',
    'foreignLockDetected', 'scriptExitCode',
    'fatalError', 'pageErrorsTotal', 'preLockProbePass', 'preWindowDrift', 'postWindowDrift',
    'prePostDriftMax', 'probesPass', 'loadAvgMaxPct', 'allLoadsOk',
  ]) {
    assert.ok(name in ok.conditions, `conditions 缺少 ${name}`);
  }

  const mutations = [
    ['drainTimedOut', true],
    ['slotsBeforeLock', 1],
    ['preSlotsBeforeLock', 1],
    ['preChromeCount', 1],
    ['lockCreatedByWrapper', false],
    ['lockHeldThroughout', false],
    ['lockMissingDuringRunCount', 1],
    ['lockReleased', false],
    ['lockExistsAfterRelease', true],
    ['postChromeCount', 1],
    ['postSlotsBeforeRelease', 1],
    ['openContextsAfterClose', 1],
    ['contextsOpenAtEnd', 1],
    ['foreignChromeMax', 1],
    ['foreignChromeMax', null],
    ['foreignProbeInvalid', true],
    ['foreignProbeInvalid', null],
    ['foreignLockDetected', true],
    ['scriptExitCode', 1],
    ['scriptExitCode', null],
    ['fatalError', true],
    ['pageErrorsTotal', 1],
    ['preLockProbePass', false],
    ['probesPass', false],
    ['probesPass', null],
    ['preWindowDrift', 0.26],
    ['postWindowDrift', 0.26],
    ['preWindowDrift', null],
    ['loadAvgMaxPct', 60],
    ['loadAvgMaxPct', null],
    ['loadAvgMaxPct', NaN],
    ['allLoadsOk', false],
  ];
  for (const [key, value] of mutations) {
    const res = computeWindowValid({ ...base, [key]: value });
    assert.equal(res.windowValid, false, `${key}=${JSON.stringify(value)} 应判 false`);
    assert.ok(res.failed.includes(key) || (key === 'preWindowDrift' && res.failed.includes('prePostDriftMax')) || key === 'loadAvgMaxPct', `failed=${res.failed}`);
  }

  // 缺字段 / undefined 不放行
  for (const key of ['drainTimedOut', 'preChromeCount', 'lockHeldThroughout', 'lockReleased', 'postChromeCount', 'foreignChromeMax', 'foreignProbeInvalid', 'scriptExitCode', 'probesPass', 'loadAvgMaxPct', 'allLoadsOk']) {
    const rec = { ...base };
    delete rec[key];
    assert.equal(computeWindowValid(rec).windowValid, false, `缺 ${key} 应 false`);
  }

  // preLockProbePass 可省略（未跑锁前探针时）
  const noPreLock = { ...base };
  delete noPreLock.preLockProbePass;
  assert.equal(computeWindowValid(noPreLock).windowValid, true);
  // 阈值可显式覆盖
  assert.equal(computeWindowValid({ ...base, prePostDriftThreshold: 0.05 }).windowValid, false);
  // 边界：漂移恰为 0.25 通过，load 恰为 59.999 通过（严格 <60）
  const boundary = computeWindowValid({ ...base, preWindowDrift: 0.25, postWindowDrift: 0.25, loadAvgMaxPct: 59.999 });
  assert.equal(boundary.windowValid, true, JSON.stringify(boundary.failed));
});

// ---------------------------------------------------------------------------
// runCleanWindow 集成（临时目录 + 假 child/probes）
// ---------------------------------------------------------------------------

test('runCleanWindow 必须显式提供 teamDir / probeChrome / runChild，拒绝默认访问真实 .team', async () => {
  await assert.rejects(() => runCleanWindow({ probeChrome: async () => 0, runChild: async () => ({ exitCode: 0 }) }), /teamDir/);
  const team = makeTempTeam();
  try {
    await assert.rejects(() => runCleanWindow({ teamDir: team.teamDir, runChild: async () => ({ exitCode: 0 }) }), /probeChrome/);
    await assert.rejects(() => runCleanWindow({ teamDir: team.teamDir, probeChrome: async () => 0 }), /runChild/);
    assert.equal(fs.existsSync(team.lockPath), false);
  } finally {
    team.cleanup();
  }
});

test('runCleanWindow 干净窗全绿：排空→wx 建锁→假 child→探针/负载→改名释放→windowValid=true', async () => {
  const team = makeTempTeam();
  try {
    const clock = makeClock(500000);
    const probeChrome = async () => ({ totalChrome: 0, ownChrome: 0 });
    let childCtx = null;
    const res = await runCleanWindow(baseRunOptions(team, clock, probeChrome, {
      runChild: async (ctx) => {
        childCtx = ctx;
        assert.equal(fs.existsSync(team.lockPath), true, 'child 运行时锁必须存在');
        const parsed = parseLockContent(fs.readFileSync(team.lockPath, 'utf8'));
        assert.equal(parsed.token, 'tok-0123456789abcdef');
        assert.equal(parsed.pid, 4321);
        await ctx.sampleHealth('mid-run');
        return defaultChildResult({ hostLoadSamples: [20, 25] });
      },
    }));
    assert.equal(res.aborted, null);
    assert.equal(res.windowValid, true, JSON.stringify(res.outerMeta.windowValidFailed));
    assert.equal(res.ok, true);
    assert.ok(childCtx);
    assert.equal(childCtx.lockPath, team.lockPath);
    assert.equal(childCtx.slotsDir, team.slotsDir);
    const meta = res.outerMeta;
    assert.equal(meta.drainTimedOut, false);
    assert.equal(meta.slotsBeforeLock, 0);
    assert.equal(meta.preSlotsBeforeLock, 0);
    assert.equal(meta.preChromeCount, 0);
    assert.equal(meta.lockCreatedByWrapper, true);
    assert.equal(meta.lockHeldThroughout, true);
    assert.equal(meta.lockMissingDuringRunCount, 0);
    assert.equal(meta.lockReleased, true);
    assert.equal(meta.lockExistsAfterRelease, false);
    assert.equal(meta.postChromeCount, 0);
    assert.equal(meta.postSlotsBeforeRelease, 0);
    assert.equal(meta.openContextsAfterClose, 0);
    assert.equal(meta.contextsOpenAtEnd, 0);
    assert.equal(meta.foreignChromeMax, 0);
    assert.equal(meta.foreignProbeInvalid, false);
    assert.equal(meta.scriptExitCode, 0);
    assert.equal(meta.fatalError, false);
    assert.equal(meta.pageErrorsTotal, 0);
    assert.equal(meta.probesPass, true);
    assert.ok(Math.abs(meta.preLockProbeDrift) < 1e-12);
    assert.ok(Math.abs(meta.preWindowDrift - 0.02) < 1e-12);
    assert.ok(Math.abs(meta.postWindowDrift - 0.08) < 1e-12);
    assert.ok(Math.abs(meta.prePostDriftMax - 0.08) < 1e-12);
    assert.ok(Math.abs(meta.prePostDriftMaxPct - 8) < 1e-12);
    assert.equal(meta.allLoadsOk, true);
    assert.equal(meta.loadAvgMaxPct, 25);
    assert.equal(meta.windowValid, true);
    assert.deepEqual(meta.windowValidFailed, []);
    assert.equal(fs.existsSync(team.lockPath), false);
    const released = fs.readdirSync(team.teamDir).filter((n) => n.startsWith('chrome.lock.released-'));
    assert.equal(released.length, 1, '释放必须改名而非删除');
    assert.equal(parseLockContent(fs.readFileSync(path.join(team.teamDir, released[0]), 'utf8')).token, 'tok-0123456789abcdef');
    // 仅临时目录内有文件，slots 未污染
    assert.equal(countActiveSlots(team.slotsDir), 0);
    // outerMeta 可被独立 computeWindowValid 复算
    assert.equal(computeWindowValid(meta).windowValid, true);
    // 负载来自 runHostLoad 也可通过
    const team2 = makeTempTeam();
    try {
      const res2 = await runCleanWindow(baseRunOptions(team2, makeClock(), probeChrome, {
        runHostLoad: async () => 30,
        runChild: async () => defaultChildResult({ hostLoadSamples: undefined }),
      }));
      assert.equal(res2.windowValid, true, JSON.stringify(res2.outerMeta.windowValidFailed));
      assert.deepEqual(res2.outerMeta.loadSamples, [30]);
      assert.equal(res2.outerMeta.allLoadsOk, true);
    } finally {
      team2.cleanup();
    }
  } finally {
    team.cleanup();
  }
});

test('runCleanWindow：锁前探针失败直接中止且不建锁；pre/post 漂移超 25% 判 windowValid=false', async () => {
  const team = makeTempTeam();
  try {
    const clock = makeClock();
    const probeChrome = async () => ({ totalChrome: 0, ownChrome: 0 });
    const preFail = await runCleanWindow(baseRunOptions(team, clock, probeChrome, {
      runProbes: async (phase) => ({ preLock: 50, preWindow: 100, postWindow: 100 }[phase]),
      runChild: async () => { throw new Error('child must not run when preLock probe fails'); },
    }));
    assert.equal(preFail.ok, false);
    assert.equal(preFail.windowValid, false);
    assert.equal(preFail.aborted, 'pre-lock-probe-failed');
    assert.equal(preFail.outerMeta.preLockProbePass, false);
    assert.equal(preFail.outerMeta.lockCreatedByWrapper, false);
    assert.equal(fs.existsSync(team.lockPath), false, '锁前探针失败不得创建 chrome.lock');
    assert.equal(preFail.outerMeta.windowValid, false);

    const drift = await baseOkChild(team, makeClock(), probeChrome, {}, {
      runProbes: async (phase) => ({ preLock: 100, preWindow: 100, postWindow: 70 }[phase]),
    });
    assert.equal(drift.windowValid, false);
    assert.equal(drift.outerMeta.probesPass, false);
    assert.ok(Math.abs(drift.outerMeta.prePostDriftMax - 0.30) < 1e-12);
    assert.ok(drift.outerMeta.windowValidFailed.includes('postWindowDrift'));
    assert.ok(drift.outerMeta.windowValidFailed.includes('prePostDriftMax'));
    assert.ok(drift.outerMeta.windowValidFailed.includes('probesPass'));
    assert.equal(drift.outerMeta.lockReleased, true);
    assert.equal(drift.outerMeta.lockExistsAfterRelease, false);

    // 缺 runProbes → probesPass=false，windowValid=false
    const noProbes = await baseOkChild(team, makeClock(), probeChrome, {}, { runProbes: undefined });
    assert.equal(noProbes.windowValid, false);
    assert.equal(noProbes.outerMeta.probesPass, false);
    assert.ok(noProbes.outerMeta.windowValidFailed.includes('probesPass'));
  } finally {
    team.cleanup();
  }
});

test('runCleanWindow：排空超时（预存外来锁）作废且不碰锁；建锁后竞争不干净立即改名释放', async () => {
  const team = makeTempTeam();
  try {
    // 预存外来 chrome.lock → drain timeout
    fs.writeFileSync(team.lockPath, 'owner=foreign; task=x; pid=999; token=foreign-token; quiet=1\n');
    const foreignContent = fs.readFileSync(team.lockPath, 'utf8');
    let childRan = false;
    const blocked = await runCleanWindow(baseRunOptions(team, makeClock(), async () => ({ totalChrome: 0, ownChrome: 0 }), {
      drainConsecutiveClean: 1,
      drainMaxMs: 300,
      drainPollMs: 100,
      runChild: async () => { childRan = true; return defaultChildResult(); },
    }));
    assert.equal(blocked.ok, false);
    assert.equal(blocked.aborted, 'drain-timeout');
    assert.equal(blocked.outerMeta.drainTimedOut, true);
    assert.equal(blocked.outerMeta.lockCreatedByWrapper, false);
    assert.equal(blocked.outerMeta.lockExistsAfterRelease, true);
    assert.equal(childRan, false);
    assert.equal(fs.readFileSync(team.lockPath, 'utf8'), foreignContent, '外来锁不得被删除或改写');
    fs.rmSync(team.lockPath);

    // 建锁后探针发现 chrome 进程非零 → 立即按归属释放并作废
    let lockSeen = false;
    const raceProbe = async () => {
      if (fs.existsSync(team.lockPath)) {
        lockSeen = true;
        return { totalChrome: 1, ownChrome: 1 }; // foreign=0，仅 preChromeCount 非零
      }
      return { totalChrome: 0, ownChrome: 0 };
    };
    const race = await runCleanWindow(baseRunOptions(team, makeClock(), raceProbe, {
      runChild: async () => { throw new Error('child must not run after post-lock not clean'); },
    }));
    assert.equal(lockSeen, true);
    assert.equal(race.ok, false);
    assert.equal(race.aborted, 'post-lock-not-clean');
    assert.equal(race.outerMeta.lockCreatedByWrapper, true);
    assert.equal(race.outerMeta.preChromeCount, 1);
    assert.equal(race.outerMeta.lockReleased, true);
    assert.equal(race.outerMeta.lockExistsAfterRelease, false);
    assert.equal(fs.existsSync(team.lockPath), false);
    assert.ok(race.outerMeta.windowValidFailed.includes('preChromeCount'));
    assert.equal(race.outerMeta.windowValid, false);

    // 排空判定后、建锁前槽位挤入（onDrainSample 回调写入槽文件）→ post-lock recheck 发现 active slot
    const clockRace = makeClock();
    const slotRace = await runCleanWindow(baseRunOptions(team, clockRace, async () => ({ totalChrome: 0, ownChrome: 0 }), {
      onDrainSample: (sample) => {
        if (sample.round === 0) {
          fs.writeFileSync(path.join(team.slotsDir, 'slot-race-77.lock'), 'owner=other');
        }
      },
      runChild: async () => { throw new Error('child must not run when slot races in'); },
    }));
    assert.equal(slotRace.ok, false);
    assert.equal(slotRace.aborted, 'post-lock-not-clean');
    assert.equal(slotRace.outerMeta.slotsBeforeLock, 1);
    assert.equal(slotRace.outerMeta.preSlotsBeforeLock, 1);
    assert.equal(slotRace.outerMeta.lockCreatedByWrapper, true);
    assert.equal(slotRace.outerMeta.lockReleased, true);
    assert.equal(slotRace.outerMeta.lockExistsAfterRelease, false);
    assert.equal(fs.existsSync(team.lockPath), false);
    assert.ok(slotRace.outerMeta.windowValidFailed.includes('slotsBeforeLock'));
    assert.ok(slotRace.outerMeta.windowValidFailed.includes('preSlotsBeforeLock'));
  } finally {
    team.cleanup();
  }
});

test('runCleanWindow：锁被篡改/删除 → lockHeldThroughout=false，FOREIGN_LOCK 不碰外来锁', async () => {
  const team = makeTempTeam();
  try {
    const clock = makeClock();
    const probeChrome = async () => ({ totalChrome: 0, ownChrome: 0 });
    const tampered = await runCleanWindow(baseRunOptions(team, clock, probeChrome, {
      runChild: async (ctx) => {
        fs.writeFileSync(team.lockPath, 'owner=intruder; task=evil; pid=999; token=evil; start=x; quiet=1\n');
        await ctx.sampleHealth('tampered');
        return defaultChildResult();
      },
    }));
    assert.equal(tampered.windowValid, false);
    assert.equal(tampered.outerMeta.lockCreatedByWrapper, true);
    assert.equal(tampered.outerMeta.lockHeldThroughout, false);
    assert.ok(tampered.outerMeta.lockMissingDuringRunCount >= 1);
    assert.equal(tampered.outerMeta.foreignLockDetected, true);
    assert.equal(tampered.outerMeta.lockReleased, false);
    assert.equal(tampered.outerMeta.lockExistsAfterRelease, true);
    assert.equal(tampered.outerMeta.releaseCode, 'FOREIGN_LOCK');
    assert.ok(tampered.outerMeta.windowValidFailed.includes('lockHeldThroughout'));
    assert.ok(tampered.outerMeta.windowValidFailed.includes('lockReleased'));
    assert.ok(tampered.outerMeta.windowValidFailed.includes('lockExistsAfterRelease'));
    // 外来锁原样保留，不被删除/改名
    assert.equal(fs.existsSync(team.lockPath), true);
    assert.equal(parseLockContent(fs.readFileSync(team.lockPath, 'utf8')).token, 'evil');
    assert.equal(fs.readdirSync(team.teamDir).filter((n) => n.includes('released')).length, 0);
  } finally {
    team.cleanup();
  }
});

test('runCleanWindow：foreignChrome 采样（含 crashpad 子进程闭包）非零 → windowValid=false', async () => {
  const team = makeTempTeam();
  try {
    const clock = makeClock();
    const processes = [
      { pid: 100, ppid: 1, name: 'chrome.exe' },
      { pid: 101, ppid: 100, name: 'chrome.exe' },
      { pid: 102, ppid: 100, name: 'chrome.exe' },
      { pid: 103, ppid: 102, name: 'chrome.exe' },
      { pid: 200, ppid: 1, name: 'chrome.exe' },
    ];
    let foreignWindow = false;
    const probeChrome = async () => (foreignWindow ? processes : []);
    const res = await runCleanWindow(baseRunOptions(team, clock, probeChrome, {
      runChild: async (ctx) => {
        ctx.setBrowserRootPid(100);
        foreignWindow = true;
        const sample = await ctx.sampleHealth('foreign-window');
        assert.equal(sample.chromeTotal, 5);
        assert.equal(sample.chromeOwn, 4);
        assert.equal(sample.chromeForeign, 1);
        foreignWindow = false;
        return defaultChildResult();
      },
    }));
    assert.equal(res.windowValid, false);
    assert.equal(res.outerMeta.browserRootPid, 100);
    assert.equal(res.outerMeta.foreignChromeMax, 1);
    assert.equal(res.outerMeta.preChromeCount, 0);
    assert.equal(res.outerMeta.postChromeCount, 0);
    assert.ok(res.outerMeta.windowValidFailed.includes('foreignChromeMax'));
    assert.equal(res.outerMeta.lockReleased, true);
    assert.equal(res.outerMeta.lockExistsAfterRelease, false);
  } finally {
    team.cleanup();
  }
});

test('runCleanWindow：postChromeCount 轮询归零通过 / 超时保留非零失败', async () => {
  const team = makeTempTeam();
  try {
    // 轮询归零成功
    let childDone = false;
    let postPolls = 0;
    const probeOk = async () => {
      if (!childDone) return { totalChrome: 0, ownChrome: 0 };
      postPolls += 1;
      if (postPolls <= 2) return { totalChrome: 1, ownChrome: 1 };
      return { totalChrome: 0, ownChrome: 0 };
    };
    const okRes = await runCleanWindow(baseRunOptions(team, makeClock(), probeOk, {
      runChild: async () => {
        childDone = true;
        return defaultChildResult();
      },
      postChromeWaitMs: 500,
      postChromePollMs: 100,
    }));
    assert.equal(okRes.windowValid, true, JSON.stringify(okRes.outerMeta.windowValidFailed));
    assert.equal(okRes.outerMeta.postChromeCount, 0);
    assert.equal(okRes.outerMeta.postChromeWaitTimedOut, false);
    assert.equal(okRes.outerMeta.postChromeWaitAttempts, 2);

    // 轮询超时：始终残留 2 个（own 2 → foreign 0，仅 postChrome 超门）
    let childDone2 = false;
    const probeStuck = async () => (childDone2 ? { totalChrome: 2, ownChrome: 2 } : { totalChrome: 0, ownChrome: 0 });
    const stuck = await runCleanWindow(baseRunOptions(team, makeClock(), probeStuck, {
      runChild: async () => {
        childDone2 = true;
        return defaultChildResult();
      },
      postChromeWaitMs: 300,
      postChromePollMs: 100,
    }));
    assert.equal(stuck.windowValid, false);
    assert.equal(stuck.outerMeta.postChromeCount, 2);
    assert.equal(stuck.outerMeta.postChromeWaitTimedOut, true);
    assert.ok(stuck.outerMeta.windowValidFailed.includes('postChromeCount'));
    assert.equal(stuck.outerMeta.foreignChromeMax, 0);
    assert.equal(stuck.outerMeta.lockReleased, true);
    assert.equal(stuck.outerMeta.lockExistsAfterRelease, false);
  } finally {
    team.cleanup();
  }
});

test('runCleanWindow：退出码非 0 / 页面错误 / 上下文泄漏 / child 抛错 / load 超门均 valid=false 且仍释放锁', async () => {
  const team = makeTempTeam();
  try {
    const clock = makeClock();
    const probeChrome = async () => ({ totalChrome: 0, ownChrome: 0 });
    const badChild = await baseOkChild(team, makeClock(), probeChrome, {
      exitCode: 3,
      pageErrorsTotal: 2,
      openContextsAfterClose: 1,
      contextsOpenAtEnd: 1,
      hostLoadSamples: [10],
    });
    assert.equal(badChild.windowValid, false);
    assert.equal(badChild.outerMeta.scriptExitCode, 3);
    assert.equal(badChild.outerMeta.pageErrorsTotal, 2);
    assert.equal(badChild.outerMeta.openContextsAfterClose, 1);
    assert.equal(badChild.outerMeta.contextsOpenAtEnd, 1);
    for (const key of ['scriptExitCode', 'pageErrorsTotal', 'openContextsAfterClose', 'contextsOpenAtEnd']) {
      assert.ok(badChild.outerMeta.windowValidFailed.includes(key), `应失败 ${key}`);
    }
    assert.equal(badChild.outerMeta.lockReleased, true);
    assert.equal(badChild.outerMeta.lockExistsAfterRelease, false);

    const thrown = await runCleanWindow(baseRunOptions(team, makeClock(), probeChrome, {
      runChild: async () => { throw new Error('child boom'); },
    }));
    assert.equal(thrown.windowValid, false);
    assert.equal(thrown.outerMeta.fatalError, true);
    assert.equal(thrown.outerMeta.scriptExitCode, 1);
    assert.match(thrown.outerMeta.childError, /child boom/);
    assert.ok(thrown.outerMeta.windowValidFailed.includes('fatalError'));
    assert.equal(thrown.outerMeta.lockReleased, true);
    assert.equal(thrown.outerMeta.lockExistsAfterRelease, false);

    const hotLoad = await baseOkChild(team, makeClock(), probeChrome, { hostLoadSamples: [65] });
    assert.equal(hotLoad.windowValid, false);
    assert.equal(hotLoad.outerMeta.allLoadsOk, false);
    assert.equal(hotLoad.outerMeta.loadAvgMaxPct, 65);
    assert.ok(hotLoad.outerMeta.windowValidFailed.includes('loadAvgMaxPct'));
    assert.ok(hotLoad.outerMeta.windowValidFailed.includes('allLoadsOk'));

    const edgeLoad = await baseOkChild(team, makeClock(), probeChrome, { hostLoadSamples: [60] });
    assert.equal(edgeLoad.outerMeta.allLoadsOk, false, '负载门是严格 <60%');
    assert.equal(edgeLoad.windowValid, false);

    const noLoad = await baseOkChild(team, makeClock(), probeChrome, { hostLoadSamples: undefined });
    assert.equal(noLoad.outerMeta.allLoadsOk, false);
    assert.equal(noLoad.outerMeta.loadAvgMaxPct, null);
    assert.equal(noLoad.windowValid, false);

    // 负载恰 59 通过，证明门不是任意放宽
    const lowLoad = await baseOkChild(team, makeClock(), probeChrome, { hostLoadSamples: [59] });
    assert.equal(lowLoad.windowValid, true, JSON.stringify(lowLoad.outerMeta.windowValidFailed));
    assert.equal(lowLoad.outerMeta.loadAvgMaxPct, 59);
  } finally {
    team.cleanup();
  }
});

test('parseLockContent P2-3：仅白名单整型字段转 Number；32 位纯数字 token 保持字符串并可正常释放', () => {
  const team = makeTempTeam();
  try {
    const token = '12345678901234567890123456789012';
    const created = createExclusiveLock({
      lockPath: team.lockPath,
      owner: '12345',
      task: '67890',
      pid: 123,
      token,
      now: () => 1000,
    });
    assert.equal(created.ok, true);
    const read = readLockFile(team.lockPath);
    assert.strictEqual(read.lock.token, token);
    assert.strictEqual(typeof read.lock.token, 'string');
    assert.strictEqual(read.lock.owner, '12345');
    assert.strictEqual(read.lock.task, '67890');
    assert.strictEqual(read.lock.pid, 123);
    assert.strictEqual(read.lock.quiet, 1);
    assert.strictEqual(read.lock.slotsBeforeLock, 0);
    assert.strictEqual(read.lock.chromeBeforeLock, 0);
    assert.equal(lockMatchesOwner(read.lock, { pid: 123, token }), true);

    const roundTrip = parseLockContent(formatLockContent({
      owner: 'owner-1',
      task: 'task-1',
      pid: 55,
      token,
      startIso: '2026-01-01T00:00:00.000Z',
      quiet: 1,
      slotsBeforeLock: 0,
      chromeBeforeLock: 0,
    }));
    assert.strictEqual(roundTrip.token, token);
    assert.strictEqual(typeof roundTrip.startIso, 'string');
    assert.strictEqual(roundTrip.quiet, 1);
    assert.strictEqual(roundTrip.pid, 55);
    assert.equal(lockMatchesOwner(roundTrip, { pid: 55, token }), true);

    const released = releaseExclusiveLock({ lockPath: team.lockPath, pid: 123, token, now: () => 2000 });
    assert.equal(released.released, true);
    assert.equal(released.code, 'RELEASED');
    assert.equal(released.lockExistsAfterRelease, false);
    assert.equal(fs.existsSync(team.lockPath), false);
  } finally {
    team.cleanup();
  }
});

test('chrome 进程闭包 P1-3：不存在/非 chrome rootPid 不凭空计入 own；own>total 归一 invalid', () => {
  const processes = [
    { pid: 100, ppid: 50, name: 'chrome.exe' },
    { pid: 101, ppid: 100, name: 'chrome.exe' },
    { pid: 200, ppid: 1, name: 'chrome.exe' },
  ];
  // rootPid=999999 不在进程表 → own 0
  const missing = computeOwnChromeProcessClosure(processes, 999999);
  assert.equal(missing.count, 0);
  assert.deepEqual(missing.pids, []);
  assert.equal(missing.rootPresent, false);
  // rootPid=50 是未入表的 cmd/node 启动器 → 不得把不存在的 50 或孤儿 chrome 认作 own
  const launcherAbsent = computeOwnChromeProcessClosure(processes, 50);
  assert.equal(launcherAbsent.count, 0);
  assert.equal(launcherAbsent.rootPresent, false);

  const normMissing = normalizeChromeProbeResult(processes, { rootPid: 999999 });
  assert.equal(normMissing.valid, true);
  assert.equal(normMissing.totalChrome, 3);
  assert.equal(normMissing.ownChrome, 0);
  assert.equal(normMissing.foreignChrome, 3);
  const normLauncherAbsent = normalizeChromeProbeResult(processes, { rootPid: 50 });
  assert.equal(normLauncherAbsent.ownChrome, 0);
  assert.equal(normLauncherAbsent.foreignChrome, 3);

  // 进程表含 cmd.exe 50 且 chrome 100/101 是其树后代：own 仅实际 chrome 100/101，非 chrome 50 不计，foreign 检出 200
  const withLauncher = [{ pid: 50, ppid: 1, name: 'cmd.exe' }, ...processes];
  const closure = computeOwnChromeProcessClosure(withLauncher, 50);
  assert.deepEqual(closure.pids.slice().sort((a, b) => a - b), [100, 101]);
  assert.equal(closure.count, 2);
  assert.equal(closure.rootPresent, true);
  assert.equal(closure.rootIsChrome, false);
  const normLauncher = normalizeChromeProbeResult(withLauncher, { rootPid: 50 });
  assert.equal(normLauncher.valid, true);
  assert.equal(normLauncher.totalChrome, 3);
  assert.equal(normLauncher.ownChrome, 2);
  assert.equal(normLauncher.foreignChrome, 1);

  // own > total / total 自相矛盾 → valid:false，不静默夹成 foreign=0
  const inconsistent = normalizeChromeProbeResult({ totalChrome: 3, ownChrome: 5 });
  assert.equal(inconsistent.valid, false);
  assert.equal(inconsistent.foreignChrome, null);
  assert.equal(normalizeChromeProbeResult(3, { ownChrome: 5 }).valid, false);
  assert.equal(normalizeChromeProbeResult({ totalChrome: 3, foreignChrome: 5 }).valid, false);
  assert.equal(normalizeChromeProbeResult({ totalChrome: 3, ownChrome: 5, processes }).valid, false);
});

test('runCleanWindow P1-3 端到端：rootPid 为未入表启动器/不存在 PID 时 foreignChrome 正确检出并判 windowValid=false', async () => {
  const chrome3 = [
    { pid: 100, ppid: 50, name: 'chrome.exe' },
    { pid: 101, ppid: 100, name: 'chrome.exe' },
    { pid: 200, ppid: 1, name: 'chrome.exe' },
  ];
  const cases = [
    { rootPid: 50, processes: chrome3, expectOwn: 0, expectForeign: 3 },
    { rootPid: 999999, processes: chrome3, expectOwn: 0, expectForeign: 3 },
    {
      rootPid: 50,
      processes: [{ pid: 50, ppid: 1, name: 'cmd.exe' }, ...chrome3],
      expectOwn: 2,
      expectForeign: 1,
    },
  ];
  for (const item of cases) {
    const team = makeTempTeam();
    try {
      let mid = false;
      let sample = null;
      const probeChrome = async () => (mid ? item.processes : []);
      const res = await runCleanWindow(baseRunOptions(team, makeClock(), probeChrome, {
        pid: 777,
        token: 'tok-p1-3-foreign',
        runChild: async (ctx) => {
          ctx.setBrowserRootPid(item.rootPid);
          mid = true;
          sample = await ctx.sampleHealth('during-browser');
          mid = false;
          return defaultChildResult();
        },
      }));
      assert.ok(sample, `rootPid=${item.rootPid} 应采样到健康状态`);
      assert.equal(sample.chromeTotal, 3, `rootPid=${item.rootPid} totalChrome`);
      assert.equal(sample.chromeOwn, item.expectOwn, `rootPid=${item.rootPid} ownChrome 不得把不存在/非 chrome pid 算入`);
      assert.equal(sample.chromeForeign, item.expectForeign, `rootPid=${item.rootPid} foreignChrome`);
      assert.equal(res.windowValid, false, `rootPid=${item.rootPid} 存在外来 Chrome 必须 invalid`);
      assert.equal(res.outerMeta.foreignChromeMax, item.expectForeign);
      assert.ok(res.outerMeta.windowValidFailed.includes('foreignChromeMax'));
      assert.equal(res.outerMeta.foreignProbeInvalid, false);
      assert.equal(res.outerMeta.lockReleased, true);
      assert.equal(res.outerMeta.lockExistsAfterRelease, false);
    } finally {
      team.cleanup();
    }
  }
});

test('runCleanWindow P1-4：子进程未上报 pageErrorsTotal/openContexts/contextsOpenAtEnd 保持 null 并判 windowValid=false', async () => {
  const team = makeTempTeam();
  try {
    const probeChrome = async () => ({ totalChrome: 0, ownChrome: 0 });
    const missing = await runCleanWindow(baseRunOptions(team, makeClock(), probeChrome, {
      runChild: async () => ({ exitCode: 0, hostLoadSamples: [20] }),
    }));
    assert.equal(missing.windowValid, false);
    assert.equal(missing.outerMeta.pageErrorsTotal, null);
    assert.equal(missing.outerMeta.openContextsAfterClose, null);
    assert.equal(missing.outerMeta.contextsOpenAtEnd, null);
    for (const key of ['pageErrorsTotal', 'openContextsAfterClose', 'contextsOpenAtEnd']) {
      assert.ok(missing.outerMeta.windowValidFailed.includes(key), `缺省 ${key} 必须失败`);
    }
    assert.equal(missing.outerMeta.lockReleased, true);
    assert.equal(missing.outerMeta.lockExistsAfterRelease, false);

    const partial = await runCleanWindow(baseRunOptions(team, makeClock(), probeChrome, {
      runChild: async () => ({ exitCode: 0, hostLoadSamples: [20], pageErrorsTotal: 0, openContextsAfterClose: 0 }),
    }));
    assert.equal(partial.windowValid, false);
    assert.equal(partial.outerMeta.pageErrorsTotal, 0);
    assert.equal(partial.outerMeta.openContextsAfterClose, 0);
    assert.equal(partial.outerMeta.contextsOpenAtEnd, null);
    assert.ok(partial.outerMeta.windowValidFailed.includes('contextsOpenAtEnd'));
    assert.equal(partial.outerMeta.windowValidFailed.includes('pageErrorsTotal'), false);
    assert.equal(partial.outerMeta.windowValidFailed.includes('openContextsAfterClose'), false);
  } finally {
    team.cleanup();
  }
});

test('runCleanWindow P1-4：spawnChild 期间锁被移走再放回 → 外层周期巡检捕获并判 windowValid=false', async () => {
  const team = makeTempTeam();
  try {
    const clock = makeClock();
    const probeChrome = async () => ({ totalChrome: 0, ownChrome: 0 });
    const res = await runCleanWindow(baseRunOptions(team, clock, probeChrome, {
      healthPollMs: 10,
      // 不走 runChild、不调用 ctx.sampleHealth：验证 CLI spawnChild 同样被外层自动巡检覆盖
      spawnChild: async () => {
        const backup = `${team.lockPath}.moved`;
        fs.renameSync(team.lockPath, backup);
        await delay(200);
        fs.renameSync(backup, team.lockPath);
        return { exitCode: 0 };
      },
    }));
    assert.equal(res.windowValid, false);
    assert.equal(res.outerMeta.pageErrorsTotal, null, '子进程未上报 pageErrorsTotal 必须保持 null');
    assert.equal(res.outerMeta.openContextsAfterClose, null);
    assert.equal(res.outerMeta.contextsOpenAtEnd, null);
    assert.equal(res.outerMeta.lockHeldThroughout, false);
    assert.ok(res.outerMeta.lockMissingDuringRunCount >= 1);
    assert.ok(res.outerMeta.healthSamples.some((s) => s.label === 'poll' && s.lockPresent === false), '周期巡检应记录锁缺失');
    assert.ok(res.outerMeta.windowValidFailed.includes('lockHeldThroughout'));
    assert.ok(res.outerMeta.windowValidFailed.includes('lockMissingDuringRunCount'));
    assert.ok(res.outerMeta.windowValidFailed.includes('pageErrorsTotal'));
    // 锁在子进程结束前恢复，释放仍按归属成功改名
    assert.equal(res.outerMeta.lockReleased, true);
    assert.equal(res.outerMeta.lockExistsAfterRelease, false);
    assert.equal(fs.existsSync(team.lockPath), false);
    assert.equal(fs.existsSync(`${team.lockPath}.moved`), false);
  } finally {
    team.cleanup();
  }
});

test('runCleanWindow P1-4：child 运行期无 sampleHealth 调用仍被周期巡检检出 foreignChrome；pre/postWindow 探针期间同样巡检', async () => {
  const team = makeTempTeam();
  try {
    const processes = [
      { pid: 100, ppid: 1, name: 'chrome.exe' },
      { pid: 101, ppid: 100, name: 'chrome.exe' },
      { pid: 200, ppid: 1, name: 'chrome.exe' },
    ];
    let childRunning = false;
    const probeChrome = async () => (childRunning ? processes : []);
    const res = await runCleanWindow(baseRunOptions(team, makeClock(), probeChrome, {
      healthPollMs: 10,
      spawnChild: async (ctx) => {
        ctx.setBrowserRootPid(100);
        await delay(30);
        childRunning = true;
        await delay(120);
        childRunning = false;
        return defaultChildResult();
      },
    }));
    assert.equal(res.windowValid, false);
    assert.ok(res.outerMeta.healthSamples.some((s) => s.label === 'poll' && s.chromeForeign > 0), '周期巡检应发现运行期外来 Chrome');
    assert.equal(res.outerMeta.foreignChromeMax, 1);
    assert.ok(res.outerMeta.windowValidFailed.includes('foreignChromeMax'));
    assert.equal(res.outerMeta.lockReleased, true);
    assert.equal(res.outerMeta.lockExistsAfterRelease, false);
  } finally {
    team.cleanup();
  }

  // preWindow / postWindow 探针执行期间锁被移走再恢复：周期巡检同样捕获
  const team2 = makeTempTeam();
  try {
    const probeChrome = async () => ({ totalChrome: 0, ownChrome: 0 });
    const res2 = await runCleanWindow(baseRunOptions(team2, makeClock(), probeChrome, {
      healthPollMs: 10,
      runChild: async () => defaultChildResult(),
      runProbes: async (phase) => {
        if (phase === 'preWindow' || phase === 'postWindow') {
          const backup = `${team2.lockPath}.moved-${phase}`;
          fs.renameSync(team2.lockPath, backup);
          await delay(80);
          fs.renameSync(backup, team2.lockPath);
        }
        return phase === 'postWindow' ? 92 : 98;
      },
    }));
    assert.equal(res2.windowValid, false);
    assert.equal(res2.outerMeta.lockHeldThroughout, false);
    assert.ok(res2.outerMeta.lockMissingDuringRunCount >= 2, 'preWindow 与 postWindow 期间的缺失都应被捕获');
    assert.ok(res2.outerMeta.healthSamples.some((s) => s.label === 'poll' && s.lockPresent === false));
    assert.ok(res2.outerMeta.windowValidFailed.includes('lockHeldThroughout'));
    assert.equal(res2.outerMeta.lockReleased, true);
    assert.equal(res2.outerMeta.lockExistsAfterRelease, false);
  } finally {
    team2.cleanup();
  }
});

test('runCleanWindow：默认 drain 参数来自 docs/06 常量（1500s / 15s）', () => {
  assert.equal(CLEAN_WINDOW_DEFAULTS.drainMaxMs, 1500000);
  assert.equal(CLEAN_WINDOW_DEFAULTS.drainPollMs, 15000);
  assert.equal(CLEAN_WINDOW_DEFAULTS.drainConsecutiveClean, 2);
  assert.equal(CLEAN_WINDOW_DEFAULTS.drainMinCleanIntervalMs, 5000);
  assert.equal(CLEAN_WINDOW_DEFAULTS.healthPollMs, 350);
  assert.equal(CLEAN_WINDOW_DEFAULTS.preLockProbeMaxDeviation, 0.20);
  assert.equal(CLEAN_WINDOW_DEFAULTS.prePostDriftThreshold, 0.25);
  assert.equal(CLEAN_WINDOW_DEFAULTS.loadMaxPct, 60);
  assert.equal(CLEAN_WINDOW_DEFAULTS.postChromeWaitMs, 15000);
});

test('对抗：computeWindowValid 对 foreignLockDetected 严格布尔（缺失/null/非布尔不放行）', () => {
  const base = makeValidRecord();
  assert.equal(computeWindowValid({ ...base, foreignLockDetected: false }).windowValid, true);
  for (const value of [undefined, null, 0, 1, 'true', 'false', {}]) {
    const rec = { ...base };
    if (value === undefined) delete rec.foreignLockDetected;
    else rec.foreignLockDetected = value;
    const res = computeWindowValid(rec);
    assert.equal(res.windowValid, false, `foreignLockDetected=${JSON.stringify(value)} 应判 false`);
    assert.ok(res.failed.includes('foreignLockDetected'), `failed 应包含 foreignLockDetected，value=${JSON.stringify(value)} failed=${res.failed}`);
  }
  assert.equal(computeWindowValid({ ...base, foreignLockDetected: true }).windowValid, false);
});
