import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  measureHotpath,
  runBenchmarkSuite,
  DEFAULT_MEASURE_OPTIONS,
} from '../../tools/hotpath-audit/measure-hotpath.mjs';
import {
  scanHotpathAllocations,
  collectTargetFiles,
  AUDIT_ROOT,
} from '../../tools/hotpath-audit/scan-allocations.mjs';
import {
  runFullAudit,
  buildMarkdownReport,
  buildOptimizationRecommendations,
  RESULTS_JSON_NAME,
  REPORT_MD_NAME,
} from '../../tools/hotpath-audit/run-audit.mjs';

let sharedBenchmarkPromise = null;

function getSharedBenchmarkSuite() {
  if (!sharedBenchmarkPromise) {
    sharedBenchmarkPromise = runBenchmarkSuite({
      iterations: 8000,
      warmupBatches: DEFAULT_MEASURE_OPTIONS.warmupBatches,
      batches: DEFAULT_MEASURE_OPTIONS.batches,
      timeoutMs: 90000,
    });
  }
  return sharedBenchmarkPromise;
}

function readCommittedReport() {
  const jsonPath = path.join(AUDIT_ROOT, 'reports', 'hotpath-audit', RESULTS_JSON_NAME);
  const mdPath = path.join(AUDIT_ROOT, 'reports', 'hotpath-audit', REPORT_MD_NAME);
  assert.ok(fs.existsSync(jsonPath), 'committed results JSON exists');
  assert.ok(fs.existsSync(mdPath), 'committed Markdown report exists');
  const committed = JSON.parse(fs.readFileSync(jsonPath, 'utf8').replace(/\r\n?/g, '\n'));
  return { committed, mdPath };
}

function assertPositiveFinite(value, label) {
  assert.equal(typeof value, 'number', `${label} must be a number, got ${typeof value}`);
  assert.ok(Number.isFinite(value), `${label} must be finite, got ${value}`);
  assert.ok(value > 0, `${label} must be > 0, got ${value}`);
}

function assertBenchmarkEntries(benchmarks, labelPrefix, expectedBatches) {
  assert.ok(benchmarks.length >= 6 && benchmarks.length <= 10, `${labelPrefix}: expected 6..10 real benchmarks, got ${benchmarks.length}`);
  const byName = new Map(benchmarks.map((b) => [b.name, b]));
  assert.ok(byName.has('penRun'), 'includes src/text-l1/pen-run.mjs penRun');
  assert.ok(byName.has('measureSlotText'), 'includes measureSlotText');
  assert.ok(byName.has('coalesceWrites') && byName.has('planReconcile'), 'includes reconcile small slot benchmarks');

  for (const b of benchmarks) {
    const label = `${labelPrefix}.${b.name}`;
    assert.ok(typeof b.modulePath === 'string' && b.modulePath.startsWith('src/'), `${label} comes from real src/ module`);
    assertPositiveFinite(b.nsPerOp.median, `${label}.nsPerOp.median`);
    assertPositiveFinite(b.nsPerOp.p95, `${label}.nsPerOp.p95`);
    assertPositiveFinite(b.nsPerOpExcludingGc.median, `${label}.nsPerOpExcludingGc.median`);
    assert.ok(Number.isFinite(b.heapBytesPerOp.median), `${label}.heapBytesPerOp.median finite`);
    assert.ok(b.heapBytesPerOp.median >= 0, `${label}.heapBytesPerOp.median non-negative`);
    assert.equal(b.heapBytesPerOp.samples.length, expectedBatches, `${label} has ${expectedBatches} formal heap samples`);
    assert.equal(b.jsonHookRestored, true, `${label} restored JSON.stringify`);
    assert.ok(Number.isFinite(b.jsonStringifyCallsPerOp) && b.jsonStringifyCallsPerOp >= 0 && b.jsonStringifyCallsPerOp <= 1, `${label}.jsonStringifyCallsPerOp in [0,1] finite`);
  }
  assert.ok(byName.has('textBundleContentKey'), 'includes TextBundle content key benchmark');
}

test('DEFAULT_MEASURE_OPTIONS uses bounded nursery (16MB semi-space) and bounded old-space (1024MB) to prevent Linux OOM', () => {
  assert.equal(DEFAULT_MEASURE_OPTIONS.semiSpaceSizeMb, 16);
  assert.equal(DEFAULT_MEASURE_OPTIONS.maxOldSpaceSizeMb, 1024);
  assert.equal(DEFAULT_MEASURE_OPTIONS.iterations, 20000);
  assert.equal(DEFAULT_MEASURE_OPTIONS.batches, 15);
});

test('measureHotpath JSON.stringify hook counts calls accurately and restores original reference', async () => {
  const originalStringify = JSON.stringify;
  let localCounter = 0;
  const countingTarget = () => {
    localCounter += 1;
    if (localCounter % 2 === 0) return originalStringify({ a: localCounter });
    return JSON.stringify([localCounter]);
  };

  try {
    const result = await measureHotpath(countingTarget, {
      iterations: 300,
      warmupBatches: 1,
      batches: 3,
    });

    assert.equal(result.jsonHookRestored, true, 'hook restored flag true');
    assert.strictEqual(JSON.stringify, originalStringify, 'global JSON.stringify identity restored after measureHotpath');
    assert.equal(result.jsonStringifyCallsPerOp, 0.5, 'target calls JSON.stringify on every 2nd invocation');
    assert.equal(result.jsonStringifyCallsTotal, 3 * 300 * 0.5, 'counted calls in measured batches exact');

    const everyCall = await measureHotpath(() => JSON.stringify({ k: 1 }), { iterations: 300, warmupBatches: 1, batches: 3 });
    assert.equal(everyCall.jsonStringifyCallsPerOp, 1, 'target calling JSON.stringify every op yields exact ratio 1');
    assert.strictEqual(JSON.stringify, originalStringify);

    assertPositiveFinite(result.nsPerOp.median, 'nsPerOp.median');
    assertPositiveFinite(result.nsPerOp.p95, 'nsPerOp.p95');
    assert.ok(Array.isArray(result.nsPerOp.samples) && result.nsPerOp.samples.length === 3);
    assert.ok(Number.isFinite(result.heapBytesPerOp.median));

    const nonJson = await measureHotpath((i) => (i * 3) & 7, { iterations: 200, warmupBatches: 1, batches: 3 });
    assert.equal(nonJson.jsonStringifyCallsPerOp, 0);
    assert.equal(nonJson.jsonHookRestored, true);
    assert.strictEqual(JSON.stringify, originalStringify);
  } finally {
    JSON.stringify = originalStringify;
  }
});

test('measureHotpath restores JSON.stringify even when benchmark target throws', async () => {
  const originalStringify = JSON.stringify;
  let calls = 0;
  await assert.rejects(
    measureHotpath(() => {
      calls += 1;
      if (calls > 2500) throw new Error('intentional failure');
      return JSON.stringify({ x: 1 });
    }, { iterations: 1000, warmupBatches: 3, batches: 3 }),
    /intentional failure/,
  );
  assert.strictEqual(JSON.stringify, originalStringify, 'JSON.stringify restored in finally after throw');
});

test('runBenchmarkSuite spawns --expose-gc child with bounded heap flags and runs real hot-path modules (shared singleton run)', async () => {
  const result = await getSharedBenchmarkSuite();

  assert.equal(result.environment.exposeGc, true, 'child process has global.gc via --expose-gc');
  assert.equal(result.environment.semiSpaceSizeMb, 16);
  assert.ok(result.environment.execArgv.includes('--max-semi-space-size=16'));
  assert.ok(result.environment.execArgv.includes('--max-old-space-size=1024'));
  assert.equal(result.supplementaryProbes.length, 2);
  assertBenchmarkEntries(result.benchmarks, 'live', DEFAULT_MEASURE_OPTIONS.batches);
});

test('committed report JSON is self-consistent and rescan of its recorded file subset succeeds without depending on other src directories', () => {
  const { committed } = readCommittedReport();
  assert.equal(committed.kind, 'hotpath-audit-report');
  assert.ok(Array.isArray(committed.recommendations));
  assert.ok(committed.recommendations.length >= 3 && committed.recommendations.length <= 5, '3..5 concrete optimization recommendations');

  const s = committed.scan.summary;
  assert.ok(s.fileCount >= 20, 'committed scan covers >=20 files');
  assert.equal(committed.scan.files.length, s.fileCount, 'scan.files.length equals summary.fileCount');
  assert.equal(s.topOffenders.length, 20);
  assert.equal(s.topOffendersExcludingThrow.length, 20);
  assert.equal(s.topFunctions.length, 20);
  assert.equal(s.topFunctionsExcludingThrow.length, 20);
  for (const fnSummary of s.topFunctions) {
    assert.ok(Number.isInteger(fnSummary.line) && fnSummary.line > 0);
    assert.ok(typeof fnSummary.qualifiedName === 'string' && fnSummary.qualifiedName.length > 0);
    assert.ok(Number.isInteger(fnSummary.allocScore) && fnSummary.allocScore > 0);
  }

  const expectedTotals = { totalFunctionCount: 0, candidateFunctionCount: 0, functionsWithAllocations: 0, totalAllocScore: 0 };
  const committedPaths = [];
  for (const f of committed.scan.files) {
    committedPaths.push(f.path);
    expectedTotals.totalFunctionCount += f.functionCount;
    expectedTotals.candidateFunctionCount += f.candidateFunctionCount;
    expectedTotals.functionsWithAllocations += f.functionsWithAllocations;
    expectedTotals.totalAllocScore += f.allocScore;
  }
  assert.equal(s.totalFunctionCount, expectedTotals.totalFunctionCount);
  assert.equal(s.candidateFunctionCount, expectedTotals.candidateFunctionCount);
  assert.equal(s.functionsWithAllocations, expectedTotals.functionsWithAllocations);
  assert.equal(s.totalAllocScore, expectedTotals.totalAllocScore);

  const presentTargets = committedPaths.filter((rel) => fs.existsSync(path.join(AUDIT_ROOT, rel)));
  assert.ok(presentTargets.length >= 20, 'at least 20 committed scanned files exist in checkout');
  const rescannedSubset = scanHotpathAllocations({ targets: presentTargets, topLimit: 20 });
  assert.equal(rescannedSubset.summary.fileCount, presentTargets.length, 'scanning the exact explicit subset returns only those files');
  assert.deepEqual(
    rescannedSubset.files.map((f) => f.path).slice().sort(),
    presentTargets.slice().sort(),
    'explicit subset scan is never polluted by unrelated new src directories',
  );
  for (const f of rescannedSubset.files) {
    assert.equal(typeof f.allocScore, 'number');
    assert.ok(Array.isArray(f.functions) && f.functionCount === f.functions.length);
  }

  assert.ok(committed.benchmarks, 'committed benchmarks present');
  assertBenchmarkEntries(committed.benchmarks.benchmarks, 'committed', DEFAULT_MEASURE_OPTIONS.batches);
  assert.ok(committed.benchmarks.supplementaryProbes.length === 2);
});

test('explicit fixed file list scan and runFullAudit are deterministic, independent of other src directories, and render consistent Markdown', async () => {
  const { committed } = readCommittedReport();
  const committedPaths = committed.scan.files.map((f) => f.path);
  const fixedTargets = committedPaths.slice(0, 12);
  const expectedFiles = collectTargetFiles({ targets: fixedTargets }).map((f) => f.relPath);
  assert.equal(expectedFiles.length, 12);

  const fixedA = scanHotpathAllocations({ targets: fixedTargets, topLimit: 20 });
  const fixedB = scanHotpathAllocations({ targets: fixedTargets, topLimit: 20 });
  assert.equal(JSON.stringify(fixedA), JSON.stringify(fixedB), 'same explicit targets produce identical scan output');
  assert.equal(fixedA.summary.fileCount, 12);

  const fixedC = scanHotpathAllocations({ targets: fixedTargets, files: ['src/ir/bytes.mjs'], topLimit: 20 });
  assert.equal(fixedC.summary.fileCount, fixedA.summary.fileCount + (fixedTargets.includes('src/ir/bytes.mjs') ? 0 : 1));

  const explicitOnly = scanHotpathAllocations({ targets: [], files: ['kernel/session.mjs'], topLimit: 20 });
  assert.equal(explicitOnly.summary.fileCount, 1, 'empty explicit targets scans only explicit files list');
  assert.equal(explicitOnly.files[0].path, 'kernel/session.mjs');

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hotpath-audit-test-'));
  try {
    const out1 = await runFullAudit({
      outDir: tmpDir,
      targets: fixedTargets,
      skipMeasure: true,
      writeFiles: true,
      deterministicMeta: true,
    });
    const out2 = await runFullAudit({
      outDir: path.join(tmpDir, 'second'),
      targets: fixedTargets,
      skipMeasure: true,
      writeFiles: true,
      deterministicMeta: true,
    });

    assert.ok(fs.existsSync(path.join(tmpDir, RESULTS_JSON_NAME)));
    assert.ok(fs.existsSync(path.join(tmpDir, REPORT_MD_NAME)));

    const disk1 = fs.readFileSync(path.join(tmpDir, RESULTS_JSON_NAME), 'utf8');
    const disk2 = fs.readFileSync(path.join(out2.outDir, RESULTS_JSON_NAME), 'utf8');
    assert.equal(disk1, disk2, 're-running static audit on fixed targets produces byte-identical JSON');
    assert.equal(out1.markdownText, out2.markdownText, 're-running static audit on fixed targets produces byte-identical Markdown');
    assert.equal(JSON.stringify(out1.report.scan), JSON.stringify(fixedA), 'runFullAudit scan equals direct scanHotpathAllocations on same fixed targets');
    assert.match(out1.markdownText, /启发式候选/);
    assert.match(out1.markdownText, /不是.*硬门|不是本工具判定的正式硬门/);
    assert.match(out1.markdownText, /Top-20 单点分配热点/);

    const sharedBench = await getSharedBenchmarkSuite();
    const withBench = await runFullAudit({
      outDir: path.join(tmpDir, 'with-bench'),
      targets: fixedTargets,
      benchmarks: sharedBench,
      writeFiles: false,
      deterministicMeta: true,
    });
    assert.equal(withBench.report.benchmarks, sharedBench, 'runFullAudit reuses supplied benchmark result without re-running child suite');
    assert.equal(buildMarkdownReport(withBench.report), withBench.markdownText);
    const expectedRecs = buildOptimizationRecommendations(sharedBench.benchmarks, sharedBench.supplementaryProbes);
    assert.equal(JSON.stringify(withBench.report.recommendations), JSON.stringify(expectedRecs), 'recommendations derive deterministically from supplied benchmark result');
    for (const r of withBench.report.recommendations) assert.ok(r.measured && Number.isFinite(r.measured.nsPerOpMedian), `recommendation ${r.rank} has measured metrics`);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('committed Markdown report is self-consistent with committed JSON summary and benchmark section', () => {
  const { committed, mdPath } = readCommittedReport();
  const md = fs.readFileSync(mdPath, 'utf8').replace(/\r\n?/g, '\n');
  assert.ok(md.includes(`审计文件数 **${committed.scan.summary.fileCount}**`));
  assert.ok(md.includes(`识别函数总数 **${committed.scan.summary.totalFunctionCount}**`));
  assert.ok(md.includes(`纳入候选热路径函数 **${committed.scan.summary.candidateFunctionCount}**`));
  assert.equal(committed.benchmarks.methodology.heapChannel.includes(`--max-semi-space-size=${committed.benchmarks.environment.semiSpaceSizeMb}`), true);
});
