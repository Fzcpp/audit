import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import * as sweep from '../../tools/air-visual-diff/online-sweep.mjs';

const BASE_SHA = '9a13f2dc8c5ef134ff2f798d10a7a800abb351c1';
const {
  buildGameTargets,
  classifyBlankSamples,
  compareBoxLists,
  evaluatePassFields,
  mainCli,
  summarizeSweepResults,
  runSweep,
} = sweep;

const MODULE_FILE = fileURLToPath(new URL('../../tools/air-visual-diff/online-sweep.mjs', import.meta.url));

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `trackb-sweep-${prefix}-`));
}

function cleanupDir(dir) {
  if (dir) fs.rmSync(dir, { recursive: true, force: true });
}

function makeGamesFixture() {
  return {
    schemaVersion: 1,
    games: [
      { id: 'alpha', title: 'Alpha', url: 'games/alpha/index.html', auditUrl: 'audit/alpha/index.html' },
      { id: 'beta', title: 'Beta', url: 'games/beta/game.html', auditUrl: 'audit/beta/index.html' },
      { id: 'gamma', title: 'Gamma', url: '/games/gamma/game.html', auditUrl: '/audit/gamma/index.html' },
      { id: 'delta', title: 'Delta', url: 'games/delta/index.html' },
    ],
  };
}

function makeFakeBrowser(plan = {}) {
  const state = {
    contextsCreated: 0,
    pagesCreated: 0,
    pagesClosed: 0,
    contextsClosed: 0,
    browserClosed: false,
    visited: [],
    maxOpenPages: 0,
    openPages: 0,
    launchOptions: null,
  };

  function makePage(context, contextOptions) {
    state.pagesCreated += 1;
    state.openPages += 1;
    state.maxOpenPages = Math.max(state.maxOpenPages, state.openPages);
    const listeners = { pageerror: [] };
    let closed = false;
    let currentUrl = '';
    const page = {
      on(event, cb) {
        if (!listeners[event]) listeners[event] = [];
        listeners[event].push(cb);
      },
      async setViewportSize(size) {
        contextOptions.viewport = { ...contextOptions.viewport, ...size };
      },
      async goto(url) {
        currentUrl = url;
        state.visited.push(url);
        const behavior = typeof plan.onGoto === 'function' ? plan.onGoto(url) : null;
        if (behavior && behavior.emitPageErrors) {
          for (const msg of behavior.emitPageErrors) {
            for (const cb of listeners.pageerror || []) cb(new Error(msg));
          }
        }
        if (behavior && behavior.throwOnGoto) {
          const err = new Error(behavior.errorMessage || `navigation failed for ${url}`);
          err.code = behavior.code || 'ERR_FAKE_GOTO';
          throw err;
        }
      },
      async evaluate() {
        const custom = typeof plan.snapshotFor === 'function' ? plan.snapshotFor(currentUrl) : null;
        if (custom) return custom;
        const isAudit = currentUrl.includes('/audit/');
        return {
          boxes: [
            { tag: 'div', x: 10, y: 20, w: 100, h: 40 },
            { tag: 'canvas', x: 20, y: 80, w: 300, h: 200 },
          ].map((b) => (isAudit ? { ...b } : b)),
          nonWhiteSampleRatio: 0.6,
          textSample: isAudit ? 'audit text' : 'original text',
        };
      },
      async screenshot() {
        return new Uint8Array([137, 80, 78, 71, currentUrl.length, currentUrl.charCodeAt(0) || 0]);
      },
      async close() {
        if (!closed) {
          closed = true;
          state.pagesClosed += 1;
          state.openPages -= 1;
        }
      },
    };
    return page;
  }

  const browser = {
    async newContext(contextOptions) {
      state.contextsCreated += 1;
      const context = {
        options: contextOptions,
        async newPage() {
          return makePage(context, contextOptions);
        },
        async close() {
          state.contextsClosed += 1;
        },
      };
      return context;
    },
    async newPage(contextOptions) {
      return makePage(null, contextOptions || {});
    },
    async close() {
      state.browserClosed = true;
    },
  };

  return {
    state,
    factory(launchOptions) {
      state.launchOptions = launchOptions;
      if (plan.failLaunch) throw new Error('simulated launch failure');
      return browser;
    },
  };
}

function makeFakeDiffFn(map = {}) {
  const calls = [];
  const fn = (a, b) => {
    calls.push([a, b]);
    const key = `${a[4]}:${b[4]}`;
    return map[key] || {
      diffRatio: 0.002,
      diffPixels: 16,
      diffBuffer: null,
      inkMassLike: 0.01,
    };
  };
  fn.calls = calls;
  return fn;
}

test('export surface pins exact export keys and function arities', () => {
  assert.deepEqual(Object.keys(sweep).sort(), [
    'buildGameTargets',
    'classifyBlankSamples',
    'compareBoxLists',
    'evaluatePassFields',
    'mainCli',
    'runSweep',
    'summarizeSweepResults',
  ]);
  assert.equal(buildGameTargets.length, 2);
  assert.equal(compareBoxLists.length, 2);
  assert.equal(summarizeSweepResults.length, 1);
  assert.equal(runSweep.length, 2);
  assert.equal(evaluatePassFields.length, 2);
  assert.equal(classifyBlankSamples.length, 1);
  assert.equal(mainCli.length, 1);
  assert.match(BASE_SHA, /^[0-9a-f]{40}$/);
  const source = fs.readFileSync(MODULE_FILE, 'utf8');
  assert.equal(source.includes('node:child_process'), false);
  const testSource = fs.readFileSync(fileURLToPath(import.meta.url), 'utf8');
  assert.equal(/from\s+['"][^'"]*child_process['"]|require\(\s*['"][^'"]*child_process['"]/.test(testSource), false);
  assert.equal(testSource.includes('\r'), false);
});

test('buildGameTargets resolves relative URLs against baseUrl and applies onlyIds filter', () => {
  const fixture = makeGamesFixture();
  const all = buildGameTargets(fixture, { baseUrl: 'https://example.test/lowpoly-game/' });
  assert.equal(all.length, 4);
  assert.deepEqual(all[0], {
    id: 'alpha',
    title: 'Alpha',
    originalUrl: 'https://example.test/lowpoly-game/games/alpha/index.html',
    auditUrl: 'https://example.test/lowpoly-game/audit/alpha/index.html',
  });
  assert.equal(all[2].originalUrl, 'https://example.test/games/gamma/game.html');
  assert.equal(all[2].auditUrl, 'https://example.test/audit/gamma/index.html');
  assert.equal(all[3].auditUrl, null);

  const fromArray = buildGameTargets(fixture.games, {
    baseUrl: 'https://example.test/base/',
    onlyIds: ['gamma', 'alpha'],
  });
  assert.deepEqual(fromArray.map((t) => t.id), ['alpha', 'gamma']);

  const explicitOverride = buildGameTargets(fixture, {
    baseUrl: 'https://example.test/',
    onlyIds: ['delta'],
    auditBaseUrl: 'https://audit.example.test/adapted/',
  });
  assert.equal(explicitOverride.length, 1);
  assert.equal(explicitOverride[0].auditUrl, 'https://audit.example.test/adapted/delta/index.html');
});

test('compareBoxLists computes exact index-matched deltas after visibility filtering and handles empty lists without NaN', () => {
  const orig = [
    { tag: 'div', x: 10, y: 20, w: 100, h: 50 },
    { tag: 'div', x: 0, y: 0, w: 10, h: 10, visible: false },
    { tag: 'span', x: 50.5, y: 60, w: 20, h: 30 },
  ];
  const audit = [
    { tag: 'div', x: 12.5, y: 19, w: 104, h: 50 },
    { tag: 'div', x: 500, y: 500, w: 1, h: 1, display: 'none' },
    { tag: 'span', x: 49, y: 63.25, w: 18, h: 32 },
  ];
  const delta = compareBoxLists(orig, audit);
  assert.equal(delta.originalCount, 2);
  assert.equal(delta.auditCount, 2);
  assert.equal(delta.countDelta, 0);
  assert.equal(delta.matchedCount, 2);
  assert.equal(delta.maxDx, 2.5);
  assert.equal(delta.maxDy, 3.25);
  assert.equal(delta.maxDw, 4);
  assert.equal(delta.maxDh, 2);
  assert.equal(delta.maxAbsDeltaPx, 4);

  const mismatched = compareBoxLists(orig, audit.slice(0, 1));
  assert.equal(mismatched.countDelta, -1);
  assert.equal(mismatched.matchedCount, 1);
  assert.equal(mismatched.maxAbsDeltaPx, 4);

  for (const pair of [[[], []], [orig, []], [[], audit]]) {
    const empty = compareBoxLists(pair[0], pair[1]);
    assert.equal(empty.matchedCount, 0);
    assert.equal(empty.maxAbsDeltaPx, null);
    for (const v of Object.values(empty)) {
      assert.equal(typeof v === 'number' && Number.isNaN(v), false);
    }
  }
});

test('summarizeSweepResults always reports windowValid:false, reference layer and exact counts', () => {
  const summary = summarizeSweepResults([
    { id: 'g1', ok: true, diffRatio: 0.001, inkLikeDiffRatio: 0.01, maxBoxDeltaPx: 0.2, boxCountDelta: 0, originalPageErrors: 0, auditPageErrors: 0, originalBlankRatio: 0.3, auditBlankRatio: 0.3, notes: [] },
    { id: 'g2', ok: true, diffRatio: 0.4, inkLikeDiffRatio: 0.2, maxBoxDeltaPx: 8, boxCountDelta: 0, originalPageErrors: 1, auditPageErrors: 2, originalBlankRatio: 0.3, auditBlankRatio: 0.99, notes: ['diff'] },
    { id: 'g3', ok: false, error: 'boom', notes: [] },
    { id: 'g4', ok: false, skipped: 'no-auditUrl', notes: [] },
  ]);
  assert.equal(summary.windowValid, false);
  assert.equal(summary.evidenceLayer, 'reference-sweep-nonexclusive');
  assert.equal(summary.pass, false);
  assert.equal(summary.totalGames, 4);
  assert.equal(summary.comparedCount, 2);
  assert.equal(summary.failedCount, 1);
  assert.equal(summary.skippedCount, 1);
  assert.equal(summary.passCount, 1);
  assert.deepEqual(summary.games.map((g) => g.pass), [true, false, false, null]);
  assert.equal(summary.games[0].notes.length, 0);

  const cleanSummary = summarizeSweepResults([
    { id: 'ok1', ok: true, diffRatio: 0.001, inkLikeDiffRatio: 0.01, maxBoxDeltaPx: 0.1, boxCountDelta: 0, originalPageErrors: 0, auditPageErrors: 0, originalBlankRatio: 0.3, auditBlankRatio: 0.3 },
  ]);
  assert.equal(cleanSummary.pass, true);
  assert.equal(cleanSummary.windowValid, false);

  const emptySummary = summarizeSweepResults([]);
  assert.equal(emptySummary.pass, false);
  assert.equal(emptySummary.comparedCount, 0);
  assert.equal(emptySummary.windowValid, false);

  assert.throws(() => summarizeSweepResults([], { thresholds: { maxDiffRatio: 5 } }), /threshold maxDiffRatio/);
  assert.throws(() => summarizeSweepResults([], { thresholds: { bogusKey: 0 } }), /unknown threshold key/);
});

test('runSweep happy path compares 3 games via DI browser + fetchJson + computeImageDiff, writes JSON/MD in deterministic order, closes browser', async () => {
  const outDir = makeTempDir('happy');
  const fixture = makeGamesFixture();
  try {
    const fake = makeFakeBrowser();
    const diffFn = makeFakeDiffFn();
    const fetchedUrls = [];
    const report = await runSweep(
      {
        baseUrl: 'https://games.example.test/site/',
        outDir,
        settleMs: 0,
        viewport: { width: 1000, height: 700 },
      },
      {
        browserFactory: fake.factory,
        fetchJson: async (url) => {
          fetchedUrls.push(url);
          return fixture;
        },
        computeImageDiff: diffFn,
        sleep: async () => {},
      },
    );

    assert.deepEqual(fetchedUrls, ['https://games.example.test/site/games.json']);
    assert.equal(report.windowValid, false);
    assert.equal(report.evidenceLayer, 'reference-sweep-nonexclusive');
    assert.equal(report.totalGames, 4);
    assert.equal(report.comparedCount, 3);
    assert.equal(report.failedCount, 0);
    assert.equal(report.passCount, 3);
    assert.equal(report.pass, false, 'skipped target present -> summary pass must be false');
    assert.equal(report.skippedCount, 1);
    assert.deepEqual(report.games.map((g) => g.id), ['alpha', 'beta', 'gamma', 'delta']);
    assert.equal(report.games[3].skipped, 'no-auditUrl');
    assert.equal(report.games[3].pass, null);

    for (const g of report.games.slice(0, 3)) {
      assert.equal(g.ok, true);
      assert.equal(g.diffRatio, 0.002);
      assert.equal(g.inkLikeDiffRatio, 0.01);
      assert.equal(g.maxBoxDeltaPx, 0);
      assert.equal(g.originalPageErrors, 0);
      assert.equal(g.auditPageErrors, 0);
      assert.equal(g.originalBlankRatio, 0.4);
      assert.equal(g.auditBlankRatio, 0.4);
    }

    assert.equal(fake.state.browserClosed, true);
    assert.equal(fake.state.pagesCreated, fake.state.pagesClosed);
    assert.equal(fake.state.contextsCreated, fake.state.contextsClosed);
    assert.equal(fake.state.maxOpenPages, 1, 'arms must run sequentially with at most one open page');
    assert.equal(fake.state.launchOptions.headless, true);
    assert.equal(diffFn.calls.length, 3);

    const onDisk = JSON.parse(fs.readFileSync(path.join(outDir, 'sweep-report.json'), 'utf8'));
    assert.deepEqual(onDisk, report);
    const md = fs.readFileSync(path.join(outDir, 'TRACKB-SWEEP.md'), 'utf8');
    assert.match(md, /windowValid/);
    assert.ok(md.indexOf('`alpha`') < md.indexOf('`beta`'));
    assert.ok(md.indexOf('`beta`') < md.indexOf('`gamma`'));
  } finally {
    cleanupDir(outDir);
  }
});

test('runSweep reads temp gamesJsonPath, isolates one failing game without fake pass, and continues remaining games', async () => {
  const tempRoot = makeTempDir('fail-isolation');
  const gamesJsonPath = path.join(tempRoot, 'games.json');
  const outDir = path.join(tempRoot, 'out');
  try {
    fs.writeFileSync(gamesJsonPath, JSON.stringify(makeGamesFixture()), 'utf8');
    const fake = makeFakeBrowser({
      onGoto(url) {
        if (url.includes('/beta/')) {
          return { throwOnGoto: true, errorMessage: 'net::ERR_CONNECTION_REFUSED beta', code: 'ERR_CONNECTION_REFUSED' };
        }
        if (url.includes('/audit/alpha/')) {
          return { emitPageErrors: ['ReferenceError: keywordCodes is not defined'] };
        }
        return null;
      },
      snapshotFor(url) {
        return {
          boxes: [{ tag: 'div', x: 10, y: 20, w: 100, h: 40 }],
          nonWhiteSampleRatio: 0.7,
          textSample: url.includes('/gamma/') ? 'gamma ready' : '',
        };
      },
    });
    let fetchCalled = false;
    const report = await runSweep(
      { baseUrl: 'https://x.test/', gamesJsonPath, outDir, settleMs: 0, maxGames: 3 },
      {
        browserFactory: fake.factory,
        fetchJson: async () => {
          fetchCalled = true;
          throw new Error('fetch must not be called when gamesJsonPath is provided');
        },
        computeImageDiff: () => ({ diffRatio: 0.001, diffPixels: 10, diffBuffer: null, inkMassLike: 0.02 }),
        sleep: async () => {},
      },
    );
    assert.equal(fetchCalled, false);
    assert.equal(report.totalGames, 3);
    assert.equal(report.comparedCount, 2);
    assert.equal(report.failedCount, 1);
    assert.equal(report.passCount, 1);
    assert.equal(report.pass, false);

    const [alpha, beta, gamma] = report.games;
    assert.equal(alpha.id, 'alpha');
    assert.equal(alpha.ok, true);
    assert.equal(alpha.auditPageErrors, 1);
    assert.equal(alpha.originalPageErrors, 0);
    assert.ok(Math.abs(alpha.auditBlankRatio - 0.3) < 1e-12);
    assert.equal(alpha.diffRatio, 0.001);
    assert.equal(alpha.maxBoxDeltaPx, 0);
    assert.ok(alpha.pass === false && alpha.passReasons.some((r) => r.includes('auditPageErrors=1')),
      'pageErrors alone (no blank, no box delta, low diffRatio) must fail pass');

    assert.equal(beta.id, 'beta');
    assert.equal(beta.ok, false);
    assert.equal(beta.pass, false);
    assert.match(beta.error, /ERR_CONNECTION_REFUSED beta/);
    assert.equal(beta.code, 'ERR_CONNECTION_REFUSED');
    assert.equal(beta.diffRatio, null);

    assert.equal(gamma.id, 'gamma');
    assert.equal(gamma.ok, true);

    const reloaded = JSON.parse(fs.readFileSync(path.join(outDir, 'sweep-report.json'), 'utf8'));
    assert.equal(reloaded.games.find((g) => g.id === 'beta').pass, false);
    assert.equal(fake.state.browserClosed, true);
  } finally {
    cleanupDir(tempRoot);
  }
});

test('mutation negative: corrupting audit boxes by 10px yields maxAbsDeltaPx=10 and flips pass=false under threshold, while default reference still keeps windowValid=false', async () => {
  const cleanOrig = [{ tag: 'div', x: 10, y: 10, w: 50, h: 50 }];
  const cleanAudit = [{ tag: 'div', x: 10, y: 10, w: 50, h: 50 }];
  const mutatedAudit = [{ tag: 'div', x: 20, y: 10, w: 50, h: 50 }];

  const cleanDelta = compareBoxLists(cleanOrig, cleanAudit);
  const dirtyDelta = compareBoxLists(cleanOrig, mutatedAudit);
  assert.equal(cleanDelta.maxAbsDeltaPx, 0);
  assert.equal(dirtyDelta.maxAbsDeltaPx, 10);
  assert.equal(dirtyDelta.maxDx, 10);

  const baseEntry = {
    id: 'mutant',
    ok: true,
    diffRatio: 0,
    inkLikeDiffRatio: 0,
    originalPageErrors: 0,
    auditPageErrors: 0,
    originalBlankRatio: 0.5,
    auditBlankRatio: 0.5,
  };
  const cleanSummary = summarizeSweepResults([{ ...baseEntry, maxBoxDeltaPx: cleanDelta.maxAbsDeltaPx }]);
  const dirtySummary = summarizeSweepResults([{ ...baseEntry, maxBoxDeltaPx: dirtyDelta.maxAbsDeltaPx }]);
  assert.equal(cleanSummary.games[0].pass, true);
  assert.equal(dirtySummary.games[0].pass, false, '10px box shift must fail default 0.5px threshold');
  assert.equal(dirtySummary.passCount, 0);
  assert.equal(dirtySummary.windowValid, false);

  const looseSummary = summarizeSweepResults([{ ...baseEntry, maxBoxDeltaPx: dirtyDelta.maxAbsDeltaPx }], {
    thresholds: { maxBoxDeltaPx: 10 },
  });
  assert.equal(looseSummary.games[0].pass, true);
  assert.equal(looseSummary.windowValid, false);

  const outDir = makeTempDir('mutant-e2e');
  try {
    const fake = makeFakeBrowser({
      snapshotFor(url) {
        const shifted = url.includes('/audit/') ? 10 : 0;
        return {
          boxes: [{ tag: 'canvas', x: 10 + shifted, y: 10, w: 100, h: 100 }],
          nonWhiteSampleRatio: 0.8,
          textSample: '',
        };
      },
    });
    const report = await runSweep(
      { baseUrl: 'https://m.test/', outDir, settleMs: 0, onlyIds: ['alpha'], thresholds: { maxBoxDeltaPx: 0.5 } },
      {
        browserFactory: fake.factory,
        fetchJson: async () => makeGamesFixture(),
        computeImageDiff: () => ({ diffRatio: 0.0001, diffPixels: 1, diffBuffer: null, inkMassLike: 0.0001 }),
        sleep: async () => {},
      },
    );
    assert.equal(report.games[0].maxBoxDeltaPx, 10);
    assert.equal(report.games[0].ok, true);
    assert.equal(report.games[0].pass, false, 'sweep must not record pass:true when measured box delta exceeds threshold');
    assert.equal(report.passCount, 0);
    assert.equal(report.windowValid, false);
  } finally {
    cleanupDir(outDir);
  }
});

test('runSweep writes diff PNG buffer when computeImageDiff provides one and honors onlyIds + maxGames', async () => {
  const outDir = makeTempDir('diffpng');
  const pngBytes = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3]);
  try {
    const fake = makeFakeBrowser();
    const report = await runSweep(
      { baseUrl: 'https://d.test/', outDir, settleMs: 0, onlyIds: ['beta', 'gamma'], maxGames: 1 },
      {
        browserFactory: fake.factory,
        fetchJson: async () => makeGamesFixture(),
        computeImageDiff: () => ({ diffRatio: 0.3, diffPixels: 30, diffBuffer: pngBytes, inkMassLike: 0.2 }),
        sleep: async () => {},
      },
    );
    assert.deepEqual(report.games.map((g) => g.id), ['beta']);
    assert.equal(report.games[0].pass, false);
    assert.equal(report.games[0].passCount, undefined);
    assert.equal(report.passCount, 0);
    assert.equal(report.games[0].diffPng, 'diffs/beta.png');
    const written = fs.readFileSync(path.join(outDir, 'diffs', 'beta.png'));
    assert.ok(written.equals(Buffer.from(pngBytes)));
  } finally {
    cleanupDir(outDir);
  }
});


test('P1-1/P1-2: pageErrors-only, null metrics, and box count mismatch all fail closed with explicit passReasons', () => {
  const base = {
    id: 'g',
    ok: true,
    diffRatio: 0.0005,
    inkLikeDiffRatio: 0.005,
    maxBoxDeltaPx: 0.1,
    boxCountDelta: 0,
    matchedCount: 2,
    originalPageErrors: 0,
    auditPageErrors: 0,
    originalBlankRatio: 0.4,
    auditBlankRatio: 0.4,
  };

  const clean = summarizeSweepResults([base]);
  assert.equal(clean.pass, true);
  assert.equal(clean.passCount, 1);
  assert.equal(clean.windowValid, false);

  const auditErrOnly = summarizeSweepResults([{ ...base, auditPageErrors: 1 }]);
  assert.equal(auditErrOnly.games[0].pass, false);
  assert.equal(auditErrOnly.passCount, 0);
  assert.equal(auditErrOnly.pass, false);
  assert.ok(auditErrOnly.games[0].passReasons.some((r) => r.includes('auditPageErrors=1')));

  const origErrOnly = summarizeSweepResults([{ ...base, originalPageErrors: 2 }]);
  assert.equal(origErrOnly.games[0].pass, false);
  assert.equal(origErrOnly.passCount, 0);
  assert.equal(origErrOnly.pass, false);
  assert.ok(origErrOnly.games[0].passReasons.some((r) => r.includes('originalPageErrors=2')));

  const nullInk = summarizeSweepResults([{ ...base, inkLikeDiffRatio: null }]);
  assert.equal(nullInk.games[0].pass, false);
  assert.equal(nullInk.pass, false);
  assert.ok(nullInk.games[0].passReasons.some((r) => r.includes('unmeasured-inkLikeDiffRatio')));

  const nullBox = summarizeSweepResults([{ ...base, maxBoxDeltaPx: null, matchedCount: 0, boxCountDelta: -1 }]);
  assert.equal(nullBox.games[0].pass, false);
  assert.equal(nullBox.pass, false);
  assert.ok(nullBox.games[0].passReasons.some((r) => r.includes('unmeasured-maxBoxDeltaPx')));
  assert.ok(nullBox.games[0].passReasons.some((r) => r.includes('box-count-mismatch')));

  const countMismatch = summarizeSweepResults([{ ...base, maxBoxDeltaPx: 0, boxCountDelta: -1, countDelta: -1, matchedCount: 1 }]);
  assert.equal(countMismatch.games[0].pass, false);
  assert.equal(countMismatch.pass, false);
  assert.ok(countMismatch.games[0].passReasons.some((r) => r.includes('box-count-mismatch')));

  const directEval = evaluatePassFields({ ...base, auditPageErrors: 1 }, { maxBoxDeltaPx: 0.5 });
  assert.equal(directEval.pass, false);
  assert.ok(directEval.passReasons.some((r) => r.includes('auditPageErrors=1')));

  const skippedEval = evaluatePassFields({ id: 's', skipped: 'no-auditUrl', ok: false }, undefined);
  assert.equal(skippedEval.pass, null);
});

test('P1-2 end-to-end DI: disappearing box with tiny pixel diff and identical boxCountDelta delta=0 cannot pass when countDelta != 0', async () => {
  const outDir = makeTempDir('boxcount');
  try {
    const fake = makeFakeBrowser({
      snapshotFor(url) {
        if (url.includes('/audit/')) {
          return { boxes: [{ tag: 'div', x: 0, y: 0, w: 10, h: 10 }], nonWhiteSampleRatio: 0.5, textSample: 'same' };
        }
        return {
          boxes: [
            { tag: 'div', x: 0, y: 0, w: 10, h: 10 },
            { tag: 'div', x: 500, y: 500, w: 10, h: 10 },
          ],
          nonWhiteSampleRatio: 0.5,
          textSample: 'same',
        };
      },
    });
    const report = await runSweep(
      { baseUrl: 'https://b.test', outDir, settleMs: 0, onlyIds: ['alpha'] },
      {
        browserFactory: fake.factory,
        fetchJson: async () => makeGamesFixture(),
        computeImageDiff: () => ({ diffRatio: 0.0002, diffPixels: 2, diffBuffer: null, inkMassLike: 0.0005 }),
        sleep: async () => {},
      },
    );
    const g = report.games[0];
    assert.equal(g.ok, true);
    assert.equal(g.maxBoxDeltaPx, 0);
    assert.equal(g.boxCountDelta, -1);
    assert.equal(g.pass, false);
    assert.equal(report.passCount, 0);
    assert.equal(report.pass, false);
    assert.ok(g.passReasons.some((r) => r.includes('box-count-mismatch')));
    assert.ok(g.notes.some((n) => n.includes('countDelta')));
  } finally {
    cleanupDir(outDir);
  }
});

test('P1-3: buildGameTargets and runSweep fail closed on invalid baseUrl and empty targets without launching Chrome', async () => {
  assert.throws(() => buildGameTargets([], { baseUrl: 'not a url' }), /invalid baseUrl/);
  assert.throws(() => buildGameTargets({ games: [] }, { baseUrl: 'https://ok.test/' }), /no game targets resolved/);
  assert.throws(() => buildGameTargets(makeGamesFixture(), { baseUrl: 'https://ok.test/', onlyIds: ['does-not-exist'] }), /no game targets resolved/);
  assert.throws(() => buildGameTargets(makeGamesFixture(), { baseUrl: 'https://ok.test/', maxGames: 0 }), /no game targets resolved/);
  assert.deepEqual(buildGameTargets([], { baseUrl: 'https://ok.test/', allowEmpty: true }), []);

  let browserFactoryCalls = 0;
  let fetchCalls = 0;
  const fakeFactory = () => {
    browserFactoryCalls += 1;
    throw new Error('browser must never launch on invalid input');
  };
  const fakeFetch = async () => {
    fetchCalls += 1;
    return { games: [] };
  };

  await assert.rejects(
    runSweep({ baseUrl: 'not a url', outDir: path.join(os.tmpdir(), 'sweep-invalid-never-written') }, { browserFactory: fakeFactory, fetchJson: fakeFetch }),
    /invalid baseUrl/,
  );
  assert.equal(browserFactoryCalls, 0);
  assert.equal(fetchCalls, 0, 'baseUrl must be validated before fetching games.json');

  await assert.rejects(
    runSweep({ baseUrl: 'https://ok.test/', outDir: makeTempDir('empty-then-clean'), maxGames: 0 }, { browserFactory: fakeFactory, fetchJson: fakeFetch }),
    /no game targets resolved|empty/,
  );
  assert.equal(browserFactoryCalls, 0);

  await assert.rejects(
    runSweep({ baseUrl: 'https://ok.test/', onlyIds: ['nope'], outDir: makeTempDir('only-empty') }, { browserFactory: fakeFactory, fetchJson: async () => makeGamesFixture() }),
    /no game targets resolved|empty/,
  );
  assert.equal(browserFactoryCalls, 0);

  const skippedOnlyOut = makeTempDir('skipped-only');
  try {
    const noAuditGames = { games: [{ id: 'only-no-audit', title: 'X', url: 'games/x/index.html' }] };
    const report = await runSweep(
      { baseUrl: 'https://ok.test', outDir: skippedOnlyOut },
      { fetchJson: async () => noAuditGames },
    );
    assert.equal(report.comparedCount, 0);
    assert.equal(report.skippedCount, 1);
    assert.equal(report.pass, false);
    assert.equal(report.windowValid, false);
    assert.equal(report.games[0].skipped, 'no-auditUrl');
  } finally {
    cleanupDir(skippedOnlyOut);
  }
});

test('P2-2: baseUrl without trailing slash resolves relative game URLs under the base directory', () => {
  const targets = buildGameTargets(
    { games: [{ id: 'alpha', title: 'Alpha', url: 'games/alpha/index.html', auditUrl: 'audit/alpha/index.html' }] },
    { baseUrl: 'https://host.test/lowpoly-game' },
  );
  assert.equal(targets[0].originalUrl, 'https://host.test/lowpoly-game/games/alpha/index.html');
  assert.equal(targets[0].auditUrl, 'https://host.test/lowpoly-game/audit/alpha/index.html');
});

test('P2-3: compareBoxLists drops non-finite or non-numeric coordinates/sizes instead of coercing to 0', () => {
  const good = { tag: 'div', x: 10, y: 20, w: 30, h: 40 };
  const orig = [
    good,
    { tag: 'div', x: 'abc', y: 20, w: 30, h: 40 },
    { tag: 'div', x: 10, y: NaN, w: 30, h: 40 },
    { tag: 'div', x: 10, y: Infinity, w: 30, h: 40 },
    { tag: 'div', x: 10, y: 20, w: NaN, h: 40 },
    { tag: 'div', x: 10, y: 20, w: 30, h: undefined },
    { tag: 'div', x: 10, y: 20, w: 30, h: 'xyz' },
    { tag: 'div', x: null, y: 20, w: 30, h: 40 },
  ];
  const delta = compareBoxLists(orig, [good]);
  assert.equal(delta.originalCount, 1);
  assert.equal(delta.auditCount, 1);
  assert.equal(delta.matchedCount, 1);
  assert.equal(delta.maxAbsDeltaPx, 0);
  assert.equal(delta.countDelta, 0);

  const onlyBad = compareBoxLists([{ tag: 'div', x: 10, y: 20, w: 'abc', h: 40 }], [good]);
  assert.equal(onlyBad.originalCount, 0);
  assert.equal(onlyBad.matchedCount, 0);
  assert.equal(onlyBad.maxAbsDeltaPx, null);
});

test('P2-1: classifyBlankSamples (pure helper) and in-page sampler logic reject white/near-white bg and bare empty canvas/svg', () => {
  const whitePoints = [
    { bgColor: 'rgb(255, 255, 255)', text: '', tag: 'div' },
    { bgColor: 'rgb(248, 249, 250)', text: '', tag: 'div' },
    { bgColor: 'rgba(0, 0, 0, 0)', text: '', tag: 'canvas' },
    { bgColor: 'rgba(255, 255, 255, 1)', text: '', tag: 'svg' },
    { bgColor: 'transparent', text: '   ', tag: 'div' },
    { bgColor: 'rgba(0, 0, 0, 0.01)', text: '', tag: 'div' },
  ];
  const whiteResult = classifyBlankSamples(whitePoints);
  assert.equal(whiteResult.nonWhite, 0);
  assert.equal(whiteResult.nonWhiteSampleRatio, 0);
  assert.equal(whiteResult.blankRatio, 1);

  const mixed = classifyBlankSamples([
    { bgColor: 'rgb(255, 255, 255)', text: 'Score: 10', tag: 'div' },
    { bgColor: 'rgb(40, 44, 52)', text: '', tag: 'div' },
    { bgColor: 'rgb(255, 255, 255)', text: '', tag: 'div', hasBorder: true },
    { bgColor: 'transparent', text: '', tag: 'div', hasImage: true },
  ]);
  assert.equal(mixed.nonWhite, 4);
  assert.equal(mixed.blankRatio, 0);
  assert.equal(classifyBlankSamples([]).blankRatio, null);

  // Execute the REAL self-contained collectPageSnapshot source with a minimal
  // fake DOM to verify white container + blank canvas + text/button nodes.
  const srcPath = MODULE_FILE;
  const src = fs.readFileSync(srcPath, 'utf8');
  const startIdx = src.indexOf('function collectPageSnapshot(maxBoxes) {');
  const endIdx = src.indexOf('async function closeQuietly(', startIdx);
  assert.ok(startIdx > 0 && endIdx > startIdx);
  const fnSource = src.slice(startIdx, endIdx);
  const collectPageSnapshot = new Function(`${fnSource}; return collectPageSnapshot;`)();

  const makeEl = (tag, bg, text, parent, borderColor = 'rgb(0, 0, 0)', borderWidth = '0px') => ({
    tagName: tag.toUpperCase(),
    nodeType: 1,
    parentElement: parent || null,
    innerText: text || '',
    textContent: text || '',
    styleObj: {
      display: 'block',
      visibility: 'visible',
      opacity: '1',
      backgroundColor: bg || 'rgba(0, 0, 0, 0)',
      backgroundImage: 'none',
      borderTopWidth: borderWidth,
      borderTopStyle: borderWidth === '0px' ? 'none' : 'solid',
      borderTopColor: borderColor,
    },
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 1200, height: 800, right: 1200, bottom: 800 }),
  });

  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  try {
    const body = makeEl('body', 'rgb(255, 255, 255)', '');
    const whiteDiv = makeEl('div', 'rgb(248, 249, 250)', '', body);
    const emptyCanvas = makeEl('canvas', 'rgba(0, 0, 0, 0)', '', body);
    globalThis.window = {
      innerWidth: 1200,
      innerHeight: 800,
      getComputedStyle: (el) => el.styleObj,
    };
    globalThis.document = {
      body,
      documentElement: makeEl('html', 'rgb(255, 255, 255)', ''),
      querySelectorAll: () => [whiteDiv, emptyCanvas],
      elementFromPoint: (x, y) => (x < 400 && y < 200 ? whiteDiv : (x >= 800 ? emptyCanvas : body)),
    };
    const blankSnap = collectPageSnapshot(200);
    assert.equal(blankSnap.nonWhiteSampleRatio, 0, 'white container + blank canvas must yield nonWhiteSampleRatio 0');
    assert.ok(blankSnap.boxes.length >= 2);

    const btn = makeEl('button', 'rgb(220, 60, 60)', 'Play', body);
    globalThis.document.elementFromPoint = (x, y) => (x < 400 && y < 200 ? btn : whiteDiv);
    const nonBlankSnap = collectPageSnapshot(200);
    assert.ok(nonBlankSnap.nonWhiteSampleRatio > 0, 'red button with text must yield nonWhiteSampleRatio > 0');
  } finally {
    if (prevDoc === undefined) delete globalThis.document;
    else globalThis.document = prevDoc;
    if (prevWin === undefined) delete globalThis.window;
    else globalThis.window = prevWin;
  }
});

test('mainCli exit codes: --help exits 0, invalid args/empty targets exit 2, --fail-on-diff exits 1 on skipped-only or diffs and 0 on clean non-DI measurement', async () => {
  const prevExitCode = process.exitCode;
  const prevWriteOut = process.stdout.write;
  const prevWriteErr = process.stderr.write;
  const outChunks = [];
  const errChunks = [];
  process.stdout.write = (s) => { outChunks.push(String(s)); return true; };
  process.stderr.write = (s) => { errChunks.push(String(s)); return true; };
  const realFetch = globalThis.fetch;
  const tempRoot = makeTempDir('cli-exit');
  try {
    await mainCli(['--help']);
    assert.equal(process.exitCode ?? 0, 0);
    process.exitCode = undefined;

    await mainCli(['--unknown-flag']);
    assert.equal(process.exitCode, 2);
    process.exitCode = undefined;

    const emptyGamesPath = path.join(tempRoot, 'empty.json');
    fs.writeFileSync(emptyGamesPath, '{"games":[]}', 'utf8');
    await mainCli(['--games-json', emptyGamesPath, '--out', path.join(tempRoot, 'never'), '--only', 'nope', '--base', 'not a url']);
    assert.equal(process.exitCode, 2, 'invalid baseUrl CLI run must exit 2 (and never launch browser)');
    process.exitCode = undefined;

    await mainCli(['--games-json', emptyGamesPath, '--base', 'https://ok.test/', '--out', path.join(tempRoot, 'empty-out')]);
    assert.equal(process.exitCode, 2, 'empty targets CLI run must exit 2 (and never launch browser)');
    process.exitCode = undefined;

    const skippedPath = path.join(tempRoot, 'skipped.json');
    fs.writeFileSync(skippedPath, JSON.stringify({ games: [{ id: 's1', title: 'S1', url: 'games/s1/index.html' }] }), 'utf8');
    globalThis.fetch = async () => { throw new Error('network must not be used with --games-json'); };

    await mainCli(['--games-json', skippedPath, '--base', 'https://ok.test', '--out', path.join(tempRoot, 'skip-default')]);
    assert.equal(process.exitCode ?? 0, 0, 'skipped-only without --fail-on-diff still exits 0 after completed measurement sweep');
    process.exitCode = undefined;

    await mainCli(['--games-json', skippedPath, '--base', 'https://ok.test', '--out', path.join(tempRoot, 'skip-gate'), '--fail-on-diff']);
    assert.equal(process.exitCode, 1, 'skipped-only with --fail-on-diff must exit 1');
    process.exitCode = undefined;

  } finally {
    globalThis.fetch = realFetch;
    process.stdout.write = prevWriteOut;
    process.stderr.write = prevWriteErr;
    process.exitCode = prevExitCode || undefined;
    cleanupDir(tempRoot);
  }
});

test('non-DI default image diff path works with real PNG buffers and yields summary pass:true when identical (windowValid still false)', async () => {
  const outDir = makeTempDir('real-diff');
  try {
    const { encodePng } = await import('../../tools/air-gate/png-diff.mjs');
    const width = 16;
    const height = 16;
    const data = new Uint8Array(width * height * 4);
    for (let i = 0; i < width * height; i += 1) {
      const nonWhite = i % 3 === 0;
      data[i * 4] = nonWhite ? 60 : 255;
      data[i * 4 + 1] = nonWhite ? 80 : 255;
      data[i * 4 + 2] = nonWhite ? 120 : 255;
      data[i * 4 + 3] = 255;
    }
    const png = encodePng({ width, height, data });
    const fake = makeFakeBrowser();
    fake.factory(); // no-op check of factory shape
    const browserObj = {
      async newContext() {
        let url = '';
        return {
          async newPage() {
            return {
              on() {},
              async setViewportSize() {},
              async goto(u) { url = u; },
              async evaluate() {
                return {
                  boxes: [{ tag: 'div', x: 0, y: 0, w: 10, h: 10 }],
                  nonWhiteSampleRatio: 0.33,
                  textSample: 'ok',
                };
              },
              async screenshot() { void url; return png; },
              async close() {},
            };
          },
          async close() {},
        };
      },
      async close() {},
    };
    const report = await runSweep(
      { baseUrl: 'https://clean.test', outDir, settleMs: 0, onlyIds: ['alpha'] },
      { browserFactory: async () => browserObj, fetchJson: async () => makeGamesFixture() },
    );
    assert.equal(report.games[0].ok, true);
    assert.equal(report.games[0].diffRatio, 0);
    assert.equal(report.games[0].inkLikeDiffRatio, 0);
    assert.equal(report.games[0].pass, true);
    assert.equal(report.pass, true);
    assert.equal(report.windowValid, false);
    assert.equal(fs.existsSync(path.join(outDir, 'diffs', 'alpha.png')), true);
  } finally {
    cleanupDir(outDir);
  }
});
