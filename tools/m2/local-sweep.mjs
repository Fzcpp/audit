#!/usr/bin/env node
// M368: M2 local Chrome nine-game pageerror safety sweep runner (pure Node,
// injectable Playwright-shaped driver, lazy Playwright resolution; importing
// this module or running pure-Node tests never launches Chrome).
//
// What this runner does
// ---------------------
// Runs the M349 §2.1 nine-game safety sweep (ADR-024 步骤 7) on LOCAL Chrome:
// for each of the nine M2 formal games (tools/m2/trajectories.mjs M2_GAMES) it
// opens a FRESH browser context, loads the original built site tree
// `games/<id>/site` through a read-only local static server, attaches the
// M356 five-channel page-error collector (via the M361 remote-worker wiring
// helpers), executes the declared minimal interaction/load trajectory
// (tools/m2/trajectories.mjs default: M372 sweep-safe steps via
// getSweepSteps — boxhead waits for any declared adaptive-quality tier width,
// crossy-road ends on the paused overlay without the standalone #pause-exit
// navigation that leaves the app; injectable per game), then
// collect()s and detach()s the collector BEFORE context.close(), and finally
// assembles the raw M349 trace array:
//
//   { gameId, arm, steps, flowError, completedArm, expectedSteps,
//     pageErrors?, http404s?, unhandledRejections?, whiteScreens?, crashes?,
//     pageErrorCollector }
//
// and feeds it to buildM2PageErrorSection() (tools/m2/pageerror-formal.mjs)
// to produce the formal `pageErrors` node. The `arm` is fixed to `native`:
// this runner loads the unmodified original page and never injects the audit
// bridge/opt-in bundle, so bridge-guard/opt-in arm names would be mislabels.
//
// Fail-closed rules (no fabricated zeros, no false green)
// -------------------------------------------------------
//  - Missing `games/<id>/site`, unresolvable games root, unavailable browser
//    driver, launch failure, static server failure, slot refusal, per-game
//    context/page failure, goto/load failure (HTTP status outside 2xx/3xx) and
//    per-arm crashes all emit a placeholder trace for that game with
//    flowError + completedArm:false + expectedSteps and NO channel fields
//    (all five unmeasured) so M349 marks the game measured=false and
//    allZero=false. A requested subset sweeps only those games; the other
//    formal games get explicit `not-requested` placeholder traces so a
//    partial run can never read as a clean nine-game sweep.
//  - Collector channels are copied ONLY from the M356 collector's measured
//    traceChannels (via finalizeArmPageErrorCollector). If the collector
//    fails to attach, collect fails, or a channel is tainted/unmeasured, that
//    channel field is ABSENT from the trace — never a fabricated 0/[].
//    pageErrorCollector metadata records the status/reasons.
//  - A failed step (ok:false), flowError, zero-step trace, incomplete arm or
//    mismatched expectedSteps is left as-is; M349 marks the game
//    measured=false. Runner `ok` is true ONLY when M349 returns ok with
//    section.allZero === true (all nine measured and every channel zero).
//  - HTTP >= 400 on the main navigation is treated as a load failure
//    (flowError) after the collector has attached so the 404 is still
//    recorded by the collector; steps do not run.
//
// Resource discipline (audit AGENTS.md §5, docs/06 §4)
// ---------------------------------------------------
// A real local Chrome launch acquires ONE `.team/slots` slot in the MAIN
// checkout (never a worktree-local `.team/`), reusing M343
// local-dual-run.mjs: atomic fs.openSync('wx') create, refuses when
// `.team/chrome.lock` exists / two active slots / this owner already holds a
// slot, never creates or touches chrome.lock, releases ONLY by rename to
// `released-<name>-<ts>.lock` in `finally` (never unlink/Remove-Item), and
// closes every context + the runner-launched browser in `finally`. Injected
// fake drivers used by pure-Node tests skip the slot lease
// (slot.status='skipped-injected-driver') unless a slot/teamDir is explicitly
// configured. This runner never holds chrome.lock and is NOT a timing window:
// it measures no frameMs/wallToSettled and claims no `windowValid`.
//
// Output discipline: out/ only. `--out-dir` defaults to
// `out/m368-local-sweep`; resolveOutDir (M343) refuses any path under
// `audit/reports/`. The runner never writes reports/ and relaxes no hard-gate
// threshold.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { loadPlaywright, resolveChromeExecutable } from '../m0b/lib/playwright-resolver.mjs';
import {
  READY_SELECTORS as LOCAL_DUAL_READY_SELECTORS,
  acquireLocalSlot,
  releaseLocalSlot,
  resolveMainCheckoutRoot,
  resolveOutDir,
  startStaticServer,
  summarizeSlotHandle,
} from './local-dual-run.mjs';
import { AUDIT_ROOT, gameSiteDir, resolveGamesRoot } from './run-m2-dual.mjs';
import {
  GAME_ENTRY,
  M2_GAMES,
  M2_VIEWPORT,
  assertValidSteps,
  getSweepSteps,
} from './trajectories.mjs';
import { executeStepAction } from './optin-arm.mjs';
import {
  M2_REMOTE_PAGEERROR_CHANNELS,
  attachArmPageErrorCollector,
  buildUnavailableCollectorOutcome,
  finalizeArmPageErrorCollector,
} from './remote-worker.mjs';
import {
  M2_PAGEERROR_ALLOWED_ARMS,
  M2_PAGEERROR_FORMAL_GAMES,
  M2_PAGEERROR_SWEEP_SCHEMA_VERSION,
  buildM2PageErrorSection,
} from './pageerror-formal.mjs';

export const LOCAL_SWEEP_REPORT_SCHEMA_VERSION = 'm2-local-pageerror-sweep-report/1';
export const LOCAL_SWEEP_ALLOWED_ARMS = Object.freeze(['native']);
export const DEFAULT_SWEEP_ARM = 'native';
export const DEFAULT_SLOT_OWNER = 'w-m368';
export const DEFAULT_SLOT_TASK = 'M368-local-pageerror-sweep';
export const DEFAULT_STEP_TIMEOUT_MS = 20000;
export const DEFAULT_GOTO_TIMEOUT_MS = 90000;
export const DEFAULT_READY_TIMEOUT_MS = 30000;
export const DEFAULT_OUT_DIR = path.join(AUDIT_ROOT, 'out', 'm368-local-sweep');
export const LOCAL_SWEEP_READY_SELECTORS = Object.freeze({ ...LOCAL_DUAL_READY_SELECTORS });

const OPTION_KEYS = new Set([
  'games', 'gamesRoot', 'serverUrl', 'outDir', 'arm', 'stepsByGame',
  'readySelectors', 'stepTimeoutMs', 'gotoTimeoutMs', 'readyTimeoutMs',
  'viewport', 'browser', 'driver', 'chromium', 'launchBrowser',
  'loadChromium', 'realBrowser', 'slot', 'teamDir', 'slotOwner', 'slotTask', 'slotPid',
  'now', 'log', 'env', 'cwd', 'typoraRoot', 'chromePath', 'headless',
]);
const SLOT_OPTION_KEYS = new Set(['teamDir', 'owner', 'task', 'pid']);
const VIEWPORT_KEYS = new Set(['width', 'height', 'deviceScaleFactor']);
const GAME_SET = new Set(M2_GAMES);

// ---------------------------------------------------------------------------
// Small pure helpers (fail-closed option/input hygiene)
// ---------------------------------------------------------------------------

function sweepError(code, message, ErrorCtor = TypeError) {
  const err = new ErrorCtor(message);
  err.code = code;
  return err;
}

function isArraySafe(value) {
  try {
    return Array.isArray(value);
  } catch {
    return false;
  }
}

function isPlainObject(value) {
  if (value === null || typeof value !== 'object') return false;
  if (isArraySafe(value)) return false;
  let proto;
  try {
    proto = Object.getPrototypeOf(value);
  } catch {
    return false;
  }
  return proto === Object.prototype || proto === null;
}

function safeGet(obj, key) {
  try {
    return obj[key];
  } catch {
    return undefined;
  }
}

function isFunctionSafe(value) {
  try {
    return typeof value === 'function';
  } catch {
    return false;
  }
}

function hasOwnSafe(obj, key) {
  try {
    return Object.prototype.hasOwnProperty.call(obj, key);
  } catch {
    return false;
  }
}

function describeValue(value) {
  if (value === undefined) return 'undefined';
  if (value === null) return 'null';
  const type = typeof value;
  if (type === 'string') return JSON.stringify(value);
  if (type === 'number') return Number.isNaN(value) ? 'NaN' : String(value);
  if (type === 'boolean') return String(value);
  if (type === 'symbol' || type === 'bigint' || type === 'function') return type;
  try {
    if (Array.isArray(value)) return 'array';
  } catch {
    return '[unreadable]';
  }
  return type;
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

function readOwnOnce(obj, key) {
  let has;
  try {
    has = Object.prototype.hasOwnProperty.call(obj, key);
  } catch {
    return { present: false, unreadable: true };
  }
  if (!has) return { present: false, unreadable: false };
  let value;
  try {
    value = obj[key];
  } catch {
    return { present: true, unreadable: true };
  }
  if (value === undefined) return { present: false, unreadable: false };
  return { present: true, unreadable: false, value };
}

function deepFreeze(value, seen = new Set()) {
  if (value === null || typeof value !== 'object' || seen.has(value)) return value;
  seen.add(value);
  for (const key of Object.keys(value)) {
    try { deepFreeze(value[key], seen); } catch { /* ignore unreadable */ }
  }
  return Object.freeze(value);
}

function copyPlainValue(value, depth = 0) {
  if (value === null || typeof value !== 'object') {
    return typeof value === 'number' && Object.is(value, -0) ? 0 : value;
  }
  if (depth > 12) return '[max-depth]';
  if (isArraySafe(value)) {
    let len = 0;
    try { len = value.length; } catch { len = 0; }
    const out = [];
    const cap = Number.isSafeInteger(len) && len > 0 ? len : 0;
    for (let i = 0; i < cap; i += 1) {
      let item;
      try { item = value[i]; } catch { item = null; }
      out.push(copyPlainValue(item, depth + 1));
    }
    return out;
  }
  const out = {};
  let keys = [];
  try { keys = Object.keys(value); } catch { return out; }
  for (const key of keys) {
    if (key === '__proto__') continue;
    let item;
    try { item = value[key]; } catch { continue; }
    out[key] = copyPlainValue(item, depth + 1);
  }
  return out;
}

function scanOptionKeys(obj, label, allowedSet, errorCode = 'unknown-option') {
  let keys;
  try {
    keys = Object.keys(obj);
  } catch {
    throw sweepError('unreadable-option', `${label} 属性枚举失败（getter/Proxy 抛错）`, Error);
  }
  for (const key of keys) {
    if (key === '__proto__') {
      throw sweepError('forbidden-key', `${label}.__proto__ 为不安全键名，拒绝配置`);
    }
    if (typeof key === 'string' && key.includes('_')) {
      throw sweepError('snake-case-key', `${label}.${key} 为 snake_case/下划线键名；只接受 camelCase 规范字段`);
    }
    if (!allowedSet.has(key)) {
      throw sweepError(errorCode, `未知配置项 ${label}.${key}`);
    }
  }
  return keys;
}

function readOptionField(obj, key, label) {
  const field = readOwnOnce(obj, key);
  if (field.unreadable) throw sweepError('unreadable-option', `${label}.${key} 无法读取（getter/Proxy 抛错）`);
  return field;
}

function requireNonEmptyString(value, label) {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw sweepError('invalid-option', `${label} 必须为非空字符串（收到 ${describeValue(value)}）`);
  }
  return value;
}

function requirePositiveSafeInteger(value, label, min = 1) {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min) {
    throw sweepError('invalid-option', `${label} 必须为 >=${min} 的安全整数（收到 ${describeValue(value)}）`);
  }
  return value === 0 ? 0 : value;
}

// ---------------------------------------------------------------------------
// Option normalization
// ---------------------------------------------------------------------------

export function normalizeSweepGames(raw) {
  let source;
  if (raw === undefined || raw === null) {
    source = [...M2_PAGEERROR_FORMAL_GAMES];
  } else if (typeof raw === 'string') {
    source = raw.split(',').map((s) => s.trim()).filter(Boolean);
  } else if (isArraySafe(raw)) {
    source = [];
    for (let i = 0; i < raw.length; i += 1) {
      const item = raw[i];
      if (typeof item !== 'string') {
        throw sweepError('invalid-option', `games[${i}] 必须为字符串（收到 ${describeValue(item)}）`);
      }
      const trimmed = item.trim();
      if (trimmed) source.push(trimmed);
    }
  } else {
    throw sweepError('invalid-option', `games 必须为字符串或字符串数组（收到 ${describeValue(raw)}）`);
  }
  if (source.length === 0) throw sweepError('invalid-option', 'games 至少需要列出 1 款游戏');
  const seen = new Set();
  const out = [];
  for (const id of source) {
    if (!GAME_SET.has(id)) {
      throw sweepError('invalid-option', `不支持的 M2 游戏 ${JSON.stringify(id)}（支持：${M2_GAMES.join(', ')}）`);
    }
    if (seen.has(id)) throw sweepError('invalid-option', `games 重复列出游戏 ${JSON.stringify(id)}`);
    seen.add(id);
    out.push(id);
  }
  return out;
}

function normalizeStepsByGame(raw) {
  const map = new Map();
  if (raw === undefined || raw === null) return map;
  if (!isPlainObject(raw)) {
    throw sweepError('invalid-option', `stepsByGame 必须为纯对象（收到 ${describeValue(raw)}）`);
  }
  const keys = scanOptionKeys(raw, 'stepsByGame', GAME_SET);
  for (const gameId of keys) {
    const field = readOptionField(raw, gameId, 'stepsByGame');
    if (!field.present) continue;
    if (!isArraySafe(field.value)) {
      throw sweepError('invalid-option', `stepsByGame.${gameId} 必须为步骤数组（收到 ${describeValue(field.value)}）`);
    }
    try {
      assertValidSteps(gameId, field.value);
    } catch (err) {
      throw sweepError('invalid-trajectory', `stepsByGame.${gameId} 轨迹非法: ${clipMessage(err, 300)}`);
    }
    map.set(gameId, field.value.map((step) => ({ ...step })));
  }
  return map;
}

function normalizeReadySelectors(raw) {
  const map = new Map();
  if (raw === undefined || raw === null) return map;
  if (!isPlainObject(raw)) {
    throw sweepError('invalid-option', `readySelectors 必须为纯对象（收到 ${describeValue(raw)}）`);
  }
  const keys = scanOptionKeys(raw, 'readySelectors', GAME_SET);
  for (const gameId of keys) {
    const field = readOptionField(raw, gameId, 'readySelectors');
    if (!field.present) continue;
    if (typeof field.value !== 'string') {
      throw sweepError('invalid-option', `readySelectors.${gameId} 必须为字符串（收到 ${describeValue(field.value)}）`);
    }
    map.set(gameId, field.value);
  }
  return map;
}

function normalizeViewport(raw) {
  const out = {
    width: M2_VIEWPORT.width,
    height: M2_VIEWPORT.height,
    deviceScaleFactor: M2_VIEWPORT.deviceScaleFactor,
  };
  if (raw === undefined || raw === null) return out;
  if (!isPlainObject(raw)) {
    throw sweepError('invalid-option', `viewport 必须为纯对象（收到 ${describeValue(raw)}）`);
  }
  scanOptionKeys(raw, 'viewport', VIEWPORT_KEYS);
  const widthField = readOptionField(raw, 'width', 'viewport');
  if (widthField.present) out.width = requirePositiveSafeInteger(widthField.value, 'viewport.width');
  const heightField = readOptionField(raw, 'height', 'viewport');
  if (heightField.present) out.height = requirePositiveSafeInteger(heightField.value, 'viewport.height');
  const dsfField = readOptionField(raw, 'deviceScaleFactor', 'viewport');
  if (dsfField.present) {
    if (typeof dsfField.value !== 'number' || !Number.isFinite(dsfField.value) || dsfField.value <= 0) {
      throw sweepError('invalid-option', `viewport.deviceScaleFactor 必须为正有限数（收到 ${describeValue(dsfField.value)}）`);
    }
    out.deviceScaleFactor = dsfField.value;
  }
  return out;
}

function normalizeSlotOption(raw) {
  if (raw === undefined || raw === null) return null;
  if (!isPlainObject(raw)) {
    throw sweepError('invalid-option', `slot 必须为纯对象（收到 ${describeValue(raw)}）`);
  }
  scanOptionKeys(raw, 'slot', SLOT_OPTION_KEYS);
  const teamField = readOptionField(raw, 'teamDir', 'slot');
  if (!teamField.present) throw sweepError('invalid-option', 'slot.teamDir 为必填非空字符串');
  const slot = { teamDir: path.resolve(requireNonEmptyString(teamField.value, 'slot.teamDir')) };
  const ownerField = readOptionField(raw, 'owner', 'slot');
  if (ownerField.present) slot.owner = requireNonEmptyString(ownerField.value, 'slot.owner');
  const taskField = readOptionField(raw, 'task', 'slot');
  if (taskField.present) slot.task = requireNonEmptyString(taskField.value, 'slot.task');
  const pidField = readOptionField(raw, 'pid', 'slot');
  if (pidField.present) slot.pid = requirePositiveSafeInteger(pidField.value, 'slot.pid');
  return slot;
}

function validateBrowserObject(target, label) {
  if (target === null || typeof target !== 'object' || isArraySafe(target)) {
    throw sweepError('invalid-driver', `${label} 必须为提供 newContext() 的 Playwright 风格对象（收到 ${describeValue(target)}）`);
  }
  const newContext = safeGet(target, 'newContext');
  if (!isFunctionSafe(newContext)) {
    throw sweepError('invalid-driver', `${label}.newContext 必须为函数（收到 ${describeValue(newContext)}）`);
  }
  return target;
}

export function normalizeSweepOptions(raw) {
  if (raw === undefined || raw === null) raw = {};
  if (!isPlainObject(raw)) {
    throw sweepError('invalid-options', `options 必须为纯对象（收到 ${describeValue(raw)}）`);
  }
  scanOptionKeys(raw, 'options', OPTION_KEYS);

  const opts = {};
  const armField = readOptionField(raw, 'arm', 'options');
  const arm = armField.present ? armField.value : DEFAULT_SWEEP_ARM;
  if (typeof arm !== 'string' || !LOCAL_SWEEP_ALLOWED_ARMS.includes(arm)) {
    throw sweepError('invalid-option', `options.arm 只接受 ${LOCAL_SWEEP_ALLOWED_ARMS.join(', ')}（本 runner 只加载原版页面；收到 ${describeValue(arm)}；M349 允许臂 ${M2_PAGEERROR_ALLOWED_ARMS.join(', ')} 中的 bridge/opt-in 需注入 bundle，不在本 runner 范围）`);
  }
  opts.arm = arm;

  const gamesField = readOptionField(raw, 'games', 'options');
  opts.games = normalizeSweepGames(gamesField.present ? gamesField.value : undefined);

  const stepsField = readOptionField(raw, 'stepsByGame', 'options');
  opts.stepsByGame = normalizeStepsByGame(stepsField.present ? stepsField.value : undefined);

  const readyField = readOptionField(raw, 'readySelectors', 'options');
  opts.readySelectors = normalizeReadySelectors(readyField.present ? readyField.value : undefined);

  const viewportField = readOptionField(raw, 'viewport', 'options');
  opts.viewport = normalizeViewport(viewportField.present ? viewportField.value : undefined);

  const readTimeout = (key, fallback) => {
    const field = readOptionField(raw, key, 'options');
    if (!field.present) return fallback;
    return requirePositiveSafeInteger(field.value, `options.${key}`);
  };
  opts.stepTimeoutMs = readTimeout('stepTimeoutMs', DEFAULT_STEP_TIMEOUT_MS);
  opts.gotoTimeoutMs = readTimeout('gotoTimeoutMs', DEFAULT_GOTO_TIMEOUT_MS);
  opts.readyTimeoutMs = readTimeout('readyTimeoutMs', DEFAULT_READY_TIMEOUT_MS);

  const browserField = readOptionField(raw, 'browser', 'options');
  const driverField = readOptionField(raw, 'driver', 'options');
  if (browserField.present && browserField.value !== null && driverField.present && driverField.value !== null) {
    throw sweepError('invalid-option', 'options.browser 与 options.driver 只能提供一个');
  }
  let browser = null;
  if (browserField.present && browserField.value !== null) browser = validateBrowserObject(browserField.value, 'options.browser');
  else if (driverField.present && driverField.value !== null) browser = validateBrowserObject(driverField.value, 'options.driver');
  opts.browser = browser;

  const chromiumField = readOptionField(raw, 'chromium', 'options');
  let chromium = null;
  if (chromiumField.present && chromiumField.value !== null) {
    if (typeof chromiumField.value !== 'object' || isArraySafe(chromiumField.value)) {
      throw sweepError('invalid-driver', `options.chromium 必须为提供 launch() 的对象（收到 ${describeValue(chromiumField.value)}）`);
    }
    if (!isFunctionSafe(safeGet(chromiumField.value, 'launch'))) {
      throw sweepError('invalid-driver', 'options.chromium.launch 必须为函数');
    }
    chromium = chromiumField.value;
  }
  opts.chromium = chromium;

  const readOptionalFunction = (key) => {
    const field = readOptionField(raw, key, 'options');
    if (!field.present || field.value === null) return null;
    if (!isFunctionSafe(field.value)) {
      throw sweepError('invalid-option', `options.${key} 必须为函数（收到 ${describeValue(field.value)}）`);
    }
    return field.value;
  };
  opts.launchBrowser = readOptionalFunction('launchBrowser');
  opts.loadChromium = readOptionalFunction('loadChromium');
  opts.now = readOptionalFunction('now');
  opts.log = readOptionalFunction('log');

  const realBrowserField = readOptionField(raw, 'realBrowser', 'options');
  if (realBrowserField.present && realBrowserField.value !== null) {
    if (typeof realBrowserField.value !== 'boolean') {
      throw sweepError('invalid-option', `options.realBrowser 必须为布尔值（收到 ${describeValue(realBrowserField.value)}）`);
    }
    opts.realBrowser = realBrowserField.value;
  } else {
    opts.realBrowser = false;
  }

  const readOptionalString = (key, { resolve = false } = {}) => {
    const field = readOptionField(raw, key, 'options');
    if (!field.present || field.value === null) return null;
    const text = requireNonEmptyString(field.value, `options.${key}`);
    return resolve ? path.resolve(text) : text;
  };
  opts.gamesRoot = readOptionalString('gamesRoot', { resolve: true });
  opts.serverUrl = readOptionalString('serverUrl');
  opts.outDir = readOptionalString('outDir');
  opts.teamDir = readOptionalString('teamDir', { resolve: true });
  opts.slotOwner = readOptionalString('slotOwner');
  opts.slotTask = readOptionalString('slotTask');
  opts.typoraRoot = readOptionalString('typoraRoot', { resolve: true });
  opts.chromePath = readOptionalString('chromePath', { resolve: true });
  opts.cwd = readOptionalString('cwd', { resolve: true }) || process.cwd();

  const slotField = readOptionField(raw, 'slot', 'options');
  opts.slot = normalizeSlotOption(slotField.present ? slotField.value : undefined);

  const slotPidField = readOptionField(raw, 'slotPid', 'options');
  opts.slotPid = slotPidField.present && slotPidField.value !== null
    ? requirePositiveSafeInteger(slotPidField.value, 'options.slotPid')
    : null;

  const envField = readOptionField(raw, 'env', 'options');
  if (envField.present && envField.value !== null) {
    if (!isPlainObject(envField.value)) {
      throw sweepError('invalid-option', `options.env 必须为纯对象（收到 ${describeValue(envField.value)}）`);
    }
    opts.env = envField.value;
  } else {
    opts.env = null;
  }

  const headlessField = readOptionField(raw, 'headless', 'options');
  if (headlessField.present && headlessField.value !== null) {
    if (typeof headlessField.value !== 'boolean') {
      throw sweepError('invalid-option', `options.headless 必须为布尔值（收到 ${describeValue(headlessField.value)}）`);
    }
    opts.headless = headlessField.value;
  } else {
    opts.headless = true;
  }
  return opts;
}

// ---------------------------------------------------------------------------
// Lazy Playwright resolution (read-only reuse; explicit root is authoritative
// so a bad explicit root fails closed instead of falling through to other
// checkouts and launching Chrome in pure-Node tests)
// ---------------------------------------------------------------------------

export function resolveLocalSweepPlaywright(options = {}) {
  const opts = isPlainObject(options) ? options : {};
  const env = isPlainObject(opts.env) ? opts.env : process.env;
  const envRoot = env && typeof env.AUDIT_TYPORA_ROOT === 'string' && env.AUDIT_TYPORA_ROOT
    ? path.resolve(env.AUDIT_TYPORA_ROOT)
    : null;
  const explicitOpt = typeof opts.typoraRoot === 'string' && opts.typoraRoot
    ? path.resolve(opts.typoraRoot)
    : null;
  const explicit = explicitOpt || envRoot;
  const candidates = [];
  if (explicit) {
    candidates.push(explicit);
  } else {
    const mainRoot = resolveMainCheckoutRoot(typeof opts.cwd === 'string' && opts.cwd ? opts.cwd : process.cwd());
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
// Trace assembly (M349 raw trace shape; only measured collector channels are
// emitted — unmeasured channels stay ABSENT, never fabricated as 0/[])
// ---------------------------------------------------------------------------

function buildCollectorMetadata(outcome) {
  const o = isPlainObject(outcome) ? outcome : {};
  const measuredChannels = isArraySafe(o.measuredChannels)
    ? o.measuredChannels.filter((name) => typeof name === 'string').slice()
    : [];
  const unmeasuredChannels = isArraySafe(o.unmeasuredChannels)
    ? o.unmeasuredChannels.filter((name) => typeof name === 'string').slice()
    : M2_REMOTE_PAGEERROR_CHANNELS.slice();
  const unmeasuredReasons = {};
  if (isPlainObject(o.unmeasuredReasons)) {
    for (const name of M2_REMOTE_PAGEERROR_CHANNELS) {
      const reason = safeGet(o.unmeasuredReasons, name);
      if (typeof reason === 'string' && reason) unmeasuredReasons[name] = reason;
    }
  }
  for (const name of unmeasuredChannels) {
    if (!hasOwnSafe(unmeasuredReasons, name)) {
      unmeasuredReasons[name] = typeof o.status === 'string' && o.status ? o.status : 'unmeasured';
    }
  }
  const errors = [];
  if (isArraySafe(o.errors)) {
    for (const item of o.errors) {
      const isObj = item !== null && typeof item === 'object';
      errors.push({
        stage: String(isObj && safeGet(item, 'stage') !== undefined ? safeGet(item, 'stage') : 'unknown'),
        code: String(isObj && safeGet(item, 'code') !== undefined ? safeGet(item, 'code') : 'unknown'),
        message: clipMessage(isObj && safeGet(item, 'message') !== undefined ? safeGet(item, 'message') : item, 300),
      });
    }
  }
  return {
    status: typeof o.status === 'string' && o.status ? o.status : 'unknown',
    schemaVersion: typeof o.schemaVersion === 'string' && o.schemaVersion ? o.schemaVersion : null,
    measuredChannels,
    unmeasuredChannels,
    unmeasuredReasons,
    errors,
    pageErrorsSource: typeof o.pageErrorsSource === 'string' && o.pageErrorsSource ? o.pageErrorsSource : null,
  };
}

export function buildSweepTrace(input = {}) {
  const o = isPlainObject(input) ? input : {};
  const stepsIn = isArraySafe(o.steps) ? o.steps : [];
  const stepList = stepsIn.map((step) => {
    const rec = {};
    if (isPlainObject(step)) {
      for (const key of Object.keys(step)) {
        if (key === '__proto__') continue;
        rec[key] = copyPlainValue(safeGet(step, key));
      }
    }
    return rec;
  });
  const expectedSteps = Number.isSafeInteger(o.expectedSteps) && o.expectedSteps >= 0 ? o.expectedSteps : 0;
  const flowError = typeof o.flowError === 'string' && o.flowError.length > 0 ? o.flowError : null;
  const outcome = isPlainObject(o.outcome) ? o.outcome : buildUnavailableCollectorOutcome('not-attached', null, null);
  const trace = {
    gameId: o.gameId,
    arm: o.arm,
    steps: stepList,
    flowError,
    completedArm: flowError === null && stepList.length === expectedSteps,
    expectedSteps,
  };
  const traceChannels = isPlainObject(outcome.traceChannels) ? outcome.traceChannels : {};
  for (const name of M2_REMOTE_PAGEERROR_CHANNELS) {
    if (!hasOwnSafe(traceChannels, name)) continue;
    const value = safeGet(traceChannels, name);
    if (value === undefined) continue;
    trace[name] = copyPlainValue(value);
  }
  trace.pageErrorCollector = buildCollectorMetadata(outcome);
  return trace;
}

function makePlaceholderTrace(gameId, arm, expectedSteps, status, code, message) {
  const flowError = clipMessage(message, 800);
  const outcome = buildUnavailableCollectorOutcome(
    typeof status === 'string' && status ? status : 'not-run',
    { stage: 'arm', code: code || status || 'not-run', message: clipMessage(message, 300) },
    null,
  );
  return buildSweepTrace({ gameId, arm, steps: [], flowError, expectedSteps, outcome });
}

// ---------------------------------------------------------------------------
// Per-game arm (fresh context -> page -> attach collector -> goto -> steps ->
// collect/detach -> context.close)
// ---------------------------------------------------------------------------

async function withTimeout(promise, ms, label) {
  let timer = null;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} 超时（>${ms}ms）`)), ms);
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function runGameArm(browser, spec, baseUrl, arm, cfg) {
  const {
    log, viewport, stepTimeoutMs, gotoTimeoutMs, readyTimeoutMs,
  } = cfg;
  const steps = [];
  let flowError = null;
  let context = null;
  let page = null;
  let collector = null;
  let collectorOutcome = null;
  let readyWaitError = null;
  let contextOpened = false;
  let contextClosed = false;
  let contextCloseError = null;
  const normalizedBase = String(baseUrl).replace(/\/+$/, '');
  const url = `${normalizedBase}/${spec.id}/${spec.entry}`;
  try {
    log(`[local-sweep] context start game=${spec.id} arm=${arm}`);
    context = await browser.newContext({
      viewport: { width: viewport.width, height: viewport.height },
      deviceScaleFactor: viewport.deviceScaleFactor,
    });
    if (!context || !isFunctionSafe(safeGet(context, 'newPage'))) {
      throw new Error('browser.newContext() returned no newPage()');
    }
    contextOpened = true;
    page = await context.newPage();
    if (!page) throw new Error('context.newPage() returned null');
    // Attach the M356 collector right after newPage, before navigation, so its
    // unhandledrejection init script and page/context listeners cover the whole
    // arm. Attach failure stays fail-closed (collector null, all channels
    // absent from the trace).
    const attached = await attachArmPageErrorCollector(page, context);
    collector = attached.collector;
    if (attached.error) {
      collectorOutcome = buildUnavailableCollectorOutcome('attach-failed', attached.error, null);
      log(`[local-sweep] collector attach FAIL game=${spec.id} stage=${attached.error.stage} code=${attached.error.code} msg=${clipMessage(attached.error.message, 160)}`);
    }
    let response = null;
    try {
      response = await withTimeout(
        page.goto(url, { waitUntil: 'load', timeout: gotoTimeoutMs }),
        gotoTimeoutMs + 5000,
        `goto(${spec.id})`,
      );
    } catch (err) {
      throw new Error(`goto failed: ${clipMessage(err, 500)}`);
    }
    if (response && isFunctionSafe(safeGet(response, 'status'))) {
      const status = response.status();
      if (typeof status === 'number' && Number.isFinite(status) && (status < 200 || status >= 400)) {
        throw new Error(`load failed: HTTP ${status} for ${url}`);
      }
    }
    if (isFunctionSafe(safeGet(page, 'waitForTimeout'))) await page.waitForTimeout(800);
    if (spec.readySelector && isFunctionSafe(safeGet(page, 'waitForSelector'))) {
      try {
        await page.waitForSelector(spec.readySelector, { state: 'visible', timeout: readyTimeoutMs });
        log(`[local-sweep] ready game=${spec.id} selector=${spec.readySelector}`);
      } catch (err) {
        readyWaitError = clipMessage(err, 300);
        log(`[local-sweep] ready WAIT FAIL game=${spec.id} selector=${spec.readySelector}: ${readyWaitError}`);
      }
    }
    for (let i = 0; i < spec.steps.length; i += 1) {
      const step = spec.steps[i];
      const rec = {
        index: i,
        name: step.name,
        action: step.action,
        ok: true,
      };
      log(`[local-sweep] step ${i}/${spec.steps.length} ${step.name} (${step.action}) game=${spec.id} arm=${arm}`);
      try {
        await executeStepAction(page, step, stepTimeoutMs);
        if (isFunctionSafe(safeGet(page, 'waitForTimeout'))) await page.waitForTimeout(80);
      } catch (err) {
        rec.ok = false;
        rec.error = { message: clipMessage(err, 500) };
        log(`[local-sweep] step FAIL game=${spec.id} ${step.name}: ${rec.error.message}`);
      }
      steps.push(rec);
    }
    log(`[local-sweep] game done game=${spec.id} steps=${steps.length}/${spec.steps.length}`);
  } catch (err) {
    flowError = clipMessage(err && err.stack ? err.stack : err, 800);
  } finally {
    // collect (refresh rejections + white probe) and detach BEFORE the normal
    // context.close(); a close while attached would be recorded as a crash.
    if (collector) {
      try {
        collectorOutcome = await finalizeArmPageErrorCollector(collector);
      } catch (err) {
        try { collector.detach(); } catch { /* best effort */ }
        collectorOutcome = buildUnavailableCollectorOutcome('collect-failed', {
          stage: 'collect',
          code: 'collect-failed',
          message: clipMessage(err, 300),
        }, null);
      }
    }
    if (!collectorOutcome) {
      collectorOutcome = buildUnavailableCollectorOutcome(
        contextOpened ? 'not-attached' : 'context-failed',
        flowError
          ? { stage: 'arm', code: contextOpened ? 'not-attached' : 'context-failed', message: clipMessage(flowError, 300) }
          : null,
        null,
      );
    }
    if (context) {
      try {
        await context.close();
        contextClosed = true;
      } catch (err) {
        contextCloseError = clipMessage(err, 200);
      }
    }
  }
  const trace = buildSweepTrace({
    gameId: spec.id,
    arm,
    steps,
    flowError,
    expectedSteps: spec.steps.length,
    outcome: collectorOutcome,
  });
  const anyFailedStep = steps.some((step) => step.ok === false);
  let runStatus;
  if (flowError !== null) runStatus = contextOpened ? 'flow-error' : 'context-failed';
  else if (anyFailedStep) runStatus = 'swept-with-failed-steps';
  else runStatus = 'swept';
  const meta = {
    gameId: spec.id,
    requested: true,
    status: runStatus,
    flowError,
    stepsRun: steps.length,
    expectedSteps: spec.steps.length,
    completedArm: trace.completedArm === true,
    collectorStatus: trace.pageErrorCollector.status,
    contextOpened,
    contextClosed,
    readyWaitError,
    contextCloseError,
  };
  return { trace, meta };
}

// ---------------------------------------------------------------------------
// Output writer (out/ only; resolveOutDir refuses anything under reports/)
// ---------------------------------------------------------------------------

function writeAtomic(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, text, 'utf8');
  fs.renameSync(tmp, file);
}

export function writeLocalSweepOutputs(outDir, report) {
  if (typeof outDir !== 'string' || outDir.trim().length === 0) {
    throw sweepError('invalid-option', 'writeLocalSweepOutputs 需要非空 outDir（out/ 目录）');
  }
  const safeOut = resolveOutDir(outDir);
  fs.mkdirSync(safeOut, { recursive: true });
  const files = [];
  const resultsPath = path.join(safeOut, 'local-sweep-results.json');
  writeAtomic(resultsPath, `${JSON.stringify(report, null, 2)}\n`);
  files.push(resultsPath);
  const traces = report && isArraySafe(report.traces) ? report.traces : null;
  if (traces && traces.length > 0) {
    const rawPath = path.join(safeOut, 'pageerror-raw-traces.json');
    writeAtomic(rawPath, `${JSON.stringify({
      schemaVersion: M2_PAGEERROR_SWEEP_SCHEMA_VERSION,
      mission: 'M368',
      traces,
    }, null, 2)}\n`);
    files.push(rawPath);
  }
  return files;
}

// ---------------------------------------------------------------------------
// Main runner
// ---------------------------------------------------------------------------

export async function runLocalSweep(options = undefined) {
  const opts = normalizeSweepOptions(options);
  const log = opts.log || (() => {});
  const generatedAt = new Date().toISOString();
  const startedAtMs = Date.now();
  const formalGames = [...M2_PAGEERROR_FORMAL_GAMES];
  const requestedSet = new Set(opts.games);
  const arm = opts.arm;
  const specs = new Map();
  for (const gameId of formalGames) {
    const injectedSteps = opts.stepsByGame.get(gameId);
    const steps = injectedSteps
      ? injectedSteps.map((step) => ({ ...step }))
      : getSweepSteps(gameId).map((step) => ({ ...step }));
    specs.set(gameId, {
      id: gameId,
      entry: GAME_ENTRY[gameId] || 'index.html',
      readySelector: opts.readySelectors.has(gameId)
        ? opts.readySelectors.get(gameId)
        : (LOCAL_SWEEP_READY_SELECTORS[gameId] || ''),
      steps,
    });
  }
  const resolvedOutDir = opts.outDir ? resolveOutDir(opts.outDir) : null;
  const env = opts.env || process.env;
  const cwd = opts.cwd;
  const injectedLauncher = Boolean(opts.browser || opts.chromium || opts.launchBrowser || opts.loadChromium);
  const explicitSlot = Boolean(opts.slot || opts.teamDir);
  const shouldLeaseSlot = explicitSlot || !injectedLauncher;
  const viewport = opts.viewport;

  let slotHandle = null;
  let slotStatus = {
    status: shouldLeaseSlot ? 'not-acquired' : 'skipped-injected-driver',
    chromeLockHeld: false,
  };
  const cleanup = {
    contextsOpened: 0,
    contextsClosed: 0,
    serverClosed: false,
    browserClosed: false,
    browserLaunched: false,
    slotReleased: false,
  };
  const tracesByGame = new Map();
  const runsMeta = new Map();
  const siteMissingReasons = new Map();
  let failure = null;
  let serverInfo = null;
  let browser = opts.browser || null;
  let launchedByRunner = false;
  let driverInfo = null;
  let chromePath = null;
  let gamesRoot = null;
  let baseUrl = null;
  let staticServerUsed = false;
  const fail = (status, reason) => {
    if (!failure) failure = { status, reason: String(reason || status) };
  };
  const browserRequested = opts.realBrowser === true
    || injectedLauncher
    || explicitSlot
    || Boolean(opts.typoraRoot);
  if (!browserRequested) {
    fail('not-run', 'browser arm not requested (pass realBrowser: true, slot/teamDir, typoraRoot, or an injected browser/chromium driver)');
  }
  const addPlaceholder = (gameId, status, code, message) => {
    const spec = specs.get(gameId);
    const trace = makePlaceholderTrace(gameId, arm, spec.steps.length, status, code, message);
    tracesByGame.set(gameId, trace);
    runsMeta.set(gameId, {
      gameId,
      requested: requestedSet.has(gameId),
      status,
      flowError: trace.flowError,
      stepsRun: 0,
      expectedSteps: spec.steps.length,
      completedArm: false,
      collectorStatus: trace.pageErrorCollector.status,
      contextOpened: false,
      contextClosed: false,
      readyWaitError: null,
      contextCloseError: null,
    });
  };

  try {
    // 1. Sites / base URL resolution (read-only input; missing sites are
    //    per-game fail-closed placeholders, never skipped silently).
    const siteDirs = new Map();
    if (failure) {
      // not requested: no browser, no slot, no filesystem or driver access
    } else if (typeof opts.serverUrl === 'string' && opts.serverUrl) {
      baseUrl = opts.serverUrl.replace(/\/+$/, '');
    } else if (injectedLauncher && !opts.gamesRoot) {
      // Injected fake driver with no site tree: the driver records URLs
      // without navigating anywhere real. Pure-Node tests never touch games/.
      baseUrl = 'http://127.0.0.1:0';
    } else {
      let rootError = null;
      if (opts.gamesRoot) {
        gamesRoot = opts.gamesRoot;
      } else {
        try {
          gamesRoot = resolveGamesRoot(undefined);
        } catch (err) {
          gamesRoot = null;
          rootError = clipMessage(err, 500);
        }
      }
      if (!gamesRoot) {
        fail('games-root-unavailable', `unable to resolve games root: ${rootError || 'unknown'}`);
      } else {
        for (const gameId of formalGames) {
          if (!requestedSet.has(gameId)) continue;
          try {
            siteDirs.set(gameId, gameSiteDir(gamesRoot, gameId));
          } catch (err) {
            siteMissingReasons.set(gameId, clipMessage(err, 400));
          }
        }
        if (siteDirs.size === 0) {
          fail('no-sites', `no requested games/<id>/site directories found under ${gamesRoot}`);
        }
      }
    }

    // 2. Resolve the browser driver lazily (never launches; explicit
    //    typoraRoot/AUDIT_TYPORA_ROOT is authoritative and fails closed).
    let chromium = opts.chromium || null;
    if (!failure && !browser && !opts.launchBrowser) {
      if (!chromium && opts.loadChromium) {
        let resolved = null;
        try {
          resolved = await opts.loadChromium({ env, typoraRoot: opts.typoraRoot, cwd });
        } catch (err) {
          fail('driver-unavailable', `browser driver unavailable: ${clipMessage(err, 400)}`);
        }
        if (!failure) {
          if (
            resolved
            && resolved.ok === true
            && resolved.chromium
            && isFunctionSafe(safeGet(resolved.chromium, 'launch'))
          ) {
            chromium = resolved.chromium;
            driverInfo = resolved.info || null;
          } else {
            fail('driver-unavailable', (resolved && resolved.reason) || 'browser driver unavailable (no chromium.launch)');
          }
        }
      } else if (!chromium) {
        const resolved = resolveLocalSweepPlaywright({ env, typoraRoot: opts.typoraRoot, cwd });
        if (resolved.ok) {
          chromium = resolved.chromium;
          driverInfo = resolved.info || null;
        } else {
          fail('driver-unavailable', resolved.reason);
        }
      }
      if (!failure && (!chromium || !isFunctionSafe(safeGet(chromium, 'launch')))) {
        fail('driver-unavailable', 'chromium.launch unavailable');
      }
    }

    // 3. .team/slots lease (ONE slot, atomic wx create; never chrome.lock).
    if (!failure && shouldLeaseSlot) {
      const slotCfg = opts.slot || {};
      const teamDir = slotCfg.teamDir || opts.teamDir || resolveMainCheckoutRoot(cwd);
      if (!teamDir) {
        fail('slot-unavailable', 'unable to locate main checkout .team/ (pass slot/teamDir or run from the repo)');
      } else {
        const owner = slotCfg.owner || opts.slotOwner || DEFAULT_SLOT_OWNER;
        const task = slotCfg.task || opts.slotTask || DEFAULT_SLOT_TASK;
        const pidRaw = slotCfg.pid !== undefined ? slotCfg.pid : opts.slotPid;
        const pid = Number.isInteger(pidRaw) && pidRaw > 0 ? pidRaw : undefined;
        slotHandle = acquireLocalSlot({ teamDir, owner, task, pid, now: opts.now || undefined });
        slotStatus = summarizeSlotHandle(slotHandle);
        if (!slotHandle.ok) {
          fail('slot-unavailable', `slot unavailable: ${slotHandle.reason || 'unknown'}`);
        } else {
          log(`[local-sweep] slot acquired: ${slotHandle.slotFile}`);
        }
      }
    }

    // 4. Launch the browser only if the caller did not inject one.
    if (!failure && !browser) {
      try {
        if (opts.launchBrowser) {
          browser = await opts.launchBrowser({
            env,
            chromePath: opts.chromePath || null,
            headless: opts.headless !== false,
            auditRoot: AUDIT_ROOT,
            gamesRoot,
            baseUrl,
            log,
          });
          launchedByRunner = true;
        } else {
          chromePath = opts.chromePath || resolveChromeExecutable(env);
          browser = await chromium.launch({
            executablePath: chromePath || undefined,
            headless: opts.headless !== false,
            args: ['--no-sandbox'],
          });
          launchedByRunner = true;
        }
        cleanup.browserLaunched = launchedByRunner;
      } catch (err) {
        fail('launch-failed', `browser launch failed: ${clipMessage(err, 400)}`);
      }
      if (!failure && (!browser || !isFunctionSafe(safeGet(browser, 'newContext')))) {
        fail('driver-error', 'browser object has no newContext()');
      }
    }

    // 5. Read-only static server over games/<id>/site (M343 startStaticServer).
    if (!failure && !opts.serverUrl && !(injectedLauncher && !opts.gamesRoot)) {
      const rootByGame = {};
      for (const [gameId, dir] of siteDirs) rootByGame[gameId] = dir;
      try {
        serverInfo = await startStaticServer(rootByGame);
        baseUrl = serverInfo.url;
        staticServerUsed = true;
        log(`[local-sweep] static server ${baseUrl} roots=${Object.keys(rootByGame).join(',')}`);
      } catch (err) {
        fail('server-error', `static server failed: ${clipMessage(err, 400)}`);
      }
    }

    // 6. Nine-game sweep in formal order; every other formal game gets an
    //    explicit placeholder trace so the section always covers nine games.
    if (!failure && baseUrl) {
      const noFileSiteCheck = Boolean(opts.serverUrl) || (injectedLauncher && !opts.gamesRoot);
      for (const gameId of formalGames) {
        const spec = specs.get(gameId);
        if (!requestedSet.has(gameId)) {
          addPlaceholder(gameId, 'not-requested', 'not-requested', `not-requested: game ${gameId} not requested in this local sweep run`);
          continue;
        }
        if (!noFileSiteCheck && !siteDirs.has(gameId)) {
          const reason = siteMissingReasons.get(gameId) || 'site directory missing';
          addPlaceholder(gameId, 'site-missing', 'site-missing', `site-missing: ${reason}`);
          continue;
        }
        let result;
        try {
          result = await runGameArm(browser, spec, baseUrl, arm, {
            log,
            viewport,
            stepTimeoutMs: opts.stepTimeoutMs,
            gotoTimeoutMs: opts.gotoTimeoutMs,
            readyTimeoutMs: opts.readyTimeoutMs,
          });
        } catch (err) {
          addPlaceholder(gameId, 'arm-crashed', 'arm-crashed', `arm-crashed: ${clipMessage(err && err.stack ? err.stack : err, 800)}`);
          continue;
        }
        tracesByGame.set(gameId, result.trace);
        runsMeta.set(gameId, result.meta);
        if (result.meta.contextOpened) cleanup.contextsOpened += 1;
        if (result.meta.contextClosed) cleanup.contextsClosed += 1;
      }
    }
  } catch (err) {
    fail('driver-error', `unexpected runner error: ${clipMessage(err && err.stack ? err.stack : err, 800)}`);
  } finally {
    if (serverInfo) {
      try {
        await serverInfo.close();
        cleanup.serverClosed = true;
      } catch (err) {
        cleanup.serverCloseError = clipMessage(err, 200);
      }
    }
    if (launchedByRunner && browser) {
      try {
        await browser.close();
        cleanup.browserClosed = true;
      } catch (err) {
        cleanup.browserCloseError = clipMessage(err, 200);
      }
    }
    if (slotHandle && slotHandle.ok) {
      try {
        const rel = releaseLocalSlot({
          slotPath: slotHandle.slotPath,
          owner: slotHandle.owner,
          pid: slotHandle.pid,
          now: opts.now || undefined,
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
        log(`[local-sweep] slot release: ${rel.ok ? `renamed to ${rel.releasedToBasename}` : rel.reason}`);
      } catch (err) {
        slotStatus = { ...slotStatus, released: false, releaseOk: false, releaseReason: `release threw: ${clipMessage(err, 200)}` };
      }
    }
  }

  if (failure) {
    for (const gameId of formalGames) {
      if (tracesByGame.has(gameId)) continue;
      addPlaceholder(gameId, failure.status, failure.status, `${failure.status}: ${failure.reason}`);
    }
  }
  const traces = formalGames.map((gameId) => {
    if (!tracesByGame.has(gameId)) addPlaceholder(gameId, 'not-run', 'not-run', 'game was not run');
    return tracesByGame.get(gameId);
  });

  // 7. M349 §2.1 formal pageErrors section.
  let sectionResult;
  try {
    sectionResult = buildM2PageErrorSection({
      schemaVersion: M2_PAGEERROR_SWEEP_SCHEMA_VERSION,
      mission: 'M368',
      traces,
    });
  } catch (err) {
    sectionResult = {
      ok: false,
      section: null,
      errors: [{ code: 'section-builder-threw', path: '$', message: clipMessage(err, 300) }],
      warnings: [],
    };
  }
  const section = sectionResult && sectionResult.ok === true && sectionResult.section ? sectionResult.section : null;
  const ok = !failure && sectionResult.ok === true && section !== null && section.allZero === true;
  const measuredByGame = new Map();
  if (section) {
    for (const entry of section.perGame) measuredByGame.set(entry.gameId, entry.measured === true);
  }
  const gameRuns = formalGames.map((gameId) => {
    const meta = runsMeta.get(gameId) || {
      gameId,
      requested: requestedSet.has(gameId),
      status: 'not-run',
      flowError: null,
      stepsRun: 0,
      expectedSteps: specs.get(gameId).steps.length,
      completedArm: false,
      collectorStatus: 'not-run',
      contextOpened: false,
      contextClosed: false,
      readyWaitError: null,
      contextCloseError: null,
    };
    return { ...meta, measured: measuredByGame.get(gameId) === true };
  });
  const environment = {
    runner: 'tools/m2/local-sweep.mjs (M368)',
    nodeVersion: process.version,
    platform: `${process.platform}-${process.arch}`,
    arm,
    viewport: { width: viewport.width, height: viewport.height, deviceScaleFactor: viewport.deviceScaleFactor },
    freshContextPerGame: true,
    driver: injectedLauncher ? 'injected' : 'playwright',
    playwright: driverInfo ? copyPlainValue(driverInfo) : null,
    chromePath: chromePath || opts.chromePath || null,
    headless: opts.headless !== false,
    gamesRoot: gamesRoot || null,
    serverUrl: baseUrl || null,
    staticServerUsed,
    formalWindow: false,
    timingMeasured: false,
    chromeLockHeld: false,
    startedAt: new Date(startedAtMs).toISOString(),
    durationMs: Math.max(0, Date.now() - startedAtMs),
  };
  const sectionErrors = isArraySafe(sectionResult.errors)
    ? sectionResult.errors.map((item) => ({
      code: String(safeGet(item, 'code') || 'unknown'),
      path: String(safeGet(item, 'path') || '$'),
      message: clipMessage(safeGet(item, 'message') || '', 400),
    }))
    : [];
  const reason = failure
    ? failure.reason
    : (sectionResult.ok === true ? null : (sectionErrors[0] ? sectionErrors[0].message : 'pageErrors section build failed'));
  const report = deepFreeze({
    schemaVersion: LOCAL_SWEEP_REPORT_SCHEMA_VERSION,
    mission: 'M368',
    generatedAt,
    status: failure ? failure.status : 'completed',
    ok,
    reason,
    arm,
    games: formalGames.slice(),
    requestedGames: opts.games.slice(),
    freshContextPerGame: true,
    pageErrors: section,
    sectionBuild: {
      ok: sectionResult.ok === true,
      errors: sectionErrors,
      warnings: isArraySafe(sectionResult.warnings) ? sectionResult.warnings.slice() : [],
    },
    traces: traces.map((trace) => copyPlainValue(trace)),
    gameRuns: gameRuns.map((run) => ({ ...run })),
    slot: copyPlainValue(slotStatus),
    cleanup: { ...cleanup },
    environment,
  });
  if (resolvedOutDir) {
    const files = writeLocalSweepOutputs(resolvedOutDir, report);
    log(`[local-sweep] wrote ${files.length} files to ${resolvedOutDir}`);
  }
  log(`[local-sweep] status=${report.status} ok=${report.ok} allZero=${section ? section.allZero : 'n/a'} missing=${section ? (section.missingGames.join(',') || 'none') : 'n/a'}`);
  return report;
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

export const LOCAL_SWEEP_USAGE = 'Usage: node tools/m2/local-sweep.mjs [--games <id,id,...>] [--out-dir out/m368-local-sweep] [--games-root <dir>] [--arm native] [--step-timeout-ms 20000] [--goto-timeout-ms 90000] [--chrome <path>] [--team-dir <dir>] [--help]';

export function parseArgs(argv = process.argv.slice(2)) {
  const opts = {
    games: [...M2_PAGEERROR_FORMAL_GAMES],
    outDir: DEFAULT_OUT_DIR,
    gamesRoot: undefined,
    arm: DEFAULT_SWEEP_ARM,
    stepTimeoutMs: DEFAULT_STEP_TIMEOUT_MS,
    gotoTimeoutMs: DEFAULT_GOTO_TIMEOUT_MS,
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
    else if (flag === '--games') opts.games = normalizeSweepGames(take());
    else if (flag === '--out-dir') opts.outDir = path.resolve(take());
    else if (flag === '--games-root') opts.gamesRoot = path.resolve(take());
    else if (flag === '--arm') {
      const value = take();
      if (!LOCAL_SWEEP_ALLOWED_ARMS.includes(value)) throw new Error(`--arm only supports ${LOCAL_SWEEP_ALLOWED_ARMS.join(', ')}`);
      opts.arm = value;
    } else if (flag === '--step-timeout-ms') opts.stepTimeoutMs = requirePositiveSafeInteger(Number(take()), '--step-timeout-ms');
    else if (flag === '--goto-timeout-ms') opts.gotoTimeoutMs = requirePositiveSafeInteger(Number(take()), '--goto-timeout-ms');
    else if (flag === '--chrome') opts.chromePath = path.resolve(take());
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
    console.log(LOCAL_SWEEP_USAGE);
    process.exit(0);
  }
  (async () => {
    try {
      const report = await runLocalSweep({
        games: opts.games,
        gamesRoot: opts.gamesRoot,
        outDir: opts.outDir,
        arm: opts.arm,
        stepTimeoutMs: opts.stepTimeoutMs,
        gotoTimeoutMs: opts.gotoTimeoutMs,
        chromePath: opts.chromePath,
        teamDir: opts.teamDir,
        realBrowser: true,
        log: (line) => console.error(line),
      });
      const pe = report.pageErrors;
      console.log(JSON.stringify({
        status: report.status,
        ok: report.ok,
        outDir: opts.outDir,
        requestedGames: report.requestedGames,
        pageErrors: pe
          ? {
            allZero: pe.allZero,
            missingGames: pe.missingGames,
            pageErrorsTotal: pe.pageErrorsTotal,
            nonFavicon404Total: pe.nonFavicon404Total,
            unhandledRejectionsTotal: pe.unhandledRejectionsTotal,
            whiteScreenCount: pe.whiteScreenCount,
            crashCount: pe.crashCount,
          }
          : null,
        slot: report.slot,
      }, null, 2));
      if (report.status === 'completed') process.exit(report.ok ? 0 : 1);
      process.exit(2);
    } catch (err) {
      console.error(err && err.stack ? err.stack : String(err));
      process.exit(2);
    }
  })();
}
