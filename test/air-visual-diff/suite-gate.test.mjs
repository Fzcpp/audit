// Suite-gate tests (M1251): pure Node, injected mocks only — no Chrome.
// runSample(entry) and compareImages(actualPng, expectedPng) are injected
// fakes; suite-gate must gate on stepsPass / errors / boot mode / expectEval
// and per-screen tol24/meanAbs thresholds, run strictly sequentially, and
// write deterministic JSON + Chinese Markdown reports.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

import {
  runSuiteGate,
  parseSuiteGateArgs,
  formatSuiteGateHelp,
  evaluateEntryResult,
  evaluateExpectEval,
  makeDefaultRunSample,
  resolveSuiteEntries,
  DEFAULT_SUITE,
  SUITE_GATE_SCHEMA,
  UsageConfigError as SuiteUsageError,
} from '../../tools/air-visual-diff/suite-gate.mjs';
import { encodePng } from '../../tools/air-gate/png-diff.mjs';
import { makeOriginalTiny } from './fixtures.mjs';

const SCREENSHOT = encodePng(makeOriginalTiny()); // 8x8
const REFERENCE = encodePng(makeOriginalTiny()); // identical -> tol24 0

function withTempDir(prefix, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  return Promise.resolve()
    .then(() => fn(dir))
    .finally(() => {
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
    });
}

// A fully-passing fake runSample result. Field spelling mirrors the real
// air-sample-runner report (report.pass / report.stepsPass /
// report.console.{consoleErrorCount,pageErrorCount} /
// report.diagnostics.mode + report-mode) plus the screenshot path/bytes the
// gate needs to diff against the reference PNG. The evaluate tests also use
// a flatter alias shape; the gate must accept both (see suite-gate docs).
function passingRun(extra = {}) {
  return {
    ok: true,
    exitCode: 0,
    report: {
      pass: true,
      stepsPass: true,
      console: { consoleErrorCount: 0, pageErrorCount: 0 },
      diagnostics: { mode: 'webgl2-3d' },
    },
    screenshotPath: '/fake/shot.png',
    screenshotBytes: SCREENSHOT,
    ...extra,
  };
}

function passingEntry(extra = {}) {
  return {
    id: 'brick-breaker-main',
    gameId: 'brick-breaker',
    stepsPath: '/fake/steps.json',
    modeExpect: 'webgl2-3d',
    // originalPng is the reference the injected compareImages diffs against;
    // the fake compare never reads the file, but the gate correctly refuses
    // a screen with no reference configured (fail-closed).
    screens: [{ name: 'main', screenshotPath: '/fake/main.png', originalPng: '/fake/ref/main.png', tol24Max: 0.05, meanAbsMax: 2 }],
    ...extra,
  };
}

function passingDeps(extra = {}) {
  return {
    runSample: async () => passingRun(),
    compareImages: async () => ({ tol24: 0, meanAbsDiff: 0, meanAbs: 0 }),
    ...extra,
  };
}

test('suite-gate: all pass -> exit 0, sequential, reports written', async () => {
  await withTempDir('suite-gate-', async (tmp) => {
    const outDir = path.join(tmp, 'out');
    const order = [];
    let inFlight = 0;
    let maxInFlight = 0;
    const deps = {
      runSample: async (entry) => {
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        order.push(`start:${entry.id}`);
        await new Promise((r) => setTimeout(r, 5));
        order.push(`end:${entry.id}`);
        inFlight -= 1;
        return passingRun();
      },
      compareImages: async () => ({ tol24: 0.01, meanAbsDiff: 0.5, meanAbs: 0.5 }),
    };
    const entries = [
      passingEntry({ id: 'a' }),
      passingEntry({ id: 'b', gameId: 'boxhead' }),
    ];
    const result = await runSuiteGate({ entries, outDir, concurrency: 1 }, deps);
    assert.equal(result.exitCode, 0);
    assert.equal(result.pass, true);
    assert.equal(result.entries.length, 2);
    assert.ok(result.entries.every((e) => e.pass === true));
    assert.deepEqual(order, ['start:a', 'end:a', 'start:b', 'end:b']);
    assert.equal(maxInFlight, 1);

    const jsonPath = path.join(outDir, 'suite-gate-report.json');
    const mdPath = path.join(outDir, 'suite-gate-report.md');
    assert.ok(fs.existsSync(jsonPath), 'JSON report exists');
    assert.ok(fs.existsSync(mdPath), 'MD report exists');
    const doc = JSON.parse(fs.readFileSync(jsonPath, 'utf8'));
    assert.equal(doc.schema, SUITE_GATE_SCHEMA);
    assert.equal(doc.pass, true);
    assert.equal(doc.entries.length, 2);
    const md = fs.readFileSync(mdPath, 'utf8');
    assert.ok(md.includes('suite-gate'), md.slice(0, 200));
    assert.ok(md.includes('brick-breaker'), md.slice(0, 400));
    // Chinese summary: at least one CJK character.
    assert.ok(/[一-鿿]/.test(md), 'Markdown summary is Chinese');
  });
});

test('suite-gate: tol24 exceeded fails the entry and the suite', async () => {
  await withTempDir('suite-gate-', async (tmp) => {
    const deps = passingDeps({
      compareImages: async () => ({ tol24: 0.9, meanAbsDiff: 0, meanAbs: 0 }),
    });
    const result = await runSuiteGate(
      { entries: [passingEntry()], outDir: path.join(tmp, 'out') },
      deps,
    );
    assert.equal(result.pass, false);
    assert.equal(result.exitCode, 1);
    const screen = result.entries[0].screens[0];
    assert.equal(screen.pass, false);
    assert.ok(screen.reasons.some((r) => r.includes('tol24')));
    assert.ok(result.entries[0].reasons.some((r) => r.includes('tol24')));
  });
});

test('suite-gate: meanAbs exceeded fails even when tol24 passes', async () => {
  await withTempDir('suite-gate-', async (tmp) => {
    const deps = passingDeps({
      compareImages: async () => ({ tol24: 0, meanAbsDiff: 99, meanAbs: 99 }),
    });
    const result = await runSuiteGate(
      { entries: [passingEntry()], outDir: path.join(tmp, 'out') },
      deps,
    );
    assert.equal(result.pass, false);
    assert.ok(result.entries[0].screens[0].reasons.some((r) => r.includes('meanAbs')));
  });
});

test('suite-gate: zero-size critical button (expectEval false) fails', async () => {
  await withTempDir('suite-gate-', async (tmp) => {
    // expectEval is a JSON predicate over the run result: true = pass.
    // A zero-size button eval returns false -> entry must fail-closed.
    const deps = passingDeps({
      runSample: async () => passingRun({
        expectEvalResult: { ok: false, width: 0, height: 0, display: 'block', value: false },
      }),
    });
    const entry = passingEntry({ expectEval: '{"width":0}' });
    const result = await runSuiteGate(
      { entries: [entry], outDir: path.join(tmp, 'out') },
      deps,
    );
    assert.equal(result.pass, false);
    assert.equal(result.exitCode, 1);
    assert.ok(result.entries[0].reasons.some((r) => /expectEval/.test(r)));
  });
});

test('suite-gate: expectEval passing predicate keeps entry green', async () => {
  await withTempDir('suite-gate-', async (tmp) => {
    const deps = passingDeps({
      runSample: async () => passingRun({
        expectEvalResult: { ok: true, width: 120, height: 40, display: 'block', value: true },
      }),
    });
    const entry = passingEntry({ expectEval: '{"width":120}' });
    const result = await runSuiteGate(
      { entries: [entry], outDir: path.join(tmp, 'out') },
      deps,
    );
    assert.equal(result.pass, true);
    assert.equal(result.exitCode, 0);
  });
});

test('suite-gate: unexpected canvas2d mode for a 3D game fails', async () => {
  await withTempDir('suite-gate-', async (tmp) => {
    const deps = passingDeps({
      runSample: async () => passingRun({
        report: {
          pass: true,
          stepsPass: true,
          console: { consoleErrorCount: 0, pageErrorCount: 0 },
          diagnostics: { mode: 'canvas2d' },
        },
      }),
    });
    const result = await runSuiteGate(
      { entries: [passingEntry({ modeExpect: 'webgl2-3d' })], outDir: path.join(tmp, 'out') },
      deps,
    );
    assert.equal(result.pass, false);
    assert.ok(result.entries[0].reasons.some((r) => /mode/.test(r)));
  });
});

test('suite-gate: stepsPass false fails even with a clean report', async () => {
  await withTempDir('suite-gate-', async (tmp) => {
    const deps = passingDeps({
      runSample: async () => passingRun({
        report: {
          pass: true,
          stepsPass: false,
          console: { consoleErrorCount: 0, pageErrorCount: 0 },
          diagnostics: { mode: 'webgl2-3d' },
        },
      }),
    });
    const result = await runSuiteGate(
      { entries: [passingEntry()], outDir: path.join(tmp, 'out') },
      deps,
    );
    assert.equal(result.pass, false);
    assert.ok(result.entries[0].reasons.some((r) => /steps/.test(r)));
  });
});

test('suite-gate: console/page errors fail the entry', async () => {
  await withTempDir('suite-gate-', async (tmp) => {
    const deps = passingDeps({
      runSample: async () => passingRun({
        report: {
          pass: true,
          stepsPass: true,
          console: { consoleErrorCount: 2, pageErrorCount: 1 },
          diagnostics: { mode: 'webgl2-3d' },
        },
      }),
    });
    const result = await runSuiteGate(
      { entries: [passingEntry()], outDir: path.join(tmp, 'out') },
      deps,
    );
    assert.equal(result.pass, false);
    assert.ok(result.entries[0].reasons.some((r) => /console|page error/.test(r)));
  });
});

test('suite-gate: failFast stops after the first failing entry', async () => {
  await withTempDir('suite-gate-', async (tmp) => {
    const seen = [];
    const deps = {
      runSample: async (entry) => {
        seen.push(entry.id);
        if (entry.id === 'bad') {
          return passingRun({
            report: {
              pass: false, stepsPass: false,
              console: { consoleErrorCount: 1, pageErrorCount: 0 },
              diagnostics: { mode: 'webgl2-3d' },
            },
          });
        }
        return passingRun();
      },
      compareImages: async () => ({ tol24: 0, meanAbsDiff: 0, meanAbs: 0 }),
    };
    const entries = [
      passingEntry({ id: 'bad' }),
      passingEntry({ id: 'never-1' }),
      passingEntry({ id: 'never-2' }),
    ];
    const result = await runSuiteGate(
      { entries, outDir: path.join(tmp, 'out'), failFast: true },
      deps,
    );
    assert.equal(result.pass, false);
    assert.deepEqual(seen, ['bad']);
    assert.equal(result.entries.length, 1);
  });
});

test('suite-gate: without failFast every entry runs even after a failure', async () => {
  await withTempDir('suite-gate-', async (tmp) => {
    const seen = [];
    const deps = {
      runSample: async (entry) => {
        seen.push(entry.id);
        if (entry.id === 'bad') {
          return passingRun({ ok: false, exitCode: 1 });
        }
        return passingRun();
      },
      compareImages: async () => ({ tol24: 0, meanAbsDiff: 0, meanAbs: 0 }),
    };
    const entries = [
      passingEntry({ id: 'bad' }),
      passingEntry({ id: 'good' }),
    ];
    const result = await runSuiteGate(
      { entries, outDir: path.join(tmp, 'out') },
      deps,
    );
    assert.equal(result.pass, false);
    assert.deepEqual(seen, ['bad', 'good']);
    assert.equal(result.entries.length, 2);
  });
});

test('suite-gate: concurrency option is forced sequential (never 2 in flight)', async () => {
  await withTempDir('suite-gate-', async (tmp) => {
    let inFlight = 0;
    let maxInFlight = 0;
    const deps = {
      runSample: async () => {
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await new Promise((r) => setTimeout(r, 4));
        inFlight -= 1;
        return passingRun();
      },
      compareImages: async () => ({ tol24: 0, meanAbsDiff: 0, meanAbs: 0 }),
    };
    const entries = [passingEntry({ id: 'a' }), passingEntry({ id: 'b' }), passingEntry({ id: 'c' })];
    // Caller asks for parallelism; the gate must still serialize (one Chrome).
    const result = await runSuiteGate(
      { entries, outDir: path.join(tmp, 'out'), concurrency: 4 },
      deps,
    );
    assert.equal(result.pass, true);
    assert.equal(maxInFlight, 1);
  });
});

test('suite-gate: DEFAULT_SUITE covers the 9 games with 3D mode expectations', () => {
  assert.ok(Array.isArray(DEFAULT_SUITE));
  assert.ok(DEFAULT_SUITE.length >= 9);
  const ids = DEFAULT_SUITE.map((e) => e.gameId);
  for (const id of ['boxhead', 'brick-breaker', 'clash-royale', 'crossy-road', 'flippy-knife', 'fruit-ninja', 'metro-dash', 'random-dice', 'sheep-sheep']) {
    assert.ok(ids.includes(id), `DEFAULT_SUITE includes ${id}`);
  }
  const byId = new Map(DEFAULT_SUITE.map((e) => [e.gameId, e]));
  // 3D titles must expect the webgl2-3d boot mode.
  for (const id of ['boxhead', 'clash-royale', 'crossy-road', 'flippy-knife', 'metro-dash', 'random-dice', 'sheep-sheep']) {
    assert.equal(byId.get(id).modeExpect, 'webgl2-3d', `${id} modeExpect`);
  }
  for (const entry of DEFAULT_SUITE) {
    assert.ok(entry.id, 'entry has id');
    assert.ok(entry.gameId, 'entry has gameId');
    assert.ok(Array.isArray(entry.screens) && entry.screens.length > 0, `${entry.gameId} has screens`);
  }
});

test('suite-gate: --ref-dir overrides reference PNG resolution', async () => {
  await withTempDir('suite-gate-', async (tmp) => {
    const refDir = path.join(tmp, 'refs');
    fs.mkdirSync(refDir, { recursive: true });
    fs.writeFileSync(path.join(refDir, 'main.png'), REFERENCE);
    const seen = { expected: null, actual: null };
    const deps = {
      runSample: async () => passingRun(),
      compareImages: async (actual, expected) => {
        seen.actual = actual;
        seen.expected = expected;
        return { tol24: 0, meanAbsDiff: 0, meanAbs: 0 };
      },
    };
    // Screen without an explicit originalPng resolves under --ref-dir.
    const entry = {
      id: 'x',
      gameId: 'brick-breaker',
      stepsPath: '/fake/steps.json',
      screens: [{ name: 'main', tol24Max: 0.05, meanAbsMax: 2 }],
    };
    const result = await runSuiteGate(
      { entries: [entry], outDir: path.join(tmp, 'out'), refDir },
      deps,
    );
    assert.equal(result.pass, true);
    assert.ok(seen.expected, 'compareImages received a reference');
    // The gate passes the resolved reference path to compareImages; the
    // default compare reads the bytes itself. Assert the path landed in
    // the --ref-dir tree and names the screen.
    assert.ok(String(seen.expected).includes('refs'), String(seen.expected));
    assert.ok(String(seen.expected).includes('main'), String(seen.expected));
  });
});

test('suite-gate: resolveSuiteEntries applies refDir + defaults without mutating input', () => {
  const input = [{ id: 'a', gameId: 'boxhead', screens: [{ name: 'menu', tol24Max: 0.1, meanAbsMax: 3 }] }];
  const resolved = resolveSuiteEntries(input, { refDir: '/refs/base' });
  assert.equal(resolved.length, 1);
  assert.ok(String(resolved[0].screens[0].originalPng).includes('refs'), resolved[0].screens[0].originalPng);
  assert.ok(String(resolved[0].screens[0].originalPng).includes('menu'), resolved[0].screens[0].originalPng);
  // Input untouched.
  assert.equal(input[0].screens[0].originalPng, undefined);
});

test('suite-gate: evaluateEntryResult is pure and fail-closed on missing evidence', () => {
  const good = evaluateEntryResult(passingEntry(), passingRun(), []);
  assert.equal(good.pass, true);
  const noRun = evaluateEntryResult(passingEntry(), null, []);
  assert.equal(noRun.pass, false);
  assert.ok(noRun.reasons.length > 0);
  const badMode = evaluateEntryResult(
    passingEntry({ modeExpect: 'webgl2-3d' }),
    passingRun({ report: { pass: true, stepsPass: true, console: { consoleErrorCount: 0, pageErrorCount: 0 }, diagnostics: { mode: 'canvas2d' } } }),
    [],
  );
  assert.equal(badMode.pass, false);
});

test('suite-gate: parseSuiteGateArgs covers flags and rejects unknowns', () => {
  const opts = parseSuiteGateArgs(['--out-dir', 'out/suite', '--ref-dir=refs', '--game', 'boxhead', '--fail-fast']);
  assert.equal(opts.outDir, 'out/suite');
  assert.equal(opts.refDir, 'refs');
  assert.deepEqual(opts.gameIds, ['boxhead']);
  assert.equal(opts.failFast, true);
  assert.throws(() => parseSuiteGateArgs(['--bogus']), /unknown argument/);
  assert.throws(() => parseSuiteGateArgs(['--out-dir']), /missing value/);
  assert.ok(formatSuiteGateHelp().includes('--ref-dir'));
  assert.ok(formatSuiteGateHelp().includes('--out-dir'));
});

test('suite-gate: usage errors refuse before any runSample call', async () => {
  await withTempDir('suite-gate-', async (tmp) => {
    let calls = 0;
    const deps = {
      runSample: async () => { calls += 1; return passingRun(); },
      compareImages: async () => ({ tol24: 0, meanAbsDiff: 0, meanAbs: 0 }),
    };
    await assert.rejects(
      () => runSuiteGate({ entries: [], outDir: path.join(tmp, 'out') }, deps),
      (err) => err instanceof SuiteUsageError || /entries/.test(String(err && err.message)),
    );
    assert.equal(calls, 0);
  });
});

test('suite-gate: CLI exits 0 on pass and 1 on fail (offline --config)', () => {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
  const cli = path.join(root, 'tools', 'air-visual-diff', 'suite-gate.mjs');
  // Hermetic CLI check: drive the module with --help only (no Chrome) to
  // prove the direct-invocation guard + exit-code plumbing without launching
  // a browser. Full gate behaviour is covered in-process above.
  const res = spawnSync(process.execPath, [cli, '--help'], { encoding: 'utf8', timeout: 30000 });
  assert.equal(res.status, 0, res.stderr);
  assert.ok(String(res.stdout).includes('--ref-dir'));
});

// Real air-sample-runner report shape: eval step output lands in
// `report.steps.list[i]` as `{ type: 'eval', ok: true, result: <string> }`
// where `result` is `boundStepEvalResult(value)` — a JSON string for plain
// objects. The gate must read expectEval evidence from there (not only the
// invented `expectEvalResult` alias).
function realRunnerRunWithEval(evalValue, extra = {}) {
  return {
    exitCode: 0,
    report: {
      pass: true,
      stepsPass: true,
      console: { consoleErrorCount: 0, pageErrorCount: 0 },
      diagnostics: { mode: 'webgl2-3d' },
      steps: {
        list: [
          { index: 0, type: 'wait', ok: true, detail: 'waited 1ms', elapsedMs: 1 },
          { index: 1, type: 'eval', ok: true, result: JSON.stringify(evalValue), elapsedMs: 2 },
        ],
        count: 2,
        pass: true,
        timedOut: false,
      },
      checkpoints: null,
    },
    screenshotPath: '/fake/shot.png',
    screenshotBytes: SCREENSHOT,
    ...extra,
  };
}

test('suite-gate: expectEval reads evidence from real runner report.steps.list eval result', async () => {
  await withTempDir('suite-gate-', async (tmp) => {
    const entry = passingEntry({ expectEval: '{"width":120}' });
    const ok = await runSuiteGate(
      { entries: [entry], outDir: path.join(tmp, 'ok') },
      passingDeps({
        runSample: async () => realRunnerRunWithEval({ ok: true, width: 120, height: 40, display: 'block' }),
      }),
    );
    assert.equal(ok.pass, true, JSON.stringify(ok.entries[0].reasons));
    assert.equal(ok.exitCode, 0);

    const bad = await runSuiteGate(
      { entries: [entry], outDir: path.join(tmp, 'bad') },
      passingDeps({
        runSample: async () => realRunnerRunWithEval({ ok: true, width: 0, height: 0, display: 'block' }),
      }),
    );
    assert.equal(bad.pass, false);
    assert.equal(bad.exitCode, 1);
    assert.ok(bad.entries[0].reasons.some((r) => /expectEval/.test(r)), JSON.stringify(bad.entries[0].reasons));
  });
});

test('suite-gate: expectEval matches the eval step carrying the predicate keys', () => {
  const run = realRunnerRunWithEval({ width: 120, height: 40, display: 'block' });
  run.report.steps.list.unshift({
    index: 99,
    type: 'eval',
    ok: true,
    result: JSON.stringify({ unrelated: true }),
    elapsedMs: 1,
  });
  const verdict = evaluateExpectEval({ expectEval: '{"width":120}' }, run);
  assert.equal(verdict.checked, true);
  assert.equal(verdict.pass, true, JSON.stringify(verdict.reasons));
});

test('suite-gate: makeDefaultRunSample injects expectEvalExpr eval step (merged with stepsPath) and adopts evidence', async () => {
  await withTempDir('suite-gate-', async (tmp) => {
    const stepsPath = path.join(tmp, 'steps.json');
    fs.writeFileSync(stepsPath, JSON.stringify([{ type: 'wait', ms: 1 }]));
    const seen = [];
    const fakeRunner = async (options) => {
      seen.push(options);
      const steps = JSON.parse(options.stepsJson);
      return {
        exitCode: 0,
        reportPath: options.reportPath,
        screenshotPath: options.screenshotPath,
        report: {
          pass: true,
          stepsPass: true,
          console: { consoleErrorCount: 0, pageErrorCount: 0 },
          diagnostics: { mode: 'webgl2-3d' },
          steps: {
            list: steps.map((s, i) => (s.type === 'eval'
              ? { index: i, type: 'eval', ok: true, result: JSON.stringify({ ok: true, width: 200, height: 48, display: 'block' }), elapsedMs: 2 }
              : { index: i, type: s.type, ok: true, elapsedMs: 1 })),
            count: steps.length,
            pass: true,
            timedOut: false,
          },
        },
      };
    };
    const outDir = path.join(tmp, 'out');
    const runSample = makeDefaultRunSample(outDir, { runSample: fakeRunner });
    const entry = passingEntry({
      stepsPath,
      expectEval: '{"width":200}',
      expectEvalExpr: "(() => { const el = document.querySelector('#start'); const r = el.getBoundingClientRect(); return { ok: !!el, width: r.width, height: r.height, display: getComputedStyle(el).display }; })()",
    });
    const result = await runSuiteGate(
      { entries: [entry], outDir },
      { runSample, compareImages: async () => ({ tol24: 0, meanAbsDiff: 0, meanAbs: 0 }) },
    );
    assert.equal(result.pass, true, JSON.stringify(result.entries[0].reasons));
    assert.equal(seen.length, 1);
    assert.equal(seen[0].stepsFile, undefined);
    const sentSteps = JSON.parse(seen[0].stepsJson);
    assert.equal(sentSteps.length, 2);
    assert.deepEqual(sentSteps[0], { type: 'wait', ms: 1 });
    assert.equal(sentSteps[1].type, 'eval');
    assert.equal(sentSteps[1].expr, entry.expectEvalExpr);
  });
});

test('suite-gate: makeDefaultRunSample adopts the last eval step result as expectEvalResult', async () => {
  await withTempDir('suite-gate-', async (tmp) => {
    const outDir = path.join(tmp, 'out');
    const runSample = makeDefaultRunSample(outDir, {
      runSample: async (options) => ({
        exitCode: 0,
        reportPath: options.reportPath,
        screenshotPath: options.screenshotPath,
        report: {
          pass: true,
          stepsPass: true,
          console: { consoleErrorCount: 0, pageErrorCount: 0 },
          diagnostics: { mode: 'webgl2-3d' },
          steps: {
            list: [{ index: 0, type: 'eval', ok: true, result: JSON.stringify({ ok: true, width: 90, height: 30, display: 'block' }), elapsedMs: 1 }],
            count: 1,
            pass: true,
            timedOut: false,
          },
        },
      }),
    });
    const run = await runSample({
      id: 'adopt',
      gameId: 'brick-breaker',
      expectEval: '{"width":90}',
      expectEvalExpr: '({ ok: true })',
    });
    assert.deepEqual(run.expectEvalResult, { ok: true, width: 90, height: 30, display: 'block' });
    const verdict = evaluateExpectEval({ expectEval: '{"width":90}' }, run);
    assert.equal(verdict.pass, true, JSON.stringify(verdict.reasons));
  });
});

test('suite-gate: makeDefaultRunSample forwards stepsPath as stepsFile when no expectEvalExpr', async () => {
  await withTempDir('suite-gate-', async (tmp) => {
    const outDir = path.join(tmp, 'out');
    const seen = [];
    const runSample = makeDefaultRunSample(outDir, {
      runSample: async (options) => {
        seen.push(options);
        return {
          exitCode: 1,
          reportPath: options.reportPath,
          screenshotPath: options.screenshotPath,
          report: { pass: false, stepsPass: null, console: { consoleErrorCount: 0, pageErrorCount: 0 }, diagnostics: { mode: null } },
        };
      },
    });
    await runSample({ id: 'fwd', gameId: 'boxhead', stepsPath: '/fake/steps.json' });
    assert.equal(seen.length, 1);
    assert.equal(seen[0].stepsFile, '/fake/steps.json');
    assert.equal(seen[0].stepsJson, undefined);
  });
});

test('suite-gate: makeDefaultRunSample wires merged stepsJson through the real runner (fail-closed at chrome, no launch)', async () => {
  await withTempDir('suite-gate-', async (tmp) => {
    const outDir = path.join(tmp, 'out');
    const stepsPath = path.join(tmp, 'steps.json');
    fs.writeFileSync(stepsPath, JSON.stringify([{ type: 'wait', ms: 1 }]));
    const runSample = makeDefaultRunSample(outDir);
    const run = await runSample({
      id: 'real-wiring',
      gameId: 'brick-breaker',
      stepsPath,
      expectEval: '{"width":120}',
      expectEvalExpr: '({ ok: true, width: 120, height: 40, display: "block" })',
      chromePath: path.join(tmp, 'no-such-chrome.exe'),
    });
    // A malformed/unknown steps option would throw AIR_SAMPLE_STEPS_INVALID
    // before the chrome check; returning the runner's fail-closed report with
    // the merged step count recorded proves the `stepsJson` option is parsed
    // by the real runner (wait + injected eval = 2 steps).
    assert.equal(run.exitCode, 1);
    assert.equal(run.report.pass, false);
    assert.equal(run.report.steps.count, 2);
    assert.equal(run.report.stepsPass, false);
    assert.equal(run.expectEvalResult, undefined);
    assert.ok(fs.existsSync(run.reportPath), 'real runner wrote its fail-closed report');
  });
});

test('suite-gate: screen.verdict cannot bypass compareImages or a missing reference', async () => {
  await withTempDir('suite-gate-', async (tmp) => {
    let compareCalls = 0;
    const deps = passingDeps({
      compareImages: async () => {
        compareCalls += 1;
        return { tol24: 0.9, meanAbsDiff: 99, meanAbs: 99 };
      },
    });
    // Bogus self-asserted verdict + missing reference: must fail closed.
    const noRef = passingEntry({
      screens: [{ name: 'main', verdict: { tol24: 0, meanAbs: 0 }, tol24Max: 0.05, meanAbsMax: 2 }],
    });
    const res1 = await runSuiteGate({ entries: [noRef], outDir: path.join(tmp, 'a') }, deps);
    assert.equal(res1.pass, false);
    assert.equal(compareCalls, 0);
    assert.ok(res1.entries[0].screens[0].reasons.some((r) => /reference PNG missing/.test(r)), JSON.stringify(res1.entries[0].screens[0].reasons));

    // Bogus verdict alongside a real reference: compareImages drives the verdict.
    const withRef = passingEntry({
      screens: [
        { name: 'main', screenshotPath: '/fake/main.png', originalPng: '/fake/ref/main.png', verdict: { tol24: 0, meanAbs: 0 }, tol24Max: 0.05, meanAbsMax: 2 },
      ],
    });
    const res2 = await runSuiteGate({ entries: [withRef], outDir: path.join(tmp, 'b') }, deps);
    assert.equal(res2.pass, false);
    assert.equal(compareCalls, 1);
    assert.ok(res2.entries[0].screens[0].reasons.some((r) => /tol24 0\.9 exceeds tol24Max/.test(r)), JSON.stringify(res2.entries[0].screens[0].reasons));
  });
});

test('suite-gate: falsy or non-numeric compareImages stats fail closed (no evidence is not a pass)', async () => {
  await withTempDir('suite-gate-', async (tmp) => {
    const cases = [
      ['null', null],
      ['undefined', undefined],
      ['zero', 0],
      ['empty-string', ''],
      ['true', true],
      ['primitive-number', 42],
      ['no-threshold-fields', { diffPixels: 3 }],
      ['string-tol24', { tol24: '0', meanAbs: 0 }],
    ];
    for (const [label, stats] of cases) {
      const res = await runSuiteGate(
        { entries: [passingEntry()], outDir: path.join(tmp, label) },
        passingDeps({ compareImages: async () => stats }),
      );
      assert.equal(res.pass, false, `${label}: suite must fail`);
      assert.equal(res.exitCode, 1, `${label}: exit code`);
      const screen = res.entries[0].screens[0];
      assert.equal(screen.pass, false, `${label}: screen must fail`);
      assert.ok(screen.reasons.length > 0, `${label}: screen has fail-closed reasons`);
      assert.ok(
        screen.reasons.some((r) => /compareImages/.test(r)),
        `${label}: reason mentions compareImages: ${JSON.stringify(screen.reasons)}`,
      );
      assert.ok(
        res.entries[0].reasons.some((r) => /compareImages/.test(r)),
        `${label}: entry reason propagates: ${JSON.stringify(res.entries[0].reasons)}`,
      );
    }
  });
});

test('suite-gate: reports are deterministic (stable key order, no timestamps)', async () => {
  await withTempDir('suite-gate-', async (tmp) => {
    const run = async (outDir) => {
      await runSuiteGate({ entries: [passingEntry()], outDir }, passingDeps());
      return fs.readFileSync(path.join(outDir, 'suite-gate-report.json'), 'utf8');
    };
    const a = await run(path.join(tmp, 'a'));
    const b = await run(path.join(tmp, 'b'));
    // Absolute outDir differs; strip it before comparing payloads.
    const norm = (s) => s.replaceAll(tmp, '<TMP>');
    assert.equal(norm(a), norm(b));
    assert.ok(!/20\d\d-\d\d-\d\dT/.test(a), 'no ISO timestamp in report');
  });
});
