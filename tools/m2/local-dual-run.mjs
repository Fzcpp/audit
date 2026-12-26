#!/usr/bin/env node
// M343: M2 formal opt-in dual-run local Chrome runner (Playwright-shaped,
// injectable driver; pure-Node tests never launch Chrome).
//
// What this runner does
// ---------------------
// For each requested game (default M2 preferred: clash-royale + boxhead) it
// runs the SAME declared trajectory on TWO arms in STRICT ABBA order:
//     native -> opt-in -> opt-in-again -> native-again
//   - native / native-again : plain Chromium DOM (Oracle; determinism pass)
//   - opt-in / opt-in-again : original page + audit bundle injected with
//     page.addInitScript BEFORE game scripts (never edits game source)
// M392: default specs use the M372 sweep-safe trajectories (getSweepSteps via
// buildSweepGameSpec): boxhead waits for any declared adaptive-quality tier
// width, crossy-road ends on the paused #pause overlay without clicking
// #pause-exit. buildGameSpec keeps the shared M310 GAME_STEPS contract intact
// for M310 callers; injected gameSpecs and the formal path are untouched.
// Every arm gets a FRESH browser context (browser.newContext -> newPage ->
// close), the symmetric event tap + snapshot init scripts and the M301/M310
// settle-wait / seek-infinite waits from tools/m2/settle-wait.mjs. The only
// per-arm difference is the bundle injection on the opt-in passes.
//
// Audit bundle injection contract
// -------------------------------
// There is no browser-usable audit opt-in bundle in-tree yet (M338 D15), so
// this runner defines the interface and fails closed:
//   - pass `options.bundleScript` (string) or `options.buildBundle({games})`
//     returning the self-contained init script;
//   - contract: install the audit opt-in experiment arm on the unmodified
//     original page and expose
//       globalThis.__auditOptinReadback() -> {
//         installed: true, tierCounts: {...}, fallbackEventsByReason: {...}, stats?: {...}
//       }
//     (or globalThis.__auditOptInManager.getStats() +
//      globalThis.__auditCircuitCoordinator.snapshot()/getStats() /
//      fallbackEventsByReason); failures must set
//      globalThis.__auditOptinInstallError;
//   - without a bundle the run returns status 'pending-integration', ok=false,
//     records the injection point, writes the out/ report and NEVER launches
//     a browser (CLI exit code 2).
//
// Determinism: Math.random is seeded in BOTH arms with the M2 formal seed
// 1592594996 (tools/bench-baseline/page-hooks.mjs:19) unless `--seed <n>`
// overrides it; `seed: null` explicitly disables seeding (both arms alike).
//
// Resource discipline (audit AGENTS.md §5)
// ----------------------------------------
// A real local Chrome launch acquires ONE `.team/slots` slot in the main
// checkout (never a worktree-local `.team/`): refuses when `.team/chrome.lock`
// exists, when 2 slots are active, or when this owner already holds a slot;
// never creates or touches chrome.lock; releases ONLY by rename to
// `released-<name>-<ts>.lock` in `finally` (never unlink/Remove-Item).
// Injected fake drivers used by pure-Node tests do not launch Chrome and skip
// the slot lease (slot.status='skipped-injected-driver') unless `slot` is
// explicitly configured.
//
// M384: opt-in M2 formal P0 trajectory source (`trajectorySource:'formal'`,
// or auto-detected from injected specs carrying the M350 formal sidecars:
// seedInitScript / domReadbackSpec / assertions / travelAssertions /
// scrollPlans). The default M310 path (tools/m2/trajectories.mjs +
// runTrajectoryArm) is unchanged and produces the exact same report shape.
// In formal mode each arm runs getFormalSteps(gameId) with the spec's seed
// init script, per-step direct DOM readback (collectFormalDomReadbackInPage)
// + seed readback (readSeedReadbackInPage) + the M371 five-channel collector,
// measures the frozen clash JS scroll plan on the real scroller, and feeds
// every arm's runResult to evaluateFormalAssertions(gameId, runResult). The
// per-game / per-arm evaluations are written into report.formal and
// report.ok becomes p0.ok && formal.ok. Missing sidecars / assertions /
// readbacks / seed / travel measurements fail closed (never green); the
// paired CDP touch travel is unmeasured unless an injectable
// options.measureTouchTravel driver supplies per-arm travelPx.
//
// Output discipline: reports default to out/ (out/m343-optin-dual-run) and
// NEVER go to reports/ (resolveOutDir refuses any path under audit/reports,
// with realpath + Windows case-fold). An explicit non-reports `--out-dir`
// (e.g. a temp dir used by tests) is allowed by resolveOutDir but is never
// formal evidence. No frameMs / wallToSettled is measured; the report is a
// behavior/event P0 section, not a formal timing window.

import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { loadPlaywright, resolveChromeExecutable } from '../m0b/lib/playwright-resolver.mjs';
import { snapshotInPage, SNAPSHOT_VERSION } from './snapshot.mjs';
import {
  SETTLE_EVALUATE_MS,
  settleWaitInPage,
  seekInfiniteInPage,
  resumeInfiniteInPage,
} from './settle-wait.mjs';
import {
  M2_GAMES,
  M2_VIEWPORT,
  GAME_ENTRY,
  GAME_GENERIC_SELECTORS,
  getGameSteps,
  getSweepSteps,
  getGameProbes,
  assertValidSteps,
} from './trajectories.mjs';
import { resolveGamesRoot, gameSiteDir, AUDIT_ROOT } from './run-m2-dual.mjs';
import {
  OPTIN_DUAL_ARMS,
  EVENT_TAP_VERSION,
  DEFAULT_MAX_EVENT_RECORDS,
  M2_FORMAL_SEED,
  M2_OPTIN_PAGEERROR_CHANNELS,
  armProfile,
  runTrajectoryArm,
  executeStepAction,
  evaluateSnapshotInPage,
  readEventTapInPage,
  readOptinReadbackInPage,
  attachOptinArmPageErrorCollector,
  finalizeOptinArmPageErrorCollector,
  buildOptInP0Section,
  renderOptInMarkdownReport,
  optinArmVerdict,
  eventTapInitScriptSource,
  buildOptinUnavailableCollectorOutcome,
  buildOptinPageErrorCollectorMetadata,
} from './optin-arm.mjs';
import {
  M2_FORMAL_PREFERRED_GAMES,
  M2_FORMAL_SEED as FORMAL_TRAJECTORY_SEED,
  M2_FORMAL_ONLY_DOM_HELPERS,
  M2_FORMAL_EVALUATION_SCHEMA_VERSION,
  getFormalTrajectory,
  getFormalAssertions,
  getFormalTravelAssertions,
  toFormalConsumerAdapter,
  seedInitScriptSource,
  verifySeedReadback,
  expectedSeedReadback,
  evaluateFormalAssertions,
} from './formal-trajectories.mjs';

export const LOCAL_DUAL_RUN_SCHEMA_VERSION = 'm2-optin-local-dual-run/1';
export const LOCAL_DUAL_FORMAL_SCHEMA_VERSION = 'm2-optin-local-dual-run-formal/1';
export const M310_TRAJECTORY_SOURCE = 'm310';
export const FORMAL_TRAJECTORY_SOURCE = 'formal';
export const FORMAL_DUAL_HELPERS_GLOBAL = '__auditFormalDualHelpers';
export const DEFAULT_GAMES = Object.freeze(['clash-royale', 'boxhead']);
export const DEFAULT_OUT_DIR = path.join(AUDIT_ROOT, 'out', 'm343-optin-dual-run');
export const DEFAULT_STEP_TIMEOUT_MS = 20000;
export const SLOT_OWNER_DEFAULT = 'w-m343';
export const MAX_ACTIVE_SLOTS = 2;

// Mirrors tools/m2/run-m2-dual.mjs READY_SELECTOR / SCREEN_SELECTORS (module-
// local there; repeated here so the local runner stays self-contained and
// never edits run-m2-dual.mjs). Keep the two tables in sync when trajectories
// grow a new game.
export const READY_SELECTORS = Object.freeze({
  'clash-royale': '#screen-title',
  boxhead: '#scr-title',
  'metro-dash': '#start-overlay',
  'fruit-ninja': '#screen-start',
  'brick-breaker': '#screen-title',
  'crossy-road': '#menu',
  'flippy-knife': '#screen-start',
  'sheep-sheep': '#menu',
  'random-dice': '#ui',
});

export const SCREEN_SELECTORS = Object.freeze({
  'clash-royale': Object.freeze(['#screen-title', '#screen-deck', '#screen-battle', '#screen-help', '#loading']),
  boxhead: Object.freeze(['#scr-title', '#scr-play', '#m-help', '#m-settings', '#m-scores', '#m-confirm', '#pause']),
  'metro-dash': Object.freeze(['#start-overlay', '#pause-overlay', '#over-overlay', '#hud']),
  'fruit-ninja': Object.freeze(['#screen-start', '#screen-pause', '#screen-over', '#hud']),
  'brick-breaker': Object.freeze(['#screen-title', '#screen-level', '#screen-pause', '#screen-help', '#hud']),
  'crossy-road': Object.freeze(['#menu', '#tutorial', '#pause', '#over']),
  'flippy-knife': Object.freeze(['#screen-start', '#screen-shop', '#screen-pause', '#screen-over', '#hud']),
  'sheep-sheep': Object.freeze(['#menu', '#tutorial', '#help', '#pause', '#result', '#play-ui']),
  'random-dice': Object.freeze(['#ui', '#stage']),
});

// Recorded honestly in every report when no browser bundle exists yet.
export const PENDING_BUNDLE_INJECTION = Object.freeze({
  status: 'pending-integration',
  ok: false,
  injectionPoint: 'page.addInitScript(bundleScript) at document-start, registered before the event tap and BEFORE any game script — opt-in passes only; native passes never receive the bundle',
  contract: 'bundleScript must be a self-contained JS string that installs the audit opt-in experiment arm on the unmodified original game page (no game source edits) and exposes globalThis.__auditOptinReadback() -> { installed: true, tierCounts: {...}, fallbackEventsByReason: {...}, stats?: {...} } (fallback: globalThis.__auditOptInManager.getStats() + globalThis.__auditCircuitCoordinator.snapshot()/getStats() or its fallbackEventsByReason map); install failures must set globalThis.__auditOptinInstallError',
  requiredReadback: Object.freeze(['installed', 'tierCounts', 'fallbackEventsByReason']),
  expectedGlobals: Object.freeze(['__auditOptinReadback', '__auditOptInManager', '__auditCircuitCoordinator', '__auditUnifiedCircuitCoordinator', '__auditOptinInstallError']),
  sourceModules: Object.freeze([
    'src/opt-in/config.mjs',
    'src/opt-in/manager.mjs',
    'src/opt-in/trace.mjs',
    'src/runtime/*',
    'src/dom-bridge/*',
  ]),
  bundleBuilderHint: 'tools/dom-p0-verify/bundle.mjs bundleModules(auditRoot, entries, globalName) + a tail that installs the opt-in manager and exposes __auditOptinReadback; game-side adapter wiring does not exist in-tree yet (M338 D15)',
  gameSourceModified: false,
  note: 'No browser-usable audit opt-in bundle exists in-tree yet; until it does this runner records the injection point and fails closed (no opt-in arm is run or claimed).',
});

const MIME = Object.freeze({
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8', '.png': 'image/png',
  '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif',
  '.webp': 'image/webp', '.svg': 'image/svg+xml', '.ico': 'image/x-icon',
  '.wasm': 'application/wasm', '.mp3': 'audio/mpeg', '.ogg': 'audio/ogg',
  '.wav': 'audio/wav', '.glb': 'model/gltf-binary', '.gltf': 'model/gltf+json',
  '.woff': 'font/woff', '.woff2': 'font/woff2', '.ttf': 'font/ttf',
  '.txt': 'text/plain; charset=utf-8',
});

// ---------------------------------------------------------------------------
// Small pure helpers
// ---------------------------------------------------------------------------

function ownProp(obj, key) {
  if (obj === null || (typeof obj !== 'object' && typeof obj !== 'function')) return undefined;
  try {
    if (!Object.prototype.hasOwnProperty.call(obj, key)) return undefined;
    return obj[key];
  } catch {
    return undefined;
  }
}

function isObjectRecord(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  try {
    const proto = Object.getPrototypeOf(value);
    return proto === Object.prototype || proto === null;
  } catch {
    return false;
  }
}

function deepFreeze(value, seen = new Set()) {
  if (value === null || typeof value !== 'object') return value;
  if (seen.has(value)) return value;
  seen.add(value);
  for (const key of Object.keys(value)) {
    try { deepFreeze(value[key], seen); } catch { /* ignore */ }
  }
  return Object.freeze(value);
}

function snapshotData(value, depth = 0, seen = new Set()) {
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
        const copied = snapshotData(item, depth + 1, seen);
        out.push(copied === undefined ? null : copied);
      }
      return out;
    }
    const out = {};
    for (const key of Object.keys(value)) {
      let item;
      try { item = value[key]; } catch { continue; }
      const copied = snapshotData(item, depth + 1, seen);
      if (copied === undefined) continue;
      Object.defineProperty(out, key, { value: copied, enumerable: true, writable: true, configurable: true });
    }
    return out;
  } catch {
    return undefined;
  } finally {
    seen.delete(value);
  }
}

function clipText(value, max = 400) {
  let text;
  try { text = value && value.message ? String(value.message) : String(value); } catch { text = '[unprintable]'; }
  return text.length > max ? text.slice(0, max) : text;
}

function withStepTimeout(promise, ms, label) {
  let timer = null;
  const limit = typeof ms === 'number' && Number.isFinite(ms) && ms > 0 ? Math.floor(ms) : 30000;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label || 'operation'} timeout (>${limit}ms)`)), limit);
    if (timer && typeof timer.unref === 'function') timer.unref();
  });
  return Promise.race([Promise.resolve(promise), timeout]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

// ---------------------------------------------------------------------------
// M384: M2 formal P0 trajectory source (M350 consumer adapter + sidecars)
// ---------------------------------------------------------------------------

export const FORMAL_SPEC_SIDECAR_KEYS = Object.freeze([
  'seedInitScript',
  'domReadbackSpec',
  'assertions',
  'travelAssertions',
  'scrollPlans',
]);

const FORMAL_SPEC_COPY_KEYS = Object.freeze([
  ...FORMAL_SPEC_SIDECAR_KEYS,
  'seedReadbackGlobal',
  'formalTrajectoryId',
  'trajectoryId',
  'trajectorySource',
]);

export function resolveTrajectorySource(opts) {
  const raw = ownProp(opts, 'trajectorySource');
  if (raw === undefined || raw === null || raw === '') {
    return ownProp(opts, 'formal') === true ? FORMAL_TRAJECTORY_SOURCE : M310_TRAJECTORY_SOURCE;
  }
  if (raw === M310_TRAJECTORY_SOURCE || raw === FORMAL_TRAJECTORY_SOURCE) return raw;
  throw new TypeError(`trajectorySource must be '${M310_TRAJECTORY_SOURCE}' or '${FORMAL_TRAJECTORY_SOURCE}' (got ${String(raw)})`);
}

export function isFormalSpec(spec) {
  if (!isObjectRecord(spec)) return false;
  if (ownProp(spec, 'trajectorySource') === FORMAL_TRAJECTORY_SOURCE) return true;
  for (const key of FORMAL_SPEC_SIDECAR_KEYS) {
    if (Object.prototype.hasOwnProperty.call(spec, key)) return true;
  }
  return false;
}

function sortedIdKindList(list, kindKey) {
  const out = [];
  for (const item of list) {
    if (!isObjectRecord(item)) return null;
    out.push(`${String(ownProp(item, 'id'))}:${String(ownProp(item, kindKey))}`);
  }
  return out.sort();
}

// Fail-closed sidecar validation for one formal game spec: the spec must carry
// the M350 consumer-adapter sidecars (seedInitScript, domReadbackSpec,
// assertions, travelAssertions, scrollPlans) matching the authoritative M350
// declarations. Returns { ok, gameId, trajectoryId, errors }.
export function validateFormalSpecSidecar(gameId, spec) {
  const errors = [];
  if (!M2_FORMAL_PREFERRED_GAMES.includes(gameId)) {
    errors.push(`unsupported-formal-game:${String(gameId)}`);
    return { ok: false, gameId, trajectoryId: null, errors };
  }
  const traj = getFormalTrajectory(gameId);
  const s = isObjectRecord(spec) ? spec : {};
  for (const key of ['formalTrajectoryId', 'trajectoryId']) {
    const declaredTid = ownProp(s, key);
    if (declaredTid !== undefined && declaredTid !== null && declaredTid !== traj.id) {
      errors.push(`trajectory-id-mismatch:${String(declaredTid)}!=${traj.id}`);
    }
  }
  const seedScript = ownProp(s, 'seedInitScript');
  if (!Object.prototype.hasOwnProperty.call(s, 'seedInitScript') || seedScript === undefined || seedScript === null) {
    errors.push('seed-init-script-missing');
  } else if (typeof seedScript !== 'string' || seedScript.trim() === '') {
    errors.push('seed-init-script-invalid');
  } else if (Buffer.byteLength(seedScript, 'utf8') > 8 * 1024 * 1024) {
    errors.push('seed-init-script-too-large');
  } else if (/require\(\s*['"]node:/.test(seedScript) || /^\s*import\b[^\n]*\bfrom\s+['"]node:/m.test(seedScript)) {
    errors.push('seed-init-script-requires-node-builtin');
  }
  const domSpec = ownProp(s, 'domReadbackSpec');
  if (domSpec === undefined || domSpec === null) errors.push('dom-readback-spec-missing');
  else if (!isObjectRecord(domSpec)) errors.push('dom-readback-spec-invalid');
  else if (typeof ownProp(domSpec, 'gameId') === 'string' && ownProp(domSpec, 'gameId') !== gameId) {
    errors.push('dom-readback-spec-game-mismatch');
  }
  const assertions = ownProp(s, 'assertions');
  const declaredAssertions = getFormalAssertions(gameId);
  if (assertions === undefined || assertions === null) errors.push('assertions-missing');
  else if (!Array.isArray(assertions)) errors.push('assertions-invalid');
  else if (assertions.length === 0) errors.push('assertions-empty');
  else {
    const specList = sortedIdKindList(assertions, 'kind');
    const declList = sortedIdKindList(declaredAssertions, 'kind');
    if (specList === null || declList === null || JSON.stringify(specList) !== JSON.stringify(declList)) {
      errors.push('assertions-mismatch');
    }
  }
  const travelAssertions = ownProp(s, 'travelAssertions');
  const declaredTravel = getFormalTravelAssertions(gameId);
  if (travelAssertions === undefined || travelAssertions === null) errors.push('travel-assertions-missing');
  else if (!Array.isArray(travelAssertions)) errors.push('travel-assertions-invalid');
  else {
    const specList = sortedIdKindList(travelAssertions, 'mode');
    const declList = sortedIdKindList(declaredTravel, 'mode');
    if (specList === null || declList === null || JSON.stringify(specList) !== JSON.stringify(declList)) {
      errors.push('travel-assertions-mismatch');
    }
  }
  const scrollPlans = ownProp(s, 'scrollPlans');
  if (scrollPlans === undefined || scrollPlans === null) errors.push('scroll-plans-missing');
  else if (!isObjectRecord(scrollPlans)) errors.push('scroll-plans-invalid');
  else {
    const declaredPlans = traj.scrollPlans || {};
    for (const planId of Object.keys(declaredPlans)) {
      const declared = ownProp(declaredPlans, planId);
      const plan = ownProp(scrollPlans, planId);
      if (!isObjectRecord(plan)) {
        errors.push(`scroll-plans-missing:${planId}`);
        continue;
      }
      const declPositions = ownProp(declared, 'positions');
      const positions = ownProp(plan, 'positions');
      const positionsOk = Array.isArray(positions) && Array.isArray(declPositions)
        && positions.length === declPositions.length
        && positions.every((v, i) => typeof v === 'number' && Number.isFinite(v) && Math.abs(v - declPositions[i]) <= 1e-9);
      const expectedTravel = ownProp(plan, 'expectedTravelPx');
      const declaredTravelPx = ownProp(declared, 'expectedTravelPx');
      const travelOk = typeof expectedTravel === 'number' && Number.isFinite(expectedTravel)
        && Math.abs(expectedTravel - declaredTravelPx) <= 1e-9;
      if (ownProp(plan, 'id') !== planId || !positionsOk || !travelOk) {
        errors.push(`scroll-plans-mismatch:${planId}`);
      }
    }
    for (const key of Object.keys(scrollPlans)) {
      if (!Object.prototype.hasOwnProperty.call(declaredPlans, key)) {
        errors.push(`scroll-plans-mismatch:${key}`);
      }
    }
  }
  return { ok: errors.length === 0, gameId, trajectoryId: traj.id, errors };
}

// Build a deep-frozen formal game spec from the M350 consumer adapter (same
// step shape as tools/m2/trajectories.mjs; extra steps appended + validated).
export function buildFormalGameSpec(gameId, options = {}) {
  const opts = isObjectRecord(options) ? options : {};
  if (!M2_FORMAL_PREFERRED_GAMES.includes(gameId)) {
    throw new Error(`Unsupported M2 formal trajectory game ${gameId} (supported: ${M2_FORMAL_PREFERRED_GAMES.join(', ')})`);
  }
  const adapter = toFormalConsumerAdapter(gameId);
  const baseSteps = adapter.gameSpec.steps;
  const extraAll = ownProp(opts, 'extraSteps');
  const extra = isObjectRecord(extraAll) ? ownProp(extraAll, gameId) : undefined;
  const steps = Array.isArray(extra) ? [...baseSteps, ...extra] : baseSteps.slice();
  assertValidSteps(gameId, steps);
  const readyMap = ownProp(opts, 'readySelectors');
  const screenMap = ownProp(opts, 'screenSelectors');
  const readyOverride = isObjectRecord(readyMap) ? ownProp(readyMap, gameId) : undefined;
  const screenOverride = isObjectRecord(screenMap) ? ownProp(screenMap, gameId) : undefined;
  const built = snapshotData({
    id: gameId,
    entry: adapter.gameSpec.entry,
    readySelector: typeof readyOverride === 'string' ? readyOverride : adapter.gameSpec.readySelector,
    steps: steps.map((s) => snapshotData(s)),
    probes: adapter.gameSpec.probes.slice(),
    screenSelectors: (Array.isArray(screenOverride) ? screenOverride : adapter.gameSpec.screenSelectors).slice(),
    genericSelectors: adapter.gameSpec.genericSelectors.slice(),
    baseStepCount: baseSteps.length,
    extendedStepCount: steps.length,
    trajectorySource: FORMAL_TRAJECTORY_SOURCE,
    formalTrajectoryId: adapter.trajectoryId,
    trajectoryId: adapter.trajectoryId,
    seedInitScript: adapter.seedInitScript,
    seedReadbackGlobal: adapter.seedReadbackGlobal,
    domReadbackSpec: adapter.domReadbackSpec,
    assertions: adapter.assertions,
    travelAssertions: adapter.travelAssertions,
    scrollPlans: adapter.scrollPlans,
  });
  return deepFreeze(built);
}

// Seed init script selection for formal arms: default uses the spec sidecar
// verbatim; explicit numeric --seed overrides with seedInitScriptSource(n)
// (readback then reports the overridden seed and the fixed-seed assertion
// fails closed); seed:null disables seeding (readback missing -> fail closed).
export function resolveFormalSeedScript(spec, seedOption) {
  if (seedOption === null) return { script: null, source: 'disabled-by-seed-null' };
  if (seedOption !== undefined) {
    return { script: seedInitScriptSource(seedOption), source: `seedInitScriptSource(${String(seedOption)})` };
  }
  const sidecar = isObjectRecord(spec) ? ownProp(spec, 'seedInitScript') : undefined;
  if (typeof sidecar === 'string' && sidecar.trim() !== '') {
    return { script: sidecar, source: 'spec.seedInitScript' };
  }
  return { script: null, source: 'missing-spec-seedInitScript' };
}

// In-page helper registration (readSeedReadbackInPage +
// collectFormalDomReadbackInPage from M350) as one serializable init script.
export function buildFormalHelperScript() {
  const readSeedSrc = M2_FORMAL_ONLY_DOM_HELPERS.readSeedReadbackInPage;
  const collectDomSrc = M2_FORMAL_ONLY_DOM_HELPERS.collectFormalDomReadbackInPage;
  return `;(function(){try{globalThis.${FORMAL_DUAL_HELPERS_GLOBAL}={readSeed:(${readSeedSrc}),collectDom:(${collectDomSrc})};}catch(e){try{globalThis.__auditFormalDualHelpersInstallError=String(e&&e.stack?e.stack:e);}catch(e2){}}})();`;
}

export function formalDualReadSeedInPage() {
  try {
    const helpers = globalThis.__auditFormalDualHelpers;
    if (!helpers || typeof helpers.readSeed !== 'function') return null;
    const value = helpers.readSeed();
    return value && typeof value === 'object' ? value : null;
  } catch {
    return null;
  }
}

export function formalDualCollectDomReadbackInPage(spec) {
  try {
    const helpers = globalThis.__auditFormalDualHelpers;
    if (!helpers || typeof helpers.collectDom !== 'function') return null;
    const value = helpers.collectDom(spec);
    return value && typeof value === 'object' ? value : null;
  } catch {
    return null;
  }
}

// In-page extended driver for the frozen §7.2 JS scroll plan (same semantics
// as M358 formal-trajectories-smoke.mjs): set scrollTop to each target,
// reassert on every rAF until stable (minStableFrames) with at least
// reassertFrames reassertions, record measured scrollTop, reset to
// positions[0]. Returns measured positions even when the browser clamps
// scrollTop (the evaluator then fails closed).
export async function formalDualMeasureJsScrollInPage(plan) {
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
        result.error = `scrollTop assign failed: ${clipText(err, 200)}`;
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
    result.error = clipText(err, 300);
  }
  return result;
}

function findTravelAnchorStep(traj, segmentId) {
  const segments = Array.isArray(traj.segments) ? traj.segments : [];
  const idx = segments.findIndex((seg) => isObjectRecord(seg) && ownProp(seg, 'id') === segmentId);
  if (idx <= 0) return null;
  for (let i = idx - 1; i >= 0; i -= 1) {
    const seg = segments[i];
    if (!isObjectRecord(seg) || ownProp(seg, 'kind') !== 'steps') continue;
    const names = ownProp(seg, 'stepNames');
    if (Array.isArray(names) && names.length > 0) return names[names.length - 1];
  }
  return null;
}

// Resolve per-game extended travel drivers from the formal spec sidecars.
// The JS scroll plan runs at the last step of the steps-segment preceding its
// extended-driver segment (clash: hover-card); touch relies on an optional
// injectable per-arm travelPx driver (unmeasured by default -> fail closed).
export function buildFormalTravelPlan(gameId, spec) {
  if (!M2_FORMAL_PREFERRED_GAMES.includes(gameId)) return [];
  const traj = getFormalTrajectory(gameId);
  const specPlans = isObjectRecord(spec) && isObjectRecord(ownProp(spec, 'scrollPlans')) ? ownProp(spec, 'scrollPlans') : null;
  const domSpec = isObjectRecord(spec) && isObjectRecord(ownProp(spec, 'domReadbackSpec')) ? ownProp(spec, 'domReadbackSpec') : null;
  const plan = [];
  for (const ta of traj.travelAssertions) {
    const anchorStep = findTravelAnchorStep(traj, ownProp(ta, 'segment'));
    if (ownProp(ta, 'mode') === 'js-scrollTop') {
      const planId = ownProp(ta, 'planId');
      const scrollPlan = specPlans ? ownProp(specPlans, planId) : undefined;
      const scrollSel = domSpec ? ownProp(domSpec, 'scroll') : undefined;
      const selector = typeof scrollSel === 'string' && scrollSel ? scrollSel : null;
      const positions = isObjectRecord(scrollPlan) && Array.isArray(ownProp(scrollPlan, 'positions'))
        ? ownProp(scrollPlan, 'positions').slice()
        : null;
      const settle = isObjectRecord(scrollPlan) ? ownProp(scrollPlan, 'settle') : undefined;
      let missing = null;
      if (!anchorStep) missing = 'anchor-step-missing';
      else if (!positions) missing = 'scroll-plan-missing';
      else if (!selector) missing = 'scroll-selector-missing';
      plan.push({
        kind: 'js-scrollTop',
        assertionId: ownProp(ta, 'id'),
        segment: ownProp(ta, 'segment') || null,
        anchorStep: anchorStep || null,
        selector,
        positions,
        settle: isObjectRecord(settle) ? snapshotData(settle) : null,
        missing,
      });
    } else if (ownProp(ta, 'mode') === 'touch') {
      plan.push({
        kind: 'touch',
        assertionId: ownProp(ta, 'id'),
        segment: ownProp(ta, 'segment') || null,
        anchorStep: anchorStep || null,
        minTravelPxPerArm: ownProp(ta, 'minTravelPxPerArm'),
        missing: anchorStep ? null : 'anchor-step-missing',
      });
    }
  }
  return plan;
}

// ---------------------------------------------------------------------------
// Games, trajectory reuse/extension
// ---------------------------------------------------------------------------

export function normalizeGameIds(raw, fallback = DEFAULT_GAMES) {
  let source;
  if (raw === undefined || raw === null) source = fallback;
  else if (typeof raw === 'string') source = raw.split(',').map((s) => s.trim()).filter(Boolean);
  else if (Array.isArray(raw)) source = raw.map((s) => String(s).trim()).filter(Boolean);
  else throw new TypeError('games must be an array or comma-separated string');
  if (!source.length) throw new Error('games must list at least one game');
  const seen = new Set();
  const out = [];
  for (const id of source) {
    if (!M2_GAMES.includes(id)) throw new Error(`Unsupported game ${id} (supported: ${M2_GAMES.join(', ')})`);
    if (seen.has(id)) throw new Error(`Duplicate game ${id}`);
    seen.add(id);
    out.push(id);
  }
  return out;
}

// M392: buildGameSpec keeps the shared M310 GAME_STEPS contract verbatim
// (getGameSteps; used by M310 callers and formal-window-drivers.mjs for
// entry/readySelector). The runner's own default specs go through
// buildSweepGameSpec below, which uses the M372 sweep-safe trajectories
// (getSweepSteps): boxhead waits for any declared adaptive-quality tier width
// instead of tier0-only #stage[width="390"], and crossy-road ends on the
// paused #pause overlay without clicking standalone #pause-exit.
function assertLocalDualGame(gameId) {
  if (!M2_GAMES.includes(gameId)) {
    throw new Error(`Unsupported local dual-run game ${gameId} (supported: ${M2_GAMES.join(', ')})`);
  }
}

function buildLocalDualGameSpec(gameId, options, baseSteps) {
  const opts = isObjectRecord(options) ? options : {};
  const extraAll = ownProp(opts, 'extraSteps');
  const extra = isObjectRecord(extraAll) ? ownProp(extraAll, gameId) : undefined;
  const steps = Array.isArray(extra) ? [...baseSteps, ...extra] : baseSteps.slice();
  assertValidSteps(gameId, steps);
  const readyMap = ownProp(opts, 'readySelectors');
  const screenMap = ownProp(opts, 'screenSelectors');
  const readyOverride = isObjectRecord(readyMap) ? ownProp(readyMap, gameId) : undefined;
  const screenOverride = isObjectRecord(screenMap) ? ownProp(screenMap, gameId) : undefined;
  return deepFreeze({
    id: gameId,
    entry: GAME_ENTRY[gameId],
    readySelector: typeof readyOverride === 'string' ? readyOverride : (READY_SELECTORS[gameId] || ''),
    steps: steps.map((s) => ({ ...s })),
    probes: getGameProbes(gameId).slice(),
    screenSelectors: (Array.isArray(screenOverride) ? screenOverride : (SCREEN_SELECTORS[gameId] || [])).slice(),
    genericSelectors: (GAME_GENERIC_SELECTORS[gameId] || []).slice(),
    baseStepCount: baseSteps.length,
    extendedStepCount: steps.length,
  });
}

// Reuse M310 trajectories verbatim; optional extra steps are appended and the
// combined list is validated with the shared assertValidSteps guard.
export function buildGameSpec(gameId, options = {}) {
  assertLocalDualGame(gameId);
  return buildLocalDualGameSpec(gameId, options, getGameSteps(gameId));
}

// M392: sweep-safe default spec for runLocalDualRun/resolveGameSpecs. Same
// shape and validation as buildGameSpec, but base steps come from the M372
// getSweepSteps table so local/headless Chrome does not hit boxhead's tier0
// stage-lock timeout or crossy-road's standalone #pause-exit navigation.
export function buildSweepGameSpec(gameId, options = {}) {
  assertLocalDualGame(gameId);
  return buildLocalDualGameSpec(gameId, options, getSweepSteps(gameId));
}

function validateInjectedSpec(spec, index) {
  if (!isObjectRecord(spec)) throw new TypeError(`gameSpecs[${index}] must be a plain object`);
  const id = ownProp(spec, 'id');
  if (typeof id !== 'string' || !id) throw new TypeError(`gameSpecs[${index}].id must be a non-empty string`);
  const steps = ownProp(spec, 'steps');
  assertValidSteps(id, steps);
  const copySteps = [];
  for (let i = 0; i < steps.length; i += 1) copySteps.push({ ...steps[i] });
  const out = {
    id,
    entry: typeof ownProp(spec, 'entry') === 'string' && ownProp(spec, 'entry') ? ownProp(spec, 'entry') : (GAME_ENTRY[id] || 'index.html'),
    readySelector: typeof ownProp(spec, 'readySelector') === 'string' ? ownProp(spec, 'readySelector') : (READY_SELECTORS[id] || ''),
    steps: copySteps,
    probes: Array.isArray(ownProp(spec, 'probes')) ? ownProp(spec, 'probes').slice() : [],
    screenSelectors: Array.isArray(ownProp(spec, 'screenSelectors')) ? ownProp(spec, 'screenSelectors').slice() : [],
    genericSelectors: Array.isArray(ownProp(spec, 'genericSelectors')) ? ownProp(spec, 'genericSelectors').slice() : [],
    baseStepCount: copySteps.length,
    extendedStepCount: copySteps.length,
  };
  // M384: preserve the M350 consumer-adapter sidecars so an injected
  // formal-shaped spec drives the formal arm driver + evaluateFormalAssertions.
  for (const key of FORMAL_SPEC_COPY_KEYS) {
    if (!Object.prototype.hasOwnProperty.call(spec, key)) continue;
    const copied = snapshotData(ownProp(spec, key));
    if (copied !== undefined) out[key] = copied;
  }
  return deepFreeze(out);
}

function resolveGameSpecs(opts, games) {
  const injected = ownProp(opts, 'gameSpecs');
  const source = resolveTrajectorySource(opts);
  let specs;
  if (Array.isArray(injected)) {
    specs = injected.map((spec, i) => validateInjectedSpec(spec, i));
  } else if (source === FORMAL_TRAJECTORY_SOURCE) {
    for (const id of games) {
      if (!M2_FORMAL_PREFERRED_GAMES.includes(id)) {
        throw new Error(`Unsupported M2 formal trajectory game ${id} (supported: ${M2_FORMAL_PREFERRED_GAMES.join(', ')})`);
      }
    }
    const extraSteps = ownProp(opts, 'extraSteps');
    const readySelectors = ownProp(opts, 'readySelectors');
    const screenSelectors = ownProp(opts, 'screenSelectors');
    specs = games.map((id) => buildFormalGameSpec(id, { extraSteps, readySelectors, screenSelectors }));
  } else {
    const extraSteps = ownProp(opts, 'extraSteps');
    const readySelectors = ownProp(opts, 'readySelectors');
    const screenSelectors = ownProp(opts, 'screenSelectors');
    // M392: default local-dual-run specs use the M372 sweep-safe trajectories
    // (getSweepSteps), matching the M364/M385 formal sweep driver. buildGameSpec
    // keeps the shared M310 GAME_STEPS contract for M310 callers.
    specs = games.map((id) => buildSweepGameSpec(id, { extraSteps, readySelectors, screenSelectors }));
  }
  const byId = new Map();
  for (const spec of specs) {
    if (byId.has(spec.id)) throw new Error(`duplicate game spec for ${spec.id}`);
    byId.set(spec.id, spec);
  }
  const ordered = [];
  for (const id of games) {
    const spec = byId.get(id);
    if (!spec) throw new Error(`no game spec supplied for ${id}`);
    ordered.push(spec);
  }
  if (source === FORMAL_TRAJECTORY_SOURCE) {
    for (const spec of ordered) {
      if (!M2_FORMAL_PREFERRED_GAMES.includes(spec.id)) {
        throw new Error(`Unsupported M2 formal trajectory game ${spec.id} (supported: ${M2_FORMAL_PREFERRED_GAMES.join(', ')})`);
      }
    }
  }
  return ordered;
}

// ---------------------------------------------------------------------------
// Out-dir guard: never reports/ (out/ is the default; explicit non-reports
// temp dirs are allowed for tests/smoke but are never formal evidence)
// ---------------------------------------------------------------------------

function realpathForGuard(p) {
  const real = (target) => (typeof fs.realpathSync.native === 'function' ? fs.realpathSync.native(target) : fs.realpathSync(target));
  try {
    return real(p);
  } catch {
    let current = path.resolve(p);
    const tail = [];
    for (;;) {
      try {
        const base = real(current);
        return tail.length ? path.join(base, ...tail) : base;
      } catch {
        const parent = path.dirname(current);
        if (parent === current) return path.resolve(p);
        tail.unshift(path.basename(current));
        current = parent;
      }
    }
  }
}

function pathKey(p) {
  const resolved = path.resolve(p);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function isWithinDir(child, dir) {
  const rel = path.relative(pathKey(dir), pathKey(child));
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

export function resolveOutDir(outDir) {
  const resolved = path.resolve(outDir || DEFAULT_OUT_DIR);
  const reportsDir = realpathForGuard(path.join(AUDIT_ROOT, 'reports'));
  if (isWithinDir(realpathForGuard(resolved), reportsDir)) {
    throw new Error(`refusing to write under reports/ (out/ only): ${resolved}`);
  }
  return resolved;
}

function writeAtomic(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, text, 'utf8');
  fs.renameSync(tmp, file);
}

export function writeLocalDualOutputs(outDir, report, raw = null) {
  const safeOut = resolveOutDir(outDir);
  fs.mkdirSync(safeOut, { recursive: true });
  const files = [];
  const resultsPath = path.join(safeOut, 'optin-dual-run-results.json');
  writeAtomic(resultsPath, `${JSON.stringify(report, null, 2)}\n`);
  files.push(resultsPath);
  if (raw && Array.isArray(raw.rawTraces)) {
    const rawPath = path.join(safeOut, 'raw-traces.json');
    writeAtomic(rawPath, `${JSON.stringify({ schemaVersion: 'm2-optin-dual-run-raw/1', mission: 'M343', traces: raw.rawTraces }, null, 2)}\n`);
    files.push(rawPath);
  }
  if (report && report.p0) {
    const mdPath = path.join(safeOut, 'OPTIN-DUAL-RUN-REPORT.md');
    let md = renderOptInMarkdownReport(report.p0);
    if (report.formal) md += renderFormalEvaluationMarkdown(report.formal);
    writeAtomic(mdPath, md);
    files.push(mdPath);
  }
  return files;
}

// ---------------------------------------------------------------------------
// Bundle injection interface
// ---------------------------------------------------------------------------

export function validateOptInBundleScript(script) {
  if (typeof script !== 'string' || script.trim().length === 0) {
    return { ok: false, reason: 'bundle-script-missing-or-empty' };
  }
  const bytes = Buffer.byteLength(script, 'utf8');
  if (bytes > 8 * 1024 * 1024) return { ok: false, reason: 'bundle-script-too-large' };
  if (/require\(\s*['"]node:/.test(script)) return { ok: false, reason: 'bundle-script-requires-node-builtin' };
  if (/^\s*import\b[^\n]*\bfrom\s+['"]node:/m.test(script)) return { ok: false, reason: 'bundle-script-imports-node-builtin' };
  return {
    ok: true,
    sha256: crypto.createHash('sha256').update(script, 'utf8').digest('hex'),
    bytes,
  };
}

async function resolveBundleSpec(opts, games) {
  let script = ownProp(opts, 'bundleScript');
  let source = 'options.bundleScript';
  const buildBundle = ownProp(opts, 'buildBundle');
  if ((script === undefined || script === null) && typeof buildBundle === 'function') {
    source = 'options.buildBundle()';
    try {
      script = await buildBundle({ games: games.slice(), auditRoot: AUDIT_ROOT });
    } catch (err) {
      return { ok: false, reason: `buildBundle threw: ${clipText(err, 300)}`, source };
    }
  }
  if (script === undefined || script === null || script === '') {
    return { ok: false, reason: 'no audit bundle supplied', source: null };
  }
  const validation = validateOptInBundleScript(script);
  if (!validation.ok) {
    return { ok: false, reason: `invalid bundle script: ${validation.reason}`, source };
  }
  return { ok: true, script, source, sha256: validation.sha256, bytes: validation.bytes };
}

// ---------------------------------------------------------------------------
// .team/slots lease (1 slot, rename release, never chrome.lock)
// ---------------------------------------------------------------------------

export function isActiveSlotName(name) {
  const text = String(name == null ? '' : name);
  if (!text) return false;
  const lower = text.toLowerCase();
  if (lower === 'readme.md') return false;
  if (lower.startsWith('released')) return false;
  if (text.includes('.released-')) return false;
  if (lower.startsWith('v5-cleanup')) return false;
  return true;
}

export function readSlotOwner(slotPath) {
  try {
    const text = fs.readFileSync(slotPath, 'utf8');
    const match = text.match(/(?:^|\n)\s*owner\s*=\s*([^\n;]+)/);
    if (match) return match[1].trim();
    try {
      const parsed = JSON.parse(text);
      if (parsed && typeof parsed.owner === 'string') return parsed.owner;
    } catch { /* not JSON */ }
  } catch { /* unreadable */ }
  return null;
}

export function inspectTeamSlots(teamDir) {
  const slotsDir = path.join(teamDir, '.team', 'slots');
  const chromeLockPath = path.join(teamDir, '.team', 'chrome.lock');
  let activeSlots = [];
  try {
    activeSlots = fs.readdirSync(slotsDir).filter(isActiveSlotName).sort();
  } catch { activeSlots = []; }
  return {
    teamDir,
    slotsDir,
    chromeLockPath,
    chromeLockExists: fs.existsSync(chromeLockPath),
    activeSlots,
  };
}

// Main checkout root: `.team/` lives there, never inside a Tower worktree
// (audit AGENTS.md §5.2). Prefer git common dir parent; fall back to walking up.
export function resolveMainCheckoutRoot(cwd = process.cwd()) {
  try {
    const common = execFileSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], {
      cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 10000,
    }).trim();
    if (common) {
      const dir = path.resolve(path.dirname(common));
      if (fs.existsSync(path.join(dir, '.team'))) return dir;
    }
  } catch { /* fall through */ }
  let current = path.resolve(cwd);
  for (;;) {
    if (fs.existsSync(path.join(current, '.team'))) return current;
    const parent = path.dirname(current);
    if (parent === current) return null;
    current = parent;
  }
}

function slotContent({ owner, task, pid, startedAt }) {
  return `owner=${owner}\ntask=${task}\npid=${pid}\nstart=${startedAt}\n`;
}

// Acquire exactly ONE deterministic slot in <teamDir>/.team/slots. Fail-closed
// (no waiting by default): refuses when chrome.lock exists, when >= 2 active
// slots exist, when this owner already holds an active slot, or when the
// post-create recheck sees chrome.lock / >2 slots (then releases by rename).
export function acquireLocalSlot(options = {}) {
  const opts = isObjectRecord(options) ? options : {};
  const teamDir = ownProp(opts, 'teamDir');
  if (typeof teamDir !== 'string' || !teamDir) throw new TypeError('acquireLocalSlot requires teamDir');
  const owner = String(ownProp(opts, 'owner') || SLOT_OWNER_DEFAULT);
  const task = String(ownProp(opts, 'task') || 'M343-optin-dual-run');
  const pidRaw = ownProp(opts, 'pid');
  const pid = Number.isInteger(pidRaw) && pidRaw > 0 ? pidRaw : process.pid;
  const now = typeof ownProp(opts, 'now') === 'function' ? ownProp(opts, 'now') : () => Date.now();
  const team = inspectTeamSlots(teamDir);
  if (!fs.existsSync(team.slotsDir)) {
    return { ok: false, reason: `slots directory missing: ${team.slotsDir}`, owner, task, pid, chromeLockHeld: false };
  }
  if (team.chromeLockExists) {
    return {
      ok: false,
      reason: 'chrome.lock present (exclusive timing window; refusing to start a browser slot)',
      owner, task, pid, chromeLockHeld: false, chromeLockPath: team.chromeLockPath,
    };
  }
  if (team.activeSlots.length >= MAX_ACTIVE_SLOTS) {
    return {
      ok: false,
      reason: `active slots = ${team.activeSlots.length} (>= ${MAX_ACTIVE_SLOTS})`,
      owner, task, pid, chromeLockHeld: false, activeSlots: team.activeSlots,
    };
  }
  const sameOwner = team.activeSlots.find((name) => readSlotOwner(path.join(team.slotsDir, name)) === owner);
  if (sameOwner) {
    return {
      ok: false,
      reason: `owner ${owner} already holds an active slot (${sameOwner}); one slot per executor`,
      owner, task, pid, chromeLockHeld: false, activeSlots: team.activeSlots,
    };
  }
  const startedAtMs = now();
  const startedAt = new Date(startedAtMs).toISOString();
  const safeOwner = owner.replace(/[^A-Za-z0-9_-]/g, '-');
  const safeTask = task.replace(/[^A-Za-z0-9_-]/g, '-');
  let attempt = 0;
  let slotFile = `slot-${safeOwner}-${safeTask}-${pid}.lock`;
  let slotPath = path.join(team.slotsDir, slotFile);
  let fd = null;
  while (fd === null) {
    try {
      fd = fs.openSync(slotPath, 'wx');
    } catch (err) {
      if (err && err.code === 'EEXIST' && attempt < 5) {
        attempt += 1;
        slotFile = `slot-${safeOwner}-${safeTask}-${pid}-${attempt}.lock`;
        slotPath = path.join(team.slotsDir, slotFile);
        continue;
      }
      return { ok: false, reason: `slot create failed: ${clipText(err, 200)}`, owner, task, pid, chromeLockHeld: false };
    }
  }
  try {
    fs.writeFileSync(fd, slotContent({ owner, task, pid, startedAt }), 'utf8');
  } finally {
    fs.closeSync(fd);
  }
  const after = inspectTeamSlots(teamDir);
  if (after.chromeLockExists || after.activeSlots.length > MAX_ACTIVE_SLOTS) {
    const reason = after.chromeLockExists
      ? 'chrome.lock appeared while creating slot'
      : `active slots after create = ${after.activeSlots.length} (> ${MAX_ACTIVE_SLOTS})`;
    const released = releaseLocalSlot({ slotPath, owner, pid, now });
    return {
      ok: false, reason, owner, task, pid, chromeLockHeld: false,
      activeSlots: after.activeSlots, released: released.released === true,
    };
  }
  return {
    ok: true,
    teamDir,
    slotsDir: team.slotsDir,
    slotPath,
    slotFile,
    owner,
    task,
    pid,
    startedAtMs,
    startedAt,
    activeSlotsBefore: team.activeSlots.slice(),
    activeSlotsAfter: after.activeSlots.slice(),
    chromeLockHeld: false,
  };
}

// Release ONLY our own slot, ONLY by rename (never unlink/Remove-Item).
export function releaseLocalSlot(options = {}) {
  const opts = isObjectRecord(options) ? options : {};
  const slotPath = ownProp(opts, 'slotPath');
  if (typeof slotPath !== 'string' || !slotPath) throw new TypeError('releaseLocalSlot requires slotPath');
  const owner = String(ownProp(opts, 'owner') || SLOT_OWNER_DEFAULT);
  const pidRaw = ownProp(opts, 'pid');
  const pid = Number.isInteger(pidRaw) && pidRaw > 0 ? pidRaw : process.pid;
  const now = typeof ownProp(opts, 'now') === 'function' ? ownProp(opts, 'now') : () => Date.now();
  if (!fs.existsSync(slotPath)) {
    return { ok: true, released: false, reason: 'slot file already absent', lockExistsAfterRelease: false };
  }
  let text = null;
  try { text = fs.readFileSync(slotPath, 'utf8'); } catch { text = null; }
  const ownerPattern = new RegExp(`(?:^|\\n)\\s*owner\\s*=\\s*${owner.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*(?:\\r?\\n|$)`);
  const pidPattern = new RegExp(`(?:^|\\n)\\s*pid\\s*=\\s*${pid}\\s*(?:\\r?\\n|$)`);
  if (text === null || !ownerPattern.test(text) || !pidPattern.test(text)) {
    return {
      ok: false, released: false,
      reason: 'refusing to rename a slot not owned by this owner/pid',
      lockExistsAfterRelease: fs.existsSync(slotPath),
    };
  }
  const dir = path.dirname(slotPath);
  const base = path.basename(slotPath).replace(/\.lock$/i, '');
  const ts = now();
  let target = path.join(dir, `released-${base}-${ts}.lock`);
  let attempt = 0;
  while (fs.existsSync(target)) {
    attempt += 1;
    target = path.join(dir, `released-${base}-${ts}-${attempt}.lock`);
  }
  try {
    fs.renameSync(slotPath, target);
  } catch (err) {
    return {
      ok: false, released: false,
      reason: `rename failed: ${clipText(err, 200)}`,
      lockExistsAfterRelease: fs.existsSync(slotPath),
    };
  }
  const existsAfter = fs.existsSync(slotPath);
  return {
    ok: !existsAfter,
    released: true,
    releasedTo: target,
    releasedToBasename: path.basename(target),
    lockExistsAfterRelease: existsAfter,
  };
}

export function summarizeSlotHandle(handle) {
  if (!isObjectRecord(handle)) return { status: 'none', chromeLockHeld: false };
  const out = {
    status: handle.ok ? 'acquired' : 'unavailable',
    ok: handle.ok === true,
    owner: handle.owner || null,
    task: handle.task || null,
    slotFile: handle.slotFile || null,
    pid: handle.pid ?? null,
    startedAt: handle.startedAt || null,
    activeSlotsBefore: Array.isArray(handle.activeSlotsBefore) ? handle.activeSlotsBefore.slice() : null,
    activeSlotsAfter: Array.isArray(handle.activeSlotsAfter) ? handle.activeSlotsAfter.slice() : null,
    chromeLockHeld: false,
  };
  if (!handle.ok) {
    out.reason = handle.reason || null;
    out.activeSlots = Array.isArray(handle.activeSlots) ? handle.activeSlots.slice() : null;
  }
  return out;
}

// ---------------------------------------------------------------------------
// Local static server (read-only over games/<id>/site)
// ---------------------------------------------------------------------------

export function startStaticServer(rootByGame) {
  const stats = { requests: 0 };
  const server = http.createServer((req, res) => {
    stats.requests += 1;
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('method not allowed');
      return;
    }
    const raw = String(req.url || '/').split('?')[0];
    const parts = raw.split('/').filter(Boolean).map((p) => decodeURIComponent(p));
    const gameId = parts[0];
    const root = rootByGame[gameId];
    if (!root) { res.writeHead(404); res.end('unknown game'); return; }
    let rel = parts.slice(1).join('/');
    if (!rel) rel = 'index.html';
    const norm = path.posix.normalize(rel);
    if (norm.startsWith('..')) { res.writeHead(403); res.end('traversal'); return; }
    const abs = path.join(root, norm);
    try {
      let target = abs;
      if (fs.existsSync(target) && fs.statSync(target).isDirectory()) target = path.join(target, 'index.html');
      if (!fs.existsSync(target) || !fs.statSync(target).isFile()) {
        res.writeHead(404);
        res.end('not found');
        return;
      }
      const body = fs.readFileSync(target);
      res.writeHead(200, {
        'Content-Type': MIME[path.extname(target).toLowerCase()] || 'application/octet-stream',
        'Cache-Control': 'no-store',
      });
      if (req.method === 'HEAD') res.end();
      else res.end(body);
    } catch {
      res.writeHead(500);
      res.end('error');
    }
  });
  return new Promise((resolve, reject) => {
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({
        server,
        url: `http://127.0.0.1:${port}`,
        stats,
        close: () => new Promise((done) => {
          try { server.close(() => done()); } catch { done(); }
        }),
      });
    });
  });
}

// ---------------------------------------------------------------------------
// Playwright resolution (lazy, read-only reuse of the locked typora checkout)
// ---------------------------------------------------------------------------

export function loadLocalPlaywright(options = {}) {
  const opts = isObjectRecord(options) ? options : {};
  const env = isObjectRecord(ownProp(opts, 'env')) ? ownProp(opts, 'env') : process.env;
  const candidates = [];
  const explicit = ownProp(opts, 'typoraRoot');
  if (typeof explicit === 'string' && explicit) candidates.push(path.resolve(explicit));
  if (env && typeof env.AUDIT_TYPORA_ROOT === 'string' && env.AUDIT_TYPORA_ROOT) candidates.push(path.resolve(env.AUDIT_TYPORA_ROOT));
  // A Tower worktree sits under <main>/.tower/worktrees/<wt>; the locked
  // read-only typora checkout is a sibling of .team at the main checkout root.
  const mainRoot = resolveMainCheckoutRoot(ownProp(opts, 'cwd') || process.cwd());
  if (mainRoot) {
    candidates.push(path.resolve(mainRoot, 'typora-wt-audit'));
    candidates.push(path.resolve(mainRoot, 'typora'));
  }
  candidates.push(path.resolve(AUDIT_ROOT, '..', 'typora-wt-audit'));
  candidates.push(path.resolve(AUDIT_ROOT, '..', 'typora'));
  const tried = [];
  const seen = new Set();
  for (const root of candidates) {
    if (seen.has(root)) continue;
    seen.add(root);
    if (!fs.existsSync(path.join(root, 'package.json'))) { tried.push(`${root}: no package.json`); continue; }
    try {
      const pw = loadPlaywright({ typoraRoot: root });
      return {
        chromium: pw.playwright.chromium,
        info: { typoraRoot: root, playwrightVersion: pw.version || null, resolvedFrom: 'typora root (read-only reuse; no npm install)' },
      };
    } catch (err) {
      tried.push(`${root}: ${clipText(err, 160)}`);
    }
  }
  throw new Error(`local dual-run: unable to resolve playwright (read-only reuse). Tried: ${tried.join(' | ')}`);
}

// ---------------------------------------------------------------------------
// M384: formal trajectory arm driver (same driver semantics as
// optin-arm.mjs runTrajectoryArm + per-step DOM/seed readback + M371 collector)
// ---------------------------------------------------------------------------

export async function runFormalTrajectoryArm(options = {}) {
  const opts = isObjectRecord(options) ? options : {};
  const profile = armProfile(ownProp(opts, 'arm'));
  const game = ownProp(opts, 'game');
  const browser = ownProp(opts, 'browser');
  const payload = isObjectRecord(ownProp(opts, 'payload')) ? opts.payload : {};
  const log = typeof ownProp(opts, 'log') === 'function' ? opts.log : () => {};
  if (!game || typeof game !== 'object' || typeof game.id !== 'string' || !game.id) {
    throw new TypeError('runFormalTrajectoryArm: game.id is required');
  }
  if (!Array.isArray(game.steps)) throw new TypeError('runFormalTrajectoryArm: game.steps must be an array');
  if (!browser || typeof browser.newContext !== 'function') {
    throw new TypeError('runFormalTrajectoryArm: browser.newContext is required (inject a Playwright-shaped or fake driver)');
  }
  const arm = profile.arm;
  const travelPlan = Array.isArray(ownProp(opts, 'travelPlan')) ? ownProp(opts, 'travelPlan') : [];
  const measureTravel = ownProp(opts, 'measureTravel') !== false;
  const measureTouchTravel = typeof ownProp(opts, 'measureTouchTravel') === 'function' ? ownProp(opts, 'measureTouchTravel') : null;
  log(`formal arm start game=${game.id} arm=${arm} steps=${game.steps.length}`);
  const viewportRaw = isObjectRecord(ownProp(payload, 'viewport')) ? ownProp(payload, 'viewport') : M2_VIEWPORT;
  const viewport = {
    width: Number(ownProp(viewportRaw, 'width')) || M2_VIEWPORT.width,
    height: Number(ownProp(viewportRaw, 'height')) || M2_VIEWPORT.height,
    deviceScaleFactor: Number(ownProp(viewportRaw, 'deviceScaleFactor')) || 1,
  };
  const context = await browser.newContext({ viewport: { width: viewport.width, height: viewport.height }, deviceScaleFactor: viewport.deviceScaleFactor });
  if (!context || typeof context.newPage !== 'function') throw new TypeError('runFormalTrajectoryArm: newContext() returned no newPage()');
  const pageErrors = [];
  const consoleErrors = [];
  let currentStep = null;
  let page = null;
  const steps = [];
  let flowError = null;
  let eventTapRaw = null;
  let optInRaw = null;
  let collector = null;
  let collectorOutcome = null;
  let bootSeedReadback = null;
  let lastStepSeedReadback = null;
  const domReadbackMissingSteps = [];
  const seedReadbackFailedSteps = [];
  const armTravel = {};
  const armTravelPx = {};
  const travelDiagnostics = { measured: {}, assertions: {}, touch: {} };
  const ready = { selector: typeof ownProp(game, 'readySelector') === 'string' && ownProp(game, 'readySelector') ? ownProp(game, 'readySelector') : null, ok: false, error: null };
  try {
    page = await context.newPage();
    if (typeof page.on === 'function') {
      page.on('pageerror', (err) => {
        if (pageErrors.length < 50) pageErrors.push({ message: clipText(err, 400), atStep: currentStep });
      });
      page.on('console', (msg) => {
        try {
          if (msg && typeof msg.type === 'function' && msg.type() === 'error' && consoleErrors.length < 50) {
            consoleErrors.push({ message: clipText(typeof msg.text === 'function' ? msg.text() : '', 400), atStep: currentStep });
          }
        } catch { /* ignore */ }
      });
    }
    // M371 wiring preserved: attach the five-channel collector right after
    // newPage and BEFORE any addInitScript; unmeasured channels stay absent.
    const attachedCollector = await attachOptinArmPageErrorCollector(page, context);
    collector = attachedCollector.collector;
    if (attachedCollector.error) {
      collectorOutcome = buildOptinUnavailableCollectorOutcome('attach-failed', attachedCollector.error, 'legacy');
      log(`collector attach FAIL game=${game.id} arm=${arm} stage=${attachedCollector.error.stage} code=${attachedCollector.error.code} msg=${clipText(attachedCollector.error.message, 160)}`);
    }
    // Formal seed init script (M350 seedInitScriptSource readback global),
    // then the readback helper registration, then opt-in bundle (opt-in arms
    // only) BEFORE the event tap, then snapshot fn (same relative order as
    // runTrajectoryArm: seed -> [bundle] -> event-tap -> snapshot).
    const seedScript = ownProp(payload, 'formalSeedScript');
    if (typeof seedScript === 'string' && seedScript) await page.addInitScript(seedScript);
    const helperScript = ownProp(payload, 'formalHelperScript');
    if (typeof helperScript === 'string' && helperScript) await page.addInitScript(helperScript);
    if (profile.injectOptInBundle) {
      const bundleScript = ownProp(payload, 'bundleScript');
      if (typeof bundleScript !== 'string' || bundleScript.trim() === '') {
        throw new Error('opt-in arm requires payload.bundleScript (audit bundle injection point)');
      }
      await page.addInitScript(bundleScript);
    }
    const eventTapOpt = ownProp(payload, 'eventTapScript');
    const eventTapScript = typeof eventTapOpt === 'string' && eventTapOpt
      ? eventTapOpt
      : eventTapInitScriptSource(isObjectRecord(ownProp(payload, 'eventTapOptions')) ? ownProp(payload, 'eventTapOptions') : {});
    await page.addInitScript(eventTapScript);
    const snapshotScript = ownProp(payload, 'snapshotScript');
    if (typeof snapshotScript !== 'string' || !snapshotScript) {
      throw new Error('runFormalTrajectoryArm: payload.snapshotScript is required');
    }
    await page.addInitScript(`globalThis.__m2SnapshotFn = ${snapshotScript};`);
    const serverUrl = ownProp(payload, 'serverUrl');
    if (typeof serverUrl !== 'string' || !serverUrl) throw new Error('runFormalTrajectoryArm: payload.serverUrl is required');
    const entry = typeof ownProp(game, 'entry') === 'string' && ownProp(game, 'entry') ? ownProp(game, 'entry') : 'index.html';
    const url = `${String(serverUrl).replace(/\/+$/, '')}/${game.id}/${entry}`;
    const timeoutRaw = Number(ownProp(payload, 'stepTimeoutMs'));
    const timeoutMs = Number.isFinite(timeoutRaw) ? Math.max(1000, Math.min(120000, Math.floor(timeoutRaw))) : 20000;
    log(`goto ${url}`);
    await withStepTimeout(page.goto(url, { waitUntil: 'load', timeout: 90000 }), 95000, `goto(${game.id})`);
    log(`goto done game=${game.id} arm=${arm}`);
    await page.waitForTimeout(800);
    const readySelector = ownProp(game, 'readySelector');
    if (typeof readySelector === 'string' && readySelector) {
      try {
        await page.waitForSelector(readySelector, { state: 'visible', timeout: 30000 });
        ready.ok = true;
        log(`ready game=${game.id} arm=${arm} selector=${readySelector}`);
      } catch (err) {
        ready.error = clipText(err, 300);
        log(`ready WAIT FAIL game=${game.id} arm=${arm} selector=${readySelector}: ${ready.error}`);
      }
    } else {
      ready.ok = true;
    }
    try {
      const boot = await withStepTimeout(page.evaluate(formalDualReadSeedInPage), 30000, `bootSeed(${game.id}/${arm})`);
      bootSeedReadback = isObjectRecord(boot) ? snapshotData(boot) : null;
    } catch {
      bootSeedReadback = null;
    }
    const domReadbackSpec = isObjectRecord(ownProp(payload, 'formalDomReadbackSpec')) ? ownProp(payload, 'formalDomReadbackSpec') : null;
    for (let i = 0; i < game.steps.length; i += 1) {
      const readyStep = ownProp(game.steps, i);
      const rec = {
        index: i,
        name: ownProp(readyStep, 'name'),
        action: ownProp(readyStep, 'action'),
        ok: true,
      };
      currentStep = rec.name;
      log(`step ${i}/${game.steps.length} ${rec.name} (${rec.action}) game=${game.id} arm=${arm}`);
      try {
        await executeStepAction(page, readyStep, timeoutMs);
        try {
          const settleResult = await withStepTimeout(page.evaluate(settleWaitInPage, SETTLE_EVALUATE_MS), SETTLE_EVALUATE_MS + 1500, `settle(${rec.name})`);
          if (settleResult && settleResult.timedOut) {
            rec.settleTimedOut = true;
            rec.settleTimedOutCount = settleResult.timedOutCount || 1;
            log(`settle TIMEOUT ${rec.name} count=${rec.settleTimedOutCount}`);
          }
        } catch (err) {
          rec.settleError = clipText(err, 200);
          log(`settle FAIL ${rec.name} (${rec.settleError.slice(0, 160)}); snapshotting anyway`);
        }
        await page.waitForTimeout(80);
      } catch (err) {
        rec.ok = false;
        rec.error = { message: clipText(err, 500) };
        log(`step FAIL ${rec.name}: ${rec.error.message.slice(0, 200)}`);
      }
      try {
        const seekResult = await withStepTimeout(page.evaluate(seekInfiniteInPage), 8000, `seek(${rec.name})`);
        if (seekResult && seekResult.pending) {
          rec.seekPending = seekResult.pending;
          log(`seek PENDING ${rec.name} pending=${seekResult.pending}`);
        }
      } catch (err) {
        rec.seekError = clipText(err, 200);
        log(`seek FAIL ${rec.name} (${rec.seekError.slice(0, 160)}); snapshotting anyway`);
      }
      try {
        try {
          const snapshotSpec = {
            rootSelector: 'body',
            screenSelectors: Array.isArray(ownProp(game, 'screenSelectors')) ? game.screenSelectors : [],
            probeNames: Array.isArray(ownProp(game, 'probes')) ? game.probes : [],
            genericSelectors: Array.isArray(ownProp(game, 'genericSelectors')) ? game.genericSelectors : [],
          };
          rec.snapshot = await withStepTimeout(page.evaluate(evaluateSnapshotInPage, snapshotSpec), 30000, `snapshot(${rec.name})`);
        } catch (err) {
          rec.ok = false;
          rec.error = rec.error || { message: clipText(err, 500) };
          rec.snapshot = { error: clipText(err, 300) };
          log(`snapshot FAIL ${rec.name}: ${rec.snapshot.error.slice(0, 200)}`);
        }
        // Direct DOM readback (src of truth for hasModal sheet geometry / HUD
        // canvas rect / truncated snapshot facts) while animations are pinned.
        if (domReadbackSpec) {
          try {
            const rb = await withStepTimeout(page.evaluate(formalDualCollectDomReadbackInPage, domReadbackSpec), 30000, `domReadback(${rec.name})`);
            if (isObjectRecord(rb)) {
              rec.domReadback = snapshotData(rb);
            } else {
              rec.ok = false;
              rec.domReadbackError = 'domReadback returned no object';
              domReadbackMissingSteps.push(rec.name);
              log(`domReadback FAIL ${rec.name}: ${rec.domReadbackError}`);
            }
          } catch (err) {
            rec.ok = false;
            rec.domReadbackError = clipText(err, 400);
            domReadbackMissingSteps.push(rec.name);
            log(`domReadback FAIL ${rec.name}: ${rec.domReadbackError.slice(0, 200)}`);
          }
        } else {
          rec.ok = false;
          rec.domReadbackError = 'domReadback spec missing from formal spec';
          domReadbackMissingSteps.push(rec.name);
          log(`domReadback FAIL ${rec.name}: ${rec.domReadbackError}`);
        }
        // Seed readback (M350 readSeedReadbackInPage global; never consumes RNG).
        let stepSeed = null;
        try {
          const sr = await withStepTimeout(page.evaluate(formalDualReadSeedInPage), 30000, `seedReadback(${rec.name})`);
          if (isObjectRecord(sr)) {
            const copy = snapshotData(sr);
            rec.seedReadback = copy;
            const verified = verifySeedReadback(copy, expectedSeedReadback(FORMAL_TRAJECTORY_SEED));
            rec.seedReadbackOk = verified.ok === true;
            if (verified.ok !== true) {
              rec.seedReadbackProblems = verified.problems.slice(0, 8);
              seedReadbackFailedSteps.push(rec.name);
            }
            stepSeed = copy;
          } else {
            rec.seedReadback = null;
            rec.seedReadbackOk = false;
            rec.seedReadbackProblems = ['seed readback missing'];
            seedReadbackFailedSteps.push(rec.name);
          }
        } catch (err) {
          rec.seedReadback = null;
          rec.seedReadbackOk = false;
          rec.seedReadbackProblems = [clipText(err, 300)];
          seedReadbackFailedSteps.push(rec.name);
        }
        lastStepSeedReadback = stepSeed;
      } finally {
        try { await withStepTimeout(page.evaluate(resumeInfiniteInPage), 5000, `resume(${rec.name})`); } catch { /* ignore */ }
      }
      // Extended travel drivers (clash extended-driver segments) run after
      // the step's readbacks/resume, mirroring M358 smoke ordering.
      const travelAtStep = travelPlan.filter((tp) => tp && tp.anchorStep === rec.name);
      for (const tp of travelAtStep) {
        if (tp.kind === 'touch') {
          if (!measureTravel) {
            travelDiagnostics.touch[tp.assertionId] = { measured: false, reason: 'travel measurement disabled by option (measureTravel=false)' };
            continue;
          }
          if (tp.missing) {
            travelDiagnostics.touch[tp.assertionId] = { measured: false, reason: `travel plan invalid: ${tp.missing}` };
            continue;
          }
          if (!measureTouchTravel) {
            travelDiagnostics.touch[tp.assertionId] = {
              measured: false,
              reason: 'no touch travel driver supplied (CDP touch travel is not implemented in local dual-run; unmeasured fails closed)',
            };
            continue;
          }
          try {
            const hookResult = await withStepTimeout(Promise.resolve(measureTouchTravel({
              gameId: game.id,
              arm,
              assertionId: tp.assertionId,
              segment: tp.segment,
              stepName: rec.name,
              page,
              context,
            })), 30000, `touchTravel(${tp.assertionId})`);
            const px = isObjectRecord(hookResult) ? ownProp(hookResult, 'travelPx') : hookResult;
            if (typeof px === 'number' && Number.isFinite(px) && px > 0) {
              armTravelPx[tp.assertionId] = px;
              travelDiagnostics.touch[tp.assertionId] = { measured: true, travelPx: px };
            } else {
              travelDiagnostics.touch[tp.assertionId] = { measured: false, reason: `touch travel driver returned invalid travelPx=${String(px)}` };
            }
          } catch (err) {
            travelDiagnostics.touch[tp.assertionId] = { measured: false, reason: `touch travel driver threw: ${clipText(err, 300)}` };
            log(`touchTravel FAIL ${tp.assertionId}: ${clipText(err, 200)}`);
          }
        } else if (tp.kind === 'js-scrollTop') {
          if (!measureTravel) {
            travelDiagnostics.assertions[tp.assertionId] = { measured: false, reason: 'travel measurement disabled by option (measureTravel=false)' };
            continue;
          }
          if (tp.missing || !Array.isArray(tp.positions) || !tp.selector) {
            travelDiagnostics.assertions[tp.assertionId] = { measured: false, reason: `travel plan invalid: ${tp.missing || 'invalid-plan'}` };
            continue;
          }
          try {
            const settleCfg = isObjectRecord(tp.settle) ? tp.settle : {};
            const planPayload = {
              selector: tp.selector,
              positions: tp.positions.slice(),
              reassertFrames: Number.isInteger(settleCfg.reassertFrames) && settleCfg.reassertFrames > 0 ? settleCfg.reassertFrames : 4,
              minStableFrames: Number.isInteger(settleCfg.minStableRaf) && settleCfg.minStableRaf > 0 ? settleCfg.minStableRaf : 3,
            };
            const jsPlan = await withStepTimeout(page.evaluate(formalDualMeasureJsScrollInPage, planPayload), 30000, `jsScrollPlan(${tp.assertionId})`);
            const jsCopy = snapshotData(jsPlan);
            if (jsCopy && jsCopy.ok === true && Array.isArray(jsCopy.positions)) {
              armTravel[tp.assertionId] = { positions: jsCopy.positions.slice() };
              travelDiagnostics.measured[tp.assertionId] = jsCopy;
              travelDiagnostics.assertions[tp.assertionId] = { measured: true, detail: jsCopy };
            } else {
              travelDiagnostics.measured[tp.assertionId] = jsCopy === undefined ? null : jsCopy;
              travelDiagnostics.assertions[tp.assertionId] = {
                measured: false,
                reason: `jsScrollPlan not ok: ${jsCopy && jsCopy.error ? jsCopy.error : 'missing positions'}`,
              };
            }
          } catch (err) {
            travelDiagnostics.assertions[tp.assertionId] = { measured: false, reason: `jsScrollPlan failed: ${clipText(err, 400)}` };
            log(`jsScrollPlan FAIL ${tp.assertionId}: ${clipText(err, 200)}`);
          }
        }
      }
      steps.push(rec);
      if (rec.ok) log(`step ok ${rec.name} game=${game.id} arm=${arm}`);
    }
    currentStep = null;
    log(`formal arm done game=${game.id} arm=${arm} steps=${steps.length}`);
  } catch (err) {
    flowError = clipText(err && err.stack ? err.stack : err, 800);
  } finally {
    if (page) {
      try {
        eventTapRaw = await withStepTimeout(page.evaluate(readEventTapInPage), 15000, `readEventTap(${game.id}/${arm})`);
      } catch (err) {
        eventTapRaw = { installed: false, version: null, order: 0, dropped: 0, events: [], error: clipText(err, 400) };
      }
      try {
        optInRaw = await withStepTimeout(page.evaluate(readOptinReadbackInPage), 15000, `readOptIn(${game.id}/${arm})`);
      } catch (err) {
        optInRaw = { installed: false, installError: clipText(err, 400), tierCounts: null, fallbackEventsByReason: null, stats: null };
      }
      if (collector) {
        try {
          collectorOutcome = await withStepTimeout(
            finalizeOptinArmPageErrorCollector(collector),
            20000,
            `collector(${game.id}/${arm})`,
          );
        } catch (err) {
          try { collector.detach(); } catch { /* best effort */ }
          collectorOutcome = buildOptinUnavailableCollectorOutcome(
            'collect-failed',
            { stage: 'collect', code: 'collect-failed', message: clipText(err, 300) },
            'legacy',
          );
        }
        if (collectorOutcome.unmeasuredChannels.length > 0) {
          log(`collector channels game=${game.id} arm=${arm} status=${collectorOutcome.status} measured=${collectorOutcome.measuredChannels.join(',') || 'none'} unmeasured=${collectorOutcome.unmeasuredChannels.join(',')}`);
        }
      }
    } else {
      eventTapRaw = { installed: false, version: null, order: 0, dropped: 0, events: [], error: 'no page created' };
      optInRaw = { installed: false, installError: 'no page created', tierCounts: null, fallbackEventsByReason: null, stats: null };
    }
    if (!collectorOutcome) collectorOutcome = buildOptinUnavailableCollectorOutcome('not-attached', null, 'legacy');
    try { await context.close(); } catch { /* ignore */ }
  }
  for (const tp of travelPlan) {
    if (!tp) continue;
    if (tp.kind === 'touch' && !travelDiagnostics.touch[tp.assertionId]) {
      travelDiagnostics.touch[tp.assertionId] = {
        measured: false,
        reason: tp.missing ? `travel plan invalid: ${tp.missing}` : (!measureTravel ? 'travel measurement disabled by option (measureTravel=false)' : 'touch travel driver not invoked'),
      };
    }
    if (tp.kind === 'js-scrollTop' && !travelDiagnostics.assertions[tp.assertionId]) {
      travelDiagnostics.assertions[tp.assertionId] = {
        measured: false,
        reason: tp.missing ? `travel plan invalid: ${tp.missing}` : (!measureTravel ? 'travel measurement disabled by option (measureTravel=false)' : 'js scroll plan not invoked'),
      };
    }
  }
  const eventTap = snapshotData(eventTapRaw) || { installed: false, version: null, order: 0, dropped: 0, events: [], error: 'event tap readback missing' };
  const optInReadback = snapshotData(optInRaw) || { installed: false, installError: 'opt-in readback missing', tierCounts: null, fallbackEventsByReason: null, stats: null };
  const verdict = optinArmVerdict(arm, optInReadback);
  const completedArm = flowError == null && steps.length === game.steps.length;
  const collectorResult = collectorOutcome || buildOptinUnavailableCollectorOutcome('not-attached', null, 'legacy');
  const trace = {
    gameId: game.id,
    arm,
    role: profile.role,
    steps,
    pageErrors: pageErrors.slice(),
    consoleErrors: consoleErrors.slice(),
    flowError,
    completedArm,
    expectedSteps: game.steps.length,
    eventTap,
    optInReadback,
    optInInstall: verdict,
    optInStats: verdict.ok && verdict.installStatus === 'installed'
      ? { tierCounts: verdict.tierCounts, fallbackEventsByReason: verdict.fallbackEventsByReason, stats: verdict.stats }
      : null,
    optInArmOk: verdict.ok,
    installStatus: verdict.installStatus,
    installError: verdict.installError,
    trajectorySource: FORMAL_TRAJECTORY_SOURCE,
    trajectoryId: typeof ownProp(game, 'formalTrajectoryId') === 'string' && ownProp(game, 'formalTrajectoryId')
      ? ownProp(game, 'formalTrajectoryId')
      : (typeof ownProp(game, 'trajectoryId') === 'string' && ownProp(game, 'trajectoryId') ? ownProp(game, 'trajectoryId') : null),
    seedInitScriptSource: typeof ownProp(payload, 'formalSeedScriptSource') === 'string' ? ownProp(payload, 'formalSeedScriptSource') : null,
    ready: snapshotData(ready),
    bootSeedReadback,
    seedReadback: lastStepSeedReadback,
    domReadbackMissingSteps: domReadbackMissingSteps.slice(),
    seedReadbackFailedSteps: seedReadbackFailedSteps.slice(),
    travel: snapshotData(armTravel) || {},
    travelPx: snapshotData(armTravelPx) || {},
    travelDiagnostics: snapshotData(travelDiagnostics) || { measured: {}, assertions: {}, touch: {} },
  };
  for (const name of M2_OPTIN_PAGEERROR_CHANNELS) {
    if (Object.prototype.hasOwnProperty.call(collectorResult.traceChannels, name)) {
      const copied = snapshotData(collectorResult.traceChannels[name]);
      if (copied !== undefined) trace[name] = copied;
    }
  }
  trace.pageErrorCollector = buildOptinPageErrorCollectorMetadata(collectorResult);
  return trace;
}

// ---------------------------------------------------------------------------
// M384: formal assertion evaluation over the four ABBA arm traces
// ---------------------------------------------------------------------------

function collectArmTravelPx(trace, assertionId) {
  const map = isObjectRecord(trace) ? ownProp(trace, 'travelPx') : undefined;
  const value = isObjectRecord(map) ? ownProp(map, assertionId) : undefined;
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : null;
}

// Build the evaluateFormalAssertions(gameId, runResult) input from one arm
// trace (plus game-level travel pair values for touch). Incomplete arms omit
// pageErrors so the evaluator treats pageErrors as unknown (never a fake zero).
export function buildFormalArmRunResult(trace, travelMap = {}) {
  const source = isObjectRecord(trace) ? trace : {};
  const stepsRaw = Array.isArray(ownProp(source, 'steps')) ? ownProp(source, 'steps') : [];
  const steps = [];
  const domReadbacks = {};
  for (let i = 0; i < stepsRaw.length; i += 1) {
    const s = stepsRaw[i];
    if (!isObjectRecord(s)) {
      steps.push({ name: '', ok: false });
      continue;
    }
    const name = ownProp(s, 'name');
    const out = { name, ok: ownProp(s, 'ok') !== false };
    const snap = ownProp(s, 'snapshot');
    if (snap !== undefined) out.snapshot = snapshotData(snap);
    const rb = ownProp(s, 'domReadback');
    if (isObjectRecord(rb)) {
      const copied = snapshotData(rb);
      out.domReadback = copied;
      if (typeof name === 'string' && name) domReadbacks[name] = copied;
    }
    steps.push(out);
  }
  const seedRaw = ownProp(source, 'seedReadback');
  const runResult = {
    steps,
    domReadbacks,
    seedReadback: seedRaw === undefined ? null : snapshotData(seedRaw),
    travel: isObjectRecord(travelMap) ? (snapshotData(travelMap) || {}) : {},
  };
  const flow = ownProp(source, 'flowError');
  const completed = ownProp(source, 'completedArm') === true && (flow === null || flow === undefined || flow === '');
  const pe = ownProp(source, 'pageErrors');
  if (completed && Array.isArray(pe)) runResult.pageErrors = snapshotData(pe);
  const boot = ownProp(source, 'bootSeedReadback');
  if (boot !== undefined && boot !== null) runResult.boot = { seedReadback: snapshotData(boot) };
  return runResult;
}

function formalArmPreflightErrors(arm, trace, traj) {
  const errors = [];
  if (!isObjectRecord(trace)) return [`missing-trace:${arm}`];
  const flow = ownProp(trace, 'flowError');
  if (typeof flow === 'string' && flow.trim() !== '') errors.push(`flow-error:${arm}`);
  if (ownProp(trace, 'completedArm') !== true) errors.push(`incomplete-arm:${arm}`);
  const steps = Array.isArray(ownProp(trace, 'steps')) ? ownProp(trace, 'steps') : [];
  if (steps.length !== traj.steps.length) errors.push(`step-count-mismatch:${arm}:${steps.length}/${traj.steps.length}`);
  const domMissing = [];
  const seedFailed = [];
  const stepFailures = [];
  for (let i = 0; i < steps.length; i += 1) {
    const s = steps[i];
    if (!isObjectRecord(s)) {
      stepFailures.push(`#${i}`);
      continue;
    }
    const rawName = ownProp(s, 'name');
    const name = typeof rawName === 'string' && rawName ? rawName : `#${i}`;
    if (!isObjectRecord(ownProp(s, 'domReadback'))) domMissing.push(name);
    if (ownProp(s, 'seedReadbackOk') !== true) seedFailed.push(name);
    const settleErr = ownProp(s, 'settleError');
    const seekErr = ownProp(s, 'seekError');
    const snap = ownProp(s, 'snapshot');
    const snapErr = isObjectRecord(snap) ? ownProp(snap, 'error') : null;
    if ((typeof settleErr === 'string' && settleErr.trim() !== '')
      || (typeof seekErr === 'string' && seekErr.trim() !== '')
      || (typeof snapErr === 'string' && snapErr.trim() !== '')
      || !isObjectRecord(snap)
      || ownProp(s, 'ok') === false) {
      stepFailures.push(name);
    }
  }
  const extraDom = Array.isArray(ownProp(trace, 'domReadbackMissingSteps')) ? ownProp(trace, 'domReadbackMissingSteps') : [];
  const allDom = [...new Set([...domMissing, ...extraDom.filter((n) => typeof n === 'string' && n)])];
  if (allDom.length) errors.push(`dom-readback-missing:${arm}:${allDom.join(',')}`);
  const extraSeed = Array.isArray(ownProp(trace, 'seedReadbackFailedSteps')) ? ownProp(trace, 'seedReadbackFailedSteps') : [];
  const allSeed = [...new Set([...seedFailed, ...extraSeed.filter((n) => typeof n === 'string' && n)])];
  if (allSeed.length) errors.push(`seed-readback-failed:${arm}:${allSeed.join(',')}`);
  const allSteps = [...new Set(stepFailures)];
  if (allSteps.length) errors.push(`step-failed:${arm}:${allSteps.join(',')}`);
  if (!isObjectRecord(ownProp(trace, 'seedReadback'))) errors.push(`seed-readback-final-missing:${arm}`);
  return errors;
}

// Evaluate every declared M350 formal assertion (including travel assertions)
// for one game across all four ABBA arm traces via evaluateFormalAssertions.
// Fail-closed: missing trace / incomplete arm / missing sidecar / missing DOM
// or seed readback / unmeasured JS or touch travel / failed assertion all
// force ok=false; the returned object is a deep-frozen copy.
export function evaluateFormalDualGame(input = {}) {
  const spec = isObjectRecord(input) ? input : {};
  const gameId = ownProp(spec, 'gameId');
  const sidecarErrorsRaw = ownProp(spec, 'sidecarErrors');
  const sidecarErrors = Array.isArray(sidecarErrorsRaw) ? sidecarErrorsRaw.filter((e) => typeof e === 'string' && e) : [];
  const armsInput = isObjectRecord(ownProp(spec, 'arms')) ? ownProp(spec, 'arms') : {};
  if (!M2_FORMAL_PREFERRED_GAMES.includes(gameId)) {
    return deepFreeze(snapshotData({
      gameId: typeof gameId === 'string' ? gameId : null,
      trajectoryId: null,
      ok: false,
      sidecarErrors: sidecarErrors.slice(),
      errors: [...new Set([...sidecarErrors, `unsupported-formal-game:${String(gameId)}`])],
      arms: {},
      stats: {
        armsEvaluated: 0, armsPassed: 0, armsFailed: 0,
        totalArmAssertions: 0, passedArmAssertions: 0, failedArmAssertions: 0,
        failedAssertionIds: [],
      },
      travel: { touchArms: {}, touchPairs: {}, jsScrollTop: {} },
      readback: { arms: {} },
      evaluationSchemaVersion: M2_FORMAL_EVALUATION_SCHEMA_VERSION,
    }));
  }
  const traj = getFormalTrajectory(gameId);
  const declaredTotal = traj.assertions.length + traj.travelAssertions.length;
  const armTraces = {};
  for (const arm of OPTIN_DUAL_ARMS) {
    const t = ownProp(armsInput, arm);
    armTraces[arm] = isObjectRecord(t) ? t : null;
  }
  const gameErrors = [...sidecarErrors];
  const touchPairs = {};
  const touchArmValues = {};
  for (const ta of traj.travelAssertions) {
    const taId = ownProp(ta, 'id');
    if (ownProp(ta, 'mode') !== 'touch') continue;
    const minPx = ownProp(ta, 'minTravelPxPerArm');
    const perArm = {};
    for (const arm of OPTIN_DUAL_ARMS) {
      const px = collectArmTravelPx(armTraces[arm], taId);
      perArm[arm] = px;
      if (px === null) gameErrors.push(`touch-travel-unmeasured:${taId}:${arm}`);
      else if (typeof minPx === 'number' && Number.isFinite(minPx) && px < minPx) {
        gameErrors.push(`touch-travel-below-min:${taId}:${arm}:${px}<${minPx}`);
      }
    }
    touchArmValues[taId] = perArm;
    const nativePx = perArm[OPTIN_DUAL_ARMS[0]];
    const auditPx = perArm[OPTIN_DUAL_ARMS[1]];
    if (nativePx !== null && auditPx !== null) {
      touchPairs[taId] = { nativeTravelPx: nativePx, auditTravelPx: auditPx };
    }
  }
  const armTravelForEval = (arm) => {
    const map = {};
    const trace = armTraces[arm];
    for (const ta of traj.travelAssertions) {
      const taId = ownProp(ta, 'id');
      const mode = ownProp(ta, 'mode');
      if (mode === 'js-scrollTop') {
        const t = isObjectRecord(trace) ? ownProp(trace, 'travel') : undefined;
        const measured = isObjectRecord(t) ? ownProp(t, taId) : undefined;
        if (measured !== undefined) map[taId] = snapshotData(measured);
      } else if (mode === 'touch') {
        if (touchPairs[taId]) {
          map[taId] = { nativeTravelPx: touchPairs[taId].nativeTravelPx, auditTravelPx: touchPairs[taId].auditTravelPx };
        }
      }
    }
    return map;
  };
  const arms = {};
  const armErrorsCollected = [];
  let armsPassed = 0;
  let totalArmAssertions = 0;
  let passedArmAssertions = 0;
  let failedArmAssertions = 0;
  const failedIds = new Set();
  for (const arm of OPTIN_DUAL_ARMS) {
    const trace = armTraces[arm];
    const preflight = trace ? formalArmPreflightErrors(arm, trace, traj) : [`missing-trace:${arm}`];
    if (trace) {
      for (const ta of traj.travelAssertions) {
        if (ownProp(ta, 'mode') !== 'touch') continue;
        const taId = ownProp(ta, 'id');
        const minPx = ownProp(ta, 'minTravelPxPerArm');
        const px = collectArmTravelPx(trace, taId);
        if (px === null) preflight.push(`touch-travel-unmeasured:${taId}:${arm}`);
        else if (typeof minPx === 'number' && Number.isFinite(minPx) && px < minPx) {
          preflight.push(`touch-travel-below-min:${taId}:${arm}:${px}<${minPx}`);
        }
      }
    }
    const travelMap = armTravelForEval(arm);
    const runResult = buildFormalArmRunResult(trace || {}, travelMap);
    let evaluation = null;
    try {
      evaluation = evaluateFormalAssertions(gameId, runResult);
    } catch (err) {
      preflight.push(`evaluate-threw:${arm}:${clipText(err, 300)}`);
    }
    if (evaluation) {
      totalArmAssertions += evaluation.total;
      passedArmAssertions += evaluation.passed;
      failedArmAssertions += evaluation.failed;
      for (const a of evaluation.assertions) if (a.ok !== true) failedIds.add(a.id);
    } else {
      totalArmAssertions += declaredTotal;
      failedArmAssertions += declaredTotal;
      for (const a of traj.assertions) failedIds.add(a.id);
      for (const ta of traj.travelAssertions) failedIds.add(ta.id);
    }
    const armErrors = [...preflight];
    if (evaluation && evaluation.ok !== true) {
      for (const a of evaluation.assertions) {
        if (a.ok !== true) {
          armErrors.push(`assertion-failed:${arm}:${a.id}${Array.isArray(a.problems) && a.problems.length ? `:${a.problems[0]}` : ''}`);
        }
      }
      for (const e of Array.isArray(evaluation.errors) ? evaluation.errors : []) armErrors.push(`evaluation-error:${arm}:${e}`);
    }
    if (!evaluation) armErrors.push(`evaluation-missing:${arm}`);
    const armOk = evaluation !== null && evaluation.ok === true && preflight.length === 0;
    if (armOk) armsPassed += 1;
    armErrorsCollected.push(...armErrors);
    arms[arm] = {
      arm,
      ok: armOk,
      preflightErrors: preflight.slice(),
      errors: armErrors.slice(),
      evaluation: evaluation ? snapshotData(evaluation) : null,
    };
  }
  const armsFailed = OPTIN_DUAL_ARMS.length - armsPassed;
  const readbackArms = {};
  const jsTravel = {};
  for (const arm of OPTIN_DUAL_ARMS) {
    const trace = armTraces[arm];
    const domMissing = trace && Array.isArray(ownProp(trace, 'domReadbackMissingSteps')) ? ownProp(trace, 'domReadbackMissingSteps').slice() : null;
    const seedFailed = trace && Array.isArray(ownProp(trace, 'seedReadbackFailedSteps')) ? ownProp(trace, 'seedReadbackFailedSteps').slice() : null;
    readbackArms[arm] = {
      domReadbackMissingSteps: domMissing,
      seedReadbackFailedSteps: seedFailed,
      seedReadbackPresent: trace ? isObjectRecord(ownProp(trace, 'seedReadback')) : false,
      bootSeedReadbackPresent: trace ? isObjectRecord(ownProp(trace, 'bootSeedReadback')) : false,
    };
  }
  for (const ta of traj.travelAssertions) {
    if (ownProp(ta, 'mode') !== 'js-scrollTop') continue;
    const taId = ownProp(ta, 'id');
    const measuredArms = OPTIN_DUAL_ARMS.filter((arm) => {
      const t = armTraces[arm] ? ownProp(armTraces[arm], 'travel') : null;
      return isObjectRecord(t) && ownProp(t, taId) !== undefined;
    });
    jsTravel[taId] = { measuredArms };
  }
  const ok = sidecarErrors.length === 0 && gameErrors.length === 0 && armsFailed === 0;
  const errors = [...new Set([...gameErrors, ...armErrorsCollected])];
  return deepFreeze(snapshotData({
    gameId,
    trajectoryId: traj.id,
    ok,
    sidecarErrors: sidecarErrors.slice(),
    errors,
    arms,
    stats: {
      armsEvaluated: OPTIN_DUAL_ARMS.length,
      armsPassed,
      armsFailed,
      totalArmAssertions,
      passedArmAssertions,
      failedArmAssertions,
      failedAssertionIds: [...failedIds].sort(),
    },
    travel: {
      touchArms: touchArmValues,
      touchPairs,
      jsScrollTop: jsTravel,
    },
    readback: { arms: readbackArms },
    evaluationSchemaVersion: M2_FORMAL_EVALUATION_SCHEMA_VERSION,
  }));
}

export function buildFormalEvaluationSection(gameResults, meta = {}) {
  const games = Array.isArray(gameResults) ? gameResults.map((g) => snapshotData(g)) : [];
  const passedIds = games.filter((g) => g && g.ok === true).map((g) => g.gameId);
  const failedIds = games.filter((g) => !g || g.ok !== true).map((g) => (g ? g.gameId : null));
  const stats = {
    games: games.length,
    passedGames: passedIds.length,
    failedGames: failedIds.length,
    passedGameIds: passedIds,
    failedGameIds: failedIds,
    armsEvaluated: 0,
    armsPassed: 0,
    armsFailed: 0,
    totalArmAssertions: 0,
    passedArmAssertions: 0,
    failedArmAssertions: 0,
    sidecarErrorGames: 0,
    allPassed: false,
  };
  for (const game of games) {
    if (!game) continue;
    if (Array.isArray(game.sidecarErrors) && game.sidecarErrors.length > 0) stats.sidecarErrorGames += 1;
    const arms = isObjectRecord(game.arms) ? game.arms : {};
    for (const arm of OPTIN_DUAL_ARMS) {
      const a = ownProp(arms, arm);
      if (!a) continue;
      if (a.evaluation) stats.armsEvaluated += 1;
      if (a.ok === true) stats.armsPassed += 1;
      else stats.armsFailed += 1;
      if (a.evaluation) {
        stats.totalArmAssertions += a.evaluation.total;
        stats.passedArmAssertions += a.evaluation.passed;
        stats.failedArmAssertions += a.evaluation.failed;
      }
    }
  }
  stats.allPassed = games.length > 0 && games.every((g) => g && g.ok === true)
    && stats.armsFailed === 0 && stats.sidecarErrorGames === 0;
  const metaObj = isObjectRecord(meta) ? meta : {};
  return deepFreeze(snapshotData({
    schemaVersion: LOCAL_DUAL_FORMAL_SCHEMA_VERSION,
    mission: 'M384',
    evaluator: 'tools/m2/formal-trajectories.mjs#evaluateFormalAssertions',
    trajectorySource: FORMAL_TRAJECTORY_SOURCE,
    evaluated: true,
    ok: stats.allPassed === true,
    stats,
    games,
    errors: Array.isArray(metaObj.errors) ? metaObj.errors.slice() : [],
    generatedAt: typeof metaObj.generatedAt === 'string' ? metaObj.generatedAt : null,
    note: 'M384：opt-in 双跑路径执行 M350 正式 P0 轨迹（clash-royale cr-60s-full-flow / boxhead boxhead-menu-and-hud），每臂逐步采集 snapshot probes + 直接 DOM readback + seed readback + M371 五通道 collector，并交 evaluateFormalAssertions 评估；缺 sidecar/断言/readback/seed/travel 测量或任一断言失败一律 fail-closed（ok=false），未测 touch 成对行程默认保持未测不判绿。非计时窗，不替代 M2 正式性能门。',
  }));
}

export function renderFormalEvaluationMarkdown(formal) {
  const f = isObjectRecord(formal) ? formal : {};
  const lines = [];
  lines.push('');
  lines.push('## M2 正式 P0 断言评估（M384 / M350 evaluateFormalAssertions）');
  lines.push('');
  if (f.evaluated !== true) {
    lines.push(`- 未评估：${String(f.reason || 'formal evaluation not run')}（fail-closed，不判绿）`);
    lines.push('');
    return lines.join('\n');
  }
  const stats = isObjectRecord(f.stats) ? f.stats : {};
  lines.push(`- 评估器：\`${String(f.evaluator || '')}\`；schema：\`${String(f.schemaVersion || '')}\`；轨迹来源：\`${String(f.trajectorySource || '')}\``);
  lines.push(`- 结果：**${f.ok === true ? '通过' : '未通过'}**（游戏 ${stats.passedGames ?? 0}/${stats.games ?? 0}；臂断言 ${stats.passedArmAssertions ?? 0}/${stats.totalArmAssertions ?? 0} 通过，${stats.failedArmAssertions ?? 0} 失败；sidecar 错误游戏 ${stats.sidecarErrorGames ?? 0}）`);
  lines.push(`- 说明：${String(f.note || '')}`);
  lines.push('');
  for (const g of Array.isArray(f.games) ? f.games : []) {
    lines.push(`### ${String(g.gameId)}（${String(g.trajectoryId || '-')}）`);
    lines.push('');
    lines.push(`- 结论：${g.ok === true ? '通过' : '未通过'}；失败断言：${Array.isArray(g.stats?.failedAssertionIds) && g.stats.failedAssertionIds.length ? g.stats.failedAssertionIds.join(', ') : '无'}`);
    if (Array.isArray(g.sidecarErrors) && g.sidecarErrors.length) lines.push(`- sidecar 错误：${g.sidecarErrors.join('；')}`);
    for (const arm of OPTIN_DUAL_ARMS) {
      const a = g.arms && g.arms[arm];
      if (!a) continue;
      const ev = a.evaluation;
      lines.push(`- ${arm}：${a.ok === true ? '通过' : '未通过'}${ev ? `（断言 ${ev.passed}/${ev.total} 通过，${ev.failed} 失败）` : '（无评估结果）'}`);
      if (Array.isArray(ev?.assertions)) {
        for (const item of ev.assertions) {
          if (!item.ok) lines.push(`  - 失败断言 ${item.id}（${item.kind}）：${Array.isArray(item.problems) ? item.problems.slice(0, 3).join('；') : ''}`);
        }
      }
      if (Array.isArray(a.preflightErrors) && a.preflightErrors.length) lines.push(`  - 前置检查：${a.preflightErrors.slice(0, 4).join('；')}`);
    }
    if (isObjectRecord(g.travel) && isObjectRecord(g.travel.jsScrollTop) && Object.keys(g.travel.jsScrollTop).length) {
      for (const [id, info] of Object.entries(g.travel.jsScrollTop)) {
        lines.push(`- JS 滚动轨迹 ${id}：已测臂 ${Array.isArray(info.measuredArms) && info.measuredArms.length ? info.measuredArms.join(', ') : '无'}`);
      }
    }
    if (isObjectRecord(g.travel) && isObjectRecord(g.travel.touchArms) && Object.keys(g.travel.touchArms).length) {
      for (const [id, perArm] of Object.entries(g.travel.touchArms)) {
        const values = Object.entries(perArm).map(([arm, px]) => `${arm}=${px === null || px === undefined ? '未测' : px}`).join(', ');
        lines.push(`- touch 行程 ${id}：${values}`);
      }
    }
    lines.push('');
  }
  return lines.join('\n');
}

// ---------------------------------------------------------------------------
// Report builders for fail-closed non-run states
// ---------------------------------------------------------------------------

function bundleInjectionFor(bundle, status) {
  return {
    status,
    ok: status === 'injected',
    source: bundle && bundle.source ? bundle.source : null,
    sha256: bundle && bundle.sha256 ? bundle.sha256 : null,
    bytes: bundle && bundle.bytes ? bundle.bytes : null,
    injectionPoint: PENDING_BUNDLE_INJECTION.injectionPoint,
    contract: PENDING_BUNDLE_INJECTION.contract,
    requiredReadback: PENDING_BUNDLE_INJECTION.requiredReadback.slice(),
    gameSourceModified: false,
  };
}

function formalNotEvaluatedSection(reason) {
  const text = String(reason || 'formal evaluation not run');
  return {
    schemaVersion: LOCAL_DUAL_FORMAL_SCHEMA_VERSION,
    mission: 'M384',
    evaluator: 'tools/m2/formal-trajectories.mjs#evaluateFormalAssertions',
    trajectorySource: FORMAL_TRAJECTORY_SOURCE,
    evaluated: false,
    ok: false,
    reason: text,
    stats: null,
    games: [],
    errors: [text],
  };
}

function buildPendingReport({ games, generatedAt, environment, bundle, formalRequested = false }) {
  const reason = bundle && bundle.reason ? bundle.reason : 'no audit bundle supplied';
  return deepFreeze({
    schemaVersion: LOCAL_DUAL_RUN_SCHEMA_VERSION,
    mission: 'M343',
    generatedAt,
    status: 'pending-integration',
    ok: false,
    reason,
    games: games.slice(),
    bundleInjection: {
      ...bundleInjectionFor(null, 'pending-integration'),
      reason,
      pendingIntegrationPoint: snapshotData(PENDING_BUNDLE_INJECTION),
    },
    slot: { status: 'not-acquired', chromeLockHeld: false, reason: 'browser not launched (audit bundle injection pending)' },
    abbaOrder: OPTIN_DUAL_ARMS.slice(),
    freshContextPerArm: true,
    p0: null,
    ...(formalRequested ? { formal: formalNotEvaluatedSection(`not evaluated: status=pending-integration (${reason})`) } : {}),
    environment: snapshotData(environment),
  });
}

function buildSlotUnavailableReport({ games, generatedAt, environment, bundle, slotHandle, formalRequested = false }) {
  const reason = slotHandle && slotHandle.reason ? slotHandle.reason : 'browser slot unavailable';
  return deepFreeze({
    schemaVersion: LOCAL_DUAL_RUN_SCHEMA_VERSION,
    mission: 'M343',
    generatedAt,
    status: 'slot-unavailable',
    ok: false,
    reason,
    games: games.slice(),
    bundleInjection: bundleInjectionFor(bundle, 'injected'),
    slot: summarizeSlotHandle(slotHandle),
    abbaOrder: OPTIN_DUAL_ARMS.slice(),
    freshContextPerArm: true,
    p0: null,
    ...(formalRequested ? { formal: formalNotEvaluatedSection(`not evaluated: status=slot-unavailable (${reason})`) } : {}),
    environment: snapshotData(environment),
  });
}

// ---------------------------------------------------------------------------
// Main runner
// ---------------------------------------------------------------------------

export async function runLocalDualRun(options = {}) {
  const opts = isObjectRecord(options) ? options : {};
  const log = typeof ownProp(opts, 'log') === 'function' ? ownProp(opts, 'log') : () => {};
  const generatedAt = new Date().toISOString();
  const games = normalizeGameIds(ownProp(opts, 'games'), DEFAULT_GAMES);
  const trajectorySource = resolveTrajectorySource(opts);
  const injectedSpecsRaw = ownProp(opts, 'gameSpecs');
  const requestedFormal = trajectorySource === FORMAL_TRAJECTORY_SOURCE
    || (Array.isArray(injectedSpecsRaw) && injectedSpecsRaw.some(isFormalSpec));
  const outDirRaw = ownProp(opts, 'outDir');
  const outDir = outDirRaw ? resolveOutDir(outDirRaw) : null;
  const seedRaw = ownProp(opts, 'seed');
  const effectiveSeed = seedRaw === undefined ? M2_FORMAL_SEED : seedRaw;
  const baseEnv = {
    runner: 'tools/m2/local-dual-run.mjs (M343)',
    nodeVersion: process.version,
    platform: `${process.platform}-${process.arch}`,
    abbaOrder: OPTIN_DUAL_ARMS.slice(),
    freshContextPerArm: true,
    seed: effectiveSeed,
    formalWindow: false,
    timingMeasured: false,
    chromeLockHeld: false,
  };
  if (requestedFormal) {
    baseEnv.trajectorySource = FORMAL_TRAJECTORY_SOURCE;
    baseEnv.formalAssertionsEvaluator = 'tools/m2/formal-trajectories.mjs#evaluateFormalAssertions';
    baseEnv.measureTravel = ownProp(opts, 'measureTravel') !== false;
  }
  const bundle = await resolveBundleSpec(opts, games);
  if (!bundle.ok) {
    const report = buildPendingReport({ games, generatedAt, environment: baseEnv, bundle, formalRequested: requestedFormal });
    if (outDir) writeLocalDualOutputs(outDir, report, null);
    return report;
  }
  const specs = resolveGameSpecs(opts, games);
  const seedOptionRaw = ownProp(opts, 'seed');
  const measureTravelOpt = ownProp(opts, 'measureTravel') !== false;
  const measureTouchTravelOpt = ownProp(opts, 'measureTouchTravel');
  const formalByGame = new Map();
  for (const spec of specs) {
    const formal = trajectorySource === FORMAL_TRAJECTORY_SOURCE || isFormalSpec(spec);
    if (!formal) continue;
    if (!M2_FORMAL_PREFERRED_GAMES.includes(spec.id)) {
      throw new Error(`Unsupported M2 formal trajectory game ${spec.id} (supported: ${M2_FORMAL_PREFERRED_GAMES.join(', ')})`);
    }
    const sidecar = validateFormalSpecSidecar(spec.id, spec);
    formalByGame.set(spec.id, {
      gameId: spec.id,
      trajectoryId: sidecar.trajectoryId,
      sidecarErrors: sidecar.errors.slice(),
      travelPlan: buildFormalTravelPlan(spec.id, spec),
      seedInfo: resolveFormalSeedScript(spec, seedOptionRaw),
    });
  }
  const anyFormal = formalByGame.size > 0;
  const injected = ownProp(opts, 'browser') !== undefined ? ownProp(opts, 'browser') : ownProp(opts, 'driver');
  const hasInjectedBrowser = injected !== undefined && injected !== null;
  const isCallable = (value) => {
    try { return typeof value === 'function'; } catch { return false; }
  };
  if (hasInjectedBrowser && (typeof injected !== 'object' || !isCallable((() => { try { return injected.newContext; } catch { return null; } })()))) {
    throw new TypeError('runLocalDualRun: injected browser/driver must provide newContext()');
  }
  const slotCfg = ownProp(opts, 'slot');
  let slotHandle = null;
  let slotStatus = { status: 'skipped-injected-driver', chromeLockHeld: false };
  let browser = injected || null;
  let launchedByRunner = false;
  let serverInfo = null;
  let playwrightInfo = null;
  let runtimeEnv = { ...baseEnv };
  const rawTraces = [];
  const formalGameResults = [];
  const bundleInjection = bundleInjectionFor(bundle, 'injected');
  try {
    if (!hasInjectedBrowser) {
      const teamDir = ownProp(opts, 'teamDir') || resolveMainCheckoutRoot(ownProp(opts, 'cwd') || process.cwd());
      if (!teamDir) {
        const report = buildSlotUnavailableReport({
          games, generatedAt, environment: baseEnv, bundle, formalRequested: requestedFormal,
          slotHandle: { ok: false, owner: ownProp(opts, 'slotOwner') || SLOT_OWNER_DEFAULT, task: ownProp(opts, 'slotTask') || 'M343-optin-dual-run', reason: 'unable to locate main checkout .team/ (pass --team-dir or run from the repo)' },
        });
        if (outDir) writeLocalDualOutputs(outDir, report, null);
        return report;
      }
      slotHandle = acquireLocalSlot({
        teamDir,
        owner: ownProp(opts, 'slotOwner') || SLOT_OWNER_DEFAULT,
        task: ownProp(opts, 'slotTask') || 'M343-optin-dual-run',
        pid: ownProp(opts, 'slotPid'),
      });
      if (!slotHandle.ok) {
        const report = buildSlotUnavailableReport({ games, generatedAt, environment: baseEnv, bundle, slotHandle, formalRequested: requestedFormal });
        if (outDir) writeLocalDualOutputs(outDir, report, null);
        return report;
      }
      slotStatus = summarizeSlotHandle(slotHandle);
    } else if (isObjectRecord(slotCfg) && typeof ownProp(slotCfg, 'teamDir') === 'string' && ownProp(slotCfg, 'teamDir')) {
      slotHandle = acquireLocalSlot({
        teamDir: ownProp(slotCfg, 'teamDir'),
        owner: ownProp(slotCfg, 'owner') || SLOT_OWNER_DEFAULT,
        task: ownProp(slotCfg, 'task') || 'M343-optin-dual-run',
        pid: ownProp(slotCfg, 'pid'),
      });
      if (!slotHandle.ok) {
        const report = buildSlotUnavailableReport({ games, generatedAt, environment: baseEnv, bundle, slotHandle, formalRequested: requestedFormal });
        if (outDir) writeLocalDualOutputs(outDir, report, null);
        return report;
      }
      slotStatus = summarizeSlotHandle(slotHandle);
    }

    if (!hasInjectedBrowser) {
      let chromium = ownProp(opts, 'chromium');
      if (!chromium) {
        const resolved = loadLocalPlaywright({ env: ownProp(opts, 'env') || process.env, typoraRoot: ownProp(opts, 'typoraRoot') });
        chromium = resolved.chromium;
        playwrightInfo = resolved.info;
      }
      const chromiumLaunchable = (() => { try { return !!chromium && typeof chromium.launch === 'function'; } catch { return false; } })();
      if (!chromiumLaunchable) {
        throw new TypeError('runLocalDualRun: chromium.launch is required');
      }
      const env = isObjectRecord(ownProp(opts, 'env')) ? ownProp(opts, 'env') : process.env;
      const chromePath = ownProp(opts, 'chromePath') || resolveChromeExecutable(env);
      browser = await chromium.launch({
        executablePath: chromePath || undefined,
        headless: ownProp(opts, 'headless') !== false,
        args: ['--no-sandbox'],
      });
      launchedByRunner = true;
      runtimeEnv = { ...runtimeEnv, chromePath: chromePath || null, headless: ownProp(opts, 'headless') !== false };
      if (playwrightInfo) runtimeEnv.playwright = playwrightInfo;
    }
    const browserUsable = (() => { try { return !!browser && typeof browser.newContext === 'function'; } catch { return false; } })();
    if (!browserUsable) {
      throw new TypeError('runLocalDualRun: browser object has no newContext()');
    }

    let serverUrl = null;
    const providedServerUrl = ownProp(opts, 'serverUrl');
    if (typeof providedServerUrl === 'string' && providedServerUrl) {
      serverUrl = providedServerUrl;
    } else {
      const gamesRootOpt = ownProp(opts, 'gamesRoot');
      let gamesRoot = null;
      if (gamesRootOpt !== undefined && gamesRootOpt !== null && gamesRootOpt !== '') {
        gamesRoot = resolveGamesRoot(gamesRootOpt);
      } else if (!hasInjectedBrowser) {
        gamesRoot = resolveGamesRoot(undefined);
      }
      if (gamesRoot) {
        const rootByGame = {};
        for (const spec of specs) rootByGame[spec.id] = gameSiteDir(gamesRoot, spec.id);
        serverInfo = await startStaticServer(rootByGame);
        serverUrl = serverInfo.url;
        runtimeEnv = { ...runtimeEnv, gamesRoot, serverUrl };
      } else {
        // Injected fake driver with no site tree: the driver records URLs
        // without navigating anywhere real.
        serverUrl = 'http://127.0.0.1:0';
      }
    }

    const payloadBase = {
      snapshotScript: String(snapshotInPage),
      eventTapScript: eventTapInitScriptSource(isObjectRecord(ownProp(opts, 'eventTapOptions'))
        ? ownProp(opts, 'eventTapOptions')
        : { maxRecords: DEFAULT_MAX_EVENT_RECORDS }),
      stepTimeoutMs: ownProp(opts, 'stepTimeoutMs') === undefined ? DEFAULT_STEP_TIMEOUT_MS : ownProp(opts, 'stepTimeoutMs'),
      viewport: isObjectRecord(ownProp(opts, 'viewport')) ? ownProp(opts, 'viewport') : M2_VIEWPORT,
      serverUrl,
      seed: effectiveSeed,
      bundleScript: null,
    };

    for (const spec of specs) {
      const formalInfo = formalByGame.get(spec.id) || null;
      const gameTraces = [];
      for (const arm of OPTIN_DUAL_ARMS) {
        const profile = armProfile(arm);
        const payload = { ...payloadBase, bundleScript: profile.injectOptInBundle ? bundle.script : null };
        if (formalInfo) {
          payload.formalSeedScript = formalInfo.seedInfo.script;
          payload.formalSeedScriptSource = formalInfo.seedInfo.source;
          payload.formalHelperScript = buildFormalHelperScript();
          payload.formalDomReadbackSpec = isObjectRecord(ownProp(spec, 'domReadbackSpec'))
            ? snapshotData(ownProp(spec, 'domReadbackSpec'))
            : null;
        }
        let trace;
        try {
          trace = formalInfo
            ? await runFormalTrajectoryArm({
              browser,
              game: spec,
              arm,
              payload,
              log,
              travelPlan: formalInfo.travelPlan,
              measureTravel: measureTravelOpt,
              measureTouchTravel: measureTouchTravelOpt,
            })
            : await runTrajectoryArm({ browser, game: spec, arm, payload, log });
        } catch (err) {
          const message = clipText(err && err.stack ? err.stack : err, 800);
          const verdict = optinArmVerdict(arm, { installed: false, installError: message });
          // M371: an arm that crashed before producing a trace keeps the four
          // collector channels explicitly ABSENT (no fabricated 0) and records
          // all five unmeasured ('arm-crashed') in pageErrorCollector.
          const collectorOutcome = buildOptinUnavailableCollectorOutcome(
            'arm-crashed',
            { stage: 'arm', code: 'arm-crashed', message },
            null,
          );
          trace = {
            gameId: spec.id,
            arm,
            role: profile.role,
            steps: [],
            pageErrors: [],
            consoleErrors: [],
            flowError: message,
            completedArm: false,
            expectedSteps: spec.steps.length,
            eventTap: { installed: false, version: null, order: 0, dropped: 0, events: [], error: 'arm crashed before event tap readback' },
            optInReadback: { installed: false, installError: message, tierCounts: null, fallbackEventsByReason: null, stats: null },
            optInInstall: verdict,
            optInStats: null,
            optInArmOk: verdict.ok,
            installStatus: verdict.installStatus,
            installError: verdict.installError,
            pageErrorCollector: buildOptinPageErrorCollectorMetadata(collectorOutcome),
          };
          if (formalInfo) {
            const stepNames = spec.steps.map((s) => (s && typeof s.name === 'string' ? s.name : null)).filter(Boolean);
            trace.trajectorySource = FORMAL_TRAJECTORY_SOURCE;
            trace.trajectoryId = formalInfo.trajectoryId;
            trace.seedInitScriptSource = formalInfo.seedInfo.source;
            trace.ready = { selector: spec.readySelector || null, ok: false, error: 'arm crashed' };
            trace.bootSeedReadback = null;
            trace.seedReadback = null;
            trace.domReadbackMissingSteps = stepNames;
            trace.seedReadbackFailedSteps = stepNames.slice();
            trace.travel = {};
            trace.travelPx = {};
            trace.travelDiagnostics = { measured: {}, assertions: {}, touch: {} };
          }
        }
        rawTraces.push(trace);
        gameTraces.push(trace);
      }
      if (formalInfo) {
        const arms = {};
        for (const trace of gameTraces) arms[trace.arm] = trace;
        formalGameResults.push(evaluateFormalDualGame({
          gameId: spec.id,
          spec,
          sidecarErrors: formalInfo.sidecarErrors,
          trajectoryId: formalInfo.trajectoryId,
          arms,
        }));
      }
    }
    runtimeEnv = {
      ...runtimeEnv,
      ...(anyFormal ? {
        trajectorySource: FORMAL_TRAJECTORY_SOURCE,
        formalAssertionsEvaluator: 'tools/m2/formal-trajectories.mjs#evaluateFormalAssertions',
        measureTravel: measureTravelOpt,
      } : {}),
      bundleSource: bundle.source,
      eventTapVersion: EVENT_TAP_VERSION,
      snapshotVersion: SNAPSHOT_VERSION,
      settleEvaluateMs: SETTLE_EVALUATE_MS,
    };
  } finally {
    if (launchedByRunner && browser) {
      try { await browser.close(); } catch { /* ignore */ }
    }
    if (serverInfo) {
      try { await serverInfo.close(); } catch { /* ignore */ }
    }
    if (slotHandle && slotHandle.ok) {
      const releaseInfo = releaseLocalSlot({
        slotPath: slotHandle.slotPath,
        owner: slotHandle.owner,
        pid: slotHandle.pid,
      });
      slotStatus = {
        ...slotStatus,
        released: releaseInfo.released === true,
        releaseOk: releaseInfo.ok === true,
        releasedTo: releaseInfo.releasedToBasename || null,
        lockExistsAfterRelease: releaseInfo.lockExistsAfterRelease === true,
        releaseReason: releaseInfo.reason || null,
      };
      log(`[local-dual-run] slot release: ${releaseInfo.ok ? `renamed to ${releaseInfo.releasedToBasename}` : releaseInfo.reason}`);
    }
  }

  const formalSection = formalGameResults.length > 0
    ? buildFormalEvaluationSection(formalGameResults, { generatedAt })
    : null;
  const p0 = buildOptInP0Section({
    rawTraces,
    games,
    environment: runtimeEnv,
    ignoreRects: ownProp(opts, 'ignoreRects') === true,
    liveProbeFields: ownProp(opts, 'liveProbeFields'),
    bundleInjection,
    generatedAt,
  });
  const reportOk = p0.ok === true && (formalSection === null || formalSection.ok === true);
  const report = deepFreeze({
    schemaVersion: LOCAL_DUAL_RUN_SCHEMA_VERSION,
    mission: 'M343',
    generatedAt,
    status: 'completed',
    ok: reportOk,
    games: games.slice(),
    bundleInjection,
    slot: slotStatus,
    abbaOrder: OPTIN_DUAL_ARMS.slice(),
    freshContextPerArm: true,
    p0,
    ...(formalSection ? { formal: formalSection } : {}),
    environment: snapshotData(runtimeEnv),
  });
  if (outDir) writeLocalDualOutputs(outDir, report, { rawTraces });
  log(`[local-dual-run] ok=${report.ok} p0Passed=${p0.stats.p0PassedGames}/${p0.stats.games} pageErrorsZero=${p0.stats.allPageErrorsZero}${formalSection ? ` formalOk=${formalSection.ok} formalPassedGames=${formalSection.stats.passedGames}/${formalSection.stats.games}` : ''} chromeLockHeld=false`);
  return report;
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

export const LOCAL_DUAL_RUN_USAGE = 'Usage: node tools/m2/local-dual-run.mjs [--games clash-royale,boxhead] [--out-dir out/m343-optin-dual-run] [--games-root <dir>] [--bundle-script <file>] [--formal] [--trajectory-source m310|formal] [--no-travel] [--ignore-rects] [--step-timeout-ms 20000] [--seed <n>] (default 1592594996) [--chrome <path>] [--team-dir <dir>] [--help]';

export function parseArgs(argv = process.argv.slice(2)) {
  const opts = {
    games: DEFAULT_GAMES.slice(),
    gamesRoot: undefined,
    outDir: DEFAULT_OUT_DIR,
    bundleScriptPath: undefined,
    trajectorySource: M310_TRAJECTORY_SOURCE,
    measureTravel: true,
    ignoreRects: false,
    stepTimeoutMs: DEFAULT_STEP_TIMEOUT_MS,
    seed: M2_FORMAL_SEED,
    chromePath: undefined,
    teamDir: undefined,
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
    else if (flag === '--games') opts.games = normalizeGameIds(take(), DEFAULT_GAMES);
    else if (flag === '--games-root') opts.gamesRoot = path.resolve(take());
    else if (flag === '--out-dir') opts.outDir = path.resolve(take());
    else if (flag === '--bundle-script') opts.bundleScriptPath = path.resolve(take());
    else if (flag === '--formal') opts.trajectorySource = FORMAL_TRAJECTORY_SOURCE;
    else if (flag === '--trajectory-source') {
      const value = take();
      if (value !== M310_TRAJECTORY_SOURCE && value !== FORMAL_TRAJECTORY_SOURCE) {
        throw new Error(`--trajectory-source must be '${M310_TRAJECTORY_SOURCE}' or '${FORMAL_TRAJECTORY_SOURCE}', got ${value}`);
      }
      opts.trajectorySource = value;
    } else if (flag === '--no-travel') opts.measureTravel = false;
    else if (flag === '--ignore-rects') opts.ignoreRects = true;
    else if (flag === '--step-timeout-ms') {
      const value = Number(take());
      if (!Number.isFinite(value) || value < 1000) throw new Error('--step-timeout-ms must be a number >= 1000');
      opts.stepTimeoutMs = Math.floor(value);
    } else if (flag === '--seed') {
      const rawSeed = take();
      if (!/^-?\d+$/.test(rawSeed)) throw new Error(`--seed must be an integer, got ${rawSeed}`);
      opts.seed = Number.parseInt(rawSeed, 10);
    } else if (flag === '--chrome') opts.chromePath = path.resolve(take());
    else if (flag === '--team-dir') opts.teamDir = path.resolve(take());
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
    console.log(LOCAL_DUAL_RUN_USAGE);
    process.exit(0);
  }
  let bundleScript;
  if (opts.bundleScriptPath) {
    try {
      bundleScript = fs.readFileSync(path.resolve(opts.bundleScriptPath), 'utf8');
    } catch (err) {
      console.error(`failed to read --bundle-script: ${clipText(err, 300)}`);
      process.exit(2);
    }
  }
  (async () => {
    try {
      const gamesRoot = bundleScript ? resolveGamesRoot(opts.gamesRoot) : undefined;
      const report = await runLocalDualRun({
        games: opts.games,
        gamesRoot,
        outDir: opts.outDir,
        bundleScript,
        trajectorySource: opts.trajectorySource,
        measureTravel: opts.measureTravel,
        ignoreRects: opts.ignoreRects,
        stepTimeoutMs: opts.stepTimeoutMs,
        seed: opts.seed,
        chromePath: opts.chromePath,
        teamDir: opts.teamDir,
        log: (line) => console.error(line),
      });
      const formalSummary = report.formal
        ? {
          evaluated: report.formal.evaluated === true,
          ok: report.formal.ok === true,
          stats: report.formal.stats || null,
        }
        : null;
      console.log(JSON.stringify({
        status: report.status,
        ok: report.ok,
        outDir: opts.outDir,
        games: report.games,
        p0Passed: report.p0 ? report.p0.stats.p0PassedGames : null,
        ...(formalSummary ? { formal: formalSummary } : {}),
        reason: report.reason || null,
      }, null, 2));
      if (report.status === 'pending-integration') process.exit(2);
      process.exit(report.ok ? 0 : 1);
    } catch (err) {
      console.error(err && err.stack ? err.stack : String(err));
      process.exit(1);
    }
  })();
}
