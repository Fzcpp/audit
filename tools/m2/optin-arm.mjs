// M343: M2 formal opt-in dual-run arm driver & P0 comparison (pure, no node: imports).
//
// What this module provides
// -------------------------
// 1. ONE trajectory-driving interface (`runTrajectoryArm`) for every arm:
//      - native / native-again : plain Chromium DOM (the Oracle)
//      - opt-in / opt-in-again : the same unmodified game page with the audit
//        opt-in experiment bundle injected via page.addInitScript BEFORE game
//        scripts (no game source edits; the bundle contract is documented in
//        tools/m2/local-dual-run.mjs PENDING_BUNDLE_INJECTION).
//    The driver is Playwright-shaped and injectable; this module never
//    launches a browser.
// 2. A symmetric event-dispatch tap installed in BOTH arms at document start:
//    EventTarget.prototype.dispatchEvent and add/removeEventListener are
//    wrapped to record, in dispatch order, every explicit dispatch and every
//    listener invocation:
//      { order, kind, type, target, currentTarget, defaultPrevented }
//    target/currentTarget are normalized structural DOM paths (never object
//    identities), so two arms compare byte-stably.
// 3. Opt-in arm readback: tierCounts / fallbackEventsByReason from the
//    injected audit bundle. Primary contract:
//      globalThis.__auditOptinReadback() -> {
//        installed: true, tierCounts: {...}, fallbackEventsByReason: {...}, stats?: {...}
//      }
//    Fallback composition (when no readback hook is exposed):
//      globalThis.__auditOptInManager.getStats() + globalThis.__auditCircuitCoordinator
//      (UnifiedCircuitCoordinator shape: snapshot() / legacy getStats() /
//      direct fallbackEventsByReason property).
//    Missing / partial / garbled stats fail closed (`optinArmVerdict`).
// 4. P0 result section structurally aligned with tools/m2/compare.mjs
//    (schemaVersion `m2-dom-p0-optin/1`): per-step snapshot/geometry via the
//    strict zero-tolerance trace-normalize caliber, event-sequence comparison,
//    per-arm pageErrors attribution, native + opt-in determinism, install
//    verdicts, tier evidence, and one `p0Pass` boolean per game.
//
// Fail-closed rules (any one of these makes behaviorPass/p0Pass false)
// ---------------------------------------------------------------------
//  - missing / duplicated / incomplete arm trace, flowError, 0 steps;
//  - any step `ok === false`, missing snapshot, `snapshot.error`,
//    `settleError` or `seekError` on ANY arm — even when all four arms fail
//    identically (identical failure is never evidence of agreement);
//  - event tap missing / errored / truncated (dropped > 0), OR installed but
//    recording 0 events (`no-events`): an empty event log can never pass.
//    There is deliberately no empty-events whitelist; a trajectory that
//    legitimately records no events at all is not P0 event evidence;
//  - opt-in bundle not installed / invalid tierCounts or fallbackEventsByReason;
//  - pageErrors > 0 on any arm, or unknown because an arm is missing;
//  - `bundleInjection` absent or `status !== 'injected'` (whole section fails;
//    every game `p0Pass` is forced false).
//
// Honesty boundaries
// ------------------
//  - This is a behavior/event P0 dual-run section. It measures NO timing
//    (frameMs / wallToSettled / windowValid are absent); it cannot be read as
//    an M2 performance gate or a formal M2 gate verdict.
//  - `p0Projection` is a formal-schema-shaped projection whose
//    `formalSchemaCompliant` flag is derived from an itemized gap list
//    (`formalSchemaGaps`) and stays false while any gap remains. Snapshot
//    onlyReference/onlyAdapted ARE measured as the node-set difference
//    between the reference arm (native) and the adapted arms (opt-in /
//    opt-in-again) over each step's normalized snapshot tree: a node key is
//    the structural path plus the normalized node's own fields (everything
//    except `children`, `rect` excluded when ignoreRects=true). A key only in
//    the reference set counts toward onlyReference, a key only in the adapted
//    set toward onlyAdapted. Missing/incomplete/step-failed/malformed traces
//    fail closed to null + measured=false — never a fabricated 0.
//    `snapshot.truncated` is measured from raw snapshot truncation markers
//    (bounded, disclosure-only). pageErrors still only covers pageerror
//    counts for the games in this run (nonFavicon404 / unhandledRejections /
//    whiteScreens / crashes and the 9-game sweep remain unmeasured), which is
//    listed item by item in `formalSchemaGaps`.
//  - The opt-in arm only counts as an audit opt-in measurement when the
//    bundle installed and the readback returned valid tierCounts AND
//    fallbackEventsByReason. A missing install never degrades to
//    native-vs-native self-agreement.
//  - A missing/errored/truncated/empty event tap fails the event comparison closed.
//  - The addEventListener tap observes listener invocations (including native
//    activation such as `el.click()` / Playwright input); the dispatchEvent
//    tap observes explicit JS dispatchEvent calls. Both are recorded in one
//    ordered log; `kind` distinguishes them.

import { normalizeTrace, compareTraces, normalizeNode } from './trace-normalize.mjs';
import { M2_FORMAL_GAMES, M2_FORMAL_PREFERRED_GAMES } from './formal-gate-schema.mjs';
import { firstStepDiff, pageErrorCount, consoleErrorCount, failedStepNames } from './compare.mjs';
import {
  M2_VIEWPORT,
  LIVE_PROBE_FIELDS,
  unionLiveProbeFields,
  getGameIgnoredDomRegions,
  ignoredDomRegionsMap,
} from './trajectories.mjs';
import {
  settleWaitInPage,
  resumeInfiniteInPage,
  seekInfiniteInPage,
  SETTLE_EVALUATE_MS,
} from './settle-wait.mjs';
import { attachPageErrorCollector } from './pageerror-collect.mjs';

export const OPTIN_ARM_SCHEMA_VERSION = 'm2-optin-arm/1';
export const OPTIN_P0_SCHEMA_VERSION = 'm2-dom-p0-optin/1';
export const EVENT_TAP_VERSION = 'm2-event-tap/1';
export const DEFAULT_MAX_EVENT_RECORDS = 20000;
// M2 formal Math.random seed (tools/bench-baseline/page-hooks.mjs:19; M338 G2).
export const M2_FORMAL_SEED = 1592594996;

export const ARM_NATIVE = 'native';
export const ARM_NATIVE_AGAIN = 'native-again';
export const ARM_OPTIN = 'opt-in';
export const ARM_OPTIN_AGAIN = 'opt-in-again';

// ABBA schedule for one game: native first/last, opt-in in the middle. Both
// native passes and both opt-in passes use the SAME driver interface and a
// fresh browser context each; only the opt-in passes receive the bundle.
export const OPTIN_DUAL_ARMS = Object.freeze([
  ARM_NATIVE,
  ARM_OPTIN,
  ARM_OPTIN_AGAIN,
  ARM_NATIVE_AGAIN,
]);

const ARM_ALIASES = Object.freeze({
  native: ARM_NATIVE,
  'native-again': ARM_NATIVE_AGAIN,
  native_again: ARM_NATIVE_AGAIN,
  nativeagain: ARM_NATIVE_AGAIN,
  'opt-in': ARM_OPTIN,
  optin: ARM_OPTIN,
  opt_in: ARM_OPTIN,
  audit: ARM_OPTIN,
  'opt-in-again': ARM_OPTIN_AGAIN,
  optin_again: ARM_OPTIN_AGAIN,
  opt_in_again: ARM_OPTIN_AGAIN,
  'optin-again': ARM_OPTIN_AGAIN,
});

export const EVENT_RECORD_FIELDS = Object.freeze([
  'order',
  'kind',
  'type',
  'target',
  'currentTarget',
  'defaultPrevented',
]);

// ---------------------------------------------------------------------------
// Safe accessors: own properties only, getters read at most once, never throw
// ---------------------------------------------------------------------------

const READ_FAILED = Symbol('optin-arm-read-failed');

function hasOwn(obj, key) {
  try {
    return Object.prototype.hasOwnProperty.call(obj, key);
  } catch {
    return false;
  }
}

function safeGet(obj, key) {
  try {
    return obj[key];
  } catch {
    return READ_FAILED;
  }
}

function ownProp(obj, key) {
  if (obj === null || (typeof obj !== 'object' && typeof obj !== 'function')) return undefined;
  if (!hasOwn(obj, key)) return undefined;
  return safeGet(obj, key);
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

function readField(obj, names) {
  if (obj === null || typeof obj !== 'object') return { present: false, value: undefined, failed: false };
  for (const name of names) {
    if (!hasOwn(obj, name)) continue;
    const value = safeGet(obj, name);
    if (value === READ_FAILED) return { present: true, value: undefined, failed: true };
    return { present: true, value, failed: false };
  }
  return { present: false, value: undefined, failed: false };
}

function safeShow(value) {
  try {
    return typeof value === 'string' ? JSON.stringify(value) : String(value);
  } catch {
    return '[unprintable]';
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

function deepFreeze(value, seen = new Set()) {
  if (value === null || typeof value !== 'object') return value;
  if (seen.has(value)) return value;
  seen.add(value);
  for (const key of Object.keys(value)) {
    try {
      deepFreeze(value[key], seen);
    } catch { /* getter-threw: leave node as is */ }
  }
  return Object.freeze(value);
}

// Copy plain JSON-shaped data once, converting unreadable/volatile values to
// inert placeholders; never returns a reference into the input (return-copy
// guard against caller mutation).  null-prototype objects are copied too.
function snapshotData(value, depth = 0, seen = new Set()) {
  if (value === null) return null;
  const type = typeof value;
  if (type === 'string' || type === 'boolean') return value;
  if (type === 'number') {
    if (!Number.isFinite(value)) return null;
    return value === 0 ? 0 : value;
  }
  if (type === 'bigint') return String(value);
  if (type === 'undefined' || type === 'function' || type === 'symbol') return undefined;
  if (depth > 32) return '[max-depth]';
  if (seen.has(value)) return '[circular]';
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      const lengthRaw = safeGet(value, 'length');
      if (lengthRaw === READ_FAILED || typeof lengthRaw !== 'number' || !Number.isInteger(lengthRaw) || lengthRaw < 0) return undefined;
      const out = [];
      for (let i = 0; i < lengthRaw; i += 1) {
        const item = safeGet(value, i);
        if (item === READ_FAILED) { out.push(null); continue; }
        const copied = snapshotData(item, depth + 1, seen);
        out.push(copied === undefined ? null : copied);
      }
      return out;
    }
    let keys;
    try {
      keys = Object.keys(value);
    } catch {
      return undefined;
    }
    const out = {};
    for (const key of keys) {
      const item = safeGet(value, key);
      if (item === READ_FAILED) continue;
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

// ---------------------------------------------------------------------------
// Arm identity
// ---------------------------------------------------------------------------

export function canonicalArmName(value) {
  if (typeof value !== 'string') return null;
  const key = value.trim().toLowerCase();
  return Object.prototype.hasOwnProperty.call(ARM_ALIASES, key) ? ARM_ALIASES[key] : null;
}

export function armProfile(arm) {
  const canonical = canonicalArmName(arm);
  if (!canonical) throw new RangeError(`unknown opt-in dual-run arm: ${safeShow(arm)}`);
  const optIn = canonical === ARM_OPTIN || canonical === ARM_OPTIN_AGAIN;
  return Object.freeze({
    arm: canonical,
    role: optIn ? 'opt-in' : 'native',
    injectOptInBundle: optIn,
    eventTap: true,
    snapshot: true,
    freshContext: true,
  });
}

// ---------------------------------------------------------------------------
// In-page event tap (standalone, serializable: no imports, no closures)
// ---------------------------------------------------------------------------

export function installEventTapInPage(options) {
  const opts = options && typeof options === 'object' ? options : {};
  const requested = Number(opts.maxRecords);
  const maxRecords = Number.isFinite(requested) && requested > 0
    ? Math.min(100000, Math.floor(requested))
    : 20000;
  const g = typeof globalThis !== 'undefined' ? globalThis : null;
  if (!g) return { installed: false, error: 'no-globalThis' };
  if (g.__m2EventTapState && g.__m2EventTapState.installed === true) {
    return { installed: true, version: g.__m2EventTapState.version, alreadyInstalled: true };
  }
  const ET = g.EventTarget;
  const proto = ET && ET.prototype;
  if (!proto
    || typeof proto.dispatchEvent !== 'function'
    || typeof proto.addEventListener !== 'function'
    || typeof proto.removeEventListener !== 'function') {
    try { g.__m2EventTapInstallError = 'EventTarget.prototype missing dispatchEvent/addEventListener/removeEventListener'; } catch { /* ignore */ }
    return { installed: false, error: 'EventTarget.prototype missing' };
  }
  const origDispatch = proto.dispatchEvent;
  const origAdd = proto.addEventListener;
  const origRemove = proto.removeEventListener;
  const state = {
    version: 'm2-event-tap/1',
    installed: true,
    seq: 0,
    events: [],
    dropped: 0,
    maxRecords,
  };

  const clip = (s, n) => {
    const t = String(s == null ? '' : s);
    return t.length > n ? t.slice(0, n) : t;
  };
  const typeOf = (event) => {
    try { return clip(event && event.type != null ? event.type : '', 120); } catch { return ''; }
  };
  const preventedOf = (event) => {
    try { return !!(event && event.defaultPrevented); } catch { return false; }
  };
  const tagOf = (node) => {
    try {
      const ctorName = node && node.constructor && node.constructor.name ? String(node.constructor.name) : 'EventTarget';
      return 'EventTarget:' + clip(ctorName, 60);
    } catch {
      return 'EventTarget:unknown';
    }
  };
  const aliases = new WeakMap();
  let nextAlias = 0;
  const aliasOf = (node) => {
    try {
      let id = aliases.get(node);
      if (!id) {
        nextAlias += 1;
        id = 't' + nextAlias;
        aliases.set(node, id);
      }
      return tagOf(node) + '#' + id;
    } catch {
      return tagOf(node);
    }
  };
  const pathOf = (node) => {
    try {
      if (node === null || node === undefined) return '';
      if (node === g) return 'window';
      if (typeof node === 'string') return clip(node, 240);
      const nt = node.nodeType;
      if (nt === 9) return 'document';
      if (nt === 3 || nt === 4) {
        const parent = node.parentElement;
        return parent ? pathOf(parent) + '/#text' : '#text';
      }
      if (nt === 1) {
        const parts = [];
        let el = node;
        let depth = 0;
        let lastTag = 'node';
        while (el && el.nodeType === 1 && depth < 16) {
          const tag = String(el.tagName || el.nodeName || 'node').toLowerCase();
          lastTag = tag;
          if (el.id) {
            parts.unshift(tag + '#' + clip(el.id, 80));
            break;
          }
          let part = tag;
          const parent = el.parentElement;
          if (parent && parent.children) {
            let idx = 0;
            let count = 0;
            const kids = parent.children;
            for (let i = 0; i < kids.length; i += 1) {
              const kid = kids[i];
              if (String(kid.tagName || kid.nodeName || '').toLowerCase() === tag) {
                count += 1;
                if (kid === el) idx = count;
              }
            }
            if (idx > 0) part += ':nth-of-type(' + idx + ')';
          }
          parts.unshift(part);
          el = el.parentElement || null;
          depth += 1;
        }
        let out = parts.join('>');
        if (!out) out = lastTag;
        if (out.length > 240) out = out.slice(out.length - 240);
        return out;
      }
      return aliasOf(node);
    } catch {
      return '[unpathable]';
    }
  };
  const store = (entry) => {
    if (state.events.length >= state.maxRecords) {
      state.dropped += 1;
      return entry;
    }
    state.events.push(entry);
    return entry;
  };
  const nextOrder = () => {
    state.seq += 1;
    return state.seq;
  };

  const dispatchTap = function dispatchEventTap(event) {
    const order = nextOrder();
    const targetPath = pathOf(this);
    const entry = store({
      order,
      kind: 'dispatch',
      type: typeOf(event),
      target: targetPath,
      currentTarget: targetPath,
      defaultPrevented: false,
    });
    let result;
    try {
      result = origDispatch.call(this, event);
    } catch (err) {
      entry.defaultPrevented = preventedOf(event);
      throw err;
    }
    entry.defaultPrevented = preventedOf(event);
    return result;
  };

  const wrapperByTarget = new WeakMap();
  const captureOf = (optsValue) => {
    try {
      if (typeof optsValue === 'boolean') return optsValue;
      if (optsValue && typeof optsValue === 'object') return !!(optsValue.capture);
      return false;
    } catch {
      return false;
    }
  };
  const addTap = function addEventListenerTap(type, listener, options) {
    try {
      const typeStr = typeof type === 'string' ? type : String(type);
      const usable = listener !== null && (typeof listener === 'function' || typeof listener === 'object');
      if (usable) {
        const capture = captureOf(options);
        const key = typeStr + '|' + (capture ? '1' : '0');
        let byType = wrapperByTarget.get(this);
        if (!byType) { byType = new Map(); wrapperByTarget.set(this, byType); }
        let byListener = byType.get(key);
        if (!byListener) { byListener = new Map(); byType.set(key, byListener); }
        let wrapper = byListener.get(listener);
        if (!wrapper) {
          const fallbackTarget = this;
          wrapper = function eventTapListener(event) {
            try {
              const currentTarget = (this !== undefined && this !== null) ? this : fallbackTarget;
              store({
                order: nextOrder(),
                kind: 'listener',
                type: typeOf(event),
                target: pathOf(event && event.target !== undefined ? event.target : null),
                currentTarget: pathOf(currentTarget),
                defaultPrevented: preventedOf(event),
              });
            } catch { /* never break game listeners */ }
            if (typeof listener === 'function') return listener.apply(this, arguments);
            const handler = listener && listener.handleEvent;
            if (typeof handler === 'function') return handler.apply(listener, arguments);
            return undefined;
          };
          byListener.set(listener, wrapper);
        }
        return origAdd.call(this, type, wrapper, options);
      }
    } catch { /* fall through to the native add */ }
    return origAdd.call(this, type, listener, options);
  };
  const removeTap = function removeEventListenerTap(type, listener, options) {
    try {
      const typeStr = typeof type === 'string' ? type : String(type);
      const capture = captureOf(options);
      const key = typeStr + '|' + (capture ? '1' : '0');
      const byType = wrapperByTarget.get(this);
      const byListener = byType && byType.get(key);
      const wrapper = byListener && byListener.get(listener);
      if (wrapper) {
        byListener.delete(listener);
        return origRemove.call(this, type, wrapper, options);
      }
    } catch { /* fall through to the native remove */ }
    return origRemove.call(this, type, listener, options);
  };

  proto.dispatchEvent = dispatchTap;
  proto.addEventListener = addTap;
  proto.removeEventListener = removeTap;
  g.__m2EventTapState = state;
  g.__m2EventTapRestore = function restoreEventTap() {
    try {
      if (proto.dispatchEvent === dispatchTap) proto.dispatchEvent = origDispatch;
      if (proto.addEventListener === addTap) proto.addEventListener = origAdd;
      if (proto.removeEventListener === removeTap) proto.removeEventListener = origRemove;
      state.installed = false;
      return true;
    } catch {
      return false;
    }
  };
  return { installed: true, version: state.version };
}

export function eventTapInitScriptSource(options = {}) {
  return `(${String(installEventTapInPage)})(${JSON.stringify(options || {})});`;
}

export function readEventTapInPage() {
  const g = typeof globalThis !== 'undefined' ? globalThis : {};
  const state = g.__m2EventTapState;
  const installError = g.__m2EventTapInstallError != null
    ? String(g.__m2EventTapInstallError).slice(0, 800)
    : null;
  if (!state || state.installed !== true) {
    return {
      installed: false,
      version: null,
      order: 0,
      dropped: 0,
      events: [],
      error: installError || 'event tap not installed',
    };
  }
  const events = [];
  try {
    for (let i = 0; i < state.events.length; i += 1) {
      const e = state.events[i];
      events.push({
        order: e.order,
        kind: e.kind,
        type: e.type,
        target: e.target,
        currentTarget: e.currentTarget,
        defaultPrevented: e.defaultPrevented === true,
      });
    }
  } catch { /* leave partial events */ }
  return {
    installed: true,
    version: state.version || 'm2-event-tap/1',
    order: state.seq,
    dropped: state.dropped || 0,
    events,
    error: installError,
  };
}

// Optional deterministic Math.random (LCG identical to
// tools/bench-baseline/page-hooks.mjs installM34Hooks). Only injected when
// payload.seed is provided, into BOTH arms identically.
export function randomSeedInitScriptSource(seed) {
  const numeric = Number(seed);
  if (!Number.isFinite(numeric)) throw new RangeError(`seed must be a finite number, got ${safeShow(seed)}`);
  const seeded = (Math.trunc(numeric) >>> 0) || M2_FORMAL_SEED;
  return `(function(){try{var state=${seeded}>>>0;Math.random=function(){state=(Math.imul(state,1664525)+1013904223)>>>0;return state/0x100000000;};}catch(e){}})();`;
}

// ---------------------------------------------------------------------------
// Event record normalization & comparison (Node side, pure)
// ---------------------------------------------------------------------------

export function normalizeEventRecord(raw, index = 0) {
  const problems = [];
  if (!isObjectRecord(raw)) {
    return {
      order: Number.isInteger(index) && index >= 0 ? index + 1 : 1,
      kind: '',
      type: '',
      target: '',
      currentTarget: '',
      defaultPrevented: false,
      invalid: true,
      problems: ['record-not-object'],
    };
  }
  const read = (names, label) => {
    const field = readField(raw, names);
    if (field.failed) { problems.push(`${label}-getter-threw`); return undefined; }
    if (!field.present) { problems.push(`${label}-missing`); return undefined; }
    return field.value;
  };
  const rawOrder = read(['order'], 'order');
  let order = Number.isInteger(index) && index >= 0 ? index + 1 : 1;
  if (rawOrder !== undefined) {
    if (typeof rawOrder === 'number' && Number.isFinite(rawOrder) && Number.isInteger(rawOrder) && rawOrder >= 1) {
      order = rawOrder;
    } else {
      problems.push('order-invalid');
    }
  }
  const rawKind = read(['kind'], 'kind');
  let kind = '';
  if (rawKind !== undefined) {
    if (rawKind === 'dispatch' || rawKind === 'listener') kind = rawKind;
    else problems.push('kind-invalid');
  }
  const rawType = read(['type'], 'type');
  let type = '';
  if (rawType !== undefined) {
    if (typeof rawType === 'string' && rawType.length > 0 && rawType.length <= 200) type = rawType;
    else problems.push('type-invalid');
  }
  const rawTarget = read(['target', 'target_path'], 'target');
  let target = '';
  if (rawTarget !== undefined) {
    if (typeof rawTarget === 'string' && rawTarget.length > 0 && rawTarget.length <= 300) target = rawTarget;
    else problems.push('target-invalid');
  }
  const rawCurrent = read(['currentTarget', 'current_target'], 'currentTarget');
  let currentTarget = '';
  if (rawCurrent !== undefined) {
    if (typeof rawCurrent === 'string' && rawCurrent.length > 0 && rawCurrent.length <= 300) currentTarget = rawCurrent;
    else problems.push('currentTarget-invalid');
  }
  const rawPrevented = read(['defaultPrevented', 'default_prevented'], 'defaultPrevented');
  let defaultPrevented = false;
  if (rawPrevented !== undefined) {
    if (typeof rawPrevented === 'boolean') defaultPrevented = rawPrevented;
    else problems.push('defaultPrevented-invalid');
  }
  return {
    order,
    kind,
    type,
    target,
    currentTarget,
    defaultPrevented,
    invalid: problems.length > 0,
    problems,
  };
}

// Normalize a record list. Sorts by `order` (stable) and rejects duplicate or
// invalid orders/fields. Never throws; `ok === false` is fail-closed.
export function normalizeEventRecords(records) {
  if (!Array.isArray(records)) {
    return { ok: false, problems: ['records-not-array'], records: [] };
  }
  const problems = [];
  const list = [];
  const orders = new Set();
  let length;
  try { length = records.length; } catch { return { ok: false, problems: ['records-length-unreadable'], records: [] }; }
  if (!Number.isInteger(length) || length < 0) {
    return { ok: false, problems: ['records-length-invalid'], records: [] };
  }
  for (let i = 0; i < length; i += 1) {
    const item = safeGet(records, i);
    if (item === READ_FAILED) {
      problems.push(`records[${i}]-unreadable`);
      list.push(normalizeEventRecord(null, i));
      continue;
    }
    const normalized = normalizeEventRecord(item, i);
    if (normalized.invalid) {
      problems.push(`records[${i}]-${normalized.problems.join('+')}`);
    } else if (orders.has(normalized.order)) {
      normalized.invalid = true;
      normalized.problems.push('duplicate-order');
      problems.push(`records[${i}]-duplicate-order:${normalized.order}`);
    } else {
      orders.add(normalized.order);
    }
    list.push(normalized);
  }
  const sorted = list
    .map((record, i) => ({ record, i }))
    .sort((a, b) => (a.record.order - b.record.order) || (a.i - b.i))
    .map((entry) => entry.record);
  return {
    ok: problems.length === 0 && sorted.every((r) => r.invalid !== true),
    problems,
    records: sorted,
  };
}

// Normalize a page.evaluate(readEventTapInPage) payload (or a raw record
// array shorthand). Missing/garbled/truncated taps are `usable: false`.
// `usable` is structural only: an installed tap with 0 events stays usable
// here, and compareEventTaps then fails it closed with `no-events`.
export function normalizeEventTapReadback(raw) {
  const base = {
    installed: false,
    version: null,
    order: null,
    dropped: null,
    error: null,
    eventCount: 0,
    problems: [],
    usable: false,
    events: [],
  };
  if (Array.isArray(raw)) {
    const norm = normalizeEventRecords(raw);
    return {
      ...base,
      installed: true,
      dropped: 0,
      eventCount: norm.records.length,
      problems: norm.problems.slice(),
      events: norm.records,
      usable: norm.ok,
    };
  }
  if (!isObjectRecord(raw)) return { ...base, problems: ['readback-not-object'] };
  const problems = [];
  const installedField = readField(raw, ['installed']);
  let installed = false;
  if (installedField.failed) problems.push('installed-getter-threw');
  else if (!installedField.present) problems.push('installed-missing');
  else if (installedField.value === true) installed = true;
  else if (installedField.value === false) installed = false;
  else problems.push('installed-invalid');

  const errorField = readField(raw, ['error', 'installError']);
  let error = null;
  if (errorField.failed) problems.push('error-getter-threw');
  else if (errorField.present && errorField.value !== null && errorField.value !== undefined) {
    if (typeof errorField.value === 'string' && errorField.value !== '') error = errorField.value.slice(0, 800);
    else problems.push('error-invalid');
  }

  const droppedField = readField(raw, ['dropped']);
  let dropped = 0;
  if (droppedField.failed) problems.push('dropped-getter-threw');
  else if (droppedField.present) {
    if (typeof droppedField.value === 'number' && Number.isInteger(droppedField.value) && droppedField.value >= 0) {
      dropped = droppedField.value;
    } else {
      problems.push('dropped-invalid');
    }
  }

  let events = [];
  const eventsField = readField(raw, ['events']);
  if (eventsField.failed) problems.push('events-getter-threw');
  else if (!eventsField.present) problems.push('events-missing');
  else {
    const norm = normalizeEventRecords(eventsField.value);
    events = norm.records;
    for (const problem of norm.problems) problems.push(`events:${problem}`);
  }

  const versionField = readField(raw, ['version']);
  const version = versionField.present && typeof versionField.value === 'string' ? versionField.value : null;
  const orderField = readField(raw, ['order']);
  const order = orderField.present && typeof orderField.value === 'number' && Number.isFinite(orderField.value)
    ? orderField.value
    : null;

  const usable = installed && error === null && dropped === 0 && problems.length === 0 && events.every((r) => r.invalid !== true);
  return {
    installed,
    version,
    order,
    dropped,
    error,
    eventCount: events.length,
    problems,
    usable,
    events,
  };
}

function canonicalEventFields(record) {
  return {
    order: record.order,
    kind: record.kind,
    type: record.type,
    target: record.target,
    currentTarget: record.currentTarget,
    defaultPrevented: record.defaultPrevented,
  };
}

const COMPARED_EVENT_FIELDS = Object.freeze(['kind', 'type', 'target', 'currentTarget', 'defaultPrevented']);

// Order-sensitive event sequence comparison. Any invalid record / duplicate
// order is fail-closed; field list is kind/type/target/currentTarget/
// defaultPrevented and sequence position IS the dispatch order.
export function compareEventRecords(expectedRecords, actualRecords, options = {}) {
  const opts = isObjectRecord(options) ? options : {};
  const maxDiffsRaw = ownProp(opts, 'maxDiffs');
  const maxDiffs = Number.isInteger(maxDiffsRaw) && maxDiffsRaw > 0 ? Math.min(256, maxDiffsRaw) : 16;
  const expected = normalizeEventRecords(expectedRecords);
  const actual = normalizeEventRecords(actualRecords);
  const makeMismatch = (index, expectedRecord, actualRecord, reason) => ({
    index,
    expected: expectedRecord ? canonicalEventFields(expectedRecord) : null,
    actual: actualRecord ? canonicalEventFields(actualRecord) : null,
    reason,
  });
  if (!expected.ok || !actual.ok) {
    const mismatches = [];
    if (!expected.ok) mismatches.push(makeMismatch(-1, null, null, `invalid-expected-records: ${expected.problems.slice(0, 4).join('; ')}`));
    if (!actual.ok) mismatches.push(makeMismatch(-1, null, null, `invalid-actual-records: ${actual.problems.slice(0, 4).join('; ')}`));
    return {
      pass: false,
      matchedCount: 0,
      totalReference: expected.records.length,
      totalCandidate: actual.records.length,
      totalMismatches: mismatches.length,
      truncated: false,
      mismatches,
      reason: !expected.ok ? 'invalid-expected-records' : 'invalid-actual-records',
    };
  }
  const reference = expected.records;
  const candidate = actual.records;
  const mismatches = [];
  let matchedCount = 0;
  let totalMismatches = 0;
  const common = Math.min(reference.length, candidate.length);
  for (let i = 0; i < common; i += 1) {
    const exp = reference[i];
    const act = candidate[i];
    let firstField = null;
    for (const field of COMPARED_EVENT_FIELDS) {
      if (exp[field] !== act[field]) { firstField = field; break; }
    }
    if (firstField === null) {
      matchedCount += 1;
    } else {
      totalMismatches += 1;
      if (mismatches.length < maxDiffs) {
        mismatches.push(makeMismatch(i, exp, act, `event-record-mismatch at ${firstField}`));
      }
    }
  }
  if (candidate.length > reference.length) {
    for (let i = reference.length; i < candidate.length; i += 1) {
      totalMismatches += 1;
      if (mismatches.length < maxDiffs) {
        mismatches.push(makeMismatch(i, null, candidate[i], `extra-candidate-event at index ${i} (candidate length ${candidate.length} > reference length ${reference.length})`));
      }
    }
  } else if (reference.length > candidate.length) {
    for (let i = candidate.length; i < reference.length; i += 1) {
      totalMismatches += 1;
      if (mismatches.length < maxDiffs) {
        mismatches.push(makeMismatch(i, reference[i], null, `missing-candidate-event at index ${i} (candidate length ${candidate.length} < reference length ${reference.length})`));
      }
    }
  }
  const pass = totalMismatches === 0 && reference.length === candidate.length;
  return {
    pass,
    matchedCount,
    totalReference: reference.length,
    totalCandidate: candidate.length,
    totalMismatches,
    truncated: totalMismatches > mismatches.length,
    mismatches,
    reason: pass ? null : 'event-sequence-mismatch',
  };
}

function describeTapNormalized(tap) {
  return {
    installed: tap.installed,
    version: tap.version,
    dropped: tap.dropped,
    eventCount: tap.eventCount,
    error: tap.error,
    problems: tap.problems.slice(),
    usable: tap.usable,
  };
}

// Tap-level comparison: fail-closed when either arm's tap is missing, errored,
// truncated (dropped > 0), malformed, or recorded ZERO events. An installed
// tap with an empty event log is not evidence of agreement (`no-events`):
// two empty logs (e.g. a page that never started) must never produce a green
// event comparison. There is no implicit empty-event whitelist; a pure-waitMs
// trajectory without any recorded event cannot pass the P0 event leg.
export function compareEventTaps(expectedTapRaw, actualTapRaw, options = {}) {
  const expected = normalizeEventTapReadback(expectedTapRaw);
  const actual = normalizeEventTapReadback(actualTapRaw);
  const base = {
    expected: describeTapNormalized(expected),
    actual: describeTapNormalized(actual),
  };
  const failReason = (tap) => {
    if (!tap.installed) return 'missing-tap';
    if (tap.error) return 'tap-error';
    if (tap.dropped !== null && tap.dropped > 0) return 'tap-truncated';
    return 'invalid-tap';
  };
  if (!expected.usable || !actual.usable) {
    const reason = !expected.usable ? failReason(expected) : failReason(actual);
    const which = !expected.usable ? 'expected' : 'actual';
    return {
      ...base,
      pass: false,
      reason,
      matchedCount: 0,
      totalReference: expected.eventCount,
      totalCandidate: actual.eventCount,
      totalMismatches: expected.eventCount + actual.eventCount + 1,
      truncated: true,
      mismatches: [{
        index: -1,
        expected: null,
        actual: null,
        reason: `${reason}: ${which} tap unusable (${(!expected.usable ? expected : actual).problems.slice(0, 4).join('; ') || 'no detail'})`,
      }],
    };
  }
  if (expected.eventCount === 0 || actual.eventCount === 0) {
    const bothZero = expected.eventCount === 0 && actual.eventCount === 0;
    const reason = bothZero
      ? 'no-events: both taps are installed but recorded 0 events (an empty event log is not evidence of agreement)'
      : `no-events: expected recorded ${expected.eventCount} event(s), actual recorded ${actual.eventCount} event(s) (an empty event log cannot pass)`;
    return {
      ...base,
      pass: false,
      reason: 'no-events',
      matchedCount: 0,
      totalReference: expected.eventCount,
      totalCandidate: actual.eventCount,
      totalMismatches: Math.max(1, Math.abs(expected.eventCount - actual.eventCount)),
      truncated: false,
      mismatches: [{ index: -1, expected: null, actual: null, reason }],
    };
  }
  const compared = compareEventRecords(expected.events, actual.events, options);
  return {
    ...base,
    ...compared,
    reason: compared.pass ? null : (compared.reason || 'event-sequence-mismatch'),
  };
}

// ---------------------------------------------------------------------------
// In-page opt-in readback & pure install verdict (fail-closed)
// ---------------------------------------------------------------------------

export function readOptinReadbackInPage() {
  const out = {
    installed: false,
    installError: null,
    tierCounts: null,
    fallbackEventsByReason: null,
    stats: null,
    source: null,
  };
  const g = typeof globalThis !== 'undefined' ? globalThis : {};
  const readErr = () => {
    try {
      const err = g.__auditOptinInstallError;
      if (err !== undefined && err !== null && err !== '') return String(err && err.stack ? err.stack : err).slice(0, 800);
    } catch { /* ignore */ }
    return null;
  };
  try {
    const installErr = readErr();
    if (installErr) out.installError = installErr;
    const readbackHook = g.__auditOptinReadback;
    if (typeof readbackHook === 'function') {
      out.source = 'readback-hook';
      const raw = readbackHook();
      if (raw && typeof raw === 'object') {
        if (raw.installError !== undefined && raw.installError !== null && raw.installError !== '') {
          out.installError = String(raw.installError).slice(0, 800);
        }
        if (raw.tierCounts !== undefined) out.tierCounts = raw.tierCounts;
        if (raw.fallbackEventsByReason !== undefined) out.fallbackEventsByReason = raw.fallbackEventsByReason;
        if (raw.stats !== undefined) out.stats = raw.stats;
        if (raw.installed !== undefined) out.installed = raw.installed === true;
        else out.installed = out.installError === null;
      }
    } else {
      const mgr = g.__auditOptInManager || g.__auditOptinManager;
      const coord = g.__auditCircuitCoordinator || g.__auditUnifiedCircuitCoordinator;
      if (mgr && typeof mgr.getStats === 'function') {
        const st = mgr.getStats();
        out.source = 'manager-getStats';
        if (st && typeof st === 'object') {
          if (st.tierCounts !== undefined) out.tierCounts = st.tierCounts;
          if (st.fallbackEventsByReason !== undefined) out.fallbackEventsByReason = st.fallbackEventsByReason;
          out.stats = st;
          if (out.installError === null) out.installed = true;
        }
      }
      if (coord) {
        // Real UnifiedCircuitCoordinator shape: snapshot() (and the direct
        // fallbackEventsByReason map); legacy getStats() stays supported.
        let cs = null;
        if (typeof coord.snapshot === 'function') cs = coord.snapshot();
        else if (typeof coord.getStats === 'function') cs = coord.getStats();
        if (cs && typeof cs === 'object') {
          if (!out.source) out.source = 'circuit-coordinator';
          if (cs.fallbackEventsByReason !== undefined) out.fallbackEventsByReason = cs.fallbackEventsByReason;
          if (out.tierCounts === null && cs.metrics && cs.metrics.tierCounts) out.tierCounts = cs.metrics.tierCounts;
          if (out.installError === null && out.source !== 'manager-getStats') out.installed = true;
        } else if (coord.fallbackEventsByReason && typeof coord.fallbackEventsByReason === 'object') {
          if (out.fallbackEventsByReason === null) out.fallbackEventsByReason = Object.assign({}, coord.fallbackEventsByReason);
        }
      }
      if (out.installError !== null) out.installed = false;
    }
  } catch (err) {
    out.installError = String(err && err.stack ? err.stack : err).slice(0, 800);
    out.installed = false;
  }
  return out;
}

function normalizeCountMap(value) {
  if (!isObjectRecord(value)) return { ok: false, problems: ['not-object'], value: null };
  let keys;
  try { keys = Object.keys(value); } catch { return { ok: false, problems: ['keys-unreadable'], value: null }; }
  if (keys.length === 0) return { ok: false, problems: ['empty'], value: null };
  const out = {};
  const problems = [];
  for (const key of keys.slice().sort()) {
    if (key.length === 0 || key === '__proto__' || key === 'constructor' || key === 'prototype') {
      problems.push(`bad-key:${key.slice(0, 40)}`);
      continue;
    }
    const raw = safeGet(value, key);
    if (raw === READ_FAILED) { problems.push(`${key}:getter-threw`); continue; }
    if (typeof raw !== 'number' || !Number.isFinite(raw) || !Number.isInteger(raw) || raw < 0) {
      problems.push(`${key}:invalid-count`);
      continue;
    }
    Object.defineProperty(out, key, { value: raw === 0 ? 0 : raw, enumerable: true, writable: true, configurable: true });
  }
  return { ok: problems.length === 0, problems, value: problems.length === 0 ? out : null };
}

// Pure install verdict, mirroring the former tools/m2/bridge-verdict.mjs semantics
//   - native arms                     -> not-applicable, ok=true
//   - opt-in + install error          -> install-error,  ok=false
//   - opt-in + missing/false install  -> missing-stats,  ok=false
//   - opt-in + bad tier/fallback map  -> invalid-stats,  ok=false
//   - opt-in + valid readback         -> installed,      ok=true
// Returned objects are fresh copies (sorted keys); input is never mutated.
export function optinArmVerdict(arm, readback) {
  const canonical = canonicalArmName(arm);
  if (!canonical) {
    return deepFreeze({
      arm: null,
      installStatus: 'unknown-arm',
      ok: false,
      installError: `unknown arm: ${safeShow(arm)}`,
      tierCounts: null,
      fallbackEventsByReason: null,
      stats: null,
      problems: ['unknown-arm'],
    });
  }
  if (canonical === ARM_NATIVE || canonical === ARM_NATIVE_AGAIN) {
    return deepFreeze({
      arm: canonical,
      installStatus: 'not-applicable',
      ok: true,
      installError: null,
      tierCounts: null,
      fallbackEventsByReason: null,
      stats: null,
      problems: [],
    });
  }
  if (!isObjectRecord(readback)) {
    return deepFreeze({
      arm: canonical,
      installStatus: 'missing-stats',
      ok: false,
      installError: null,
      tierCounts: null,
      fallbackEventsByReason: null,
      stats: null,
      problems: ['readback-missing'],
    });
  }
  const errField = readField(readback, ['installError', 'error', 'install_error']);
  if (errField.failed) {
    return deepFreeze({
      arm: canonical, installStatus: 'install-error', ok: false, installError: 'installError unreadable',
      tierCounts: null, fallbackEventsByReason: null, stats: null, problems: ['install-error-unreadable'],
    });
  }
  if (errField.present && typeof errField.value === 'string' && errField.value.trim() !== '') {
    return deepFreeze({
      arm: canonical, installStatus: 'install-error', ok: false, installError: errField.value.slice(0, 800),
      tierCounts: null, fallbackEventsByReason: null, stats: null, problems: ['install-error'],
    });
  }
  if (errField.present && errField.value !== null && errField.value !== undefined && typeof errField.value !== 'string') {
    return deepFreeze({
      arm: canonical, installStatus: 'install-error', ok: false, installError: 'installError invalid type',
      tierCounts: null, fallbackEventsByReason: null, stats: null, problems: ['install-error-invalid'],
    });
  }
  const installedField = readField(readback, ['installed']);
  if (installedField.failed || !installedField.present || installedField.value !== true) {
    const problem = installedField.failed
      ? 'installed-getter-threw'
      : (!installedField.present ? 'installed-missing' : 'installed-false');
    return deepFreeze({
      arm: canonical, installStatus: 'missing-stats', ok: false, installError: null,
      tierCounts: null, fallbackEventsByReason: null, stats: null, problems: [problem],
    });
  }
  const problems = [];
  const tierField = readField(readback, ['tierCounts', 'tier_counts']);
  let tier = { ok: false, problems: ['missing'], value: null };
  if (tierField.failed) tier = { ok: false, problems: ['getter-threw'], value: null };
  else if (tierField.present) tier = normalizeCountMap(tierField.value);
  if (!tier.ok) problems.push(`tierCounts:${tier.problems.join('+')}`);
  const fallbackField = readField(readback, ['fallbackEventsByReason', 'fallback_events_by_reason']);
  let fallback = { ok: false, problems: ['missing'], value: null };
  if (fallbackField.failed) fallback = { ok: false, problems: ['getter-threw'], value: null };
  else if (fallbackField.present) fallback = normalizeCountMap(fallbackField.value);
  if (!fallback.ok) problems.push(`fallbackEventsByReason:${fallback.problems.join('+')}`);
  if (problems.length) {
    return deepFreeze({
      arm: canonical,
      installStatus: 'invalid-stats',
      ok: false,
      installError: null,
      tierCounts: tier.ok ? tier.value : null,
      fallbackEventsByReason: fallback.ok ? fallback.value : null,
      stats: null,
      problems,
    });
  }
  const statsField = readField(readback, ['stats']);
  let stats = null;
  if (statsField.present && !statsField.failed) {
    const copied = snapshotData(statsField.value);
    stats = copied === undefined ? null : copied;
  }
  return deepFreeze({
    arm: canonical,
    installStatus: 'installed',
    ok: true,
    installError: null,
    tierCounts: tier.value,
    fallbackEventsByReason: fallback.value,
    stats,
    problems: [],
  });
}

// ---------------------------------------------------------------------------
// M371: M2 page-error five-channel collector wiring (fail-closed; mirrors
// M361 remote-worker semantics). Every local dual-run arm attaches the M356
// collector right after newPage (before any addInitScript), collects + detaches
// it BEFORE context.close(), spreads ONLY measured `traceChannels` into the
// arm trace, and records `pageErrorCollector` metadata. Unmeasured channels
// stay absent from the trace (never a fabricated 0), and the legacy trace
// fields keep their existing names/semantics.
// ---------------------------------------------------------------------------

export const M2_OPTIN_PAGEERROR_CHANNELS = Object.freeze([
  'pageErrors',
  'http404s',
  'unhandledRejections',
  'whiteScreens',
  'crashes',
]);

const MAX_COLLECTOR_EVENT_COUNT = 10000;
const MAX_COLLECTOR_ERROR_LENGTH = 300;
const MAX_COLLECTOR_ERRORS = 20;
const MAX_COLLECTOR_URL_LENGTH = 4096;

function isArraySafeCollector(value) {
  try {
    return Array.isArray(value);
  } catch {
    return false;
  }
}

function readCollectorOwn(obj, key) {
  if (obj === null || (typeof obj !== 'object' && typeof obj !== 'function')) {
    return { ok: true, present: false, value: undefined };
  }
  let has;
  try {
    has = Object.prototype.hasOwnProperty.call(obj, key);
  } catch {
    return { ok: false, present: false, value: undefined };
  }
  if (!has) return { ok: true, present: false, value: undefined };
  let value;
  try {
    value = obj[key];
  } catch {
    return { ok: false, present: true, value: undefined };
  }
  return { ok: true, present: true, value };
}

function readCollectorMember(collector, key) {
  try {
    return collector ? collector[key] : undefined;
  } catch {
    return undefined;
  }
}

function collectorErrCode(err, fallback) {
  try {
    return err && typeof err === 'object' && typeof err.code === 'string' && err.code
      ? clipMessage(err.code, 80)
      : fallback;
  } catch {
    return fallback;
  }
}

function collectorErrMessage(err) {
  return clipMessage(err, MAX_COLLECTOR_ERROR_LENGTH);
}

function safeLabel(value, fallback) {
  try {
    if (value === undefined || value === null) return fallback;
    const text = String(value);
    return text ? text : fallback;
  } catch {
    return fallback;
  }
}

function collectorErrorRecord(stage, code, message) {
  return {
    stage: safeLabel(stage, 'collector'),
    code: safeLabel(code, 'unknown'),
    message: clipMessage(message === undefined || message === null ? '' : message, MAX_COLLECTOR_ERROR_LENGTH),
  };
}

export function buildOptinUnavailableCollectorOutcome(status, error = null, pageErrorsSource = 'legacy') {
  const safeStatus = typeof status === 'string' && status ? status : 'not-attached';
  let errorRecord = null;
  if (error) {
    const stageField = readCollectorOwn(error, 'stage');
    const codeField = readCollectorOwn(error, 'code');
    const messageField = readCollectorOwn(error, 'message');
    errorRecord = collectorErrorRecord(
      stageField.ok && stageField.present ? stageField.value : 'collector',
      codeField.ok && codeField.present ? codeField.value : safeStatus,
      messageField.ok && messageField.present ? messageField.value : safeStatus,
    );
  }
  const outcome = {
    status: safeStatus,
    schemaVersion: null,
    traceChannels: {},
    measuredChannels: [],
    unmeasuredChannels: [...M2_OPTIN_PAGEERROR_CHANNELS],
    unmeasuredReasons: {},
    errors: errorRecord ? [errorRecord] : [],
    pageErrorsSource: pageErrorsSource === undefined ? 'legacy' : pageErrorsSource,
  };
  for (const name of M2_OPTIN_PAGEERROR_CHANNELS) outcome.unmeasuredReasons[name] = safeStatus;
  return outcome;
}

function sanitizeCollectorChannel(name, value) {
  if (!isArraySafeCollector(value)) {
    return { ok: false, message: `${name} 通道必须为数组` };
  }
  let len;
  try {
    len = value.length;
  } catch {
    return { ok: false, message: `${name} 通道 length 无法读取` };
  }
  if (!Number.isSafeInteger(len) || len < 0 || len > MAX_COLLECTOR_EVENT_COUNT) {
    return { ok: false, message: `${name} 通道长度非法` };
  }
  const events = [];
  for (let i = 0; i < len; i += 1) {
    let item;
    try {
      item = value[i];
    } catch {
      return { ok: false, message: `${name}[${i}] 无法读取` };
    }
    if (name === 'http404s') {
      if (typeof item !== 'string' || item.trim().length === 0) {
        return { ok: false, message: `${name}[${i}] 必须为非空 URL 字符串` };
      }
      events.push(item.length > MAX_COLLECTOR_URL_LENGTH ? item.slice(0, MAX_COLLECTOR_URL_LENGTH) : item);
      continue;
    }
    if (typeof item === 'string') {
      if (item.trim().length === 0) {
        return { ok: false, message: `${name}[${i}] 不能为空字符串` };
      }
      events.push(item);
      continue;
    }
    if (isObjectRecord(item)) {
      let keys;
      try {
        keys = Object.keys(item);
      } catch {
        return { ok: false, message: `${name}[${i}] 属性枚举失败` };
      }
      if (keys.length === 0) {
        return { ok: false, message: `${name}[${i}] 不能为空事件对象` };
      }
      const copied = snapshotData(item);
      if (!isObjectRecord(copied) || Object.keys(copied).length === 0) {
        return { ok: false, message: `${name}[${i}] 事件对象无法复制` };
      }
      events.push(copied);
      continue;
    }
    return { ok: false, message: `${name}[${i}] 必须为非空字符串或非空事件对象` };
  }
  return { ok: true, events };
}

/**
 * Extract the five M349 raw-trace channels from a collector snapshot (pure,
 * fail-closed). Only channels that the snapshot marks measured=true AND whose
 * traceChannels entry passes shape validation are emitted; everything else is
 * reported in unmeasuredChannels/unmeasuredReasons. Never mutates the snapshot.
 */
export function extractOptinArmPageErrorChannels(snapshot) {
  const outcome = {
    status: 'collected',
    schemaVersion: null,
    traceChannels: {},
    measuredChannels: [],
    unmeasuredChannels: [],
    unmeasuredReasons: {},
    errors: [],
    pageErrorsSource: 'legacy',
  };
  const markAllUnmeasured = (reason, error) => {
    if (error) outcome.errors.push(error);
    for (const name of M2_OPTIN_PAGEERROR_CHANNELS) {
      outcome.unmeasuredChannels.push(name);
      outcome.unmeasuredReasons[name] = reason;
    }
    return outcome;
  };
  if (!isObjectRecord(snapshot)) {
    outcome.status = 'snapshot-invalid';
    return markAllUnmeasured('invalid-snapshot', collectorErrorRecord('snapshot', 'invalid-snapshot', 'collector snapshot 必须为纯对象'));
  }
  const schemaField = readCollectorOwn(snapshot, 'schemaVersion');
  if (schemaField.ok && schemaField.present && typeof schemaField.value === 'string' && schemaField.value) {
    outcome.schemaVersion = clipMessage(schemaField.value, 120);
  }
  const traceField = readCollectorOwn(snapshot, 'traceChannels');
  if (!traceField.ok || !traceField.present || !isObjectRecord(traceField.value)) {
    outcome.status = 'snapshot-invalid';
    return markAllUnmeasured('invalid-snapshot', collectorErrorRecord('snapshot', 'invalid-snapshot', 'snapshot.traceChannels 必须为纯对象'));
  }
  const traceChannels = traceField.value;
  const measuredField = readCollectorOwn(snapshot, 'measured');
  if (!measuredField.ok || !measuredField.present || !isObjectRecord(measuredField.value)) {
    outcome.status = 'snapshot-invalid';
    return markAllUnmeasured('invalid-snapshot', collectorErrorRecord('snapshot', 'invalid-snapshot', 'snapshot.measured 必须为纯对象'));
  }
  const measuredMap = measuredField.value;
  const reasonsField = readCollectorOwn(snapshot, 'unmeasuredReasons');
  const reasonsMap = reasonsField.ok && reasonsField.present && isObjectRecord(reasonsField.value)
    ? reasonsField.value
    : null;
  for (const name of M2_OPTIN_PAGEERROR_CHANNELS) {
    const rawField = readCollectorOwn(traceChannels, name);
    const hasRaw = rawField.ok && rawField.present;
    const measuredEntry = readCollectorOwn(measuredMap, name);
    const declaredMeasured = measuredEntry.ok && measuredEntry.present && measuredEntry.value === true;
    if (!hasRaw || !declaredMeasured) {
      let reason = null;
      if (reasonsMap) {
        const reasonEntry = readCollectorOwn(reasonsMap, name);
        if (reasonEntry.ok && typeof reasonEntry.value === 'string' && reasonEntry.value) {
          reason = clipMessage(reasonEntry.value, 120);
        }
      }
      outcome.unmeasuredChannels.push(name);
      outcome.unmeasuredReasons[name] = reason || 'unmeasured';
      if (hasRaw && !declaredMeasured) {
        outcome.errors.push(collectorErrorRecord('snapshot', 'channel-marked-unmeasured', `${name} 出现在 traceChannels 但 measured 未声明为 true，按未测处理`));
      }
      continue;
    }
    const sanitized = sanitizeCollectorChannel(name, rawField.value);
    if (!sanitized.ok) {
      outcome.unmeasuredChannels.push(name);
      outcome.unmeasuredReasons[name] = 'invalid-channel';
      outcome.errors.push(collectorErrorRecord('snapshot', 'invalid-channel', sanitized.message));
      continue;
    }
    outcome.traceChannels[name] = sanitized.events;
    outcome.measuredChannels.push(name);
  }
  outcome.pageErrorsSource = outcome.measuredChannels.includes('pageErrors') ? 'collector' : 'legacy';
  return outcome;
}

export function buildOptinPageErrorCollectorMetadata(outcome) {
  const source = outcome && typeof outcome === 'object'
    ? outcome
    : buildOptinUnavailableCollectorOutcome('not-attached', null, 'legacy');
  const statusField = readCollectorOwn(source, 'status');
  const schemaField = readCollectorOwn(source, 'schemaVersion');
  const measuredField = readCollectorOwn(source, 'measuredChannels');
  const unmeasuredField = readCollectorOwn(source, 'unmeasuredChannels');
  const reasonsField = readCollectorOwn(source, 'unmeasuredReasons');
  const errorsField = readCollectorOwn(source, 'errors');
  const sourceField = readCollectorOwn(source, 'pageErrorsSource');
  const reasons = {};
  if (reasonsField.ok && reasonsField.present && isObjectRecord(reasonsField.value)) {
    let keys = [];
    try { keys = Object.keys(reasonsField.value); } catch { keys = []; }
    for (const key of keys) {
      const entry = readCollectorOwn(reasonsField.value, key);
      if (entry.ok && entry.present) reasons[key] = entry.value;
    }
  }
  const errors = [];
  if (errorsField.ok && errorsField.present && isArraySafeCollector(errorsField.value)) {
    let len = 0;
    try { len = errorsField.value.length; } catch { len = 0; }
    for (let i = 0; i < len; i += 1) {
      let item;
      try { item = errorsField.value[i]; } catch { item = null; }
      const stageField = readCollectorOwn(item, 'stage');
      const codeField = readCollectorOwn(item, 'code');
      const messageField = readCollectorOwn(item, 'message');
      errors.push(collectorErrorRecord(
        stageField.ok && stageField.present ? stageField.value : 'collector',
        codeField.ok && codeField.present ? codeField.value : 'unknown',
        messageField.ok && messageField.present ? messageField.value : '',
      ));
    }
  }
  const pageErrorsSource = sourceField.ok && sourceField.present && sourceField.value !== null && sourceField.value !== undefined
    ? sourceField.value
    : null;
  return {
    status: statusField.ok && statusField.present && typeof statusField.value === 'string' && statusField.value
      ? statusField.value
      : 'not-attached',
    schemaVersion: schemaField.ok && schemaField.present && typeof schemaField.value === 'string' && schemaField.value
      ? schemaField.value
      : null,
    measuredChannels: measuredField.ok && measuredField.present && isArraySafeCollector(measuredField.value)
      ? measuredField.value.slice()
      : [],
    unmeasuredChannels: unmeasuredField.ok && unmeasuredField.present && isArraySafeCollector(unmeasuredField.value)
      ? unmeasuredField.value.slice()
      : [],
    unmeasuredReasons: reasons,
    errors,
    pageErrorsSource,
  };
}

/**
 * Attach the M356 collector to a freshly opened arm page. Never throws: any
 * attach failure returns `{ collector: null, error }` so the arm trace keeps
 * only legacy fields plus pageErrorCollector metadata (all channels unmeasured).
 */
export async function attachOptinArmPageErrorCollector(page, context, deps = undefined) {
  const options = isObjectRecord(deps) ? deps : {};
  const injectedAttach = readCollectorOwn(options, 'attach');
  const attachFn = injectedAttach.ok && typeof injectedAttach.value === 'function'
    ? injectedAttach.value
    : attachPageErrorCollector;
  let collector = null;
  try {
    collector = await attachFn(page, { context });
  } catch (err) {
    return {
      collector: null,
      error: collectorErrorRecord('attach', collectorErrCode(err, 'attach-failed'), collectorErrMessage(err)),
    };
  }
  const collectFn = readCollectorMember(collector, 'collect');
  const detachFn = readCollectorMember(collector, 'detach');
  const snapshotFn = readCollectorMember(collector, 'snapshot');
  if (typeof collectFn !== 'function' || typeof detachFn !== 'function' || typeof snapshotFn !== 'function') {
    try {
      if (typeof detachFn === 'function') collector.detach();
    } catch { /* best-effort cleanup of a malformed collector */ }
    return {
      collector: null,
      error: collectorErrorRecord('attach', 'attach-failed', 'collector API 缺少 collect/detach/snapshot'),
    };
  }
  return { collector, error: null };
}

/**
 * Collect + detach one arm's collector (always in that order). collect()
 * refreshes unhandled rejections and runs the white-screen probe. On any
 * failure the affected channels are omitted (fail-closed), detach still runs,
 * and the reason is recorded in errors.
 */
export async function finalizeOptinArmPageErrorCollector(collector) {
  const collectFn = readCollectorMember(collector, 'collect');
  const detachFn = readCollectorMember(collector, 'detach');
  const snapshotFn = readCollectorMember(collector, 'snapshot');
  if (typeof collectFn !== 'function' || typeof detachFn !== 'function' || typeof snapshotFn !== 'function') {
    try {
      if (typeof detachFn === 'function') detachFn.call(collector);
    } catch { /* best effort */ }
    return buildOptinUnavailableCollectorOutcome('not-attached', null, 'legacy');
  }
  const stageErrors = [];
  let snapshot = null;
  let status = 'collected';
  try {
    snapshot = await collectFn.call(collector);
  } catch (err) {
    status = 'collect-failed';
    stageErrors.push(collectorErrorRecord('collect', collectorErrCode(err, 'collect-failed'), collectorErrMessage(err)));
  }
  try {
    const detachResult = detachFn.call(collector);
    if (
      detachResult
      && typeof detachResult === 'object'
      && isArraySafeCollector(detachResult.cleanupErrors)
      && detachResult.cleanupErrors.length > 0
    ) {
      stageErrors.push(collectorErrorRecord('detach', 'cleanup-errors', `${detachResult.cleanupErrors.length} 个 listener 卸载失败`));
    }
  } catch (err) {
    stageErrors.push(collectorErrorRecord('detach', collectorErrCode(err, 'detach-failed'), collectorErrMessage(err)));
  }
  if (status === 'collected' && snapshot === null) {
    status = 'collect-failed';
    stageErrors.push(collectorErrorRecord('collect', 'collect-failed', 'collector.collect() 未返回 snapshot'));
  }
  let outcome;
  if (status !== 'collected') {
    outcome = buildOptinUnavailableCollectorOutcome(status, null, 'legacy');
  } else {
    outcome = extractOptinArmPageErrorChannels(snapshot);
    if (outcome.status === 'collected' && outcome.errors.length > 0) outcome.status = 'snapshot-invalid';
  }
  const errors = [...stageErrors, ...outcome.errors].slice(0, MAX_COLLECTOR_ERRORS);
  return {
    status: outcome.status,
    schemaVersion: outcome.schemaVersion,
    traceChannels: outcome.traceChannels,
    measuredChannels: outcome.measuredChannels,
    unmeasuredChannels: outcome.unmeasuredChannels,
    unmeasuredReasons: outcome.unmeasuredReasons,
    errors,
    pageErrorsSource: outcome.pageErrorsSource,
  };
}

// ---------------------------------------------------------------------------
// Shared trajectory arm driver (Playwright-shaped, injectable)
// ---------------------------------------------------------------------------

function clampTimeout(raw, fallback) {
  const n = Number(raw);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(1000, Math.min(120000, Math.floor(n)));
}

async function withStepTimeout(promise, ms, label) {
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

// Exported so the Playwright evaluate call is a named function (fake drivers
// can dispatch by fn.name in pure-Node tests; real Playwright serializes it).
export function evaluateSnapshotInPage(spec) {
  if (typeof globalThis.__m2SnapshotFn !== 'function') throw new Error('snapshot function not installed');
  return globalThis.__m2SnapshotFn(spec);
}

// Same action semantics as tools/m2/remote-worker.mjs (M265+M281+M310).
export async function executeStepAction(page, step, timeoutMs = 20000) {
  const action = ownProp(step, 'action');
  if (action === 'waitMs') {
    await page.waitForTimeout(Math.min(5000, Number(ownProp(step, 'ms')) || 0));
    return;
  }
  if (action === 'click') {
    await page.locator(ownProp(step, 'selector')).first().click({ timeout: timeoutMs, force: ownProp(step, 'force') === true });
    const waitFor = ownProp(step, 'waitFor');
    if (typeof waitFor === 'string' && waitFor) {
      await page.waitForSelector(waitFor, { state: 'attached', timeout: timeoutMs });
    }
    return;
  }
  if (action === 'hover') {
    await page.locator(ownProp(step, 'selector')).first().hover({ timeout: timeoutMs });
    return;
  }
  if (action === 'pressKey') {
    await withStepTimeout(page.keyboard.press(ownProp(step, 'key')), timeoutMs, 'pressKey');
    return;
  }
  if (action === 'mouseMove') {
    await page.mouse.move(Number(ownProp(step, 'x')) || 0, Number(ownProp(step, 'y')) || 0);
    return;
  }
  if (action === 'waitFor') {
    await page.waitForSelector(ownProp(step, 'expect'), { state: 'visible', timeout: timeoutMs });
    return;
  }
  throw new Error(`unknown action ${String(action)}`);
}

// Drive ONE arm of the dual-run with the SAME code path for native and opt-in.
// The ONLY per-arm difference is `profile.injectOptInBundle` (the audit bundle
// init script registered BEFORE the event tap so both arms start the tap at
// the same observable point). Both arms get: one fresh context, one page,
// seeded Math.random (when payload.seed is set), the event tap, the snapshot
// fn, the identical step sequence, settle/seek waits, and both end-of-arm
// readbacks (event tap + opt-in readback) so driver work stays symmetric.
export async function runTrajectoryArm(options = {}) {
  const opts = isObjectRecord(options) ? options : {};
  const profile = armProfile(ownProp(opts, 'arm'));
  const game = ownProp(opts, 'game');
  const browser = ownProp(opts, 'browser');
  const payload = isObjectRecord(ownProp(opts, 'payload')) ? opts.payload : {};
  const log = typeof ownProp(opts, 'log') === 'function' ? opts.log : () => {};
  if (!game || typeof game !== 'object' || typeof game.id !== 'string' || !game.id) {
    throw new TypeError('runTrajectoryArm: game.id is required');
  }
  if (!Array.isArray(game.steps)) throw new TypeError('runTrajectoryArm: game.steps must be an array');
  if (!browser || typeof browser.newContext !== 'function') {
    throw new TypeError('runTrajectoryArm: browser.newContext is required (inject a Playwright-shaped or fake driver)');
  }
  const arm = profile.arm;
  log(`arm start game=${game.id} arm=${arm} steps=${game.steps.length}`);
  const viewportRaw = isObjectRecord(ownProp(payload, 'viewport')) ? ownProp(payload, 'viewport') : M2_VIEWPORT;
  const viewport = {
    width: Number(ownProp(viewportRaw, 'width')) || M2_VIEWPORT.width,
    height: Number(ownProp(viewportRaw, 'height')) || M2_VIEWPORT.height,
    deviceScaleFactor: Number(ownProp(viewportRaw, 'deviceScaleFactor')) || 1,
  };
  const context = await browser.newContext({ viewport: { width: viewport.width, height: viewport.height }, deviceScaleFactor: viewport.deviceScaleFactor });
  if (!context || typeof context.newPage !== 'function') throw new TypeError('runTrajectoryArm: newContext() returned no newPage()');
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
  try {
    page = await context.newPage();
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
    // M371: attach the five-channel collector right after newPage and BEFORE
    // any addInitScript so its unhandledrejection init script and page/context
    // listeners cover the whole arm. Attach failures are fail-closed (collector
    // stays null, all five channels unmeasured, never a fabricated zero).
    const attachedCollector = await attachOptinArmPageErrorCollector(page, context);
    collector = attachedCollector.collector;
    if (attachedCollector.error) {
      collectorOutcome = buildOptinUnavailableCollectorOutcome('attach-failed', attachedCollector.error, 'legacy');
      log(`collector attach FAIL game=${game.id} arm=${arm} stage=${attachedCollector.error.stage} code=${attachedCollector.error.code} msg=${clipMessage(attachedCollector.error.message, 160)}`);
    }
    if (payload.seed !== undefined && payload.seed !== null) {
      await page.addInitScript(randomSeedInitScriptSource(payload.seed));
    }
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
      throw new Error('runTrajectoryArm: payload.snapshotScript is required');
    }
    await page.addInitScript(`globalThis.__m2SnapshotFn = ${snapshotScript};`);
    const serverUrl = ownProp(payload, 'serverUrl');
    if (typeof serverUrl !== 'string' || !serverUrl) throw new Error('runTrajectoryArm: payload.serverUrl is required');
    const entry = typeof ownProp(game, 'entry') === 'string' && ownProp(game, 'entry') ? ownProp(game, 'entry') : 'index.html';
    const url = `${String(serverUrl).replace(/\/+$/, '')}/${game.id}/${entry}`;
    const timeoutMs = clampTimeout(ownProp(payload, 'stepTimeoutMs'), 20000);
    log(`goto ${url}`);
    await withStepTimeout(page.goto(url, { waitUntil: 'load', timeout: 90000 }), 95000, `goto(${game.id})`);
    log(`goto done game=${game.id} arm=${arm}`);
    await page.waitForTimeout(800);
    const readySelector = ownProp(game, 'readySelector');
    if (typeof readySelector === 'string' && readySelector) {
      try {
        await page.waitForSelector(readySelector, { state: 'visible', timeout: 30000 });
        log(`ready game=${game.id} arm=${arm} selector=${readySelector}`);
      } catch (err) {
        log(`ready WAIT FAIL game=${game.id} arm=${arm} selector=${readySelector}: ${clipMessage(err, 300)}`);
      }
    }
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
            log(`settle TIMEOUT ${rec.name} count=${rec.settleTimedOutCount} (internal deadline fallback; snapshotting anyway)`);
          }
        } catch (err) {
          rec.settleError = clipMessage(err, 200);
          log(`settle FAIL ${rec.name} (${rec.settleError.slice(0, 160)}); snapshotting anyway`);
        }
        await page.waitForTimeout(80);
      } catch (err) {
        rec.ok = false;
        rec.error = { message: clipMessage(err, 500) };
        log(`step FAIL ${rec.name}: ${rec.error.message.slice(0, 200)}`);
      }
      try {
        const seekResult = await withStepTimeout(page.evaluate(seekInfiniteInPage), 8000, `seek(${rec.name})`);
        if (seekResult && seekResult.pending) {
          rec.seekPending = seekResult.pending;
          log(`seek PENDING ${rec.name} pending=${seekResult.pending}/${seekResult.seeked} frames=${seekResult.frames} ready=${seekResult.ready}`);
        }
      } catch (err) {
        rec.seekError = clipMessage(err, 200);
        log(`seek FAIL ${rec.name} (${rec.seekError.slice(0, 160)}); snapshotting anyway`);
      }
      try {
        const snapshotSpec = {
          rootSelector: 'body',
          screenSelectors: Array.isArray(ownProp(game, 'screenSelectors')) ? game.screenSelectors : [],
          probeNames: Array.isArray(ownProp(game, 'probes')) ? game.probes : [],
          genericSelectors: Array.isArray(ownProp(game, 'genericSelectors')) ? game.genericSelectors : [],
        };
        rec.snapshot = await withStepTimeout(
          page.evaluate(evaluateSnapshotInPage, snapshotSpec),
          30000,
          `snapshot(${rec.name})`,
        );
      } catch (err) {
        rec.ok = false;
        rec.error = rec.error || { message: clipMessage(err, 500) };
        rec.snapshot = { error: clipMessage(err, 300) };
        log(`snapshot FAIL ${rec.name}: ${rec.snapshot.error.slice(0, 200)}`);
      } finally {
        try { await page.evaluate(resumeInfiniteInPage); } catch { /* ignore */ }
      }
      steps.push(rec);
    }
    currentStep = null;
    log(`arm done game=${game.id} arm=${arm} steps=${steps.length}`);
  } catch (err) {
    flowError = clipMessage(err && err.stack ? err.stack : err, 800);
  } finally {
    if (page) {
      try {
        eventTapRaw = await withStepTimeout(page.evaluate(readEventTapInPage), 15000, `readEventTap(${game.id}/${arm})`);
      } catch (err) {
        eventTapRaw = { installed: false, version: null, order: 0, dropped: 0, events: [], error: clipMessage(err, 400) };
      }
      try {
        optInRaw = await withStepTimeout(page.evaluate(readOptinReadbackInPage), 15000, `readOptIn(${game.id}/${arm})`);
      } catch (err) {
        optInRaw = { installed: false, installError: clipMessage(err, 400), tierCounts: null, fallbackEventsByReason: null, stats: null };
      }
      // M371: collect (refresh rejections + white probe) and detach BEFORE the
      // normal context.close(); a close while attached is recorded by the
      // collector as a crash event. Failures stay fail-closed: unmeasured
      // channels are omitted from the trace, never fabricated as zeros.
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
            collectorErrorRecord('collect', collectorErrCode(err, 'collect-failed'), collectorErrMessage(err)),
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
  };
  // M371: spread ONLY measured collector channels (unmeasured ones stay
  // absent so M349 reads measured=false; pageErrors overrides the legacy list
  // with the collector's bounded events when measured, same as M361).
  for (const name of M2_OPTIN_PAGEERROR_CHANNELS) {
    if (hasOwn(collectorResult.traceChannels, name)) {
      const copied = snapshotData(collectorResult.traceChannels[name]);
      if (copied !== undefined) trace[name] = copied;
    }
  }
  trace.pageErrorCollector = buildOptinPageErrorCollectorMetadata(collectorResult);
  return trace;
}

// ---------------------------------------------------------------------------
// P0 comparison & report section (aligned with tools/m2/compare.mjs)
// ---------------------------------------------------------------------------

function traceOptInVerdict(trace, armName) {
  if (!trace || typeof trace !== 'object') return optinArmVerdict(armName, null);
  const readback = ownProp(trace, 'optInReadback');
  if (readback !== undefined && readback !== READ_FAILED) {
    return optinArmVerdict(armName, readback);
  }
  const stored = ownProp(trace, 'optInInstall');
  if (stored !== undefined && stored !== READ_FAILED && isObjectRecord(stored)) {
    const status = ownProp(stored, 'installStatus');
    if (status === 'installed') {
      return optinArmVerdict(armName, {
        installed: true,
        installError: ownProp(stored, 'installError') ?? null,
        tierCounts: ownProp(stored, 'tierCounts'),
        fallbackEventsByReason: ownProp(stored, 'fallbackEventsByReason'),
        stats: ownProp(stored, 'stats'),
      });
    }
    const installError = ownProp(stored, 'installError');
    if (typeof installError === 'string' && installError) return optinArmVerdict(armName, { installed: false, installError });
    return optinArmVerdict(armName, { installed: false });
  }
  // Composite trace without an explicit readback: only accept valid
  // optInStats as installed, never a bare boolean.
  const stats = ownProp(trace, 'optInStats');
  if (isObjectRecord(stats)) {
    return optinArmVerdict(armName, {
      installed: true,
      tierCounts: ownProp(stats, 'tierCounts'),
      fallbackEventsByReason: ownProp(stats, 'fallbackEventsByReason'),
      stats: ownProp(stats, 'stats') ?? null,
    });
  }
  return optinArmVerdict(armName, null);
}

// firstStepDiff is reused from compare.mjs (its return shape names the
// compared arm's ok flag `otherOk`). Tag an arm-specific alias so the
// opt-in report reads honestly without changing the shared comparator.
function tagStepDiff(diff, aliasKey) {
  if (!diff) return null;
  return { ...diff, [aliasKey]: diff.otherOk };
}

function summarizeTrace(trace, liveProbeFields) {
  const normalized = normalizeTrace(trace, { liveProbeFields });
  return {
    gameId: normalized.gameId,
    arm: normalized.arm,
    steps: normalized.steps.length,
    failedSteps: normalized.steps.filter((s) => !s.ok).length,
    failedStepNames: failedStepNames(trace),
    pageErrors: pageErrorCount(trace),
    consoleErrors: consoleErrorCount(trace),
  };
}

function describeEventTap(tap) {
  const normalized = normalizeEventTapReadback(tap);
  return describeTapNormalized(normalized);
}

function traceStepsOf(trace) {
  if (!trace || typeof trace !== 'object' || Array.isArray(trace)) return [];
  const steps = ownProp(trace, 'steps');
  return Array.isArray(steps) ? steps : [];
}

// Reasons a single trace step makes an arm fail closed. Identical failure on
// every arm is still a failure: the P0 dual-run may never turn a trajectory
// that did not actually execute (selector dead, snapshot fn missing, settle or
// seek crashed) into a green comparison. `settleTimedOut` is deliberately NOT
// in this list: it is the documented internal settle-wait deadline fallback
// (recorded honestly, not an error); `settleError` IS an error.
function stepFailureReasons(step) {
  if (!step || typeof step !== 'object' || Array.isArray(step)) return ['step-not-object'];
  const reasons = [];
  if (ownProp(step, 'ok') === false) reasons.push('failed-step');
  const snap = ownProp(step, 'snapshot');
  if (snap === undefined || snap === null || typeof snap !== 'object' || Array.isArray(snap)) {
    reasons.push('snapshot-missing');
  } else {
    const snapErr = ownProp(snap, 'error');
    if (snapErr === READ_FAILED || (snapErr !== undefined && snapErr !== null && snapErr !== '')) reasons.push('snapshot-error');
  }
  const settleErr = ownProp(step, 'settleError');
  if (settleErr === READ_FAILED || (typeof settleErr === 'string' && settleErr.trim() !== '')) reasons.push('settle-error');
  const seekErr = ownProp(step, 'seekError');
  if (seekErr === READ_FAILED || (typeof seekErr === 'string' && seekErr.trim() !== '')) reasons.push('seek-error');
  return reasons;
}

function traceStepFailures(trace) {
  const out = {
    total: 0,
    firstReason: null,
    failedSteps: [],
    snapshotErrorSteps: [],
    snapshotMissingSteps: [],
    settleErrorSteps: [],
    seekErrorSteps: [],
  };
  if (!trace || typeof trace !== 'object' || Array.isArray(trace)) return out;
  const steps = traceStepsOf(trace);
  const extra = [];
  for (let i = 0; i < steps.length; i += 1) {
    const step = safeGet(steps, i);
    const nameRaw = ownProp(step, 'name');
    const name = typeof nameRaw === 'string' && nameRaw ? nameRaw : `#${i}`;
    const reasons = stepFailureReasons(step);
    if (reasons.length === 0) continue;
    out.total += reasons.length;
    for (const reason of reasons) {
      if (reason === 'failed-step') out.failedSteps.push(name);
      else if (reason === 'snapshot-error') out.snapshotErrorSteps.push(name);
      else if (reason === 'snapshot-missing') out.snapshotMissingSteps.push(name);
      else if (reason === 'settle-error') out.settleErrorSteps.push(name);
      else if (reason === 'seek-error') out.seekErrorSteps.push(name);
      else extra.push(`${name}:${reason}`);
    }
  }
  if (out.total > 0) {
    out.firstReason = out.failedSteps.length ? 'failed-step'
      : out.snapshotErrorSteps.length ? 'snapshot-error'
      : out.snapshotMissingSteps.length ? 'snapshot-missing'
      : out.settleErrorSteps.length ? 'settle-error'
      : out.seekErrorSteps.length ? 'seek-error'
      : 'step-not-object';
  }
  if (extra.length) out.otherReasons = extra;
  return out;
}

// ---------------------------------------------------------------------------
// Raw snapshot truncation measurement (snapshot.mjs bounds: maxChildren=24,
// maxDepth=7, maxTextLen=400; normalizeNode drops childCountTruncated, so we
// measure the raw traces directly for honest projection disclosure).
// ---------------------------------------------------------------------------

const SNAPSHOT_TEXT_CLIP_LIMIT = 400;

function scanSnapshotTruncation(node, acc, depth = 0) {
  if (!node || typeof node !== 'object' || depth > 256) return;
  if (Array.isArray(node)) {
    for (let i = 0; i < node.length; i += 1) scanSnapshotTruncation(safeGet(node, i), acc, depth + 1);
    return;
  }
  const truncatedCount = ownProp(node, 'childCountTruncated');
  if (truncatedCount === READ_FAILED || (typeof truncatedCount === 'number' && Number.isFinite(truncatedCount) && truncatedCount > 0)) {
    acc.childCountTruncated += 1;
    if (typeof truncatedCount === 'number' && truncatedCount > acc.maxTruncatedChildren) acc.maxTruncatedChildren = truncatedCount;
  }
  const nodeType = ownProp(node, 'node');
  if (nodeType === 'text') {
    const text = ownProp(node, 'text');
    if (typeof text === 'string' && text.length >= SNAPSHOT_TEXT_CLIP_LIMIT) acc.textAtLimit += 1;
  }
  const children = ownProp(node, 'children');
  if (Array.isArray(children)) {
    for (let i = 0; i < children.length; i += 1) scanSnapshotTruncation(safeGet(children, i), acc, depth + 1);
  } else if (nodeType === 'element') {
    const childCount = ownProp(node, 'childCount');
    if (childCount === READ_FAILED || (typeof childCount === 'number' && Number.isFinite(childCount) && childCount > 0)) acc.depthCut += 1;
  }
}

function traceSnapshotTruncation(trace) {
  const out = {
    measured: false,
    childCountTruncated: 0,
    depthCut: 0,
    textAtLimit: 0,
    maxTruncatedChildren: 0,
    truncated: false,
    steps: [],
  };
  if (!trace || typeof trace !== 'object' || Array.isArray(trace)) return out;
  out.measured = true;
  const steps = traceStepsOf(trace);
  for (let i = 0; i < steps.length; i += 1) {
    const step = safeGet(steps, i);
    const snap = ownProp(step, 'snapshot');
    if (!snap || typeof snap !== 'object' || Array.isArray(snap)) continue;
    const before = out.childCountTruncated + out.depthCut + out.textAtLimit;
    scanSnapshotTruncation(ownProp(snap, 'root'), out);
    if (out.childCountTruncated + out.depthCut + out.textAtLimit > before) {
      const nameRaw = ownProp(step, 'name');
      out.steps.push(typeof nameRaw === 'string' && nameRaw ? nameRaw : `#${i}`);
    }
  }
  out.truncated = out.childCountTruncated > 0 || out.depthCut > 0 || out.textAtLimit > 0;
  return out;
}

function truncationSummary(traces) {
  const arms = {};
  for (const [key, trace] of Object.entries(traces)) arms[key] = traceSnapshotTruncation(trace);
  return {
    arms,
    anyTruncated: Object.values(arms).some((a) => a.truncated === true),
    unmeasured: Object.values(arms).some((a) => a.measured !== true),
  };
}

function armIncompleteReason(trace) {
  if (!trace || typeof trace !== 'object' || Array.isArray(trace)) return 'missing-trace';
  const flow = ownProp(trace, 'flowError');
  if (flow === READ_FAILED) return 'flow-error';
  if (flow !== undefined && flow !== null && flow !== '') return 'flow-error';
  const steps = ownProp(trace, 'steps');
  if (!Array.isArray(steps) || steps.length === 0) return 'no-steps';
  if (ownProp(trace, 'completedArm') === false) return 'incomplete-arm';
  const failures = traceStepFailures(trace);
  if (failures.total > 0) return failures.firstReason;
  return null;
}

// ---------------------------------------------------------------------------
// onlyReference / onlyAdapted: measured snapshot node-set difference.
//
// Reference arm = `native` (the Oracle); adapted arms = `opt-in` and
// `opt-in-again`. Two agreement pairs are measured on every step:
// (native, opt-in) and (native, opt-in-again) — the same pairs as the
// `agreement` / `agreementAgain` snapshot comparison. Every snapshot root tree
// is normalized with the SAME caliber as compareTraces (structuralChildren
// whitespace filtering, run-id normalization, declared ignored DOM regions) and
// each normalized node becomes a key:
//     `${structuralPath}@${canonicalSignature}`
// where the signature is every own field of the normalized node except
// `children` (`rect` is excluded when ignoreRects=true so the account matches
// the relaxed compare caliber). onlyReference = |referenceKeys \ adaptedKeys|,
// onlyAdapted = |adaptedKeys \ referenceKeys| summed over all steps and games;
// each step takes the worst (max) of the two agreement pairs
// (native↔opt-in, native↔opt-in-again) so neither adapted pass masks the
// other and one divergent node is counted once. A node / text node /
// attribute that exists on only one side yields a positive count instead of a
// silent 0.
//
// Fail-closed: if ANY of the four arm traces is missing, incomplete
// (armIncompleteReason), has a different step count, or contains a malformed
// snapshot tree (non-object root, unknown node kind, non-array children,
// cycle, over-deep), the game is unmeasured and the section-level values stay
// null with onlyReferenceMeasured/onlyAdaptedMeasured=false. A fabricated or
// truncated trace can never masquerade as a measured 0.
// ---------------------------------------------------------------------------

const SNAPSHOT_NODE_KINDS = new Set(['element', 'text', 'comment', 'other']);
const SNAPSHOT_NODE_DIFF_MAX_DEPTH = 512;
const SNAPSHOT_NODE_DIFF_ARMS = Object.freeze(['native', 'nativeAgain', 'optIn', 'optInAgain']);

function canonicalSignatureValue(value) {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(canonicalSignatureValue);
  const out = {};
  for (const key of Object.keys(value).sort()) out[key] = canonicalSignatureValue(value[key]);
  return out;
}

function snapshotNodeSignature(node, includeRect) {
  const parts = [];
  for (const key of Object.keys(node).sort()) {
    if (key === 'children') continue;
    if (key === 'rect' && !includeRect) continue;
    parts.push(`${key}=${JSON.stringify(canonicalSignatureValue(node[key]))}`);
  }
  return parts.join('|');
}

// Validate the raw snapshot tree shape before normalization (normalizeNode
// silently tolerates non-array children): null when valid, else a short reason.
function rawSnapshotTreeProblem(root) {
  if (!root || typeof root !== 'object' || Array.isArray(root)) return 'root-not-object';
  const seen = new Set();
  const stack = [{ node: root, depth: 0 }];
  while (stack.length) {
    const { node, depth } = stack.pop();
    if (!node || typeof node !== 'object' || Array.isArray(node)) return 'node-not-object';
    if (seen.has(node)) return 'cycle';
    seen.add(node);
    if (depth > SNAPSHOT_NODE_DIFF_MAX_DEPTH) return 'too-deep';
    const kind = ownProp(node, 'node');
    if (kind === READ_FAILED || typeof kind !== 'string' || !SNAPSHOT_NODE_KINDS.has(kind)) {
      return 'invalid-node-kind';
    }
    const children = ownProp(node, 'children');
    if (children === READ_FAILED) return 'children-unreadable';
    if (children !== undefined) {
      if (!Array.isArray(children)) return 'children-not-array';
      let length;
      try { length = children.length; } catch { return 'children-length-unreadable'; }
      if (!Number.isInteger(length) || length < 0) return 'children-bad-length';
      for (let i = length - 1; i >= 0; i -= 1) {
        const child = safeGet(children, i);
        if (child === READ_FAILED || !child || typeof child !== 'object' || Array.isArray(child)) return 'child-not-object';
        stack.push({ node: child, depth: depth + 1 });
      }
    }
  }
  return null;
}

// Reject cyclic / over-deep raw snapshot trees before compareOptInGame runs
// recursive normalization: those inputs must fail closed, never throw
// RangeError. Returns `${arm}:malformed-tree:${problem}@step${i}` or null.
function fatalSnapshotTreeReason(armTraces) {
  for (const arm of SNAPSHOT_NODE_DIFF_ARMS) {
    const trace = ownProp(armTraces, arm);
    if (!trace || typeof trace !== 'object' || Array.isArray(trace)) continue;
    const steps = traceStepsOf(trace);
    for (let i = 0; i < steps.length; i += 1) {
      const step = safeGet(steps, i);
      const snapshot = ownProp(step, 'snapshot');
      if (snapshot === READ_FAILED || !snapshot || typeof snapshot !== 'object' || Array.isArray(snapshot)) continue;
      const root = ownProp(snapshot, 'root');
      if (root === READ_FAILED || !root || typeof root !== 'object' || Array.isArray(root)) continue;
      const problem = rawSnapshotTreeProblem(root);
      if (problem === 'cycle' || problem === 'too-deep') {
        return `${arm}:malformed-tree:${problem}@step${i}`;
      }
    }
  }
  return null;
}

function snapshotNodeKeySet(snapshot, opts) {
  if (!snapshot || typeof snapshot !== 'object' || Array.isArray(snapshot)) return { ok: false, reason: 'snapshot-not-object' };
  const root = ownProp(snapshot, 'root');
  if (root === READ_FAILED || !root || typeof root !== 'object' || Array.isArray(root)) {
    return { ok: false, reason: 'snapshot-root-missing' };
  }
  const problem = rawSnapshotTreeProblem(root);
  if (problem) return { ok: false, reason: `malformed-tree:${problem}` };
  const normalizedRoot = normalizeNode(root, { ignoredDomRegions: opts.ignoredDomRegions });
  if (!normalizedRoot || typeof normalizedRoot !== 'object' || Array.isArray(normalizedRoot)) {
    return { ok: false, reason: 'normalization-failed' };
  }
  const keys = new Set();
  const stack = [{ node: normalizedRoot, path: 'r', depth: 0 }];
  while (stack.length) {
    const { node, path, depth } = stack.pop();
    if (!node || typeof node !== 'object' || Array.isArray(node)) return { ok: false, reason: 'normalization-failed' };
    if (depth > SNAPSHOT_NODE_DIFF_MAX_DEPTH) return { ok: false, reason: 'too-deep' };
    keys.add(`${path}@${snapshotNodeSignature(node, opts.includeRect)}`);
    const children = node.children;
    if (Array.isArray(children)) {
      for (let i = children.length - 1; i >= 0; i -= 1) {
        stack.push({ node: children[i], path: `${path}.${i}`, depth: depth + 1 });
      }
    }
  }
  return { ok: true, keys };
}

function nodeKeySetDiff(referenceKeys, adaptedKeys) {
  let onlyReference = 0;
  let onlyAdapted = 0;
  for (const key of referenceKeys) if (!adaptedKeys.has(key)) onlyReference += 1;
  for (const key of adaptedKeys) if (!referenceKeys.has(key)) onlyAdapted += 1;
  return { onlyReference, onlyAdapted };
}

// Measure one game's onlyReference/onlyAdapted from its four ABBA traces.
// Never throws: any malformed shape fails closed (measured=false, null counts).
function measureSnapshotNodeDiff(armTraces, opts = {}) {
  const out = { measured: false, onlyReference: null, onlyAdapted: null, reason: null, divergedSteps: [] };
  try {
    const traces = {};
    for (const arm of SNAPSHOT_NODE_DIFF_ARMS) {
      const trace = ownProp(armTraces, arm);
      if (!trace || typeof trace !== 'object' || Array.isArray(trace)) {
        out.reason = `${arm}:missing-trace`;
        return out;
      }
      const incomplete = armIncompleteReason(trace);
      if (incomplete !== null) {
        out.reason = `${arm}:${incomplete}`;
        return out;
      }
      traces[arm] = trace;
    }
    const stepsByArm = {};
    for (const arm of SNAPSHOT_NODE_DIFF_ARMS) stepsByArm[arm] = traceStepsOf(traces[arm]);
    const stepCount = stepsByArm.native.length;
    for (const arm of SNAPSHOT_NODE_DIFF_ARMS) {
      if (stepsByArm[arm].length !== stepCount) {
        out.reason = `${arm}:step-count-mismatch(${stepsByArm[arm].length}!=${stepCount})`;
        return out;
      }
    }
    const normalizeOpts = {
      ignoredDomRegions: Array.isArray(opts.ignoredDomRegions) ? opts.ignoredDomRegions : [],
      includeRect: opts.includeRect !== false,
    };
    let onlyReference = 0;
    let onlyAdapted = 0;
    const divergedSteps = [];
    for (let i = 0; i < stepCount; i += 1) {
      const sets = {};
      for (const arm of SNAPSHOT_NODE_DIFF_ARMS) {
        const step = safeGet(stepsByArm[arm], i);
        const snapshot = ownProp(step, 'snapshot');
        if (snapshot === READ_FAILED || !snapshot || typeof snapshot !== 'object' || Array.isArray(snapshot)) {
          out.reason = `${arm}:snapshot-missing@step${i}`;
          return out;
        }
        const keySet = snapshotNodeKeySet(snapshot, normalizeOpts);
        if (!keySet.ok) {
          out.reason = `${arm}:${keySet.reason}@step${i}`;
          return out;
        }
        sets[arm] = keySet.keys;
      }
      const pair1 = nodeKeySetDiff(sets.native, sets.optIn);
      const pair2 = nodeKeySetDiff(sets.native, sets.optInAgain);
      // Worst of the two agreement pairs (native↔opt-in, native↔opt-in-again):
      // neither pass can mask a divergence seen by the other, and one missing /
      // extra node is still counted once (not doubled) when both adapted passes
      // diverge identically.
      const stepOnlyReference = Math.max(pair1.onlyReference, pair2.onlyReference);
      const stepOnlyAdapted = Math.max(pair1.onlyAdapted, pair2.onlyAdapted);
      onlyReference += stepOnlyReference;
      onlyAdapted += stepOnlyAdapted;
      if (stepOnlyReference > 0 || stepOnlyAdapted > 0) {
        const step = safeGet(stepsByArm.native, i);
        const nameRaw = ownProp(step, 'name');
        divergedSteps.push({
          index: i,
          name: typeof nameRaw === 'string' && nameRaw ? nameRaw : `#${i}`,
          onlyReference: stepOnlyReference,
          onlyAdapted: stepOnlyAdapted,
        });
      }
    }
    out.measured = true;
    out.onlyReference = onlyReference;
    out.onlyAdapted = onlyAdapted;
    out.divergedSteps = divergedSteps.slice(0, 16);
    return out;
  } catch (err) {
    return { measured: false, onlyReference: null, onlyAdapted: null, reason: `exception:${clipMessage(err, 160)}`, divergedSteps: [] };
  }
}

// ---------------------------------------------------------------------------
// Formal schema compliance for the M343 p0Projection.
//
// `formalSchemaCompliant` is never hardcoded: it is true only when this
// itemized gap list is empty. The checks mirror the M339 M2 formal schema
// (tools/m2/formal-gate-schema.mjs validateP0 / validatePageErrors) and the
// M354 consumer contract: p0.games must be M2 games including the preferred
// pair; p0.snapshot must be ignoreRects=false with measured onlyReference /
// onlyAdapted / compared / passed / truncated; p0.events compared / passed /
// truncated; pageErrors must cover all nine M2 games with measured=true, all
// five channels (pageErrors / nonFavicon404 / unhandledRejections /
// whiteScreens / crashes), all five totals and an empty missingGames list.
// ---------------------------------------------------------------------------

const OPTIN_P0_PAGE_ERROR_CHANNELS = Object.freeze([
  'pageErrors', 'nonFavicon404', 'unhandledRejections', 'whiteScreens', 'crashes',
]);

const OPTIN_P0_PAGE_ERROR_TOTAL_KEYS = Object.freeze([
  'pageErrorsTotal', 'nonFavicon404Total', 'unhandledRejectionsTotal', 'whiteScreenCount', 'crashCount',
]);

const M2_FORMAL_GAME_SET = new Set(M2_FORMAL_GAMES);

function isNonNegativeInt(value) {
  return typeof value === 'number' && Number.isFinite(value) && Number.isInteger(value) && value >= 0;
}

export function optinP0FormalSchemaGaps(projection) {
  const gaps = [];
  if (!projection || typeof projection !== 'object' || Array.isArray(projection)) {
    return ['p0Projection: missing or not an object'];
  }
  const gamesRaw = ownProp(projection, 'games');
  const games = [];
  let gamesValid = Array.isArray(gamesRaw);
  if (!gamesValid) {
    gaps.push('p0.games: missing or not an array');
  } else {
    const len = gamesRaw.length;
    for (let i = 0; i < len; i += 1) {
      const g = safeGet(gamesRaw, i);
      if (typeof g !== 'string' || !g) {
        gaps.push(`p0.games[${i}]: not a non-empty game id string`);
        gamesValid = false;
        continue;
      }
      games.push(g);
    }
    if (games.length === 0) {
      gaps.push('p0.games: empty array');
      gamesValid = false;
    }
  }
  if (gamesValid) {
    const seen = new Set();
    for (const gameId of games) {
      if (seen.has(gameId)) gaps.push(`p0.games: duplicate game ${JSON.stringify(gameId)}`);
      seen.add(gameId);
      if (!M2_FORMAL_GAME_SET.has(gameId)) gaps.push(`p0.games: unknown game ${JSON.stringify(gameId)} (not one of the 9 M2 formal games)`);
    }
    for (const required of M2_FORMAL_PREFERRED_GAMES) {
      if (!seen.has(required)) gaps.push(`p0.games: missing M2 preferred game ${JSON.stringify(required)}`);
    }
  }
  const snapshot = ownProp(projection, 'snapshot');
  if (!snapshot || typeof snapshot !== 'object' || Array.isArray(snapshot)) {
    gaps.push('p0.snapshot: missing or not an object');
  } else {
    if (ownProp(snapshot, 'ignoreRects') !== false) gaps.push('p0.snapshot.ignoreRects: must be false (formal M2 P0 zero-tolerance geometry)');
    const compared = ownProp(snapshot, 'compared');
    const passed = ownProp(snapshot, 'passed');
    const truncated = ownProp(snapshot, 'truncated');
    if (!isNonNegativeInt(compared) || compared === 0) gaps.push('p0.snapshot.compared: must be a positive integer');
    if (!isNonNegativeInt(passed)) gaps.push('p0.snapshot.passed: must be a non-negative integer');
    else if (isNonNegativeInt(compared) && passed > compared) gaps.push(`p0.snapshot.passed: ${passed} exceeds compared=${compared}`);
    if (!isNonNegativeInt(truncated)) gaps.push('p0.snapshot.truncated: must be a non-negative integer');
    for (const [key, measuredKey] of [['onlyReference', 'onlyReferenceMeasured'], ['onlyAdapted', 'onlyAdaptedMeasured']]) {
      const value = ownProp(snapshot, key);
      if (ownProp(snapshot, measuredKey) === false || !isNonNegativeInt(value)) {
        gaps.push(`p0.snapshot.${key}: unmeasured (must be a measured non-negative integer; null/false is not formal evidence)`);
      }
    }
  }
  const events = ownProp(projection, 'events');
  if (!events || typeof events !== 'object' || Array.isArray(events)) {
    gaps.push('p0.events: missing or not an object');
  } else {
    const compared = ownProp(events, 'compared');
    const passed = ownProp(events, 'passed');
    const truncated = ownProp(events, 'truncated');
    if (!isNonNegativeInt(compared) || compared === 0) gaps.push('p0.events.compared: must be a positive integer');
    if (!isNonNegativeInt(passed)) gaps.push('p0.events.passed: must be a non-negative integer');
    else if (isNonNegativeInt(compared) && passed > compared) gaps.push(`p0.events.passed: ${passed} exceeds compared=${compared}`);
    if (!isNonNegativeInt(truncated)) gaps.push('p0.events.truncated: must be a non-negative integer');
  }
  const pageErrors = ownProp(projection, 'pageErrors');
  if (!pageErrors || typeof pageErrors !== 'object' || Array.isArray(pageErrors)) {
    gaps.push('pageErrors: missing or not an object');
  } else {
    const perGame = ownProp(pageErrors, 'perGame');
    const covered = new Set();
    if (!Array.isArray(perGame)) {
      gaps.push('pageErrors.perGame: missing or not an array');
    } else {
      for (let i = 0; i < perGame.length; i += 1) {
        const entry = safeGet(perGame, i);
        if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
          gaps.push(`pageErrors.perGame[${i}]: not an object`);
          continue;
        }
        const gameId = ownProp(entry, 'gameId');
        if (typeof gameId !== 'string' || !gameId) {
          gaps.push(`pageErrors.perGame[${i}].gameId: missing or invalid`);
          continue;
        }
        if (covered.has(gameId)) gaps.push(`pageErrors.perGame.${gameId}: duplicate entry`);
        covered.add(gameId);
        if (!M2_FORMAL_GAME_SET.has(gameId)) gaps.push(`pageErrors.perGame.${gameId}: unknown game (not one of the 9 M2 formal games)`);
        if (ownProp(entry, 'measured') !== true) gaps.push(`pageErrors.perGame.${gameId}.measured: must be true (unknown is not green)`);
        for (const channel of OPTIN_P0_PAGE_ERROR_CHANNELS) {
          if (!isNonNegativeInt(ownProp(entry, channel))) {
            gaps.push(`pageErrors.perGame.${gameId}.${channel}: unmeasured (must be a measured non-negative integer)`);
          }
        }
      }
    }
    for (const gameId of M2_FORMAL_GAMES) {
      if (!covered.has(gameId)) gaps.push(`pageErrors.perGame.${gameId}: missing (formal pageErrors requires the 9-game sweep)`);
    }
    for (const totalKey of OPTIN_P0_PAGE_ERROR_TOTAL_KEYS) {
      if (!isNonNegativeInt(ownProp(pageErrors, totalKey))) {
        gaps.push(`pageErrors.${totalKey}: missing (must be a non-negative integer)`);
      }
    }
    const missingGames = ownProp(pageErrors, 'missingGames');
    if (!Array.isArray(missingGames)) gaps.push('pageErrors.missingGames: missing or not an array');
    else if (missingGames.length > 0) gaps.push(`pageErrors.missingGames: non-empty (${missingGames.map(String).join(', ')})`);
  }
  return gaps;
}

function projectionNoteText(formalSchemaCompliant, formalSchemaGaps) {
  const gapsText = formalSchemaCompliant
    ? '缺项为空'
    : `缺项 ${formalSchemaGaps.length} 项逐项列在 formalSchemaGaps（${formalSchemaGaps.slice(0, 6).join('；')}${formalSchemaGaps.length > 6 ? `；…其余 ${formalSchemaGaps.length - 6} 项见 formalSchemaGaps` : ''}）`;
  return `M343 P0 投影（formalSchemaCompliant=${formalSchemaCompliant}；${gapsText}）：p0.snapshot.onlyReference/onlyAdapted 按参考臂(native)与适配臂(opt-in/opt-in-again)每一步规范化快照节点集合差实测（节点 key=规范结构路径+规范化节点签名，签名不含 children 子树；ignoreRects=true 时签名不含 rect），每一步取两对比较 (native↔opt-in, native↔opt-in-again) 中较大的一对、再对全部步骤与全部游戏求和；任一条臂 trace 缺失/不完整/步骤失败/步数不一致/快照畸形时 fail-closed 为未测量（null + onlyReferenceMeasured/onlyAdaptedMeasured=false，不冒充 0）。p0.snapshot.truncated 从原始 trace 实测（childCountTruncated>maxChildren=24 / 深度截断 childCount>0 且无 children / 文本达到 400 上限），是有界快照的披露值，不单独作为本参考节 p0Pass 的否决项（正式 evaluator 的 truncated===0 条件须由正式 producer 重新实测）。p0.pageErrors 只测本次 games 的 pageerror 计数，nonFavicon404/unhandledRejections/whiteScreens/crashes 未测量（null），不是九款全量巡检；formalSchemaCompliant 仅在 formalSchemaGaps 为空时为 true。bundleInjection 非显式 injected 或存在重复 trace 键时 evidenceGateOk=false，snapshot.passed/events.passed 记 0。`;
}

function eventComparisonSummary(native, optIn) {
  const comparison = compareEventTaps(ownProp(native, 'eventTap'), ownProp(optIn, 'eventTap'));
  return {
    pass: comparison.pass,
    reason: comparison.reason,
    expected: comparison.expected,
    actual: comparison.actual,
    matchedCount: comparison.matchedCount,
    totalReference: comparison.totalReference,
    totalCandidate: comparison.totalCandidate,
    totalMismatches: comparison.totalMismatches,
    truncated: comparison.truncated === true,
    firstMismatch: comparison.mismatches && comparison.mismatches[0] ? comparison.mismatches[0] : null,
    mismatches: (comparison.mismatches || []).slice(0, 8),
  };
}

function missingGameResult({ gameId, regions, native, nativeAgain, optIn, optInAgain, liveProbeFields }) {
  const has = (t) => !!t && typeof t === 'object' && !Array.isArray(t);
  const countOrNull = (t) => (has(t) ? pageErrorCount(t) : null);
  const consoleOrNull = (t) => (has(t) ? consoleErrorCount(t) : null);
  const flowOf = (t) => {
    if (!has(t)) return null;
    const f = ownProp(t, 'flowError');
    return f ? String(f) : null;
  };
  const missingReasons = {
    native: armIncompleteReason(native),
    nativeAgain: armIncompleteReason(nativeAgain),
    optIn: armIncompleteReason(optIn),
    optInAgain: armIncompleteReason(optInAgain),
  };
  const missingArms = Object.keys(missingReasons).filter((k) => missingReasons[k] !== null);
  const verdictOptIn = optinArmVerdict(ARM_OPTIN, null);
  const verdictOptInAgain = optinArmVerdict(ARM_OPTIN_AGAIN, null);
  const summarize = (t) => (has(t) ? summarizeTrace(t, liveProbeFields) : { steps: 0 });
  return {
    gameId,
    nativeDeterministic: false,
    optInDeterministic: false,
    optInMatchesNative: false,
    optInMatchesNativeAgain: false,
    behaviorPass: false,
    pageErrorsZero: false,
    p0Pass: false,
    ignoredDomRegions: regions,
    error: `missing trace(s): native=${has(native)} nativeAgain=${has(nativeAgain)} optIn=${has(optIn)} optInAgain=${has(optInAgain)}`,
    missingArms,
    missingReasons,
    determinismDiffs: [],
    optInDeterminismDiffs: [],
    agreementDiffs: [],
    agreementAgainDiffs: [],
    snapshotDeterministic: false,
    snapshotMatchesNative: false,
    snapshotMatchesNativeAgain: false,
    flowDeterministic: false,
    optInFlowDeterministic: false,
    flowAgreeing: false,
    flowAgreeingAgain: false,
    firstDivergentStep: null,
    firstNativeDivergentStep: null,
    firstOptInAgainDivergentStep: null,
    summaries: { native: summarize(native), nativeAgain: summarize(nativeAgain), optIn: summarize(optIn), optInAgain: summarize(optInAgain) },
    failedSteps: {
      native: has(native) ? failedStepNames(native) : [],
      nativeAgain: has(nativeAgain) ? failedStepNames(nativeAgain) : [],
      optIn: has(optIn) ? failedStepNames(optIn) : [],
      optInAgain: has(optInAgain) ? failedStepNames(optInAgain) : [],
    },
    pageErrors: { native: countOrNull(native), nativeAgain: countOrNull(nativeAgain), optIn: countOrNull(optIn), optInAgain: countOrNull(optInAgain) },
    consoleErrors: { native: consoleOrNull(native), nativeAgain: consoleOrNull(nativeAgain), optIn: consoleOrNull(optIn), optInAgain: consoleOrNull(optInAgain) },
    flowErrors: { native: flowOf(native), nativeAgain: flowOf(nativeAgain), optIn: flowOf(optIn), optInAgain: flowOf(optInAgain) },
    stepFailures: {
      native: traceStepFailures(native),
      nativeAgain: traceStepFailures(nativeAgain),
      optIn: traceStepFailures(optIn),
      optInAgain: traceStepFailures(optInAgain),
    },
    snapshotTruncation: truncationSummary({ native, nativeAgain, optIn, optInAgain }),
    optInInstall: verdictOptIn,
    optInInstallAgain: verdictOptInAgain,
    optInStats: null,
    optInStatsAgain: null,
    eventComparison: {
      pass: false,
      reason: 'missing-trace',
      expected: describeEventTap(ownProp(native, 'eventTap')),
      actual: describeEventTap(ownProp(optIn, 'eventTap')),
      matchedCount: 0,
      totalReference: 0,
      totalCandidate: 0,
      totalMismatches: 0,
      truncated: false,
      firstMismatch: null,
      mismatches: [],
    },
    eventDeterminism: { pass: false, nativeDeterministic: false, optInDeterministic: false, agreementAgain: false },
  };
}

// Fail-closed result for a cyclic / over-deep snapshot tree: summarizes only
// sanitized copies (root removed) so no recursive normalizer can overflow,
// and forces every pass flag false.
function sanitizeTraceForFailClosedSummary(trace) {
  if (!trace || typeof trace !== 'object' || Array.isArray(trace)) return trace;
  const steps = Array.isArray(trace.steps) ? trace.steps : null;
  if (!steps) return trace;
  return {
    ...trace,
    steps: steps.map((step) => {
      if (!step || typeof step !== 'object' || Array.isArray(step)) return step;
      const snapshot = step.snapshot;
      if (!snapshot || typeof snapshot !== 'object' || Array.isArray(snapshot)) return step;
      const { root: _root, ...snapshotRest } = snapshot;
      return { ...step, snapshot: snapshotRest };
    }),
  };
}

function malformedTreeGameResult({ gameId, regions, native, nativeAgain, optIn, optInAgain, liveProbeFields, reason }) {
  const base = missingGameResult({
    gameId,
    regions,
    native: sanitizeTraceForFailClosedSummary(native),
    nativeAgain: sanitizeTraceForFailClosedSummary(nativeAgain),
    optIn: sanitizeTraceForFailClosedSummary(optIn),
    optInAgain: sanitizeTraceForFailClosedSummary(optInAgain),
    liveProbeFields,
  });
  const missingReasons = {
    native: armIncompleteReason(native),
    nativeAgain: armIncompleteReason(nativeAgain),
    optIn: armIncompleteReason(optIn),
    optInAgain: armIncompleteReason(optInAgain),
  };
  return deepFreeze(snapshotData({
    ...base,
    error: `malformed snapshot tree: ${reason}`,
    malformedSnapshotTree: reason,
    missingArms: Object.keys(missingReasons).filter((key) => missingReasons[key] !== null),
    missingReasons,
  }));
}

// Compare one game's four ABBA arm traces. All flags fail closed on missing
// traces/steps, flowError, ANY step failure on ANY arm (ok=false, missing
// snapshot, snapshot.error, settleError, seekError — even if all four arms
// failed identically), failed opt-in install, bad/unusable/empty event taps,
// or pageErrors (pageErrorsZero is part of p0Pass).
export function compareOptInGame(options = {}) {
  const opts = isObjectRecord(options) ? options : {};
  const gameId = String(ownProp(opts, 'gameId') ?? '');
  const native = ownProp(opts, 'native');
  const nativeAgain = ownProp(opts, 'nativeAgain');
  const optIn = ownProp(opts, 'optIn');
  const optInAgain = ownProp(opts, 'optInAgain');
  const ignoreRects = ownProp(opts, 'ignoreRects') === true;
  const liveProbeFieldsRaw = ownProp(opts, 'liveProbeFields');
  const liveProbeFields = liveProbeFieldsRaw !== undefined ? liveProbeFieldsRaw : LIVE_PROBE_FIELDS;
  const regionsRaw = ownProp(opts, 'ignoredDomRegions');
  const regions = regionsRaw !== undefined ? regionsRaw : getGameIgnoredDomRegions(gameId);
  const has = (t) => !!t && typeof t === 'object' && !Array.isArray(t);
  if (!has(native) || !has(optIn)) {
    return deepFreeze(snapshotData(missingGameResult({ gameId, regions, native, nativeAgain, optIn, optInAgain, liveProbeFields })));
  }
  const meta = { caseId: gameId, maxDiffs: 16, ignoreRects, liveProbeFields, ignoredDomRegions: regions };
  const determinism = compareTraces(native, nativeAgain, meta);
  const optInDeterminism = compareTraces(optIn, optInAgain, meta);
  const agreement = compareTraces(native, optIn, meta);
  const agreementAgain = compareTraces(native, optInAgain, meta);
  const flowOf = (t) => {
    if (!has(t)) return null;
    const f = ownProp(t, 'flowError');
    return f ? String(f) : null;
  };
  const nFlow = flowOf(native);
  const naFlow = flowOf(nativeAgain);
  const oFlow = flowOf(optIn);
  const oaFlow = flowOf(optInAgain);
  const flowDeterministic = nFlow === naFlow;
  const optInFlowDeterministic = oFlow === oaFlow;
  const flowAgreeing = nFlow === oFlow;
  const flowAgreeingAgain = nFlow === oaFlow;
  const verdictOptIn = traceOptInVerdict(optIn, ARM_OPTIN);
  const verdictOptInAgain = traceOptInVerdict(optInAgain, ARM_OPTIN_AGAIN);
  const missingReasons = {
    native: armIncompleteReason(native),
    nativeAgain: armIncompleteReason(nativeAgain),
    optIn: armIncompleteReason(optIn),
    optInAgain: armIncompleteReason(optInAgain),
  };
  const missingArms = Object.keys(missingReasons).filter((k) => missingReasons[k] !== null);
  const anyMissing = missingArms.length > 0;
  const eventAgreement = compareEventTaps(ownProp(native, 'eventTap'), ownProp(optIn, 'eventTap'));
  const eventAgreementAgain = compareEventTaps(ownProp(native, 'eventTap'), ownProp(optInAgain, 'eventTap'));
  const eventNativeDet = compareEventTaps(ownProp(native, 'eventTap'), ownProp(nativeAgain, 'eventTap'));
  const eventOptInDet = compareEventTaps(ownProp(optIn, 'eventTap'), ownProp(optInAgain, 'eventTap'));
  const nativeDeterministic = determinism.matched && flowDeterministic && eventNativeDet.pass
    && missingReasons.native === null && missingReasons.nativeAgain === null;
  const optInDeterministic = optInDeterminism.matched && optInFlowDeterministic && eventOptInDet.pass
    && missingReasons.optIn === null && missingReasons.optInAgain === null;
  const optInMatchesNative = agreement.matched && flowAgreeing && verdictOptIn.ok === true
    && eventAgreement.pass && missingReasons.native === null && missingReasons.optIn === null;
  const optInMatchesNativeAgain = agreementAgain.matched && flowAgreeingAgain && verdictOptInAgain.ok === true
    && eventAgreementAgain.pass && missingReasons.native === null && missingReasons.optInAgain === null;
  const failures = {
    native: traceStepFailures(native),
    nativeAgain: traceStepFailures(nativeAgain),
    optIn: traceStepFailures(optIn),
    optInAgain: traceStepFailures(optInAgain),
  };
  const nativeArmsClean = failures.native.total === 0 && failures.nativeAgain.total === 0;
  const optInArmsClean = failures.optIn.total === 0 && failures.optInAgain.total === 0;
  const anyStepFailures = Object.values(failures).some((f) => f.total > 0);
  const behaviorPass = nativeDeterministic && optInDeterministic && optInMatchesNative && optInMatchesNativeAgain
    && !anyMissing && !anyStepFailures;
  // Snapshot flags require clean arms: a failed/missing/snapshot.error step on
  // either compared arm means the snapshot comparison is NOT valid evidence.
  const snapshotDeterministic = determinism.matched && optInDeterminism.matched && nativeArmsClean && optInArmsClean;
  const snapshotMatchesNative = agreement.matched && failures.native.total === 0 && failures.optIn.total === 0;
  const snapshotMatchesNativeAgain = agreementAgain.matched && failures.native.total === 0 && failures.optInAgain.total === 0;
  const snapshotTruncation = truncationSummary({ native, nativeAgain, optIn, optInAgain });
  const pageErrors = {
    native: pageErrorCount(native),
    nativeAgain: pageErrorCount(nativeAgain),
    optIn: pageErrorCount(optIn),
    optInAgain: pageErrorCount(optInAgain),
  };
  const pageErrorsZero = !anyMissing && pageErrors.native === 0 && pageErrors.nativeAgain === 0
    && pageErrors.optIn === 0 && pageErrors.optInAgain === 0;
  const p0Pass = behaviorPass && pageErrorsZero;
  const firstDiffRaw = optInMatchesNative ? null : firstStepDiff(native, optIn, { ignoreRects, liveProbeFields, ignoredDomRegions: regions });
  const firstNativeDiffRaw = nativeDeterministic ? null : firstStepDiff(native, nativeAgain, { ignoreRects, liveProbeFields, ignoredDomRegions: regions });
  const firstOptInAgainDiffRaw = optInMatchesNativeAgain ? null : firstStepDiff(native, optInAgain, { ignoreRects, liveProbeFields, ignoredDomRegions: regions });
  const result = {
    gameId,
    nativeDeterministic,
    optInDeterministic,
    optInMatchesNative,
    optInMatchesNativeAgain,
    snapshotDeterministic,
    snapshotMatchesNative,
    snapshotMatchesNativeAgain,
    behaviorPass,
    pageErrorsZero,
    p0Pass,
    ignoredDomRegions: regions,
    missingArms,
    missingReasons,
    determinismDiffs: determinism.diffs || [],
    optInDeterminismDiffs: optInDeterminism.diffs || [],
    agreementDiffs: agreement.diffs || [],
    agreementAgainDiffs: agreementAgain.diffs || [],
    flowDeterministic,
    optInFlowDeterministic,
    flowAgreeing,
    flowAgreeingAgain,
    firstDivergentStep: tagStepDiff(firstDiffRaw, 'optInOk'),
    firstNativeDivergentStep: tagStepDiff(firstNativeDiffRaw, 'nativeAgainOk'),
    firstOptInAgainDivergentStep: tagStepDiff(firstOptInAgainDiffRaw, 'optInOk'),
    summaries: {
      native: summarizeTrace(native, liveProbeFields),
      nativeAgain: summarizeTrace(nativeAgain, liveProbeFields),
      optIn: summarizeTrace(optIn, liveProbeFields),
      optInAgain: summarizeTrace(optInAgain, liveProbeFields),
    },
    failedSteps: {
      native: failedStepNames(native),
      nativeAgain: failedStepNames(nativeAgain),
      optIn: failedStepNames(optIn),
      optInAgain: failedStepNames(optInAgain),
    },
    pageErrors,
    consoleErrors: {
      native: consoleErrorCount(native),
      nativeAgain: consoleErrorCount(nativeAgain),
      optIn: consoleErrorCount(optIn),
      optInAgain: consoleErrorCount(optInAgain),
    },
    flowErrors: { native: nFlow, nativeAgain: naFlow, optIn: oFlow, optInAgain: oaFlow },
    stepFailures: failures,
    snapshotTruncation,
    optInInstall: verdictOptIn,
    optInInstallAgain: verdictOptInAgain,
    optInStats: verdictOptIn.ok && verdictOptIn.installStatus === 'installed'
      ? { tierCounts: verdictOptIn.tierCounts, fallbackEventsByReason: verdictOptIn.fallbackEventsByReason, stats: verdictOptIn.stats }
      : null,
    optInStatsAgain: verdictOptInAgain.ok && verdictOptInAgain.installStatus === 'installed'
      ? { tierCounts: verdictOptInAgain.tierCounts, fallbackEventsByReason: verdictOptInAgain.fallbackEventsByReason, stats: verdictOptInAgain.stats }
      : null,
    eventComparison: eventComparisonSummary(native, optIn),
    eventComparisonAgain: eventComparisonSummary(native, optInAgain),
    eventDeterminism: {
      pass: eventNativeDet.pass && eventOptInDet.pass,
      nativeDeterministic: eventNativeDet.pass,
      optInDeterministic: eventOptInDet.pass,
      agreementAgain: eventAgreementAgain.pass,
    },
  };
  return deepFreeze(snapshotData(result));
}

function summarizeOptInPageErrors(gameResults) {
  const perGame = (gameResults || []).map((g) => {
    const missingArms = Array.isArray(g.missingArms) ? g.missingArms.slice() : [];
    const missing = !!g.error || missingArms.length > 0;
    const armCount = (value) => (typeof value === 'number' && Number.isFinite(value) ? value : 0);
    const total = armCount(g.pageErrors?.native) + armCount(g.pageErrors?.nativeAgain)
      + armCount(g.pageErrors?.optIn) + armCount(g.pageErrors?.optInAgain);
    return {
      gameId: g.gameId,
      native: g.pageErrors?.native ?? null,
      nativeAgain: g.pageErrors?.nativeAgain ?? null,
      optIn: g.pageErrors?.optIn ?? null,
      optInAgain: g.pageErrors?.optInAgain ?? null,
      total,
      missing,
      missingArms,
    };
  });
  const withErrors = perGame.filter((g) => g.total > 0).map((g) => g.gameId);
  return {
    games: perGame.length,
    gamesWithPageErrors: withErrors,
    totalPageErrors: perGame.reduce((acc, g) => acc + g.total, 0),
    perGame,
    missingGames: perGame.filter((g) => g.missing).map((g) => g.gameId),
    allZero: perGame.length > 0 && perGame.every((g) => g.total === 0 && !g.missing),
  };
}

// Build the P0 result section. `rawTraces` are traces produced by
// runTrajectoryArm (or hand-built equivalents); arms are matched by
// gameId::canonical(arm). Duplicate trace keys, missing arms and unusable
// taps fail closed (ok=false). Returned report is a deep-frozen copy.
export function buildOptInP0Section(input = {}) {
  const spec = isObjectRecord(input) ? input : {};
  const gamesRaw = ownProp(spec, 'games');
  if (!Array.isArray(gamesRaw) || gamesRaw.length === 0) {
    throw new TypeError('buildOptInP0Section: games must be a non-empty array of game ids');
  }
  const games = [];
  for (let i = 0; i < gamesRaw.length; i += 1) {
    const g = safeGet(gamesRaw, i);
    if (typeof g !== 'string' || !g) throw new TypeError(`buildOptInP0Section: games[${i}] must be a non-empty string`);
    games.push(g);
  }
  const declaredRegions = ignoredDomRegionsMap(games);
  const overrideRegionsRaw = ownProp(spec, 'ignoredDomRegions');
  let ignoredRegions = declaredRegions;
  if (Array.isArray(overrideRegionsRaw)) {
    // Array shorthand applies the same region list to every swept game
    // ([] disables every declared region; explicit override, honored verbatim).
    ignoredRegions = {};
    const listCopy = snapshotData(overrideRegionsRaw) || [];
    if (listCopy.length) for (const gameId of games) ignoredRegions[gameId] = snapshotData(listCopy);
  } else if (isObjectRecord(overrideRegionsRaw)) {
    ignoredRegions = {};
    for (const gameId of games) {
      if (!hasOwn(overrideRegionsRaw, gameId)) continue;
      const list = safeGet(overrideRegionsRaw, gameId);
      if (!Array.isArray(list)) throw new TypeError(`buildOptInP0Section: ignoredDomRegions[${gameId}] must be an array`);
      const listCopy = snapshotData(list) || [];
      if (listCopy.length) ignoredRegions[gameId] = listCopy;
    }
  }
  const liveProbeFieldsRaw = ownProp(spec, 'liveProbeFields');
  const effectiveLiveFields = liveProbeFieldsRaw !== undefined ? liveProbeFieldsRaw : unionLiveProbeFields(games);
  const ignoreRects = ownProp(spec, 'ignoreRects') === true;
  const rawTracesRaw = ownProp(spec, 'rawTraces');
  const rawTraces = Array.isArray(rawTracesRaw) ? rawTracesRaw : [];
  const byKey = new Map();
  const duplicateTraceKeys = [];
  for (let i = 0; i < rawTraces.length; i += 1) {
    const trace = safeGet(rawTraces, i);
    if (!trace || typeof trace !== 'object' || Array.isArray(trace)) continue;
    const gameId = ownProp(trace, 'gameId');
    const armRaw = ownProp(trace, 'arm');
    const arm = canonicalArmName(armRaw) || (typeof armRaw === 'string' ? armRaw : '');
    if (typeof gameId !== 'string' || !gameId || !arm || arm === READ_FAILED) continue;
    const key = `${gameId}::${arm}`;
    if (byKey.has(key)) {
      duplicateTraceKeys.push(key);
      continue;
    }
    byKey.set(key, trace);
  }
  const bundleInjectionRaw = ownProp(spec, 'bundleInjection');
  const bundleInjection = bundleInjectionRaw !== undefined && isObjectRecord(bundleInjectionRaw)
    ? snapshotData(bundleInjectionRaw)
    : null;
  // Fail-closed: the audit bundle must be EXPLICITLY reported as injected.
  // A missing bundleInjection (or any other status) fails the whole section
  // and forces every game's p0Pass false — there is no per-game green when
  // the opt-in arm was not actually injected.
  const bundleOk = bundleInjection !== null && bundleInjection.status === 'injected';
  const bundleGateReason = bundleOk ? null : (bundleInjection === null
    ? 'bundleInjection missing (must be { status: "injected" })'
    : `bundleInjection status=${String(bundleInjection.status)} (must be "injected")`);
  const gameResults = [];
  const nodeDiffResults = [];
  for (const gameId of games) {
    const native = byKey.get(`${gameId}::${ARM_NATIVE}`);
    const nativeAgain = byKey.get(`${gameId}::${ARM_NATIVE_AGAIN}`);
    const optIn = byKey.get(`${gameId}::${ARM_OPTIN}`);
    const optInAgain = byKey.get(`${gameId}::${ARM_OPTIN_AGAIN}`);
    const regions = Object.prototype.hasOwnProperty.call(ignoredRegions, gameId) ? ignoredRegions[gameId] : [];
    const fatalTreeReason = fatalSnapshotTreeReason({ native, nativeAgain, optIn, optInAgain });
    const result = fatalTreeReason !== null
      ? malformedTreeGameResult({
        gameId,
        regions,
        native,
        nativeAgain,
        optIn,
        optInAgain,
        liveProbeFields: effectiveLiveFields,
        reason: fatalTreeReason,
      })
      : compareOptInGame({
        gameId,
        native,
        nativeAgain,
        optIn,
        optInAgain,
        ignoreRects,
        liveProbeFields: effectiveLiveFields,
        ignoredDomRegions: regions,
      });
    const nodeDiff = measureSnapshotNodeDiff(
      { native, nativeAgain, optIn, optInAgain },
      { ignoredDomRegions: regions, includeRect: ignoreRects !== true },
    );
    nodeDiffResults.push({
      gameId,
      measured: nodeDiff.measured === true,
      onlyReference: nodeDiff.onlyReference,
      onlyAdapted: nodeDiff.onlyAdapted,
      reason: nodeDiff.reason,
      divergedSteps: nodeDiff.divergedSteps.slice(),
    });
    const patch = {};
    const duplicatedForGame = duplicateTraceKeys.filter((key) => key.startsWith(`${gameId}::`));
    if (duplicatedForGame.length) {
      patch.p0Pass = false;
      patch.behaviorPass = false;
      patch.duplicateArms = duplicatedForGame.map((key) => key.slice(gameId.length + 2));
      patch.duplicateTraceError = `duplicate trace keys: ${duplicatedForGame.join(', ')}`;
    }
    if (!bundleOk) {
      patch.p0Pass = false;
      patch.bundleInjected = false;
      patch.bundleInjectionGate = bundleGateReason;
    }
    gameResults.push(Object.keys(patch).length ? deepFreeze(snapshotData({ ...result, ...patch })) : result);
  }
  const totalSteps = gameResults.reduce((acc, g) => acc + (g.summaries?.native?.steps || 0), 0);
  const pageErrorSummary = summarizeOptInPageErrors(gameResults);
  const stats = {
    games: gameResults.length,
    totalSteps,
    nativeDeterministicGames: gameResults.filter((g) => g.nativeDeterministic === true).length,
    optInDeterministicGames: gameResults.filter((g) => g.optInDeterministic === true).length,
    optInMatchedGames: gameResults.filter((g) => g.optInMatchesNative === true).length,
    optInMatchedBothGames: gameResults.filter((g) => g.optInMatchesNative === true && g.optInMatchesNativeAgain === true).length,
    optInInstalledGames: gameResults.filter((g) => g.optInInstall?.ok === true).length,
    optInInstalledBothGames: gameResults.filter((g) => g.optInInstall?.ok === true && g.optInInstallAgain?.ok === true).length,
    optInDeterministicEventGames: gameResults.filter((g) => g.eventDeterminism?.pass === true).length,
    eventMatchedGames: gameResults.filter((g) => g.eventComparison?.pass === true).length,
    behaviorPassedGames: gameResults.filter((g) => g.behaviorPass === true).length,
    stepFailureGames: gameResults.filter((g) => g.stepFailures && Object.values(g.stepFailures).some((f) => f && f.total > 0)).length,
    snapshotTruncatedGames: gameResults.filter((g) => g.snapshotTruncation?.anyTruncated === true).length,
    pageErrorsZeroGames: gameResults.filter((g) => g.pageErrorsZero === true).length,
    p0PassedGames: gameResults.filter((g) => g.p0Pass === true).length,
    optInPageErrorsTotal: gameResults.reduce((acc, g) => acc + (g.pageErrors?.optIn || 0) + (g.pageErrors?.optInAgain || 0), 0),
    totalPageErrors: pageErrorSummary.totalPageErrors,
    allPageErrorsZero: pageErrorSummary.allZero,
    allOptInMatched: gameResults.length > 0 && gameResults.every((g) => g.optInMatchesNative === true && g.optInMatchesNativeAgain === true),
    allNativeDeterministic: gameResults.length > 0 && gameResults.every((g) => g.nativeDeterministic === true),
    allOptInDeterministic: gameResults.length > 0 && gameResults.every((g) => g.optInDeterministic === true),
    allOptInInstalled: gameResults.length > 0 && gameResults.every((g) => g.optInInstall?.ok === true && g.optInInstallAgain?.ok === true),
    allEventsMatched: gameResults.length > 0 && gameResults.every((g) => g.eventComparison?.pass === true && g.eventDeterminism?.pass === true),
    allBehaviorPassed: gameResults.length > 0 && gameResults.every((g) => g.behaviorPass === true),
    allP0Passed: gameResults.length > 0 && gameResults.every((g) => g.p0Pass === true),
    bundleInjected: bundleOk,
    ignoredDomRegionsGames: Object.keys(ignoredRegions).length,
    duplicateTraceKeys: duplicateTraceKeys.slice(),
  };
  const snapshotCompared = gameResults.length;
  const projectionEvidenceOk = bundleOk && duplicateTraceKeys.length === 0;
  const snapshotPassed = projectionEvidenceOk
    ? gameResults.filter((g) => g.snapshotMatchesNative === true && g.snapshotMatchesNativeAgain === true && g.snapshotDeterministic === true).length
    : 0;
  const eventsCompared = gameResults.length;
  const eventsPassed = projectionEvidenceOk
    ? gameResults.filter((g) => g.eventComparison?.pass === true && g.eventComparisonAgain?.pass === true && g.eventDeterminism?.pass === true).length
    : 0;
  const eventsTruncated = gameResults.filter((g) => g.eventComparison?.truncated === true || g.eventComparisonAgain?.truncated === true).length;
  const snapshotTruncationDetail = gameResults.map((g) => {
    const arms = g.snapshotTruncation?.arms || {};
    const pick = (key) => {
      const a = arms[key] || {};
      return {
        measured: a.measured === true,
        childCountTruncated: a.childCountTruncated || 0,
        depthCut: a.depthCut || 0,
        textAtLimit: a.textAtLimit || 0,
        maxTruncatedChildren: a.maxTruncatedChildren || 0,
        truncated: a.truncated === true,
      };
    };
    return {
      gameId: g.gameId,
      anyTruncated: g.snapshotTruncation?.anyTruncated === true,
      unmeasured: g.snapshotTruncation?.unmeasured === true,
      arms: { native: pick('native'), nativeAgain: pick('nativeAgain'), optIn: pick('optIn'), optInAgain: pick('optInAgain') },
    };
  });
  const snapshotTruncatedGames = snapshotTruncationDetail.filter((d) => d.anyTruncated).map((d) => d.gameId);
  const snapshotTruncationUnmeasuredGames = snapshotTruncationDetail.filter((d) => d.unmeasured).map((d) => d.gameId);
  const nodeDiffMeasured = nodeDiffResults.length > 0 && nodeDiffResults.every((d) => d.measured === true);
  const onlyReference = nodeDiffMeasured ? nodeDiffResults.reduce((acc, d) => acc + d.onlyReference, 0) : null;
  const onlyAdapted = nodeDiffMeasured ? nodeDiffResults.reduce((acc, d) => acc + d.onlyAdapted, 0) : null;
  const projectionDraft = {
    evidenceGateOk: projectionEvidenceOk,
    games: games.slice(),
    snapshot: {
      compared: snapshotCompared,
      passed: snapshotPassed,
      onlyReference,
      onlyAdapted,
      onlyReferenceMeasured: nodeDiffMeasured,
      onlyAdaptedMeasured: nodeDiffMeasured,
      nodeDiffMeasured,
      nodeDiffDetail: nodeDiffResults.map((d) => ({
        gameId: d.gameId,
        measured: d.measured === true,
        onlyReference: d.onlyReference,
        onlyAdapted: d.onlyAdapted,
        reason: d.reason,
        divergedSteps: d.divergedSteps.slice(),
      })),
      truncated: snapshotTruncatedGames.length,
      truncatedGames: snapshotTruncatedGames.slice(),
      unmeasuredGames: snapshotTruncationUnmeasuredGames.slice(),
      truncationDetail: snapshotTruncationDetail,
      ignoreRects,
    },
    events: {
      compared: eventsCompared,
      passed: eventsPassed,
      truncated: eventsTruncated,
    },
    pageErrors: {
      perGame: pageErrorSummary.perGame.map((p) => ({
        gameId: p.gameId,
        measured: !p.missing,
        pageErrors: p.total,
        nonFavicon404: null,
        unhandledRejections: null,
        whiteScreens: null,
        crashes: null,
      })),
      pageErrorsTotal: pageErrorSummary.totalPageErrors,
      missingGames: pageErrorSummary.missingGames.slice(),
      gamesCovered: games.slice(),
      coversAllNineGames: false,
      unmeasuredFields: ['nonFavicon404', 'unhandledRejections', 'whiteScreens', 'crashes'],
    },
  };
  const formalSchemaGaps = optinP0FormalSchemaGaps(projectionDraft);
  const formalSchemaCompliant = formalSchemaGaps.length === 0;
  const p0Projection = {
    formalSchemaCompliant,
    partialProjection: !formalSchemaCompliant,
    formalSchemaGaps: formalSchemaGaps.slice(),
    evidenceGateOk: projectionEvidenceOk,
    note: projectionNoteText(formalSchemaCompliant, formalSchemaGaps),
    games: projectionDraft.games,
    snapshot: projectionDraft.snapshot,
    events: projectionDraft.events,
    pageErrors: projectionDraft.pageErrors,
  };
  const generatedAtRaw = ownProp(spec, 'generatedAt');
  const environmentRaw = ownProp(spec, 'environment');
  const report = {
    schemaVersion: OPTIN_P0_SCHEMA_VERSION,
    mission: 'M343',
    generatedAt: typeof generatedAtRaw === 'string' && generatedAtRaw ? generatedAtRaw : new Date().toISOString(),
    graphNote: '同源码、同一 M310 声明式交互轨迹在原生 Chromium DOM（Oracle）与 audit opt-in 实验臂（原版页面 + 审计 bundle addInitScript 注入，不改游戏源码）双跑；ABBA 顺序（native→opt-in→opt-in-again→native-again），每臂独立 fresh context；对拍项为每步状态快照（strict 几何零容差，ignoreRects=false 默认）、事件派发序列（type/target/currentTarget/defaultPrevented/顺序，dispatchEvent+监听器 tap 双臂对称安装，已安装但 0 条事件按 no-events fail-closed）、native 与 opt-in 双确定性自证、opt-in 安装与 tierCounts/fallbackEventsByReason 回读、pageErrors 逐臂归因。任一步骤 ok=false、快照缺失/snapshot.error、settleError 或 seekError（即使四臂同错同败）、事件 tap 缺失/截断/0 事件、bundleInjection 非显式 status="injected"、任一臂 pageErrors>0 均使 p0Pass/ok=false。非计时窗：不测 frameMs/wallToSettled，不构成 M2 性能硬门或正式门结论；formal gate 评估由 schema/evaluator 另行负责；p0Projection 为正式 schema 口径的投影：snapshot.onlyReference/onlyAdapted 按参考臂(native)与适配臂(opt-in/opt-in-again)每一步规范化快照节点集合差实测（缺失/不完整/步骤失败/畸形 trace 时 fail-closed 为未测量 null），truncated 从原始快照实测披露，pageErrors 仅 pageerror 计数且只覆盖本次 games；formalSchemaCompliant 由逐项缺项列表 formalSchemaGaps 判定（当前 pageErrors 只测 pageerror 计数，缺项非空，保持 false）。',
    ignoreRects,
    ignoreLiveFields: !!(effectiveLiveFields && Object.keys(effectiveLiveFields).length),
    liveFieldNames: liveFieldNames(effectiveLiveFields),
    ignoredDomRegions: ignoredRegions,
    ignoredDomRegionNames: Object.keys(ignoredRegions).flatMap((id) => ignoredRegions[id].map((r) => `${id} ${r.selector}`)),
    pageErrorSummary,
    bundleInjection,
    bundleInjectionOk: bundleOk,
    bundleInjectionGate: bundleGateReason,
    environment: isObjectRecord(environmentRaw) ? snapshotData(environmentRaw) : {},
    p0Projection,
    stats,
    ok: stats.allP0Passed && stats.allPageErrorsZero && stats.allOptInInstalled && duplicateTraceKeys.length === 0 && bundleOk,
    gameResults,
  };
  return deepFreeze(snapshotData(report));
}

function liveFieldNames(liveProbeFields = LIVE_PROBE_FIELDS) {
  const names = [];
  for (const [probe, fields] of Object.entries(liveProbeFields || {})) {
    for (const f of fields || []) names.push(`${probe}.${f}`);
  }
  return names;
}

function mdCell(value) {
  return String(value == null ? '' : value).replace(/\|/g, '\\|').replace(/\s+/g, ' ').slice(0, 300);
}

function renderFirstDiff(lines, label, diff) {
  if (!diff) return;
  const armOk = diff.optInOk !== undefined ? diff.optInOk : diff.nativeAgainOk !== undefined ? diff.nativeAgainOk : diff.otherOk;
  lines.push(`- ${label}：#${diff.stepIndex} ${mdCell(diff.stepName)}（native ok=${diff.nativeOk}, 对比臂 ok=${armOk}）`);
  for (const item of (diff.diffs || []).slice(0, 8)) {
    lines.push(`  - ${mdCell(item.path)}: ${mdCell(JSON.stringify(item.expected))} != ${mdCell(JSON.stringify(item.actual))}`);
  }
}

export function renderOptInMarkdownReport(report) {
  const r = report && typeof report === 'object' ? report : {};
  const lines = [];
  lines.push('# M2 真游戏 Chrome opt-in 实验臂双跑 P0 报告（M343）');
  lines.push('');
  lines.push(`- 生成时间：${r.generatedAt}`);
  lines.push(`- 口径：\`${r.schemaVersion}\`；ignoreRects=${r.ignoreRects === true ? 'true（几何不纳入比对）' : 'false（严格含几何）'}；ignoreLiveFields=${r.ignoreLiveFields === true ? `true（墙钟字段不纳入比对：${(r.liveFieldNames || []).join(', ')}；原始值保留在 trace 的 live 区）` : 'false'}`);
  const regionNames = r.ignoredDomRegionNames || [];
  lines.push(regionNames.length
    ? `- 已知随机 DOM 区域局部忽略（按游戏显式声明；只忽略所列节点的子子树且不纳入比对，节点本身/其余 DOM/probes 照常比对）：${regionNames.join('、')}`
    : '- 已知随机 DOM 区域局部忽略：无');
  if (r.bundleInjection) {
    lines.push(`- 审计 bundle 注入：status=${mdCell(r.bundleInjection.status)}${r.bundleInjection.sha256 ? ` sha256=${mdCell(r.bundleInjection.sha256)}` : ''}${r.bundleInjection.bytes ? ` bytes=${r.bundleInjection.bytes}` : ''}${r.bundleInjection.status === 'injected' ? '' : '（非 injected → fail-closed，全部游戏 P0 未通过）'}`);
  } else {
    lines.push('- 审计 bundle 注入：bundleInjection 未提供（必须显式 status="injected"，缺省 fail-closed，全部游戏 P0 未通过）');
  }
  lines.push(`- 说明：${r.graphNote}`);
  lines.push(`- 环境：${mdCell(JSON.stringify(r.environment))}`);
  lines.push('');
  lines.push('## 总览');
  lines.push('');
  lines.push('| 游戏 | 步数 | native 确定性 | opt-in 确定性 | opt-in 与 native 一致 | 事件序列一致 | opt-in 安装 | native pageErrors | opt-in pageErrors | P0 |');
  lines.push('|---|---:|---|---|---|---|---|---:|---:|---|');
  for (const g of r.gameResults || []) {
    const inst = g.optInInstall?.installStatus || '-';
    lines.push(`| ${mdCell(g.gameId)} | ${g.summaries?.native?.steps ?? '-'} | ${g.nativeDeterministic ? '是' : '否'} | ${g.optInDeterministic ? '是' : '否'} | ${g.optInMatchesNative ? '是' : '否'} | ${g.eventComparison?.pass ? '是' : '否'} | ${mdCell(inst)} | ${g.pageErrors?.native ?? '-'} | ${g.pageErrors?.optIn ?? '-'} | ${g.p0Pass ? '通过' : '未通过'} |`);
  }
  lines.push('');
  const stats = r.stats || {};
  lines.push(`- 全部游戏 P0 通过：**${stats.allP0Passed ? '是' : '否'}**（${stats.p0PassedGames}/${stats.games} 款）`);
  lines.push(`- opt-in 与 native 一致（两遍）：**${stats.allOptInMatched ? '是' : '否'}**（${stats.optInMatchedBothGames}/${stats.games} 款）`);
  lines.push(`- native 双遍确定：**${stats.allNativeDeterministic ? '是' : '否'}**（${stats.nativeDeterministicGames}/${stats.games} 款）；opt-in 双遍确定：**${stats.allOptInDeterministic ? '是' : '否'}**（${stats.optInDeterministicGames}/${stats.games} 款）`);
  lines.push(`- opt-in 安装（tierCounts + fallbackEventsByReason 回读有效）：**${stats.allOptInInstalled ? '是' : '否'}**（${stats.optInInstalledBothGames}/${stats.games} 款；未安装/统计无效的臂不计一致）`);
  lines.push(`- 事件序列一致：**${stats.allEventsMatched ? '是' : '否'}**（${stats.eventMatchedGames}/${stats.games} 款）`);
  lines.push(`- opt-in 臂 pageErrors 合计：${stats.optInPageErrorsTotal}；全部臂 pageErrors 合计：${stats.totalPageErrors ?? '-'}（pageerror=0 巡检：${stats.allPageErrorsZero ? '是（全部游戏全臂 0）' : '否（见各游戏行）'}）`);
  lines.push(`- 步骤/快照失败：任一臂出现 ok=false / 快照缺失 / snapshot.error / settleError / seekError 即判 P0 未通过（即使四臂同错同败）；本次含步骤失败的游戏数：${stats.stepFailureGames ?? 0}/${stats.games}；含快照截断披露的游戏数：${stats.snapshotTruncatedGames ?? 0}/${stats.games}`);
  const proj = r.p0Projection;
  if (proj && proj.snapshot) {
    lines.push(`- P0 投影：formalSchemaCompliant=${proj.formalSchemaCompliant === true}（formalSchemaGaps ${Array.isArray(proj.formalSchemaGaps) ? proj.formalSchemaGaps.length : 0} 项）；snapshot compared=${proj.snapshot.compared} passed=${proj.snapshot.passed} truncated=${proj.snapshot.truncated}（onlyReference=${proj.snapshot.onlyReference === null || proj.snapshot.onlyReference === undefined ? '未测量' : proj.snapshot.onlyReference} onlyAdapted=${proj.snapshot.onlyAdapted === null || proj.snapshot.onlyAdapted === undefined ? '未测量' : proj.snapshot.onlyAdapted}）；events compared=${proj.events?.compared ?? '-'} passed=${proj.events?.passed ?? '-'} truncated=${proj.events?.truncated ?? '-'}；pageErrors 仅 pageerror 计数、仅覆盖本次 games（${(proj.pageErrors?.gamesCovered || []).join(', ')}）`);
    if (proj.formalSchemaCompliant !== true && Array.isArray(proj.formalSchemaGaps) && proj.formalSchemaGaps.length) {
      lines.push(`- 正式 schema 缺项（${proj.formalSchemaGaps.length} 项）：${mdCell(proj.formalSchemaGaps.slice(0, 12).join('；'))}${proj.formalSchemaGaps.length > 12 ? `…（其余 ${proj.formalSchemaGaps.length - 12} 项见 JSON formalSchemaGaps）` : ''}`);
    }
  }
  lines.push('');
  for (const g of r.gameResults || []) {
    lines.push(`## ${mdCell(g.gameId)}`);
    lines.push('');
    if (g.error) lines.push(`- 错误：${mdCell(g.error)}`);
    if (g.duplicateTraceError) lines.push(`- 重复 trace 键：${mdCell(g.duplicateTraceError)}`);
    if (g.bundleInjected === false) lines.push(`- bundle 注入门：未通过（${mdCell(g.bundleInjectionGate || 'bundleInjection 非 injected')}）→ p0Pass=false`);
    const stepFailureParts = [];
    const sf = g.stepFailures || {};
    for (const [key, label] of [['native', 'native'], ['nativeAgain', 'native-again'], ['optIn', 'opt-in'], ['optInAgain', 'opt-in-again']]) {
      const f = sf[key];
      if (!f || f.total === 0) continue;
      const bits = [];
      if (f.failedSteps?.length) bits.push(`ok=false: ${f.failedSteps.join(', ')}`);
      if (f.snapshotErrorSteps?.length) bits.push(`snapshot.error: ${f.snapshotErrorSteps.join(', ')}`);
      if (f.snapshotMissingSteps?.length) bits.push(`快照缺失: ${f.snapshotMissingSteps.join(', ')}`);
      if (f.settleErrorSteps?.length) bits.push(`settleError: ${f.settleErrorSteps.join(', ')}`);
      if (f.seekErrorSteps?.length) bits.push(`seekError: ${f.seekErrorSteps.join(', ')}`);
      if (bits.length) stepFailureParts.push(`${label}（${bits.join('；')}）`);
    }
    if (stepFailureParts.length) lines.push(`- 步骤/快照失败归因（任一臂失败即 P0 未通过）：${mdCell(stepFailureParts.join(' | '))}`);
    const failed = g.failedSteps || {};
    const failedParts = [
      failed.native?.length ? `native: ${failed.native.join(', ')}` : '',
      failed.nativeAgain?.length ? `native-again: ${failed.nativeAgain.join(', ')}` : '',
      failed.optIn?.length ? `opt-in: ${failed.optIn.join(', ')}` : '',
      failed.optInAgain?.length ? `opt-in-again: ${failed.optInAgain.join(', ')}` : '',
    ].filter(Boolean);
    const flowFailed = Object.entries(g.flowErrors || {}).filter(([, v]) => v).map(([k]) => k);
    if (failedParts.length) lines.push(`- 失败步骤（ok=false）：${mdCell(failedParts.join('；'))}`);
    else if (flowFailed.length) lines.push(`- 崩溃占位：flowError: ${flowFailed.join(', ')}`);
    if (g.missingArms?.length) {
      const reasons = g.missingReasons || {};
      lines.push(`- 缺失/不完整臂：${g.missingArms.map((k) => `${k}(${reasons[k] || 'incomplete'})`).join(', ')}`);
    }
    if (!failedParts.length && !flowFailed.length && !g.missingArms?.length && !g.error) lines.push('- 失败步骤：无（全臂 ok=true）。');
    lines.push(`- pageErrors：native=${g.pageErrors?.native ?? '-'}，native-again=${g.pageErrors?.nativeAgain ?? '-'}，opt-in=${g.pageErrors?.optIn ?? '-'}，opt-in-again=${g.pageErrors?.optInAgain ?? '-'}`);
    if (g.flowErrors?.native) lines.push(`- native flowError：${mdCell(g.flowErrors.native)}`);
    if (g.flowErrors?.optIn) lines.push(`- opt-in flowError：${mdCell(g.flowErrors.optIn)}`);
    const inst = g.optInInstall;
    if (inst) {
      lines.push(`- opt-in 安装状态：status=${mdCell(inst.installStatus)} ok=${inst.ok === true}${inst.installError ? ` installError=${mdCell(inst.installError)}` : ''}${inst.problems?.length ? ` problems=${mdCell(inst.problems.join(', '))}` : ''}`);
    }
    if (g.optInStats) {
      lines.push(`- opt-in tierCounts：${mdCell(JSON.stringify(g.optInStats.tierCounts))}`);
      lines.push(`- opt-in fallbackEventsByReason：${mdCell(JSON.stringify(g.optInStats.fallbackEventsByReason))}`);
    } else {
      lines.push('- opt-in tierCounts/fallbackEventsByReason：无（未安装或统计无效，该臂不计一致）。');
    }
    const ev = g.eventComparison;
    if (ev) {
      lines.push(`- 事件序列：pass=${ev.pass === true} reason=${mdCell(ev.reason || '-')} reference=${ev.totalReference} candidate=${ev.totalCandidate} mismatches=${ev.totalMismatches}${ev.truncated ? '（截断）' : ''}`);
      if (ev.firstMismatch) lines.push(`  - 首个事件分歧：${mdCell(JSON.stringify(ev.firstMismatch).slice(0, 300))}`);
    }
    renderFirstDiff(lines, 'native 确定性首个分歧步骤', g.firstNativeDivergentStep);
    renderFirstDiff(lines, '首个 opt-in 分歧步骤', g.firstDivergentStep);
    lines.push('');
  }
  lines.push('> 证据分层：本报告为本地 Chrome 可注入驱动的 opt-in 实验臂双跑 P0 参考节（非正式计时窗，不测 frameMs/wallToSettled，不作 M2 性能硬门/正式门结论）。比较项为每步可观察状态（屏幕可见性、计数、文本、dataset/属性、checked/disabled、几何；ignoreRects=true 时几何不纳入；ignoreLiveFields=true 时按游戏声明的墙钟计时文本字段移入 trace 的 live 区，不纳入比对）、事件派发序列（type/target/currentTarget/defaultPrevented/顺序；dispatchEvent 显式派发 + addEventListener 监听器调用，双臂对称安装）、native 与 opt-in 双确定性自证、opt-in 安装回读（tierCounts 与 fallbackEventsByReason 均须为真实有效非负整数计数，缺失即 fail-closed）与 pageErrors 逐臂归因；任何 trace 缺失、臂未完成、任一步骤 ok=false、快照缺失或 snapshot.error、settleError/seekError、事件 tap 缺失/截断/0 事件（no-events）、bundleInjection 非显式 status="injected" 或 pageErrors>0 均判未通过。p0Projection 的 snapshot.onlyReference/onlyAdapted 按参考臂(native)与适配臂(opt-in/opt-in-again)每一步规范化快照节点集合差实测（缺失/不完整/步骤失败/畸形 trace 时 fail-closed 为未测量 null）；snapshot.truncated 从原始快照实测披露；pageErrors 仅 pageerror 计数且只覆盖本次 games（nonFavicon404/unhandledRejections/whiteScreens/crashes 未测量）；formalSchemaCompliant 仅在逐项缺项列表 formalSchemaGaps 为空时为 true。');
  lines.push('');
  return lines.join('\n');
}
