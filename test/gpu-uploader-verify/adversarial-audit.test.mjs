import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const TOOL_DIR = fileURLToPath(new URL('../../tools/gpu-uploader-verify/', import.meta.url));
const ORCHESTRATOR = path.join(TOOL_DIR, 'run-webgl2-readback.mjs');
const BENCH = path.join(TOOL_DIR, 'bench-hotpath-alloc.mjs');
const REMOTE_WORKER = path.join(TOOL_DIR, 'remote-worker.mjs');

function runTool(script, args) {
  return spawnSync(process.execPath, [script, ...args], { encoding: 'utf8', timeout: 30000 });
}

test('adversarial: orchestrator rejects unknown args, missing values and alias-shaped values (--help still free)', () => {
  const ok = runTool(ORCHESTRATOR, ['--help']);
  assert.equal(ok.status, 0, `stderr=${ok.stderr}`);

  // Trailing value-flag: old parser stored undefined and the host regex coerced it to "undefined" and passed.
  const trailing = runTool(ORCHESTRATOR, ['--host']);
  assert.notEqual(trailing.status, 0, '--host without a value must fail (truth stderr=' + trailing.stderr + ')');

  // --out consuming the next flag as its value instead of rejecting.
  const flagAsValue = runTool(ORCHESTRATOR, ['--out', '--host', 'audit-tencent']);
  assert.notEqual(flagAsValue.status, 0, '--out must not swallow --host as its path');

  // SSH option injection through a programmatically shaped alias value.
  assert.notEqual(runTool(ORCHESTRATOR, ['--host=-oProxyCommand=evil']).status, 0);
  assert.notEqual(runTool(ORCHESTRATOR, ['--host', '-oProxyCommand=evil']).status, 0);
  assert.notEqual(runTool(ORCHESTRATOR, ['--host=']).status, 0, 'empty host rejected');
  assert.notEqual(runTool(ORCHESTRATOR, ['--bogus']).status, 0);
});

test('adversarial: bench parseArgs rejects non-numeric/boundary counts instead of propagating NaN', async () => {
  const mod = await import(new URL('../../tools/gpu-uploader-verify/bench-hotpath-alloc.mjs', import.meta.url));
  const parseArgs = mod.parseArgs;
  assert.equal(typeof parseArgs, 'function', 'bench exports parseArgs for direct adversarial probing');

  assert.throws(() => parseArgs(['--batches', 'abc']), /--batches/, 'NaN batches would never throw at collect time but must reject at parse');
  assert.throws(() => parseArgs(['--batch-frames', '0']), /--batch-frames/);
  assert.throws(() => parseArgs(['--batches', '1.5']), /--batches/);
  assert.throws(() => parseArgs(['--batches', '-1']), /--batches/);
  assert.throws(() => parseArgs(['--batches']), /--batches/, 'trailing --batches must not store NaN/undefined');
  assert.throws(() => parseArgs(['--out', '--batches', '2']), /--out/, '--out must not swallow the next flag');
  assert.throws(() => parseArgs(['--out=']), /--out/, 'empty --out= rejected');
  assert.throws(() => parseArgs(['--baseline-ref=']), /--baseline-ref/, 'empty --baseline-ref= rejected');
  assert.throws(() => parseArgs(['--unknown']), /Unknown argument/);

  const dflt = parseArgs([]);
  assert.equal(dflt.batches, 30);
  assert.equal(dflt.batchFrames, 500);
  assert.equal(dflt.out, null);
});

test('adversarial: orchestrator independently revalidates a raw pass (forged self-reported pass is refused)', async () => {
  const mod = await import(new URL('../../tools/gpu-uploader-verify/run-webgl2-readback.mjs', import.meta.url));
  const evaluate = mod.evaluateRemoteWorkerPass;
  assert.equal(typeof evaluate, 'function', 'orchestrator exports evaluateRemoteWorkerPass');

  const goodResult = {
    pass: true,
    gpu: { unmaskedRenderer: 'ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device (Subzero) (0x0000C0DE)), SwiftShader driver)' },
    sections: {
      instanceVbo: { pass: true, glErrors: [0, 0] },
      orderVbo: { pass: true },
      vaoDrawAcrossGrowth: { pass: true },
      multiContextAndContextLoss: { pass: true },
    },
  };
  const goodEnv = {
    browserLockTimeoutSec: 900,
    chromiumExecutable: '/opt/audit-runner-tools/ms-playwright/chromium-1187/chrome-linux/chrome',
    chromiumLaunchArgs: ['--no-sandbox', '--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader'],
  };
  const good = {
    pass: true,
    fatalError: null,
    pageErrors: [],
    consoleErrors: [],
    browserProcessExitedAfterClose: true,
    browserProcessPids: [1, 2],
    remainingBrowserProcessPidsAfterClose: [],
    environment: goodEnv,
    result: goodResult,
  };
  assert.equal(evaluate(good), true, 'well-formed passing raw accepted');

  const forged = structuredClone(good);
  forged.result.pass = false;
  forged.result.sections.orderVbo.pass = false;
  assert.equal(evaluate(forged), false, 'top-level pass:true must not override a failing section');

  const withFatal = structuredClone(good);
  withFatal.fatalError = 'boom';
  assert.equal(evaluate(withFatal), false, 'fatalError must veto');

  const withPageError = structuredClone(good);
  withPageError.pageErrors = ['Uncaught boom'];
  assert.equal(evaluate(withPageError), false, 'pageErrors must veto');

  const withConsoleError = structuredClone(good);
  withConsoleError.consoleErrors = ['Failed to load resource'];
  assert.equal(evaluate(withConsoleError), false, 'console errors must veto (GL warnings surface there)');

  const untracked = structuredClone(good);
  untracked.browserProcessPids = [];
  untracked.browserPid = null;
  untracked.browserProcessExitedAfterClose = true;
  assert.equal(evaluate(untracked), false, 'untracked browser PIDs cannot claim exited-after-close');

  const wrongExe = structuredClone(good);
  wrongExe.environment.chromiumExecutable = '/usr/bin/chromium';
  assert.equal(evaluate(wrongExe), false, 'pinned remote Chromium path is part of the gate');

  const wrongGpu = structuredClone(good);
  wrongGpu.result.gpu.unmaskedRenderer = 'WebKit WebGL';
  assert.equal(evaluate(wrongGpu), false, 'masked renderer string means the debug extension did not expose the ANGLE backend');

  const aliasTrap = structuredClone(good);
  aliasTrap.result = aliasTrap; // cyclic/self-alias payload must not crash the gate
  assert.equal(evaluate(aliasTrap), false, 'cyclic payload rejected, not thrown');

  const { heapAllocSummaryIsConsistent } = mod;
  assert.equal(typeof heapAllocSummaryIsConsistent, 'function');
  assert.equal(heapAllocSummaryIsConsistent(null), false, 'missing heap summary cannot pass');
  assert.equal(heapAllocSummaryIsConsistent({
    reductions: {
      'x': { beforeHeapBytesPerOp: 100, afterHeapBytesPerOp: 50, reductionPercent: 50, meets40PercentTarget: true },
    },
  }), true, 'arithmetically consistent reductions accepted');
  assert.equal(heapAllocSummaryIsConsistent({
    reductions: {
      'x': { beforeHeapBytesPerOp: 100, afterHeapBytesPerOp: 50, reductionPercent: 99, meets40PercentTarget: true },
    },
  }), false, 'hand-inflated reductionPercent vetoed');
  assert.equal(heapAllocSummaryIsConsistent({
    reductions: {
      'x': { beforeHeapBytesPerOp: 100, afterHeapBytesPerOp: 80, reductionPercent: 20, meets40PercentTarget: true },
    },
  }), false, 'lying 40% flag vetoed (threshold itself unchanged)');
});

test('adversarial: remote-worker static server cannot escape the allowlist via dot segments or prefix tricks', async () => {
  const mod = await import(new URL('../../tools/gpu-uploader-verify/remote-worker.mjs', import.meta.url));
  const resolve = mod.resolveStaticFile;
  assert.equal(typeof resolve, 'function', 'remote-worker exports resolveStaticFile');
  const root = path.join(os.tmpdir(), 'gpu-verify-root');
  fs.mkdirSync(path.join(root, 'src', 'gpu-uploader'), { recursive: true });
  fs.writeFileSync(path.join(root, 'src', 'gpu-uploader', 'index.mjs'), 'export {};\n');
  fs.writeFileSync(path.join(root, 'secret.mjs'), 'secret');
  fs.mkdirSync(path.join(root, 'src', 'gpu-uploader-evil'), { recursive: true });
  fs.writeFileSync(path.join(root, 'src', 'gpu-uploader-evil', 'x.mjs'), 'evil');

  assert.equal(resolve(root, '/src/gpu-uploader/index.mjs'), path.join(root, 'src', 'gpu-uploader', 'index.mjs'));
  assert.equal(resolve(root, '/src/gpu-uploader/../gpu-uploader-evil/x.mjs'), null, 'dot-segment escape out of an allowed dir rejected');
  assert.equal(resolve(root, '/../secret.mjs'), null, 'dot-dot above root rejected');
  assert.equal(resolve(root, '/src/gpu-uploader/../../secret.mjs'), null);
  assert.equal(resolve(root, '/src\\gpu-uploader\\index.mjs'), null, 'backslash separators rejected');
  assert.equal(resolve(root, '/src/gpu-uploader-evil/x.mjs'), null, 'sibling sharing the allowed prefix string must not pass');
  assert.equal(resolve(root, '/src/gpu-uploader/%2e%2e/secret.mjs'), null, 'encoded dot segments rejected');
});

test('adversarial: remote-worker pass requires tracked browser PIDs and non-empty console/page cleanliness', async () => {
  const mod = await import(new URL('../../tools/gpu-uploader-verify/remote-worker.mjs', import.meta.url));
  const evaluate = mod.evaluateWorkerPass;
  assert.equal(typeof evaluate, 'function', 'remote-worker exports evaluateWorkerPass');

  const base = {
    result: { pass: true },
    fatalError: null,
    pageErrors: [],
    consoleErrors: [],
    browserPids: [10, 11],
    remainingBrowserPids: [],
  };
  assert.equal(evaluate(base), true);
  assert.equal(evaluate({ ...base, browserPids: [], remainingBrowserPids: [] }), false, 'untracked PIDs are inconclusive, not clean');
  assert.equal(evaluate({ ...base, consoleErrors: ['x'] }), false);
  assert.equal(evaluate({ ...base, result: null }), false);
  assert.equal(evaluate({ ...base, remainingBrowserPids: [10] }), false);
});

test('adversarial: browser-scenario compareBytes keeps matchPercent inside [0,100] for truncated reads', async () => {
  const mod = await import(new URL('../../tools/gpu-uploader-verify/browser-scenario.mjs', import.meta.url));
  const compare = mod.compareBytes;
  assert.equal(typeof compare, 'function', 'browser-scenario exports compareBytes');

  // Actual shorter than expected (truncated readback): old formula yielded a negative percentage.
  const short = compare(new Uint8Array(4).fill(7), new Uint8Array(100).fill(7), 'truncated');
  assert.equal(short.equal, false);
  assert.ok(short.matchPercent >= 0 && short.matchPercent <= 100, `matchPercent=${short.matchPercent} must stay in [0,100]`);
  assert.equal(short.mismatchedBytes, 96, 'missing bytes counted as mismatches');
  assert.equal(short.bytesCompared, 100);

  // Actual longer than expected: length delta counted, equal still false.
  const long = compare(new Uint8Array(120).fill(7), new Uint8Array(100).fill(7), 'overrun');
  assert.equal(long.equal, false);
  assert.equal(long.mismatchedBytes, 20);
  assert.ok(long.matchPercent >= 0 && long.matchPercent <= 100);

  // Null-ish inputs must fail honestly instead of throwing opaque TypeErrors mid-verification.
  assert.equal(compare(null, new Uint8Array(3), 'null actual').equal, false);
  assert.equal(compare(new Uint8Array(3), null, 'null expected').equal, false);
});

test('adversarial: committed readback report numbers are self-consistent (no hand-edited figures)', () => {
  const report = JSON.parse(fs.readFileSync(new URL('../../reports/gpu-uploader/webgl2-readback-verify.json', import.meta.url), 'utf8').replace(/\r\n?/g, '\n'));
  assert.equal(report.pass, true);
  assert.equal(report.remoteWorker.pass, true);
  assert.equal(report.remoteWorker.result.pass, true);
  assert.deepEqual(report.remoteWorker.pageErrors, []);
  assert.deepEqual(report.remoteWorker.consoleErrors, []);
  assert.equal(report.remoteWorker.fatalError, null);
  assert.equal(report.environmentSummary.chromiumExecutable, '/opt/audit-runner-tools/ms-playwright/chromium-1187/chrome-linux/chrome');
  for (const name of ['instanceVbo', 'orderVbo', 'vaoDrawAcrossGrowth', 'multiContextAndContextLoss']) {
    assert.equal(report.remoteWorker.result.sections[name].pass, true, `${name} section pass`);
  }
  assert.ok(report.remoteWorker.result.gpu.unmaskedRenderer.includes('ANGLE'));
  assert.equal(report.cleanup.leftoverChromeCountFromRun, 0);
  assert.deepEqual(report.cleanup.leftoverChromiumPidsFromRunExact, []);
  assert.ok(Array.isArray(report.cleanup.runChromiumPidsTracked) && report.cleanup.runChromiumPidsTracked.length > 0, 'run Chromium PIDs were tracked');

  // Embedded heap summary must be a faithful reduction of the standalone bench report.
  const bench = JSON.parse(fs.readFileSync(new URL('../../reports/gpu-uploader/heap-alloc-bench.json', import.meta.url), 'utf8').replace(/\r\n?/g, '\n'));
  const embedded = report.heapAllocBenchmark;
  assert.ok(embedded && embedded.reductions, 'heap summary embedded');
  assert.equal(embedded.generatedAt, bench.generatedAt);
  for (const [name, r] of Object.entries(bench.results.reductions)) {
    assert.equal(embedded.reductions[name].beforeHeapBytesPerOp, r.beforeHeapBytesPerOp, `${name} beforeHeapBytesPerOp faithful`);
    assert.equal(embedded.reductions[name].afterHeapBytesPerOp, r.afterHeapBytesPerOp, `${name} afterHeapBytesPerOp faithful`);
    assert.equal(embedded.reductions[name].reductionPercent, r.reductionPercent, `${name} reductionPercent faithful`);
    const recomputed = Number(((1 - r.afterHeapBytesPerOp / r.beforeHeapBytesPerOp) * 100).toFixed(2));
    assert.equal(r.reductionPercent, recomputed, `${name} reductionPercent arithmetic consistent`);
    assert.equal(r.meets40PercentTarget, (1 - r.afterHeapBytesPerOp / r.beforeHeapBytesPerOp) >= 0.4, `${name} 40% flag consistent (threshold not relaxed)`);
  }
});
