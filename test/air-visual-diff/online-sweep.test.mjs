import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import * as sweep from '../../tools/air-visual-diff/online-sweep.mjs';

const BASE_SHA = '9a13f2dc8c5ef134ff2f798d10a7a800abb351c1';
const { buildGameTargets, compareBoxLists, summarizeSweepResults, runSweep } = sweep;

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
    'compareBoxLists',
    'runSweep',
    'summarizeSweepResults',
  ]);
  assert.equal(buildGameTargets.length, 2);
  assert.equal(compareBoxLists.length, 2);
  assert.equal(summarizeSweepResults.length, 1);
  assert.equal(runSweep.length, 2);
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
    { id: 'g1', ok: true, diffRatio: 0.001, inkLikeDiffRatio: 0.01, maxBoxDeltaPx: 0.2, originalPageErrors: 0, auditPageErrors: 0, originalBlankRatio: 0.3, auditBlankRatio: 0.3, notes: [] },
    { id: 'g2', ok: true, diffRatio: 0.4, inkLikeDiffRatio: 0.2, maxBoxDeltaPx: 8, originalPageErrors: 1, auditPageErrors: 2, originalBlankRatio: 0.3, auditBlankRatio: 0.99, notes: ['diff'] },
    { id: 'g3', ok: false, error: 'boom', notes: [] },
    { id: 'g4', ok: false, skipped: 'no-auditUrl', notes: [] },
  ]);
  assert.equal(summary.windowValid, false);
  assert.equal(summary.evidenceLayer, 'reference-sweep-nonexclusive');
  assert.equal(summary.totalGames, 4);
  assert.equal(summary.comparedCount, 2);
  assert.equal(summary.failedCount, 1);
  assert.equal(summary.passCount, 1);
  assert.deepEqual(summary.games.map((g) => g.pass), [true, false, false, null]);
  assert.equal(summary.games[0].notes.length, 0);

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
        const lowInkAlphaAudit = url.includes('/alpha/') && url.includes('/audit/');
        return {
          boxes: [{ tag: 'div', x: 10, y: 20, w: 100, h: 40 }],
          nonWhiteSampleRatio: lowInkAlphaAudit ? 0.002 : 0.7,
          textSample: '',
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
        computeImageDiff: () => ({ diffRatio: 0.01, diffPixels: 10, diffBuffer: null, inkMassLike: 0.02 }),
        sleep: async () => {},
      },
    );
    assert.equal(fetchCalled, false);
    assert.equal(report.totalGames, 3);
    assert.equal(report.comparedCount, 2);
    assert.equal(report.failedCount, 1);
    assert.equal(report.passCount, 1);

    const [alpha, beta, gamma] = report.games;
    assert.equal(alpha.id, 'alpha');
    assert.equal(alpha.ok, true);
    assert.equal(alpha.auditPageErrors, 1);
    assert.ok(Math.abs(alpha.auditBlankRatio - 0.998) < 1e-12);
    assert.ok(alpha.pass === false && alpha.passReasons.some((r) => r.includes('blank')));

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
