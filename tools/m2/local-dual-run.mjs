#!/usr/bin/env node
// M343: M2 formal opt-in dual-run local Chrome runner (Playwright-shaped,
// injectable driver; pure-Node tests never launch Chrome).
//
// What this runner does
// ---------------------
// For each requested game (default M2 preferred: clash-royale + boxhead) it
// runs the SAME M310 declared trajectory (tools/m2/trajectories.mjs, optionally
// extended per game) on TWO arms in STRICT ABBA order:
//     native -> opt-in -> opt-in-again -> native-again
//   - native / native-again : plain Chromium DOM (Oracle; determinism pass)
//   - opt-in / opt-in-again : original page + audit bundle injected with
//     page.addInitScript BEFORE game scripts (never edits game source)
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
import { SETTLE_EVALUATE_MS } from './settle-wait.mjs';
import {
  M2_GAMES,
  M2_VIEWPORT,
  GAME_ENTRY,
  GAME_GENERIC_SELECTORS,
  getGameSteps,
  getGameProbes,
  assertValidSteps,
} from './trajectories.mjs';
import { resolveGamesRoot, gameSiteDir, AUDIT_ROOT } from './run-m2-dual.mjs';
import {
  OPTIN_DUAL_ARMS,
  EVENT_TAP_VERSION,
  DEFAULT_MAX_EVENT_RECORDS,
  M2_FORMAL_SEED,
  armProfile,
  runTrajectoryArm,
  buildOptInP0Section,
  renderOptInMarkdownReport,
  optinArmVerdict,
  eventTapInitScriptSource,
  buildOptinUnavailableCollectorOutcome,
  buildOptinPageErrorCollectorMetadata,
} from './optin-arm.mjs';

export const LOCAL_DUAL_RUN_SCHEMA_VERSION = 'm2-optin-local-dual-run/1';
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

// Reuse M310 trajectories verbatim; optional extra steps are appended and the
// combined list is validated with the shared assertValidSteps guard.
export function buildGameSpec(gameId, options = {}) {
  const opts = isObjectRecord(options) ? options : {};
  if (!M2_GAMES.includes(gameId)) {
    throw new Error(`Unsupported local dual-run game ${gameId} (supported: ${M2_GAMES.join(', ')})`);
  }
  const baseSteps = getGameSteps(gameId);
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

function validateInjectedSpec(spec, index) {
  if (!isObjectRecord(spec)) throw new TypeError(`gameSpecs[${index}] must be a plain object`);
  const id = ownProp(spec, 'id');
  if (typeof id !== 'string' || !id) throw new TypeError(`gameSpecs[${index}].id must be a non-empty string`);
  const steps = ownProp(spec, 'steps');
  assertValidSteps(id, steps);
  const copySteps = [];
  for (let i = 0; i < steps.length; i += 1) copySteps.push({ ...steps[i] });
  return deepFreeze({
    id,
    entry: typeof ownProp(spec, 'entry') === 'string' && ownProp(spec, 'entry') ? ownProp(spec, 'entry') : (GAME_ENTRY[id] || 'index.html'),
    readySelector: typeof ownProp(spec, 'readySelector') === 'string' ? ownProp(spec, 'readySelector') : (READY_SELECTORS[id] || ''),
    steps: copySteps,
    probes: Array.isArray(ownProp(spec, 'probes')) ? ownProp(spec, 'probes').slice() : [],
    screenSelectors: Array.isArray(ownProp(spec, 'screenSelectors')) ? ownProp(spec, 'screenSelectors').slice() : [],
    genericSelectors: Array.isArray(ownProp(spec, 'genericSelectors')) ? ownProp(spec, 'genericSelectors').slice() : [],
    baseStepCount: copySteps.length,
    extendedStepCount: copySteps.length,
  });
}

function resolveGameSpecs(opts, games) {
  const injected = ownProp(opts, 'gameSpecs');
  let specs;
  if (Array.isArray(injected)) {
    specs = injected.map((spec, i) => validateInjectedSpec(spec, i));
  } else {
    const extraSteps = ownProp(opts, 'extraSteps');
    const readySelectors = ownProp(opts, 'readySelectors');
    const screenSelectors = ownProp(opts, 'screenSelectors');
    specs = games.map((id) => buildGameSpec(id, { extraSteps, readySelectors, screenSelectors }));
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
    writeAtomic(mdPath, renderOptInMarkdownReport(report.p0));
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

function buildPendingReport({ games, generatedAt, environment, bundle }) {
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
    environment: snapshotData(environment),
  });
}

function buildSlotUnavailableReport({ games, generatedAt, environment, bundle, slotHandle }) {
  return deepFreeze({
    schemaVersion: LOCAL_DUAL_RUN_SCHEMA_VERSION,
    mission: 'M343',
    generatedAt,
    status: 'slot-unavailable',
    ok: false,
    reason: slotHandle && slotHandle.reason ? slotHandle.reason : 'browser slot unavailable',
    games: games.slice(),
    bundleInjection: bundleInjectionFor(bundle, 'injected'),
    slot: summarizeSlotHandle(slotHandle),
    abbaOrder: OPTIN_DUAL_ARMS.slice(),
    freshContextPerArm: true,
    p0: null,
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
  const bundle = await resolveBundleSpec(opts, games);
  if (!bundle.ok) {
    const report = buildPendingReport({ games, generatedAt, environment: baseEnv, bundle });
    if (outDir) writeLocalDualOutputs(outDir, report, null);
    return report;
  }
  const specs = resolveGameSpecs(opts, games);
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
  const bundleInjection = bundleInjectionFor(bundle, 'injected');
  try {
    if (!hasInjectedBrowser) {
      const teamDir = ownProp(opts, 'teamDir') || resolveMainCheckoutRoot(ownProp(opts, 'cwd') || process.cwd());
      if (!teamDir) {
        const report = buildSlotUnavailableReport({
          games, generatedAt, environment: baseEnv, bundle,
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
        const report = buildSlotUnavailableReport({ games, generatedAt, environment: baseEnv, bundle, slotHandle });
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
        const report = buildSlotUnavailableReport({ games, generatedAt, environment: baseEnv, bundle, slotHandle });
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
      for (const arm of OPTIN_DUAL_ARMS) {
        const profile = armProfile(arm);
        const payload = { ...payloadBase, bundleScript: profile.injectOptInBundle ? bundle.script : null };
        let trace;
        try {
          trace = await runTrajectoryArm({ browser, game: spec, arm, payload, log });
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
        }
        rawTraces.push(trace);
      }
    }
    runtimeEnv = {
      ...runtimeEnv,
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

  const p0 = buildOptInP0Section({
    rawTraces,
    games,
    environment: runtimeEnv,
    ignoreRects: ownProp(opts, 'ignoreRects') === true,
    liveProbeFields: ownProp(opts, 'liveProbeFields'),
    bundleInjection,
    generatedAt,
  });
  const report = deepFreeze({
    schemaVersion: LOCAL_DUAL_RUN_SCHEMA_VERSION,
    mission: 'M343',
    generatedAt,
    status: 'completed',
    ok: p0.ok === true,
    games: games.slice(),
    bundleInjection,
    slot: slotStatus,
    abbaOrder: OPTIN_DUAL_ARMS.slice(),
    freshContextPerArm: true,
    p0,
    environment: snapshotData(runtimeEnv),
  });
  if (outDir) writeLocalDualOutputs(outDir, report, { rawTraces });
  log(`[local-dual-run] ok=${report.ok} p0Passed=${p0.stats.p0PassedGames}/${p0.stats.games} pageErrorsZero=${p0.stats.allPageErrorsZero} chromeLockHeld=false`);
  return report;
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

export const LOCAL_DUAL_RUN_USAGE = 'Usage: node tools/m2/local-dual-run.mjs [--games clash-royale,boxhead] [--out-dir out/m343-optin-dual-run] [--games-root <dir>] [--bundle-script <file>] [--ignore-rects] [--step-timeout-ms 20000] [--seed <n>] (default 1592594996) [--chrome <path>] [--team-dir <dir>] [--help]';

export function parseArgs(argv = process.argv.slice(2)) {
  const opts = {
    games: DEFAULT_GAMES.slice(),
    gamesRoot: undefined,
    outDir: DEFAULT_OUT_DIR,
    bundleScriptPath: undefined,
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
        ignoreRects: opts.ignoreRects,
        stepTimeoutMs: opts.stepTimeoutMs,
        seed: opts.seed,
        chromePath: opts.chromePath,
        teamDir: opts.teamDir,
        log: (line) => console.error(line),
      });
      console.log(JSON.stringify({
        status: report.status,
        ok: report.ok,
        outDir: opts.outDir,
        games: report.games,
        p0Passed: report.p0 ? report.p0.stats.p0PassedGames : null,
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
