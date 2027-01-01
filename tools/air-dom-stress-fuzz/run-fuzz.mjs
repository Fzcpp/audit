/**
 * DOMP0FUZZ differential runner: builds the fixture once with build-game-adapter.mjs, serves
 * original + audit arms over local HTTP, drives both arms in ONE headless Chrome (sequential,
 * one slot), compares snapshots with compareSnapshots, and shrinks failing sequences.
 *
 * CLI: node tools/air-dom-stress-fuzz/run-fuzz.mjs --seeds 1,2,3 --steps 120 --batch 15 --out <dir>
 *       [--shrink-max-evals 12] [--max-ms 210000] [--chrome <path>] [--skip-shrink]
 * Writes only under --out (refuses missing --out or any `reports` path segment, exit 2).
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildGameAdapter, deriveTtfFamilyName } from '../browser-adapter/build-game-adapter.mjs';
import { generateSequence } from './sequence-gen.mjs';
import { compareSnapshots, isForbiddenOutPath } from './compare.mjs';
import { startFuzzServer, openFuzzBrowser, selfCheckUrls, sleep } from './harness.mjs';

const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url));
const AUDIT_ROOT = path.resolve(MODULE_DIR, '..', '..');
const FIXTURE_DIR = path.join(MODULE_DIR, 'fixture');
const FIXTURE_ID = 'fuzzsite';
const DEFAULT_CHROME = 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const DEFAULT_FONT = 'C:/Windows/Fonts/Deng.ttf';

export class UsageError extends Error {
  constructor(message) { super(message); this.name = 'UsageError'; this.exitCode = 2; }
}

export function parseFuzzArgs(argv = process.argv.slice(2)) {
  const opts = {
    seeds: [1, 2, 3],
    steps: 120,
    batch: 15,
    out: null,
    shrinkMaxEvals: 12,
    maxMs: 210000,
    chrome: null,
    font: null,
    skipShrink: false,
  };
  const next = (i, flag) => {
    if (i + 1 >= argv.length) throw new UsageError(`${flag} requires a value`);
    return argv[i + 1];
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--seeds') {
      const raw = next(i, arg); i += 1;
      opts.seeds = raw.split(',').map((s) => Number(s.trim())).filter((n) => Number.isInteger(n));
      if (opts.seeds.length === 0) throw new UsageError('--seeds must list integers');
    } else if (arg === '--steps') {
      opts.steps = Number(next(i, arg)); i += 1;
      if (!Number.isInteger(opts.steps) || opts.steps < 1) throw new UsageError('--steps must be a positive integer');
    } else if (arg === '--batch') {
      opts.batch = Number(next(i, arg)); i += 1;
      if (!Number.isInteger(opts.batch) || opts.batch < 1) throw new UsageError('--batch must be a positive integer');
    } else if (arg === '--out') {
      opts.out = next(i, arg); i += 1;
    } else if (arg === '--shrink-max-evals') {
      opts.shrinkMaxEvals = Number(next(i, arg)); i += 1;
      if (!Number.isInteger(opts.shrinkMaxEvals) || opts.shrinkMaxEvals < 0) throw new UsageError('--shrink-max-evals must be a non-negative integer');
    } else if (arg === '--max-ms') {
      opts.maxMs = Number(next(i, arg)); i += 1;
      if (!Number.isFinite(opts.maxMs) || opts.maxMs <= 0) throw new UsageError('--max-ms must be positive');
    } else if (arg === '--chrome') {
      opts.chrome = next(i, arg); i += 1;
    } else if (arg === '--font') {
      opts.font = next(i, arg); i += 1;
    } else if (arg === '--skip-shrink') {
      opts.skipShrink = true;
    } else if (arg === '--help' || arg === '-h') {
      opts.help = true;
    } else {
      throw new UsageError(`unknown argument: ${arg}`);
    }
  }
  if (opts.help) return opts;
  if (!opts.out || String(opts.out).trim() === '') throw new UsageError('--out <dir> is required (no default output directory)');
  if (isForbiddenOutPath(opts.out)) throw new UsageError(`--out refused: path targets a reports directory (${opts.out})`);
  opts.out = path.resolve(opts.out);
  return opts;
}

function writeJson(fileAbs, obj) {
  fs.mkdirSync(path.dirname(fileAbs), { recursive: true });
  fs.writeFileSync(fileAbs, `${JSON.stringify(obj, null, 2)}\n`, 'utf8');
}

function prepareGamesRoot(buildDir) {
  const gamesRoot = path.join(buildDir, 'gamesroot');
  const siteDir = path.join(gamesRoot, FIXTURE_ID, 'site');
  fs.rmSync(gamesRoot, { recursive: true, force: true });
  fs.mkdirSync(siteDir, { recursive: true });
  for (const f of ['index.html', 'app.js', 'styles.css']) {
    fs.copyFileSync(path.join(FIXTURE_DIR, f), path.join(siteDir, f));
  }
  fs.copyFileSync(path.join(FIXTURE_DIR, 'lowpoly.json'), path.join(gamesRoot, FIXTURE_ID, 'lowpoly.json'));
  return gamesRoot;
}

async function waitForReady(page, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < deadline) {
    let state = null;
    try {
      state = await page.evalExpr(`(function () {
        var a = window.__auditAdapter || null;
        return {
          hasTarget: !!window.__domFuzzTarget && typeof window.__domFuzzTarget.__fuzzPing === 'function',
          adapterReady: a ? a.ready === true : null,
          adapterError: a && a.error ? (a.error.message || String(a.error)) : null,
          title: document.title,
        };
      })()`);
    } catch { state = null; }
    last = state;
    if (state && state.hasTarget) return { ok: true, state };
    if (state && state.adapterError) return { ok: false, reason: `adapter error: ${state.adapterError}`, state };
    await sleep(120);
  }
  return { ok: false, reason: `timeout waiting for fixture target (${JSON.stringify(last)})`, state: last };
}

async function runArmOnPage(page, url, stepsJson, batchSize) {
  await page.navigate(url);
  const ready = await waitForReady(page, 40000);
  if (!ready.ok) return { ok: false, reason: ready.reason, ready: ready.state };
  const objectId = await page.getTargetObjectId();
  if (!objectId) return { ok: false, reason: 'no target object after ready' };
  await page.callOnTarget(objectId, 'function () { this.__fuzzReset(); return true; }');
  await page.callOnTarget(objectId, 'function (j) { return this.__fuzzLoadSteps(j); }', [stepsJson]);
  const outStr = await page.callOnTarget(
    objectId,
    'function (b) { return JSON.stringify(this.__fuzzRunBatches(b)); }',
    [batchSize],
  );
  if (typeof outStr !== 'string') return { ok: false, reason: 'runBatches returned non-string' };
  const result = JSON.parse(outStr);
  let ping = null;
  try { ping = await page.callOnTarget(objectId, 'function () { return this.__fuzzPing(); }'); } catch { /* ignore */ }
  return { ok: true, result, ping };
}

/** Reset+load+run a subsequence on the ALREADY-loaded arm page (no navigation). */
async function replayOnLoadedArm(page, objectId, stepsJson, batchSize) {
  if (!objectId) return { ok: false, reason: 'no target object on replay' };
  await page.callOnTarget(objectId, 'function () { this.__fuzzReset(); return true; }');
  await page.callOnTarget(objectId, 'function (j) { return this.__fuzzLoadSteps(j); }', [stepsJson]);
  const outStr = await page.callOnTarget(
    objectId,
    'function (b) { return JSON.stringify(this.__fuzzRunBatches(b)); }',
    [batchSize],
  );
  return { ok: true, result: JSON.parse(outStr) };
}

function stableEqual(a, b) {
  return JSON.stringify(a) === JSON.stringify(b);
}

/** Signature of a mismatch that ignores the batch/checkpoint index (stable across replays). */
function mismatchSignature(m) {
  if (!m || typeof m !== 'object') return '';
  return [m.type, m.id, m.component, m.key, m.field, m.reason].filter((x) => x !== undefined && x !== null).join('|');
}

function compareDigest(cmp) {
  return {
    ok: cmp.ok,
    mismatchTotal: cmp.mismatchTotal,
    unmeasuredTotal: cmp.unmeasuredTotal,
    executionErrorsTotal: cmp.executionErrorsTotal,
    byType: cmp.byType,
    missingInOrig: cmp.missingInOrig,
    missingInAudit: cmp.missingInAudit,
    maxBoxDeltaPx: cmp.maxBoxDeltaPx,
    firstMismatch: cmp.firstMismatch,
    mismatchesSample: cmp.mismatchesSample.slice(0, 30),
    unmeasured: cmp.unmeasured.slice(0, 10),
    executionErrors: cmp.executionErrors.slice(0, 10),
  };
}

export async function runFuzz(opts, deps = {}) {
  const log = deps.log || ((msg) => { if (!process.env.M828_QUIET) console.log(msg); });
  const t0 = Date.now();
  const outDir = opts.out;
  fs.mkdirSync(outDir, { recursive: true });
  const buildDir = path.join(outDir, 'adapter-build');
  fs.rmSync(buildDir, { recursive: true, force: true });
  fs.mkdirSync(buildDir, { recursive: true });

  const chromePath = opts.chrome || process.env.CHROME || DEFAULT_CHROME;
  const fontPath = opts.font || DEFAULT_FONT;
  const summary = {
    schema: 'air-dom-stress-fuzz/summary/1',
    windowValid: false,
    windowValidReasons: ['development-slot-window-no-chrome-lock'],
    startedAt: new Date().toISOString(),
    config: { seeds: opts.seeds, steps: opts.steps, batch: opts.batch, boxTolerancePx: 0.5 },
    build: null,
    selfCheck: null,
    seeds: [],
    failures: 0,
    summedMismatchTotal: 0,
    summedUnmeasuredTotal: 0,
    summedExecutionErrorsTotal: 0,
    maxBoxDeltaPx: null,
    aborted: null,
  };

  let server = null;
  let browser = null;
  try {
    const gamesRoot = prepareGamesRoot(buildDir);
    const tBuild = Date.now();
    const built = buildGameAdapter({
      gameId: FIXTURE_ID,
      gamesRoot,
      engineRoot: AUDIT_ROOT,
      outRoot: buildDir,
      entryArg: 'index.html',
      fontPath,
      fontAssetFamily: deriveTtfFamilyName(fontPath),
    });
    summary.build = {
      ms: Date.now() - tBuild,
      gameId: FIXTURE_ID,
      out: path.relative(outDir, built.outAbs).split(path.sep).join('/'),
      prebakeRuleCount: built.prebake.ruleCount,
      prebakeDiagnostics: built.prebakeDiagnostics.length,
      copiedFiles: built.copiedFiles,
    };
    log(`[build] ${summary.build.ms}ms rules=${built.prebake.ruleCount}`);

    server = await startFuzzServer({ origDir: FIXTURE_DIR, auditRootDir: buildDir });
    const selfCheck = await selfCheckUrls(server.url, FIXTURE_ID);
    summary.selfCheck = selfCheck;
    if (!selfCheck.ok) {
      summary.aborted = 'self-check failed';
      writeJson(path.join(outDir, 'summary.json'), summary);
      return { exitCode: 1, summary };
    }
    log(`[server] ${server.url} self-check ok (${selfCheck.results.length} urls)`);

    browser = await openFuzzBrowser({ chromePath, log });
    summary.chromeUserAgent = browser.chromeVersion || null;
    log(`[chrome] up pid=${browser.getPid()}`);

    const origUrl = `${server.url}/orig/index.html`;
    const auditUrl = `${server.url}/audit/${FIXTURE_ID}/index.html`;
    const mismatchesDir = path.join(outDir, 'mismatches');
    let origReady = false;
    let auditReady = false;

    // Baseline (0 steps): initial DOM + CSS only. Differences here are real engine-level
    // baseline divergences and are NOT attributed to any generated step.
    let baselineSigs = new Set();
    const baseOrig = await runArmOnPage(await browser.pageFor('orig'), origUrl, '[]', opts.batch);
    const baseAudit = await runArmOnPage(await browser.pageFor('audit'), auditUrl, '[]', opts.batch);
    if (baseOrig.ok && baseAudit.ok) {
      origReady = true;
      auditReady = true;
      const baseCmp = compareSnapshots(baseOrig.result, baseAudit.result, { boxTolerancePx: 0.5, maxSample: 100000 });
      baselineSigs = new Set(baseCmp.mismatchesSample.map(mismatchSignature));
      summary.baseline = {
        mismatchTotal: baseCmp.mismatchTotal,
        unmeasuredTotal: baseCmp.unmeasuredTotal,
        executionErrorsTotal: baseCmp.executionErrorsTotal,
        byType: baseCmp.byType,
        maxBoxDeltaPx: baseCmp.maxBoxDeltaPx,
        mismatchesSample: baseCmp.mismatchesSample.slice(0, 60),
      };
      log(`[baseline] 0-step mismatch=${baseCmp.mismatchTotal} byType=${JSON.stringify(baseCmp.byType)} maxBoxDelta=${baseCmp.maxBoxDeltaPx}`);
    } else {
      summary.baseline = { skipped: true, origOk: baseOrig.ok, auditOk: baseAudit.ok, reason: baseOrig.reason || baseAudit.reason || null };
    }

    const ensureArmLoaded = async (armKey, url) => {
      if ((armKey === 'orig' && origReady) || (armKey === 'audit' && auditReady)) return true;
      const p = await browser.pageFor(armKey);
      await p.navigate(url);
      const ready = await waitForReady(p, 40000);
      if (!ready.ok) return false;
      if (armKey === 'orig') origReady = true; else auditReady = true;
      return true;
    };

    for (const seed of opts.seeds) {
      if (opts.maxMs && Date.now() - t0 > opts.maxMs) {
        summary.aborted = `wall-clock budget exceeded before seed ${seed}`;
        break;
      }
      const steps = generateSequence(seed, { length: opts.steps });
      const stepsJson = JSON.stringify(steps);
      const seedRec = { seed, steps: steps.length, checkpoints: 0, compare: null, shrink: null, reproducer: null };

      const origPage = await browser.pageFor('orig');
      const auditPage = await browser.pageFor('audit');
      const origArm = await runArmOnPage(origPage, origUrl, stepsJson, opts.batch);
      const auditArm = await runArmOnPage(auditPage, auditUrl, stepsJson, opts.batch);
      if (!origArm.ok || !auditArm.ok) {
        seedRec.armError = {
          orig: origArm.ok ? null : origArm.reason,
          audit: auditArm.ok ? null : auditArm.reason,
        };
        summary.seeds.push(seedRec);
        summary.failures += 1;
        log(`[seed ${seed}] ARM ERROR orig=${seedRec.armError.orig} audit=${seedRec.armError.audit}`);
        continue;
      }
      origReady = true;
      auditReady = true;
      const cmp = compareSnapshots(origArm.result, auditArm.result, { boxTolerancePx: 0.5, maxSample: 100000 });
      seedRec.checkpoints = origArm.result.batches.length;
      seedRec.compare = compareDigest(cmp);
      seedRec.stepsExecuted = { orig: origArm.result.stepsExecuted, audit: auditArm.result.stepsExecuted };
      seedRec.skippedSteps = {
        orig: origArm.result.skippedSteps,
        audit: auditArm.result.skippedSteps,
      };
      const newSigs = cmp.mismatchesSample
        .map(mismatchSignature)
        .filter((s) => !baselineSigs.has(s));
      const newSigSet = new Set(newSigs);
      seedRec.newBeyondBaseline = {
        count: newSigs.length,
        sample: newSigs.slice(0, 20),
      };
      summary.summedMismatchTotal += cmp.mismatchTotal;
      summary.summedUnmeasuredTotal += cmp.unmeasuredTotal;
      summary.summedExecutionErrorsTotal += cmp.executionErrorsTotal;
      if (cmp.maxBoxDeltaPx !== null && (summary.maxBoxDeltaPx === null || cmp.maxBoxDeltaPx > summary.maxBoxDeltaPx)) {
        summary.maxBoxDeltaPx = cmp.maxBoxDeltaPx;
      }
      log(`[seed ${seed}] ok=${cmp.ok} mismatch=${cmp.mismatchTotal} newBeyondBaseline=${newSigs.length} unmeasured=${cmp.unmeasuredTotal} execErr=${cmp.executionErrorsTotal} maxBoxDelta=${cmp.maxBoxDeltaPx} checkpoints=${seedRec.checkpoints}`);

      if (!cmp.ok) {
        summary.failures += 1;
        if (!opts.skipShrink && opts.shrinkMaxEvals > 0 && newSigs.length > 0 && (!opts.maxMs || Date.now() - t0 < opts.maxMs - 15000)) {
          const origObj = await origPage.getTargetObjectId();
          const auditObj = await auditPage.getTargetObjectId();
          const reproducesDelta = (c) => {
            if (c.ok) return false;
            return c.mismatchesSample.some((m) => newSigSet.has(mismatchSignature(m)));
          };
          const isFailure = async (subSteps) => {
            if (opts.maxMs && Date.now() - t0 > opts.maxMs - 5000) return false;
            const subJson = JSON.stringify(subSteps);
            const o = await replayOnLoadedArm(origPage, origObj, subJson, opts.batch);
            const a = await replayOnLoadedArm(auditPage, auditObj, subJson, opts.batch);
            if (!o.ok || !a.ok) return false;
            const c = compareSnapshots(o.result, a.result, { boxTolerancePx: 0.5, maxSample: 100000 });
            return reproducesDelta(c);
          };
          const shrink = await shrinkAsync(steps, isFailure, opts.shrinkMaxEvals);
          let finalVerified = false;
          const finalSubJson = JSON.stringify(shrink.minimizedSteps);
          const fo = await replayOnLoadedArm(origPage, origObj, finalSubJson, opts.batch);
          const fa = await replayOnLoadedArm(auditPage, auditObj, finalSubJson, opts.batch);
          const finalCompare = fo.ok && fa.ok
            ? compareSnapshots(fo.result, fa.result, { boxTolerancePx: 0.5, maxSample: 100000 })
            : null;
          finalVerified = finalCompare !== null && reproducesDelta(finalCompare);
          // reset fidelity check: full sequence re-run on the already-loaded arms must equal
          // the fresh-navigation result byte-for-byte (validates __fuzzReset reuse).
          const ro = await replayOnLoadedArm(origPage, origObj, stepsJson, opts.batch);
          const ra = await replayOnLoadedArm(auditPage, auditObj, stepsJson, opts.batch);
          const resetReuseFidelity = ro.ok && ra.ok
            && stableEqual(ro.result, origArm.result) && stableEqual(ra.result, auditArm.result);
          seedRec.shrink = {
            minimizedLength: shrink.minimizedSteps.length,
            evalsUsed: shrink.evalsUsed,
            verified: finalVerified,
            note: shrink.note,
            resetReuseFidelity,
            finalCompare: finalCompare ? compareDigest(finalCompare) : null,
            finalNewBeyondBaseline: finalCompare
              ? finalCompare.mismatchesSample.map(mismatchSignature).filter((s) => !baselineSigs.has(s)).slice(0, 10)
              : [],
          };
          const reproducerPath = path.join(mismatchesDir, `seed-${seed}-minimized.json`);
          writeJson(reproducerPath, {
            schema: 'air-dom-stress-fuzz/reproducer/1',
            seed,
            originalSteps: steps.length,
            minimizedSteps: shrink.minimizedSteps,
            shrink: seedRec.shrink,
            newBeyondBaseline: seedRec.newBeyondBaseline,
            originalCompare: seedRec.compare,
          });
          const fullReproPath = path.join(mismatchesDir, `seed-${seed}-original.json`);
          writeJson(fullReproPath, {
            schema: 'air-dom-stress-fuzz/reproducer/1',
            seed,
            fullSteps: steps,
            newBeyondBaseline: seedRec.newBeyondBaseline,
            originalCompare: seedRec.compare,
          });
          seedRec.reproducer = {
            minimized: path.relative(outDir, reproducerPath).split(path.sep).join('/'),
            original: path.relative(outDir, fullReproPath).split(path.sep).join('/'),
          };
          log(`[seed ${seed}] shrink ${steps.length} -> ${shrink.minimizedSteps.length} evals=${shrink.evalsUsed} verified=${finalVerified} resetFidelity=${resetReuseFidelity}`);
        }
      }
      summary.seeds.push(seedRec);
    }
  } finally {
    if (browser) { try { await browser.close(); } catch { /* ignore */ } }
    if (server) { try { await server.close(); } catch { /* ignore */ } }
  }
  summary.durationMs = Date.now() - t0;
  summary.finishedAt = new Date().toISOString();
  writeJson(path.join(outDir, 'summary.json'), summary);
  return { exitCode: summary.failures === 0 && !summary.aborted ? 0 : 1, summary };
}

/** Adapter: run the synchronous pure shrinker against an async predicate. */
async function shrinkAsync(steps, asyncPredicate, maxEvals) {
  let evals = 0;
  let best = steps.slice();
  let verified = false;
  let note = 'shrink-complete';
  const test = async (arr) => {
    if (evals >= maxEvals) return null;
    evals += 1;
    try { return (await asyncPredicate(arr.slice())) === true; } catch { return false; }
  };
  if (steps.length === 0) return { minimizedSteps: best, evalsUsed: 0, verified: false, note: 'empty-input' };
  const initial = await test(steps);
  if (initial !== true) {
    return { minimizedSteps: steps.slice(), evalsUsed: evals, verified: false, note: initial === null ? 'budget-exhausted-before-verify' : 'predicate-false-on-full-sequence' };
  }
  verified = true;
  let cur = steps.slice();
  let lastVerified = cur.slice();
  let n = 2;
  let exhausted = false;
  while (cur.length >= 2) {
    if (evals >= maxEvals) { exhausted = true; break; }
    const chunk = Math.ceil(cur.length / n);
    let reduced = false;
    for (let start = 0; start < cur.length; start += chunk) {
      if (evals >= maxEvals) { exhausted = true; break; }
      const end = Math.min(cur.length, start + chunk);
      const candidate = cur.slice(0, start).concat(cur.slice(end));
      if (candidate.length === cur.length) continue;
      const r = await test(candidate);
      if (r === null) { exhausted = true; break; }
      if (r === true) { cur = candidate; lastVerified = cur.slice(); reduced = true; n = Math.max(n - 1, 2); break; }
    }
    if (exhausted) break;
    if (!reduced) {
      if (n >= cur.length) break;
      n = Math.min(n * 2, cur.length);
    }
  }
  note = exhausted ? 'budget-exhausted-returned-last-verified' : 'shrink-complete';
  return { minimizedSteps: lastVerified, evalsUsed: evals, verified, note };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  (async () => {
    let opts;
    try {
      opts = parseFuzzArgs(process.argv.slice(2));
    } catch (err) {
      console.error(err && err.message ? err.message : String(err));
      process.exit(err && err.exitCode ? err.exitCode : 2);
      return;
    }
    if (opts.help) {
      console.log('usage: node tools/air-dom-stress-fuzz/run-fuzz.mjs --seeds 1,2,3 --steps 120 --batch 15 --out <dir> [--shrink-max-evals 12] [--max-ms 210000] [--chrome <path>] [--skip-shrink]');
      process.exit(0);
      return;
    }
    try {
      const { exitCode, summary } = await runFuzz(opts);
      console.log(JSON.stringify({
        exitCode,
        failures: summary.failures,
        seeds: summary.seeds.map((s) => ({ seed: s.seed, ok: s.compare ? s.compare.ok : false, mismatch: s.compare ? s.compare.mismatchTotal : null, unmeasured: s.compare ? s.compare.unmeasuredTotal : null, execErr: s.compare ? s.compare.executionErrorsTotal : null, byType: s.compare ? s.compare.byType : null, maxBoxDeltaPx: s.compare ? s.compare.maxBoxDeltaPx : null })),
        aborted: summary.aborted,
        durationMs: summary.durationMs,
      }, null, 1));
      process.exit(exitCode);
    } catch (err) {
      console.error(err && err.stack ? err.stack : String(err));
      process.exit(1);
    }
  })();
}
