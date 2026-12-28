// Standard W3C event dispatch helper (docs/05 §6.2.1).
// Pure JS: no Node builtins, no DOM globals, runs against plain fake nodes.
//
// Why typora at c8b2f04 is wrong (tree.js:4842-4965, shim.js:465-492,1172-1189):
// 1) `UINode.addEventListener` stores `{ handler, once }` in a fresh `Set` entry on
//    every call — duplicate `(type, handler, capture)` registrations are NOT deduped,
//    `options.capture` and boolean `options` are ignored, `handleEvent` objects and
//    non-function handling reject valid DOM listeners (`typeof handler !== 'function'`),
//    and `removeEventListener` deletes all captures matching handler. `shim.js`
//    document/window store functions in a `Set`, ignoring `once` and `capture`.
// 2) `UINode.dispatchEvent` (tree.js:4903-4942) starts at `this` and walks only
//    `parentElement` upward — NO capture phase, `eventPhase` never set,
//    `stopPropagation` and `stopImmediatePropagation` BOTH break the current node's
//    loop (`if (evt.cancelBubble || evt.propagationStopped) { stopped = true; break; }`
//    at :4929), which is wrong: `stopPropagation()` must still let remaining
//    listeners on the SAME node run. Plain object events get `preventDefault` that
//    sets `defaultPrevented = true` unconditionally ignoring `cancelable` (:4884),
//    and never get `stopImmediatePropagation` at all (:4898-4900) -> TypeError in
//    handlers on platform pointer events. Snapshot loop `[...records]` calls removed
//    listeners anyway (:4923-4928), and `once` removal calls `removeEventListener(type,
//    handler)` (:4927) deleting OTHER non-once registrations of the same handler.
// 3) typora never resets `cancelBubble` / `propagationStopped` after dispatch, so
//    reusing an event object later inherits stale stop flags; it also sets
//    `bubbles = evt.bubbles !== false` and skips capture when `bubbles === false`.
//
// How this bridge fixes it:
// - `dispatchEventW3C(target, event, pathNodes)` runs CAPTURING (root -> parent in
//   reverse pathNodes) -> AT_TARGET (capture group first in registration order, then
//   bubble group in registration order, matching Chromium 140) -> BUBBLING (parent ->
//   root only when `event.bubbles !== false`). Even non-bubbling events run ancestor
//   capture listeners and AT_TARGET listeners.
// - Local dispatch state holds propagationStopped / immediateStopped / passiveDepth
//   (never read from leftover global flags on the event object). `stopPropagation()`
//   finishes the current listener group on the current node and blocks subsequent
//   phases/groups/nodes; `stopImmediatePropagation()` halts the current node at once.
//   In `finally` we restore eventPhase=0, currentTarget=null and clear stop flags on
//   `event`, and restore any pre-existing methods we shadowed, so event objects can
//   be reused.
// - Per-phase-group listener list snapshot taken when that phase group begins
//   processing on a node (with `addedSeq > nodeStartSeq` guard) + `record.removed` /
//   liveness checks: listeners removed during dispatch are skipped immediately;
//   AT_TARGET capture and bubble sub-stages take separate snapshots (a bubble
//   listener added on target during its capture sub-stage fires in target bubble),
//   and listeners added to a node/group the path has not reached yet DO fire;
//   `once` removes ONLY that exact record before invoking; `addEventListener` dedups by
//   `(type, handler, capture)` and `removeEventListener` matches `capture` and never
//   touches other-capture or duplicate-removed entries. Records with `passive: true`
//   cannot `preventDefault()`.

export const EVENT_NONE = 0;
export const CAPTURING_PHASE = 1;
export const AT_TARGET = 2;
export const BUBBLING_PHASE = 3;

const W3C_STORE = Symbol('audit.domBridge.w3cListeners');

let globalListenerSeq = 0;
let activeDispatchDepth = 0;

// ---------------------------------------------------------------------------
// Hostile-input guards (M1155 invariant hardening). Public entry points must
// never leak a foreign TypeError/Error thrown by attacker-controlled getters,
// revoked proxies, frozen/sealed hosts, or throwing toString/Symbol.toPrimitive
// coercions: every such read degrades to a fail-closed default (no-op
// registration / property treated as absent) instead of throwing. Error-type
// consistency: the only intentional throw from this module remains
// dispatchEventW3C's TypeError for a primitive/null target and the rethrow of
// the first listener exception after dispatch completes.
// Coerce a listener/event `type` exactly once. Returns null (fail-closed:
// callers make the operation a no-op) for Symbols — WebIDL DOMString
// conversion rejects them — and for objects whose coercion throws. All other
// values keep the historical String(value) behaviour (numbers, BigInt, and
// objects with a working toString all keep working).
function toEventType(value) {
  if (typeof value === 'symbol') return null;
  try {
    return String(value);
  } catch {
    return null;
  }
}

function safeGet(obj, key, fallback) {
  try {
    return obj[key];
  } catch {
    return fallback;
  }
}

function safeHasOwn(obj, key) {
  try {
    return Object.prototype.hasOwnProperty.call(obj, key);
  } catch {
    return false;
  }
}

function safeOwnDescriptor(obj, key) {
  try {
    return Object.getOwnPropertyDescriptor(obj, key);
  } catch {
    return undefined;
  }
}

function isMapLike(value) {
  try {
    return value instanceof Map;
  } catch {
    return false;
  }
}

function isSetLike(value) {
  try {
    return value instanceof Set;
  } catch {
    return false;
  }
}

function safeArrayFrom(value) {
  try {
    return Array.from(value || []);
  } catch {
    return [];
  }
}

function tryMarkRemoved(record) {
  if (record && typeof record === 'object') {
    try {
      record.removed = true;
    } catch { /* frozen/hostile record: collection removal still proceeds */ }
  }
}

function markCollectionRemoved(col) {
  for (const raw of safeArrayFrom(col)) tryMarkRemoved(raw);
}

function normalizeOptions(options) {
  if (typeof options === 'boolean') {
    return { capture: options, once: false, passive: false, signal: null };
  }
  if (options && typeof options === 'object') {
    return {
      capture: !!safeGet(options, 'capture', false),
      once: !!safeGet(options, 'once', false),
      passive: !!safeGet(options, 'passive', false),
      signal: safeGet(options, 'signal', null) || null,
    };
  }
  return { capture: false, once: false, passive: false, signal: null };
}

function isValidCallback(callback) {
  if (callback == null) return false;
  if (typeof callback === 'function') return true;
  return typeof callback === 'object' && typeof safeGet(callback, 'handleEvent', null) === 'function';
}

// Unified store resolution shared by add / remove / removeSpecificRecord (signal abort) /
// removeAll and on* handler records. Handles:
//   target._listeners (Map or plain object), target.listeners (Map or plain object),
//   target._handlers (Map or plain object), target[W3C_STORE] (Map).
function resolveStore(target, create) {
  if (!target || (typeof target !== 'object' && typeof target !== 'function')) return null;
  const listeners = safeGet(target, '_listeners', undefined);
  if (isMapLike(listeners)) return { kind: 'map', map: listeners, keyProp: null };
  const listenersProp = safeGet(target, 'listeners', undefined);
  if (isMapLike(listenersProp)) return { kind: 'map', map: listenersProp, keyProp: null };
  const handlers = safeGet(target, '_handlers', undefined);
  if (isMapLike(handlers)) return { kind: 'map', map: handlers, keyProp: null };
  const w3cStore = safeGet(target, W3C_STORE, undefined);
  if (isMapLike(w3cStore)) return { kind: 'map', map: w3cStore, keyProp: null };
  if (listeners && typeof listeners === 'object') {
    return { kind: 'object', map: listeners, keyProp: '_listeners' };
  }
  if (listenersProp && typeof listenersProp === 'object') {
    return { kind: 'object', map: listenersProp, keyProp: 'listeners' };
  }
  if (handlers && typeof handlers === 'object') {
    return { kind: 'object', map: handlers, keyProp: '_handlers' };
  }
  if (create) {
    const m = new Map();
    if (listeners === undefined || listeners === null) {
      try {
        Object.defineProperty(target, '_listeners', { value: m, writable: true, configurable: true, enumerable: true });
        return { kind: 'map', map: m, keyProp: null };
      } catch {
        try { target[W3C_STORE] = m; } catch { return null; }
        return { kind: 'map', map: m, keyProp: null };
      }
    }
    try { target[W3C_STORE] = m; } catch { return null; }
    return { kind: 'map', map: m, keyProp: null };
  }
  return null;
}

function ownMapOf(target) {
  const store = resolveStore(target, true);
  return store && store.kind === 'map' ? store.map : null;
}

function listenerStoreContainer(target) {
  const store = resolveStore(target, false);
  return store ? store.map : null;
}

function getRawCollection(target, type, create) {
  const s = resolveStore(target, create);
  if (!s) return null;
  if (s.kind === 'map') {
    let entry;
    try {
      entry = s.map.get(type);
    } catch {
      return null;
    }
    if (!entry && create) {
      entry = new Set();
      try {
        s.map.set(type, entry);
      } catch {
        return null;
      }
    }
    return entry || null;
  }
  // Own-property reads only: '__proto__'/'constructor' types must not resolve
  // to inherited Object.prototype members (which silently swallowed records).
  let entry = safeHasOwn(s.map, type) ? safeGet(s.map, type, undefined) : undefined;
  if (!entry && create) {
    entry = [];
    try {
      Object.defineProperty(s.map, type, {
        value: entry,
        writable: true,
        enumerable: true,
        configurable: true,
      });
    } catch {
      return null;
    }
  }
  return entry || null;
}

function pushToCollection(col, item) {
  if (!col) return;
  if (isSetLike(col)) {
    try { col.add(item); } catch { /* hostile collection */ }
    return;
  }
  if (Array.isArray(col)) {
    try { col.push(item); } catch { /* frozen array */ }
    return;
  }
  const add = safeGet(col, 'add', null);
  if (typeof add === 'function') {
    try { add.call(col, item); } catch { /* hostile collection */ }
  }
}

function deleteFromCollection(col, raw) {
  if (!col) return;
  if (isSetLike(col)) {
    try { col.delete(raw); } catch { /* hostile collection */ }
    return;
  }
  const del = typeof col !== 'string' ? safeGet(col, 'delete', null) : null;
  if (typeof del === 'function') {
    try { del.call(col, raw); } catch { /* hostile collection */ }
    return;
  }
  if (Array.isArray(col)) {
    const idx = col.indexOf(raw);
    if (idx !== -1) {
      try { col.splice(idx, 1); } catch { /* frozen array */ }
    }
  }
}

function storeForType(node, type) {
  return getRawCollection(node, type, false);
}

function normalizeRecordEntry(raw) {
  if (typeof raw === 'function') {
    return { handler: raw, capture: false, once: false, passive: false, external: true };
  }
  if (raw && typeof raw === 'object') {
    const handler = safeGet(raw, 'handler', undefined);
    const seq = safeGet(raw, '__w3cAddedSeq', undefined);
    return {
      record: raw,
      handler: handler !== undefined ? handler : (safeGet(raw, 'callback', undefined) !== undefined ? safeGet(raw, 'callback', undefined) : safeGet(raw, 'listener', undefined)),
      capture: !!safeGet(raw, 'capture', false),
      once: !!safeGet(raw, 'once', false),
      passive: !!safeGet(raw, 'passive', false),
      removed: safeGet(raw, 'removed', false) === true,
      addedSeq: typeof seq === 'number' ? seq : 0,
      external: false,
    };
  }
  return null;
}

function entriesOfType(target, type) {
  return iterableToArray(storeForType(target, type));
}

function iterableToArray(store) {
  if (!store) return [];
  if (isSetLike(store) || Array.isArray(store)) return safeArrayFrom(store);
  if (typeof store !== 'string' && typeof safeGet(store, Symbol.iterator, null) === 'function') return safeArrayFrom(store);
  return [store];
}

function insertListenerRecord(target, type, record) {
  pushToCollection(getRawCollection(target, type, true), record);
}

// ---------------------------------------------------------------------------
// `on<event>` IDL property integration.
// W3C rule (docs/05 §6.2.1:700): on* handlers participate in the same listener list in
// order. Assigning onclick = fn registers/replaces the callback WITHOUT moving its
// position (unless it was previously null, in which case it is appended at the new
// position); assigning null removes that single listener record; repeated assignment
// never stacks duplicates. We implement this by backing an own accessor property on
// the instance with a real listener record in the node's listener store.
const ON_HANDLER_RECORDS = new WeakMap(); // node -> Map<propName, { record, handler }>
const ON_ACCESSOR_FLAG = Symbol('audit.w3cOnAccessor');

function getOnRegistry(node, create) {
  if (!node || (typeof node !== 'object' && typeof node !== 'function')) return undefined;
  let m;
  try {
    m = ON_HANDLER_RECORDS.get(node);
  } catch {
    return undefined;
  }
  if (!m && create) {
    m = new Map();
    try {
      ON_HANDLER_RECORDS.set(node, m);
    } catch {
      return undefined;
    }
  }
  return m;
}

function installOnAccessor(node, propName) {
  try {
    Object.defineProperty(node, propName, {
      configurable: true,
      enumerable: true,
      get() {
        const reg = getOnRegistry(this, false);
        const entry = reg && reg.get(propName);
        if (entry && entry.handler) return entry.handler;
        const fallback = entry && entry.fallbackHandler;
        return fallback || null;
      },
      set(value) {
        applyOnHandlerValue(this, propName, value);
      },
    });
    return true;
  } catch {
    return false;
  }
}

function applyOnHandlerValue(node, propName, value) {
  const reg = getOnRegistry(node, true);
  if (!reg) return;
  const type = propName.slice(2);
  let entry = reg.get(propName);
  if (!entry) {
    entry = { record: null, handler: null };
    reg.set(propName, entry);
  }
  const cb = isValidCallback(value) ? value : null;
  if (cb === null) {
    entry.handler = null;
    entry.fallbackHandler = null;
    if (entry.record) {
      removeSpecificRecord(node, type, entry.record);
      entry.record = null;
    }
    return;
  }
  entry.handler = cb;
  if (entry.record && safeGet(entry.record, 'removed', false) !== true) {
    try { entry.record.handler = cb; } catch { /* frozen record */ }
    return;
  }
  // Previously null/removed: append as a new listener at current position.
  const record = {
    handler: cb,
    capture: false,
    once: false,
    passive: false,
    removed: false,
    __w3cAddedSeq: ++globalListenerSeq,
    __isOnHandler: true,
    __onPropName: propName,
  };
  insertListenerRecord(node, type, record);
  entry.record = record;
}

export function setOnEventHandler(target, type, callback) {
  if (!target || (typeof target !== 'object' && typeof target !== 'function')) return;
  const typeStr = toEventType(type);
  if (typeStr === null) return;
  const propName = 'on' + typeStr;
  ensureOnHandlerSynced(target, typeStr);
  applyOnHandlerValue(target, propName, callback);
}

function ensureOnHandlerSynced(node, type) {
  if (!node || (typeof node !== 'object' && typeof node !== 'function')) return;
  const propName = 'on' + type;
  const reg = getOnRegistry(node, false);
  if (reg && reg.has(propName)) {
    // Already backed by our accessor (or managed record).
    const desc = safeOwnDescriptor(node, propName);
    if (desc && typeof desc.get === 'function') return;
  }
  let value = undefined;
  const ownDesc = safeOwnDescriptor(node, propName);
  if (ownDesc) {
    if (typeof ownDesc.get === 'function' && ownDesc[ON_ACCESSOR_FLAG]) return;
    value = 'value' in ownDesc ? ownDesc.value : undefined;
  } else {
    value = safeGet(node, propName, undefined);
  }
  const cb = isValidCallback(value) ? value : null;
  const entry = { record: null, handler: cb };
  if (cb) {
    const record = {
      handler: cb,
      capture: false,
      once: false,
      passive: false,
      removed: false,
      __w3cAddedSeq: ++globalListenerSeq,
      __isOnHandler: true,
      __onPropName: propName,
    };
    insertListenerRecord(node, type, record);
    entry.record = record;
  }
  const reg2 = getOnRegistry(node, true);
  if (!reg2) return;
  reg2.set(propName, entry);
  installOnAccessor(node, propName);
}

export function addEventListenerW3C(target, type, callback, options) {
  if (!target || (typeof target !== 'object' && typeof target !== 'function')) return;
  if (!isValidCallback(callback)) return;
  const typeStr = toEventType(type);
  if (typeStr === null || typeStr === '') return;
  const opts = normalizeOptions(options);
  if (opts.signal && safeGet(opts.signal, 'aborted', false) === true) return;

  // Sync pre-existing `target['on'+type]` assignment BEFORE appending this listener,
  // so `el.onclick = fn1; el.addEventListener('click', fn2)` runs fn1 then fn2, while
  // `el.addEventListener('click', fn2); el.onclick = fn1` runs fn2 then fn1.
  ensureOnHandlerSynced(target, typeStr);

  const records = getRawCollection(target, typeStr, true);
  if (!records) return;

  for (const raw of safeArrayFrom(records)) {
    const r = normalizeRecordEntry(raw);
    if (!r || r.removed) continue;
    if (r.handler === callback && r.capture === opts.capture) {
      return;
    }
  }

  const record = {
    handler: callback,
    capture: opts.capture,
    once: opts.once,
    passive: opts.passive,
    signal: opts.signal || null,
    removed: false,
    __w3cAddedSeq: ++globalListenerSeq,
  };
  insertListenerRecord(target, typeStr, record);

  const signalAdd = opts.signal ? safeGet(opts.signal, 'addEventListener', null) : null;
  if (opts.signal && typeof signalAdd === 'function') {
    try {
      signalAdd.call(opts.signal, 'abort', () => {
        record.removed = true;
        removeSpecificRecord(target, typeStr, record);
      }, { once: true });
    } catch {
      // Signal without DOM EventTarget support: ignore.
    }
  }
}

function removeSpecificRecord(target, type, record) {
  if (!target) return;
  tryMarkRemoved(record);
  deleteFromCollection(getRawCollection(target, type, false), record);
  // Clean any on* bookkeeping pointing at this record.
  const reg = getOnRegistry(target, false);
  if (reg) {
    for (const [, entry] of reg) {
      if (entry && entry.record === record) entry.record = null;
    }
  }
}

export function removeEventListenerW3C(target, type, callback, options) {
  if (!target || (typeof target !== 'object' && typeof target !== 'function')) return;
  const typeStr = toEventType(type);
  if (typeStr === null) return;
  const opts = normalizeOptions(options);
  const col = getRawCollection(target, typeStr, false);
  if (!col) return;
  for (const raw of safeArrayFrom(col)) {
    const r = normalizeRecordEntry(raw);
    if (!r || r.removed) continue;
    if (r.handler === callback && r.capture === opts.capture) {
      if (r.record) tryMarkRemoved(r.record);
      if (typeof raw === 'object' && raw !== null) tryMarkRemoved(raw);
      deleteFromCollection(col, raw);
      // Clear record reference in on* registry if this was the on* listener being removed
      // via explicit removeEventListener(type, el.onclick). Per DOM spec removeEventListener
      // does NOT clear the event handler IDL attribute itself, so only clear entry.record.
      const reg = getOnRegistry(target, false);
      if (reg) {
        for (const [pn, entry] of reg) {
          if (pn === 'on' + typeStr && entry && entry.record === raw) entry.record = null;
        }
      }
      break;
    }
  }
}

export function removeAllListenersW3C(target, type) {
  if (!target || (typeof target !== 'object' && typeof target !== 'function')) return;
  const typeStr = type === undefined ? undefined : toEventType(type);
  if (type !== undefined && typeStr === null) return;
  const s = resolveStore(target, false);
  if (!s) return;
  if (s.kind === 'map') {
    if (typeStr !== undefined) {
      let col = null;
      try { col = s.map.get(typeStr); } catch { col = null; }
      markCollectionRemoved(col);
      try { s.map.delete(typeStr); } catch { /* hostile store */ }
    } else {
      let cols = [];
      try { cols = safeArrayFrom(s.map.values()); } catch { cols = []; }
      for (const col of cols) markCollectionRemoved(col);
      try { s.map.clear(); } catch { /* hostile store */ }
    }
  } else {
    const types = typeStr !== undefined ? [typeStr] : safeArrayFrom(safeGet(s, 'map', null) ? Object.keys(s.map) : []);
    for (const t of types) {
      // Own-property reads only (same rule as getRawCollection): inherited
      // collections belong to the store's prototype, not to this target.
      const col = safeHasOwn(s.map, t) ? safeGet(s.map, t, undefined) : undefined;
      markCollectionRemoved(col);
      try { delete s.map[t]; } catch { /* frozen store */ }
    }
  }
  const reg = getOnRegistry(target, false);
  if (reg) {
    for (const [pn, entry] of reg) {
      if (typeStr === undefined || pn === 'on' + typeStr) {
        if (entry) entry.record = null;
      }
    }
  }
}

function defineField(obj, key, value) {
  try {
    const ownDesc = safeOwnDescriptor(obj, key);
    if (ownDesc && ownDesc.writable) {
      obj[key] = value;
      return true;
    }
    Object.defineProperty(obj, key, {
      value,
      writable: true,
      configurable: true,
      enumerable: true,
    });
    return true;
  } catch {
    return false;
  }
}

function parentOf(node) {
  if (!node) return null;
  const parentElement = safeGet(node, 'parentElement', null);
  if (parentElement) return parentElement;
  const parentNode = safeGet(node, 'parentNode', null);
  return parentNode || null;
}

function safeIsArray(value) {
  try {
    return Array.isArray(value);
  } catch {
    return false;
  }
}

function safeFilterNonNull(arr) {
  const list = [];
  let len = 0;
  try {
    len = arr.length;
  } catch {
    return list;
  }
  if (typeof len !== 'number' || !Number.isFinite(len) || len < 0) return list;
  for (let i = 0; i < len; i += 1) {
    let item;
    try {
      item = arr[i];
    } catch {
      continue;
    }
    if (item != null) list.push(item);
  }
  return list;
}

export function computeEventPath(target, pathNodes) {
  if (safeIsArray(pathNodes)) {
    const list = safeFilterNonNull(pathNodes);
    if (list.length === 0) return [target];
    const idx = list.lastIndexOf(target);
    if (idx !== -1) return list.slice(0, idx + 1);
    return [...list, target];
  }
  const chain = [target];
  let cur = parentOf(target);
  const seen = new Set();
  try { seen.add(target); } catch { /* unhashable target */ }
  while (cur && !seen.has(cur)) {
    seen.add(cur);
    chain.push(cur);
    cur = parentOf(cur);
  }
  chain.reverse(); // root first, ..., target last
  return chain;
}

function readRecordMeta(raw) {
  if (typeof raw === 'function') {
    return { handler: raw, capture: false, once: false, passive: false, removed: false, addedSeq: 0, raw };
  }
  if (raw && typeof raw === 'object') {
    const handler = safeGet(raw, 'handler', undefined);
    const seq = safeGet(raw, '__w3cAddedSeq', undefined);
    return {
      handler: handler !== undefined ? handler : (safeGet(raw, 'callback', undefined) !== undefined ? safeGet(raw, 'callback', undefined) : safeGet(raw, 'listener', undefined)),
      capture: !!safeGet(raw, 'capture', false),
      once: !!safeGet(raw, 'once', false),
      passive: !!safeGet(raw, 'passive', false),
      removed: safeGet(raw, 'removed', false) === true,
      addedSeq: typeof seq === 'number' && Number.isFinite(seq) ? seq : 0,
      raw,
    };
  }
  return null;
}

function removeRecordByRef(node, type, raw) {
  if (!node) return;
  tryMarkRemoved(raw);
  removeSpecificRecord(node, type, raw);
}

function isStillRegistered(node, type, raw) {
  if (!node) return false;
  if (raw && typeof raw === 'object' && safeGet(raw, 'removed', false) === true) return false;
  const store = storeForType(node, type);
  if (!store) return false;
  if (isSetLike(store)) {
    try { return store.has(raw); } catch { return false; }
  }
  if (Array.isArray(store)) {
    try { return store.indexOf(raw) !== -1; } catch { return false; }
  }
  const has = safeGet(store, 'has', null);
  if (typeof has === 'function') {
    try { return !!has.call(store, raw); } catch { return false; }
  }
  return store === raw;
}

function invokeListener(callback, currentTarget, event) {
  if (typeof callback === 'function') {
    callback.call(currentTarget, event);
  } else if (callback && typeof safeGet(callback, 'handleEvent', null) === 'function') {
    safeGet(callback, 'handleEvent').call(callback, event);
  }
}

export function dispatchEventW3C(target, event, pathNodes) {
  if (target == null || (typeof target !== 'object' && typeof target !== 'function')) {
    throw new TypeError('dispatchEventW3C: target must be an object');
  }
  const evt = event !== null && (typeof event === 'object' || typeof event === 'function')
    ? event
    : { type: toEventType(event || '') || '' };
  const rawType = safeGet(evt, 'type', undefined);
  const type = rawType !== undefined && rawType !== null ? (toEventType(rawType) || '') : '';
  if (!type) return true;

  const path = computeEventPath(target, pathNodes);
  // Convert direct `node.onclick = fn` data properties into tracked listener records
  // before any `nodeStartSeq` is recorded so pre-dispatch on* handlers are not treated
  // as dynamically added during this dispatch.
  for (const node of path) {
    if (node != null) ensureOnHandlerSynced(node, type);
  }
  // path is [root, ..., target] (target is always last).
  const bubbles = safeGet(evt, 'bubbles', undefined) !== false;
  const cancelable = safeGet(evt, 'cancelable', undefined) === true;

  // Local propagation state per dispatch invocation (never leaked across dispatches).
  const state = {
    propagationStopped: false,
    immediateStopped: false,
    defaultPrevented: !!safeGet(evt, 'defaultPrevented', false),
    passiveDepth: 0,
    active: true,
    firstListenerError: null,
    hasListenerError: false,
  };

  // Preserve prior own property descriptors / field values so reuse leaves no residue.
  const savedDescriptors = new Map();
  const saveOwn = (key) => {
    if (!savedDescriptors.has(key)) {
      savedDescriptors.set(key, safeOwnDescriptor(evt, key) || null);
    }
  };

  const savedMethods = new Map();
  for (const name of ['stopPropagation', 'stopImmediatePropagation', 'preventDefault', 'composedPath']) {
    savedMethods.set(name, safeGet(evt, name, undefined));
    saveOwn(name);
  }

  const saveOnCompat = (key) => saveOwn(key);
  saveOnCompat('propagationStopped');
  saveOnCompat('immediatePropagationStopped');

  const stopPropagationFn = function stopPropagation() {
    if (!state.active) return;
    state.propagationStopped = true;
    defineField(evt, 'cancelBubble', true);
  };
  const stopImmediateFn = function stopImmediatePropagation() {
    if (!state.active) return;
    state.immediateStopped = true;
    state.propagationStopped = true;
    defineField(evt, 'propagationStopped', true);
    defineField(evt, 'immediatePropagationStopped', true);
    defineField(evt, 'cancelBubble', true);
  };
  const preventDefaultFn = function preventDefault() {
    if (!state.active) return;
    if (state.passiveDepth > 0) return;
    if (cancelable) {
      state.defaultPrevented = true;
      defineField(evt, 'defaultPrevented', true);
      // preventDefault never touches cancelBubble (independent DOM semantics).
    }
  };
  const pathSnapshot = path.slice();
  const composedPathFn = function composedPath() {
    return pathSnapshot.slice();
  };

  saveOwn('target');
  saveOwn('currentTarget');
  saveOwn('eventPhase');
  saveOwn('cancelBubble');
  saveOwn('defaultPrevented');

  defineField(evt, 'stopPropagation', stopPropagationFn);
  defineField(evt, 'stopImmediatePropagation', stopImmediateFn);
  defineField(evt, 'preventDefault', preventDefaultFn);
  defineField(evt, 'composedPath', composedPathFn);
  defineField(evt, 'target', target);
  defineField(evt, 'defaultPrevented', !!state.defaultPrevented);
  defineField(evt, 'cancelBubble', false);

  // A node's listener list and `nodeStartSeq` are captured when that node begins
  // processing a given visit group (ancestor capture visit, AT_TARGET capture group,
  // AT_TARGET bubble group, or ancestor bubble visit), never globally at dispatch
  // start. Blink invokes capture and bubble listener groups on target as two separate
  // passes with independent snapshots: a bubble listener added on target during its
  // capture sub-stage DOES fire in the following bubble sub-stage (Chromium 140),
  // whereas a bubble listener added during the bubble sub-stage waits until the next
  // dispatch. Listeners removed before their turn never run (`removed` / liveness).
  const visitSnapshots = new Map();
  const invokeOnNodeGroup = (node, phaseKind, wantCapture) => {
    let entry = visitSnapshots.get(node);
    if (!entry) {
      entry = { capture: null, bubble: null, targetCapture: null, targetBubble: null };
      visitSnapshots.set(node, entry);
    }
    const slot = phaseKind === CAPTURING_PHASE
      ? 'capture'
      : (phaseKind === AT_TARGET ? (wantCapture ? 'targetCapture' : 'targetBubble') : 'bubble');
    let snap = entry[slot];
    if (!snap) {
      snap = { list: entriesOfType(node, type), nodeStartSeq: ++globalListenerSeq };
      entry[slot] = snap;
    }
    const list = snap.list;
    const nodeStartSeq = snap.nodeStartSeq;

    for (const raw of list) {
      if (!state.active || state.immediateStopped) break;

      const meta = readRecordMeta(raw);
      if (!meta || !meta.handler) continue;
      if (meta.removed || meta.removedNow) continue;
      if (meta.capture !== wantCapture) continue;
      if (meta.addedSeq > nodeStartSeq) continue;

      // Liveness check for external stores or records removed earlier in this loop.
      if (raw && typeof raw === 'object' && safeGet(raw, 'removed', false) === true) continue;
      if (!isStillRegistered(node, type, raw)) continue;

      if (meta.once) {
        removeRecordByRef(node, type, raw);
      }

      if (meta.passive) state.passiveDepth += 1;
      try {
        invokeListener(meta.handler, node, evt);
      } catch (err) {
        // Chrome reports listener exceptions and keeps dispatching the
        // remaining listeners; remember only the first and surface it after
        // dispatch completes (pure-JS callers have no global error channel).
        if (!state.hasListenerError) {
          state.hasListenerError = true;
          state.firstListenerError = err;
        }
      } finally {
        if (meta.passive) state.passiveDepth -= 1;
      }
    }
  };

  activeDispatchDepth += 1;
  try {
    // 1. Capture phase: ancestors from root down to target's parent (capture listeners only).
    for (let i = 0; i < path.length - 1; i += 1) {
      if (state.propagationStopped || state.immediateStopped) break;
      const node = path[i];
      if (node == null) continue;
      defineField(evt, 'eventPhase', CAPTURING_PHASE);
      defineField(evt, 'currentTarget', node);
      invokeOnNodeGroup(node, CAPTURING_PHASE, true);
    }

    // 2. AT_TARGET phase (Chromium 140): capture sub-stage then bubble sub-stage.
    // stopPropagation() inside capture stops before the bubble sub-stage, but never
    // interrupts remaining listeners inside the current capture sub-stage.
    if (!state.propagationStopped && !state.immediateStopped) {
      defineField(evt, 'eventPhase', AT_TARGET);
      defineField(evt, 'currentTarget', target);
      invokeOnNodeGroup(target, AT_TARGET, true);
      if (!state.propagationStopped && !state.immediateStopped) {
        invokeOnNodeGroup(target, AT_TARGET, false);
      }
    }

    // 3. Bubble phase: parent up to root (reverse of ancestors) only if bubbles.
    if (bubbles && !state.propagationStopped && !state.immediateStopped) {
      for (let i = path.length - 2; i >= 0; i -= 1) {
        if (state.propagationStopped || state.immediateStopped) break;
        const node = path[i];
        if (node == null) continue;
        defineField(evt, 'eventPhase', BUBBLING_PHASE);
        defineField(evt, 'currentTarget', node);
        invokeOnNodeGroup(node, BUBBLING_PHASE, false);
      }
    }

  } finally {
    state.active = false;
    activeDispatchDepth -= 1;
    // Clean event flags so the same event object never carries stale stop/propagation state.
    for (const [key, desc] of savedDescriptors) {
      if (key === 'target' || key === 'defaultPrevented') {
        // DOM keeps target on the event after dispatch; defaultPrevented reflects cancellation.
        if (key === 'defaultPrevented') {
          defineField(evt, 'defaultPrevented', state.defaultPrevented);
        } else {
          defineField(evt, 'target', target);
        }
        continue;
      }
      try {
        if (desc) Object.defineProperty(evt, key, desc);
        else delete evt[key];
      } catch {
        // Fallback assignment for non-configurable own fields.
        try {
          if (key === 'currentTarget') evt.currentTarget = null;
          else if (key === 'eventPhase') evt.eventPhase = 0;
          else if (key === 'cancelBubble') evt.cancelBubble = false;
          else evt[key] = desc ? desc.value : undefined;
        } catch { /* frozen event */ }
      }
    }
    defineField(evt, 'currentTarget', null);
    defineField(evt, 'eventPhase', EVENT_NONE);
    defineField(evt, 'cancelBubble', false);
    if (safeOwnDescriptor(evt, 'propagationStopped')) {
      try { evt.propagationStopped = false; } catch { /* read-only */ }
    }
    if (safeOwnDescriptor(evt, 'immediatePropagationStopped')) {
      try { evt.immediatePropagationStopped = false; } catch { /* read-only */ }
    }
  }
  if (state.hasListenerError) throw state.firstListenerError;
  return !state.defaultPrevented;
}

// Create a minimal pure-JS event-target node wired to addEventListenerW3C / dispatchEventW3C.
// Useful for pure Node tests and adapter harnesses.
export function createEventTargetNode(tagName = 'div', options = {}) {
  const safeTag = toEventType(tagName);
  const node = {
    tagName: (safeTag === null ? 'DIV' : safeTag).toUpperCase(),
    nodeType: 1,
    parentElement: null,
    parentNode: null,
    _children: [],
    _listeners: new Map(),
    attrs: {},
    _classes: new Set(),
    addEventListener(type, callback, opts) { addEventListenerW3C(this, type, callback, opts); },
    removeEventListener(type, callback, opts) { removeEventListenerW3C(this, type, callback, opts); },
    dispatchEvent(event, pathNodes) { return dispatchEventW3C(this, event, pathNodes); },
  };
  const parent = options && typeof options === 'object' ? safeGet(options, 'parent', null) : null;
  if (parent) {
    node.parentElement = parent;
    node.parentNode = parent;
    try {
      if (!Array.isArray(parent._children)) parent._children = [];
      parent._children.push(node);
    } catch { /* frozen parent: linkage above still holds */ }
  }
  return node;
}

export function dispatchDOMEvent(target, event, pathNodes) {
  return dispatchEventW3C(target, event, pathNodes);
}
