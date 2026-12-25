#!/usr/bin/env node
// M358: local Chrome smoke driver for the M350 formal P0 trajectories
// (clash-royale + boxhead). Pure Node orchestration with an injectable
// Playwright-shaped driver; pure-Node tests inject a fake browser and never
// launch Chrome.
//
// What this module does
// ---------------------
// For each requested game (default: both M2 formal preferred games) it opens
// ONE fresh browser context on the original shipped game page (read-only
// games/<id>/site via the M343 static server), with:
//   - the M350 fixed LCG seed injected BEFORE page scripts via
//     page.addInitScript(seedInitScriptSource(M2_FORMAL_SEED)) (1592594996);
//   - in-page helper registration (collectFormalDomReadbackInPage,
//     readSeedReadbackInPage, snapshotInPage) via addInitScript;
// then runs getFormalSteps(gameId) with the exact M310/M343 step-action
// semantics (executeStepAction from tools/m2/optin-arm.mjs), with the M301/
// M310 settle-wait / seek-infinite / resume-infinite cadence before every
// read. After each step it collects:
//   - snapshotInPage probes (getGameProbes(gameId)) -> runResult.steps[].snapshot.probes
//   - collectFormalDomReadbackInPage(FORMAL_DOM_READBACK_SPECS[gameId])
//   - readSeedReadbackInPage()
//   - a PNG screenshot + diagnostics record under the gitignored out/
//     (out/m358-formal-smoke/ by default; reports/ is refused by resolveOutDir)
// and feeds the collected runResult to evaluateFormalAssertions(gameId, runResult).
//
// clash-royale extended travel segments:
//   - deck-scroll-js: the frozen 64-point half-sine scroll plan is executed on
//     the real #screen-deck scroller right after the `hover-card` step (before
//     back-to-title) and the measured scrollTop table is supplied as
//     travel['cr-deck-travel-js'] = { positions } (single-arm shape accepted
//     by evaluateTravelAssertion).
//   - deck-scroll-touch: the frozen assertion is a PAIRED native/audit travel
//     ratio ([0.9, 1.11], ratioDenominator 'native'). A single-arm native smoke
//     cannot produce the audit arm; the measurement is left ABSENT (fail
//     closed) and disclosed in travelDiagnostics/travel-measured check. It is
//     never back-filled with a self-ratio or assumed pass.
//
// Resource discipline (audit AGENTS.md §5)
// ----------------------------------------
//   - Lazy Playwright resolution: read-only reuse of the locked
//     typora-wt-audit / typora checkout via tools/m0b/lib/playwright-resolver.mjs;
//     never npm install; injected drivers never consult the resolver.
//   - ONE `.team/slots` slot in the MAIN checkout (never the worktree), atomic
//     wx create via acquireLocalSlot, refuses when chrome.lock exists / 2
//     active slots / this owner already holds one, never creates or touches
//     chrome.lock, releases ONLY by rename to released-<name>-<ts>.lock in
//     finally (never unlink/Remove-Item). Injected fake drivers skip the slot
//     lease unless an explicit slot/teamDir is passed.
//   - Each game gets a fresh context; context.close() runs in finally and
//     browser.close() runs in finally for a runner-launched browser.
//
// Fail-closed honesty
// -------------------
//   - not requested / browser driver unavailable / slot unavailable -> status
//     'not-run', ok=false, no Chrome launched (when unresolved/unavailable).
//   - driver / eval / page errors -> ok=false; missing probes, missing DOM
//     readback, missing/invalid seed readback, pageErrors>0, failed steps,
//     missing screenshots and unmeasured travel assertions all force
//     ok=false through explicit checks and evaluateFormalAssertions.
//   - never writes reports/, never relaxes M350 thresholds, never invents
//     probe/readback/travel values.
//
// CLI (real local Chrome; requires explicit --real-browser):
//   node tools/m2/formal-trajectories-smoke.mjs --real-browser \
//     [--games clash-royale,boxhead] [--out-dir out/m358-formal-smoke] \
//     [--games-root <dir>] [--team-dir <dir>] [--chrome <path>] \
//     [--no-screenshots] [--no-travel] [--help]
//   exit 0: completed and every game ok=true
//   exit 1: completed (or driver error) but some game/assertion failed
//   exit 2: not-run (not requested / browser or slot unavailable) or bad args

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { loadPlaywright, resolveChromeExecutable } from '../m0b/lib/playwright-resolver.mjs';
import {
  acquireLocalSlot,
  releaseLocalSlot,
  resolveMainCheckoutRoot,
  summarizeSlotHandle,
  resolveOutDir,
  startStaticServer,
} from './local-dual-run.mjs';
import { resolveGamesRoot, gameSiteDir, AUDIT_ROOT } from './run-m2-dual.mjs';
import { snapshotInPage } from './snapshot.mjs';
import {
  settleWaitInPage,
  seekInfiniteInPage,
  resumeInfiniteInPage,
  SETTLE_EVALUATE_MS,
} from './settle-wait.mjs';
import { executeStepAction } from './optin-arm.mjs';
import {
  M2_FORMAL_PREFERRED_GAMES,
  M2_FORMAL_SEED,
  M2_FORMAL_ONLY_DOM_HELPERS,
  CLASH_JS_SCROLL_PLAN,
  getFormalTrajectory,
  getFormalSteps,
  toFormalConsumerAdapter,
  verifySeedReadback,
  expectedSeedReadback,
  evaluateFormalAssertions,
} from './formal-trajectories.mjs';

export const FORMAL_SMOKE_SCHEMA_VERSION = 'm2-formal-trajectories-smoke/1';
export const DEFAULT_GAMES = Object.freeze([...M2_FORMAL_PREFERRED_GAMES]);
export const DEFAULT_OUT_DIR = path.join(AUDIT_ROOT, 'out', 'm358-formal-smoke');
export const DEFAULT_STEP_TIMEOUT_MS = 20000;
export const DEFAULT_GOTO_TIMEOUT_MS = 90000;
export const DEFAULT_READY_TIMEOUT_MS = 30000;
export const DEFAULT_EVALUATE_TIMEOUT_MS = 30000;
export const DEFAULT_JS_SCROLL_TIMEOUT_MS = 30000;
export const DEFAULT_SLOT_OWNER = 'w-m358';
export const DEFAULT_SLOT_TASK = 'M358-formal-trajectories-smoke';
export const FORMAL_SMOKE_HELPERS_GLOBAL = '__auditFormalHelpers';
export const FORMAL_SMOKE_SNAPSHOT_GLOBAL = '__m2SnapshotFn';
export const CLASH_DECK_SCROLL_SELECTOR = '#screen-deck';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const MODULE_PATH = path.resolve(HERE, 'formal-trajectories-smoke.mjs');

// ---------------------------------------------------------------------------
// Small pure helpers
// ---------------------------------------------------------------------------

function isObj(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function ownProp(obj, key) {
  if (obj === null || (typeof obj !== 'object' && typeof obj !== 'function')) return undefined;
  try {
    if (!Object.prototype.hasOwnProperty.call(obj, key)) return undefined;
    return obj[key];
  } catch {
    return undefined;
  }
}

function clipMessage(value, max = 400) {
  let text;
  try {
    text = value && typeof value === 'object' && value.message !== undefined
      ? String(value.message)
      : String(value);
  } catch {
    text = '[unprintable]';
  }
  return text.length > max ? text.slice(0, max) : text;
}

function safeCopy(value, depth = 0, seen = new Set()) {
  if (value === null) return null;
  const type = typeof value;
  if (type === 'string' || type === 'boolean') return value;
  if (type === 'number') return Number.isFinite(value) ? (value === 0 ? 0 : value) : null;
  if (type === 'bigint') return String(value);
  if (type === 'undefined' || type === 'function' || type === 'symbol') return undefined;
  if (depth > 32) return '[max-depth]';
  if (seen.has(value)) return '[circular]';
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      const out = [];
      for (let i = 0; i < value.length; i += 1) {
        let item;
        try { item = value[i]; } catch { out.push(null); continue; }
        const copied = safeCopy(item, depth + 1, seen);
        out.push(copied === undefined ? null : copied);
      }
      return out;
    }
    const out = {};
    let keys;
    try { keys = Object.keys(value); } catch { return undefined; }
    for (const key of keys) {
      if (key === '__proto__' || key === 'constructor' || key === 'prototype') continue;
      let item;
      try { item = value[key]; } catch { continue; }
      const copied = safeCopy(item, depth + 1, seen);
      if (copied !== undefined) {
        Object.defineProperty(out, key, { value: copied, enumerable: true, writable: true, configurable: true });
      }
    }
    return out;
  } catch {
    return undefined;
  } finally {
    seen.delete(value);
  }
}

function withTimeout(promise, ms, label) {
  const limit = typeof ms === 'number' && Number.isFinite(ms) && ms > 0 ? Math.floor(ms) : 30000;
  let timer = null;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label || 'operation'} timed out after ${limit}ms`)), limit);
    if (timer && typeof timer.unref === 'function') timer.unref();
  });
  return Promise.race([Promise.resolve(promise), timeout]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

function writeAtomic(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, text, 'utf8');
  fs.renameSync(tmp, file);
}

export function normalizeSmokeGames(raw) {
  let source;
  if (raw === undefined || raw === null) source = DEFAULT_GAMES.slice();
  else if (typeof raw === 'string') source = raw.split(',').map((s) => s.trim()).filter(Boolean);
  else if (Array.isArray(raw)) source = raw.map((s) => String(s).trim()).filter(Boolean);
  else throw new TypeError('formal-trajectories-smoke: games must be an array or comma-separated string');
  if (!source.length) throw new Error('formal-trajectories-smoke: games must list at least one game');
  const seen = new Set();
  const out = [];
  for (const id of source) {
    if (!M2_FORMAL_PREFERRED_GAMES.includes(id)) {
      throw new Error(`Unsupported formal smoke game ${id} (supported: ${M2_FORMAL_PREFERRED_GAMES.join(', ')})`);
    }
    if (seen.has(id)) throw new Error(`Duplicate formal smoke game ${id}`);
    seen.add(id);
    out.push(id);
  }
  return out;
}

// Refuses anything under audit/reports/ (out/ only), with realpath +
// Windows case-fold, reusing the M343 guard.
export function resolveFormalSmokeOutDir(outDir) {
  return resolveOutDir(outDir || DEFAULT_OUT_DIR);
}

// ---------------------------------------------------------------------------
// In-page init scripts + evaluate helpers
// ---------------------------------------------------------------------------

export function buildFormalSmokeHelperScript() {
  const readSeedSrc = M2_FORMAL_ONLY_DOM_HELPERS.readSeedReadbackInPage;
  const collectDomSrc = M2_FORMAL_ONLY_DOM_HELPERS.collectFormalDomReadbackInPage;
  return `;(function(){try{globalThis.${FORMAL_SMOKE_HELPERS_GLOBAL}={readSeed:(${readSeedSrc}),collectDom:(${collectDomSrc})};globalThis.${FORMAL_SMOKE_SNAPSHOT_GLOBAL}=(${String(snapshotInPage)});}catch(e){try{globalThis.__auditFormalHelpersInstallError=String(e&&e.stack?e.stack:e);}catch(e2){}}})();`;
}

/**
 * Ordered init scripts for one game: seed LCG FIRST (before page scripts /
 * helper install), then the readback + snapshot helper registration.
 * @param {string} gameId
 * @returns {string[]}
 */
export function buildFormalSmokeInitScripts(gameId) {
  const adapter = toFormalConsumerAdapter(gameId);
  return [
    adapter.seedInitScript,
    buildFormalSmokeHelperScript(),
  ];
}

export function buildFormalSmokePageSpecs(gameId) {
  const adapter = toFormalConsumerAdapter(gameId);
  const gameSpec = adapter.gameSpec;
  return {
    adapter,
    gameSpec,
    snapshotSpec: {
      rootSelector: 'body',
      screenSelectors: Array.isArray(gameSpec.screenSelectors) ? gameSpec.screenSelectors.slice() : [],
      probeNames: Array.isArray(gameSpec.probes) ? gameSpec.probes.slice() : [],
      genericSelectors: Array.isArray(gameSpec.genericSelectors) ? gameSpec.genericSelectors.slice() : [],
    },
    domReadbackSpec: adapter.domReadbackSpec,
  };
}

// --- Named evaluate functions (Playwright serializes them; fake drivers can
// --- dispatch by fn.name; each body only reads globalThis). ---------------

export function formalSmokeReadSeedInPage() {
  try {
    const helpers = globalThis.__auditFormalHelpers;
    if (!helpers || typeof helpers.readSeed !== 'function') return null;
    const value = helpers.readSeed();
    return value && typeof value === 'object' ? value : null;
  } catch {
    return null;
  }
}

export function formalSmokeCollectDomReadbackInPage(spec) {
  try {
    const helpers = globalThis.__auditFormalHelpers;
    if (!helpers || typeof helpers.collectDom !== 'function') return null;
    const value = helpers.collectDom(spec);
    return value && typeof value === 'object' ? value : null;
  } catch {
    return null;
  }
}

export function formalSmokeSnapshotInPage(spec) {
  try {
    const fn = globalThis.__m2SnapshotFn;
    if (typeof fn !== 'function') return null;
    const value = fn(spec);
    return value && typeof value === 'object' ? value : null;
  } catch {
    return null;
  }
}

/**
 * In-page extended driver for the frozen clash JS scroll plan: for each
 * position set #screen-deck.scrollTop = target, reassert the target on every
 * rAF until the readback is stable for minStableFrames consecutive frames
 * (and at least reassertFrames frames were issued), then record the measured
 * scrollTop. Resets to positions[0] at the end. Returns measured positions
 * even when the browser clamps scrollTop (the evaluator then fails closed).
 */
export async function formalSmokeMeasureJsScrollInPage(plan) {
  const cfg = plan && typeof plan === 'object' ? plan : {};
  const selector = typeof cfg.selector === 'string' && cfg.selector ? cfg.selector : '#screen-deck';
  const positions = Array.isArray(cfg.positions) ? cfg.positions : [];
  const reassertFrames = Number.isInteger(cfg.reassertFrames) && cfg.reassertFrames > 0 ? cfg.reassertFrames : 4;
  const minStableFrames = Number.isInteger(cfg.minStableFrames) && cfg.minStableFrames > 0 ? cfg.minStableFrames : 3;
  const result = {
    selector,
    ok: false,
    error: null,
    positions: null,
    scrollHeight: null,
    clientHeight: null,
    scrollable: null,
    reassertFrames,
    minStableFrames,
    framesUsed: 0,
  };
  let el = null;
  try { el = typeof document !== 'undefined' && document ? document.querySelector(selector) : null; } catch { el = null; }
  if (!el) {
    result.error = `scroll container missing: ${selector}`;
    return result;
  }
  if (positions.length === 0) {
    result.error = 'scroll plan has no positions';
    return result;
  }
  const rafFn = typeof requestAnimationFrame === 'function'
    ? requestAnimationFrame
    : (cb) => setTimeout(cb, 16);
  const nextFrame = () => new Promise((resolve) => {
    try { rafFn(() => resolve()); } catch { resolve(); }
  });
  const maxFrames = Math.max(2 * reassertFrames, minStableFrames + 1, 8);
  const measured = [];
  try {
    for (let i = 0; i < positions.length; i += 1) {
      const rawTarget = positions[i];
      const target = (typeof rawTarget === 'number' || (typeof rawTarget === 'string' && rawTarget.trim() !== ''))
        ? Number(rawTarget)
        : NaN;
      if (!Number.isFinite(target)) {
        result.error = `position ${i} is not finite`;
        return result;
      }
      try { el.scrollTop = target; } catch (err) {
        result.error = `scrollTop assign failed: ${clipMessage(err, 200)}`;
        return result;
      }
      let last = null;
      let stable = 0;
      let frames = 0;
      while (frames < maxFrames) {
        await nextFrame();
        frames += 1;
        result.framesUsed += 1;
        try { el.scrollTop = target; } catch { /* ignore; read below */ }
        let cur;
        try { cur = Number(el.scrollTop); } catch { cur = NaN; }
        if (!Number.isFinite(cur)) {
          result.error = `scrollTop readback non-finite at position ${i}`;
          return result;
        }
        if (cur === last) stable += 1;
        else { last = cur; stable = 1; }
        if (frames >= reassertFrames && stable >= minStableFrames) break;
      }
      let finalRead;
      try { finalRead = Number(el.scrollTop); } catch { finalRead = NaN; }
      if (!Number.isFinite(finalRead)) {
        result.error = `scrollTop final read non-finite at position ${i}`;
        return result;
      }
      measured.push(finalRead);
    }
    try { el.scrollTop = Number(positions[0]); } catch { /* ignore */ }
    result.positions = measured;
    result.scrollHeight = Number.isFinite(Number(el.scrollHeight)) ? Number(el.scrollHeight) : null;
    result.clientHeight = Number.isFinite(Number(el.clientHeight)) ? Number(el.clientHeight) : null;
    result.scrollable = result.scrollHeight !== null && result.clientHeight !== null
      ? result.scrollHeight > result.clientHeight
      : null;
    result.ok = true;
  } catch (err) {
    result.error = clipMessage(err, 300);
  }
  return result;
}

// ---------------------------------------------------------------------------
// Lazy Playwright resolution (read-only reuse of the locked typora checkout)
// ---------------------------------------------------------------------------

export function resolveFormalSmokePlaywright(options = {}) {
  const o = isObj(options) ? options : {};
  const env = isObj(o.env) ? o.env : process.env;
  const envRoot = env && typeof env.AUDIT_TYPORA_ROOT === 'string' && env.AUDIT_TYPORA_ROOT
    ? path.resolve(env.AUDIT_TYPORA_ROOT)
    : null;
  const explicitOpt = typeof o.typoraRoot === 'string' && o.typoraRoot ? path.resolve(o.typoraRoot) : null;
  const explicit = explicitOpt || envRoot;
  const candidates = [];
  if (explicit) {
    // An explicit root is authoritative: a bad explicit root fails closed and
    // never silently falls through to another checkout / Chrome launch.
    candidates.push(explicit);
  } else {
    const mainRoot = resolveMainCheckoutRoot(o.cwd || process.cwd());
    if (mainRoot) {
      candidates.push(path.resolve(mainRoot, 'typora-wt-audit'));
      candidates.push(path.resolve(mainRoot, 'typora'));
    }
    candidates.push(path.resolve(AUDIT_ROOT, '..', 'typora-wt-audit'));
    candidates.push(path.resolve(AUDIT_ROOT, '..', 'typora'));
  }
  const tried = [];
  const seen = new Set();
  for (const root of candidates) {
    if (seen.has(root)) continue;
    seen.add(root);
    if (!fs.existsSync(path.join(root, 'package.json'))) {
      tried.push(`${root}: no package.json`);
      continue;
    }
    try {
      const pw = loadPlaywright({ typoraRoot: root });
      const chromium = pw && pw.playwright ? pw.playwright.chromium : null;
      if (!chromium || typeof chromium.launch !== 'function') {
        tried.push(`${root}: chromium.launch missing`);
        continue;
      }
      return {
        ok: true,
        chromium,
        info: {
          typoraRoot: root,
          playwrightVersion: pw.version || null,
          resolvedFrom: 'read-only typora checkout reuse (no npm install)',
        },
        tried,
      };
    } catch (err) {
      tried.push(`${root}: ${clipMessage(err, 200)}`);
    }
  }
  return {
    ok: false,
    chromium: null,
    info: null,
    reason: `browser driver unavailable (no npm install attempted). Tried: ${tried.join(' | ') || '(no candidates)'}`,
    tried,
  };
}

// ---------------------------------------------------------------------------
// Per-game smoke run (fresh context, seed injection, steps + readbacks)
// ---------------------------------------------------------------------------

function emptyGameResult(gameId, reason) {
  return {
    gameId,
    trajectoryId: M2_FORMAL_PREFERRED_GAMES.includes(gameId)
      ? getFormalTrajectory(gameId).id
      : null,
    status: 'not-run',
    ok: false,
    reason: String(reason || 'not run'),
    flowError: null,
    steps: [],
    assertions: null,
    checks: [{ id: 'flow', ok: false, detail: String(reason || 'not run') }],
    pageErrors: [],
    consoleErrors: [],
    seedReadback: null,
    bootSeedReadback: null,
    travel: {},
    travelDiagnostics: { measured: {}, assertions: {} },
    diagnosticsPath: null,
    environment: null,
  };
}

async function runSmokeGame(options) {
  const {
    browser,
    gameId,
    serverUrl,
    viewport,
    stepTimeoutMs,
    gotoTimeoutMs,
    readyTimeoutMs,
    evaluateTimeoutMs,
    screenshots,
    measureTravel,
    outDir,
    log,
    now,
  } = options;
  const startedAtMs = now();
  const traj = getFormalTrajectory(gameId);
  const { gameSpec, snapshotSpec, domReadbackSpec } = buildFormalSmokePageSpecs(gameId);
  const declaredSteps = getFormalSteps(gameId);
  const shotsDir = outDir && screenshots ? path.join(outDir, 'screenshots', gameId) : null;
  const pageErrors = [];
  const consoleErrors = [];
  const steps = [];
  const stepDiagnostics = [];
  const travel = {};
  const travelDiagnostics = {
    note: '单臂原版（native）Chrome smoke：不运行 audit/opt-in 臂；成对比值型 travel 断言（native/audit pair）无测量值时保持缺失并 fail-closed，绝不填自比值。',
    measured: {},
    assertions: {},
  };
  const cleanup = {
    contextOpened: false,
    contextClosed: false,
    contextCloseError: null,
    pageOpened: false,
  };
  let context = null;
  let page = null;
  let flowError = null;
  let currentStep = null;
  let bootSeedReadback = null;
  let lastStepSeedReadback = null;
  let ready = null;
  let url = null;
  let browserVersion = null;

  try {
    context = await browser.newContext({
      viewport: { width: viewport.width, height: viewport.height },
      deviceScaleFactor: viewport.deviceScaleFactor,
    });
    if (!context || typeof context.newPage !== 'function') {
      throw new TypeError('newContext() returned no newPage()');
    }
    cleanup.contextOpened = true;
    page = await context.newPage();
    if (!page) throw new TypeError('newPage() returned nothing');
    cleanup.pageOpened = true;
    if (typeof page.on === 'function') {
      page.on('pageerror', (err) => {
        if (pageErrors.length < 50) pageErrors.push({ message: clipMessage(err, 400), atStep: currentStep });
      });
      page.on('console', (msg) => {
        try {
          if (msg && typeof msg.type === 'function' && msg.type() === 'error' && consoleErrors.length < 50) {
            consoleErrors.push({ message: clipMessage(typeof msg.text === 'function' ? msg.text() : '', 400), atStep: currentStep });
          }
        } catch { /* ignore */ }
      });
    }
    if (typeof page.addInitScript !== 'function') {
      throw new TypeError('page.addInitScript unavailable (seed injection requires addInitScript)');
    }
    for (const script of buildFormalSmokeInitScripts(gameId)) {
      await page.addInitScript(script);
    }
    if (typeof page.goto !== 'function') throw new TypeError('page.goto unavailable');
    url = `${String(serverUrl).replace(/\/+$/, '')}/${gameId}/${gameSpec.entry}`;
    log(`[formal-smoke] ${gameId} goto ${url}`);
    await withTimeout(page.goto(url, { waitUntil: 'load', timeout: gotoTimeoutMs }), gotoTimeoutMs + 5000, `goto(${gameId})`);
    await page.waitForTimeout(800);
    if (typeof browser.version === 'function') {
      try { browserVersion = await browser.version(); } catch { browserVersion = null; }
    }
    ready = { selector: gameSpec.readySelector || null, ok: false, error: null };
    if (gameSpec.readySelector) {
      try {
        await withTimeout(page.waitForSelector(gameSpec.readySelector, { state: 'visible', timeout: readyTimeoutMs }), readyTimeoutMs + 2000, `ready(${gameId})`);
        ready.ok = true;
      } catch (err) {
        ready.error = clipMessage(err, 300);
      }
    } else {
      ready.ok = true;
    }
    try {
      const bootSeed = await withTimeout(page.evaluate(formalSmokeReadSeedInPage), evaluateTimeoutMs, 'bootSeedReadback');
      bootSeedReadback = isObj(bootSeed) ? safeCopy(bootSeed) : null;
    } catch {
      bootSeedReadback = null;
    }

    for (let i = 0; i < gameSpec.steps.length; i += 1) {
      const step = gameSpec.steps[i];
      currentStep = step.name;
      const stepStartedAt = now();
      const rec = { index: i, name: step.name, action: step.action, ok: true };
      const diag = {
        index: i,
        name: step.name,
        action: step.action,
        segment: step.segment || null,
        ok: true,
        durationMs: 0,
        error: null,
        snapshotError: null,
        domReadbackError: null,
        settleError: null,
        settleTimedOut: null,
        settleTimedOutCount: null,
        seekError: null,
        seekPending: null,
        probes: null,
        snapshot: null,
        domReadback: null,
        seedReadback: null,
        seedReadbackOk: null,
        seedReadbackProblems: null,
        screenshot: null,
        screenshotError: null,
      };
      // 1. action (exact M310/M343 semantics)
      try {
        await executeStepAction(page, step, stepTimeoutMs);
      } catch (err) {
        rec.ok = false;
        rec.error = clipMessage(err, 500);
        diag.ok = false;
        diag.error = rec.error;
        log(`[formal-smoke] ${gameId} step ${i + 1}/${gameSpec.steps.length} ${step.name} FAIL: ${diag.error.slice(0, 200)}`);
      }
      // 2. settle finite animations (M301 A1) + 80ms slack
      try {
        const settleResult = await withTimeout(page.evaluate(settleWaitInPage, SETTLE_EVALUATE_MS), SETTLE_EVALUATE_MS + 1500, `settle(${step.name})`);
        if (settleResult && settleResult.timedOut === true) {
          rec.settleTimedOut = true;
          diag.settleTimedOut = true;
          diag.settleTimedOutCount = settleResult.timedOutCount || 1;
        }
      } catch (err) {
        rec.settleError = clipMessage(err, 300);
        diag.settleError = rec.settleError;
        rec.ok = false;
        diag.ok = false;
        diag.error = diag.error || `settle failed: ${rec.settleError}`;
      }
      try { await page.waitForTimeout(80); } catch { /* ignore; next evaluate will fail closed */ }
      // 3. seek infinite animations to a fixed phase (M310)
      try {
        const seekResult = await withTimeout(page.evaluate(seekInfiniteInPage), 8000, `seek(${step.name})`);
        if (seekResult && typeof seekResult === 'object' && Number(seekResult.pending) > 0) {
          rec.seekPending = seekResult.pending;
          diag.seekPending = seekResult.pending;
        }
      } catch (err) {
        rec.seekError = clipMessage(err, 300);
        diag.seekError = rec.seekError;
        rec.ok = false;
        diag.ok = false;
        diag.error = diag.error || `seek failed: ${rec.seekError}`;
      }
      // 4. snapshot probes + direct DOM readback + seed readback (while
      //    infinite animations are pinned), then resume them in finally.
      try {
        try {
          const snapshot = await withTimeout(page.evaluate(formalSmokeSnapshotInPage, snapshotSpec), evaluateTimeoutMs, `snapshot(${step.name})`);
          const probes = snapshot && typeof snapshot === 'object' ? snapshot.probes : null;
          if (probes && typeof probes === 'object' && !Array.isArray(probes)) {
            rec.snapshot = {
              probes: safeCopy(probes),
              screens: snapshot.screens !== undefined ? safeCopy(snapshot.screens) : null,
              url: typeof snapshot.url === 'string' ? snapshot.url : url,
            };
            diag.probes = safeCopy(probes);
            diag.snapshot = {
              version: snapshot.version || null,
              url: typeof snapshot.url === 'string' ? snapshot.url : url,
              screens: snapshot.screens !== undefined ? safeCopy(snapshot.screens) : null,
            };
          } else {
            rec.ok = false;
            diag.ok = false;
            rec.snapshotError = 'snapshot returned no probes object';
            diag.snapshotError = rec.snapshotError;
            diag.error = diag.error || rec.snapshotError;
          }
        } catch (err) {
          rec.ok = false;
          diag.ok = false;
          rec.snapshotError = clipMessage(err, 400);
          diag.snapshotError = rec.snapshotError;
          diag.error = diag.error || `snapshot failed: ${rec.snapshotError}`;
        }
        try {
          const domReadback = await withTimeout(page.evaluate(formalSmokeCollectDomReadbackInPage, domReadbackSpec), evaluateTimeoutMs, `domReadback(${step.name})`);
          if (domReadback && typeof domReadback === 'object' && !Array.isArray(domReadback)) {
            diag.domReadback = safeCopy(domReadback);
            rec.domReadback = safeCopy(domReadback);
          } else {
            rec.ok = false;
            diag.ok = false;
            rec.domReadbackError = 'domReadback returned no object';
            diag.domReadbackError = rec.domReadbackError;
            diag.error = diag.error || rec.domReadbackError;
          }
        } catch (err) {
          rec.ok = false;
          diag.ok = false;
          rec.domReadbackError = clipMessage(err, 400);
          diag.domReadbackError = rec.domReadbackError;
          diag.error = diag.error || `domReadback failed: ${rec.domReadbackError}`;
        }
        let stepSeedReadback = null;
        try {
          const seedReadback = await withTimeout(page.evaluate(formalSmokeReadSeedInPage), evaluateTimeoutMs, `seedReadback(${step.name})`);
          if (seedReadback && typeof seedReadback === 'object' && !Array.isArray(seedReadback)) {
            const seedCopy = safeCopy(seedReadback);
            diag.seedReadback = seedCopy;
            const verified = verifySeedReadback(seedCopy, expectedSeedReadback(M2_FORMAL_SEED));
            diag.seedReadbackOk = verified.ok === true;
            if (verified.ok !== true) diag.seedReadbackProblems = verified.problems.slice(0, 8);
            rec.seedReadbackOk = verified.ok === true;
            stepSeedReadback = seedCopy;
          } else {
            rec.seedReadbackOk = false;
            diag.seedReadbackOk = false;
            diag.seedReadbackProblems = ['seed readback missing'];
          }
        } catch (err) {
          rec.seedReadbackOk = false;
          diag.seedReadbackOk = false;
          diag.seedReadbackProblems = [clipMessage(err, 300)];
        }
        lastStepSeedReadback = stepSeedReadback;
      } finally {
        try { await withTimeout(page.evaluate(resumeInfiniteInPage), 5000, `resume(${step.name})`); } catch { /* ignore */ }
      }
      // 5. per-step screenshot (after resuming animations)
      if (screenshots && shotsDir) {
        if (typeof page.screenshot === 'function') {
          const shotName = `${String(i).padStart(2, '0')}-${String(step.name).replace(/[^A-Za-z0-9_-]/g, '_')}.png`;
          const shotPath = path.join(shotsDir, shotName);
          try {
            fs.mkdirSync(shotsDir, { recursive: true });
            await withTimeout(page.screenshot({ path: shotPath, type: 'png' }), evaluateTimeoutMs, `screenshot(${step.name})`);
            diag.screenshot = shotPath;
            rec.screenshot = shotPath;
          } catch (err) {
            diag.screenshotError = clipMessage(err, 300);
            rec.screenshotError = diag.screenshotError;
          }
        } else {
          diag.screenshotError = 'page.screenshot unavailable';
          rec.screenshotError = diag.screenshotError;
        }
      }
      // 6. clash extended JS scroll plan (deck-scroll-js) on the real scroller
      //    while the deck screen is open (hover-card is the last deck-filters
      //    step before back-to-title).
      if (measureTravel && gameId === 'clash-royale' && step.name === 'hover-card') {
        try {
          const planPayload = {
            selector: CLASH_DECK_SCROLL_SELECTOR,
            positions: CLASH_JS_SCROLL_PLAN.positions.slice(),
            reassertFrames: CLASH_JS_SCROLL_PLAN.settle.reassertFrames,
            minStableFrames: CLASH_JS_SCROLL_PLAN.settle.minStableRaf,
          };
          const jsPlan = await withTimeout(
            page.evaluate(formalSmokeMeasureJsScrollInPage, planPayload),
            DEFAULT_JS_SCROLL_TIMEOUT_MS,
            `jsScrollPlan(${gameId})`,
          );
          const jsCopy = safeCopy(jsPlan);
          travelDiagnostics.measured['cr-deck-travel-js'] = jsCopy;
          if (jsCopy && jsCopy.ok === true && Array.isArray(jsCopy.positions)) {
            travel['cr-deck-travel-js'] = { positions: jsCopy.positions.slice() };
          }
        } catch (err) {
          travelDiagnostics.measured['cr-deck-travel-js'] = { ok: false, error: clipMessage(err, 400) };
        }
      }
      diag.durationMs = Math.max(0, now() - stepStartedAt);
      rec.durationMs = diag.durationMs;
      steps.push(rec);
      stepDiagnostics.push(diag);
      if (rec.ok) {
        log(`[formal-smoke] ${gameId} step ${i + 1}/${gameSpec.steps.length} ${step.name} (${step.action}) ok ${diag.durationMs}ms`);
      }
    }
    currentStep = null;
  } catch (err) {
    flowError = clipMessage(err && err.stack ? err.stack : err, 800);
    currentStep = null;
    log(`[formal-smoke] ${gameId} flow error: ${flowError.slice(0, 300)}`);
  } finally {
    if (context) {
      try {
        await context.close();
        cleanup.contextClosed = true;
      } catch (err) {
        cleanup.contextCloseError = clipMessage(err, 200);
      }
    }
  }

  // Travel diagnostics disclosure (per declared travel assertion).
  for (const ta of traj.travelAssertions) {
    if (Object.prototype.hasOwnProperty.call(travel, ta.id)) {
      travelDiagnostics.assertions[ta.id] = {
        measured: true,
        detail: travelDiagnostics.measured[ta.id] !== undefined ? travelDiagnostics.measured[ta.id] : null,
      };
    } else if (ta.id === 'cr-deck-travel-touch') {
      travelDiagnostics.assertions[ta.id] = {
        measured: false,
        reason: 'single-arm native smoke cannot measure the paired native/audit travel ratio; left absent (fail-closed, never self-ratio)',
      };
    } else if (gameId === 'clash-royale' && measureTravel === false) {
      travelDiagnostics.assertions[ta.id] = { measured: false, reason: 'travel measurement disabled by option (measureTravel=false)' };
    } else {
      travelDiagnostics.assertions[ta.id] = { measured: false, reason: 'no smoke measurement was produced for this travel assertion' };
    }
  }

  // The seed assertion reads ONLY the last step's readback (no stale
  // fallback to an earlier step or the boot readback): a missing final
  // readback fails the seed assertion closed while the per-step checks also
  // flag every step whose own readback was missing.
  const seedReadback = lastStepSeedReadback;
  const runResult = {
    steps: steps.map((s) => {
      const out = { name: s.name, ok: s.ok === true };
      if (s.error) out.error = s.error;
      if (s.snapshotError) out.snapshotError = s.snapshotError;
      if (s.domReadbackError) out.domReadbackError = s.domReadbackError;
      if (s.snapshot) out.snapshot = safeCopy(s.snapshot);
      if (s.domReadback !== undefined) out.domReadback = safeCopy(s.domReadback);
      return out;
    }),
    seedReadback: seedReadback !== null ? safeCopy(seedReadback) : null,
    travel: safeCopy(travel) || {},
    pageErrors: pageErrors.map((p) => p.message),
  };
  if (bootSeedReadback !== null) runResult.boot = { seedReadback: safeCopy(bootSeedReadback) };

  let assertions;
  try {
    assertions = evaluateFormalAssertions(gameId, runResult);
  } catch (err) {
    flowError = flowError || `evaluateFormalAssertions failed: ${clipMessage(err, 500)}`;
    assertions = null;
  }

  const checks = [];
  const addCheck = (id, ok, detail) => {
    checks.push({ id, ok: ok === true, detail: String(detail) });
  };
  const flowOk = flowError === null && cleanup.contextOpened && cleanup.pageOpened;
  addCheck(
    'flow',
    flowOk,
    flowOk
      ? 'page loaded and step loop completed without a flow error'
      : `flowError=${flowError || 'none'} contextOpened=${cleanup.contextOpened} pageOpened=${cleanup.pageOpened}`,
  );
  const failedSteps = steps.filter((s) => s.ok !== true).map((s) => s.name);
  addCheck(
    'steps-executed',
    steps.length === declaredSteps.length && failedSteps.length === 0,
    `executed=${steps.length}/${declaredSteps.length} failed=${failedSteps.join(',') || 'none'}`,
  );
  const probesMissing = steps.filter((s) => !s.snapshot || !isObj(s.snapshot.probes)).map((s) => s.name);
  addCheck(
    'snapshot-probes',
    steps.length === declaredSteps.length && probesMissing.length === 0,
    probesMissing.length ? `missing probes: ${probesMissing.join(', ')}` : `${steps.length} steps with probes`,
  );
  const readbackMissing = steps.filter((s) => !isObj(s.domReadback)).map((s) => s.name);
  addCheck(
    'dom-readback',
    steps.length === declaredSteps.length && readbackMissing.length === 0,
    readbackMissing.length ? `missing domReadback: ${readbackMissing.join(', ')}` : `${steps.length} steps with DOM readback`,
  );
  const seedStepMissing = stepDiagnostics.filter((d) => d.seedReadbackOk !== true).map((d) => d.name);
  const seedVerify = seedReadback !== null
    ? verifySeedReadback(seedReadback, expectedSeedReadback(M2_FORMAL_SEED))
    : { ok: false, problems: ['seedReadback missing'] };
  addCheck(
    'seed-readback',
    bootSeedReadback !== null && seedVerify.ok === true && seedStepMissing.length === 0,
    `boot=${bootSeedReadback !== null ? 'present' : 'missing'} finalVerify=${seedVerify.ok === true ? 'ok' : seedVerify.problems.join('; ')} stepsFailed=${seedStepMissing.join(',') || 'none'}`,
  );
  addCheck(
    'page-errors-zero',
    pageErrors.length === 0,
    `pageErrors=${pageErrors.length}${pageErrors.length ? ` first=${clipMessage(pageErrors[0].message, 200)}` : ''}`,
  );
  if (screenshots) {
    const shotsMissing = steps.filter((s) => !s.screenshot).map((s) => s.name);
    addCheck(
      'screenshots',
      steps.length === declaredSteps.length && shotsMissing.length === 0,
      shotsMissing.length
        ? `missing screenshots: ${shotsMissing.map((n) => {
          const hit = steps.find((s) => s.name === n);
          return `${n}${hit && hit.screenshotError ? ` (${hit.screenshotError})` : ''}`;
        }).join(', ')}`
        : `${steps.length} screenshots saved`,
    );
  } else {
    addCheck('screenshots', true, 'disabled by option or no outDir');
  }
  const travelIssues = [];
  for (const ta of traj.travelAssertions) {
    if (!Object.prototype.hasOwnProperty.call(travel, ta.id)) {
      const disclosure = travelDiagnostics.assertions[ta.id];
      travelIssues.push(`${ta.id} unmeasured${disclosure && disclosure.reason ? ` (${disclosure.reason})` : ''}`);
    }
  }
  addCheck(
    'travel-measured',
    travelIssues.length === 0,
    travelIssues.length
      ? travelIssues.join('; ')
      : (traj.travelAssertions.length === 0
        ? 'no travel assertions declared'
        : `measured: ${Object.keys(travel).join(', ')}`),
  );
  addCheck(
    'assertions',
    assertions !== null && assertions.ok === true,
    assertions === null
      ? 'evaluateFormalAssertions failed'
      : `passed=${assertions.passed}/${assertions.total} failed=${assertions.failed}${assertions.failed > 0 ? ` failedIds=${assertions.assertions.filter((a) => !a.ok).map((a) => a.id).join(',')}` : ''}`,
  );

  const ok = checks.every((c) => c.ok === true) && assertions !== null && assertions.ok === true;
  const status = flowError === null ? 'completed' : 'driver-error';
  const durationMs = Math.max(0, now() - startedAtMs);

  const stepsSummary = steps.map((s) => ({
    index: s.index,
    name: s.name,
    action: s.action,
    ok: s.ok === true,
    durationMs: s.durationMs,
    error: s.error || null,
    snapshotError: s.snapshotError || null,
    domReadbackError: s.domReadbackError || null,
    settleTimedOut: s.settleTimedOut === true,
    settleError: s.settleError || null,
    seekPending: s.seekPending ?? null,
    seekError: s.seekError || null,
    probesPresent: Boolean(s.snapshot && isObj(s.snapshot.probes)),
    domReadbackPresent: isObj(s.domReadback),
    seedReadbackOk: s.seedReadbackOk === true,
    screenshot: s.screenshot || null,
    screenshotError: s.screenshotError || null,
  }));

  const environment = {
    runner: 'tools/m2/formal-trajectories-smoke.mjs (M358)',
    gameId,
    trajectoryId: traj.id,
    seed: M2_FORMAL_SEED,
    url,
    ready,
    browserVersion,
    viewport: { width: viewport.width, height: viewport.height, deviceScaleFactor: viewport.deviceScaleFactor },
    screenshots: screenshots === true,
    measureTravel: measureTravel === true,
    formalWindow: false,
    timingMeasured: false,
    chromeLockHeld: false,
    startedAt: new Date(startedAtMs).toISOString(),
    durationMs,
  };

  let diagnosticsPath = null;
  if (outDir) {
    diagnosticsPath = path.join(outDir, 'diagnostics', `${gameId}.json`);
    const diagnostics = {
      schemaVersion: FORMAL_SMOKE_SCHEMA_VERSION,
      mission: 'M358',
      kind: 'formal-trajectories-smoke-diagnostics',
      gameId,
      trajectoryId: traj.id,
      seed: M2_FORMAL_SEED,
      url,
      ready,
      bootSeedReadback,
      seedReadback,
      pageErrors,
      consoleErrors,
      travel: {
        measured: travel,
        diagnostics: travelDiagnostics,
        assertions: traj.travelAssertions.map((t) => ({ id: t.id, mode: t.mode, segment: t.segment || null })),
      },
      steps: stepDiagnostics,
      runResult: {
        steps: stepsSummary,
        travelKeys: Object.keys(travel),
        pageErrorCount: pageErrors.length,
      },
      assertions,
      checks,
      environment,
    };
    try {
      writeAtomic(diagnosticsPath, `${JSON.stringify(diagnostics, null, 2)}\n`);
    } catch (err) {
      diagnosticsPath = null;
      checks.push({ id: 'diagnostics-write', ok: false, detail: `failed to write diagnostics: ${clipMessage(err, 200)}` });
    }
  }

  return {
    gameId,
    trajectoryId: traj.id,
    status,
    ok: ok && (diagnosticsPath !== null || outDir === null) && checks.every((c) => c.ok === true),
    flowError,
    reason: flowError || (ok ? null : checks.filter((c) => !c.ok).map((c) => `${c.id}: ${c.detail}`).join('; ') || 'assertions failed'),
    steps: stepsSummary,
    assertions,
    checks,
    pageErrors: safeCopy(pageErrors) || [],
    consoleErrors: safeCopy(consoleErrors) || [],
    seedReadback: seedReadback !== null ? safeCopy(seedReadback) : null,
    bootSeedReadback: bootSeedReadback !== null ? safeCopy(bootSeedReadback) : null,
    travel: safeCopy(travel) || {},
    travelDiagnostics: safeCopy(travelDiagnostics) || { measured: {}, assertions: {} },
    cleanup: { ...cleanup },
    diagnosticsPath,
    environment: safeCopy(environment),
  };
}

// ---------------------------------------------------------------------------
// Main driver
// ---------------------------------------------------------------------------

function isBrowserArmRequested(o) {
  if (!isObj(o)) return false;
  if (o.realBrowser === true) return true;
  if (o.browser !== undefined && o.browser !== null) return true;
  if (o.browserDriver !== undefined && o.browserDriver !== null) return true;
  if (o.chromium !== undefined && o.chromium !== null) return true;
  if (typeof o.launchBrowser === 'function') return true;
  if (typeof o.loadChromium === 'function') return true;
  if (isObj(o.slot) && typeof o.slot.teamDir === 'string' && o.slot.teamDir) return true;
  if (typeof o.teamDir === 'string' && o.teamDir) return true;
  if (typeof o.typoraRoot === 'string' && o.typoraRoot) return true;
  return false;
}

function notRunReport({ games, reason, stage }) {
  return {
    schemaVersion: FORMAL_SMOKE_SCHEMA_VERSION,
    mission: 'M358',
    requested: false,
    ok: false,
    status: 'not-run',
    reason: String(reason || 'browser arm not requested'),
    stage: stage || null,
    driver: null,
    games: Array.isArray(games) ? games.slice() : [],
    seed: M2_FORMAL_SEED,
    slot: { status: 'not-acquired', chromeLockHeld: false },
    cleanup: {
      contextsOpened: 0,
      contextsClosed: 0,
      contextsClosedAll: true,
      browserClosed: false,
      serverClosed: false,
      slotReleased: false,
    },
    results: {},
    summary: { games: 0, requestedGames: 0, completedGames: 0, passedGames: [], failedGames: [], assertionsPassed: 0, assertionsFailed: 0, allAssertionsPassed: false },
    writtenFiles: [],
    environment: null,
  };
}

export async function runFormalTrajectoriesSmoke(options = {}) {
  const o = isObj(options) ? options : {};
  if (!isBrowserArmRequested(o)) {
    return notRunReport({
      games: [],
      reason: 'browser arm not requested (pass realBrowser: true, a slot/teamDir config, or an injected browser/chromium driver)',
      stage: null,
    });
  }

  const games = normalizeSmokeGames(ownProp(o, 'games'));
  const startedAtMs = Date.now();
  const env = isObj(o.env) ? o.env : process.env;
  const cwd = typeof o.cwd === 'string' && o.cwd ? o.cwd : process.cwd();
  const log = typeof o.log === 'function' ? o.log : () => {};
  const now = typeof o.now === 'function' ? o.now : () => Date.now();
  const stepTimeoutMs = Number.isFinite(o.stepTimeoutMs) && o.stepTimeoutMs >= 1000 ? Math.floor(o.stepTimeoutMs) : DEFAULT_STEP_TIMEOUT_MS;
  const gotoTimeoutMs = Number.isFinite(o.gotoTimeoutMs) && o.gotoTimeoutMs >= 1000 ? Math.floor(o.gotoTimeoutMs) : DEFAULT_GOTO_TIMEOUT_MS;
  const readyTimeoutMs = Number.isFinite(o.readyTimeoutMs) && o.readyTimeoutMs >= 100 ? Math.floor(o.readyTimeoutMs) : DEFAULT_READY_TIMEOUT_MS;
  const evaluateTimeoutMs = Number.isFinite(o.evaluateTimeoutMs) && o.evaluateTimeoutMs >= 100 ? Math.floor(o.evaluateTimeoutMs) : DEFAULT_EVALUATE_TIMEOUT_MS;
  const viewportRaw = isObj(o.viewport) ? o.viewport : null;
  const viewport = viewportRaw
    ? {
      width: Number.isInteger(viewportRaw.width) && viewportRaw.width > 0 ? viewportRaw.width : 390,
      height: Number.isInteger(viewportRaw.height) && viewportRaw.height > 0 ? viewportRaw.height : 844,
      deviceScaleFactor: typeof viewportRaw.deviceScaleFactor === 'number' && Number.isFinite(viewportRaw.deviceScaleFactor) && viewportRaw.deviceScaleFactor > 0
        ? viewportRaw.deviceScaleFactor
        : 1,
    }
    : { width: 390, height: 844, deviceScaleFactor: 1 };
  const measureTravel = o.measureTravel !== false;
  let outDir = null;
  if (o.writeOutputs !== false) {
    outDir = resolveFormalSmokeOutDir(typeof o.outDir === 'string' && o.outDir ? o.outDir : DEFAULT_OUT_DIR);
  }
  const screenshots = o.screenshots !== false && outDir !== null;

  const injectedBrowser = o.browser !== undefined && o.browser !== null
    ? o.browser
    : (o.browserDriver !== undefined && o.browserDriver !== null ? o.browserDriver : null);
  const injectedChromium = o.chromium !== undefined && o.chromium !== null ? o.chromium : null;
  const injectedLoadChromium = typeof o.loadChromium === 'function' ? o.loadChromium : null;
  const injectedLaunchBrowser = typeof o.launchBrowser === 'function' ? o.launchBrowser : null;
  const injectedLauncher = Boolean(injectedBrowser || injectedChromium || injectedLoadChromium || injectedLaunchBrowser);
  if (injectedBrowser && typeof injectedBrowser.newContext !== 'function') {
    throw new TypeError('runFormalTrajectoriesSmoke: injected browser must provide newContext()');
  }
  if (injectedChromium && typeof injectedChromium.launch !== 'function') {
    throw new TypeError('runFormalTrajectoriesSmoke: injected chromium must provide launch()');
  }

  const slotCfg = isObj(o.slot) ? o.slot : null;
  const explicitSlot = Boolean((slotCfg && typeof slotCfg.teamDir === 'string' && slotCfg.teamDir)
    || (typeof o.teamDir === 'string' && o.teamDir));
  const shouldLeaseSlot = explicitSlot || !injectedLauncher;

  const cleanup = {
    contextsOpened: 0,
    contextsClosed: 0,
    contextsClosedAll: true,
    contextCloseErrors: [],
    browserClosed: false,
    browserCloseError: null,
    serverClosed: false,
    slotReleased: false,
  };
  let slotHandle = null;
  let slotStatus = {
    status: shouldLeaseSlot ? 'not-acquired' : 'skipped-injected-driver',
    chromeLockHeld: false,
  };
  let browser = injectedBrowser;
  let chromium = injectedChromium;
  let playwrightInfo = null;
  let chromePath = null;
  let launchedByRunner = false;
  let serverInfo = null;
  let gamesRoot = null;
  let serverUrl = null;
  let browserVersion = null;
  let failure = null;
  const fail = (status, stage, reason) => {
    if (!failure) failure = { status, stage, reason: String(reason) };
  };
  const driverKind = injectedLauncher ? 'injected' : 'playwright';
  const results = {};

  try {
    // 1. Resolve a browser driver lazily (no browser launched, no slot yet).
    if (!browser && !injectedLaunchBrowser) {
      if (chromium) {
        if (typeof chromium.launch !== 'function') fail('not-run', 'browser', 'injected chromium has no launch()');
      } else if (injectedLoadChromium) {
        let resolved = null;
        try {
          resolved = await injectedLoadChromium({ env, typoraRoot: o.typoraRoot, cwd });
        } catch (err) {
          fail('not-run', 'browser', `browser driver unavailable: ${clipMessage(err, 400)}`);
        }
        if (!failure) {
          if (!resolved || resolved.ok !== true || !resolved.chromium || typeof resolved.chromium.launch !== 'function') {
            fail('not-run', 'browser', (resolved && resolved.reason) || 'browser driver unavailable (no chromium.launch)');
          } else {
            chromium = resolved.chromium;
            playwrightInfo = resolved.info || null;
          }
        }
      } else {
        const resolved = resolveFormalSmokePlaywright({ env, typoraRoot: o.typoraRoot, cwd });
        if (!resolved.ok) {
          fail('not-run', 'browser', resolved.reason);
        } else {
          chromium = resolved.chromium;
          playwrightInfo = resolved.info || null;
        }
      }
    }

    // 2. .team/slots lease (ONE slot, atomic wx create; never touches chrome.lock).
    if (!failure && shouldLeaseSlot) {
      const teamDir = slotCfg && typeof slotCfg.teamDir === 'string' && slotCfg.teamDir
        ? slotCfg.teamDir
        : (typeof o.teamDir === 'string' && o.teamDir ? o.teamDir : resolveMainCheckoutRoot(cwd));
      if (!teamDir) {
        fail('not-run', 'slot', 'unable to locate main checkout .team/ (pass slot/teamDir or run from the repo)');
      } else {
        const owner = (slotCfg && typeof slotCfg.owner === 'string' && slotCfg.owner)
          || (typeof o.slotOwner === 'string' && o.slotOwner)
          || DEFAULT_SLOT_OWNER;
        const task = (slotCfg && typeof slotCfg.task === 'string' && slotCfg.task)
          || (typeof o.slotTask === 'string' && o.slotTask)
          || DEFAULT_SLOT_TASK;
        const pidRaw = slotCfg && slotCfg.pid !== undefined ? slotCfg.pid : o.slotPid;
        const pid = Number.isInteger(pidRaw) && pidRaw > 0 ? pidRaw : undefined;
        const slotNow = typeof o.now === 'function' ? o.now : undefined;
        slotHandle = acquireLocalSlot({ teamDir, owner, task, pid, now: slotNow });
        slotStatus = summarizeSlotHandle(slotHandle);
        if (!slotHandle.ok) {
          fail('not-run', 'slot', `slot unavailable: ${slotHandle.reason || 'unknown'}`);
        } else {
          log(`[formal-smoke] slot acquired: ${slotHandle.slotFile}`);
        }
      }
    }

    // 3. Launch the browser if the caller did not inject one.
    if (!failure && !browser) {
      if (injectedLaunchBrowser) {
        try {
          browser = await injectedLaunchBrowser({ env, chromePath: typeof o.chromePath === 'string' ? o.chromePath : null, headless: o.headless !== false, auditRoot: AUDIT_ROOT, log });
          launchedByRunner = true;
        } catch (err) {
          fail('not-run', 'launch', `browser launch failed: ${clipMessage(err, 400)}`);
        }
      } else {
        chromePath = typeof o.chromePath === 'string' && o.chromePath ? o.chromePath : resolveChromeExecutable(env);
        try {
          browser = await chromium.launch({
            executablePath: chromePath || undefined,
            headless: o.headless !== false,
            args: ['--no-sandbox'],
          });
          launchedByRunner = true;
        } catch (err) {
          fail('not-run', 'launch', `browser launch failed: ${clipMessage(err, 400)}`);
        }
      }
    }

    // 4. Read-only static server over games/<id>/site (or a provided URL).
    if (!failure) {
      const providedServerUrl = typeof o.serverUrl === 'string' && o.serverUrl ? o.serverUrl : null;
      if (providedServerUrl) {
        serverUrl = providedServerUrl;
      } else {
        try {
          if (o.gamesRoot !== undefined && o.gamesRoot !== null && o.gamesRoot !== '') {
            gamesRoot = resolveGamesRoot(o.gamesRoot);
          } else if (!injectedLauncher) {
            gamesRoot = resolveGamesRoot(undefined);
          }
        } catch (err) {
          fail('not-run', 'games', clipMessage(err, 500));
        }
        if (!failure) {
          if (gamesRoot) {
            const rootByGame = {};
            try {
              for (const gameId of games) rootByGame[gameId] = gameSiteDir(gamesRoot, gameId);
              serverInfo = await startStaticServer(rootByGame);
              serverUrl = serverInfo.url;
            } catch (err) {
              fail('not-run', 'games', `static server over games/ failed: ${clipMessage(err, 400)}`);
            }
          } else {
            // Injected fake driver with no games tree: the fake driver records
            // URLs without navigating anywhere real.
            serverUrl = 'http://127.0.0.1:0';
          }
        }
      }
    }

    if (!failure && (!browser || typeof browser.newContext !== 'function')) {
      fail('driver-error', 'browser', 'browser object has no newContext()');
    }
    if (!failure && typeof browser.version === 'function') {
      try { browserVersion = await browser.version(); } catch { browserVersion = null; }
    }

    // 5. Run each game in its own fresh context.
    if (!failure) {
      for (const gameId of games) {
        const gameResult = await runSmokeGame({
          browser,
          gameId,
          serverUrl,
          viewport,
          stepTimeoutMs,
          gotoTimeoutMs,
          readyTimeoutMs,
          evaluateTimeoutMs,
          screenshots,
          measureTravel,
          outDir,
          log,
          now,
        });
        results[gameId] = gameResult;
        cleanup.contextsOpened += gameResult.cleanup.contextOpened ? 1 : 0;
        cleanup.contextsClosed += gameResult.cleanup.contextClosed ? 1 : 0;
        if (gameResult.cleanup.contextCloseError) cleanup.contextCloseErrors.push(gameResult.cleanup.contextCloseError);
      }
    }
  } catch (err) {
    fail('driver-error', 'driver', `unexpected driver error: ${clipMessage(err && err.stack ? err.stack : err, 500)}`);
  } finally {
    if (serverInfo) {
      try { await serverInfo.close(); cleanup.serverClosed = true; } catch { cleanup.serverClosed = false; }
    }
    if (launchedByRunner && browser) {
      try { await browser.close(); cleanup.browserClosed = true; } catch (err) { cleanup.browserCloseError = clipMessage(err, 200); }
    }
    if (slotHandle && slotHandle.ok) {
      try {
        const rel = releaseLocalSlot({
          slotPath: slotHandle.slotPath,
          owner: slotHandle.owner,
          pid: slotHandle.pid,
          now: typeof o.now === 'function' ? o.now : undefined,
        });
        slotStatus = {
          ...slotStatus,
          released: rel.released === true,
          releaseOk: rel.ok === true,
          releasedTo: rel.releasedToBasename || null,
          lockExistsAfterRelease: rel.lockExistsAfterRelease === true,
          releaseReason: rel.reason || null,
        };
        cleanup.slotReleased = rel.released === true;
        log(`[formal-smoke] slot release: ${rel.ok ? `renamed to ${rel.releasedToBasename}` : rel.reason}`);
      } catch (err) {
        slotStatus = { ...slotStatus, released: false, releaseOk: false, releaseReason: `release threw: ${clipMessage(err, 200)}` };
      }
    }
  }
  cleanup.contextsClosedAll = cleanup.contextsOpened === cleanup.contextsClosed && cleanup.contextCloseErrors.length === 0;

  const orderedResults = games
    .filter((id) => Object.prototype.hasOwnProperty.call(results, id))
    .map((id) => results[id]);
  const passedGames = orderedResults.filter((r) => r.ok === true).map((r) => r.gameId);
  const failedGames = orderedResults.filter((r) => r.ok !== true).map((r) => r.gameId);
  const assertionsPassed = orderedResults.reduce((acc, r) => acc + (r.assertions ? r.assertions.passed : 0), 0);
  const assertionsFailed = orderedResults.reduce((acc, r) => acc + (r.assertions ? r.assertions.failed : 0), 0);
  const summary = {
    games: orderedResults.length,
    requestedGames: games.length,
    completedGames: orderedResults.filter((r) => r.status === 'completed').length,
    passedGames,
    failedGames,
    assertionsPassed,
    assertionsFailed,
    allAssertionsPassed: orderedResults.length === games.length && orderedResults.every((r) => r.assertions && r.assertions.ok === true),
  };

  let status;
  let reason = null;
  let stage = null;
  if (failure) {
    status = failure.status;
    reason = failure.reason;
    stage = failure.stage;
  } else if (orderedResults.some((r) => r.status === 'driver-error')) {
    status = 'driver-error';
    const bad = orderedResults.find((r) => r.status === 'driver-error');
    reason = bad ? bad.flowError : 'game driver error';
    stage = 'game';
  } else {
    status = 'completed';
    reason = orderedResults.length === games.length && orderedResults.every((r) => r.ok === true)
      ? null
      : orderedResults.filter((r) => r.ok !== true).map((r) => `${r.gameId}: ${r.reason}`).join(' | ') || 'no results produced';
  }
  const ok = status === 'completed' && orderedResults.length === games.length && orderedResults.every((r) => r.ok === true);

  const environment = {
    runner: 'tools/m2/formal-trajectories-smoke.mjs (M358)',
    nodeVersion: process.version,
    platform: `${process.platform}-${process.arch}`,
    driver: driverKind,
    playwright: playwrightInfo,
    chromePath: chromePath || null,
    browserVersion,
    headless: o.headless !== false,
    gamesRoot: gamesRoot || null,
    serverUrl: serverUrl || null,
    viewport,
    seed: M2_FORMAL_SEED,
    screenshots,
    measureTravel,
    outDir,
    formalWindow: false,
    timingMeasured: false,
    chromeLockHeld: false,
    startedAt: new Date(startedAtMs).toISOString(),
    durationMs: Math.max(0, Date.now() - startedAtMs),
  };

  const writtenFiles = [];
  if (outDir) {
    const reportPath = path.join(outDir, 'formal-trajectories-smoke.json');
    const reportForFile = {
      schemaVersion: FORMAL_SMOKE_SCHEMA_VERSION,
      mission: 'M358',
      requested: true,
      ok,
      status,
      reason,
      stage,
      driver: driverKind,
      games: games.slice(),
      seed: M2_FORMAL_SEED,
      slot: slotStatus,
      cleanup: { ...cleanup },
      summary,
      results,
      environment,
      writtenFiles: [reportPath, ...orderedResults.filter((r) => r.diagnosticsPath).map((r) => r.diagnosticsPath)],
    };
    try {
      writeAtomic(reportPath, `${JSON.stringify(reportForFile, null, 2)}\n`);
      writtenFiles.push(reportPath);
      for (const r of orderedResults) {
        if (r.diagnosticsPath) writtenFiles.push(r.diagnosticsPath);
      }
    } catch (err) {
      log(`[formal-smoke] failed to write report: ${clipMessage(err, 200)}`);
    }
  }

  return {
    schemaVersion: FORMAL_SMOKE_SCHEMA_VERSION,
    mission: 'M358',
    requested: true,
    ok,
    status,
    reason,
    stage,
    driver: driverKind,
    games: games.slice(),
    seed: M2_FORMAL_SEED,
    slot: safeCopy(slotStatus),
    cleanup: { ...cleanup },
    results,
    summary,
    writtenFiles,
    environment: safeCopy(environment),
  };
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

export const FORMAL_SMOKE_USAGE = 'Usage: node tools/m2/formal-trajectories-smoke.mjs --real-browser [--games clash-royale,boxhead] [--out-dir out/m358-formal-smoke] [--games-root <dir>] [--team-dir <dir>] [--chrome <path>] [--no-screenshots] [--no-travel] [--help]';

export function parseArgs(argv = process.argv.slice(2)) {
  const opts = {
    realBrowser: false,
    games: DEFAULT_GAMES.slice(),
    outDir: undefined,
    gamesRoot: undefined,
    teamDir: undefined,
    chromePath: undefined,
    screenshots: true,
    measureTravel: true,
    help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const raw = argv[i];
    const eq = raw.indexOf('=');
    const flag = eq >= 0 ? raw.slice(0, eq) : raw;
    const take = () => {
      if (eq >= 0) return raw.slice(eq + 1);
      if (i + 1 >= argv.length) throw new Error(`Missing value for ${flag}`);
      i += 1;
      return argv[i];
    };
    if (flag === '--help' || flag === '-h') opts.help = true;
    else if (flag === '--real-browser') opts.realBrowser = true;
    else if (flag === '--games') opts.games = normalizeSmokeGames(take());
    else if (flag === '--out-dir') opts.outDir = path.resolve(take());
    else if (flag === '--games-root') opts.gamesRoot = path.resolve(take());
    else if (flag === '--team-dir') opts.teamDir = path.resolve(take());
    else if (flag === '--chrome') opts.chromePath = path.resolve(take());
    else if (flag === '--no-screenshots') opts.screenshots = false;
    else if (flag === '--no-travel') opts.measureTravel = false;
    else throw new Error(`Unknown argument: ${raw}`);
  }
  return opts;
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (err) {
    console.error(err && err.message ? err.message : String(err));
    process.exit(2);
  }
  if (opts.help) {
    console.log(FORMAL_SMOKE_USAGE);
    process.exit(0);
  }
  if (!opts.realBrowser) {
    console.error('formal-trajectories-smoke: refusing to launch local Chrome without --real-browser');
    console.error(FORMAL_SMOKE_USAGE);
    process.exit(2);
  }
  (async () => {
    try {
      const report = await runFormalTrajectoriesSmoke({
        realBrowser: true,
        games: opts.games,
        outDir: opts.outDir,
        gamesRoot: opts.gamesRoot,
        teamDir: opts.teamDir,
        chromePath: opts.chromePath,
        screenshots: opts.screenshots,
        measureTravel: opts.measureTravel,
        log: (line) => console.error(line),
      });
      console.log(JSON.stringify({
        status: report.status,
        ok: report.ok,
        reason: report.reason,
        outDir: report.environment ? report.environment.outDir : null,
        summary: report.summary,
        perGame: report.games.map((id) => {
          const r = report.results[id];
          return r ? {
            gameId: id,
            ok: r.ok,
            status: r.status,
            assertions: r.assertions ? { ok: r.assertions.ok, passed: r.assertions.passed, total: r.assertions.total } : null,
            failedChecks: r.checks.filter((c) => !c.ok).map((c) => `${c.id}: ${c.detail}`),
            failedAssertions: r.assertions ? r.assertions.assertions.filter((a) => !a.ok).map((a) => ({ id: a.id, problems: a.problems })) : [],
          } : { gameId: id, ok: false, status: 'missing' };
        }),
      }, null, 2));
      process.exit(report.ok ? 0 : (report.status === 'not-run' ? 2 : 1));
    } catch (err) {
      console.error(err && err.stack ? err.stack : String(err));
      process.exit(1);
    }
  })();
}
