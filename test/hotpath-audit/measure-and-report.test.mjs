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
  ALLOCATION_WEIGHTS,
  AUDIT_ROOT,
} from '../../tools/hotpath-audit/scan-allocations.mjs';
import {
  runFullAudit,
  buildMarkdownReport,
  RESULTS_JSON_NAME,
  REPORT_MD_NAME,
} from '../../tools/hotpath-audit/run-audit.mjs';

function assertPositiveFinite(value, label) {
  assert.equal(typeof value, 'number', `${label} must be a number, got ${typeof value}`);
  assert.ok(Number.isFinite(value), `${label} must be finite, got ${value}`);
  assert.ok(value > 0, `${label} must be > 0, got ${value}`);
}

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

    // Non-JSON target in a separate measureHotpath call must report 0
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

test('runBenchmarkSuite spawns --expose-gc child and runs real hot-path modules with positive timing and heap stats', async () => {
  const result = await runBenchmarkSuite({
    iterations: 1500,
    warmupBatches: 1,
    batches: 3,
    timeoutMs: 90000,
  });

  assert.equal(result.environment.exposeGc, true, 'child process has global.gc via --expose-gc');
  assert.ok(result.benchmarks.length >= 6 && result.benchmarks.length <= 10, `expected 6..10 real benchmarks, got ${result.benchmarks.length}`);

  for (const b of result.benchmarks) {
    assert.ok(typeof b.modulePath === 'string' && b.modulePath.startsWith('src/'), `${b.name} comes from real src/ module`);
    assertPositiveFinite(b.nsPerOp.median, `${b.name}.nsPerOp.median`);
    assertPositiveFinite(b.nsPerOp.p95, `${b.name}.nsPerOp.p95`);
    assert.ok(Number.isFinite(b.heapBytesPerOp.median), `${b.name}.heapBytesPerOp.median finite`);
    assert.equal(b.jsonHookRestored, true, `${b.name} restored JSON.stringify`);
  }

  const byName = new Map(result.benchmarks.map((b) => [b.name, b]));
  assert.ok(byName.has('penRun'), 'includes src/text-l1/pen-run.mjs penRun');
  assert.ok(byName.has('measureSlotText'), 'includes measureSlotText');
  assert.ok(byName.has('coalesceWrites') && byName.has('planReconcile'), 'includes reconcile small slot benchmarks');
  assert.equal(byName.get('textBundleContentKey').callsJsonStringify, true, 'TextBundle content key really invokes JSON.stringify');
  assert.ok(byName.get('textBundleContentKey').jsonStringifyCallsPerOp >= 0.99);
});

test('committed report JSON matches a fresh deterministic scan and benchmark fields are positive finite', () => {
  const jsonPath = path.join(AUDIT_ROOT, 'reports', 'hotpath-audit', RESULTS_JSON_NAME);
  const mdPath = path.join(AUDIT_ROOT, 'reports', 'hotpath-audit', REPORT_MD_NAME);
  assert.ok(fs.existsSync(jsonPath), 'committed results JSON exists');
  assert.ok(fs.existsSync(mdPath), 'committed Markdown report exists');

  const committedRaw = fs.readFileSync(jsonPath, 'utf8').replace(/\r\n?/g, '\n');
  const committed = JSON.parse(committedRaw);
  assert.equal(committed.kind, 'hotpath-audit-report');
  assert.ok(Array.isArray(committed.recommendations));
  assert.ok(committed.recommendations.length >= 3 && committed.recommendations.length <= 5, '3..5 concrete optimization recommendations');

  const freshScan = scanHotpathAllocations({ topLimit: 20 });
  assert.deepEqual(committed.scan, freshScan, 'committed scan section is deterministic and equal to a fresh re-scan');

  assert.ok(committed.scan.summary.fileCount >= 20);
  assert.equal(committed.scan.summary.topOffenders.length, 20);
  assert.equal(committed.scan.summary.topOffendersExcludingThrow.length, 20);
  assert.ok(committed.scan.summary.topFunctions.length === 20);
  for (const fnSummary of committed.scan.summary.topFunctions) {
    assert.ok(Number.isInteger(fnSummary.line) && fnSummary.line > 0);
    assert.ok(typeof fnSummary.qualifiedName === 'string' && fnSummary.qualifiedName.length > 0);
    assert.ok(Number.isInteger(fnSummary.allocScore) && fnSummary.allocScore > 0);
  }

  assert.ok(committed.benchmarks, 'committed benchmarks present');
  assert.ok(committed.benchmarks.benchmarks.length >= 6 && committed.benchmarks.benchmarks.length <= 10);
  for (const b of committed.benchmarks.benchmarks) {
    assertPositiveFinite(b.nsPerOp.median, `${b.name}.nsPerOp.median`);
    assertPositiveFinite(b.nsPerOp.p95, `${b.name}.nsPerOp.p95`);
    assertPositiveFinite(b.nsPerOpExcludingGc.median, `${b.name}.nsPerOpExcludingGc.median`);
    assert.ok(Number.isFinite(b.heapBytesPerOp.median), `${b.name}.heapBytesPerOp.median finite`);
    assert.ok(b.heapBytesPerOp.median >= 0, `${b.name}.heapBytesPerOp.median non-negative`);
    assert.ok(b.heapBytesPerOp.samples.length === DEFAULT_MEASURE_OPTIONS.batches, `${b.name} has 15 formal heap samples`);
    assert.equal(b.jsonHookRestored, true);
  }
});

test('runFullAudit writes deterministic JSON/Markdown to outDir whose scan fields equal committed report scan', async () => {
  const committed = JSON.parse(fs.readFileSync(path.join(AUDIT_ROOT, 'reports', 'hotpath-audit', RESULTS_JSON_NAME), 'utf8'));
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hotpath-audit-test-'));
  try {
    const out1 = await runFullAudit({ outDir: tmpDir, skipMeasure: true, writeFiles: true, deterministicMeta: true });
    const out2 = await runFullAudit({ outDir: path.join(tmpDir, 'second'), skipMeasure: true, writeFiles: true, deterministicMeta: true });

    assert.ok(fs.existsSync(path.join(tmpDir, RESULTS_JSON_NAME)));
    assert.ok(fs.existsSync(path.join(tmpDir, REPORT_MD_NAME)));

    const disk1 = fs.readFileSync(path.join(tmpDir, RESULTS_JSON_NAME), 'utf8');
    const disk2 = fs.readFileSync(path.join(out2.outDir, RESULTS_JSON_NAME), 'utf8');
    assert.equal(disk1, disk2, 're-running static audit produces byte-identical JSON');
    assert.equal(out1.markdownText, out2.markdownText, 're-running static audit produces byte-identical Markdown');

    const parsedDisk = JSON.parse(disk1);
    assert.deepEqual(parsedDisk.scan, committed.scan, 'freshly written scan matches committed report scan deterministically');
    assert.match(out1.markdownText, /启发式候选/);
    assert.match(out1.markdownText, /不是.*硬门|不是本工具判定的正式硬门/);
    assert.match(out1.markdownText, /Top-20 单点分配热点/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
