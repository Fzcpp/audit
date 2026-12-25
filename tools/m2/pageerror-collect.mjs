// M356: M2 Playwright page-error four-channel collector (pure Node,
// injectable page/context adapter, fail-closed).
//
// Why this module exists (M349 review residual risk)
// --------------------------------------------------
// The M310 remote sweep (tools/m2/remote-worker.mjs) and the M343 local
// dual-run (tools/m2/local-dual-run.mjs / optin-arm.mjs) raw traces only
// record `pageErrors` plus flowError/completedArm/expectedSteps. The M349
// §2.1 formal section builder (tools/m2/pageerror-formal.mjs
// buildM2PageErrorSection) consumes five raw channels per arm trace:
//
//   pageErrors, http404s, unhandledRejections, whiteScreens, crashes
//
// and marks a game measured=false whenever a channel is absent. This module
// is the pure-Node collector that fills those five raw trace channel fields
// from a Playwright-style page/context lifecycle. It never launches a
// browser, never touches the filesystem and never writes reports/.
//
// How it attaches
// ---------------
//   const collector = await attachPageErrorCollector(page, { context });
//   ... page.goto(...); run steps ...
//   const snapshot = await collector.collect();   // refresh rejections + white probe
//   collector.detach();                            // BEFORE normal context.close()
//   const trace = {
//     gameId, arm, steps, flowError, completedArm, expectedSteps,
//     ...snapshot.traceChannels,
//   };
//   buildM2PageErrorSection(traces);
//
// `page` must be Playwright-shaped: `on(event, handler)`, `off` or
// `removeListener` (required so detach can always clean up), optionally
// `evaluate(fn, arg)` and `addInitScript(fn)`. `context` is optional but
// required for the crash channel (context close signal): when omitted or
// without `.on`/removal the `crashes` channel is explicitly unmeasured, never
// a fabricated 0. `options.evaluate` overrides page.evaluate (injectable for
// pure-Node tests); `options.maxEvents` defaults to 1000;
// `options.whiteScreen` carries `{ minTextChars, minElementCount }` defaults
// `{ 1, 1 }`.
//
// Channels and hooks
// ------------------
// - pageErrors:        page.on('pageerror') -> event objects { message, name }
//                      (bounded, clipped; non-empty message always).
// - http404s:          page.on('response') status()===404 + url(); favicon
//                      URLs are excluded with the exact M349 classifier
//                      isFavicon404Url() (imported, same semantics).
//                      page.on('requestfailed') is also observed: every
//                      failure goes to diagnostics.requestFailures and only an
//                      explicit 404 failure text counts as a 404 (Chromium
//                      normally reports HTTP 404 via `response`). Emitted
//                      http404s items are URL strings, accepted by M349.
//                      Favicon 404 URLs are kept only in diagnostics.favicon404s.
// - unhandledRejections: a page-side `unhandledrejection` listener installed
//                      by addInitScript (and on the current document via
//                      evaluate when possible) appends { message, name } to
//                      globalThis.__m2PageErrorCollectorRejections. Node pulls
//                      it via evaluate(readUnhandledRejectionsInPage) in
//                      refreshUnhandledRejections()/collect(); a cursor avoids
//                      duplicates and resets if the document navigated.
//                      Note: Chromium may also surface an unhandled rejection
//                      as a `pageerror`; that overlap is conservative
//                      (double-count fail-closed, never a false green).
// - whiteScreens:      probeWhiteScreen()/collect() calls evaluate with
//                      whiteScreenProbeInPage() (document.readyState +
//                      body/root trimmed text length + non-empty content
//                      element count: media/control tags always count,
//                      other elements count only when their trimmed text is
//                      non-empty; script/style/noscript/template/link/meta/
//                      base/title/head are excluded) and
//                      classifyWhiteScreen(). A judged
//                      probe (readyState 'interactive'/'complete') with both
//                      text length < minTextChars and content element count <
//                      minElementCount records a white-screen event. A
//                      'loading' probe is indeterminate and leaves the
//                      channel unmeasured unless a judged probe ran.
// - crashes:           page.on('crash') and context.on('close') both record
//                      crash events ({ kind: 'page-crash' } /
//                      { kind: 'context-closed' }). Both hooks are required for
//                      the channel to count as measured. Because a normal
//                      teardown `context.close()` emits 'close', callers MUST
//                      call collect()/snapshot() and detach() BEFORE closing
//                      the context; an unexpected context close while
//                      attached is recorded as a crash (fail-closed).
//
// Initialization vs unmeasured
// ----------------------------
// Every channel starts with an empty `events` array. A channel is `measured`
// (and its count is 0 until an event arrives) only when its hooks are actually
// mounted:
//   - pageErrors / http404s / crashes: at attach (crashes also needs context);
//   - unhandledRejections: after a successful page-side hook install AND a
//     successful readout (`refreshUnhandledRejections()`/`collect()`), so a
//     sync snapshot before collect reports reason 'readout-not-run' instead
//     of faking 0;
//   - whiteScreens: after at least one judged successful probe, so a snapshot
//     before any probe reports reason 'probe-not-run' / 'probe-indeterminate'.
// Unmeasured channels have `measured: false`, `count: null` (never 0), a
// `reason`, and are OMITTED from `snapshot.traceChannels` so M349 sees the
// absent raw trace field and marks measured=false / allZero=false. If a
// listener/probe/readout throws or receives a malformed event/result the
// affected channel is tainted (measured=false permanently, fail-closed) and
// the failure is recorded in diagnostics.errors.
//
// Returned snapshots and method results are deep-frozen fresh copies; the
// internal state is never exposed. Attaching twice to the same live page
// throws code 'double-attach'. detach() removes every registered listener by
// off/removeListener (idempotent); a cleanup failure is reported in the detach
// summary and keeps the page reserved for duplicate-attach rejection.
//
// Fail-closed option/input hygiene (M344/M346/M349 pattern):
//   - `options` (when present) must be a plain object (Object.prototype or
//     null prototype); inherited/class/array/null options, unknown keys,
//     snake_case keys, `__proto__` own keys and throwing getters are rejected
//     with structured errors (TypeError with `.code`);
//   - maxEvents must be a safe integer >= 1; whiteScreen thresholds must be
//     non-negative safe integers (-0 normalized to 0); NaN/Infinity/negative/
//     fractional/string values are rejected;
//   - page/context shape violations (missing on, missing off/removeListener,
//     throwing member getters, non-object context) reject at attach;
//   - runtime events with malformed response/request/probe/readout structures
//     taint their channel instead of silently counting 0.
//
// This module performs no browser access, no file writes, no timing
// assertions, no reports/ writes and relaxes no hard-gate threshold.

import { isFavicon404Url } from './pageerror-formal.mjs';

export const M2_PAGEERROR_COLLECTOR_SCHEMA_VERSION = 'm2-pageerror-collector/1';

export const M2_PAGEERROR_COLLECTOR_CHANNELS = Object.freeze([
  'pageErrors',
  'http404s',
  'unhandledRejections',
  'whiteScreens',
  'crashes',
]);

export const M2_PAGEERROR_COLLECTOR_WHITE_SCREEN_DEFAULTS = Object.freeze({
  minTextChars: 1,
  minElementCount: 1,
});

export const M2_PAGEERROR_COLLECTOR_DEFAULT_MAX_EVENTS = 1000;

export const M2_PAGEERROR_COLLECTOR_UNHANDLED_REJECTIONS_KEY = '__m2PageErrorCollectorRejections';

const ATTACHED_PAGES = new WeakSet();
const MAX_URL_LENGTH = 4096;
const MAX_MESSAGE_LENGTH = 400;
const MAX_NAME_LENGTH = 80;
const OPTION_KEYS = new Set(['context', 'evaluate', 'maxEvents', 'whiteScreen']);
const WHITE_SCREEN_OPTION_KEYS = new Set(['minTextChars', 'minElementCount']);
const PROBE_KEYS = Object.freeze([
  'readyState',
  'hasRoot',
  'hasBody',
  'bodyTextLength',
  'rootTextLength',
  'contentElementCount',
]);
const PROBE_KEY_SET = new Set(PROBE_KEYS);
const READOUT_KEYS = new Set(['installed', 'events']);
const REJECTION_EVENT_KEYS = new Set(['message', 'name']);
const READOUT_MAX_EVENTS = 10000;

// ---------------------------------------------------------------------------
// Small pure helpers
// ---------------------------------------------------------------------------

function deepFreeze(value, seen = new Set()) {
  if (value === null || typeof value !== 'object' || seen.has(value)) return value;
  seen.add(value);
  for (const key of Object.keys(value)) deepFreeze(value[key], seen);
  return Object.freeze(value);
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

function isNonNegativeSafeInteger(value) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function normalizeZero(value) {
  return value === 0 ? 0 : value;
}

function clipText(value, max) {
  let text;
  try {
    text = typeof value === 'string' ? value : String(value);
  } catch {
    text = '[unprintable]';
  }
  return text.length > max ? text.slice(0, max) : text;
}

function errorMessage(err) {
  try {
    if (err && typeof err === 'object' && typeof err.message === 'string' && err.message) {
      return clipText(err.message, 300);
    }
    return clipText(err, 300);
  } catch {
    return '[unprintable error]';
  }
}

function collectorError(code, message, ErrorCtor = TypeError) {
  const err = new ErrorCtor(message);
  err.code = code;
  return err;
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

function copyPlainValue(value, depth = 0) {
  if (value === null || typeof value !== 'object') {
    return typeof value === 'number' && Object.is(value, -0) ? 0 : value;
  }
  if (depth > 8) return '[max-depth]';
  if (isArraySafe(value)) {
    const out = [];
    for (let i = 0; i < value.length; i += 1) out.push(copyPlainValue(value[i], depth + 1));
    return out;
  }
  const out = {};
  for (const key of Object.keys(value)) {
    out[key] = copyPlainValue(value[key], depth + 1);
  }
  return out;
}

// ---------------------------------------------------------------------------
// Page-side self-contained functions (serialized to the browser by Playwright)
// ---------------------------------------------------------------------------

/**
 * Page-side white-screen probe: returns the raw evidence only (the verdict is
 * computed in Node by classifyWhiteScreen so thresholds stay configurable and
 * testable without a browser).
 */
export function whiteScreenProbeInPage() {
  const doc = typeof globalThis !== 'undefined' ? globalThis.document : null;
  const root = doc && doc.documentElement ? doc.documentElement : null;
  const body = doc && doc.body ? doc.body : null;
  const normalize = (text) => String(text).replace(/\s+/g, ' ').trim();
  const readText = (node) => {
    if (!node) return '';
    try {
      if (typeof node.innerText === 'string') return normalize(node.innerText);
    } catch { /* fall through to textContent */ }
    try {
      if (typeof node.textContent === 'string') return normalize(node.textContent);
    } catch { /* unreadable text */ }
    return '';
  };
  const skipTags = {
    script: 1,
    style: 1,
    noscript: 1,
    template: 1,
    link: 1,
    meta: 1,
    base: 1,
    title: 1,
    head: 1,
  };
  const mediaTags = {
    canvas: 1,
    img: 1,
    svg: 1,
    video: 1,
    audio: 1,
    iframe: 1,
    object: 1,
    embed: 1,
    input: 1,
    select: 1,
    textarea: 1,
    button: 1,
  };
  let contentElementCount = 0;
  const scope = body || root;
  if (scope && typeof scope.querySelectorAll === 'function') {
    try {
      const nodes = scope.querySelectorAll('*');
      for (let i = 0; i < nodes.length; i += 1) {
        const el = nodes[i];
        let tag = '';
        try {
          tag = el && typeof el.tagName === 'string' ? el.tagName.toLowerCase() : '';
        } catch {
          tag = '';
        }
        if (skipTags[tag]) continue;
        if (mediaTags[tag]) {
          contentElementCount += 1;
          continue;
        }
        let text = '';
        try {
          if (typeof el.innerText === 'string') text = el.innerText;
          else if (typeof el.textContent === 'string') text = el.textContent;
        } catch { /* unreadable text */ }
        if (normalize(text).length > 0) contentElementCount += 1;
      }
    } catch { /* unreadable element list -> 0 elements */ }
  }
  return {
    readyState: doc && typeof doc.readyState === 'string' ? doc.readyState : '',
    hasRoot: !!root,
    hasBody: !!body,
    bodyTextLength: readText(body).length,
    rootTextLength: readText(root).length,
    contentElementCount,
  };
}

/**
 * Page-side unhandledrejection hook installer (self-contained): stores
 * bounded rejection events on globalThis so Node can pull them via evaluate.
 * @returns {{installed: boolean, already?: boolean, reason?: string}}
 */
export function installUnhandledRejectionHookInPage() {
  const KEY = '__m2PageErrorCollectorRejections';
  const MAX = 1000;
  const existing = globalThis[KEY];
  if (existing && typeof existing === 'object' && Array.isArray(existing.events)) {
    return { installed: true, already: true };
  }
  if (typeof globalThis.addEventListener !== 'function') {
    return { installed: false, reason: 'no-addEventListener' };
  }
  const events = [];
  const store = { version: 1, max: MAX, events };
  try {
    globalThis[KEY] = store;
    globalThis.addEventListener('unhandledrejection', (event) => {
      try {
        if (events.length >= MAX) return;
        const reason = event ? event.reason : undefined;
        let message = '';
        let name = '';
        if (reason && typeof reason === 'object') {
          try {
            if (typeof reason.message === 'string' && reason.message.length > 0) message = reason.message;
          } catch { /* unreadable message */ }
          try {
            if (typeof reason.name === 'string' && reason.name.length > 0) name = reason.name;
          } catch { /* unreadable name */ }
          if (!message) {
            try { message = String(reason); } catch { message = 'unhandled-rejection'; }
          }
        } else if (reason === undefined) {
          message = 'undefined';
        } else {
          try { message = String(reason); } catch { message = 'unhandled-rejection'; }
        }
        if (!message) message = 'unhandled-rejection';
        if (!name) name = 'Error';
        events.push({
          message: String(message).slice(0, 400),
          name: String(name).slice(0, 80),
        });
      } catch { /* never throw from a page listener */ }
    });
  } catch (err) {
    try { delete globalThis[KEY]; } catch { /* ignore */ }
    return { installed: false, reason: 'addEventListener-threw' };
  }
  return { installed: true, already: false };
}

/**
 * Page-side readout for the unhandledrejection buffer (self-contained).
 * @returns {{installed: boolean, events: Array<{message: string, name: string}>}}
 */
export function readUnhandledRejectionsInPage() {
  const KEY = '__m2PageErrorCollectorRejections';
  const store = globalThis[KEY];
  if (!store || typeof store !== 'object' || !Array.isArray(store.events)) {
    return { installed: false, events: [] };
  }
  const events = [];
  for (let i = 0; i < store.events.length; i += 1) {
    const item = store.events[i];
    if (!item || typeof item !== 'object') continue;
    events.push({
      message: typeof item.message === 'string' ? item.message : '',
      name: typeof item.name === 'string' ? item.name : '',
    });
  }
  return { installed: true, events };
}

// ---------------------------------------------------------------------------
// Pure classification helpers
// ---------------------------------------------------------------------------

function normalizeWhiteScreenOptions(raw) {
  if (raw === undefined) {
    return {
      minTextChars: M2_PAGEERROR_COLLECTOR_WHITE_SCREEN_DEFAULTS.minTextChars,
      minElementCount: M2_PAGEERROR_COLLECTOR_WHITE_SCREEN_DEFAULTS.minElementCount,
    };
  }
  if (!isPlainObject(raw)) {
    throw collectorError('invalid-option', `whiteScreen 配置必须为纯对象（收到 ${describeValue(raw)}）`);
  }
  let keys;
  try {
    keys = Object.keys(raw);
  } catch {
    throw collectorError('unreadable-option', 'whiteScreen 配置属性枚举失败（getter/Proxy 抛错）');
  }
  for (const key of keys) {
    if (key === '__proto__') {
      throw collectorError('forbidden-key', 'whiteScreen.__proto__ 为不安全键名，拒绝配置');
    }
    if (typeof key === 'string' && key.includes('_')) {
      throw collectorError('snake-case-key', `whiteScreen.${key} 为 snake_case/下划线键名；只接受 camelCase（minTextChars/minElementCount）`);
    }
    if (!WHITE_SCREEN_OPTION_KEYS.has(key)) {
      throw collectorError('unknown-option', `未知 whiteScreen 配置项 ${key}（只接受 minTextChars/minElementCount）`);
    }
  }
  let minTextChars = M2_PAGEERROR_COLLECTOR_WHITE_SCREEN_DEFAULTS.minTextChars;
  let minElementCount = M2_PAGEERROR_COLLECTOR_WHITE_SCREEN_DEFAULTS.minElementCount;
  const textField = readOwnOnce(raw, 'minTextChars');
  if (textField.unreadable) throw collectorError('unreadable-option', 'whiteScreen.minTextChars 无法读取（getter/Proxy 抛错）');
  if (textField.present) {
    if (!isNonNegativeSafeInteger(textField.value)) {
      throw collectorError('invalid-option', `whiteScreen.minTextChars 必须为非负安全整数（收到 ${describeValue(textField.value)}）`);
    }
    minTextChars = normalizeZero(textField.value);
  }
  const elementField = readOwnOnce(raw, 'minElementCount');
  if (elementField.unreadable) throw collectorError('unreadable-option', 'whiteScreen.minElementCount 无法读取（getter/Proxy 抛错）');
  if (elementField.present) {
    if (!isNonNegativeSafeInteger(elementField.value)) {
      throw collectorError('invalid-option', `whiteScreen.minElementCount 必须为非负安全整数（收到 ${describeValue(elementField.value)}）`);
    }
    minElementCount = normalizeZero(elementField.value);
  }
  return { minTextChars, minElementCount };
}

function validateProbeResult(raw) {
  if (!isPlainObject(raw)) {
    return {
      ok: false,
      error: { code: 'invalid-type', path: 'probe', message: `白屏探针结果必须为纯对象（收到 ${describeValue(raw)}）` },
    };
  }
  let keys;
  try {
    keys = Object.keys(raw);
  } catch {
    return {
      ok: false,
      error: { code: 'unreadable-field', path: 'probe', message: '白屏探针结果属性枚举失败（getter/Proxy 抛错）' },
    };
  }
  for (const key of keys) {
    if (key === '__proto__') {
      return { ok: false, error: { code: 'forbidden-key', path: `probe.${key}`, message: '白屏探针结果含不安全键 __proto__' } };
    }
    if (typeof key === 'string' && key.includes('_')) {
      return { ok: false, error: { code: 'snake-case-key', path: `probe.${key}`, message: `白屏探针结果含 snake_case 键 ${key}` } };
    }
    if (!PROBE_KEY_SET.has(key)) {
      return { ok: false, error: { code: 'unknown-field', path: `probe.${key}`, message: `白屏探针结果含未知字段 ${key}` } };
    }
  }
  const out = {};
  for (const key of PROBE_KEYS) {
    const field = readOwnOnce(raw, key);
    if (!field.present) {
      return { ok: false, error: { code: 'missing-field', path: `probe.${key}`, message: `白屏探针结果缺少字段 ${key}` } };
    }
    if (field.unreadable) {
      return { ok: false, error: { code: 'unreadable-field', path: `probe.${key}`, message: `白屏探针结果字段 ${key} 无法读取（getter/Proxy 抛错）` } };
    }
    if (key === 'readyState') {
      if (typeof field.value !== 'string' || !['loading', 'interactive', 'complete'].includes(field.value)) {
        return {
          ok: false,
          error: { code: 'invalid-value', path: 'probe.readyState', message: `probe.readyState 必须为 loading/interactive/complete（收到 ${describeValue(field.value)}）` },
        };
      }
      out.readyState = field.value;
      continue;
    }
    if (key === 'hasRoot' || key === 'hasBody') {
      if (typeof field.value !== 'boolean') {
        return {
          ok: false,
          error: { code: 'invalid-type', path: `probe.${key}`, message: `probe.${key} 必须为布尔值（收到 ${describeValue(field.value)}）` },
        };
      }
      out[key] = field.value;
      continue;
    }
    if (!isNonNegativeSafeInteger(field.value)) {
      return {
        ok: false,
        error: { code: 'invalid-value', path: `probe.${key}`, message: `probe.${key} 必须为非负安全整数（收到 ${describeValue(field.value)}）` },
      };
    }
    out[key] = normalizeZero(field.value);
  }
  return { ok: true, probe: out };
}

/**
 * Classify a raw white-screen probe result against thresholds.
 * A document is a white screen when readyState is 'interactive'/'complete'
 * (a 'loading' probe is indeterminate) AND both body/root text length is
 * below minTextChars AND content element count is below minElementCount.
 * @param {unknown} probe raw result of whiteScreenProbeInPage()
 * @param {{minTextChars?: number, minElementCount?: number}} [options]
 * @returns {object} deep-frozen structured verdict (never throws for probe shape)
 */
export function classifyWhiteScreen(probe, options = undefined) {
  const thresholds = normalizeWhiteScreenOptions(options);
  const validated = validateProbeResult(probe);
  if (!validated.ok) {
    return deepFreeze({
      ok: false,
      white: false,
      judged: false,
      reason: 'invalid-probe',
      probe: null,
      thresholds,
      error: validated.error,
    });
  }
  const p = validated.probe;
  if (p.readyState === 'loading') {
    return deepFreeze({
      ok: true,
      white: false,
      judged: false,
      reason: 'document-loading',
      probe: p,
      thresholds,
    });
  }
  const textPresent = p.bodyTextLength >= thresholds.minTextChars
    || p.rootTextLength >= thresholds.minTextChars;
  const elementsPresent = p.contentElementCount >= thresholds.minElementCount;
  const white = !textPresent && !elementsPresent;
  return deepFreeze({
    ok: true,
    white,
    judged: true,
    reason: white ? 'blank-document' : 'content-present',
    probe: p,
    thresholds,
  });
}

// ---------------------------------------------------------------------------
// Options / page / context validation
// ---------------------------------------------------------------------------

function normalizeAttachOptions(options) {
  const opts = options === undefined ? {} : options;
  if (!isPlainObject(opts)) {
    throw collectorError('invalid-options', `options 必须为纯对象（收到 ${describeValue(options)}）`);
  }
  let keys;
  try {
    keys = Object.keys(opts);
  } catch {
    throw collectorError('unreadable-option', 'options 属性枚举失败（getter/Proxy 抛错）');
  }
  for (const key of keys) {
    if (key === '__proto__') {
      throw collectorError('forbidden-key', 'options.__proto__ 为不安全键名，拒绝配置');
    }
    if (typeof key === 'string' && key.includes('_')) {
      throw collectorError('snake-case-key', `options.${key} 为 snake_case/下划线键名；只接受 camelCase 规范字段`);
    }
    if (!OPTION_KEYS.has(key)) {
      throw collectorError('unknown-option', `未知配置项 options.${key}（只接受 context/evaluate/maxEvents/whiteScreen）`);
    }
  }
  const contextField = readOwnOnce(opts, 'context');
  if (contextField.unreadable) throw collectorError('unreadable-option', 'options.context 无法读取（getter/Proxy 抛错）');
  const evaluateField = readOwnOnce(opts, 'evaluate');
  if (evaluateField.unreadable) throw collectorError('unreadable-option', 'options.evaluate 无法读取（getter/Proxy 抛错）');
  if (evaluateField.present && typeof evaluateField.value !== 'function') {
    throw collectorError('invalid-option', `options.evaluate 必须为函数（收到 ${describeValue(evaluateField.value)}）`);
  }
  const maxField = readOwnOnce(opts, 'maxEvents');
  if (maxField.unreadable) throw collectorError('unreadable-option', 'options.maxEvents 无法读取（getter/Proxy 抛错）');
  let maxEvents = M2_PAGEERROR_COLLECTOR_DEFAULT_MAX_EVENTS;
  if (maxField.present) {
    if (typeof maxField.value !== 'number' || !Number.isSafeInteger(maxField.value) || maxField.value < 1) {
      throw collectorError('invalid-option', `options.maxEvents 必须为 >=1 的安全整数（收到 ${describeValue(maxField.value)}）`);
    }
    maxEvents = normalizeZero(maxField.value);
  }
  const whiteField = readOwnOnce(opts, 'whiteScreen');
  if (whiteField.unreadable) throw collectorError('unreadable-option', 'options.whiteScreen 无法读取（getter/Proxy 抛错）');
  const whiteScreen = normalizeWhiteScreenOptions(whiteField.present ? whiteField.value : undefined);
  return {
    contextProvided: contextField.present,
    context: contextField.present ? contextField.value : undefined,
    evaluate: evaluateField.present ? evaluateField.value : null,
    maxEvents,
    whiteScreen,
  };
}

function readMember(target, key, label) {
  let value;
  try {
    value = target[key];
  } catch {
    throw collectorError('unreadable-member', `${label}.${key} 无法读取（getter/Proxy 抛错）`);
  }
  return value;
}

function validatePage(page) {
  if (page === null || typeof page !== 'object' || isArraySafe(page)) {
    throw collectorError('invalid-page', `page 必须为 Playwright 风格对象（收到 ${describeValue(page)}）`);
  }
  const on = readMember(page, 'on', 'page');
  if (typeof on !== 'function') {
    throw collectorError('invalid-page', `page.on 必须为函数（收到 ${describeValue(on)}）`);
  }
  const off = readMember(page, 'off', 'page');
  const removeListener = typeof off === 'function' ? null : readMember(page, 'removeListener', 'page');
  let remover = null;
  if (typeof off === 'function') remover = (event, handler) => off.call(page, event, handler);
  else if (typeof removeListener === 'function') remover = (event, handler) => removeListener.call(page, event, handler);
  if (!remover) {
    throw collectorError('invalid-page', 'page 必须提供 off(event, handler) 或 removeListener(event, handler) 以支持卸载清理');
  }
  const evaluate = readMember(page, 'evaluate', 'page');
  const addInitScript = readMember(page, 'addInitScript', 'page');
  return {
    on: (event, handler) => on.call(page, event, handler),
    remover,
    evaluate: typeof evaluate === 'function' ? (fn, arg) => evaluate.call(page, fn, arg) : null,
    addInitScript: typeof addInitScript === 'function' ? (fn) => addInitScript.call(page, fn) : null,
  };
}

function validateContext(context) {
  if (context === null || typeof context !== 'object' || isArraySafe(context)) {
    throw collectorError('invalid-context', `options.context 必须为 Playwright 风格对象（收到 ${describeValue(context)}）`);
  }
  const on = readMember(context, 'on', 'context');
  if (typeof on !== 'function') {
    throw collectorError('invalid-context', `context.on 必须为函数（收到 ${describeValue(on)}）`);
  }
  const off = readMember(context, 'off', 'context');
  const removeListener = typeof off === 'function' ? null : readMember(context, 'removeListener', 'context');
  let remover = null;
  if (typeof off === 'function') remover = (event, handler) => off.call(context, event, handler);
  else if (typeof removeListener === 'function') remover = (event, handler) => removeListener.call(context, event, handler);
  if (!remover) {
    throw collectorError('invalid-context', 'context 必须提供 off(event, handler) 或 removeListener(event, handler) 以支持卸载清理');
  }
  return {
    on: (event, handler) => on.call(context, event, handler),
    remover,
  };
}

// ---------------------------------------------------------------------------
// Collector
// ---------------------------------------------------------------------------

function makeChannel(measured, reason) {
  return {
    measured: measured === true,
    reason: measured === true ? null : (reason || 'unmeasured'),
    events: [],
    tainted: false,
    dropped: 0,
  };
}

function hasExplicit404(errorText) {
  if (typeof errorText !== 'string' || errorText.length === 0) return false;
  return /\b404\b/.test(errorText) || /status\s*[:=]?\s*404\b/i.test(errorText) || /http[^\d\n]{0,24}404\b/i.test(errorText);
}

function makePageErrorEvent(error) {
  let message = '';
  let name = '';
  try {
    if (error !== null && typeof error === 'object') {
      try {
        if (typeof error.message === 'string') message = error.message;
      } catch { /* unreadable message */ }
      try {
        if (typeof error.name === 'string') name = error.name;
      } catch { /* unreadable name */ }
    }
    if (!message) {
      try {
        message = String(error);
      } catch {
        message = '[unprintable pageerror]';
      }
    }
  } catch {
    message = '[unprintable pageerror]';
  }
  if (!message) message = '[empty pageerror message]';
  return {
    message: clipText(message, MAX_MESSAGE_LENGTH),
    name: clipText(name || 'Error', MAX_NAME_LENGTH),
  };
}

/**
 * Attach the five-channel collector to a Playwright-style page/context.
 * Async because Playwright addInitScript/evaluate hook installation is async.
 * @param {object} page Playwright-shaped Page (on/off or removeListener; optional evaluate/addInitScript)
 * @param {{context?: object, evaluate?: Function, maxEvents?: number, whiteScreen?: {minTextChars?: number, minElementCount?: number}}} [options]
 * @returns {Promise<{snapshot: Function, probeWhiteScreen: Function, refreshUnhandledRejections: Function, collect: Function, detach: Function}>}
 */
export async function attachPageErrorCollector(page, options = undefined) {
  const opts = normalizeAttachOptions(options);
  const pageApi = validatePage(page);
  const contextApi = opts.contextProvided ? validateContext(opts.context) : null;
  if (ATTACHED_PAGES.has(page)) {
    throw collectorError('double-attach', '该 page 已挂载 page-error collector；重复 attach 被拒绝（先 detach 再重新挂载）', Error);
  }
  const evaluateFn = opts.evaluate || pageApi.evaluate || null;
  const maxEvents = opts.maxEvents;
  const whiteScreenThresholds = opts.whiteScreen;
  ATTACHED_PAGES.add(page);

  const state = {
    detached: false,
    detachSummary: null,
    channels: {
      pageErrors: makeChannel(false, 'not-attached'),
      http404s: makeChannel(false, 'not-attached'),
      unhandledRejections: makeChannel(false, 'no-evaluate'),
      whiteScreens: makeChannel(false, 'no-evaluate'),
      crashes: makeChannel(false, 'no-context'),
    },
    hooks: {
      pageErrors: false,
      response: false,
      requestfailed: false,
      crash: false,
      contextClose: false,
      unhandledRejectionInitScript: false,
      unhandledRejectionCurrentDocument: false,
    },
    errors: [],
    favicon404s: [],
    favicon404sDropped: 0,
    requestFailures: [],
    whiteScreenProbe: null,
    whiteScreenJudged: false,
    unhandledInstalled: false,
    unhandledCursor: 0,
    maxEvents,
  };
  const listeners = [];

  function pushError(channel, code, message) {
    state.errors.push({
      channel,
      code,
      message: clipText(message, MAX_MESSAGE_LENGTH),
    });
  }

  function taint(channel, code, message) {
    const c = state.channels[channel];
    if (!c) return;
    c.tainted = true;
    c.measured = false;
    c.reason = code;
    pushError(channel, code, message);
  }

  function pushEvent(channel, event) {
    const c = state.channels[channel];
    if (c.events.length < maxEvents) c.events.push(event);
    else c.dropped += 1;
  }

  function record404(url) {
    const safeUrl = clipText(url, MAX_URL_LENGTH);
    if (isFavicon404Url(url)) {
      if (state.favicon404s.length < maxEvents) state.favicon404s.push(safeUrl);
      else state.favicon404sDropped += 1;
      return;
    }
    pushEvent('http404s', safeUrl);
  }

  function registerListener(emitterApi, emitterLabel, event, handler) {
    try {
      emitterApi.on(event, handler);
    } catch (err) {
      throw collectorError(
        'attach-listener-failed',
        `${emitterLabel}.on(${JSON.stringify(event)}) 注册失败: ${errorMessage(err)}`,
        Error,
      );
    }
    listeners.push({ remover: emitterApi.remover, event, handler });
  }

  function handlePageError(error) {
    if (state.detached) return;
    try {
      pushEvent('pageErrors', makePageErrorEvent(error));
    } catch (err) {
      taint('pageErrors', 'pageerror-handler-failed', errorMessage(err));
    }
  }

  function handleResponse(response) {
    if (state.detached) return;
    try {
      if (!response || typeof response !== 'object') {
        throw new Error(`response 事件必须为对象（收到 ${describeValue(response)}）`);
      }
      const statusFn = readMember(response, 'status', 'response');
      if (typeof statusFn !== 'function') {
        throw new Error(`response.status 必须为函数（收到 ${describeValue(statusFn)}）`);
      }
      const status = statusFn.call(response);
      if (typeof status !== 'number' || !Number.isSafeInteger(status)) {
        throw new Error(`response.status() 必须返回整数状态码（收到 ${describeValue(status)}）`);
      }
      if (status !== 404) return;
      const urlFn = readMember(response, 'url', 'response');
      if (typeof urlFn !== 'function') {
        throw new Error(`response.url 必须为函数（收到 ${describeValue(urlFn)}）`);
      }
      const url = urlFn.call(response);
      if (typeof url !== 'string' || url.trim().length === 0) {
        throw new Error(`response.url() 必须返回非空 URL 字符串（收到 ${describeValue(url)}）`);
      }
      record404(url);
    } catch (err) {
      taint('http404s', 'response-handler-failed', errorMessage(err));
    }
  }

  function handleRequestFailed(request) {
    if (state.detached) return;
    try {
      if (!request || typeof request !== 'object') {
        throw new Error(`requestfailed 事件必须为对象（收到 ${describeValue(request)}）`);
      }
      const urlFn = readMember(request, 'url', 'request');
      if (typeof urlFn !== 'function') {
        throw new Error(`request.url 必须为函数（收到 ${describeValue(urlFn)}）`);
      }
      const url = urlFn.call(request);
      if (typeof url !== 'string' || url.trim().length === 0) {
        throw new Error(`request.url() 必须返回非空 URL 字符串（收到 ${describeValue(url)}）`);
      }
      let errorText = '';
      const failureFn = readMember(request, 'failure', 'request');
      if (failureFn !== undefined && typeof failureFn !== 'function') {
        throw new Error(`request.failure 若存在必须为函数（收到 ${describeValue(failureFn)}）`);
      }
      if (typeof failureFn === 'function') {
        const failure = failureFn.call(request);
        if (failure !== null && failure !== undefined) {
          if (typeof failure !== 'object') {
            throw new Error(`request.failure() 必须返回 null 或对象（收到 ${describeValue(failure)}）`);
          }
          const textField = readOwnOnce(failure, 'errorText');
          if (textField.unreadable || (textField.present && typeof textField.value !== 'string')) {
            throw new Error('request.failure().errorText 必须为字符串');
          }
          if (textField.present) errorText = textField.value;
        }
      }
      if (state.requestFailures.length < maxEvents) {
        state.requestFailures.push({
          url: clipText(url, MAX_URL_LENGTH),
          errorText: clipText(errorText, MAX_MESSAGE_LENGTH),
        });
      }
      if (hasExplicit404(errorText)) record404(url);
    } catch (err) {
      taint('http404s', 'requestfailed-handler-failed', errorMessage(err));
    }
  }

  function handleCrash() {
    if (state.detached) return;
    pushEvent('crashes', { kind: 'page-crash' });
  }

  function handleContextClose() {
    if (state.detached) return;
    pushEvent('crashes', { kind: 'context-closed' });
  }

  try {
    registerListener(pageApi, 'page', 'pageerror', handlePageError);
    state.hooks.pageErrors = true;
    state.channels.pageErrors = makeChannel(true, null);

    registerListener(pageApi, 'page', 'response', handleResponse);
    registerListener(pageApi, 'page', 'requestfailed', handleRequestFailed);
    state.hooks.response = true;
    state.hooks.requestfailed = true;
    state.channels.http404s = makeChannel(true, null);

    registerListener(pageApi, 'page', 'crash', handleCrash);
    state.hooks.crash = true;
    if (contextApi) {
      registerListener(contextApi, 'context', 'close', handleContextClose);
      state.hooks.contextClose = true;
      state.channels.crashes = makeChannel(true, null);
    } else {
      state.channels.crashes = makeChannel(false, 'no-context');
    }

    if (evaluateFn) {
      state.channels.unhandledRejections = makeChannel(false, 'readout-not-run');
      state.channels.whiteScreens = makeChannel(false, 'probe-not-run');
    } else {
      state.channels.unhandledRejections = makeChannel(false, 'no-evaluate');
      state.channels.whiteScreens = makeChannel(false, 'no-evaluate');
    }
  } catch (err) {
    for (const item of listeners) {
      try { item.remover(item.event, item.handler); } catch { /* best-effort cleanup */ }
    }
    listeners.length = 0;
    ATTACHED_PAGES.delete(page);
    throw err;
  }

  // Install the page-side unhandledrejection hook (does not fail attach: an
  // install failure leaves the channel explicitly unmeasured, fail-closed).
  if (evaluateFn) {
    let installError = null;
    let initScriptOk = false;
    let currentDocOk = false;
    if (pageApi.addInitScript) {
      try {
        await pageApi.addInitScript(installUnhandledRejectionHookInPage);
        initScriptOk = true;
      } catch (err) {
        installError = `addInitScript failed: ${errorMessage(err)}`;
      }
    }
    try {
      const installResult = await evaluateFn(installUnhandledRejectionHookInPage);
      if (installResult !== null && typeof installResult === 'object') {
        const installedField = readOwnOnce(installResult, 'installed');
        if (!installedField.unreadable && installedField.present && installedField.value === true) {
          currentDocOk = true;
        } else if (installError === null) {
          installError = `current-document install returned ${describeValue(installResult)}`;
        }
      } else if (installError === null) {
        installError = `current-document install returned ${describeValue(installResult)}`;
      }
    } catch (err) {
      if (installError === null) installError = `current-document install threw: ${errorMessage(err)}`;
    }
    state.hooks.unhandledRejectionInitScript = initScriptOk;
    state.hooks.unhandledRejectionCurrentDocument = currentDocOk;
    if (initScriptOk || currentDocOk) {
      state.unhandledInstalled = true;
      state.channels.unhandledRejections.reason = 'readout-not-run';
    } else {
      state.unhandledInstalled = false;
      state.channels.unhandledRejections = makeChannel(false, 'hook-install-failed');
      pushError('unhandledRejections', 'hook-install-failed', installError || 'no unhandledrejection hook installed');
    }
  }

  function snapshot() {
    const channels = {};
    const measured = {};
    const unmeasured = [];
    const unmeasuredReasons = {};
    const traceChannels = {};
    for (const name of M2_PAGEERROR_COLLECTOR_CHANNELS) {
      const c = state.channels[name];
      const isMeasured = c.measured === true && c.tainted !== true;
      const events = c.events.map((item) => copyPlainValue(item));
      const channelOut = {
        measured: isMeasured,
        count: isMeasured ? events.length : null,
        events,
      };
      if (name === 'http404s') channelOut.urls = events.slice();
      if (c.dropped > 0) {
        channelOut.dropped = c.dropped;
        channelOut.truncated = true;
      }
      if (c.tainted) channelOut.tainted = true;
      if (!isMeasured) channelOut.reason = c.reason || 'unmeasured';
      channels[name] = channelOut;
      measured[name] = isMeasured;
      if (!isMeasured) {
        unmeasured.push(name);
        unmeasuredReasons[name] = c.reason || 'unmeasured';
      } else {
        traceChannels[name] = events.slice();
      }
    }
    const snapshotObject = {
      schemaVersion: M2_PAGEERROR_COLLECTOR_SCHEMA_VERSION,
      attached: !state.detached,
      detached: state.detached,
      channels,
      measured,
      unmeasured,
      unmeasuredReasons,
      traceChannels,
      hooks: {
        pageErrors: state.hooks.pageErrors === true,
        response: state.hooks.response === true,
        requestfailed: state.hooks.requestfailed === true,
        crash: state.hooks.crash === true,
        contextClose: state.hooks.contextClose === true,
        unhandledRejectionInitScript: state.hooks.unhandledRejectionInitScript === true,
        unhandledRejectionCurrentDocument: state.hooks.unhandledRejectionCurrentDocument === true,
        evaluate: evaluateFn !== null,
      },
      whiteScreenThresholds: {
        minTextChars: whiteScreenThresholds.minTextChars,
        minElementCount: whiteScreenThresholds.minElementCount,
      },
      maxEvents,
      diagnostics: {
        favicon404s: state.favicon404s.map((url) => url),
        favicon404sDropped: state.favicon404sDropped,
        requestFailures: state.requestFailures.map((item) => copyPlainValue(item)),
        whiteScreenProbe: state.whiteScreenProbe ? copyPlainValue(state.whiteScreenProbe) : null,
        errors: state.errors.map((item) => copyPlainValue(item)),
      },
    };
    return deepFreeze(snapshotObject);
  }

  function validateReadoutResult(result) {
    if (!isPlainObject(result)) {
      return { ok: false, code: 'readout-invalid', message: `unhandledrejection 读回结果必须为纯对象（收到 ${describeValue(result)}）` };
    }
    let keys;
    try {
      keys = Object.keys(result);
    } catch {
      return { ok: false, code: 'readout-invalid', message: 'unhandledrejection 读回结果属性枚举失败' };
    }
    for (const key of keys) {
      if (key === '__proto__' || (typeof key === 'string' && key.includes('_')) || !READOUT_KEYS.has(key)) {
        return { ok: false, code: 'readout-invalid', message: `unhandledrejection 读回结果含非法键 ${JSON.stringify(key)}` };
      }
    }
    const installedField = readOwnOnce(result, 'installed');
    if (!installedField.present || installedField.unreadable || typeof installedField.value !== 'boolean') {
      return { ok: false, code: 'readout-invalid', message: 'unhandledrejection 读回结果 installed 必须为布尔值' };
    }
    if (installedField.value !== true) {
      return { ok: false, code: 'hook-not-installed-in-page', message: '页面内未找到 unhandledrejection hook（hook-not-installed-in-page）' };
    }
    const eventsField = readOwnOnce(result, 'events');
    if (!eventsField.present || eventsField.unreadable || !isArraySafe(eventsField.value)) {
      return { ok: false, code: 'readout-invalid', message: 'unhandledrejection 读回结果 events 必须为数组' };
    }
    let len;
    try {
      len = eventsField.value.length;
    } catch {
      return { ok: false, code: 'readout-invalid', message: 'unhandledrejection 读回结果 events.length 无法读取' };
    }
    if (!isNonNegativeSafeInteger(len) || len > READOUT_MAX_EVENTS) {
      return { ok: false, code: 'readout-invalid', message: `unhandledrejection 读回结果 events 长度非法（${describeValue(len)}）` };
    }
    const events = [];
    for (let i = 0; i < len; i += 1) {
      let item;
      try {
        item = eventsField.value[i];
      } catch {
        return { ok: false, code: 'readout-invalid', message: `unhandledrejection 读回结果 events[${i}] 无法读取` };
      }
      if (!isPlainObject(item)) {
        return { ok: false, code: 'readout-invalid', message: `unhandledrejection 事件必须为纯对象（events[${i}] 收到 ${describeValue(item)}）` };
      }
      let itemKeys;
      try {
        itemKeys = Object.keys(item);
      } catch {
        return { ok: false, code: 'readout-invalid', message: `unhandledrejection 事件 events[${i}] 属性枚举失败` };
      }
      for (const key of itemKeys) {
        if (key === '__proto__' || (typeof key === 'string' && key.includes('_')) || !REJECTION_EVENT_KEYS.has(key)) {
          return { ok: false, code: 'readout-invalid', message: `unhandledrejection 事件 events[${i}] 含非法键 ${JSON.stringify(key)}` };
        }
      }
      const messageField = readOwnOnce(item, 'message');
      const nameField = readOwnOnce(item, 'name');
      if (!messageField.present || messageField.unreadable || typeof messageField.value !== 'string' || messageField.value.length === 0) {
        return { ok: false, code: 'readout-invalid', message: `unhandledrejection 事件 events[${i}].message 必须为非空字符串` };
      }
      if (!nameField.present || nameField.unreadable || typeof nameField.value !== 'string') {
        return { ok: false, code: 'readout-invalid', message: `unhandledrejection 事件 events[${i}].name 必须为字符串` };
      }
      events.push({
        message: clipText(messageField.value, MAX_MESSAGE_LENGTH),
        name: clipText(nameField.value || 'Error', MAX_NAME_LENGTH),
      });
    }
    return { ok: true, events };
  }

  async function pullUnhandledRejections() {
    if (state.detached) {
      throw collectorError('collector-detached', 'collector 已 detach；不能再 refreshUnhandledRejections', Error);
    }
    const c = state.channels.unhandledRejections;
    if (!state.unhandledInstalled || c.tainted) return;
    if (!evaluateFn) {
      taint('unhandledRejections', 'no-evaluate', '缺少 evaluate，无法读回 unhandledrejection 缓冲');
      return;
    }
    let raw;
    try {
      raw = await evaluateFn(readUnhandledRejectionsInPage);
    } catch (err) {
      taint('unhandledRejections', 'readout-failed', errorMessage(err));
      return;
    }
    if (state.detached) {
      throw collectorError('collector-detached', 'collector 在 readout 期间被 detach；拒绝写入状态', Error);
    }
    const validated = validateReadoutResult(raw);
    if (!validated.ok) {
      taint('unhandledRejections', validated.code, validated.message);
      return;
    }
    let start = state.unhandledCursor;
    if (validated.events.length < start) start = 0;
    for (let i = start; i < validated.events.length; i += 1) {
      pushEvent('unhandledRejections', validated.events[i]);
    }
    state.unhandledCursor = validated.events.length;
    c.measured = true;
    c.reason = null;
  }

  function makeWhiteScreenEvent(classified) {
    return {
      kind: 'white-screen',
      readyState: classified.probe.readyState,
      bodyTextLength: classified.probe.bodyTextLength,
      rootTextLength: classified.probe.rootTextLength,
      contentElementCount: classified.probe.contentElementCount,
      minTextChars: classified.thresholds.minTextChars,
      minElementCount: classified.thresholds.minElementCount,
    };
  }

  async function probeWhiteScreenInternal() {
    if (state.detached) {
      throw collectorError('collector-detached', 'collector 已 detach；不能再 probeWhiteScreen', Error);
    }
    const c = state.channels.whiteScreens;
    if (!evaluateFn) {
      if (!c.tainted) {
        c.measured = false;
        c.reason = 'no-evaluate';
      }
      return deepFreeze({
        ok: false,
        white: false,
        judged: false,
        reason: 'no-evaluate',
        probe: null,
        thresholds: whiteScreenThresholds,
        error: { code: 'no-evaluate', message: '缺少 evaluate，无法执行白屏探针' },
      });
    }
    if (c.tainted) {
      return deepFreeze({
        ok: false,
        white: false,
        judged: false,
        reason: c.reason,
        probe: state.whiteScreenProbe ? copyPlainValue(state.whiteScreenProbe) : null,
        thresholds: whiteScreenThresholds,
        error: { code: c.reason || 'tainted', message: 'whiteScreens 通道已 taint（fail-closed）' },
      });
    }
    let raw;
    try {
      raw = await evaluateFn(whiteScreenProbeInPage);
    } catch (err) {
      taint('whiteScreens', 'probe-failed', errorMessage(err));
      return deepFreeze({
        ok: false,
        white: false,
        judged: false,
        reason: 'probe-failed',
        probe: null,
        thresholds: whiteScreenThresholds,
        error: { code: 'probe-failed', message: errorMessage(err) },
      });
    }
    if (state.detached) {
      throw collectorError('collector-detached', 'collector 在 probe 期间被 detach；拒绝写入状态', Error);
    }
    const classified = classifyWhiteScreen(raw, whiteScreenThresholds);
    if (!classified.ok) {
      taint('whiteScreens', 'probe-invalid', classified.error.message);
      return deepFreeze({
        ok: false,
        white: false,
        judged: false,
        reason: 'probe-invalid',
        probe: null,
        thresholds: whiteScreenThresholds,
        error: copyPlainValue(classified.error),
      });
    }
    state.whiteScreenProbe = copyPlainValue(classified.probe);
    if (!classified.judged) {
      if (!state.whiteScreenJudged && c.events.length === 0) {
        c.measured = false;
        c.reason = 'probe-indeterminate';
      }
      return deepFreeze({
        ok: true,
        white: false,
        judged: false,
        reason: 'document-loading',
        probe: copyPlainValue(classified.probe),
        thresholds: whiteScreenThresholds,
      });
    }
    state.whiteScreenJudged = true;
    if (classified.white) pushEvent('whiteScreens', makeWhiteScreenEvent(classified));
    c.measured = true;
    c.reason = null;
    return deepFreeze({
      ok: true,
      white: classified.white,
      judged: true,
      reason: classified.reason,
      probe: copyPlainValue(classified.probe),
      thresholds: whiteScreenThresholds,
    });
  }

  async function refreshUnhandledRejections() {
    if (state.detached) {
      throw collectorError('collector-detached', 'collector 已 detach；不能再 refreshUnhandledRejections', Error);
    }
    await pullUnhandledRejections();
    return snapshot();
  }

  async function probeWhiteScreen() {
    if (state.detached) {
      throw collectorError('collector-detached', 'collector 已 detach；不能再 probeWhiteScreen', Error);
    }
    return probeWhiteScreenInternal();
  }

  async function collect() {
    if (state.detached) {
      throw collectorError('collector-detached', 'collector 已 detach；不能再 collect', Error);
    }
    await pullUnhandledRejections();
    await probeWhiteScreenInternal();
    return snapshot();
  }

  function detach() {
    if (state.detachSummary) return state.detachSummary;
    state.detached = true;
    let removedListeners = 0;
    const cleanupErrors = [];
    for (const item of listeners) {
      try {
        item.remover(item.event, item.handler);
        removedListeners += 1;
      } catch (err) {
        cleanupErrors.push({
          event: item.event,
          message: clipText(errorMessage(err), MAX_MESSAGE_LENGTH),
        });
      }
    }
    listeners.length = 0;
    if (cleanupErrors.length === 0 && ATTACHED_PAGES.has(page)) ATTACHED_PAGES.delete(page);
    state.detachSummary = deepFreeze({
      schemaVersion: M2_PAGEERROR_COLLECTOR_SCHEMA_VERSION,
      detached: true,
      removedListeners,
      cleanupErrors,
    });
    return state.detachSummary;
  }

  return Object.freeze({
    snapshot,
    probeWhiteScreen,
    refreshUnhandledRejections,
    collect,
    detach,
  });
}

export default attachPageErrorCollector;
