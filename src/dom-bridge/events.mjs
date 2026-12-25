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

function normalizeOptions(options) {
  if (typeof options === 'boolean') {
    return { capture: options, once: false, passive: false, signal: null };
  }
  if (options && typeof options === 'object') {
    return {
      capture: !!options.capture,
      once: !!options.once,
      passive: !!options.passive,
      signal: options.signal || null,
    };
  }
  return { capture: false, once: false, passive: false, signal: null };
}

function isValidCallback(callback) {
  if (callback == null) return false;
  if (typeof callback === 'function') return true;
  return typeof callback === 'object' && typeof callback.handleEvent === 'function';
}

// Unified store resolution shared by add / remove / removeSpecificRecord (signal abort) /
// removeAll and on* handler records. Handles:
//   target._listeners (Map or plain object), target.listeners (Map or plain object),
//   target._handlers (Map or plain object), target[W3C_STORE] (Map).
function resolveStore(target, create) {
  if (!target || (typeof target !== 'object' && typeof target !== 'function')) return null;
  if (target._listeners instanceof Map) return { kind: 'map', map: target._listeners, keyProp: null };
  if (target.listeners instanceof Map) return { kind: 'map', map: target.listeners, keyProp: null };
  if (target._handlers instanceof Map) return { kind: 'map', map: target._handlers, keyProp: null };
  if (target[W3C_STORE] instanceof Map) return { kind: 'map', map: target[W3C_STORE], keyProp: null };
  if (target._listeners && typeof target._listeners === 'object') {
    return { kind: 'object', map: target._listeners, keyProp: '_listeners' };
  }
  if (target.listeners && typeof target.listeners === 'object') {
    return { kind: 'object', map: target.listeners, keyProp: 'listeners' };
  }
  if (target._handlers && typeof target._handlers === 'object') {
    return { kind: 'object', map: target._handlers, keyProp: '_handlers' };
  }
  if (create) {
    const m = new Map();
    if (target._listeners === undefined || target._listeners === null) {
      try {
        Object.defineProperty(target, '_listeners', { value: m, writable: true, configurable: true, enumerable: true });
        return { kind: 'map', map: m, keyProp: null };
      } catch {
        target[W3C_STORE] = m;
        return { kind: 'map', map: m, keyProp: null };
      }
    }
    target[W3C_STORE] = m;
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
    let entry = s.map.get(type);
    if (!entry && create) {
      entry = new Set();
      s.map.set(type, entry);
    }
    return entry || null;
  }
  // Own-property reads only: '__proto__'/'constructor' types must not resolve
  // to inherited Object.prototype members (which silently swallowed records).
  let entry = Object.prototype.hasOwnProperty.call(s.map, type) ? s.map[type] : undefined;
  if (!entry && create) {
    entry = [];
    Object.defineProperty(s.map, type, {
      value: entry,
      writable: true,
      enumerable: true,
      configurable: true,
    });
  }
  return entry || null;
}

function pushToCollection(col, item) {
  if (!col) return;
  if (col instanceof Set) { col.add(item); return; }
  if (Array.isArray(col)) { col.push(item); return; }
  if (typeof col.add === 'function') { col.add(item); return; }
}

function deleteFromCollection(col, raw) {
  if (!col) return;
  if (col instanceof Set || (typeof col.delete === 'function' && typeof col !== 'string')) {
    col.delete(raw);
    return;
  }
  if (Array.isArray(col)) {
    const idx = col.indexOf(raw);
    if (idx !== -1) col.splice(idx, 1);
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
    return {
      record: raw,
      handler: raw.handler !== undefined ? raw.handler : (raw.callback !== undefined ? raw.callback : raw.listener),
      capture: !!raw.capture,
      once: !!raw.once,
      passive: !!raw.passive,
      removed: raw.removed === true,
      addedSeq: raw.__w3cAddedSeq !== undefined ? raw.__w3cAddedSeq : 0,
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
  if (store instanceof Set || Array.isArray(store)) return Array.from(store);
  if (typeof store !== 'string' && typeof store[Symbol.iterator] === 'function') return Array.from(store);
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
  let m = ON_HANDLER_RECORDS.get(node);
  if (!m && create) {
    m = new Map();
    ON_HANDLER_RECORDS.set(node, m);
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
  if (entry.record && !entry.record.removed) {
    entry.record.handler = cb; // keep original list position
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
  if (!target) return;
  const propName = 'on' + String(type);
  ensureOnHandlerSynced(target, String(type));
  applyOnHandlerValue(target, propName, callback);
}

function ensureOnHandlerSynced(node, type) {
  if (!node || (typeof node !== 'object' && typeof node !== 'function')) return;
  const propName = 'on' + type;
  const reg = getOnRegistry(node, false);
  if (reg && reg.has(propName)) {
    // Already backed by our accessor (or managed record).
    const desc = Object.getOwnPropertyDescriptor(node, propName);
    if (desc && typeof desc.get === 'function') return;
  }
  let value = undefined;
  const ownDesc = Object.getOwnPropertyDescriptor(node, propName);
  if (ownDesc) {
    if (typeof ownDesc.get === 'function' && ownDesc[ON_ACCESSOR_FLAG]) return;
    value = 'value' in ownDesc ? ownDesc.value : undefined;
  } else {
    value = node[propName];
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
  getOnRegistry(node, true).set(propName, entry);
  installOnAccessor(node, propName);
}

export function addEventListenerW3C(target, type, callback, options) {
  if (!target || (typeof target !== 'object' && typeof target !== 'function')) return;
  if (!isValidCallback(callback)) return;
  const opts = normalizeOptions(options);
  if (opts.signal && opts.signal.aborted) return;

  // Sync pre-existing `target['on'+type]` assignment BEFORE appending this listener,
  // so `el.onclick = fn1; el.addEventListener('click', fn2)` runs fn1 then fn2, while
  // `el.addEventListener('click', fn2); el.onclick = fn1` runs fn2 then fn1.
  ensureOnHandlerSynced(target, String(type));

  const records = getRawCollection(target, type, true);
  if (!records) return;

  for (const raw of Array.from(records)) {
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
  insertListenerRecord(target, type, record);

  if (opts.signal && typeof opts.signal.addEventListener === 'function') {
    try {
      opts.signal.addEventListener('abort', () => {
        record.removed = true;
        removeSpecificRecord(target, type, record);
      }, { once: true });
    } catch {
      // Signal without DOM EventTarget support: ignore.
    }
  }
}

function removeSpecificRecord(target, type, record) {
  if (!target) return;
  if (record && typeof record === 'object') record.removed = true;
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
  const opts = normalizeOptions(options);
  const col = getRawCollection(target, type, false);
  if (!col) return;
  for (const raw of Array.from(col)) {
    const r = normalizeRecordEntry(raw);
    if (!r || r.removed) continue;
    if (r.handler === callback && r.capture === opts.capture) {
      if (r.record) r.record.removed = true;
      if (typeof raw === 'object' && raw !== null) raw.removed = true;
      deleteFromCollection(col, raw);
      // Clear record reference in on* registry if this was the on* listener being removed
      // via explicit removeEventListener(type, el.onclick). Per DOM spec removeEventListener
      // does NOT clear the event handler IDL attribute itself, so only clear entry.record.
      const reg = getOnRegistry(target, false);
      if (reg) {
        for (const [pn, entry] of reg) {
          if (pn === 'on' + type && entry && entry.record === raw) entry.record = null;
        }
      }
      break;
    }
  }
}

export function removeAllListenersW3C(target, type) {
  if (!target) return;
  const s = resolveStore(target, false);
  if (!s) return;
  if (s.kind === 'map') {
    if (type !== undefined) {
      const col = s.map.get(type);
      if (col) for (const raw of Array.from(col)) if (raw && typeof raw === 'object') raw.removed = true;
      s.map.delete(type);
    } else {
      for (const col of s.map.values()) for (const raw of Array.from(col || [])) if (raw && typeof raw === 'object') raw.removed = true;
      s.map.clear();
    }
  } else {
    const types = type !== undefined ? [type] : Object.keys(s.map);
    for (const t of types) {
      // Own-property reads only (same rule as getRawCollection): inherited
      // collections belong to the store's prototype, not to this target.
      const col = Object.prototype.hasOwnProperty.call(s.map, t) ? s.map[t] : undefined;
      if (col) for (const raw of Array.from(col || [])) if (raw && typeof raw === 'object') raw.removed = true;
      delete s.map[t];
    }
  }
  const reg = getOnRegistry(target, false);
  if (reg) {
    for (const [pn, entry] of reg) {
      if (type === undefined || pn === 'on' + type) {
        if (entry) entry.record = null;
      }
    }
  }
}

function defineField(obj, key, value) {
  try {
    const ownDesc = Object.getOwnPropertyDescriptor(obj, key);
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
  return node.parentElement || node.parentNode || null;
}

export function computeEventPath(target, pathNodes) {
  if (Array.isArray(pathNodes)) {
    const list = pathNodes.filter((n) => n != null);
    if (list.length === 0) return [target];
    const idx = list.lastIndexOf(target);
    if (idx !== -1) return list.slice(0, idx + 1);
    return [...list, target];
  }
  const chain = [target];
  let cur = parentOf(target);
  const seen = new Set([target]);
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
    return {
      handler: raw.handler !== undefined ? raw.handler : (raw.callback !== undefined ? raw.callback : raw.listener),
      capture: !!raw.capture,
      once: !!raw.once,
      passive: !!raw.passive,
      removed: raw.removed === true,
      addedSeq: raw.__w3cAddedSeq !== undefined ? raw.__w3cAddedSeq : 0,
      raw,
    };
  }
  return null;
}

function removeRecordByRef(node, type, raw) {
  if (!node) return;
  if (raw && typeof raw === 'object') {
    try { raw.removed = true; } catch { /* ignore */ }
  }
  removeSpecificRecord(node, type, raw);
}

function isStillRegistered(node, type, raw) {
  if (!node) return false;
  if (raw && typeof raw === 'object' && raw.removed === true) return false;
  const store = storeForType(node, type);
  if (!store) return false;
  if (store instanceof Set) return store.has(raw);
  if (Array.isArray(store)) return store.indexOf(raw) !== -1;
  if (typeof store.has === 'function') return store.has(raw);
  return store === raw;
}

function invokeListener(callback, currentTarget, event) {
  if (typeof callback === 'function') {
    callback.call(currentTarget, event);
  } else if (callback && typeof callback.handleEvent === 'function') {
    callback.handleEvent.call(callback, event);
  }
}

export function dispatchEventW3C(target, event, pathNodes) {
  if (target == null || (typeof target !== 'object' && typeof target !== 'function')) {
    throw new TypeError('dispatchEventW3C: target must be an object');
  }
  const evt = event !== null && typeof event === 'object' ? event : { type: String(event || '') };
  const type = evt.type !== undefined && evt.type !== null ? String(evt.type) : '';
  if (!type) return true;

  const path = computeEventPath(target, pathNodes);
  // Convert direct `node.onclick = fn` data properties into tracked listener records
  // before any `nodeStartSeq` is recorded so pre-dispatch on* handlers are not treated
  // as dynamically added during this dispatch.
  for (const node of path) {
    if (node != null) ensureOnHandlerSynced(node, type);
  }
  // path is [root, ..., target] (target is always last).
  const bubbles = evt.bubbles !== false;
  const cancelable = evt.cancelable === true;

  // Local propagation state per dispatch invocation (never leaked across dispatches).
  const state = {
    propagationStopped: false,
    immediateStopped: false,
    defaultPrevented: !!evt.defaultPrevented,
    passiveDepth: 0,
    active: true,
    firstListenerError: null,
    hasListenerError: false,
  };

  // Preserve prior own property descriptors / field values so reuse leaves no residue.
  const savedDescriptors = new Map();
  const saveOwn = (key) => {
    if (!savedDescriptors.has(key)) {
      savedDescriptors.set(key, Object.getOwnPropertyDescriptor(evt, key) || null);
    }
  };

  const prevTarget = (() => { try { return evt.target; } catch { return undefined; } })();
  const savedMethods = new Map();
  for (const name of ['stopPropagation', 'stopImmediatePropagation', 'preventDefault', 'composedPath']) {
    savedMethods.set(name, evt[name]);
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
      if (raw && typeof raw === 'object' && raw.removed === true) continue;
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
    if ('propagationStopped' in evt) {
      try { evt.propagationStopped = false; } catch { /* read-only */ }
    }
    if ('immediatePropagationStopped' in evt) {
      try { evt.immediatePropagationStopped = false; } catch { /* read-only */ }
    }
  }
  if (state.hasListenerError) throw state.firstListenerError;
  return !state.defaultPrevented;
}

// Create a minimal pure-JS event-target node wired to addEventListenerW3C / dispatchEventW3C.
// Useful for pure Node tests and adapter harnesses.
export function createEventTargetNode(tagName = 'div', options = {}) {
  const node = {
    tagName: String(tagName).toUpperCase(),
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
  if (options.parent) {
    node.parentElement = options.parent;
    node.parentNode = options.parent;
    if (!Array.isArray(options.parent._children)) options.parent._children = [];
    options.parent._children.push(node);
  }
  return node;
}

export function dispatchDOMEvent(target, event, pathNodes) {
  return dispatchEventW3C(target, event, pathNodes);
}
