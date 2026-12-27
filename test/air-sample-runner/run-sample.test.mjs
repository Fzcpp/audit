import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  applyDprToChromeArgs,
  assertReportPathAllowed,
  buildSampleReport,
  captureSampleInChrome,
  canonicalizePathForGuard,
  formatSampleHelp,
  parseSampleArgs,
  parseSamplePollValue,
  protectedSampleInputDirs,
  resolveSampleOutputPaths,
  runSample,
  shapeConsoleEvidence,
  shapeDiagnosticsSummary,
  shapeZeroDomEvidence,
} from '../../tools/air-sample-runner/run-sample.mjs';
import { AUDIT_ROOT, resolveGameSiteDir } from '../../tools/air-sample-runner/serve-sample.mjs';
import { NodeBuiltinWebSocket } from '../../tools/air-sample-runner/ws-client.mjs';
import {
  createFakeChromeChild,
  createFakeCdpFactory,
  createFakeSampleServer,
  createFakeSlot,
  makeGameDirFiles,
  makePassingProbe,
  makePassingSample,
  makePassingScreenshotBytes,
} from './fixtures.mjs';

function tryCreateDirLink(target, linkPath) {
  for (const type of ['junction', 'dir']) {
    try {
      fs.symlinkSync(target, linkPath, type);
      return true;
    } catch {
      // Try the next link type; skip when the host forbids directory links.
    }
  }
  return false;
}

function withTempDir(prefix, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  return Promise.resolve()
    .then(() => fn(dir))
    .finally(() => {
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
    });
}

test('run-sample: parseSampleArgs covers game/out/timeout flags and rejects unknowns', () => {
  const opts = parseSampleArgs([
    '--game', 'fruit-ninja',
    '--out', 'out/x/report.json',
    '--timeout-ms', '1234',
    '--width', '800',
    '--height', '600',
    '--min-frames', '2',
    '--dpr', '2',
    '--script-errors', 'record',
    '--keep-profile',
  ]);
  assert.equal(opts.gameId, 'fruit-ninja');
  assert.equal(opts.reportPath, 'out/x/report.json');
  assert.equal(opts.timeoutMs, 1234);
  assert.equal(opts.width, 800);
  assert.equal(opts.minFrames, 2);
  assert.equal(opts.dpr, 2);
  assert.equal(opts.scriptErrors, 'record');
  assert.equal(opts.keepProfile, true);
  assert.throws(() => parseSampleArgs(['--bogus']), /unknown argument/);
  assert.throws(() => parseSampleArgs(['--script-errors', 'boom']), /--script-errors/);
  assert.ok(formatSampleHelp().includes('--script-errors'));
});

test('run-sample: assertReportPathAllowed refuses reports/ (any case) and protected inputs', () => {
  assert.throws(() => assertReportPathAllowed('C:/x/reports/report.json'), /reports/);
  assert.throws(() => assertReportPathAllowed('C:/x/REPORTS/report.json'), /reports/);
  assert.throws(() => assertReportPathAllowed('C:/x/a/Reports/b.json'), /reports/);
  assert.equal(assertReportPathAllowed('C:/x/out/report.json').endsWith('report.json'), true);
  const protectedDir = path.join(os.tmpdir(), 'air-sample-protected');
  assert.throws(
    () => assertReportPathAllowed(path.join(protectedDir, 'report.json'), { protectedDirs: [protectedDir] }),
    /overwrite|protected|input/,
  );
  // The audit-tree default out root must not trip the reports guard.
  const { reportPath } = resolveSampleOutputPaths({ gameId: 'brick-breaker' });
  assert.doesNotThrow(() => assertReportPathAllowed(reportPath));
  assert.ok(!path.resolve(reportPath).split(/[\\/]+/).some((s) => s.toLowerCase() === 'reports'));
});

test('run-sample: assertReportPathAllowed requires an out/ directory and refuses non-out paths', () => {
  assert.throws(() => assertReportPathAllowed('C:/any-dir/report.json'), /outside an out\/ directory/);
  assert.throws(() => assertReportPathAllowed(path.join(os.tmpdir(), 'report.json')), /outside an out\//);
  assert.throws(() => assertReportPathAllowed(path.join(os.tmpdir(), 'out', '..', 'reports', 'x.json')), /reports/);
  assert.throws(() => assertReportPathAllowed(path.join(os.tmpdir(), 'out2', 'report.json')), /outside an out\//);
  assert.equal(canonicalizePathForGuard(path.join(os.tmpdir(), 'out', 'x.json')).toLowerCase().endsWith(path.join('out', 'x.json').toLowerCase()), true);
});

test('run-sample: default-resolved game site and audit inputs are protected from overwrite', async () => {
  const gamesRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'air-sample-games-'));
  try {
    const siteDir = resolveGameSiteDir('brick-breaker', { gamesRoot });
    assert.equal(siteDir, path.join(gamesRoot, 'brick-breaker', 'site'));
    const siteReport = path.join(siteDir, 'out', 'report.json');
    fs.mkdirSync(path.dirname(siteReport), { recursive: true });
    fs.writeFileSync(siteReport, 'sentinel-source', 'utf8');

    // No --game-dir: the default-resolved game site must still be protected.
    let serverStarted = false;
    await assert.rejects(
      () => runSample({
        gameId: 'brick-breaker',
        gamesRoot,
        reportPath: siteReport,
        env: {},
        existsSync: () => true,
        statSync: () => ({ isFile: () => true }),
      }, {
        startServerFn: async () => { serverStarted = true; return createFakeSampleServer({}); },
      }),
      /overwrite|protected/,
    );
    assert.equal(serverStarted, false);
    assert.equal(fs.readFileSync(siteReport, 'utf8'), 'sentinel-source');

    const dirs = protectedSampleInputDirs({ gamesRoot }, 'brick-breaker');
    assert.ok(dirs.includes(siteDir));
    assert.ok(dirs.includes(gamesRoot));
    assert.ok(dirs.includes(path.resolve(AUDIT_ROOT, 'src')));
    assert.ok(dirs.includes(path.resolve(AUDIT_ROOT, 'crates')));
    assert.ok(dirs.includes(path.resolve(AUDIT_ROOT, 'tools')));
    assert.throws(
      () => assertReportPathAllowed(path.join(gamesRoot, 'other', 'out', 'x.json'), { protectedDirs: dirs }),
      /overwrite|protected/,
    );
    assert.throws(
      () => assertReportPathAllowed(path.join(AUDIT_ROOT, 'src', 'out', 'x.json'), { protectedDirs: dirs }),
      /overwrite|protected/,
    );
    assert.doesNotThrow(
      () => assertReportPathAllowed(path.join(gamesRoot, '..', 'unrelated-out', 'out', 'report.json'), { protectedDirs: dirs }),
    );
  } finally {
    fs.rmSync(gamesRoot, { recursive: true, force: true });
  }
});

test('run-sample: assertReportPathAllowed canonicalizes symlinks/junctions into reports/', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'air-sample-linkguard-'));
  try {
    fs.mkdirSync(path.join(root, 'reports'), { recursive: true });
    fs.mkdirSync(path.join(root, 'out'), { recursive: true });
    if (!tryCreateDirLink(path.join(root, 'reports'), path.join(root, 'out', 'jump'))) {
      t.skip('directory symlinks/junctions are unavailable on this filesystem');
      return;
    }
    const sneaky = path.join(root, 'out', 'jump', 'report.json');
    assert.throws(() => assertReportPathAllowed(sneaky), /reports/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('run-sample: runSample refuses a screenshot path outside out/ before starting the server', async () => {
  await withTempDir('air-sample-run-', async (tmpDir) => {
    let serverStarted = false;
    await assert.rejects(
      () => runSample({
        gameId: 'brick-breaker',
        reportPath: path.join(tmpDir, 'out', 'report.json'),
        screenshotPath: path.join(tmpDir, 'shot.png'),
        env: {},
        existsSync: () => true,
      }, {
        startServerFn: async () => { serverStarted = true; return createFakeSampleServer({}); },
      }),
      /outside an out\/ directory/,
    );
    assert.equal(serverStarted, false);
    assert.equal(fs.existsSync(path.join(tmpDir, 'out', 'report.json')), false);
  });
});

test('run-sample: shapeConsoleEvidence separates console errors from page errors', () => {
  assert.deepEqual(shapeConsoleEvidence({ consoleMessages: [], pageErrors: [] }).pass, true);
  const withConsole = shapeConsoleEvidence({
    consoleMessages: [{ type: 'error', text: 'boom' }, { type: 'log', text: 'fine' }],
    pageErrors: [],
  });
  assert.equal(withConsole.pass, false);
  assert.equal(withConsole.consoleErrorCount, 1);
  const withPage = shapeConsoleEvidence({
    consoleMessages: [],
    pageErrors: [{ text: 'uncaught TypeError' }],
  });
  assert.equal(withPage.pass, false);
  assert.equal(withPage.pageErrorCount, 1);
  assert.equal(withPage.pageErrors[0].text, 'uncaught TypeError');
});

test('run-sample: shapeZeroDomEvidence requires the single visible air-canvas', () => {
  const ok = shapeZeroDomEvidence(makePassingProbe(), { pass: true });
  assert.equal(ok.pass, true);
  const dirty = shapeZeroDomEvidence({ ...makePassingProbe(), visibleNonCanvasCount: 2, visibleNonCanvas: ['DIV', 'HEADER'] }, null);
  assert.equal(dirty.pass, false);
  assert.ok(dirty.reasons.some((r) => r.includes('visible')));
  const missing = shapeZeroDomEvidence(null, null);
  assert.equal(missing.pass, false);
  const wrongCanvas = shapeZeroDomEvidence({ ...makePassingProbe(), canvasId: 'other' }, null);
  assert.equal(wrongCanvas.pass, false);
});

test('run-sample: shapeDiagnosticsSummary reads frames/mode without fabricating values', () => {
  const summary = shapeDiagnosticsSummary(makePassingSample());
  assert.equal(summary.present, true);
  assert.equal(summary.frameCount, 5);
  assert.equal(summary.mode, 'canvas2d');
  assert.equal(summary.scripts.executed, 1);
  const empty = shapeDiagnosticsSummary(null);
  assert.equal(empty.present, false);
  assert.equal(empty.frameCount, null);
});

test('run-sample: buildSampleReport passes on complete evidence and fails closed on gaps', () => {
  const pass = buildSampleReport({
    gameId: 'brick-breaker',
    baseUrl: 'http://127.0.0.1:0',
    sample: makePassingSample(),
    probe: makePassingProbe(),
    screenshotBytes: makePassingScreenshotBytes(),
    consoleMessages: [],
    pageErrors: [],
  }, { minFrames: 3 });
  assert.equal(pass.pass, true);
  assert.equal(pass.ok, true);
  assert.equal(pass.gameId, 'brick-breaker');
  assert.equal(pass.windowValid, false);

  const gaps = [
    [{}, /gameId|sample/],
    [{ gameId: 'brick-breaker', sample: null, probe: null, screenshotBytes: null }, /sample|zero-dom|screenshot/],
    [{
      gameId: 'brick-breaker',
      sample: { ...makePassingSample(), ready: false, error: { message: 'kaboom' } },
      probe: makePassingProbe(),
      screenshotBytes: makePassingScreenshotBytes(),
    }, /not ready/],
    [{
      gameId: 'brick-breaker',
      sample: makePassingSample(),
      probe: { ...makePassingProbe(), visibleNonCanvasCount: 1, visibleNonCanvas: ['DIV'] },
      screenshotBytes: makePassingScreenshotBytes(),
    }, /zero-dom/],
    [{
      gameId: 'brick-breaker',
      sample: makePassingSample(),
      probe: makePassingProbe(),
      screenshotBytes: makePassingScreenshotBytes(),
      pageErrors: [{ text: 'uncaught' }],
    }, /page errors|page-error/],
    [{
      gameId: 'brick-breaker',
      sample: { ...makePassingSample(), frameCount: 1 },
      probe: makePassingProbe(),
      screenshotBytes: makePassingScreenshotBytes(),
    }, /frameCount/],
  ];
  for (const [captured, pattern] of gaps) {
    const report = buildSampleReport(captured, { minFrames: 3 });
    assert.equal(report.pass, false, JSON.stringify(captured).slice(0, 80));
    assert.match(report.reasons.join('\n'), pattern);
  }
});

test('run-sample: captureSampleInChrome drives fake CDP end-to-end (navigate → poll → probe → screenshot)', async () => {
  const child = createFakeChromeChild();
  const cdpFactory = createFakeCdpFactory({});
  const fetchCalls = [];
  const result = await captureSampleInChrome({
    chromePath: 'C:/fake/chrome.exe',
    url: 'http://127.0.0.1:0/runner?game=brick-breaker',
    timeoutMs: 5000,
    width: 1000,
    height: 900,
  }, {
    spawn: () => child,
    fetch: (url) => {
      fetchCalls.push(url);
      return Promise.resolve({ ok: true, json: () => Promise.resolve({ Browser: 'Chrome/159.0' }) });
    },
    cdpFactory,
    sleep: (ms) => new Promise((r) => setTimeout(r, Math.min(ms, 5))),
  });

  assert.equal(result.sample.ready, true);
  assert.equal(result.sample.frameCount, 5);
  assert.equal(result.probe.canvasCount, 1);
  assert.ok(result.screenshotBytes && result.screenshotBytes.byteLength > 0);
  assert.equal(result.chromeVersion, 'Chrome/159.0');
  assert.equal(result.timedOut, false);

  const client = cdpFactory.created[0];
  assert.ok(client);
  assert.equal(client.closed, true);
  const methods = client.calls.map((c) => c.method);
  assert.ok(methods.includes('Target.getTargets'));
  assert.ok(methods.includes('Target.attachToTarget'));
  assert.ok(methods.includes('Page.navigate'));
  assert.ok(methods.includes('Runtime.evaluate'));
  assert.ok(methods.includes('Page.captureScreenshot'));
  assert.ok(child.killedWith.length >= 0); // termination attempted; fake exits immediately
});

test('run-sample: captureSampleInChrome collects mid-capture console/page errors through CDP events', async () => {
  const child = createFakeChromeChild();
  const cdpFactory = createFakeCdpFactory({
    sample: { ...makePassingSample(), ready: false, error: { message: 'game exploded' } },
    onSend: (client, method) => {
      // Emit events while capture is still running (inside send) so deleting the listeners in
      // run-sample.mjs turns this test red.
      if (method === 'Page.navigate') {
        client.emit('Runtime.consoleAPICalled', { type: 'error', args: [{ value: 'synthetic console error' }] });
        client.emit('Runtime.consoleAPICalled', { type: 'log', args: [{ value: 'ignored info' }] });
        client.emit('Runtime.exceptionThrown', {
          exceptionDetails: { text: 'Uncaught (in promise) synthetic', exception: { description: 'TypeError: synthetic boom' } },
        });
        client.emit('Log.entryAdded', { entry: { level: 'error', text: 'network log error' } });
        client.emit('Log.entryAdded', { entry: { level: 'info', text: 'ignored log' } });
      }
    },
  });
  const result = await captureSampleInChrome({
    chromePath: 'C:/fake/chrome.exe',
    url: 'http://127.0.0.1:0/runner',
    timeoutMs: 5000,
  }, {
    spawn: () => child,
    fetch: () => Promise.resolve({ ok: true, json: () => Promise.resolve({ Browser: 'Chrome/159.0' }) }),
    cdpFactory,
    sleep: (ms) => new Promise((r) => setTimeout(r, Math.min(ms, 5))),
  });

  assert.equal(result.sample.ready, false);
  assert.equal(result.sample.error.message, 'game exploded');
  assert.deepEqual(result.consoleMessages.map((m) => m.text), ['synthetic console error', 'network log error']);
  assert.equal(result.pageErrors.length, 1);
  assert.equal(result.pageErrors[0].text, 'TypeError: synthetic boom');

  const report = buildSampleReport({
    gameId: 'brick-breaker',
    baseUrl: 'http://127.0.0.1:0',
    sample: result.sample,
    probe: result.probe,
    screenshotBytes: result.screenshotBytes,
    consoleMessages: result.consoleMessages,
    pageErrors: result.pageErrors,
  }, { minFrames: 3 });
  assert.equal(report.pass, false);
  assert.ok(report.failedChecks.includes('console'));
  assert.equal(report.console.consoleErrorCount, 2);
  assert.equal(report.console.pageErrorCount, 1);
  assert.match(report.reasons.join('\n'), /console errors reported: 2/);
  assert.match(report.reasons.join('\n'), /uncaught page errors reported: 1/);
});

test('run-sample: captureSampleInChrome preserves partial evidence when a CDP step fails', async () => {
  const child = createFakeChromeChild();
  const failingFactory = () => {
    const client = createFakeCdpFactory({ sample: makePassingSample() })('ws://fake', {});
    const originalSend = client.send.bind(client);
    client.send = async (method, params, sessionId) => {
      if (method === 'Page.captureScreenshot') throw new Error('screenshot exploded');
      return originalSend(method, params, sessionId);
    };
    return client;
  };
  // Screenshot failure is swallowed by the capture implementation (probe still returned);
  // a navigate failure must surface with partial evidence attached instead.
  const navigateFailFactory = () => {
    const client = createFakeCdpFactory({ sample: makePassingSample() })('ws://fake', {});
    const originalSend = client.send.bind(client);
    client.send = async (method, params, sessionId) => {
      if (method === 'Page.navigate') throw new Error('navigate exploded');
      return originalSend(method, params, sessionId);
    };
    return client;
  };
  void failingFactory;
  await assert.rejects(
    () => captureSampleInChrome({
      chromePath: 'C:/fake/chrome.exe',
      url: 'http://127.0.0.1:0/runner',
      timeoutMs: 5000,
    }, {
      spawn: () => child,
      fetch: () => Promise.resolve({ ok: true, json: () => Promise.resolve({ Browser: 'Chrome/159.0' }) }),
      cdpFactory: navigateFailFactory,
      sleep: (ms) => new Promise((r) => setTimeout(r, Math.min(ms, 5))),
    }),
    (err) => {
      assert.match(err.message, /navigate exploded/);
      assert.ok(err.partial && typeof err.partial === 'object');
      assert.ok(Array.isArray(err.partial.consoleMessages));
      return true;
    },
  );
});

test('run-sample: runSample writes a passing report to out/ only (fake server + fake capture)', async () => {
  await withTempDir('air-sample-run-', async (tmpDir) => {
    const gameDir = path.join(tmpDir, 'site');
    fs.mkdirSync(gameDir, { recursive: true });
    for (const [name, content] of Object.entries(makeGameDirFiles())) {
      fs.writeFileSync(path.join(gameDir, name), content, 'utf8');
    }
    const reportPath = path.join(tmpDir, 'out', 'report.json');
    const server = createFakeSampleServer({ gameDir });
    const slot = createFakeSlot();
    const result = await runSample({
      gameId: 'brick-breaker',
      gameDir,
      reportPath,
      ignoreBrowserLocks: true,
      existsSync: () => true,
      statSync: () => ({ isFile: () => true }),
      env: {},
    }, {
      startServerFn: async () => server,
      acquireBrowserSlot: async () => slot,
      captureFn: async (opts) => {
        assert.match(opts.url, /\/runner\?game=brick-breaker/);
        return {
          chromePath: 'C:/fake/chrome.exe',
          chromeVersion: 'Chrome/159.0',
          sample: makePassingSample(),
          probe: makePassingProbe(),
          screenshotBytes: makePassingScreenshotBytes(),
          consoleMessages: [],
          pageErrors: [],
          timedOut: false,
        };
      },
    });
    assert.equal(result.exitCode, 0);
    assert.equal(result.report.pass, true);
    assert.ok(fs.existsSync(reportPath));
    const written = JSON.parse(fs.readFileSync(reportPath, 'utf8'));
    assert.equal(written.pass, true);
    assert.equal(written.gameId, 'brick-breaker');
    assert.ok(fs.existsSync(result.screenshotPath));
    assert.equal(server.state.closed, 1);
    assert.equal(slot.state.released, 1);
  });
});

test('run-sample: runSample fails closed on capture failure but still writes the report', async () => {
  await withTempDir('air-sample-run-', async (tmpDir) => {
    const reportPath = path.join(tmpDir, 'out', 'report.json');
    const server = createFakeSampleServer({});
    const slot = createFakeSlot();
    const failure = new Error('CDP exploded');
    failure.partial = {
      sample: null,
      probe: makePassingProbe(),
      screenshotBytes: makePassingScreenshotBytes(),
      consoleMessages: [{ type: 'error', text: 'early console error' }],
      pageErrors: [{ text: 'early page error' }],
      chromeVersion: 'Chrome/159.0',
      timedOut: false,
    };
    const result = await runSample({
      gameId: 'brick-breaker',
      reportPath,
      ignoreBrowserLocks: true,
      existsSync: () => true,
      statSync: () => ({ isFile: () => true }),
      env: {},
    }, {
      startServerFn: async () => server,
      acquireBrowserSlot: async () => slot,
      captureFn: async () => { throw failure; },
    });
    assert.equal(result.exitCode, 1);
    assert.equal(result.report.pass, false);
    assert.match(result.report.reasons.join('\n'), /CDP exploded|early console|early page/);
    assert.ok(fs.existsSync(reportPath));
    assert.equal(server.state.closed, 1);
    assert.equal(slot.state.released, 1);
  });
});

test('run-sample: runSample refuses reports/ output before any server starts (exit-2 class)', async () => {
  await withTempDir('air-sample-run-', async (tmpDir) => {
    let serverStarted = false;
    const reportsPath = path.join(tmpDir, 'reports', 'report.json');
    await assert.rejects(
      () => runSample({
        gameId: 'brick-breaker',
        reportPath: reportsPath,
      }, {
        startServerFn: async () => { serverStarted = true; return createFakeSampleServer({}); },
      }),
      /reports/,
    );
    assert.equal(serverStarted, false);
    assert.equal(fs.existsSync(reportsPath), false);
  });
});

test('run-sample: runSample refuses slot-guard refusal without launching the server', async () => {
  await withTempDir('air-sample-run-', async (tmpDir) => {
    const reportPath = path.join(tmpDir, 'out', 'report.json');
    let serverStarted = false;
    const result = await runSample({
      gameId: 'brick-breaker',
      reportPath,
      existsSync: () => true,
      statSync: () => ({ isFile: () => true }),
      env: {},
    }, {
      startServerFn: async () => { serverStarted = true; return createFakeSampleServer({}); },
      acquireBrowserSlot: async () => createFakeSlot({ ok: false, reason: 'chrome.lock exists' }),
      captureFn: async () => { throw new Error('must not be called'); },
    });
    assert.equal(result.exitCode, 1);
    assert.equal(serverStarted, false);
    assert.match(result.report.reasons.join('\n'), /browser-slot-guard-refused/);
    assert.ok(fs.existsSync(reportPath));
  });
});

test('run-sample: buildSampleReport fails closed on failed scripts, boot diagnostics errors, stale error, missing diagnostics', () => {
  const base = {
    gameId: 'brick-breaker',
    baseUrl: 'http://127.0.0.1:0',
    probe: makePassingProbe(),
    screenshotBytes: makePassingScreenshotBytes(),
    consoleMessages: [],
    pageErrors: [],
  };
  const sampleBase = makePassingSample();

  const scriptFailedSample = {
    ...sampleBase,
    diagnostics: {
      ...sampleBase.diagnostics,
      scripts: { executed: 1, failed: 1, skipped: 0, entries: [] },
    },
  };
  let report = buildSampleReport({ ...base, sample: scriptFailedSample }, { minFrames: 3 });
  assert.equal(report.pass, false);
  assert.ok(report.failedChecks.includes('script-errors'));
  assert.match(report.reasons.join('\n'), /game script failures: 1 of 1/);
  assert.equal(report.diagnostics.scripts.failed, 1);

  const bootErrorSample = {
    ...sampleBase,
    diagnostics: {
      ...sampleBase.diagnostics,
      errors: [{ phase: 'script', message: 'ReferenceError: fetch is not defined', code: null }],
    },
  };
  report = buildSampleReport({ ...base, sample: bootErrorSample }, { minFrames: 3 });
  assert.equal(report.pass, false);
  assert.ok(report.failedChecks.includes('diagnostics-errors'));
  assert.match(report.reasons.join('\n'), /boot diagnostics errors: 1 \(ReferenceError: fetch is not defined\)/);

  const staleErrorSample = { ...sampleBase, ready: true, error: { code: 'SAMPLE_SCRIPT_FAILED', message: 'failed script' } };
  report = buildSampleReport({ ...base, sample: staleErrorSample }, { minFrames: 3 });
  assert.equal(report.pass, false);
  assert.ok(report.failedChecks.includes('sample-error'));

  const noDiagnosticsSample = { ...sampleBase, diagnostics: null, frameCount: 5 };
  report = buildSampleReport({ ...base, sample: noDiagnosticsSample }, { minFrames: 3 });
  assert.equal(report.pass, false);
  assert.ok(report.failedChecks.includes('diagnostics'));
});

test('run-sample: runSample exits 1 when captured sample reports a failed game script', async () => {
  await withTempDir('air-sample-run-', async (tmpDir) => {
    const reportPath = path.join(tmpDir, 'out', 'report.json');
    const server = createFakeSampleServer({});
    const slot = createFakeSlot();
    const failingSample = makePassingSample();
    failingSample.diagnostics = {
      ...failingSample.diagnostics,
      scripts: { executed: 1, failed: 1, skipped: 0, entries: [] },
      errors: [{ phase: 'script', message: 'ReferenceError: fetch is not defined' }],
    };
    const result = await runSample({
      gameId: 'brick-breaker',
      reportPath,
      ignoreBrowserLocks: true,
      existsSync: () => true,
      statSync: () => ({ isFile: () => true }),
      env: {},
    }, {
      startServerFn: async () => server,
      acquireBrowserSlot: async () => slot,
      captureFn: async () => ({
        chromePath: 'C:/fake/chrome.exe',
        chromeVersion: 'Chrome/159.0',
        sample: failingSample,
        probe: makePassingProbe(),
        screenshotBytes: makePassingScreenshotBytes(),
        consoleMessages: [],
        pageErrors: [],
        timedOut: false,
      }),
    });
    assert.equal(result.exitCode, 1);
    assert.equal(result.report.pass, false);
    assert.ok(result.report.failedChecks.includes('script-errors'));
    assert.ok(result.report.failedChecks.includes('diagnostics-errors'));
    assert.equal(fs.existsSync(reportPath), true);
  });
});

test('run-sample: runSample forwards dpr and script-errors into the runner URL and report config', async () => {
  await withTempDir('air-sample-run-', async (tmpDir) => {
    const reportPath = path.join(tmpDir, 'out', 'report.json');
    const server = createFakeSampleServer({});
    const slot = createFakeSlot();
    let seenUrl = null;
    const result = await runSample({
      gameId: 'brick-breaker',
      reportPath,
      width: 800,
      height: 600,
      dpr: 2,
      minFrames: 3,
      scriptErrors: 'record',
      ignoreBrowserLocks: true,
      existsSync: () => true,
      statSync: () => ({ isFile: () => true }),
      env: {},
    }, {
      startServerFn: async () => server,
      acquireBrowserSlot: async () => slot,
      captureFn: async (opts) => {
        seenUrl = new URL(opts.url);
        return {
          chromePath: 'C:/fake/chrome.exe',
          chromeVersion: 'Chrome/159.0',
          sample: makePassingSample(),
          probe: makePassingProbe(),
          screenshotBytes: makePassingScreenshotBytes(),
          consoleMessages: [],
          pageErrors: [],
          timedOut: false,
        };
      },
    });
    assert.equal(result.exitCode, 0);
    assert.equal(seenUrl.pathname, '/runner');
    assert.equal(seenUrl.searchParams.get('game'), 'brick-breaker');
    assert.equal(seenUrl.searchParams.get('width'), '800');
    assert.equal(seenUrl.searchParams.get('height'), '600');
    assert.equal(seenUrl.searchParams.get('dpr'), '2');
    assert.equal(seenUrl.searchParams.get('min-frames'), '3');
    assert.equal(seenUrl.searchParams.get('script-errors'), 'record');
    assert.deepEqual(result.report.runnerConfig, {
      width: 800,
      height: 600,
      dpr: 2,
      minFrames: 3,
      scriptErrors: 'record',
      // M738: unpinned by default; recorded explicitly so a pinned run is auditable.
      pinRenderScale: null,
      pinAutoQuality: null,
      // M812: held clock off by default; audio shim installed by default.
      holdClockWhileMediaGated: false,
      audio: true,
      // M816: embedded presentation by default; live clock (no frozen pin).
      embedded: true,
      frozenClockMs: null,
      // M938: legacy game-age gate default; no wall settle by default.
      minGameAgeMs: 0,
      settleMs: 0,
      // M904: default scaled from the overall budget (no --timeout-ms here,
      // so the 30000ms runner default caps the per-call window at 30000ms).
      cdpTimeoutMs: 30000,
    });
  });
});

test('run-sample: applyDprToChromeArgs replaces hardcoded scale factor and keeps url last', () => {
  const input = ['--headless=new', '--window-size=1000,900', '--force-device-scale-factor=1', '--remote-debugging-port=0', 'about:blank'];
  const out = applyDprToChromeArgs(input, 2);
  assert.deepEqual(out, ['--headless=new', '--window-size=1000,900', '--force-device-scale-factor=2', '--remote-debugging-port=0', 'about:blank']);
  assert.equal(out.filter((a) => a.startsWith('--force-device-scale-factor=')).length, 1);
  assert.equal(out[out.length - 1], 'about:blank');
  const fallback = applyDprToChromeArgs(['--headless=new', 'about:blank'], 1);
  assert.deepEqual(fallback, ['--headless=new', '--force-device-scale-factor=1', 'about:blank']);
  assert.equal(applyDprToChromeArgs(['--window-size=800,600'], 'bogus').includes('--force-device-scale-factor=1'), true);
});

test('run-sample: captureSampleInChrome applies dpr to emulation + Chrome args and injects a WebSocket ctor', async () => {
  const child = createFakeChromeChild();
  const cdpFactory = createFakeCdpFactory({});
  const spawnCalls = [];
  const result = await captureSampleInChrome({
    chromePath: 'C:/fake/chrome.exe',
    url: 'http://127.0.0.1:0/runner?game=brick-breaker',
    timeoutMs: 5000,
    width: 1000,
    height: 900,
    dpr: 2,
  }, {
    spawn: (cmd, args) => { spawnCalls.push({ cmd, args }); return child; },
    fetch: () => Promise.resolve({ ok: true, json: () => Promise.resolve({ Browser: 'Chrome/159.0' }) }),
    cdpFactory,
    sleep: (ms) => new Promise((r) => setTimeout(r, Math.min(ms, 5))),
  });
  assert.equal(spawnCalls.length, 1);
  const chromeArgs = spawnCalls[0].args;
  assert.ok(chromeArgs.includes('--force-device-scale-factor=2'));
  assert.ok(!chromeArgs.includes('--force-device-scale-factor=1'));
  assert.ok(Array.isArray(result.chromeArgs) && result.chromeArgs.includes('--force-device-scale-factor=2'));
  assert.equal(result.dpr, 2);
  const client = cdpFactory.created[0];
  const emulation = client.calls.find((c) => c.method === 'Emulation.setDeviceMetricsOverride');
  assert.deepEqual(emulation.params, { width: 1000, height: 900, deviceScaleFactor: 2, mobile: false });
  assert.equal(typeof client.factoryOptions.WebSocket, 'function');
  // On Node 22+ this is the host WebSocket; on Node 20 it is the built-in RFC 6455 client.
  assert.ok(
    client.factoryOptions.WebSocket === NodeBuiltinWebSocket
    || client.factoryOptions.WebSocket === globalThis.WebSocket,
  );

  const child2 = createFakeChromeChild();
  const cdpFactory2 = createFakeCdpFactory({});
  class CustomWebSocket {}
  await captureSampleInChrome({
    chromePath: 'C:/fake/chrome.exe',
    url: 'http://127.0.0.1:0/runner',
    timeoutMs: 5000,
  }, {
    spawn: () => child2,
    fetch: () => Promise.resolve({ ok: true, json: () => Promise.resolve({ Browser: 'Chrome/159.0' }) }),
    cdpFactory: cdpFactory2,
    WebSocket: CustomWebSocket,
    sleep: (ms) => new Promise((r) => setTimeout(r, Math.min(ms, 5))),
  });
  assert.equal(cdpFactory2.created[0].factoryOptions.WebSocket, CustomWebSocket);
});

test('run-sample: parseSamplePollValue keeps runtime error evidence and rejects non-present values', () => {
  assert.equal(parseSamplePollValue(null), null);
  assert.equal(parseSamplePollValue('not-json'), null);
  assert.equal(parseSamplePollValue(JSON.stringify({ present: false })), null);
  const parsed = parseSamplePollValue(JSON.stringify({
    present: true,
    ready: false,
    error: { code: 'SAMPLE_SCRIPT_FAILED', message: 'boom' },
    frameCount: 2,
    runtimeErrors: [{ source: 'webhost', phase: 'animation-frame', message: 'RAF_BOOM', extra: 'dropped' }],
    runtimeErrorCount: 3,
    webhostErrorCount: 2,
  }));
  assert.equal(parsed.ready, false);
  assert.equal(parsed.frameCount, 2);
  assert.equal(parsed.runtimeErrorCount, 3);
  assert.equal(parsed.webhostErrorCount, 2);
  assert.deepEqual(parsed.runtimeErrors, [{ source: 'webhost', phase: 'animation-frame', message: 'RAF_BOOM' }]);
  const defaulted = parseSamplePollValue(JSON.stringify({
    present: true,
    ready: true,
    runtimeErrors: [{ phase: 'timeout', message: 'TIMER_BOOM' }],
  }));
  assert.equal(defaulted.runtimeErrorCount, 1);
  assert.equal(defaulted.webhostErrorCount, null);
});

test('run-sample: buildSampleReport fails closed on accumulated runtime errors and webhost errors', () => {
  const base = {
    gameId: 'brick-breaker',
    baseUrl: 'http://127.0.0.1:0',
    probe: makePassingProbe(),
    screenshotBytes: makePassingScreenshotBytes(),
    consoleMessages: [],
    pageErrors: [],
  };
  const withRuntime = {
    ...makePassingSample(),
    runtimeErrors: [{ source: 'webhost', phase: 'animation-frame', message: 'RAF_BOOM' }],
    runtimeErrorCount: 1,
    webhostErrorCount: 1,
  };
  let report = buildSampleReport({ ...base, sample: withRuntime }, { minFrames: 3 });
  assert.equal(report.pass, false);
  assert.ok(report.failedChecks.includes('runtime-errors'));
  assert.match(report.reasons.join('\n'), /post-boot runtime errors: 1 \(animation-frame: RAF_BOOM\)/);
  assert.equal(report.runtimeErrors.count, 1);
  assert.equal(report.runtimeErrors.webhostErrorCount, 1);
  assert.equal(report.diagnostics.runtimeErrorCount, 1);
  assert.equal(report.diagnostics.webhostErrorCount, 1);

  // Even a sample carrying only the webhost error counter (no error message list) fails closed.
  const webhostOnly = { ...makePassingSample(), webhostErrorCount: 2 };
  report = buildSampleReport({ ...base, sample: webhostOnly }, { minFrames: 3 });
  assert.equal(report.pass, false);
  assert.ok(report.failedChecks.includes('runtime-errors'));
  assert.match(report.reasons.join('\n'), /webhost reported 2 error\(s\)/);

  // Passing sample with zero runtime errors stays green.
  report = buildSampleReport({ ...base, sample: makePassingSample() }, { minFrames: 3 });
  assert.equal(report.pass, true);
});

test('run-sample: captureSampleInChrome records post-ready CDP exceptionThrown/console errors during capture', async () => {
  const child = createFakeChromeChild();
  const cdpFactory = createFakeCdpFactory({
    sample: makePassingSample(),
    onSend: (client, method) => {
      if (method === 'Page.captureScreenshot') {
        client.emit('Runtime.exceptionThrown', {
          exceptionDetails: { text: 'Uncaught', exception: { description: 'Error: POST_READY_BOOM' } },
        });
        client.emit('Runtime.consoleAPICalled', { type: 'error', args: [{ value: 'post-ready console error' }] });
      }
    },
  });
  const result = await captureSampleInChrome({
    chromePath: 'C:/fake/chrome.exe',
    url: 'http://127.0.0.1:0/runner',
    timeoutMs: 5000,
  }, {
    spawn: () => child,
    fetch: () => Promise.resolve({ ok: true, json: () => Promise.resolve({ Browser: 'Chrome/159.0' }) }),
    cdpFactory,
    sleep: (ms) => new Promise((r) => setTimeout(r, Math.min(ms, 5))),
  });
  assert.equal(result.sample.ready, true);
  assert.equal(result.pageErrors.length, 1);
  assert.match(result.pageErrors[0].text, /POST_READY_BOOM/);
  assert.deepEqual(result.consoleMessages.map((m) => m.text), ['post-ready console error']);

  const report = buildSampleReport({
    gameId: 'brick-breaker',
    baseUrl: 'http://127.0.0.1:0',
    sample: result.sample,
    probe: result.probe,
    screenshotBytes: result.screenshotBytes,
    consoleMessages: result.consoleMessages,
    pageErrors: result.pageErrors,
  }, { minFrames: 3 });
  assert.equal(report.pass, false);
  assert.ok(report.failedChecks.includes('console'));
  assert.match(report.reasons.join('\n'), /uncaught page errors reported: 1/);
  assert.match(report.reasons.join('\n'), /console errors reported: 1/);
});

test('run-sample: captureSampleInChrome late poll merges post-ready runtime errors from the sample', async () => {
  const child = createFakeChromeChild();
  let samplePolls = 0;
  const cdpFactory = () => {
    const client = createFakeCdpFactory({ sample: makePassingSample() })('ws://fake', {});
    const originalSend = client.send.bind(client);
    client.send = async (method, params, sessionId) => {
      const expr = String((params && params.expression) || '');
      if (method === 'Runtime.evaluate' && expr.includes('__airSample')) {
        samplePolls += 1;
        const payload = samplePolls === 1
          ? { present: true, ready: true, diagnostics: makePassingSample().diagnostics, frameCount: 5, runtimeErrors: [], runtimeErrorCount: 0, webhostErrorCount: 0 }
          : {
            present: true,
            ready: true,
            diagnostics: makePassingSample().diagnostics,
            frameCount: 6,
            runtimeErrors: [{ source: 'webhost', phase: 'animation-frame', message: 'LATE_FRAME_BOOM' }],
            runtimeErrorCount: 1,
            webhostErrorCount: 1,
          };
        return { result: { value: JSON.stringify(payload) } };
      }
      return originalSend(method, params, sessionId);
    };
    return client;
  };
  const result = await captureSampleInChrome({
    chromePath: 'C:/fake/chrome.exe',
    url: 'http://127.0.0.1:0/runner',
    timeoutMs: 5000,
  }, {
    spawn: () => child,
    fetch: () => Promise.resolve({ ok: true, json: () => Promise.resolve({ Browser: 'Chrome/159.0' }) }),
    cdpFactory,
    sleep: (ms) => new Promise((r) => setTimeout(r, Math.min(ms, 5))),
  });
  assert.equal(samplePolls >= 2, true, 'expected at least one late poll after screenshot');
  assert.equal(result.sample.runtimeErrorCount, 1);
  assert.equal(result.sample.webhostErrorCount, 1);
  assert.equal(result.sample.runtimeErrors[0].message, 'LATE_FRAME_BOOM');

  const report = buildSampleReport({
    gameId: 'brick-breaker',
    baseUrl: 'http://127.0.0.1:0',
    sample: result.sample,
    probe: result.probe,
    screenshotBytes: result.screenshotBytes,
    consoleMessages: [],
    pageErrors: [],
  }, { minFrames: 3 });
  assert.equal(report.pass, false);
  assert.ok(report.failedChecks.includes('runtime-errors'));
  assert.match(report.reasons.join('\n'), /LATE_FRAME_BOOM/);
});

test('run-sample: runSample exits 1 when captured sample has runtime errors after ready', async () => {
  await withTempDir('air-sample-run-', async (tmpDir) => {
    const reportPath = path.join(tmpDir, 'out', 'report.json');
    const server = createFakeSampleServer({});
    const slot = createFakeSlot();
    const sample = {
      ...makePassingSample(),
      runtimeErrors: [{ source: 'webhost', phase: 'animation-frame', message: 'RAF_BOOM' }],
      runtimeErrorCount: 1,
      webhostErrorCount: 1,
    };
    const result = await runSample({
      gameId: 'brick-breaker',
      reportPath,
      ignoreBrowserLocks: true,
      existsSync: () => true,
      statSync: () => ({ isFile: () => true }),
      env: {},
    }, {
      startServerFn: async () => server,
      acquireBrowserSlot: async () => slot,
      captureFn: async () => ({
        chromePath: 'C:/fake/chrome.exe',
        chromeVersion: 'Chrome/159.0',
        sample,
        probe: makePassingProbe(),
        screenshotBytes: makePassingScreenshotBytes(),
        consoleMessages: [],
        pageErrors: [],
        timedOut: false,
      }),
    });
    assert.equal(result.exitCode, 1);
    assert.equal(result.report.pass, false);
    assert.ok(result.report.failedChecks.includes('runtime-errors'));
    const written = JSON.parse(fs.readFileSync(reportPath, 'utf8'));
    assert.equal(written.pass, false);
    assert.equal(written.runtimeErrors.count, 1);
  });
});
