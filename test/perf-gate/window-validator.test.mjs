import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  evaluateCleanWindow,
  DEFAULT_WINDOW_POLICY,
} from '../../src/perf-gate/window-validator.mjs';
import {
  evaluateWindowValid,
  DEFAULT_WINDOW_POLICY as BENCH_DEFAULT_WINDOW_POLICY,
} from '../../tools/bench-baseline/lock-lib.mjs';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const AUDIT_ROOT = path.resolve(TEST_DIR, '..', '..');

function readJsonIfExists(relPath) {
  const full = path.join(AUDIT_ROOT, relPath);
  if (!fs.existsSync(full)) return null;
  const text = fs.readFileSync(full, 'utf8').replace(/\r\n?/g, '\n');
  return JSON.parse(text);
}

function makeValidMeta(overrides = {}) {
  return {
    drainTimedOut: false,
    slotsBeforeLock: 0,
    preSlotsBeforeLock: 0,
    postSlotsBeforeRelease: 0,
    preChromeCount: 0,
    postChromeCount: 0,
    foreignChromeMax: 0,
    lockCreatedByWrapper: true,
    lockHeldThroughout: true,
    lockMissingDuringRunCount: 0,
    outerLockMissingCount: 0,
    lockReleased: true,
    lockExistsAfterRelease: false,
    scriptExitCode: 0,
    pageErrorsTotal: 0,
    contextsOpenAtEnd: 0,
    openContextsAfterClose: 0,
    contextLeakMax: 0,
    contextTrackingValid: true,
    probesPass: true,
    preLockProbeRequired: true,
    probes: {
      preLock: { pass: true, maxDeviationPct: 6.2, ratioValues: [1.02, 0.99, 1.01] },
      preWindow: { pass: true, ratioValues: [1.03, 0.98, 1.04, 1.02, 1.01] },
      postWindow: { pass: true, ratioValues: [1.05, 1.02, 1.08, 0.97, 1.03] },
    },
    inLockPostDriftRatio: 1.05,
    outerPostDriftRatio: 0.97,
    postDriftRatio: 1.05,
    allLoadsOk: true,
    maxLoadPctObserved: 8.5,
    functionalPass: true,
    sampleCounts: {
      'cold-deck': 16,
      'cold-battle': 16,
      'steady-deck': 32,
      'steady-battle': 32,
    },
    ...overrides,
  };
}

function sortedList(arr) {
  return [...arr].sort();
}

test('window-validator 与 tools/bench-baseline evaluateWindowValid 对真实 outerMeta-attempt-1/2 一致判 false 且失败项集合一致', (t) => {
  const files = [
    'reports/baseline/outerMeta-attempt-1.json',
    'reports/baseline/outerMeta-attempt-2.json',
  ];
  for (const rel of files) {
    const meta = readJsonIfExists(rel);
    if (!meta) {
      t.skip(`缺少真实基线文件 ${rel}`);
      continue;
    }
    const bench = evaluateWindowValid(meta, BENCH_DEFAULT_WINDOW_POLICY);
    const ours = evaluateCleanWindow({ outerMeta: meta });
    assert.equal(bench.windowValid, false, `${rel} 仓库基准应判 false`);
    assert.equal(ours.windowValid, false, `${rel} 本模块应判 false`);
    assert.equal(ours.windowValid, bench.windowValid);
    assert.deepEqual(sortedList(ours.failedChecks), sortedList(bench.failedChecks), `${rel} failedChecks 集合必须一致`);
    assert.deepEqual(sortedList(ours.failedChecks), sortedList(meta.windowValidFailedChecks), `${rel} 应与落盘 windowValidFailedChecks 一致`);
    assert.deepEqual(ours.checks, bench.checks, `${rel} 逐项布尔 checks 应一致`);
  }
});

test('合成全绿 outerMeta 判 windowValid=true 且 failedChecks=[]，与 bench 完全一致', () => {
  const meta = makeValidMeta();
  const bench = evaluateWindowValid(meta, DEFAULT_WINDOW_POLICY);
  const ours = evaluateCleanWindow({ outerMeta: meta });
  assert.equal(bench.windowValid, true);
  assert.equal(ours.windowValid, true);
  assert.deepEqual(ours.failedChecks, []);
  assert.deepEqual(ours.checks, bench.checks);
});

test('30+ 组字段变异（缺字段/null/越界/别名兼容）与 bench-baseline evaluateWindowValid 逐项 checks 及失败集合完全一致', () => {
  const mutations = [
    { drainTimedOut: true },
    { drainTimedOut: undefined },
    { slotsBeforeLock: 1 },
    { preSlotsBeforeLock: 1 },
    { postChromeCount: 1 },
    { preChromeCount: 16 },
    { lockCreatedByWrapper: false },
    { lockHeldThroughout: false },
    { lockHeldThroughout: false, lockHeldThroughoutOuterRun: true },
    { lockHeldThroughout: false, lockHeldThroughoutOuterRun: false },
    { lockMissingDuringRunCount: 1 },
    { lockMissingDuringRunCount: undefined, outerLockMissingCount: 2 },
    { lockReleased: false },
    { lockExistsAfterRelease: true },
    { postSlotsBeforeRelease: 1 },
    { postSlotsBeforeRelease: undefined },
    { contextsOpenAtEnd: 1 },
    { openContextsAfterClose: 1 },
    { contextLeakMax: 1 },
    { contextTrackingValid: false },
    { contextTrackingValid: undefined },
    { foreignChromeMax: 2 },
    { foreignAccountingConsistent: false },
    { scriptExitCode: 1 },
    { scriptExitCode: null },
    { pageErrorsTotal: 1 },
    { functionalPass: false },
    { probesPass: false },
    { inLockPostDriftRatio: 1.26 },
    { inLockPostDriftRatio: 0.74 },
    { outerPostDriftRatio: 1.26 },
    { inLockPostDriftRatio: null, postDriftRatio: 1.1 },
    { maxLoadPctObserved: 60 },
    { maxLoadPctObserved: 59.99 },
    { maxLoadPctObserved: null, allLoadsOk: true },
    { maxLoadPctObserved: undefined, allLoadsOk: true },
    { maxLoadPctObserved: undefined, allLoadsOk: false },
    { sampleCounts: { 'cold-deck': 7, 'cold-battle': 16, 'steady-deck': 32, 'steady-battle': 32 } },
    { preLockProbeRequired: true, probes: { ...makeValidMeta().probes, preLock: undefined } },
    { preLockProbeRequired: false, probes: { ...makeValidMeta().probes, preLock: undefined } },
    {
      probes: {
        ...makeValidMeta().probes,
        postWindow: { pass: true, ratioValues: [] },
      },
    },
    {
      probes: {
        ...makeValidMeta().probes,
        preLock: { maxDeviationPct: 25, ratioValues: [1.0] },
      },
    },
    {
      probes: {
        ...makeValidMeta().probes,
        preLock: { maxDeviationPct: 24.99, ratioValues: [0.8, 1.2] },
      },
    },
  ];

  for (let i = 0; i < mutations.length; i += 1) {
    const meta = makeValidMeta(mutations[i]);
    const bench = evaluateWindowValid(meta, BENCH_DEFAULT_WINDOW_POLICY);
    const ours = evaluateCleanWindow({ outerMeta: meta });
    assert.equal(
      ours.windowValid,
      bench.windowValid,
      `mutation #${i} windowValid 不一致: ${JSON.stringify(mutations[i])}`,
    );
    assert.deepEqual(
      sortedList(ours.failedChecks),
      sortedList(bench.failedChecks),
      `mutation #${i} failedChecks 不一致: ${JSON.stringify(mutations[i])}`,
    );
  }
});

test('显式传入 preWindowProbes / postWindowProbes 参数：无内嵌 probes 时可补齐，内嵌失败时不可洗绿', () => {
  const metaNoProbes = makeValidMeta({ probes: undefined, preLockProbeRequired: false });
  const clean = evaluateCleanWindow({
    outerMeta: metaNoProbes,
    preWindowProbes: [1.02, 0.98, 1.05],
    postWindowProbes: { pass: true, ratioValues: [0.99, 1.04, 1.1] },
  });
  assert.equal(clean.windowValid, true, JSON.stringify(clean.failedChecks));

  const partialProbesMeta = makeValidMeta({ probes: { preLock: makeValidMeta().probes.preLock } });
  const partialProbesRes = evaluateCleanWindow({
    outerMeta: partialProbesMeta,
    preWindowProbes: [1.02, 0.98],
    postWindowProbes: [1.01, 1.02],
  });
  const partialProbesBench = evaluateWindowValid(partialProbesMeta);
  assert.equal(partialProbesRes.windowValid, false);
  assert.equal(partialProbesRes.windowValid, partialProbesBench.windowValid);

  const dirty = makeValidMeta({
    probes: {
      ...makeValidMeta().probes,
      postWindow: { pass: false, ratioValues: [1.5, 1.6] },
    },
  });
  const cannotWash = evaluateCleanWindow({
    outerMeta: dirty,
    preWindowProbes: [1.0],
    postWindowProbes: [1.0, 1.01],
  });
  assert.equal(cannotWash.windowValid, false);
  assert.ok(cannotWash.failedChecks.includes('postWindowProbeWithin25Pct'));

  const extraBad = evaluateCleanWindow({
    outerMeta: makeValidMeta(),
    postWindowProbes: [1.0, 1.3],
  });
  assert.equal(extraBad.windowValid, false);
});

test('P2 对齐 lock-lib：ratios 对象无 ratioValues 不判通过；exclusiveWindow 需全程持有锁', () => {
  const ratioObjMeta = makeValidMeta({
    probes: {
      ...makeValidMeta().probes,
      preWindow: { pass: true, ratios: { timer: 1.0, deck: 1.01 } },
    },
  });
  const bench = evaluateWindowValid(ratioObjMeta);
  const ours = evaluateCleanWindow({ outerMeta: ratioObjMeta });
  assert.equal(bench.windowValid, false);
  assert.equal(ours.windowValid, false);
  assert.deepEqual(sortedList(ours.failedChecks), sortedList(bench.failedChecks));

  const partialLock = makeValidMeta({ lockCreatedByWrapper: true, lockHeldThroughout: false, lockHeldThroughoutOuterRun: false });
  assert.equal(evaluateCleanWindow({ outerMeta: partialLock }).exclusiveWindow, false);
  const heldLock = evaluateCleanWindow({ outerMeta: makeValidMeta({ lockCreatedByWrapper: true, lockHeldThroughout: true }) });
  assert.equal(heldLock.exclusiveWindow, true);
});

test('异常输入（空/非对象）失败关闭', () => {
  for (const bad of [undefined, null, {}, { outerMeta: null }, { outerMeta: 'x' }]) {
    const r = evaluateCleanWindow(bad);
    assert.equal(r.windowValid, false);
    assert.ok(r.failedChecks.length > 0);
  }
});
