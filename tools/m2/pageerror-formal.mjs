// M349: M2 formal §2.1 page-errors safety section builder (pure Node, fail-closed).
//
// Aggregates the raw per-arm trace records of the 9-game M2 safety sweep
// (tools/m2/remote-worker.mjs trace shape, optionally enriched with the
// remaining §2.1 channels) into the M339 formal-gate `pageErrors` node
// (`tools/m2/formal-gate-schema.mjs` §validatePageErrors /
// `tools/m2/formal-gate-evaluator.mjs` §evaluatePageErrorsGate):
//
//   perGame[]: { gameId, measured, pageErrors, nonFavicon404,
//                unhandledRejections, whiteScreens, crashes }
//   totals:    pageErrorsTotal / nonFavicon404Total /
//              unhandledRejectionsTotal / whiteScreenCount / crashCount
//   summary:   missingGames[], allZero, missingReasons{}
//
// §2.1 caliber (M338 survey G6/G10, docs/06 §2.1/§8 M2):
//   - pageerror = 0, non-favicon 404 = 0, unhandled rejection = 0, no white
//     screen, no crash — for all 9 games and every arm;
//   - missing = unknown, never a green zero. A game is `measured: true` only
//     when every arm trace covering it is complete (has >=1 step, no failed
//     step, no flowError, completedArm !== false, expectedSteps matches when
//     declared) AND every one of the five channels was actually recorded.
//     Any absent channel / crashed arm / zero-step trace sets measured=false,
//     lists the game in missingGames, and forces allZero=false. Unmeasured
//     channel counts occupy the schema-required non-negative-integer slots as
//     0 placeholders only; `measured:false` + `missingReasons` mark them
//     unknown, so the M339 evaluator fails the page-errors gate instead of
//     reading a false green.
//   - non-favicon 404: only 404 response events carrying a URL are accepted
//     (`http404s`: URL strings or { url, status? } records; a numeric count is
//     rejected because the favicon exception cannot be applied without the
//     URL). Favicon URLs are excluded from the count: the final path segment
//     must be exactly `favicon`, `favicon.ico` / `favicon.svg` / `favicon.png`
//     (case-insensitive, query/hash ignored), or the explicit sized form
//     `favicon-<W>x<H>.ico|svg|png` (e.g. `/assets/favicon-32x32.png`). Other
//     `/favicon...` names (`/favicon-other.js`, `/favicon-maker/game.js`,
//     `/favicon.ico.bak`, `/favicon.ico2`) are NOT favicons and count.
//   - unhandledRejections / whiteScreens / crashes: raw event arrays (length),
//     non-negative integer counts, and (for whiteScreens / crashes) booleans
//     are accepted; pageErrors accepts event arrays or non-negative integer
//     counts.
//   - 9-game completeness: the trace set must cover exactly the M2 nine games
//     (M2_FORMAL_GAMES). An unknown gameId, a missing game, an unknown arm
//     name or a duplicate (gameId, arm) pair rejects the whole input.
//   - allowed arms: the M310 remote sweep arms (`native`, `native-again`,
//     `bridge-guard`) plus the M343 local dual-run ABBA arms (`opt-in`,
//     `opt-in-again`; `OPTIN_DUAL_ARMS` in tools/m2/optin-arm.mjs). Arm
//     aliases are not normalized here — only exact canonical names are
//     accepted. Arm coverage within a game is caller-trusted: one complete
//     arm is enough to measure a game, every present arm must be complete.
//
// Fail-closed input hygiene (M344/M346 pattern):
//   - every consumed field is read exactly once from own enumerable
//     properties; throwing getters / Proxy traps -> unreadable-field;
//   - only plain objects (Object.prototype or null prototype) are accepted;
//     inherited/class-instance objects, snake_case keys (any underscore key on
//     the envelope/trace/http404s record), `__proto__` own keys, undefined
//     array holes, arrays longer than MAX_ARRAY_LENGTH, NaN/Infinity/negative/
//     fractional/unsafe counts are rejected with structured errors, never
//     coerced; only the consumed shallow fields are walked (ignored trace
//     payloads such as steps[].snapshot are never recursed into);
//   - Object.create(null) inputs are accepted when every field is own;
//   - the input is never mutated; the returned result/section (including
//     errors/warnings) is deep-frozen.
//
// The input envelope is a trace array or `{ schemaVersion?, traces: [...] }`.
// schemaVersion (when present) must be 'm2-pageerror-sweep/1' or the M343
// local-dual-run raw envelope 'm2-optin-dual-run-raw/1' (written by
// tools/m2/local-dual-run.mjs as `{ schemaVersion, mission: 'M343', traces }`;
// extra camelCase metadata is tolerated); callers holding only the raw
// `traces` array may pass it directly. M310's dual-run *report*
// (`m2-dom-p0/1`, gameResults/pageErrorSummary) and M343's *report*
// (`m2-dom-p0-optin/1` / `m2-optin-dual-run/1`) are rejected as input: they
// are derived reports, not raw traces. Feeding M310 raw-traces (only
// pageErrors) or M343 raw-traces (pageErrors plus flowError/completedArm/
// expectedSteps) is accepted, but the four unrecorded channels
// (http404s/unhandledRejections/whiteScreens/crashes) make every game
// measured=false — neither reference sweep is §2.1 formal evidence.
//
// This module performs no browser access, no file writes, no reports/ writes
// and relaxes no hard-gate threshold.

import { M2_FORMAL_GAMES } from './formal-gate-schema.mjs';

export const M2_PAGEERROR_SWEEP_SCHEMA_VERSION = 'm2-pageerror-sweep/1';
export const M2_PAGEERROR_OPTIN_DUAL_RUN_RAW_SCHEMA_VERSION = 'm2-optin-dual-run-raw/1';
export const M2_PAGEERROR_ACCEPTED_ENVELOPE_SCHEMAS = Object.freeze([
  M2_PAGEERROR_SWEEP_SCHEMA_VERSION,
  M2_PAGEERROR_OPTIN_DUAL_RUN_RAW_SCHEMA_VERSION,
]);
export const M2_PAGEERROR_FORMAL_GAMES = Object.freeze([...M2_FORMAL_GAMES]);

export const M2_PAGEERROR_ALLOWED_ARMS = Object.freeze([
  'native',
  'native-again',
  'bridge-guard',
  'opt-in',
  'opt-in-again',
]);

export const M2_PAGEERROR_PER_GAME_FIELDS = Object.freeze([
  'pageErrors',
  'nonFavicon404',
  'unhandledRejections',
  'whiteScreens',
  'crashes',
]);

export const M2_PAGEERROR_TOTAL_FIELDS = Object.freeze([
  Object.freeze(['pageErrorsTotal', 'pageErrors']),
  Object.freeze(['nonFavicon404Total', 'nonFavicon404']),
  Object.freeze(['unhandledRejectionsTotal', 'unhandledRejections']),
  Object.freeze(['whiteScreenCount', 'whiteScreens']),
  Object.freeze(['crashCount', 'crashes']),
]);

const GAME_SET = new Set(M2_PAGEERROR_FORMAL_GAMES);
const ARM_SET = new Set(M2_PAGEERROR_ALLOWED_ARMS);
const ACCEPTED_SCHEMA_SET = new Set(M2_PAGEERROR_ACCEPTED_ENVELOPE_SCHEMAS);
const MAX_ARRAY_LENGTH = 1000000;
const FAVICON_PATH_RE = /(?:^|\/)favicon(?:\.(?:ico|svg|png))?$/i;
const FAVICON_SIZED_PATH_RE = /(?:^|\/)favicon-\d+x\d+\.(?:ico|svg|png)$/i;

function deepFreeze(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    for (const key of Object.keys(value)) deepFreeze(value[key]);
    Object.freeze(value);
  }
  return value;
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

function isNonNegativeSafeInteger(value) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function normalizeZero(value) {
  return value === 0 ? 0 : value;
}

function pushError(errors, code, path, message) {
  errors.push({ code, path, message });
}

function hasOwnSafe(obj, key) {
  try {
    return Object.prototype.hasOwnProperty.call(obj, key);
  } catch {
    return false;
  }
}

// Read one own field exactly once. Absent / undefined -> present:false;
// throwing getter or hasOwnProperty trap -> unreadable-field error.
function readOwn(obj, key, path, errors) {
  if (!hasOwnSafe(obj, key)) return { present: false, unreadable: false };
  let value;
  try {
    value = obj[key];
  } catch {
    pushError(errors, 'unreadable-field', `${path}.${key}`, `${path}.${key} 无法读取（getter/Proxy 抛错）`);
    return { present: true, unreadable: true };
  }
  if (value === undefined) return { present: false, unreadable: false };
  return { present: true, unreadable: false, value };
}

// Enumerate own keys once; reject `__proto__` and snake_case (underscore) keys.
function scanKeys(obj, path, errors) {
  let keys;
  try {
    keys = Object.keys(obj);
  } catch {
    pushError(errors, 'unreadable-field', path, `${path} 属性枚举失败（getter/Proxy 抛错）`);
    return null;
  }
  for (const key of keys) {
    if (key === '__proto__') {
      pushError(errors, 'forbidden-key', `${path}.__proto__`, `${path}.__proto__ 为不安全键名，拒绝输入`);
      continue;
    }
    if (typeof key === 'string' && key.includes('_')) {
      pushError(errors, 'snake-case-key', `${path}.${key}`, `${path}.${key} 为 snake_case/下划线键名；只接受 camelCase 规范字段`);
    }
  }
  return keys;
}

// Read an array once (length + every item); holes/undefined/unreadable items reject.
function readList(value, path, errors) {
  if (!isArraySafe(value)) {
    pushError(errors, 'invalid-type', path, `${path} 必须为数组（收到 ${describeValue(value)}）`);
    return null;
  }
  let len;
  try {
    len = value.length;
  } catch {
    pushError(errors, 'unreadable-field', path, `${path}.length 无法读取（getter/Proxy 抛错）`);
    return null;
  }
  if (typeof len !== 'number' || !Number.isSafeInteger(len) || len < 0) {
    pushError(errors, 'invalid-type', path, `${path}.length 必须为非负安全整数（收到 ${describeValue(len)}）`);
    return null;
  }
  if (len > MAX_ARRAY_LENGTH) {
    pushError(errors, 'invalid-value', path, `${path} 长度 ${len} 超过上限 ${MAX_ARRAY_LENGTH}，拒绝输入`);
    return null;
  }
  const out = [];
  for (let i = 0; i < len; i += 1) {
    const itemPath = `${path}[${i}]`;
    let item;
    try {
      item = value[i];
    } catch {
      pushError(errors, 'unreadable-field', itemPath, `${itemPath} 无法读取（getter/Proxy 抛错）`);
      return null;
    }
    if (item === undefined) {
      pushError(errors, 'invalid-value', itemPath, `${itemPath} 不能为 undefined（数组空洞/缺失项）`);
      return null;
    }
    out.push(item);
  }
  return out;
}

/**
 * True for favicon request URLs excluded from the non-favicon 404 count:
 * the final path segment must be exactly `favicon`, `favicon.ico` /
 * `favicon.svg` / `favicon.png`, or the explicit sized form
 * `favicon-<W>x<H>.(ico|svg|png)` (case-insensitive; query/hash ignored).
 * `/favicon-other.js`, `/favicon-maker/game.js`, `/favicon.ico.bak` and
 * `/favicon.ico2` are not favicons.
 * @param {string} url
 * @returns {boolean}
 */
export function isFavicon404Url(url) {
  if (typeof url !== 'string' || url.length === 0) return false;
  let pathname;
  try {
    pathname = new URL(url, 'http://127.0.0.1/').pathname;
  } catch {
    pathname = url.split(/[?#]/)[0];
  }
  return FAVICON_PATH_RE.test(pathname) || FAVICON_SIZED_PATH_RE.test(pathname);
}

function readSteps(trace, path, errors) {
  const field = readOwn(trace, 'steps', path, errors);
  if (field.unreadable) return null;
  if (!field.present) return { present: false, count: 0, failed: false };
  const steps = readList(field.value, `${path}.steps`, errors);
  if (steps === null) return null;
  let failed = false;
  for (let i = 0; i < steps.length; i += 1) {
    const step = steps[i];
    const stepPath = `${path}.steps[${i}]`;
    if (!isPlainObject(step)) {
      pushError(errors, 'invalid-type', stepPath, `${stepPath} 必须为步骤对象（收到 ${describeValue(step)}）`);
      return null;
    }
    const okField = readOwn(step, 'ok', stepPath, errors);
    if (okField.unreadable) return null;
    if (!okField.present || typeof okField.value !== 'boolean') {
      pushError(errors, 'invalid-type', `${stepPath}.ok`, `${stepPath}.ok 必须为布尔值（收到 ${describeValue(okField.present ? okField.value : undefined)}）`);
      return null;
    }
    if (okField.value === false) failed = true;
  }
  return { present: true, count: steps.length, failed };
}

function readFlowError(trace, path, errors) {
  const field = readOwn(trace, 'flowError', path, errors);
  if (field.unreadable) return null;
  if (!field.present || field.value === null) return { hasError: false };
  if (typeof field.value === 'string') return { hasError: field.value.length > 0 };
  pushError(errors, 'invalid-type', `${path}.flowError`, `${path}.flowError 必须为 null 或字符串（收到 ${describeValue(field.value)}）`);
  return null;
}

function readBooleanFlag(trace, key, path, errors) {
  const field = readOwn(trace, key, path, errors);
  if (field.unreadable) return null;
  if (!field.present) return { present: false, value: null };
  if (typeof field.value !== 'boolean') {
    pushError(errors, 'invalid-type', `${path}.${key}`, `${path}.${key} 必须为布尔值（收到 ${describeValue(field.value)}）`);
    return null;
  }
  return { present: true, value: field.value };
}

function readExpectedSteps(trace, path, errors) {
  const field = readOwn(trace, 'expectedSteps', path, errors);
  if (field.unreadable) return null;
  if (!field.present) return { present: false, value: null };
  if (!isNonNegativeSafeInteger(field.value)) {
    pushError(errors, 'invalid-value', `${path}.expectedSteps`, `${path}.expectedSteps 必须为非负安全整数（收到 ${describeValue(field.value)}）`);
    return null;
  }
  return { present: true, value: normalizeZero(field.value) };
}

// Event-list / count channel (pageErrors, unhandledRejections, whiteScreens,
// crashes): array of non-empty strings or non-empty plain objects, or a
// non-negative safe integer count; whiteScreens/crashes also accept boolean.
function readCountChannel(trace, key, path, errors, { allowBoolean = false } = {}) {
  const field = readOwn(trace, key, path, errors);
  if (field.unreadable) return null;
  if (!field.present) return { measured: false, count: 0 };
  const value = field.value;
  const fieldPath = `${path}.${key}`;
  if (typeof value === 'number') {
    if (!isNonNegativeSafeInteger(value)) {
      pushError(errors, 'invalid-value', fieldPath, `${fieldPath} 必须为非负安全整数（收到 ${describeValue(value)}）`);
      return null;
    }
    return { measured: true, count: normalizeZero(value) };
  }
  if (allowBoolean && typeof value === 'boolean') {
    return { measured: true, count: value ? 1 : 0 };
  }
  if (isArraySafe(value)) {
    const items = readList(value, fieldPath, errors);
    if (items === null) return null;
    for (let i = 0; i < items.length; i += 1) {
      const item = items[i];
      const itemPath = `${fieldPath}[${i}]`;
      if (typeof item === 'string') {
        if (item.length === 0) {
          pushError(errors, 'invalid-value', itemPath, `${itemPath} 不能为空字符串`);
          return null;
        }
        continue;
      }
      if (isPlainObject(item)) {
        let keys;
        try {
          keys = Object.keys(item);
        } catch {
          pushError(errors, 'unreadable-field', itemPath, `${itemPath} 无法枚举键（getter/Proxy 抛错）`);
          return null;
        }
        if (keys.length === 0) {
          pushError(errors, 'invalid-value', itemPath, `${itemPath} 不能为空事件对象`);
          return null;
        }
        continue;
      }
      pushError(errors, 'invalid-type', itemPath, `${itemPath} 必须为非空字符串或事件对象（收到 ${describeValue(item)}）`);
      return null;
    }
    return { measured: true, count: items.length };
  }
  pushError(errors, 'invalid-type', fieldPath, `${fieldPath} 必须为事件数组或非负整数${allowBoolean ? '/布尔值' : ''}（收到 ${describeValue(value)}）`);
  return null;
}

// http404s: raw 404 response log (URL strings or { url, status? } records).
// Numeric counts are rejected: without the URL the favicon exception cannot
// be applied. Favicon URLs are excluded; every other 404 is counted.
function readHttp404Channel(trace, key, path, errors) {
  const field = readOwn(trace, key, path, errors);
  if (field.unreadable) return null;
  if (!field.present) return { measured: false, count: 0 };
  const fieldPath = `${path}.${key}`;
  if (!isArraySafe(field.value)) {
    pushError(errors, 'invalid-type', fieldPath, `${fieldPath} 必须为 404 响应事件数组（需 URL 应用 favicon 例外，拒绝纯数字计数；收到 ${describeValue(field.value)}）`);
    return null;
  }
  const items = readList(field.value, fieldPath, errors);
  if (items === null) return null;
  let count = 0;
  for (let i = 0; i < items.length; i += 1) {
    const item = items[i];
    const itemPath = `${fieldPath}[${i}]`;
    let url;
    if (typeof item === 'string') {
      if (item.trim().length === 0) {
        pushError(errors, 'invalid-value', itemPath, `${itemPath} 不能为空白 URL 字符串`);
        return null;
      }
      url = item;
    } else if (isPlainObject(item)) {
      const keys = scanKeys(item, itemPath, errors);
      if (keys === null) return null;
      const urlField = readOwn(item, 'url', itemPath, errors);
      if (urlField.unreadable) return null;
      if (!urlField.present || typeof urlField.value !== 'string' || urlField.value.trim().length === 0) {
        pushError(errors, 'invalid-value', `${itemPath}.url`, `${itemPath}.url 必须为非空 URL 字符串`);
        return null;
      }
      url = urlField.value;
      const statusField = readOwn(item, 'status', itemPath, errors);
      if (statusField.unreadable) return null;
      if (statusField.present) {
        if (typeof statusField.value !== 'number' || !Number.isSafeInteger(statusField.value)) {
          pushError(errors, 'invalid-value', `${itemPath}.status`, `${itemPath}.status 必须为整数（收到 ${describeValue(statusField.value)}）`);
          return null;
        }
        if (statusField.value !== 404) {
          pushError(errors, 'invalid-value', `${itemPath}.status`, `${itemPath}.status 若提供必须为 404（http404s 只收 404 响应事件，收到 ${describeValue(statusField.value)}）`);
          return null;
        }
      }
    } else {
      pushError(errors, 'invalid-type', itemPath, `${itemPath} 必须为 URL 字符串或 { url, status? } 对象（收到 ${describeValue(item)}）`);
      return null;
    }
    if (!isFavicon404Url(url)) count += 1;
  }
  return { measured: true, count };
}

function normalizeTrace(raw, index, errors, seenArmKeys) {
  const path = `traces[${index}]`;
  if (!isPlainObject(raw)) {
    pushError(errors, 'invalid-type', path, `${path} 必须为纯对象（收到 ${describeValue(raw)}）`);
    return null;
  }
  if (scanKeys(raw, path, errors) === null) return null;

  const gameIdField = readOwn(raw, 'gameId', path, errors);
  if (gameIdField.unreadable) return null;
  if (!gameIdField.present) {
    pushError(errors, 'missing-field', `${path}.gameId`, `缺少必需字段 ${path}.gameId`);
    return null;
  }
  if (typeof gameIdField.value !== 'string' || gameIdField.value.length === 0) {
    pushError(errors, 'invalid-type', `${path}.gameId`, `${path}.gameId 必须为非空字符串（收到 ${describeValue(gameIdField.value)}）`);
    return null;
  }
  const gameId = gameIdField.value;
  if (!GAME_SET.has(gameId)) {
    pushError(errors, 'unknown-game', `${path}.gameId`, `${path}.gameId=${JSON.stringify(gameId)} 不在 M2 九款受检游戏内（只收 9 款全集）`);
    return null;
  }

  const armField = readOwn(raw, 'arm', path, errors);
  if (armField.unreadable) return null;
  if (!armField.present) {
    pushError(errors, 'missing-field', `${path}.arm`, `缺少必需字段 ${path}.arm`);
    return null;
  }
  if (typeof armField.value !== 'string' || armField.value.length === 0) {
    pushError(errors, 'invalid-type', `${path}.arm`, `${path}.arm 必须为非空字符串（收到 ${describeValue(armField.value)}）`);
    return null;
  }
  const arm = armField.value;
  if (!ARM_SET.has(arm)) {
    pushError(errors, 'unknown-arm', `${path}.arm`, `${path}.arm=${JSON.stringify(arm)} 不在允许臂集合（${M2_PAGEERROR_ALLOWED_ARMS.join(', ')}）内`);
    return null;
  }
  const armKey = `${gameId}::${arm}`;
  if (seenArmKeys.has(armKey)) {
    pushError(errors, 'duplicate-arm', `${path}.arm`, `重复登记游戏 ${JSON.stringify(gameId)} 的臂 ${JSON.stringify(arm)}`);
    return null;
  }
  seenArmKeys.add(armKey);

  const stepInfo = readSteps(raw, path, errors);
  if (stepInfo === null) return null;
  const flowError = readFlowError(raw, path, errors);
  if (flowError === null) return null;
  const completedArm = readBooleanFlag(raw, 'completedArm', path, errors);
  if (completedArm === null) return null;
  const expectedSteps = readExpectedSteps(raw, path, errors);
  if (expectedSteps === null) return null;

  const pageErrors = readCountChannel(raw, 'pageErrors', path, errors);
  if (pageErrors === null) return null;
  const http404s = readHttp404Channel(raw, 'http404s', path, errors);
  if (http404s === null) return null;
  const unhandledRejections = readCountChannel(raw, 'unhandledRejections', path, errors);
  if (unhandledRejections === null) return null;
  const whiteScreens = readCountChannel(raw, 'whiteScreens', path, errors, { allowBoolean: true });
  if (whiteScreens === null) return null;
  const crashes = readCountChannel(raw, 'crashes', path, errors, { allowBoolean: true });
  if (crashes === null) return null;

  const reasons = [];
  if (!stepInfo.present || stepInfo.count === 0) reasons.push('no-steps');
  if (stepInfo.failed) reasons.push('failed-step');
  if (flowError.hasError) reasons.push('flow-error');
  if (completedArm.present && completedArm.value === false) reasons.push('arm-not-completed');
  if (expectedSteps.present && (!stepInfo.present || expectedSteps.value !== stepInfo.count)) {
    reasons.push('expected-steps-mismatch');
  }
  const channels = [
    ['pageErrors', pageErrors],
    ['nonFavicon404', http404s],
    ['unhandledRejections', unhandledRejections],
    ['whiteScreens', whiteScreens],
    ['crashes', crashes],
  ];
  const counts = {};
  for (const [fieldName, channel] of channels) {
    counts[fieldName] = channel.count;
    if (!channel.measured) reasons.push(`unmeasured:${fieldName}`);
  }

  return { gameId, arm, reasons, counts };
}

function failResult(errors) {
  return deepFreeze({
    ok: false,
    section: null,
    errors: errors.map((e) => ({ code: e.code, path: e.path, message: e.message })),
    warnings: [],
  });
}

/**
 * Build the M339-schema `pageErrors` formal section from 9-game raw sweep
 * arm traces (pure, read-only, fail-closed, deep-frozen output).
 * @param {unknown} input trace array or { schemaVersion?: 'm2-pageerror-sweep/1', traces: [...] }
 * @returns {{ ok: boolean, section: object | null, errors: Array<{code: string, path: string, message: string}>, warnings: string[] }}
 */
export function buildM2PageErrorSection(input) {
  const errors = [];
  let traceItems = null;

  if (isArraySafe(input)) {
    traceItems = readList(input, 'traces', errors);
    if (traceItems === null) return failResult(errors);
  } else if (isPlainObject(input)) {
    if (scanKeys(input, '$', errors) === null) return failResult(errors);
    if (errors.length > 0) return failResult(errors);
    const schemaField = readOwn(input, 'schemaVersion', '$', errors);
    if (schemaField.unreadable) return failResult(errors);
    if (schemaField.present) {
      if (typeof schemaField.value !== 'string' || !ACCEPTED_SCHEMA_SET.has(schemaField.value)) {
        pushError(
          errors,
          'unsupported-schema-version',
          '$.schemaVersion',
          `schemaVersion 若提供必须为 ${M2_PAGEERROR_ACCEPTED_ENVELOPE_SCHEMAS.map((v) => JSON.stringify(v)).join(' 或 ')}（收到 ${describeValue(schemaField.value)}）；M310/M343 dual-run 报告（m2-dom-p0/1、m2-dom-p0-optin/1 等）不是 §2.1 全量安全节原始输入`,
        );
        return failResult(errors);
      }
    }
    const tracesField = readOwn(input, 'traces', '$', errors);
    if (tracesField.unreadable) return failResult(errors);
    if (!tracesField.present) {
      pushError(errors, 'missing-field', '$.traces', '缺少必需字段 traces（需 9 款游戏的 arm trace 原始结果数组）');
      return failResult(errors);
    }
    traceItems = readList(tracesField.value, 'traces', errors);
    if (traceItems === null) return failResult(errors);
  } else {
    pushError(errors, 'invalid-input', '$', `输入必须为 trace 数组或 { schemaVersion?, traces: [...] } 对象（收到 ${describeValue(input)}）`);
    return failResult(errors);
  }

  const byGame = new Map();
  const seenArmKeys = new Set();
  for (let i = 0; i < traceItems.length; i += 1) {
    const trace = normalizeTrace(traceItems[i], i, errors, seenArmKeys);
    if (trace === null) continue;
    if (!byGame.has(trace.gameId)) byGame.set(trace.gameId, []);
    byGame.get(trace.gameId).push(trace);
  }

  if (errors.length === 0) {
    for (const gameId of M2_PAGEERROR_FORMAL_GAMES) {
      if (!byGame.has(gameId)) {
        pushError(errors, 'missing-game', 'traces', `traces 缺少游戏 ${JSON.stringify(gameId)} 的巡检记录（只收 M2 九款游戏全集；缺一拒绝）`);
      }
    }
  }
  if (errors.length > 0) return failResult(errors);

  const perGame = [];
  const missingReasons = {};
  const totals = {};
  for (const fieldName of M2_PAGEERROR_PER_GAME_FIELDS) totals[fieldName] = 0;
  let overflow = false;

  for (const gameId of M2_PAGEERROR_FORMAL_GAMES) {
    const traces = byGame.get(gameId);
    const counts = {};
    for (const fieldName of M2_PAGEERROR_PER_GAME_FIELDS) counts[fieldName] = 0;
    const reasons = [];
    let measured = Array.isArray(traces) && traces.length > 0;
    if (!measured) reasons.push('no-trace');
    for (const trace of traces || []) {
      if (trace.reasons.length > 0) {
        measured = false;
        for (const reason of trace.reasons) reasons.push(`${trace.arm}:${reason}`);
      }
      for (const fieldName of M2_PAGEERROR_PER_GAME_FIELDS) {
        const next = counts[fieldName] + trace.counts[fieldName];
        if (!Number.isSafeInteger(next)) overflow = true;
        counts[fieldName] = Number.isSafeInteger(next) ? next : 0;
      }
    }
    if (!measured) missingReasons[gameId] = reasons.slice();
    perGame.push({
      gameId,
      measured,
      pageErrors: counts.pageErrors,
      nonFavicon404: counts.nonFavicon404,
      unhandledRejections: counts.unhandledRejections,
      whiteScreens: counts.whiteScreens,
      crashes: counts.crashes,
    });
    for (const fieldName of M2_PAGEERROR_PER_GAME_FIELDS) {
      const next = totals[fieldName] + counts[fieldName];
      if (!Number.isSafeInteger(next)) overflow = true;
      totals[fieldName] = Number.isSafeInteger(next) ? next : 0;
    }
  }

  if (overflow) {
    pushError(errors, 'invalid-value', 'traces', '逐游戏计数合计超过 Number.MAX_SAFE_INTEGER，拒绝聚合');
    return failResult(errors);
  }

  const missingGames = perGame.filter((entry) => entry.measured !== true).map((entry) => entry.gameId);
  const allZero = perGame.length === M2_PAGEERROR_FORMAL_GAMES.length
    && perGame.every((entry) => entry.measured === true
      && M2_PAGEERROR_PER_GAME_FIELDS.every((fieldName) => entry[fieldName] === 0));

  const section = {
    perGame,
    pageErrorsTotal: totals.pageErrors,
    nonFavicon404Total: totals.nonFavicon404,
    unhandledRejectionsTotal: totals.unhandledRejections,
    whiteScreenCount: totals.whiteScreens,
    crashCount: totals.crashes,
    missingGames,
    allZero,
    missingReasons,
  };

  const warnings = missingGames.length > 0
    ? [`${missingGames.length} 款游戏巡检数据缺失/未闭合（unknown，不判绿）：${missingGames.join(', ')}`]
    : [];

  return deepFreeze({
    ok: true,
    section,
    errors: [],
    warnings,
  });
}
