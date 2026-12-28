// Lazy-validated _computed cache facade (Hook 1 & Hook 2 of docs/05 §5.4).
// Pure JS: no Node builtins, no global DOM, no direct dependency on tree.js closure state.
//
// Why typora at c8b2f04 is wrong:
// 1) compat/src/dom/shim.js:519 `getComputedStyle` calls `resolveComputedStyle(...)`
//    unconditionally in the non-pseudo branch, and `resolveComputedStyle`
//    (tree.js:3604-3788) never reads `node._computed` on entry — it builds a fresh
//    `{ ...INITIAL_STYLE }` every call and only reuses `_computedStale` (`:3774`).
//    So merely calling `getComputedStyle(irNode)` replaces IR's pre-attached frozen
//    `_computed` with a brand-new object, breaking WeakMap identity caches keyed by
//    `_computed` and re-running full selector cascade.
// 2) `UINode.invalidateComputed` (tree.js:5073-5080) sets `_computed = null` on self
//    and recursively on EVERY descendant (`for (const child ...) child.invalidateComputed()`),
//    and it is invoked even for non-inherited inline writes such as `backgroundColor`
//    or `opacity` (`tree.js:1030`). `appendChild` similarly calls
//    `invalidateComputed()` + `invalidateAncestorComputed()` under the over-broad
//    `APPEND_INVALIDATES_COMPUTED` regex (`:4541-4544`, `:2326`).
// 3) Lazy subtlety in tree.js:3607: `resolveComputedStyle` reads
//    `parent._computed || resolveComputedStyle(parent, ...)`. Once we stop nulling
//    `_computed` eagerly, a stale parent's non-null `_computed` would be inherited
//    blindly unless we ensure parent freshness before resolving a child.
//
// How this bridge fixes it:
// - Hook 1: `getComputedStyleBridged` returns `target._computed` directly (same object
//   reference, zero cascade calls, zero markDirty) when stamps match the supplied
//   contextSignature/ruleRev/mediaEpoch/containerEpoch/parentVarsRef, no self
//   invalid flag is set, and the target's own recorded self-state snapshot
//   (tag/id/hidden/classes/inline style/attributes) still matches — so direct
//   mutations that bypass invalidateComputedSelf force a fresh resolve. On miss it
//   first makes ancestors fresh (so parent inheritance
//   is never read from a stale `_computed`), re-resolves via `hostResolveComputedStyle`,
//   writes back, records the fresh snapshot, preserves the old reference if values are identical, and only bumps
//   `inheritRev` when inherited fields / `_vars` / currentColor state actually changed
//   (so unaffected subtrees never recompute). Callers may still wrap the returned
//   object in their existing CSSOM facade (e.g. shim.js `api` Proxy) and we never write
//   facade conversions back into `_computed`.
// - Hook 2: invalidation sets O(1) flags (`_selfStyleInvalid`, `_inheritDirtyCandidate`)
//   instead of nulling `_computed` recursively; `invalidateComputedScoped` prunes
//   untouched branches by mismatch reason, non-inheritance, selector, variable usage,
//   or explicit boundary predicates.

import { DEFAULT_INHERITED_PROPS } from './value-guards.mjs';

const META_KEYS = Object.freeze([
  'contextSignature',
  'ruleRev',
  'mediaEpoch',
  'containerEpoch',
  'parentVarsRef',
]);

const STAMP_FIELDS = Object.freeze({
  contextSignature: '_computedContextSignature',
  ruleRev: '_computedRuleRev',
  mediaEpoch: '_computedMediaEpoch',
  containerEpoch: '_computedContainerEpoch',
  parentVarsRef: '_computedParentVarsRef',
  inheritRev: '_computedInheritRev',
});

// Snapshot of the target's own CSS-affecting DOM state (tag/id/class/style/
// attributes/hidden), recorded when the cache entry is attached or resolved.
// It is only checked when present, so hand-built legacy entries without a
// snapshot keep their prior freshness rules; bridged entries notice direct
// mutations that bypassed invalidateComputedSelf (class toggles, inline style
// writes, attribute/id changes) and force a fresh resolve instead of serving
// stale values such as a hidden element still computed as visible.
const SELF_SIGNATURE_FIELD = '_computedSelfSignature';

// ---- input hardening ----------------------------------------------------
// Every leaf cluster (node fields, computed bags, options bags) is read through
// these guards: a throwing accessor or revoked-proxy trap degrades to the
// UNREADABLE sentinel instead of failing the caller with a foreign exception.
// Equality checks treat an unreadable leaf as unequal (identical references
// still short-circuit first), so hostile input can only force a recompute or
// a miss — never a false "unchanged" verdict. Writes stay fail-fast: storing
// onto a frozen/unwritable node throws TypeError rather than pretending the
// cache was stored.

const UNREADABLE = Symbol('computed-cache:unreadable-value');
// Depth cap for ancestor freshness walks (see ensureAncestorsFresh): past
// this many ancestors we stop resolving and rely on the caller's own
// freshness check; bounded termination beats an unbounded stack walk.
const MAX_ANCESTOR_DEPTH = 512;
const MAX_VALUE_COMPARE_DEPTH = 32;

function safeGet(obj, key) {
  try {
    return obj[key];
  } catch {
    return UNREADABLE;
  }
}

function safeOwnKeys(obj) {
  try {
    return Object.keys(obj);
  } catch {
    return null;
  }
}

function safeHasOwn(obj, key) {
  try {
    return Object.prototype.hasOwnProperty.call(obj, key);
  } catch {
    return null;
  }
}

function safeIsArray(value) {
  try {
    return Array.isArray(value);
  } catch {
    return false;
  }
}

function safeString(value) {
  try {
    return String(value);
  } catch {
    return '';
  }
}

function safeOptions(options) {
  return options && typeof options === 'object' ? options : {};
}

function parentOf(node) {
  if (!node || (typeof node !== 'object' && typeof node !== 'function')) return null;
  const fromElement = safeGet(node, 'parentElement');
  if (fromElement && fromElement !== UNREADABLE) return fromElement;
  const fromNode = safeGet(node, 'parentNode');
  return fromNode && fromNode !== UNREADABLE ? fromNode : null;
}

function readOwnStringBag(bag) {
  const keys = safeOwnKeys(bag);
  if (keys === null) return '!unreadable';
  keys.sort();
  const entries = [];
  for (const key of keys) {
    const value = safeGet(bag, key);
    entries.push([key, value === UNREADABLE ? '!unreadable' : safeString(value)]);
  }
  return entries;
}

function selfClassState(node) {
  const rawAttr = safeGet(node, '_classAttr');
  const raw = rawAttr === UNREADABLE || rawAttr === undefined || rawAttr === null ? null : safeString(rawAttr);
  const classes = safeGet(node, '_classes');
  let tokens;
  if (typeof classes === 'string') {
    tokens = classes;
  } else if (classes !== undefined && classes !== null && classes !== UNREADABLE) {
    try {
      const iteratorFn = typeof classes === 'object' || typeof classes === 'function' ? classes[Symbol.iterator] : undefined;
      if (typeof iteratorFn === 'function') {
        const list = [];
        for (const token of classes) list.push(safeString(token));
        list.sort();
        tokens = list;
      } else {
        tokens = '!unreadable';
      }
    } catch {
      tokens = '!unreadable';
    }
  } else {
    const className = safeGet(node, 'className');
    tokens = typeof className === 'string' ? className : '';
  }
  return [raw, tokens];
}

function selfStyleState(node) {
  const style = safeGet(node, 'style');
  if (style === undefined || style === null) return [];
  if (style === UNREADABLE) return '!unreadable';
  if (typeof style !== 'object' && typeof style !== 'function') return safeString(style);
  const values = safeGet(style, '_values');
  if (values !== undefined && values !== null && values !== UNREADABLE
    && (typeof values === 'object' || typeof values === 'function')) {
    return ['values', readOwnStringBag(values)];
  }
  const keys = safeOwnKeys(style);
  if (keys === null) return '!unreadable';
  keys.sort();
  const entries = [];
  for (const key of keys) {
    if (key === 'node' || key === '_values') continue;
    const value = safeGet(style, key);
    if (value === UNREADABLE) {
      entries.push([key, '!unreadable']);
      continue;
    }
    const kind = typeof value;
    if (kind === 'string' || kind === 'number' || kind === 'boolean') entries.push([key, safeString(value)]);
  }
  return ['own', entries];
}

function selfAttrsState(node) {
  const attrs = safeGet(node, 'attrs');
  if (attrs === undefined || attrs === null) return [];
  if (attrs === UNREADABLE) return '!unreadable';
  if (typeof attrs !== 'object' && typeof attrs !== 'function') return safeString(attrs);
  return readOwnStringBag(attrs);
}

function selfIdState(node) {
  let id = safeGet(node, '_id');
  if (id === undefined || id === UNREADABLE) id = safeGet(node, 'id');
  if (id === UNREADABLE || id === undefined || id === null) return '';
  return safeString(id);
}

function selfHiddenState(node) {
  let hidden = safeGet(node, '_hidden');
  if (hidden === undefined || hidden === UNREADABLE) hidden = safeGet(node, 'hidden');
  if (hidden === UNREADABLE) return '!unreadable';
  return hidden === undefined || hidden === null ? 0 : (hidden ? 1 : 0);
}

function computeSelfSignature(node) {
  if (!node || (typeof node !== 'object' && typeof node !== 'function')) return '';
  const tag = safeGet(node, 'tagName');
  return JSON.stringify([
    tag === UNREADABLE || tag === undefined || tag === null ? '' : safeString(tag),
    selfIdState(node),
    selfHiddenState(node),
    selfClassState(node),
    selfStyleState(node),
    selfAttrsState(node),
  ]);
}

// Normalizes an inherited-props bag (Set / array / iterable / single name) to
// a snapshot array. Returns null when the bag cannot be enumerated; callers
// treat that as "changed" (inheritedComputedEqual) or fall back to the
// default set (resolveAndStore), never as "unchanged".
function normalizeInheritedProps(value) {
  if (value === null || value === undefined) return DEFAULT_INHERITED_PROPS;
  if (typeof value === 'string') return [value];
  try {
    if (value instanceof Set || safeIsArray(value)) return Array.from(value);
  } catch {
    return null;
  }
  try {
    const iteratorFn = safeGet(value, Symbol.iterator);
    if (typeof iteratorFn === 'function') return Array.from(value);
  } catch {
    return null;
  }
  return null;
}

function inheritedSetHas(setLike, key) {
  if (!setLike || setLike === UNREADABLE) return false;
  try {
    if (typeof setLike.has === 'function') return !!setLike.has(key);
    if (safeIsArray(setLike)) return setLike.includes(key);
    if (typeof setLike === 'object') return Object.prototype.hasOwnProperty.call(setLike, key);
    return false;
  } catch {
    return false;
  }
}

// inheritRev is an int32 revision counter: bump within range, wrap to 0 at
// the ceiling (stamp mismatch then forces descendants to recompute once),
// and sanitize NaN/Infinity/non-numeric revisions to a defined base.
function nextInheritRev(current) {
  const base = typeof current === 'number' && Number.isFinite(current) ? current : 0;
  const stepped = base + 1;
  if (stepped > 2147483647 || stepped < -2147483648) return 0;
  return stepped | 0;
}

// Shallow-copies enumerable own string keys through safeGet, skipping values
// whose accessor throws. Used where Object.assign would propagate a hostile
// getter from a caller-supplied options/spec bag.
function shallowCopyOptions(source) {
  const out = {};
  const keys = safeOwnKeys(source);
  if (keys === null) return out;
  for (const k of keys) {
    const v = safeGet(source, k);
    if (v !== UNREADABLE) out[k] = v;
  }
  return out;
}

function defaultParentVarsRef(node) {
  if (!node) return undefined;
  const parent = parentOf(node);
  if (!parent) return undefined;
  const computed = safeGet(parent, '_computed');
  let vars = computed && computed !== UNREADABLE ? safeGet(computed, '_vars') : undefined;
  if (!vars || vars === UNREADABLE) vars = safeGet(parent, '_vars');
  return vars === UNREADABLE || vars === undefined ? null : vars;
}

// Reads one meta dimension from an options bag. A throwing accessor or a
// throwing callback degrades the dimension to undefined (skipped), matching
// the long-standing "expected === undefined means no constraint" rule.
function optionMetaValue(options, key, node) {
  const raw = safeGet(options, key);
  if (raw === UNREADABLE) return undefined;
  if (typeof raw === 'function') {
    try {
      const value = raw(node);
      return value === UNREADABLE ? undefined : value;
    } catch {
      return undefined;
    }
  }
  return raw;
}

function expectedMetaFor(node, options = {}) {
  const opts = safeOptions(options);
  const ctxSig = optionMetaValue(opts, 'contextSignature', node);
  let ruleRev = optionMetaValue(opts, 'ruleRev', node);
  if (ruleRev === undefined) ruleRev = optionMetaValue(opts, 'rulesRev', node);
  if (ruleRev === undefined) {
    const activeRulesVersion = safeGet(opts, 'activeRulesVersion');
    ruleRev = activeRulesVersion === UNREADABLE ? undefined : activeRulesVersion;
  }
  const mediaEpoch = optionMetaValue(opts, 'mediaEpoch', node);
  const containerEpoch = optionMetaValue(opts, 'containerEpoch', node);
  // parentVarsRef (passed at get time) and inheritedVarsRef (passed at attach time) are
  // two names for ONE dimension. If neither is supplied, derive it from the parent node's
  // current `_vars` so attach/get never diverge by parameter name.
  let parentVarsRef = optionMetaValue(opts, 'parentVarsRef', node);
  if (parentVarsRef === undefined) parentVarsRef = optionMetaValue(opts, 'inheritedVarsRef', node);
  if (parentVarsRef === undefined) parentVarsRef = defaultParentVarsRef(node);
  return {
    contextSignature: ctxSig,
    ruleRev,
    mediaEpoch,
    containerEpoch,
    parentVarsRef,
  };
}

function stampOf(node, key, options) {
  if (!node) return undefined;
  const field = STAMP_FIELDS[key] || key;
  const direct = safeGet(node, field);
  if (direct === UNREADABLE) return UNREADABLE;
  if (direct !== undefined) return direct;
  const meta = safeGet(node, '_computedMeta');
  if (meta && (typeof meta === 'object' || typeof meta === 'function')) {
    const fromMeta = safeGet(meta, key);
    if (fromMeta === UNREADABLE) return UNREADABLE;
    if (fromMeta !== undefined) return fromMeta;
  }
  if (key === 'parentVarsRef') {
    const legacy = safeGet(node, '_computedInheritVarsRef');
    if (legacy === UNREADABLE) return UNREADABLE;
    if (legacy !== undefined) return legacy;
    // Legacy caches without a stored _computedParentVarsRef fall back to the parent
    // ref recorded at resolve time (tracked via WeakMap) or current parent _vars.
    try {
      if (lastResolvedParentVars.has(node)) return lastResolvedParentVars.get(node);
    } catch {
      // Primitive key: WeakMap throws; fall through to the default derivation.
    }
    return defaultParentVarsRef(node);
  }
  return undefined;
}

const lastResolvedParentVars = new WeakMap();

function writeStamp(node, key, value) {
  if (value === undefined) return;
  node[STAMP_FIELDS[key] || key] = value;
}

export function checkComputedFreshness(target, options = {}) {
  if (!target || (typeof target !== 'object' && typeof target !== 'function')) {
    return { fresh: false, stale: true, reasons: ['no-target'], mismatches: ['target'] };
  }
  const computed = safeGet(target, '_computed');
  if (computed === UNREADABLE || computed === null || computed === undefined) {
    return {
      fresh: false,
      stale: true,
      reasons: [computed === UNREADABLE ? 'unreadable-target' : 'missing-computed'],
      mismatches: [],
    };
  }
  const selfInvalid = safeGet(target, '_selfStyleInvalid');
  const computedInvalid = safeGet(target, '_computedInvalid');
  if (selfInvalid === UNREADABLE || computedInvalid === UNREADABLE || selfInvalid === true || computedInvalid === true) {
    return {
      fresh: false,
      stale: true,
      reasons: [selfInvalid === UNREADABLE || computedInvalid === UNREADABLE ? 'unreadable-target' : 'self-invalid'],
      mismatches: [],
    };
  }

  const expected = expectedMetaFor(target, options);
  const reasons = [];
  const mismatches = [];
  const recordedSelf = safeGet(target, SELF_SIGNATURE_FIELD);
  if (recordedSelf === UNREADABLE) {
    reasons.push('unreadable-target');
    mismatches.push('selfState');
  } else if (recordedSelf !== undefined && recordedSelf !== computeSelfSignature(target)) {
    reasons.push('meta:selfState');
    mismatches.push('selfState');
  }
  for (const key of META_KEYS) {
    const exp = expected[key];
    if (exp === undefined) continue;
    const actual = stampOf(target, key);
    if (actual !== exp) {
      reasons.push('meta:' + key);
      mismatches.push(key);
    }
  }

  const parent = parentOf(target);
  if (parent) {
    const parentRev = safeGet(parent, 'inheritRev');
    const recordedRev = safeGet(target, '_computedInheritRev');
    const parentRevIsNumber = typeof parentRev === 'number';
    if ((parentRevIsNumber || parentRev === UNREADABLE) && recordedRev !== undefined) {
      if (recordedRev !== parentRev) {
        reasons.push('parent-inheritRev');
        mismatches.push('inheritRev');
      }
    }
  }

  return { fresh: reasons.length === 0, stale: reasons.length !== 0, reasons, mismatches };
}

export function isComputedCacheStale(target, options = {}) {
  return !checkComputedFreshness(target, options).fresh;
}

function writeStampsFromOptions(node, options = {}) {
  const expected = expectedMetaFor(node, options);
  for (const key of META_KEYS) {
    if (expected[key] !== undefined) {
      writeStamp(node, key, expected[key]);
      if (key === 'parentVarsRef') {
        try {
          lastResolvedParentVars.set(node, expected[key]);
        } catch {
          // Non-object node key: the direct stamp above is still written.
        }
      }
    }
  }
  const explicitRev = safeGet(safeOptions(options), 'inheritRev');
  if (explicitRev !== undefined && explicitRev !== UNREADABLE) {
    writeStamp(node, 'inheritRev', explicitRev === null ? null : explicitRev);
  } else {
    const parent = parentOf(node);
    if (parent) {
      const parentRev = safeGet(parent, 'inheritRev');
      if (typeof parentRev === 'number') writeStamp(node, 'inheritRev', parentRev);
    }
  }
}

export function attachComputedCache(node, options = {}) {
  if (!node || (typeof node !== 'object' && typeof node !== 'function')) {
    throw new TypeError('attachComputedCache: node must be an object');
  }
  const opts = safeOptions(options);
  const provided = safeGet(opts, 'computed');
  let computed;
  if (provided !== UNREADABLE && provided !== undefined) {
    computed = provided;
  } else {
    const existing = safeGet(node, '_computed');
    computed = existing === UNREADABLE || existing === undefined ? null : existing;
  }
  node._computed = computed;
  node._computedStale = null;
  node._computedTouched = true;
  node._selfStyleInvalid = false;
  node._computedInvalid = false;
  node._computedInvalidReason = null;
  node._inheritDirtyCandidate = false;

  writeStampsFromOptions(node, opts);

  if (typeof safeGet(node, 'inheritRev') !== 'number') {
    const selfRev = safeGet(opts, 'selfInheritRev');
    node.inheritRev = typeof selfRev === 'number' && Number.isFinite(selfRev) ? selfRev | 0 : 0;
  }

  node[SELF_SIGNATURE_FIELD] = computeSelfSignature(node);

  if (safeGet(opts, 'freeze') === true && computed && typeof computed === 'object') {
    let frozen = true;
    try {
      frozen = Object.isFrozen(computed);
    } catch {
      frozen = true;
    }
    if (!frozen) {
      try {
        Object.freeze(computed);
      } catch {
        // Revoked proxy: nothing to freeze; the reference is still attached.
      }
    }
  }
  return computed;
}

// Compares an `important` bag by element membership. Only Set-like bags
// (`has` function) compare by membership; arrays/objects/strings compare by
// enumerated keys, exactly as before. A bag whose accessor throws (or whose
// `has` throws) compares unequal to anything but an identical reference,
// and a cyclic candidate cannot loop forever.
function sameStringSet(a, b) {
  if (a === b) return true;
  if (a === UNREADABLE || b === UNREADABLE) return false;
  const hasA = a ? safeGet(a, 'has') : UNREADABLE;
  const hasB = b ? safeGet(b, 'has') : UNREADABLE;
  if (hasA !== UNREADABLE && typeof hasA === 'function') {
    if (hasB === UNREADABLE || typeof hasB !== 'function') return false;
    let sizeA;
    try {
      sizeA = a.size;
    } catch {
      return false;
    }
    let sizeB;
    try {
      sizeB = b.size;
    } catch {
      return false;
    }
    if (sizeA !== sizeB) return false;
    try {
      for (const k of a) {
        if (!b.has(k)) return false;
      }
    } catch {
      return false;
    }
    return true;
  }
  const keysA = a ? safeOwnKeys(a) : [];
  const keysB = b ? safeOwnKeys(b) : [];
  if (keysA === null || keysB === null) return false;
  if (keysA.length !== keysB.length) return false;
  const setB = new Set(keysB);
  for (const k of keysA) if (!setB.has(k)) return false;
  return true;
}

function shallowValueEqual(a, b) {
  if (Object.is(a, b)) return true;
  if (!a || !b || a === UNREADABLE || b === UNREADABLE || typeof a !== 'object' || typeof b !== 'object') return false;
  const ka = safeOwnKeys(a);
  const kb = safeOwnKeys(b);
  if (ka === null || kb === null) return false;
  if (ka.length !== kb.length) return false;
  for (const k of ka) {
    const hasB = safeHasOwn(b, k);
    if (hasB === null || !hasB) return false;
    const va = safeGet(a, k);
    const vb = safeGet(b, k);
    if (va === UNREADABLE || vb === UNREADABLE || !Object.is(va, vb)) return false;
  }
  return true;
}

function valueEquals(a, b, depth = 0, seen = null) {
  if (Object.is(a, b)) return true;
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return false;
  if (depth > MAX_VALUE_COMPARE_DEPTH) return false;
  if (safeIsArray(a) && safeIsArray(b)) {
    // A revoked or accessor-promoted array exposes no trustworthy length.
    if (safeGet(a, 'length') !== safeGet(b, 'length')) return false;
    const la = safeGet(a, 'length');
    const lb = safeGet(b, 'length');
    if (typeof la !== 'number' || la < 0 || !Number.isFinite(la)) return false;
    const pairings = seen || new WeakMap();
    let partners = pairings.get(a);
    if (partners && partners.has(b)) return true;
    if (!partners) {
      partners = new WeakSet();
      pairings.set(a, partners);
    }
    partners.add(b);
    const result = (function compareElements() {
      let lenA;
      try {
        lenA = a.length;
      } catch {
        return false;
      }
      let lenB;
      try {
        lenB = b.length;
      } catch {
        return false;
      }
      if (lenA !== lenB) return false;
      for (let i = 0; i < lenA; i += 1) {
        let ea;
        try {
          ea = a[i];
        } catch {
          return false;
        }
        let eb;
        try {
          eb = b[i];
        } catch {
          return false;
        }
        if (!valueEquals(ea, eb, depth + 1, pairings)) return false;
      }
      return true;
    })();
    if (!result) partners.delete(b);
    return result;
  }
  return shallowValueEqual(a, b);
}

export function sameComputedValues(a, b) {
  if (a === b) return true;
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return false;
  const ka = safeOwnKeys(a);
  const kb = safeOwnKeys(b);
  if (ka === null || kb === null) return false;
  if (ka.length !== kb.length) return false;
  const vb = safeOwnKeys(b);
  if (vb === null) return false;
  const bKeys = new Set(vb);
  for (const k of ka) {
    if (!bKeys.has(k)) return false;
    const va = safeGet(a, k);
    const other = safeGet(b, k);
    if (va === UNREADABLE || other === UNREADABLE) return false;
    if (!valueEquals(va, other)) return false;
  }
  const importantA = safeGet(a, 'important');
  const importantB = safeGet(b, 'important');
  if (importantA === UNREADABLE || importantB === UNREADABLE) return false;
  if (!sameStringSet(importantA, importantB)) return false;
  const varsA = safeGet(a, '_vars');
  const varsB = safeGet(b, '_vars');
  if (varsA === UNREADABLE || varsB === UNREADABLE) return false;
  if (!!varsA !== !!varsB) return false;
  if (varsA && varsB && !shallowValueEqual(varsA, varsB)) return false;
  const inheritsA = safeGet(a, '_inheritsColor');
  const inheritsB = safeGet(b, '_inheritsColor');
  if (inheritsA === UNREADABLE || inheritsB === UNREADABLE) return false;
  if (inheritsA !== inheritsB) return false;
  const rawA = safeGet(a, '_currentColorRaw');
  const rawB = safeGet(b, '_currentColorRaw');
  if (rawA === UNREADABLE || rawB === UNREADABLE) return false;
  if ((rawA || null) !== (rawB || null) && !shallowValueEqual(rawA, rawB)) return false;
  return true;
}

export function inheritedComputedEqual(a, b, inheritedProps = DEFAULT_INHERITED_PROPS) {
  if (Object.is(a, b)) return true;
  if (a === b) return true;
  if (!a || !b) return false;
  const props = normalizeInheritedProps(inheritedProps);
  if (props === null) return false;
  for (const key of props) {
    const va = safeGet(a, key);
    const vb = safeGet(b, key);
    if (va === UNREADABLE || vb === UNREADABLE) return false;
    if (!Object.is(va, vb)) return false;
  }
  const varsA = safeGet(a, '_vars');
  const varsB = safeGet(b, '_vars');
  if (varsA === UNREADABLE || varsB === UNREADABLE) return false;
  if (!!varsA !== !!varsB) return false;
  if (varsA && varsB && !shallowValueEqual(varsA, varsB)) return false;
  const inheritsA = safeGet(a, '_inheritsColor');
  const inheritsB = safeGet(b, '_inheritsColor');
  if (inheritsA === UNREADABLE || inheritsB === UNREADABLE) return false;
  if ((inheritsA !== undefined || inheritsB !== undefined) && inheritsA !== inheritsB) return false;
  const rawA = safeGet(a, '_currentColorRaw');
  const rawB = safeGet(b, '_currentColorRaw');
  if (rawA === UNREADABLE || rawB === UNREADABLE) return false;
  if ((rawA || null) !== (rawB || null) && !shallowValueEqual(rawA, rawB)) return false;
  return true;
}

const READONLY_PROXY_CACHE = new WeakMap();

function readonlyViewOf(computed) {
  let wrapped;
  try {
    wrapped = READONLY_PROXY_CACHE.get(computed);
  } catch {
    wrapped = undefined;
  }
  if (!wrapped) {
    wrapped = new Proxy(computed, {
      set() { return false; },
      deleteProperty() { return false; },
      defineProperty() { return false; },
      setPrototypeOf() { return false; },
    });
    try {
      READONLY_PROXY_CACHE.set(computed, wrapped);
    } catch {
      // Revoked target: serve an uncached view.
    }
  }
  return wrapped;
}

function finalizeResult(node, options) {
  const computed = safeGet(node, '_computed');
  const opts = safeOptions(options);
  const wantsReadonly = safeGet(opts, 'readonly') === true
    || safeGet(opts, 'wrapReadonly') === true
    || safeGet(opts, 'wrap') === true;
  if (wantsReadonly && computed && typeof computed === 'object' && computed !== UNREADABLE) {
    let frozen = false;
    try {
      frozen = Object.isFrozen(computed);
    } catch {
      return computed;
    }
    if (!frozen) return readonlyViewOf(computed);
  }
  return computed;
}

export function ensureAncestorsFresh(target, hostResolveComputedStyle, options = {}) {
  const opts = safeOptions(options);
  if (safeGet(opts, 'ensureParentFresh') === false) return;
  if (!target || (typeof target !== 'object' && typeof target !== 'function')) return;
  const chain = [];
  let p = parentOf(target);
  const maxDepth = typeof safeGet(opts, 'maxAncestorDepth') === 'number' && Number.isFinite(safeGet(opts, 'maxAncestorDepth'))
    ? Math.min(4096, Math.max(0, Math.floor(safeGet(opts, 'maxAncestorDepth'))))
    : MAX_ANCESTOR_DEPTH;
  const seenAncestors = new Set();
  while (p && (typeof p === 'object' || typeof p === 'function') && chain.length < maxDepth && !seenAncestors.has(p)) {
    seenAncestors.add(p);
    chain.push(p);
    p = parentOf(p);
  }
  const ensureUntouched = safeGet(opts, 'ensureUntouchedAncestors') === true;
  for (let i = chain.length - 1; i >= 0; i -= 1) {
    const ancestor = chain[i];
    // Skip ancestors that have no cached `_computed` and were never touched by the bridge
    // (their host resolution may not use this hook at all). If `ensureUntouchedAncestors`
    // is explicitly true, also materialize untouched ancestors.
    const comp = safeGet(ancestor, '_computed');
    const rev = safeGet(ancestor, 'inheritRev');
    const untouchedUncached = (comp === null || comp === undefined)
      && !safeGet(ancestor, '_computedTouched')
      && safeGet(ancestor, '_selfStyleInvalid') !== true
      && safeGet(ancestor, '_computedInvalid') !== true
      && typeof rev !== 'number';
    if (untouchedUncached && !ensureUntouched) continue;
    // Let expectedMetaFor derive the ancestor's own parentVarsRef from ITS parent
    // (never carry child's parentVarsRef — which refers to this ancestor's _vars!).
    const ancestorOptions = shallowCopyOptions(opts);
    ancestorOptions.parentVarsRef = undefined;
    ancestorOptions.inheritedVarsRef = undefined;
    ancestorOptions.pseudoElement = undefined;
    if (isComputedCacheStale(ancestor, ancestorOptions)) {
      // Recurse via ensureAncestorsFresh already ordered root->leaf: parent at chain[i-1] is now fresh.
      resolveAndStore(ancestor, hostResolveComputedStyle, ancestorOptions);
    }
  }
}

function resolveAndStore(target, hostResolveComputedStyle, options) {
  const opts = safeOptions(options);
  const rawPrev = safeGet(target, '_computed');
  const prev = rawPrev === UNREADABLE || rawPrev === undefined ? null : rawPrev;
  const parent = parentOf(target);
  const parentRevBefore = parent ? safeGet(parent, 'inheritRev') : undefined;
  const prevParentInheritRev = typeof parentRevBefore === 'number' ? parentRevBefore : undefined;

  const next = hostResolveComputedStyle(target, opts);
  if (next === undefined) {
    throw new Error('getComputedStyleBridged: hostResolveComputedStyle returned undefined');
  }
  if (next === null || (typeof next !== 'object' && typeof next !== 'function')) {
    throw new TypeError('getComputedStyleBridged: hostResolveComputedStyle must return a computed-style object');
  }

  const rawInheritedProps = safeGet(opts, 'inheritedProps');
  const inheritedProps = rawInheritedProps === UNREADABLE
    ? DEFAULT_INHERITED_PROPS
    : (normalizeInheritedProps(rawInheritedProps) || DEFAULT_INHERITED_PROPS);

  const sameComputedHook = safeGet(opts, 'sameComputed');
  const sameInheritedHook = safeGet(opts, 'sameInherited');
  let chosen = next;
  if (prev && prev !== next) {
    let equal = false;
    if (typeof sameComputedHook === 'function') {
      try {
        equal = !!sameComputedHook(prev, next);
      } catch {
        equal = false;
      }
    } else if (sameComputedHook !== UNREADABLE && sameComputedHook !== undefined) {
      // A non-function override is a programmer error, not a silent recompute.
      throw new TypeError('getComputedStyleBridged: options.sameComputed must be a function');
    } else {
      equal = sameComputedValues(prev, next);
    }
    if (equal) chosen = prev;
  }

  const currentRev = safeGet(target, 'inheritRev');
  if (typeof currentRev !== 'number') {
    const initial = safeGet(opts, 'initialInheritRev');
    target.inheritRev = typeof initial === 'number' && Number.isFinite(initial) ? initial | 0 : 0;
  } else if (prev) {
    let inheritedChanged;
    if (typeof sameInheritedHook === 'function') {
      try {
        inheritedChanged = !sameInheritedHook(prev, chosen);
      } catch {
        inheritedChanged = true;
      }
    } else if (sameInheritedHook !== UNREADABLE && sameInheritedHook !== undefined) {
      throw new TypeError('getComputedStyleBridged: options.sameInherited must be a function');
    } else {
      inheritedChanged = !inheritedComputedEqual(prev, chosen, inheritedProps);
    }
    if (inheritedChanged) {
      target.inheritRev = nextInheritRev(currentRev);
    }
  }

  target._computed = chosen;
  target._computedStale = null;
  target._computedTouched = true;
  target._selfStyleInvalid = false;
  target._computedInvalid = false;
  target._computedInvalidReason = null;
  target._inheritDirtyCandidate = false;
  writeStampsFromOptions(target, opts);
  target._computedInheritRev = prevParentInheritRev !== undefined
    ? prevParentInheritRev
    : safeGet(target, 'inheritRev');
  target[SELF_SIGNATURE_FIELD] = computeSelfSignature(target);
  return safeGet(target, '_computed');
}

export function getComputedStyleBridged(target, hostResolveComputedStyle, options = {}) {
  if (!target || (typeof target !== 'object' && typeof target !== 'function')) {
    // Unlike shim.js:501 (which silently falls back to document root when .style is missing),
    // we never return another node's style for an invalid target.
    throw new TypeError('getComputedStyleBridged: target must be an Element-like object');
  }
  if (typeof hostResolveComputedStyle !== 'function') {
    throw new TypeError('getComputedStyleBridged: hostResolveComputedStyle must be a function');
  }
  const opts = safeOptions(options);
  // A throwing pseudoElement accessor degrades to "no pseudo-element" (the
  // normal element path), never a leaked accessor exception. The normal path
  // includes ensuring ancestors are fresh, so freshness must be decided
  // independently of pseudoElement readability: coupling them would serve a
  // stale child whose own stamps still match while its parent is dirty.
  const pseudoElement = safeGet(opts, 'pseudoElement');
  const ensureFresh = safeGet(opts, 'ensureParentFresh') !== false;

  // Pseudo-elements (::before/::after/::first-line) do not live in `_computed` on tree.js
  // (shim.js:503-517 handles them separately); pass straight through to the host.
  if (pseudoElement && pseudoElement !== UNREADABLE) {
    return hostResolveComputedStyle(target, opts);
  }

  // Crucial: ensure ancestors are fresh BEFORE checking the child's freshness.
  // If an ancestor is dirty it is resolved first here, which bumps its `inheritRev`
  // (when inherited values actually change) and refreshes its `_vars` reference — and
  // only THEN can the child's `_computedInheritRev` / parentVarsRef comparison tell
  // whether the child is still clean. Without this, a dirty-but-not-yet-resolved
  // parent returns stale inherited styles to children (review P1-1).
  const hasParent = !!parentOf(target);
  if (hasParent && ensureFresh) {
    ensureAncestorsFresh(target, hostResolveComputedStyle, opts);
  }

  const freshness = checkComputedFreshness(target, opts);
  if (freshness.fresh) {
    return finalizeResult(target, opts);
  }

  if (!hasParent && ensureFresh) {
    ensureAncestorsFresh(target, hostResolveComputedStyle, opts);
  }

  resolveAndStore(target, hostResolveComputedStyle, opts);
  return finalizeResult(target, opts);
}

export function invalidateComputedSelf(node, detail = {}) {
  if (!node || (typeof node !== 'object' && typeof node !== 'function')) return false;
  // Function-typed detail fields are not hostile accessors (accessors throw;
  // they do not return functions), so they follow normal JS semantics here:
  // truthy flags mark the node, and a non-string reason coerces to 'self' at
  // :800. Bail-out on function values would silently lose the invalidation.
  const bag = safeOptions(detail);
  const computed = safeGet(node, '_computed');
  if (computed === null && !safeGet(node, '_computedTouched')) {
    // Never materialized: nothing cached to invalidate.
    if (safeGet(bag, 'forceFlag')) node._selfStyleInvalid = true;
    return false;
  }
  node._selfStyleInvalid = true;
  node._computedInvalid = true;
  const reason = safeGet(bag, 'reason');
  node._computedInvalidReason = typeof reason === 'string' && reason !== '' ? reason : 'self';
  if (safeGet(bag, 'affectsInherited') || safeGet(bag, 'hasVar')) {
    node._inheritDirtyCandidate = true;
  }
  return true;
}

function nodeReferencesVar(node, varNames) {
  if (!node || (typeof node !== 'object' && typeof node !== 'function')) return false;
  if (!varNames || (safeIsArray(varNames) && varNames.length === 0)) return true;
  const names = safeIsArray(varNames) ? varNames : Array.from(varNames || []);
  if (names.length === 0) return true;
  const needles = names.map((name) => 'var(' + safeString(name));
  const needlesSpaced = names.map((name) => 'var( ' + safeString(name));
  const bags = [];
  const style = safeGet(node, 'style');
  if (style && style !== UNREADABLE) {
    const values = safeGet(style, '_values');
    if (values && values !== UNREADABLE && (typeof values === 'object' || typeof values === 'function')) bags.push(values);
  }
  const computed = safeGet(node, '_computed');
  if (computed && computed !== UNREADABLE && (typeof computed === 'object' || typeof computed === 'function')) bags.push(computed);
  const attrs = safeGet(node, 'attrs');
  if (attrs && attrs !== UNREADABLE) {
    const inline = safeGet(attrs, 'style');
    if (typeof inline === 'string') bags.push({ style: inline });
  }
  if (bags.length === 0) return false;
  for (const bag of bags) {
    const keys = safeOwnKeys(bag);
    if (keys === null) return true;
    for (const key of keys) {
      const v = safeGet(bag, key);
      if (v === UNREADABLE) return true;
      if (typeof v !== 'string' || v.indexOf('var(') === -1) continue;
      for (let i = 0; i < needles.length; i += 1) {
        if (v.indexOf(needles[i]) !== -1 || v.indexOf(needlesSpaced[i]) !== -1) return true;
      }
    }
  }
  return false;
}

function matchesSelectorBridged(node, selector, options) {
  if (!selector) return true;
  const opts = options && typeof options === 'object' ? options : {};
  const hook = safeGet(opts, 'matches');
  if (typeof hook === 'function') {
    try { return !!hook(node, selector); } catch { return true; }
  }
  const method = node && (typeof node === 'object' || typeof node === 'function') ? safeGet(node, 'matches') : null;
  if (typeof method === 'function') {
    try { return !!method.call(node, selector); } catch { return true; }
  }
  const hostMatches = safeGet(opts, 'matchesSelector');
  if (typeof hostMatches === 'function') {
    try { return !!hostMatches(node, selector); } catch { return true; }
  }
  return true;
}

function normalizeScopedSpec(reason, changes) {
  let spec = {};
  let label = 'scoped';
  let reasonIsObject = false;
  if (reason && typeof reason === 'object') {
    reasonIsObject = true;
    spec = shallowCopyOptions(reason);
    const rReason = safeGet(spec, 'reason');
    const rKind = safeGet(spec, 'kind');
    const rType = safeGet(spec, 'type');
    if (typeof rReason === 'string' && rReason !== '') label = rReason;
    else if (typeof rKind === 'string' && rKind !== '') label = rKind;
    else if (typeof rType === 'string' && rType !== '') label = rType;
  } else {
    label = typeof reason === 'string' ? reason : 'scoped';
    if (changes && typeof changes === 'object') spec = shallowCopyOptions(changes);
    else if (changes !== undefined && (label === 'context' || label === 'contextSignature')) spec.contextSignature = changes;
  }
  // A reason/kind/type field inside the changes bag is diagnostics only: the
  // caller's explicit string argument already fixed the label (base behavior),
  // so it must never re-scope an invalidation away from that argument. Only a
  // default 'scoped' label may still adopt the bag's reason.
  if (label === 'scoped') {
    const bagLabel = safeGet(spec, 'reason');
    const bagKind = safeGet(spec, 'kind');
    const bagType = safeGet(spec, 'type');
    if (typeof bagLabel === 'string' && bagLabel !== '') label = bagLabel;
    else if (typeof bagKind === 'string' && bagKind !== '') label = bagKind;
    else if (typeof bagType === 'string' && bagType !== '') label = bagType;
  }

  switch (label) {
    case 'rules':
    case 'rule':
    case 'ruleRev':
      if (spec.ruleRev === undefined && spec.newValue !== undefined) spec.ruleRev = spec.newValue;
      spec.onlyMismatch = spec.onlyMismatch !== false;
      spec.mismatchKeys = spec.mismatchKeys || ['ruleRev'];
      break;
    case 'media':
    case 'mediaEpoch':
      if (spec.mediaEpoch === undefined && spec.newValue !== undefined) spec.mediaEpoch = spec.newValue;
      spec.onlyMismatch = spec.onlyMismatch !== false;
      spec.mismatchKeys = spec.mismatchKeys || ['mediaEpoch'];
      break;
    case 'container':
    case 'containerEpoch':
      if (spec.containerEpoch === undefined && spec.newValue !== undefined) spec.containerEpoch = spec.newValue;
      spec.onlyMismatch = spec.onlyMismatch !== false;
      spec.mismatchKeys = spec.mismatchKeys || ['containerEpoch'];
      break;
    case 'context':
    case 'contextSignature':
      if (spec.contextSignature === undefined && spec.newValue !== undefined) spec.contextSignature = spec.newValue;
      spec.onlyMismatch = spec.onlyMismatch !== false;
      spec.mismatchKeys = spec.mismatchKeys || ['contextSignature'];
      break;
    case 'self':
    case 'self-style':
      spec.selfOnly = true;
      break;
    default:
      break;
  }
  return { spec, label };
}

export function invalidateComputedScoped(root, reason = 'scoped', changes = undefined) {
  if (!root || (typeof root !== 'object' && typeof root !== 'function')) {
    return { visited: 0, invalidated: 0, pruned: 0, affected: [], prunedNodes: [], reason: safeString(reason || 'scoped') };
  }

  const { spec, label } = normalizeScopedSpec(reason, changes);
  const mismatchKeys = safeIsArray(safeGet(spec, 'mismatchKeys'))
    ? safeGet(spec, 'mismatchKeys').filter((k) => META_KEYS.includes(k))
    : META_KEYS.filter((k) => safeGet(spec, k) !== undefined && safeGet(spec, k) !== UNREADABLE);
  const expectedMeta = expectedMetaFor(root, spec);
  const explicitMismatch = mismatchKeys.length > 0 && mismatchKeys.some(
    (k) => safeGet(spec, k) !== undefined && safeGet(spec, k) !== UNREADABLE || expectedMeta[k] !== undefined,
  );
  const onlyMismatch = safeGet(spec, 'onlyMismatch') !== false;
  const selfOnly = !!safeGet(spec, 'selfOnly');
  const respectBoundary = safeGet(spec, 'respectBoundary') !== false;
  const pruneUnrelatedVars = safeGet(spec, 'pruneUnrelatedVars') !== false;
  const markUntouched = safeGet(spec, 'markUntouched') === true;
  const stopAtRootBoundary = safeGet(spec, 'stopAtRootBoundary') === true;

  const affected = [];
  const prunedNodes = [];
  let visited = 0;
  let invalidated = 0;
  let prunedCount = 0;
  let skippedClean = 0;

  const pruneWhen = safeGet(spec, 'pruneWhen');
  const specBoundary = safeGet(spec, 'boundary');
  const boundaryFn = typeof pruneWhen === 'function' ? pruneWhen : (typeof specBoundary === 'function' ? specBoundary : null);
  const specBoundarySelector = safeGet(spec, 'boundarySelector');
  const boundarySelector = typeof specBoundary === 'string' ? specBoundary : (typeof specBoundarySelector === 'string' ? specBoundarySelector : specBoundarySelector);
  const isBoundary = (node, isRoot) => {
    if (isRoot && !stopAtRootBoundary) return false;
    if (!respectBoundary) return false;
    if (boundaryFn) {
      try { return !!boundaryFn(node); } catch { return false; }
    }
    if (boundarySelector && !isRoot) {
      return matchesSelectorBridged(node, boundarySelector, spec);
    }
    return false;
  };

  const specProperty = safeGet(spec, 'property');
  const nonInheritedOnly = selfOnly || safeGet(spec, 'affectsInherited') === false || safeGet(spec, 'inherited') === false
    || (typeof specProperty === 'string' && specProperty !== '' && isNonInheritedProp(specProperty, spec));

  const varNames = [];
  const rawVarNames = safeGet(spec, 'varNames');
  // A revoked-proxy varNames bag throws on ANY property read (including the
  // Symbol.iterator probe below), so the whole collection stays inside one
  // guard and degrades to spec.variable/varName instead of leaking.
  const collectVarNames = () => {
    try {
      if (safeIsArray(rawVarNames)) {
        for (const v of rawVarNames) varNames.push(safeString(v));
      } else if (rawVarNames) {
        const iteratorFn = safeGet(rawVarNames, Symbol.iterator);
        if (typeof iteratorFn === 'function') {
          for (const v of rawVarNames) varNames.push(safeString(v));
        }
      }
    } catch {
      // Non-enumerable var bag: degrade to spec.variable/varName below.
    }
  };
  collectVarNames();
  const specVariable = safeGet(spec, 'variable');
  const specVarName = safeGet(spec, 'varName');
  if (typeof specVariable === 'string') varNames.push(specVariable);
  if (typeof specVarName === 'string') varNames.push(specVarName);
  if (typeof specProperty === 'string' && specProperty.startsWith('--')) varNames.push(specProperty);

  const dependsOnVarFn = safeGet(spec, 'dependsOnVar');
  const predicateFn = safeGet(spec, 'predicate');
  const selectorValue = safeGet(spec, 'selector');
  const shouldInvalidateNode = (node) => {
    if (selfOnly && node !== root) return false;
    if (typeof predicateFn === 'function') {
      try {
        return !!predicateFn(node);
      } catch {
        return true;
      }
    }
    if (selectorValue) {
      if (!matchesSelectorBridged(node, selectorValue, spec)) return false;
    }
    if (mismatchKeys.length > 0 && onlyMismatch) {
      const expected = expectedMetaFor(node, spec);
      if (!explicitMismatch) {
        // Epoch-dimension invalidation without a specific target epoch value:
        // touch only nodes that participate in that dimension (e.g. have mediaEpoch stamp).
        let participates = false;
        for (const key of mismatchKeys) {
          const st = stampOf(node, key);
          if (st !== undefined && st !== null && st !== UNREADABLE) participates = true;
          if (key === 'mediaEpoch' && safeGet(node, 'mediaIndependent') === true) participates = false;
          if (key === 'containerEpoch' && safeGet(node, 'containerIndependent') === true) participates = false;
        }
        if (!participates && node !== root) return false;
      } else {
        let mismatch = false;
        for (const key of mismatchKeys) {
          if (expected[key] === undefined) continue;
          if (stampOf(node, key) !== expected[key]) { mismatch = true; break; }
        }
        if (!mismatch) return false;
      }
    }
    if (varNames.length > 0 && node !== root) {
      if (typeof dependsOnVarFn === 'function') {
        let used = false;
        for (const vn of varNames) {
          try {
            if (dependsOnVarFn(node, vn)) { used = true; break; }
          } catch {
            used = true;
            break;
          }
        }
        if (!used) return false;
      } else if (!nodeReferencesVar(node, varNames)) {
        return false;
      }
    }
    return true;
  };

  const mark = (node) => {
    if (safeGet(node, '_computed') !== null
      || !!safeGet(node, '_computedTouched')
      || markUntouched) {
      node._selfStyleInvalid = true;
      node._computedInvalid = true;
      node._computedInvalidReason = label;
      if (varNames.length > 0) node._inheritDirtyCandidate = true;
      invalidated += 1;
      affected.push(node);
    }
  };

  const stack = [root];
  const queued = new Set([root]);
  const childrenOf = (node) => {
    const out = [];
    const children = safeGet(node, '_children');
    if (safeIsArray(children)) {
      const snapshot = [];
      try {
        // Snapshot cap: hostile/degenerate child lists are truncated rather
        // than materialized without bound; traversal then covers a prefix.
        const count = Math.min(safeGet(children, 'length') || 0, 1000000);
        for (let i = 0; i < count; i += 1) snapshot.push(safeGet(children, i));
      } catch {
        return out;
      }
      for (let i = snapshot.length - 1; i >= 0; i -= 1) {
        const child = snapshot[i];
        if (child && child !== UNREADABLE && safeGet(child, '_pseudo') !== true) out.push(child);
      }
      return out;
    }
    const legacy = safeGet(node, 'children');
    if (legacy && (typeof legacy === 'object' || typeof legacy === 'function') && legacy !== UNREADABLE) {
      if (safeIsArray(legacy)) {
        const snapshot = [];
        try {
          const count = Math.min(safeGet(legacy, 'length') || 0, 1000000);
          for (let i = 0; i < count; i += 1) snapshot.push(safeGet(legacy, i));
        } catch {
          return out;
        }
        for (let i = snapshot.length - 1; i >= 0; i -= 1) {
          const child = snapshot[i];
          if (child && child !== UNREADABLE) out.push(child);
        }
      } else {
        try {
          const countRaw = safeGet(legacy, 'length');
          const count = typeof countRaw === 'number' && Number.isFinite(countRaw) ? Math.min(countRaw, 1000000) : 0;
          const snapshot = [];
          for (let i = 0; i < count; i += 1) snapshot.push(safeGet(legacy, i));
          for (let i = snapshot.length - 1; i >= 0; i -= 1) {
            const child = snapshot[i];
            if (child && child !== UNREADABLE) out.push(child);
          }
        } catch {
          // Non-indexable children bag: no descent.
        }
      }
    }
    return out;
  };
  const countBranches = (node, directChildren) => {
    let count = 0;
    const localSeen = new Set();
    const localStack = directChildren.slice();
    while (localStack.length > 0) {
      const current = localStack.pop();
      if (!current || localSeen.has(current)) continue;
      localSeen.add(current);
      count += 1;
      for (const child of childrenOf(current)) {
        if (!localSeen.has(child)) localStack.push(child);
      }
    }
    return count;
  };
  while (stack.length > 0) {
    const node = stack.pop();
    if (!node) continue;
    visited += 1;

    if (shouldInvalidateNode(node)) mark(node);
    else skippedClean += 1;

    const directChildren = childrenOf(node);

    if (nonInheritedOnly) {
      prunedCount += countBranches(node, directChildren);
      continue;
    }

    if (isBoundary(node, node === root)) {
      prunedCount += countBranches(node, directChildren);
      prunedNodes.push(node);
      continue;
    }

    // Variable-scoped pruning: do not descend into a branch that cannot consume the var.
    if (varNames.length > 0 && node !== root && pruneUnrelatedVars) {
      const dependsFn = safeGet(spec, 'dependsOnVar');
      const subtreeUsesVar = branchUsesVar(node, varNames, spec, dependsFn);
      if (!subtreeUsesVar) {
        prunedCount += countBranches(node, directChildren);
        prunedNodes.push(node);
        continue;
      }
    }

    for (const child of directChildren) {
      if (queued.has(child)) continue;
      queued.add(child);
      stack.push(child);
    }
  }

  return {
    visited,
    invalidated,
    skippedClean,
    pruned: prunedCount,
    affected,
    prunedNodes,
    reason: label,
  };
}

function isNonInheritedProp(prop, spec) {
  if (typeof prop !== 'string' || prop === '') return false;
  if (prop.startsWith('--')) return false;
  try {
    const kebab = prop.replace(/[A-Z]/g, (c) => '-' + c.toLowerCase());
    const camel = kebab.replace(/-([a-z])/g, (_, c) => c.toUpperCase());
    const rawSet = spec && typeof spec === 'object' ? safeGet(spec, 'inheritedProps') : undefined;
    const set = normalizeInheritedProps(rawSet === UNREADABLE ? null : rawSet) || DEFAULT_INHERITED_PROPS;
    return !inheritedSetHas(set, camel) && !inheritedSetHas(set, prop);
  } catch {
    return false;
  }
}

function branchUsesVar(node, varNames, spec, dependsOnVarFn = undefined) {
  if (nodeReferencesVar(node, varNames)) return true;
  const dependsFn = dependsOnVarFn !== undefined ? dependsOnVarFn : safeGet(spec, 'dependsOnVar');
  const conservative = !(spec && safeGet(spec, 'conservativeVarBranches') === false);
  if (typeof dependsFn === 'function' && conservative) return true;
  const seen = new Set();
  const pending = [node];
  while (pending.length > 0) {
    const current = pending.pop();
    if (!current || current === UNREADABLE || seen.has(current)) continue;
    seen.add(current);
    if (current !== node && nodeReferencesVar(current, varNames)) return true;
    const children = safeGet(current, '_children');
    if (safeIsArray(children)) {
      const count = typeof safeGet(children, 'length') === 'number' ? safeGet(children, 'length') : 0;
      for (let i = Math.min(count, 1000000) - 1; i >= 0; i -= 1) {
        const child = safeGet(children, i);
        if (child && child !== UNREADABLE && safeGet(child, '_pseudo') !== true) pending.push(child);
      }
    }
  }
  return false;
}

function childrenListOf(node) {
  const out = [];
  if (!node) return out;
  const children = safeGet(node, '_children');
  if (safeIsArray(children)) {
    const count = typeof safeGet(children, 'length') === 'number' ? safeGet(children, 'length') : 0;
    for (let i = 0; i < Math.min(count, 1000000); i += 1) {
      const child = safeGet(children, i);
      if (child && child !== UNREADABLE && safeGet(child, '_pseudo') !== true) out.push(child);
    }
    return out;
  }
  const legacy = safeGet(node, 'children');
  if (legacy && (typeof legacy === 'object' || typeof legacy === 'function') && safeIsArray(legacy)) {
    const count = typeof safeGet(legacy, 'length') === 'number' ? safeGet(legacy, 'length') : 0;
    for (let i = 0; i < Math.min(count, 1000000); i += 1) {
      const child = safeGet(legacy, i);
      if (child && child !== UNREADABLE) out.push(child);
    }
  }
  return out;
}

function countChildBranches(node) {
  let count = 0;
  const seen = new Set();
  const pending = childrenListOf(node);
  while (pending.length > 0) {
    const current = pending.pop();
    if (!current || seen.has(current)) continue;
    seen.add(current);
    count += 1;
    for (const child of childrenListOf(current)) pending.push(child);
  }
  return count;
}
