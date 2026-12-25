import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';

import fs from 'node:fs';
import os from 'node:os';
import { execFileSync } from 'node:child_process';

import {
  scanSource,
  tokenizeJavaScript,
  scanHotpathAllocations,
  collectTargetFiles,
  AUDIT_ROOT,
} from '../../tools/hotpath-audit/scan-allocations.mjs';
import {
  measureHotpath,
  runBenchmarkSuite,
  runWorkerSuite,
  percentile,
} from '../../tools/hotpath-audit/measure-hotpath.mjs';
import {
  buildMarkdownReport,
  buildOptimizationRecommendations,
  runFullAudit,
} from '../../tools/hotpath-audit/run-audit.mjs';

function makeFakeBenchmark(overrides = {}) {
  return {
    id: 'fake-bench',
    name: 'fakeHot',
    qualifiedName: 'fakeHot',
    modulePath: 'src/fake.mjs',
    inputNote: 'fake input',
    heapBytesPerOp: { median: 100, p95: 120 },
    nsPerOp: { median: 200, p95: 260 },
    nsPerOpExcludingGc: { median: 190 },
    jsonStringifyCallsPerOp: 0,
    jsonHookRestored: true,
    ...overrides,
  };
}

function makeFakeReport({ benchmarks = [], scanOverrides = {} } = {}) {
  return {
    meta: { baseCommitSha: 'fake-sha' },
    scan: {
      targets: ['src/ir'],
      summary: {
        fileCount: 1,
        totalFunctionCount: 2,
        candidateFunctionCount: 1,
        functionsWithAllocations: 1,
        typeTotals: {},
        topFunctions: [],
        topFunctionsExcludingThrow: [],
        topOffendersExcludingThrow: [],
        ...scanOverrides,
      },
    },
    benchmarks: {
      environment: {
        nodeVersion: 'v20.0.0',
        platform: 'win32',
        arch: 'x64',
        cpuModel: 'Fake CPU',
        cpuCount: 4,
        exposeGc: true,
        semiSpaceSizeMb: 16,
        maxOldSpaceSizeMb: 1024,
      },
      methodology: {
        heapChannel: 'fake heap channel',
        timingChannel: 'fake timing channel',
        jsonStringifyChannel: 'fake json channel',
        noiseAndValidityCaveat: 'fake caveat',
      },
      benchmarks,
      supplementaryProbes: [],
    },
    recommendations: [],
  };
}

test('stateful /g entry regex does not flip hot classification across functions', () => {
  const source = [
    'class Runner {',
    '  tickAlpha(state) { state.items.push({ x: 1 }); }',
    '  tickBeta(state) { state.items.push({ x: 2 }); }',
    '  tickGamma(state) { state.items.push({ x: 3 }); }',
    '}',
  ].join('\n');
  const result = scanSource(source, { relPath: 'fake/stateful.mjs', entries: [/^tick/g] });
  for (const name of ['tickAlpha', 'tickBeta', 'tickGamma']) {
    const fn = result.functions.find((f) => f.name === name);
    assert.ok(fn, `${name} detected`);
    assert.equal(fn.isHotCandidate, true, `${name} must be hot on every evaluation (regex lastIndex must not leak)`);
  }
});

test('stateful /g namePattern does not flip hot classification across functions', () => {
  const source = [
    'class Runner {',
    '  tickAlpha(state) { state.items.push({ x: 1 }); }',
    '  tickBeta(state) { state.items.push({ x: 2 }); }',
    '  tickGamma(state) { state.items.push({ x: 3 }); }',
    '}',
  ].join('\n');
  const result = scanSource(source, { relPath: 'fake/stateful2.mjs', namePattern: /^tick/g });
  for (const name of ['tickAlpha', 'tickBeta', 'tickGamma']) {
    const fn = result.functions.find((f) => f.name === name);
    assert.equal(fn.isHotCandidate, true, `${name} must be hot on every evaluation`);
  }
});

test('extremely deep loop nesting keeps weights finite through JSON round-trip', () => {
  const depth = 320;
  const source = [
    'export function deepNested(rows) {',
    'for (;;) {'.repeat(depth),
    'rows.push({ v: 1 });',
    '}'.repeat(depth),
    '}',
  ].join('\n');
  const result = scanSource(source, { relPath: 'fake/deep.mjs' });
  const roundTripped = JSON.parse(JSON.stringify(result));
  assert.equal(typeof roundTripped.allocScore, 'number', 'allocScore must survive JSON encoding as a number, not null');
  assert.ok(Number.isFinite(roundTripped.allocScore), `allocScore must be finite, got ${roundTripped.allocScore}`);
  const fn = roundTripped.functions.find((f) => f.name === 'deepNested');
  const obj = fn.allocations.find((a) => a.type === 'object-literal');
  assert.equal(obj.loopDepth, depth, 'true nesting depth is still reported');
  assert.ok(Number.isFinite(obj.weight), `weight must be finite at depth ${depth}, got ${obj.weight}`);
  assert.equal(obj.weight, obj.baseWeight * 10 ** 15, 'multiplier saturates at 10^15 instead of overflowing to Infinity');
});

test('scanSource and tokenizeJavaScript reject non-string sources instead of fabricating empty scans', () => {
  assert.throws(() => scanSource(null), TypeError, 'scanSource(null) must throw');
  assert.throws(() => scanSource(42), TypeError, 'scanSource(42) must throw');
  assert.throws(() => scanSource(undefined), TypeError, 'scanSource(undefined) must throw');
  assert.throws(() => tokenizeJavaScript(null), TypeError, 'tokenizeJavaScript(null) must throw');
});

test('missing explicit targets are disclosed in summary.missingTargets instead of silent clean scan', () => {
  const files = collectTargetFiles({ targets: ['src/ir/bytes.mjs', 'src/ir/nope-xyz-165.mjs'] });
  assert.deepEqual(files.map((f) => f.relPath), ['src/ir/bytes.mjs'], 'existing files are still collected');

  const result = scanHotpathAllocations({ targets: ['src/ir/nope-xyz-165.mjs'], topLimit: 20 });
  assert.equal(result.summary.fileCount, 0);
  assert.deepEqual(result.summary.missingTargets, ['src/ir/nope-xyz-165.mjs'], 'missing target must be disclosed, not silently scored as a clean empty scan');
});

test('fileObjects are honored without requiring options.files', () => {
  const absPath = path.join(AUDIT_ROOT, 'src/ir/bytes.mjs');
  const result = scanHotpathAllocations({
    targets: [],
    fileObjects: [{ absPath, relPath: 'src/ir/bytes.mjs' }],
    topLimit: 5,
  });
  assert.equal(result.summary.fileCount, 1, 'explicit fileObjects must be scanned even when options.files is absent');
  assert.equal(result.files[0].path, 'src/ir/bytes.mjs');
});

test('topLimit validation: negative and NaN throw, zero yields empty tops', () => {
  assert.throws(() => scanHotpathAllocations({ targets: ['kernel/session.mjs'], topLimit: -1 }), RangeError, 'negative topLimit must throw');
  assert.throws(() => scanHotpathAllocations({ targets: ['kernel/session.mjs'], topLimit: NaN }), RangeError, 'NaN topLimit must throw');
  const zero = scanHotpathAllocations({ targets: ['kernel/session.mjs'], topLimit: 0 });
  assert.equal(zero.summary.topFunctions.length, 0, 'topLimit 0 must yield empty top lists, not silently fall back to 20');
  assert.equal(zero.summary.topOffenders.length, 0);
});

test('measureHotpath rejects NaN iterations instead of returning NaN metrics', async () => {
  await assert.rejects(
    measureHotpath(() => 1, { iterations: NaN, warmupBatches: 1, batches: 3 }),
    RangeError,
    'NaN iterations must be rejected',
  );
  await assert.rejects(
    measureHotpath(() => 1, { iterations: 100, warmupBatches: 1, batches: NaN }),
    RangeError,
    'NaN batches must be rejected',
  );
});

test('measureHotpath rejects Infinity batches instead of hanging', async () => {
  await assert.rejects(
    measureHotpath(() => 1, { iterations: 100, warmupBatches: 1, batches: Infinity }),
    RangeError,
    'Infinity batches must be rejected',
  );
});

test('concurrent measureHotpath calls are rejected instead of clobbering the JSON hook', async () => {
  const yieldy = async () => {
    await new Promise((resolve) => setImmediate(resolve));
    return JSON.stringify({ a: 1 });
  };
  const first = measureHotpath(yieldy, { iterations: 30, warmupBatches: 1, batches: 3 });
  const second = measureHotpath(() => 1, { iterations: 30, warmupBatches: 1, batches: 3 });
  await assert.rejects(second, /concurrent/, 'overlapping measurement must be rejected, not silently corrupt hook counts');
  const firstResult = await first;
  assert.equal(firstResult.jsonHookRestored, true);
  const third = await measureHotpath(() => JSON.stringify({ b: 2 }), { iterations: 50, warmupBatches: 1, batches: 3 });
  assert.equal(third.jsonStringifyCallsPerOp, 1, 'sequential measurement works again after the guard releases');
});

test('percentile validates input instead of fabricating zeros', () => {
  assert.throws(() => percentile([], 0.5), TypeError, 'empty sample set must throw, not fabricate 0');
  assert.throws(() => percentile('nope', 0.5), TypeError, 'non-array must throw');
  assert.throws(() => percentile([1, 2], 1.5), RangeError, 'p > 1 must throw');
  assert.throws(() => percentile([1, 2], NaN), RangeError, 'NaN p must throw');
  assert.throws(() => percentile([1, NaN], 0.5), TypeError, 'non-finite samples must throw');
  assert.throws(() => percentile([3, 1, 2], 0.5), TypeError, 'unsorted input must throw');
  assert.equal(percentile([1, 2, 3], 0.5), 2, 'valid input still computes the median');
});

test('runWorkerSuite rejects non-positive memory bounds instead of recording unbounded OOM config', async () => {
  await assert.rejects(
    runWorkerSuite({ semiSpaceSizeMb: 0, benchmarks: [], includeSupplementary: false }),
    RangeError,
    'semiSpaceSizeMb 0 must be rejected',
  );
  await assert.rejects(
    runWorkerSuite({ maxOldSpaceSizeMb: 0, benchmarks: [], includeSupplementary: false }),
    RangeError,
    'maxOldSpaceSizeMb 0 must be rejected instead of silently dropping the old-space bound',
  );
  await assert.rejects(
    runWorkerSuite({ semiSpaceSizeMb: NaN, benchmarks: [], includeSupplementary: false }),
    RangeError,
    'NaN semiSpaceSizeMb must be rejected',
  );
});

test('runBenchmarkSuite rejects non-positive semi-space before spawning a child', () => {
  assert.throws(
    () => runBenchmarkSuite({ semiSpaceSizeMb: 0 }),
    /semiSpaceSizeMb/,
    'invalid semi-space must fail fast with the option name, not inside a spawned child',
  );
});

test('runBenchmarkSuite rejects function benchmarks without in-process opt-in', () => {
  assert.throws(
    () => runBenchmarkSuite({
      benchmarks: [{ id: 'x', name: 'x', setup: async () => ({ fn: () => 1 }) }],
      iterations: 1,
    }),
    /benchmarks/,
    'function-bearing benchmarks cannot cross into the child process and must not be silently replaced by defaults',
  );
});

test('markdown report derives hook-restore and budget claims from benchmark data', () => {
  const report = makeFakeReport({
    benchmarks: [
      makeFakeBenchmark({
        id: 'text-l1-pen-run',
        name: 'penRun',
        modulePath: 'src/text-l1/pen-run.mjs',
        heapBytesPerOp: { median: 999999, p95: 1 },
        nsPerOp: { median: 60000, p95: 1 },
        nsPerOpExcludingGc: { median: 1 },
        jsonHookRestored: false,
      }),
      makeFakeBenchmark({ id: 'fake-b', name: 'fakeB', nsPerOp: { median: 100, p95: 1 }, jsonHookRestored: true }),
    ],
  });
  const md = buildMarkdownReport(report);
  assert.ok(md.includes('2.2 2 个真实热路径函数'), 'heading must derive the benchmark count from data');
  assert.ok(md.includes('1/2 个基准已恢复原引用'), 'hook-restore claim must derive from jsonHookRestored flags');
  assert.ok(!md.includes('所有 10 个基准'), 'report must not fabricate an unconditional restore claim');
  assert.ok(!md.includes('没有被任何一个基准触及'), 'report must not claim the budget was untouched when data exceeds it');
  assert.ok(md.includes('60000.0'), 'report must surface the actual over-budget median');
  assert.ok(!md.includes('3.6–4.1'), 'report must not hardcode a stale penRun heap range');
  assert.ok(md.includes('976.6'), 'report must derive penRun heap KiB from measured data (999999 B ≈ 976.6 KiB)');
});

test('markdown report lists actual scan targets when present', () => {
  const report = makeFakeReport({ scanOverrides: { missingTargets: ['src/ir/gone-xyz.mjs'] } });
  report.scan.targets = ['custom/only-dir-165'];
  const md = buildMarkdownReport(report);
  assert.ok(md.includes('custom/only-dir-165'), 'section 1.1 must list the targets actually scanned');
  assert.ok(md.includes('src/ir/gone-xyz.mjs'), 'missing targets must be disclosed in the report');
});

test('recommendations tolerate partial benchmark objects without crashing', () => {
  const recs = buildOptimizationRecommendations(
    [{ id: 'text-l1-pen-run', name: 'penRun' }],
    [{ id: 'supp-pen-run-reuse-out', name: 'penRun (caller-provided out)' }],
  );
  assert.equal(recs[0].measured.heapBytesPerOpMedian, null, 'partial measurement yields nulls, not a crash');
  assert.ok(recs[0].supplementaryEvidence.includes('n/a'), 'partial supplementary probe renders as n/a');
});

test('markdown report tolerates partial benchmark objects in main and supplementary tables', () => {
  const partial = { id: 'partial-bench', name: 'partialHot', modulePath: 'src/fake.mjs', inputNote: 'partial input', jsonStringifyCallsPerOp: 2, jsonHookRestored: true };
  const report = makeFakeReport({ benchmarks: [partial, makeFakeBenchmark()] });
  report.benchmarks.supplementaryProbes = [{ name: 'partialProbe', modulePath: 'src/fake.mjs', inputNote: 'partial probe' }];
  let md;
  assert.doesNotThrow(() => { md = buildMarkdownReport(report); }, 'partial benchmark objects must render as n/a, not throw TypeError reading .median');
  assert.ok(md.includes('partialHot'), 'partial benchmark row still listed by name');
  assert.ok(md.includes('partialProbe'), 'partial supplementary probe row still listed by name');
});

test('runFullAudit honors topLimit 0 instead of falling back to 20', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hotpath-audit-top0-'));
  try {
    const out = await runFullAudit({ auditRoot: AUDIT_ROOT, outDir: tmpDir, targets: ['src/ir'], topLimit: 0, skipMeasure: true, writeFiles: false, deterministicMeta: true });
    assert.equal(out.report.scan.summary.topFunctions.length, 0, 'topLimit 0 must yield empty top list through runFullAudit');
    assert.equal(out.report.scan.summary.topOffenders.length, 0);
    const def = await runFullAudit({ auditRoot: AUDIT_ROOT, outDir: tmpDir, targets: ['src/ir'], skipMeasure: true, writeFiles: false, deterministicMeta: true });
    assert.ok(def.report.scan.summary.topFunctions.length > 0, 'omitted topLimit still defaults to a non-empty top list');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('scan CLI honors --top 0 instead of falling back to 20', () => {
  const cliPath = path.join(AUDIT_ROOT, 'tools/hotpath-audit/scan-allocations.mjs');
  const stdout = execFileSync(process.execPath, [cliPath, '--targets', 'src/ir', '--top', '0'], { cwd: AUDIT_ROOT, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  const parsed = JSON.parse(stdout);
  assert.equal(parsed.summary.topFunctions.length, 0, 'CLI --top 0 must yield empty top list');
  assert.equal(parsed.summary.topOffenders.length, 0);
});

test('existing but rule-filtered explicit targets are disclosed as skippedTargets, not silent clean scans', () => {
  const byExtension = scanHotpathAllocations({ targets: ['package.json'], topLimit: 20 });
  assert.equal(byExtension.summary.fileCount, 0);
  assert.deepEqual(byExtension.summary.missingTargets, [], 'package.json exists, so it is not missing');
  assert.deepEqual(byExtension.summary.skippedTargets, ['package.json'], 'existing non-.mjs explicit target must be disclosed as skipped');

  const byTestRule = scanHotpathAllocations({ targets: ['test/hotpath-audit/adversarial.test.mjs'], topLimit: 20 });
  assert.equal(byTestRule.summary.fileCount, 0);
  assert.deepEqual(byTestRule.summary.missingTargets, []);
  assert.deepEqual(byTestRule.summary.skippedTargets, ['test/hotpath-audit/adversarial.test.mjs'], 'explicit test-file target filtered by rule must be disclosed as skipped');

  const report = makeFakeReport({ scanOverrides: { skippedTargets: ['package.json'] } });
  const md = buildMarkdownReport(report);
  assert.ok(md.includes('package.json') && md.includes('被扫描规则过滤'), 'markdown must disclose skipped targets distinctly from missing ones');
});

test('collectTargetFiles rejects empty or whitespace explicit targets instead of scanning the whole audit root', () => {
  assert.throws(() => collectTargetFiles({ targets: [''] }), /empty/, 'empty-string target must throw, not resolve to auditRoot');
  assert.throws(() => collectTargetFiles({ targets: ['   '] }), /empty/, 'whitespace-only target must throw');
  assert.throws(() => scanHotpathAllocations({ targets: ['src/ir', ''], topLimit: 20 }), /empty/, 'any empty target in the list must throw');
});

test('repeated scans are byte-identical (determinism guard)', () => {
  const a = scanHotpathAllocations({ targets: ['src/ir/bytes.mjs', 'kernel/session.mjs'], topLimit: 20 });
  const b = scanHotpathAllocations({ targets: ['src/ir/bytes.mjs', 'kernel/session.mjs'], topLimit: 20 });
  assert.equal(JSON.stringify(a), JSON.stringify(b), 'same inputs must produce byte-identical scan output');
});
