import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { spawnSync } from 'node:child_process';

function readRepoJson(relPath) {
  const url = new URL(`../../${relPath}`, import.meta.url);
  return JSON.parse(fs.readFileSync(url, 'utf8').replace(/\r\n?/g, '\n'));
}

test('gpu-uploader-verify tooling is pure Node/ESM offline-safe (--help never touches SSH or browser)', () => {
  const scriptUrl = new URL('../../tools/gpu-uploader-verify/run-webgl2-readback.mjs', import.meta.url);
  const res = spawnSync(process.execPath, [decodeURIComponent(scriptUrl.pathname).replace(/^\/([A-Za-z]:)/, '$1'), '--help'], {
    encoding: 'utf8',
    timeout: 15000,
  });
  assert.equal(res.status, 0, `expected --help exit 0, stderr=${res.stderr}`);
  assert.ok(res.stdout.includes('--host'));
  assert.ok(res.stdout.includes('audit-tencent'));

  const browserFiles = [
    'src/gpu-uploader/state-cache.mjs',
    'src/gpu-uploader/buffer-uploader.mjs',
    'src/gpu-uploader/renderer-stats.mjs',
    'src/gpu-uploader/index.mjs',
    'tools/gpu-uploader-verify/browser-scenario.mjs',
  ];
  for (const rel of browserFiles) {
    const text = fs.readFileSync(new URL(`../../${rel}`, import.meta.url), 'utf8').replace(/\r\n?/g, '\n');
    assert.equal(/(?:from|import)\s*['"]node:/.test(text), false, `${rel} must not import node:*`);
    assert.equal(/import\s*\(\s*['"]node:/.test(text), false, `${rel} must not dynamically import node:*`);
    assert.equal(text.includes('\r'), false, `${rel} must use LF`);
  }
});

test('committed real WebGL2 readback report and heap benchmark report contain genuine passing measurements', () => {
  const report = readRepoJson('reports/gpu-uploader/webgl2-readback-verify.json');
  assert.equal(report.pass, true, 'webgl2-readback-verify overall pass');
  assert.ok(typeof report.environmentNote === 'string' && report.environmentNote.length > 40);
  assert.ok(report.environmentSummary, 'environmentSummary present');
  assert.equal(report.environmentSummary.chromiumExecutable, '/opt/audit-runner-tools/ms-playwright/chromium-1187/chrome-linux/chrome');
  assert.ok(typeof report.environmentSummary.chromiumVersion === 'string' && report.environmentSummary.chromiumVersion.length > 0);
  assert.equal(report.environmentSummary.playwrightVersion, '1.55.0');
  assert.equal(report.environmentSummary.browserLock, 'audit-with-browser-lock');
  assert.equal(report.environmentSummary.browserLockTimeoutSec, 900);
  for (const requiredArg of ['--no-sandbox', '--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader']) {
    assert.ok(report.environmentSummary.chromiumLaunchArgs.includes(requiredArg), `missing launch arg ${requiredArg}`);
  }

  const res = report.remoteWorker.result;
  assert.equal(report.remoteWorker.pass, true);
  assert.equal(report.remoteWorker.fatalError, null);
  assert.deepEqual(report.remoteWorker.pageErrors, []);
  assert.equal(report.remoteWorker.browserProcessExitedAfterClose, true);
  assert.ok(typeof res.gpu.unmaskedRenderer === 'string' && res.gpu.unmaskedRenderer.length > 0);
  assert.ok(res.gpu.unmaskedRenderer.includes('ANGLE'), 'renderer string identifies ANGLE backend');

  const secs = res.sections;
  assert.equal(secs.instanceVbo.pass, true);
  assert.equal(secs.instanceVbo.initialFullReadback.mismatchedBytes, 0);
  assert.equal(secs.instanceVbo.explicitGrowthRetention.readback.mismatchedBytes, 0);
  assert.equal(secs.instanceVbo.explicitGrowthRetention.handleReused, true);
  assert.equal(secs.instanceVbo.explicitGrowthRetention.bufferDataDuringGrow, 1);
  assert.equal(secs.instanceVbo.steadyStateAfterGrowth.cumulativeInstrumentGL.bufferData, 0);
  assert.equal(secs.instanceVbo.steadyStateAfterGrowth.cumulativeInstrumentGL.bufferDataBytes, 0);
  assert.ok(secs.instanceVbo.steadyStateAfterGrowth.cumulativeInstrumentGL.bufferSubData > 0);
  assert.equal(secs.instanceVbo.steadyStateAfterGrowth.fullReadback.mismatchedBytes, 0);
  assert.ok(secs.instanceVbo.glErrors.every((code) => code === 0), 'instance VBO section GL errors all 0');

  assert.equal(secs.orderVbo.pass, true);
  assert.equal(secs.orderVbo.explicitReadback.mismatchedBytes, 0);
  assert.equal(secs.orderVbo.autoReadback.mismatchedBytes, 0);
  assert.equal(secs.vaoDrawAcrossGrowth.pass, true);
  assert.equal(secs.vaoDrawAcrossGrowth.glErrorAfterDraw, 0);
  assert.equal(secs.multiContextAndContextLoss.pass, true);
  assert.equal(secs.multiContextAndContextLoss.contextLoss.fullInstanceMirrorReadback.mismatchedBytes, 0);
  assert.equal(secs.multiContextAndContextLoss.contextLoss.finalGlError, 0);

  assert.equal(report.cleanup.remoteDirCreated, true);
  assert.equal(report.cleanup.remoteTmpDirRemoved, true);
  assert.equal(report.cleanup.leftoverChromeCountFromRun, 0);
  assert.deepEqual(report.cleanup.leftoverChromiumPidsFromRunExact, []);

  assert.ok(report.heapAllocBenchmark && report.heapAllocBenchmark.reductions, 'heap benchmark summary embedded');
  for (const [name, r] of Object.entries(report.heapAllocBenchmark.reductions)) {
    assert.ok(r.reductionPercent >= 40, `${name} heapBytesPerOp reduction ${r.reductionPercent}% must be >= 40%`);
    assert.equal(r.meets40PercentTarget, true);
  }

  const bench = readRepoJson('reports/gpu-uploader/heap-alloc-bench.json');
  assert.equal(bench.results.logicalModelVerification.afterOptimized.pass, true, 'optimized uploader matches logical model byte-for-byte');
  assert.equal(bench.results.logicalModelVerification.afterOptimized.instanceByteDiffs, 0);
  assert.equal(bench.results.logicalModelVerification.afterOptimized.orderByteDiffs, 0);
});
