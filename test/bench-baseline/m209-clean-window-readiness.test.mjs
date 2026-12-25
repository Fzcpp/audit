import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  PROBE_METHOD_SEGMENTED_V2,
  KERNEL_PROBE_V2_METHOD,
} from '../../tools/bench-baseline/probe-sampling.mjs';
import { FROZEN_THROUGHPUT_BASELINE_405BC22 } from '../../tools/bench-baseline/probe-method-sim.mjs';
import {
  resolveKernelProbeAssetPaths,
  kernelProbeV2MissingAssets,
  isKernelProbeResult,
  classifyPreLockProbeResult,
  runKernelStepProbe,
} from '../../tools/bench-baseline/probe.mjs';
import {
  PROTOCOL_POLICY,
  applyOuterWindowVerdict,
  runKernelProbeForWindow,
  summarizeOuterMeta,
} from '../../tools/bench-baseline/wrapper.mjs';
import {
  aggregateFourBlocks,
  validateFourBlockAggregate,
} from '../../tools/bench-baseline/aggregate.mjs';
import { FOUR_BLOCKS } from '../../tools/bench-baseline/stats.mjs';
import { renderMarkdownReport } from '../../tools/bench-baseline/make-report.mjs';
import { evaluateWindowValid } from '../../tools/bench-baseline/lock-lib.mjs';
import { evaluateCleanWindow } from '../../src/perf-gate/window-validator.mjs';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const WRAPPER_PATH = path.resolve(TEST_DIR, '..', '..', 'tools', 'bench-baseline', 'wrapper.mjs');

const MINIMAL_PROBE_WASM_BYTES = Uint8Array.from([
  0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00,
  0x01, 0x0f, 0x03, 0x60, 0x01, 0x7f, 0x01, 0x7f, 0x60, 0x02, 0x7f, 0x7f, 0x00, 0x60, 0x00, 0x01, 0x7f,
  0x03, 0x04, 0x03, 0x00, 0x01, 0x02,
  0x05, 0x03, 0x01, 0x00, 0x01,
  0x07, 0x2d, 0x04,
  0x06, 0x6d, 0x65, 0x6d, 0x6f, 0x72, 0x79, 0x02, 0x00,
  0x05, 0x61, 0x6c, 0x6c, 0x6f, 0x63, 0x00, 0x00,
  0x0b, 0x6b, 0x65, 0x72, 0x6e, 0x65, 0x6c, 0x5f, 0x73, 0x74, 0x65, 0x70, 0x00, 0x01,
  0x0a, 0x72, 0x65, 0x73, 0x75, 0x6c, 0x74, 0x5f, 0x70, 0x74, 0x72, 0x00, 0x02,
  0x0a, 0x10, 0x03,
  0x05, 0x00, 0x41, 0x80, 0x08, 0x0b,
  0x02, 0x00, 0x0b,
  0x05, 0x00, 0x41, 0x80, 0x01, 0x0b,
]);

function makeTempDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ } });
  return dir;
}

function writeProbeFixture(root, { wasmVersions = ['41fca03'], frameCount = 38 } = {}) {
  const outDir = path.join(root, 'out');
  const wasmDir = path.join(outDir, 'analysis-41fca03');
  const baselineDir = path.join(outDir, 'b18-step2d');
  fs.mkdirSync(wasmDir, { recursive: true });
  fs.mkdirSync(baselineDir, { recursive: true });
  for (const v of wasmVersions) {
    fs.writeFileSync(path.join(wasmDir, `wasm-${v}.wasm`), MINIMAL_PROBE_WASM_BYTES);
  }
  const frameInput = Buffer.from(new Uint8Array(64).fill(0)).toString('base64');
  fs.writeFileSync(
    path.join(outDir, 'captured-idle-frames.json'),
    JSON.stringify({ frames: Array.from({ length: frameCount }, () => ({ input: frameInput })) }),
    'utf8',
  );
  fs.writeFileSync(
    path.join(baselineDir, 'throughput-baseline-405bc22.json'),
    JSON.stringify({ newBaseline: { ...FROZEN_THROUGHPUT_BASELINE_405BC22 } }),
    'utf8',
  );
  return { outDir, wasmDir, baselineJson: path.join(baselineDir, 'throughput-baseline-405bc22.json') };
}

function makeProbeResult(ratiosObj, { method = PROBE_METHOD_SEGMENTED_V2, pass = true, maxDeviationPct = 5.2 } = {}) {
  return {
    mode: `kernel_step-38frame-${KERNEL_PROBE_V2_METHOD.wasmVersion}-segmented-median-v2`,
    method,
    label: 'm209-test-probe',
    pass,
    maxDeviationPct,
    ratios: ratiosObj,
    ratioValues: Object.values(ratiosObj),
    primaryUs: 15733.5,
    segmentCount: KERNEL_PROBE_V2_METHOD.segmentCount,
    passesPerSegment: KERNEL_PROBE_V2_METHOD.passesPerSegment,
  };
}

const CLEAN_RATIOS = {
  timer9MedUs: 1.01,
  elixir3MedUs: 0.99,
  idle16TotalUs: 1.02,
  deckUs: 1.0,
  battleUs: 1.01,
  aggregate18Us: 1.012,
};

function makeCleanMeta(overrides = {}) {
  return {
    drainTimedOut: false,
    waitForQuietSec: 5.7,
    slotsBeforeLock: 0,
    preSlotsBeforeLock: 0,
    postSlotsBeforeRelease: 0,
    preChromeCount: 0,
    postChromeCount: 0,
    foreignChromeMax: 0,
    foreignAccountingConsistent: true,
    lockCreatedByWrapper: true,
    lockHeldThroughout: true,
    lockHeldThroughoutOuterRun: true,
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
    functionalPass: true,
    sampleCounts: { 'cold-deck': 16, 'cold-battle': 16, 'steady-deck': 32, 'steady-battle': 32 },
    maxLoadPctObserved: 12.5,
    allLoadsOk: true,
    inLockPostDriftRatio: 1.04,
    outerPostDriftRatio: 0.98,
    postDriftRatio: 1.04,
    probesPass: false,
    probes: {
      preLockAttempts: [],
      preLock: makeProbeResult(CLEAN_RATIOS, { maxDeviationPct: 3.1 }),
      preWindow: makeProbeResult(CLEAN_RATIOS),
      postWindow: makeProbeResult(CLEAN_RATIOS, { maxDeviationPct: 6.4 }),
      outerPreCpu: null,
      outerPostCpu: null,
      policy: PROTOCOL_POLICY,
    },
    windowValid: false,
    windowValidFailedChecks: [],
    windowValidChecks: {},
    ...overrides,
  };
}

function makeMockRecord(block, i, over = {}) {
  const baseFrame = { 'cold-deck': 90, 'cold-battle': 46, 'steady-deck': 66, 'steady-battle': 32 }[block];
  const layoutMs = 30 + i * 0.5;
  const collectMs = 12;
  const paintMs = collectMs + 20;
  const frameMs = baseFrame + (i % 4) - 1;
  return {
    sampleId: `${block}-${i}`,
    block,
    mode: 'bare',
    syncMs: 7 + (i % 3),
    pointerUpSyncMs: 60 + i,
    rowT: +(frameMs + 12 + (i % 2)).toFixed(2),
    wallToSettled: +(frameMs + 28 + (i % 3)).toFixed(2),
    assertOk: true,
    targetVisibleEnd: true,
    settled: true,
    loadPct: 6,
    peak: { frameMs, layoutMs, paintMs, collectMs, drawMs: 16, kernelMs: 4 },
    ...over,
  };
}

test('M209 outerMeta 判定写回：probesPass 落盘且可供 perf-gate evaluateCleanWindow 现场复核', () => {
  const meta = makeCleanMeta();
  delete meta.probes.preWindow.ratioValues;
  delete meta.preLockProbeRequired;
  const verdict = applyOuterWindowVerdict(meta, { method: PROBE_METHOD_SEGMENTED_V2 });
  assert.equal(verdict.windowValid, true, JSON.stringify(verdict.failedChecks));
  assert.deepEqual(verdict.failedChecks, []);
  assert.equal(meta.probesPass, true, 'probesPass 必须写回 outerMeta 而不是只存在于 evalMeta 副本');
  assert.equal(meta.windowValid, true);
  assert.equal(meta.preLockProbeRequired, true, 'outerMeta 需持久化 preLockProbeRequired 供 perf-gate 复核');
  assert.deepEqual(meta.probes.preWindow.ratioValues, Object.values(CLEAN_RATIOS), '仅含 ratios 的探针也应规范化写入 ratioValues');
  assert.equal(Array.isArray(meta.probes.postWindow.ratioValues), true);

  const bench = evaluateWindowValid(meta, PROTOCOL_POLICY);
  assert.equal(bench.windowValid, true, JSON.stringify(bench.failedChecks));
  const pg = evaluateCleanWindow({ outerMeta: meta });
  assert.equal(pg.windowValid, true, JSON.stringify(pg.failedChecks));
  assert.deepEqual(pg.failedChecks, []);
  assert.deepEqual(pg.checks, bench.checks);
  assert.equal(pg.exclusiveWindow, true);
});

test('M209 outerMeta 判定负例：postWindow 比值越界与缺探针均失败关闭且与 perf-gate 对齐', () => {
  const badPost = makeCleanMeta();
  const badRatios = { ...CLEAN_RATIOS, aggregate18Us: 1.31 };
  badPost.probes.postWindow = makeProbeResult(badRatios, { pass: false, maxDeviationPct: 31 });
  const verdict = applyOuterWindowVerdict(badPost, { method: PROBE_METHOD_SEGMENTED_V2 });
  assert.equal(verdict.windowValid, false);
  assert.equal(badPost.probesPass, false);
  assert.ok(verdict.failedChecks.includes('probesPass'));
  assert.ok(verdict.failedChecks.includes('postWindowProbeWithin25Pct'));
  const pg = evaluateCleanWindow({ outerMeta: badPost });
  assert.equal(pg.windowValid, false);
  assert.deepEqual([...pg.failedChecks].sort(), [...verdict.failedChecks].sort());

  const noProbes = makeCleanMeta();
  delete noProbes.probes;
  let noThrowVerdict;
  assert.doesNotThrow(() => { noThrowVerdict = applyOuterWindowVerdict(noProbes, { method: PROBE_METHOD_SEGMENTED_V2 }); });
  assert.equal(noThrowVerdict.windowValid, false);
  assert.equal(noProbes.probesPass, false);
  assert.ok(noThrowVerdict.failedChecks.includes('probesPass'));
  assert.ok(noThrowVerdict.failedChecks.includes('preLockProbeWithinThreshold'));
});

test('M209 缺冻结资产的 cpu-loop-v2-fallback 诚实标回退、不产生 ratioValues，且 pre-lock 分类器硬拒绝建锁', (t) => {
  const dir = makeTempDir(t, 'audit-m209-missing-assets-');
  const paths = {
    framesPath: path.join(dir, 'frames.json'),
    wasmDir: path.join(dir, 'wasm'),
    baselineJson: path.join(dir, 'baseline.json'),
  };
  const fb = runKernelStepProbe({ label: 'm209-fallback', paths, iterations: 20000 });
  assert.equal(fb.mode, 'cpu-loop-v2-fallback');
  assert.equal(fb.fallback, true);
  assert.equal(fb.assetsAvailable, false);
  assert.equal(fb.fallbackReason, 'kernel-probe-assets-unavailable');
  assert.equal(fb.fallbackFrom, PROBE_METHOD_SEGMENTED_V2);
  assert.deepEqual(fb.ratioValues, [], 'CPU 回退不得伪造 ratioValues');
  assert.equal(Array.isArray(fb.missingAssets), true);
  assert.equal(fb.missingAssets.length, 3);
  assert.equal(kernelProbeV2MissingAssets(paths).length, 3);
  assert.equal(isKernelProbeResult(fb), false);

  const decision = classifyPreLockProbeResult(fb, { method: PROBE_METHOD_SEGMENTED_V2, thresholdPct: 25 });
  assert.equal(decision.accepted, false);
  assert.equal(decision.hardRefuse, true);
  assert.equal(decision.retryable, false);
  assert.ok(decision.reason.includes('probe-fallback'));

  const genuine = makeProbeResult(CLEAN_RATIOS, { maxDeviationPct: 4.2 });
  assert.equal(isKernelProbeResult(genuine, PROBE_METHOD_SEGMENTED_V2), true);
  const accepted = classifyPreLockProbeResult(genuine, { method: PROBE_METHOD_SEGMENTED_V2, thresholdPct: 25 });
  assert.equal(accepted.accepted, true);
  const boundary = classifyPreLockProbeResult(makeProbeResult(CLEAN_RATIOS, { maxDeviationPct: 25 }), { method: PROBE_METHOD_SEGMENTED_V2, thresholdPct: 25 });
  assert.equal(boundary.accepted, false);
  assert.equal(boundary.retryable, true);
  const wrongMethod = classifyPreLockProbeResult(makeProbeResult(CLEAN_RATIOS, { method: 'legacy' }), { method: PROBE_METHOD_SEGMENTED_V2, thresholdPct: 25 });
  assert.equal(wrongMethod.accepted, false);
  assert.equal(wrongMethod.hardRefuse, true);

  const fallbackMeta = makeCleanMeta();
  fallbackMeta.probes.preLock = fb;
  fallbackMeta.probes.preWindow = fb;
  fallbackMeta.probes.postWindow = fb;
  const verdict = applyOuterWindowVerdict(fallbackMeta, { method: PROBE_METHOD_SEGMENTED_V2 });
  assert.equal(verdict.windowValid, false);
  assert.equal(fallbackMeta.probesPass, false);
  for (const key of ['probesPass', 'preWindowProbeWithin25Pct', 'postWindowProbeWithin25Pct', 'preLockProbeWithinThreshold']) {
    assert.ok(verdict.failedChecks.includes(key), `fallback 探针应触发 ${key}`);
  }
  const pg = evaluateCleanWindow({ outerMeta: fallbackMeta });
  assert.equal(pg.windowValid, false);
  assert.deepEqual([...pg.failedChecks].sort(), [...verdict.failedChecks].sort());
});

test('M209 FROZEN 资产解析：相对路径遵守 cwd、wasmVersion 选对应 wasm、typoraRoot 优先且 wrapper 透传', (t) => {
  const cwdDir = makeTempDir(t, 'audit-m209-cwd-');
  fs.mkdirSync(path.join(cwdDir, 'w'), { recursive: true });
  fs.writeFileSync(path.join(cwdDir, 'f.json'), '{}');
  fs.writeFileSync(path.join(cwdDir, 'b.json'), '{}');
  const viaCwd = resolveKernelProbeAssetPaths({
    framesPath: 'f.json',
    wasmDir: 'w',
    baselineJson: 'b.json',
    cwd: cwdDir,
    env: {},
  });
  assert.equal(viaCwd.framesPath, path.join(cwdDir, 'f.json'));
  assert.equal(viaCwd.wasmDir, path.join(cwdDir, 'w'));
  assert.equal(viaCwd.baselineJson, path.join(cwdDir, 'b.json'));

  const root = makeTempDir(t, 'audit-m209-assets-');
  const auditDir = path.join(root, 'audit');
  fs.mkdirSync(auditDir, { recursive: true });
  const typoraRoot = path.join(root, 'typora-root');
  fs.mkdirSync(typoraRoot, { recursive: true });
  fs.writeFileSync(path.join(typoraRoot, 'package.json'), JSON.stringify({ name: 'typora' }));
  const typoraAssets = writeProbeFixture(typoraRoot, { wasmVersions: ['41fca03'] });
  const layoutRoot = path.join(root, 'typora-wt-layout');
  const layoutAssets = writeProbeFixture(layoutRoot, { wasmVersions: ['custom1'] });

  const withTyporaRoot = resolveKernelProbeAssetPaths({ typoraRoot, auditDir, env: {} });
  assert.equal(withTyporaRoot.framesPath, path.join(typoraRoot, 'out', 'captured-idle-frames.json'), 'typoraRoot 应在兄弟目录之前被优先解析');
  assert.equal(withTyporaRoot.wasmDir, typoraAssets.wasmDir);

  const customVersion = resolveKernelProbeAssetPaths({ typoraRoot, auditDir, env: {}, wasmVersion: 'custom1' });
  assert.equal(customVersion.wasmVersion, 'custom1', '显式 wasmVersion 必须回显而不是被写死为 41fca03');
  assert.equal(customVersion.wasmDir, layoutAssets.wasmDir, 'wasmDir 候选必须按请求的 wasmVersion 查找对应 wasm 文件');
  assert.deepEqual(kernelProbeV2MissingAssets(customVersion, 'custom1'), []);
  assert.equal(kernelProbeV2MissingAssets(withTyporaRoot, '41fca03').length, 0);

  const wrapperProbe = runKernelProbeForWindow({
    label: 'm209-wrapper-typora-root',
    thresholdPct: 25,
    method: PROBE_METHOD_SEGMENTED_V2,
    typoraRoot,
    auditDir,
    env: {},
  });
  assert.equal(isKernelProbeResult(wrapperProbe, PROBE_METHOD_SEGMENTED_V2), true, `期望走 kernel-probe 而非回退，实际 mode=${wrapperProbe.mode}`);
  assert.equal(wrapperProbe.fallbackFrom, undefined);
  assert.equal(wrapperProbe.assetsAvailable, undefined);
  assert.equal(wrapperProbe.mode.startsWith('kernel_step-'), true);
  assert.equal(Object.keys(wrapperProbe.ratios || {}).length, 6);

  const noRootProbe = runKernelStepProbe({
    label: 'm209-no-root-refuse',
    thresholdPct: 25,
    method: PROBE_METHOD_SEGMENTED_V2,
    auditDir,
    env: {},
  });
  assert.equal(noRootProbe.mode, 'cpu-loop-v2-fallback');
  assert.equal(classifyPreLockProbeResult(noRootProbe, { method: PROBE_METHOD_SEGMENTED_V2, thresholdPct: 25 }).accepted, false);

  const wrapperSrc = fs.readFileSync(WRAPPER_PATH, 'utf8');
  assert.ok((wrapperSrc.match(/runKernelProbeForWindow\(\{/g) || []).length >= 3, 'wrapper 的 preLock/preWindow/postWindow 三处 kernel 探针均应透传 typoraRoot');
  assert.ok(wrapperSrc.includes('classifyPreLockProbeResult(p'), 'wrapper pre-lock 循环应使用诚实拒绝分类器');
  assert.ok(wrapperSrc.includes('applyOuterWindowVerdict(outerMeta'), 'wrapper 各退出路径应统一写回 outerMeta 判定');
});

test('M209 报告 schema：aggregate 记录 pointerUpSyncMs/row.t/wallToSettled 与 layoutMs-vs-Lp 口径，make-report 展示回退标注', () => {
  const records = [];
  for (const block of FOUR_BLOCKS) {
    const n = block.startsWith('cold') ? 3 : 4;
    for (let i = 0; i < n; i += 1) records.push(makeMockRecord(block, i));
  }
  const agg = aggregateFourBlocks(records, { mode: 'bare', label: 'm209-schema' });
  const validation = validateFourBlockAggregate(agg, { checkMinimums: false });
  assert.equal(validation.ok, true, JSON.stringify(validation.problems));
  for (const block of FOUR_BLOCKS) {
    const b = agg.blocks[block];
    assert.equal(b.pointerUpSyncMs.n, b.sampleCount, `${block}.pointerUpSyncMs.n 应等于 sampleCount`);
    assert.equal(b.pointerUpSyncMs.n, b.wallToSettled.n);
    assert.equal(b.pointerUpSyncMs.n, b.rowT.n);
    assert.equal(b.exclusive.layoutMsIncludesKernelMs, true);
    assert.equal(b.exclusive.lpExactAvailable, false);
    assert.equal(b.exclusive.layoutMs.median, b.exclusive.LpUpperBoundEqualsLayoutMs.median);
  }

  const legacyRecords = FOUR_BLOCKS.flatMap((block) => [0, 1].map((i) => {
    const r = makeMockRecord(block, i);
    delete r.pointerUpSyncMs;
    return r;
  }));
  const legacyAgg = aggregateFourBlocks(legacyRecords, { mode: 'bare', label: 'm209-legacy-schema' });
  assert.equal(legacyAgg.blocks['cold-deck'].pointerUpSyncMs.n, 0);
  assert.equal(validateFourBlockAggregate(legacyAgg, { checkMinimums: false }).ok, true);

  const nullWallRecords = [...records.slice(0, 3), makeMockRecord('cold-deck', 9, { wallToSettled: null })];
  const nullWallAgg = aggregateFourBlocks(nullWallRecords, { mode: 'bare', label: 'm209-null-wall' });
  assert.equal(nullWallAgg.blocks['cold-deck'].sampleCount, 4);
  assert.equal(nullWallAgg.blocks['cold-deck'].wallToSettled.n, 3, 'null wallToSettled 不得被 Number(null)=0 当 0ms 计入统计');
  assert.ok(nullWallAgg.blocks['cold-deck'].wallToSettled.min > 0);
  assert.equal(validateFourBlockAggregate(nullWallAgg, { checkMinimums: false }).ok, false, 'wallToSettled 缺样本应失败关闭而非按 0ms 通过');

  const fallbackProbe = {
    mode: 'cpu-loop-v2-fallback',
    method: PROBE_METHOD_SEGMENTED_V2,
    pass: true,
    maxDeviationPct: 3.2,
    primaryUs: 15000,
    fallbackFrom: PROBE_METHOD_SEGMENTED_V2,
    fallbackReason: 'kernel-probe-assets-unavailable',
  };
  const md = renderMarkdownReport({
    windowValid: false,
    windowValidLabel: '无效窗仅参考（windowValid=false）',
    windowValidFailedChecks: ['probesPass'],
    generatedAt: '2026-12-25T00:00:00.000Z',
    outerMeta: {
      runTag: 'm209-test',
      probes: {},
      windowValidChecks: {},
      maxLoadPctObserved: 10,
      allLoadsOk: true,
    },
    bare: agg,
    traceDiagnostic: null,
    buildVerification: {},
    baselineIntegrity: {},
    environment: {},
    probes: { preLock: fallbackProbe, preWindow: fallbackProbe, postWindow: fallbackProbe },
  });
  assert.ok(md.includes('#### `pointerUpSyncMs`'), 'make-report §4.2 应包含 pointerUpSyncMs 表格');
  assert.ok(md.includes('#### `row.t（rowT）`'), 'make-report §4.2 应显式标注 row.t（rowT）');
  assert.ok(md.includes('#### `wallToSettled`'));
  assert.ok(md.includes('未扣 K 的布局总耗时（含 K）'), 'make-report 应显式说明 layoutMs 含 K 非 Lp');
  assert.ok(md.includes('LpUpperBoundEqualsLayoutMs'));
  assert.ok(md.includes('回退=cpu-loop-v2-fallback'), 'make-report 应暴露探针回退原因而不是伪装成 kernel-probe');

  const summary = summarizeOuterMeta({
    runTag: 'm209-test',
    windowValid: true,
    windowValidFailedChecks: [],
    probesPass: true,
    inLockPostDriftRatio: 1.04,
    outerPostDriftRatio: 1.31,
    postDriftRatio: 1.31,
  });
  assert.equal(summary.probesPass, true);
  assert.equal(summary.inLockPostDriftRatio, 1.04);
  assert.equal(summary.postDriftRatio, 1.31);
  assert.equal(summary.outerPostDriftRatio, 1.31);
});
