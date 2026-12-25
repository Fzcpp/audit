import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  quantile,
  median,
  summarize,
  pairedRatioSummary,
  abbaSequence,
  mutuallyExclusiveBare,
  mutuallyExclusiveTraced,
  FOUR_BLOCKS,
} from '../../tools/bench-baseline/stats.mjs';
import {
  evaluateWindowValid,
  resolveWindowPolicy,
  verifyLockOwnership,
  isActiveSlotName,
  countActiveSlotsFromNames,
  releasedSlotPath,
  releasedChromeLockPath,
  isReleasedLockFileName,
  parseChromeCountOutput,
  parseChromeProcessRows,
  computeChromeTreeCounts,
  DEFAULT_WINDOW_POLICY,
} from '../../tools/bench-baseline/lock-lib.mjs';
import {
  releaseChromeLockByRename,
  releaseSlotLockByRename,
  buildLockPayloadForTest,
} from '../../tools/bench-baseline/os-tools.mjs';
import {
  aggregateFourBlocks,
  validateFourBlockAggregate,
  partitionSamples,
  EB90FB9_LEDGER,
} from '../../tools/bench-baseline/aggregate.mjs';
import {
  computeFourBlockCoreSummary,
  buildCombinedReport,
  buildCaveats,
  renderCombinedMarkdown,
} from '../../tools/bench-baseline/build-summary-report.mjs';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const TOOLS_DIR = path.resolve(TEST_DIR, '..', '..', 'tools', 'bench-baseline');

function makeValidMeta(overrides = {}) {
  return {
    drainTimedOut: false,
    waitForQuietSec: 12.5,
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
    sampleCounts: { 'cold-deck': 16, 'cold-battle': 16, 'steady-deck': 32, 'steady-battle': 32 },
    ...overrides,
  };
}

function makeMockRecord(block, i, over = {}) {
  const baseFrame = { 'cold-deck': 95, 'cold-battle': 48, 'steady-deck': 70, 'steady-battle': 34 }[block];
  const layoutMs = 40 + i * 0.5;
  const kernelMs = 5;
  const collectMs = 15;
  const paintMs = collectMs + 25;
  const frameMs = baseFrame + (i % 5) - 2;
  return {
    sampleId: `${block}-${i}`,
    block,
    mode: 'bare',
    syncMs: 8 + (i % 4),
    rowT: +(frameMs + 15 + (i % 3)).toFixed(2),
    wallToSettled: +(frameMs + 32 + (i % 5)).toFixed(2),
    assertOk: true,
    targetVisibleEnd: true,
    settled: true,
    loadPct: 6,
    peak: {
      frameMs,
      layoutMs,
      paintMs,
      collectMs,
      drawMs: 18,
      kernelMs,
    },
    peakTraceSum: { kernelMs, prepMs: layoutMs - kernelMs - 3, wasmMs: 3.2 },
    ...over,
  };
}

test('统计函数：quantile 插值、median/p50/p95/min/max/mean 与样本数', () => {
  assert.equal(median([]), null);
  assert.equal(quantile([1, 2, 3, 4], 0.5), 2.5);
  assert.equal(quantile([10, 20, 30], 0.95), 29);
  const s = summarize([4, 1, 3, 2]);
  assert.deepEqual(s, { n: 4, median: 2.5, p50: 2.5, p95: 3.85, min: 1, max: 4, mean: 2.5 });
  const s2 = summarize([10, 20, 30, 40, 50, 60, 70, 80, 90, 100]);
  assert.equal(s2.p50, 55);
  assert.equal(s2.p95, 95.5);
  assert.equal(s2.min, 10);
  assert.equal(s2.max, 100);
  assert.equal(s2.n, 10);
  const dirty = summarize([5, 'bad', null, undefined, NaN, Infinity, 5]);
  assert.equal(dirty.n, 2);
  assert.equal(dirty.median, 5);
});

test('配对统计：pairedRatioSummary 计算配对比中位数、胜率与中位差；abbaSequence 平衡', () => {
  const p = pairedRatioSummary([120, 80, 60, 40], [100, 100, 100, 100]);
  assert.equal(p.n, 4);
  assert.equal(p.medianRatio, 0.7);
  assert.equal(p.medianDiff, -30);
  assert.equal(p.winsA, 3);
  assert.equal(p.winsB, 1);
  assert.equal(p.ties, 0);
  const ties = pairedRatioSummary([10, 20], [10, 20]);
  assert.equal(ties.ties, 2);
  assert.equal(ties.medianRatio, 1);

  const seq = abbaSequence(8);
  assert.deepEqual(seq, ['A', 'B', 'B', 'A', 'B', 'A', 'A', 'B']);
  assert.equal(seq.filter((x) => x === 'A').length, 4);
  assert.equal(seq.filter((x) => x === 'B').length, 4);
  const odd = abbaSequence(7);
  assert.equal(odd.length, 7);
});

test('互斥分解：单帧 Lp+K+C+D+余量 = frameMs 与裸跑四项恒等式', () => {
  const row = { frameMs: 97.5, layoutMs: 57.8, collectMs: 16.4, paintMs: 39.2, drawMs: 22.8 };
  const bare = mutuallyExclusiveBare(row);
  assert.equal(bare.identityResidual, 0);
  assert.equal(bare.D, 22.8);
  assert.ok(Math.abs(bare.layoutMs + bare.C + bare.D + bare.remainderMs - row.frameMs) < 1e-6);

  const tr = mutuallyExclusiveTraced(row, { kernelMs: 9.9, wasmMs: 5.2, prepMs: 42.6 });
  assert.equal(tr.identityResidual, 0);
  assert.equal(tr.Lp, 47.9);
  assert.equal(tr.K, 9.9);
  assert.equal(tr.wasmMsSubsetOfK, 5.2);
  assert.ok(Math.abs(tr.Lp + tr.K + tr.C + tr.D + tr.remainderMs - row.frameMs) < 1e-6);
});

test('windowValid 判定：全部硬条件满足才为 true', () => {
  const r = evaluateWindowValid(makeValidMeta(), DEFAULT_WINDOW_POLICY);
  assert.equal(r.windowValid, true);
  assert.deepEqual(r.failedChecks, []);
  assert.equal(r.checks.postDriftWithinThreshold, true);
});

test('windowValid 负例：drainTimedOut / postChromeCount=1 / preChromeCount=1 / scriptExitCode!=0 均判 false', () => {
  for (const patch of [
    { drainTimedOut: true },
    { postChromeCount: 1 },
    { preChromeCount: 16 },
    { slotsBeforeLock: 1 },
    { preSlotsBeforeLock: 2 },
    { scriptExitCode: 1 },
    { scriptExitCode: 99 },
    { foreignChromeMax: 1 },
    { lockMissingDuringRunCount: 1 },
    { outerLockMissingCount: 1 },
    { lockCreatedByWrapper: false },
    { lockHeldThroughout: false, lockHeldThroughoutOuterRun: false },
    { lockReleased: false },
    { lockExistsAfterRelease: true },
    { contextsOpenAtEnd: 1 },
    { openContextsAfterClose: 2 },
    { contextLeakMax: 1 },
    { pageErrorsTotal: 1 },
    { functionalPass: false },
    { maxLoadPctObserved: 72.4 },
    { sampleCounts: { 'cold-deck': 7, 'cold-battle': 16, 'steady-deck': 16, 'steady-battle': 16 } },
  ]) {
    const r = evaluateWindowValid(makeValidMeta(patch), DEFAULT_WINDOW_POLICY);
    assert.equal(r.windowValid, false, `期望 false 的输入: ${JSON.stringify(patch)}`);
    assert.ok(r.failedChecks.length >= 1);
  }
});

test('windowValid 负例：post/pre 探针漂移超 ±25% 阈值判 false', () => {
  assert.equal(evaluateWindowValid(makeValidMeta({ inLockPostDriftRatio: 1.26 })).windowValid, false);
  assert.equal(evaluateWindowValid(makeValidMeta({ outerPostDriftRatio: 1.31 })).windowValid, false);
  assert.equal(evaluateWindowValid(makeValidMeta({ postDriftRatio: 1.5, inLockPostDriftRatio: 1.05, outerPostDriftRatio: 0.9 })).windowValid, true);

  const postBad = makeValidMeta();
  postBad.probes.postWindow.ratioValues = [1.0, 1.31, 1.02];
  assert.equal(evaluateWindowValid(postBad).windowValid, false);

  const preBad = makeValidMeta();
  preBad.probes.preWindow.ratioValues = [0.70, 1.0];
  assert.equal(evaluateWindowValid(preBad).windowValid, false);

  const preLockBad = makeValidMeta();
  preLockBad.probes.preLock.maxDeviationPct = 26;
  assert.equal(evaluateWindowValid(preLockBad).windowValid, false);
});

test('锁与槽命名规则、所有权判定与 rename 释放（仅用临时目录模拟文件，不碰真锁）', () => {
  const names = [
    'README.md',
    'V5-CLEANUP-LOG.txt',
    'released-slot-a-123.lock',
    'slot-a.lock.released-1798000000',
    'released-rel198.lock',
    'slot-audit-m34-1234-abc.lock',
    'slot-layout-999.lock',
  ];
  assert.equal(isActiveSlotName('README.md'), false);
  assert.equal(isActiveSlotName('V5-CLEANUP-LOG.txt'), false);
  assert.equal(isActiveSlotName('released-foo.lock'), false);
  assert.equal(isActiveSlotName('foo.lock.released-123'), false);
  assert.equal(isActiveSlotName('slot-audit-m34-1234-abc.lock'), true);
  assert.equal(countActiveSlotsFromNames(names), 2);

  const relSlot = path.basename(releasedSlotPath(path.join(os.tmpdir(), 'x'), 'slot-audit-m34-1234-abc.lock', 1798100000000));
  assert.ok(relSlot.includes('released'));
  assert.equal(isActiveSlotName(relSlot), false);
  assert.equal(isReleasedLockFileName(relSlot, 'slot-audit-m34-1234-abc.lock'), true);

  const relChrome = path.basename(releasedChromeLockPath(path.join(os.tmpdir(), 'x', '.team', 'chrome.lock'), 1798100000123));
  assert.equal(relChrome, 'chrome.lock.released-1798100000123');
  assert.equal(isReleasedLockFileName(relChrome, 'chrome.lock'), true);

  const payload = buildLockPayloadForTest({
    owner: 'audit-m34-baseline', task: 'M34', pid: 4242, token: 'tok-abcdef123456', slotsBeforeLock: 0, chromeBeforeLock: 0, nowMs: 1798100000000,
  });
  const text = JSON.stringify(payload, null, 2) + '\n';
  assert.equal(verifyLockOwnership(text, { pid: 4242, token: 'tok-abcdef123456' }), true);
  assert.equal(verifyLockOwnership(text, { pid: 4243, token: 'tok-abcdef123456' }), false);
  assert.equal(verifyLockOwnership(text, { pid: 4242, token: 'wrong-token-0000' }), false);
  assert.equal(verifyLockOwnership('not-json', { pid: 4242, token: 'tok-abcdef123456' }), false);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'audit-m34-lock-test-'));
  try {
    // 1) 归属匹配：rename 释放成功，原名不再存在
    const ownLock = path.join(tmp, 'chrome.lock');
    fs.writeFileSync(ownLock, text, 'utf8');
    const okRel = releaseChromeLockByRename(ownLock, { pid: 4242, token: 'tok-abcdef123456' }, 1798100000999);
    assert.equal(okRel.lockReleased, true);
    assert.equal(okRel.lockExistsAfterRelease, false);
    assert.ok(fs.existsSync(path.join(tmp, 'chrome.lock.released-1798100000999')));

    // 2) 归属不匹配：绝不 rename 或覆盖外来锁
    const foreignLock = path.join(tmp, 'foreign', 'chrome.lock');
    fs.mkdirSync(path.dirname(foreignLock), { recursive: true });
    fs.writeFileSync(foreignLock, text, 'utf8');
    const badRel = releaseChromeLockByRename(foreignLock, { pid: 9999, token: 'foreign-token-xyz' }, 1798100000888);
    assert.equal(badRel.lockReleased, false);
    assert.equal(badRel.lockExistsAfterRelease, true);
    assert.ok(fs.existsSync(foreignLock));
    assert.equal(fs.readFileSync(foreignLock, 'utf8'), text);

    // 3) slot 释放：rename 后的文件名不含 active 标识
    const slotDir = path.join(tmp, 'slots');
    fs.mkdirSync(slotDir, { recursive: true });
    const slotPath = path.join(slotDir, 'slot-audit-m34-test.lock');
    fs.writeFileSync(slotPath, JSON.stringify({ pid: 777, token: 'slot-token-abcdef' }), 'utf8');
    const srel = releaseSlotLockByRename(slotPath, { pid: 777, token: 'slot-token-abcdef' }, 1798100000777);
    assert.equal(srel.ok, true);
    assert.equal(isActiveSlotName(srel.releasedName), false);
    assert.equal(fs.existsSync(slotPath), false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Chrome 进程计数解析与进程树 own/foreign 隔离计算', () => {
  assert.equal(parseChromeCountOutput('0\r\n'), 0);
  assert.equal(parseChromeCountOutput('16\n'), 16);
  assert.equal(parseChromeCountOutput(''), -1);
  assert.equal(parseChromeCountOutput('error'), -1);
  const rows = parseChromeProcessRows('100|50\r\n101|100\r\n102|101\r\n200|1\r\nbad\r\n');
  assert.equal(rows.length, 4);
  const c = computeChromeTreeCounts(rows, 100, []);
  assert.equal(c.totalChromeCount, 4);
  assert.equal(c.ownChromeCount, 3);
  assert.equal(c.foreignChromeCount, 1);
  const noneOwn = computeChromeTreeCounts(rows, null, []);
  assert.equal(noneOwn.foreignChromeCount, 4);
});

test('四块聚合 JSON 自洽、样本剔除规则与篡改制检验', () => {
  const records = [];
  for (const block of FOUR_BLOCKS) {
    const n = block.startsWith('cold') ? 16 : 32;
    for (let i = 0; i < n; i += 1) records.push(makeMockRecord(block, i));
  }
  records.push(makeMockRecord('cold-deck', 99, { assertOk: false }));
  records.push(makeMockRecord('steady-deck', 98, { loadPct: 75 }));

  const part = partitionSamples(records, {});
  assert.equal(part.kept.length, 96);
  assert.equal(part.excluded.length, 2);

  const agg = aggregateFourBlocks(records, { mode: 'bare', label: 'unit-test' });
  const v = validateFourBlockAggregate(agg, { checkMinimums: true });
  assert.equal(v.ok, true, JSON.stringify(v.problems));
  assert.equal(agg.blocks['cold-deck'].sampleCount, 16);
  assert.equal(agg.blocks['steady-deck'].sampleCount, 32);
  assert.equal(agg.blocks['cold-deck'].frameMs.p50, agg.blocks['cold-deck'].frameMs.median);
  assert.equal(agg.excludedCount, 2);
  assert.equal(agg.keptSamples + agg.excludedCount, agg.totalRecordsInput);
  assert.equal(agg.comparisonVsEb90fb9.historicalCommit, 'eb90fb9');
  assert.equal(EB90FB9_LEDGER.frameMs['cold-deck'], 97.5);
  assert.equal(EB90FB9_LEDGER.frameMs['cold-battle'], 48.6);
  assert.equal(EB90FB9_LEDGER.frameMs['steady-deck'], 72.0);
  assert.equal(EB90FB9_LEDGER.frameMs['steady-battle'], 34.2);

  const tampered = JSON.parse(JSON.stringify(agg));
  tampered.blocks['cold-deck'].frameMs.p50 = tampered.blocks['cold-deck'].frameMs.median + 10;
  assert.equal(validateFourBlockAggregate(tampered).ok, false);

  const tampered2 = JSON.parse(JSON.stringify(agg));
  tampered2.blocks['steady-battle'].sampleCount = 15;
  tampered2.blocks['steady-battle'].sampleCounts = 15;
  assert.equal(validateFourBlockAggregate(tampered2, { checkMinimums: true }).ok, false);
});

test('收卷汇总：负载通过子集与全量样本子集区分、windowValid=false 不被改写为 true', () => {
  const records = [];
  for (const block of FOUR_BLOCKS) {
    for (let i = 0; i < 10; i += 1) {
      const r = makeMockRecord(block, i, { pointerUpSyncMs: 80 + i, loadPct: i === 9 ? 74.6 : 10 });
      records.push(r);
    }
  }
  const core = computeFourBlockCoreSummary(records);
  assert.equal(core.blocks['cold-deck'].frameMs.n, 10);
  assert.equal(core.loadPassingBlocks['cold-deck'].frameMs.n, 9);
  assert.equal(core.loadPassingBlocks['cold-deck'].pointerUpSyncMs.median, 84);
  assert.ok(core.caveat.includes('非正式达标窗参考值'));

  const fakeOuter = {
    runTag: 'formal-attempt-test',
    windowValid: false,
    windowValidFailedChecks: ['postWindowProbeWithin25Pct'],
    windowValidChecks: { postWindowProbeWithin25Pct: false },
    probes: { preWindow: { ratios: { aggregate18Us: 1.2 }, maxDeviationPct: 20, pass: true, primaryUs: 100 }, postWindow: { ratios: { aggregate18Us: 1.5 }, maxDeviationPct: 50, pass: false, primaryUs: 150 } },
  };
  const mkAttempt = (tag) => ({
    outerMeta: { ...fakeOuter, runTag: tag },
    fullReport: {},
    runnerResult: { bare: { records }, traceDiagnostic: null, environment: {} },
  });
  const combined = buildCombinedReport({ attempt1: mkAttempt('a1'), attempt2: mkAttempt('a2') });
  assert.equal(combined.windowValid, false);
  assert.equal(combined.summary.windowValid, false);
  assert.equal(combined.summary.formalAttemptsWindowValidTrue, 0);
  assert.equal(combined.summary.coldDeckFrameMsRefMedian, core.blocks['cold-deck'].frameMs.median);
});

test('P2 评审修正回归：Attempt-1 时间线不作伪干扰断言、pointerup 布局归因不作超证据定论', () => {
  const cav = buildCaveats();
  assert.equal(cav.length, 6);
  assert.ok(cav[1].includes('maxLoadPctObserved=74.64%'));
  assert.ok(cav[1].includes('loadPct>=60'));
  assert.ok(cav[1].includes('maxDev=50.6%'));
  assert.ok(cav[1].includes('0.9636'));
  assert.ok(cav[1].includes('19:26:24.716'));
  assert.ok(cav[1].includes('不作为第 7 对/postWindow 干扰窗证据'));
  assert.ok(cav[1].includes('外部负载来源未完全定因'));
  assert.ok(!cav[1].includes('19:26:27–19:30 间在本机另起 Chrome'));
  assert.ok(cav[4].includes('syncLayoutMs 恒为 0'));

  const statObj = (medianVal = 10) => ({ median: medianVal, p50: medianVal, p95: medianVal, min: medianVal, max: medianVal, n: 8 });
  const makeTestBlocks = (medianVal = 10) => Object.fromEntries(
    FOUR_BLOCKS.map((b) => [b, Object.fromEntries(
      ['frameMs', 'layoutMs', 'collectMs', 'drawMs', 'D', 'remainderMs', 'syncMs', 'pointerUpSyncMs', 'rowT', 'wallToSettled'].map((k) => [k, statObj(medianVal)]),
    )]),
  );
  const sample = {
    schemaVersion: 1,
    windowValid: false,
    generatedAt: '2026-12-24T12:00:00.000Z',
    caveats: cav,
    referenceFourBlocks: {
      blocks: makeTestBlocks(10),
      loadPassingBlocks: Object.fromEntries(FOUR_BLOCKS.map((b) => [b, { frameMs: statObj(10) }])),
      allFunctionalSamplesCount: 64,
      loadPassingSamplesCount: 64,
    },
    comparisonVsEb90fb9: null,
    attempts: [
      {
        outerMeta: { runTag: 'formal-attempt-1', windowValid: false, windowValidFailedChecks: ['probesPass'], windowValidChecks: {} },
        fullOuterMeta: { lockReleaseInfo: {}, baselineIntegrityAfter: { commitMatch: true, gitStatusClean: true, wasmSha256Match: true } },
        buildVerification: {},
        referenceFourBlocks: {
          blocks: makeTestBlocks(10),
          loadPassingBlocks: Object.fromEntries(FOUR_BLOCKS.map((b) => [b, { frameMs: statObj(10) }])),
          allFunctionalSamplesCount: 62,
          loadPassingSamplesCount: 62,
        },
        traceDiagnosticSummary: null,
      },
      {
        outerMeta: { runTag: 'formal-attempt-2', windowValid: false, windowValidFailedChecks: ['probesPass'], windowValidChecks: {} },
        fullOuterMeta: {},
        buildVerification: {},
        referenceFourBlocks: {
          blocks: makeTestBlocks(10),
          loadPassingBlocks: Object.fromEntries(FOUR_BLOCKS.map((b) => [b, { frameMs: statObj(10) }])),
          allFunctionalSamplesCount: 64,
          loadPassingSamplesCount: 64,
        },
        traceDiagnosticSummary: null,
      },
    ],
  };
  const md = renderCombinedMarkdown(sample);
  assert.ok(md.includes('非正式达标窗参考值，不作为 M0b 硬门通过证据'));
  assert.ok(md.includes('不作为第 7 对或 `postWindow` 的干扰窗证据'));
  assert.ok(md.includes('同步布局与 rAF 内布局的具体耗时占比不作定论') || md.includes('本次不作归因定论'));
  assert.ok(md.includes('实际间隔与历史并不完全相同'));
  assert.ok(!md.includes('卡组切换的重排大头发生在'));
  assert.ok(!md.includes('与历史 `phase1-ab-rebench.mjs:1005-1007` 同轨迹'));
});

test('M166 对抗回归：preLock 缺 ratioValues / ratioValues 为空 / pass=false 均失败关闭不抛错', () => {
  const missing = makeValidMeta();
  delete missing.probes.preLock.ratioValues;
  let r;
  assert.doesNotThrow(() => { r = evaluateWindowValid(missing, DEFAULT_WINDOW_POLICY); });
  assert.equal(r.windowValid, false);
  assert.ok(r.failedChecks.includes('preLockProbeWithinThreshold'));

  const empty = makeValidMeta();
  empty.probes.preLock.ratioValues = [];
  assert.equal(evaluateWindowValid(empty, DEFAULT_WINDOW_POLICY).windowValid, false);

  const passFalse = makeValidMeta();
  passFalse.probes.preLock.pass = false;
  assert.equal(evaluateWindowValid(passFalse, DEFAULT_WINDOW_POLICY).windowValid, false);

  const ratiosObj = makeValidMeta();
  ratiosObj.probes.preLock.ratioValues = { a: 1.0 };
  assert.equal(evaluateWindowValid(ratiosObj, DEFAULT_WINDOW_POLICY).windowValid, false);
});

test('M166 对抗回归：调用方 policy 只准收紧（放宽被钳回默认，空 minSampleCounts 不洗绿）', () => {
  const widenedDrift = makeValidMeta({ inLockPostDriftRatio: 1.9, maxLoadPctObserved: 89 });
  const r1 = evaluateWindowValid(widenedDrift, { ...DEFAULT_WINDOW_POLICY, driftRatioMin: 0.1, driftRatioMax: 2.0, maxLoadPct: 90 });
  assert.equal(r1.windowValid, false);

  const badRatio = makeValidMeta();
  badRatio.probes.postWindow.ratioValues = [1.9];
  const r2 = evaluateWindowValid(badRatio, { ...DEFAULT_WINDOW_POLICY, probeRatioMin: 0.5, probeRatioMax: 2.0 });
  assert.equal(r2.windowValid, false);

  const r3 = evaluateWindowValid(makeValidMeta({ sampleCounts: {} }), { ...DEFAULT_WINDOW_POLICY, minSampleCounts: {} });
  assert.equal(r3.windowValid, false);
  assert.ok(r3.failedChecks.includes('sampleCountsMeetMinimum'));

  const resolved = resolveWindowPolicy({ driftRatioMax: 2.0, probeRatioMin: 0.1, maxLoadPct: 90, minSampleCounts: { 'cold-deck': 0 } });
  assert.equal(resolved.driftRatioMax, 1.25);
  assert.equal(resolved.probeRatioMin, 0.75);
  assert.equal(resolved.maxLoadPct, 60);
  assert.equal(resolved.minSampleCounts['cold-deck'], 8);
  assert.equal(resolveWindowPolicy({ driftRatioMax: 1.1 }).driftRatioMax, 1.1);
  assert.equal(resolveWindowPolicy({}).probeRatioMax, 1.25);
});

test('M166 对抗回归：槽名含 released 单词不得误判为已释放；frameMs/loadPct 非数值类型剔除', () => {
  assert.equal(isActiveSlotName('slot-audit-released-check-4242-ab.lock'), true);
  assert.equal(isActiveSlotName('slot-audit-unreleased-1-x.lock'), true);
  assert.equal(isActiveSlotName('released-slot-a-123.lock'), false);
  assert.equal(isActiveSlotName('slot-a.lock.released-1798'), false);
  assert.equal(countActiveSlotsFromNames(['slot-audit-released-check-1-a.lock', 'released-slot-a-2.lock']), 1);

  const nullFrame = makeMockRecord('cold-deck', 900, { peak: { frameMs: null, layoutMs: 40, paintMs: 65, collectMs: 15, drawMs: 18, kernelMs: 5 } });
  const emptyFrame = makeMockRecord('cold-deck', 901, { peak: { frameMs: '', layoutMs: 40, paintMs: 65, collectMs: 15, drawMs: 18, kernelMs: 5 } });
  const part = partitionSamples([nullFrame, emptyFrame], {});
  assert.equal(part.kept.length, 0);
  assert.equal(part.excluded.length, 2);

  const strLoad = makeMockRecord('cold-deck', 902, { loadPct: '75' });
  assert.equal(partitionSamples([strLoad], {}).kept.length, 0);
  assert.equal(partitionSamples([strLoad], { maxLoadPct: 90 }).kept.length, 0);
});

test('M166-R1 回归：partitionSamples 数值负载经 caller.maxLoadPct 不得放宽 60% 硬门，非有限值回退默认', () => {
  const hot75 = makeMockRecord('cold-deck', 910, { loadPct: 75 });
  const widened = partitionSamples([hot75], { maxLoadPct: 90 });
  assert.equal(widened.kept.length, 0, '数值 loadPct=75 配合 maxLoadPct=90 不得洗入 kept');
  assert.ok(widened.excluded[0].reasons.some((r) => r.startsWith('loadPct>=60')), '应以载荷硬门 60 而非放宽值 90 剔除');

  const mid55 = makeMockRecord('cold-deck', 911, { loadPct: 55 });
  const tightened = partitionSamples([mid55], { maxLoadPct: 50 });
  assert.equal(tightened.kept.length, 0, 'caller 收紧到 50 时 loadPct=55 应剔除');
  assert.equal(partitionSamples([mid55], {}).kept.length, 1, '默认 60 下 loadPct=55 应保留');

  for (const bad of [Infinity, NaN, '90', null]) {
    const p = partitionSamples([hot75], { maxLoadPct: bad });
    assert.equal(p.kept.length, 0, `非有限 maxLoadPct=${String(bad)} 应回退 60 并剔除 loadPct=75`);
  }
  assert.equal(partitionSamples([hot75], null).kept.length, 0, 'options 为 null 不得抛错且按默认 60 剔除');
  assert.equal(aggregateFourBlocks([hot75], { maxLoadPct: 90 }).keptSamples, 0, 'aggregateFourBlocks 透传放宽选项同样不得洗入');
});

test('bench-baseline 工具代码无 eval( / new Function 字面量，不调用 npm install', () => {
  const files = fs.readdirSync(TOOLS_DIR).filter((f) => f.endsWith('.mjs'));
  assert.ok(files.length >= 8);
  for (const f of files) {
    const text = fs.readFileSync(path.join(TOOLS_DIR, f), 'utf8');
    assert.ok(!/\beval\s*\(/.test(text), `${f} 含 eval(`);
    assert.ok(!/new\s+Function\s*\(/.test(text), `${f} 含 new Function(`);
    assert.ok(!/\bnpm\s+install\b/.test(text), `${f} 含 npm install`);
    assert.ok(!/\bnpm\s+ci\b/.test(text), `${f} 含 npm ci`);
  }
});
