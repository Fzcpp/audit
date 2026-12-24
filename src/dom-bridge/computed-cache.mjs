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
//   contextSignature/ruleRev/mediaEpoch/containerEpoch/parentVarsRef and no self
//   invalid flag is set. On miss it first makes ancestors fresh (so parent inheritance
//   is never read from a stale `_computed`), re-resolves via `hostResolveComputedStyle`,
//   writes back, preserves the old reference if values are identical, and only bumps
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

function firstDefined(...values) {
  for (const v of values) if (v !== undefined) return v;
  return undefined;
}

function defaultParentVarsRef(node) {
  if (!node) return undefined;
  const parent = node.parentElement || node.parentNode || null;
  if (!parent) return undefined;
  const vars = parent._computed && parent._computed._vars ? parent._computed._vars : parent._vars;
  return vars !== undefined ? vars : null;
}

function expectedMetaFor(node, options = {}) {
  const ctxSig = typeof options.contextSignature === 'function'
    ? options.contextSignature(node)
    : options.contextSignature;
  const ruleRev = firstDefined(
    typeof options.ruleRev === 'function' ? options.ruleRev(node) : options.ruleRev,
    typeof options.rulesRev === 'function' ? options.rulesRev(node) : options.rulesRev,
    options.activeRulesVersion,
  );
  const mediaEpoch = typeof options.mediaEpoch === 'function' ? options.mediaEpoch(node) : options.mediaEpoch;
  const containerEpoch = typeof options.containerEpoch === 'function' ? options.containerEpoch(node) : options.containerEpoch;
  // parentVarsRef (passed at get time) and inheritedVarsRef (passed at attach time) are
  // two names for ONE dimension. If neither is supplied, derive it from the parent node's
  // current `_vars` so attach/get never diverge by parameter name.
  let parentVarsRef = firstDefined(
    typeof options.parentVarsRef === 'function' ? options.parentVarsRef(node) : options.parentVarsRef,
    typeof options.inheritedVarsRef === 'function' ? options.inheritedVarsRef(node) : options.inheritedVarsRef,
  );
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
  if (node[field] !== undefined) return node[field];
  if (node._computedMeta && typeof node._computedMeta === 'object' && node._computedMeta[key] !== undefined) {
    return node._computedMeta[key];
  }
  if (key === 'parentVarsRef') {
    if (node._computedInheritVarsRef !== undefined) return node._computedInheritVarsRef;
    // Legacy caches without a stored _computedParentVarsRef fall back to the parent
    // ref recorded at resolve time (tracked via WeakMap) or current parent _vars.
    if (lastResolvedParentVars.has(node)) return lastResolvedParentVars.get(node);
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
  if (!target || typeof target !== 'object') {
    return { fresh: false, stale: true, reasons: ['no-target'], mismatches: ['target'] };
  }
  if (target._computed === null || target._computed === undefined) {
    return { fresh: false, stale: true, reasons: ['missing-computed'], mismatches: [] };
  }
  if (target._selfStyleInvalid === true || target._computedInvalid === true) {
    return { fresh: false, stale: true, reasons: ['self-invalid'], mismatches: [] };
  }

  const expected = expectedMetaFor(target, options);
  const reasons = [];
  const mismatches = [];
  for (const key of META_KEYS) {
    const exp = expected[key];
    if (exp === undefined) continue;
    const actual = stampOf(target, key);
    if (actual !== exp) {
      reasons.push('meta:' + key);
      mismatches.push(key);
    }
  }

  const parent = target.parentElement || target.parentNode || null;
  if (parent && typeof parent.inheritRev === 'number' && target._computedInheritRev !== undefined) {
    if (target._computedInheritRev !== parent.inheritRev) {
      reasons.push('parent-inheritRev');
      mismatches.push('inheritRev');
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
      if (key === 'parentVarsRef') lastResolvedParentVars.set(node, expected[key]);
    }
  }
  if (options.inheritRev !== undefined) {
    writeStamp(node, 'inheritRev', options.inheritRev);
  } else {
    const parent = node.parentElement || node.parentNode || null;
    if (parent && typeof parent.inheritRev === 'number') {
      writeStamp(node, 'inheritRev', parent.inheritRev);
    }
  }
}

export function attachComputedCache(node, options = {}) {
  if (!node || typeof node !== 'object') {
    throw new TypeError('attachComputedCache: node must be an object');
  }
  const computed = options.computed !== undefined
    ? options.computed
    : (node._computed !== undefined ? node._computed : null);
  node._computed = computed;
  node._computedStale = null;
  node._computedTouched = true;
  node._selfStyleInvalid = false;
  node._computedInvalid = false;
  node._computedInvalidReason = null;
  node._inheritDirtyCandidate = false;

  writeStampsFromOptions(node, options);

  if (typeof node.inheritRev !== 'number') {
    node.inheritRev = Number.isFinite(options.selfInheritRev) ? options.selfInheritRev : 0;
  }

  if (options.freeze === true && computed && typeof computed === 'object' && !Object.isFrozen(computed)) {
    Object.freeze(computed);
  }
  return computed;
}

function sameStringSet(a, b) {
  if (a === b) return true;
  const sa = a && typeof a.has === 'function' ? a : new Set(a ? Object.keys(a) : []);
  const sb = b && typeof b.has === 'function' ? b : new Set(b ? Object.keys(b) : []);
  if (sa.size !== sb.size) return false;
  for (const k of sa) if (!sb.has(k)) return false;
  return true;
}

function shallowValueEqual(a, b) {
  if (Object.is(a, b)) return true;
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return false;
  const ka = Object.keys(a);
  const kb = Object.keys(b);
  if (ka.length !== kb.length) return false;
  for (const k of ka) {
    if (!Object.prototype.hasOwnProperty.call(b, k) || a[k] !== b[k]) return false;
  }
  return true;
}

function valueEquals(a, b) {
  if (Object.is(a, b)) return true;
  if (Array.isArray(a) && Array.isArray(b)) {
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i += 1) if (!valueEquals(a[i], b[i])) return false;
    return true;
  }
  if (a && b && typeof a === 'object' && typeof b === 'object') return shallowValueEqual(a, b);
  return false;
}

export function sameComputedValues(a, b) {
  if (a === b) return true;
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return false;
  const ka = Object.keys(a);
  const kb = Object.keys(b);
  if (ka.length !== kb.length) return false;
  for (const k of ka) {
    if (!Object.prototype.hasOwnProperty.call(b, k)) return false;
    if (!valueEquals(a[k], b[k])) return false;
  }
  if (!sameStringSet(a.important, b.important)) return false;
  if (!!a._vars !== !!b._vars) return false;
  if (a._vars && b._vars && !shallowValueEqual(a._vars, b._vars)) return false;
  if (a._inheritsColor !== b._inheritsColor) return false;
  if ((a._currentColorRaw || null) !== (b._currentColorRaw || null)) {
    if (!shallowValueEqual(a._currentColorRaw, b._currentColorRaw)) return false;
  }
  return true;
}

export function inheritedComputedEqual(a, b, inheritedProps = DEFAULT_INHERITED_PROPS) {
  if (a === b) return true;
  if (!a || !b) return false;
  for (const key of inheritedProps) {
    if (a[key] !== b[key]) return false;
  }
  if (!!a._vars !== !!b._vars) return false;
  if (a._vars && b._vars && !shallowValueEqual(a._vars, b._vars)) return false;
  if ((a._inheritsColor !== undefined || b._inheritsColor !== undefined) && a._inheritsColor !== b._inheritsColor) return false;
  if ((a._currentColorRaw || null) !== (b._currentColorRaw || null) && !shallowValueEqual(a._currentColorRaw, b._currentColorRaw)) return false;
  return true;
}

const READONLY_PROXY_CACHE = new WeakMap();

function readonlyViewOf(computed) {
  let wrapped = READONLY_PROXY_CACHE.get(computed);
  if (!wrapped) {
    wrapped = new Proxy(computed, {
      set() { return false; },
      deleteProperty() { return false; },
      defineProperty() { return false; },
      setPrototypeOf() { return false; },
    });
    READONLY_PROXY_CACHE.set(computed, wrapped);
  }
  return wrapped;
}

function finalizeResult(node, options) {
  const computed = node._computed;
  if ((options.readonly || options.wrapReadonly || options.wrap) === true && computed && typeof computed === 'object' && !Object.isFrozen(computed)) {
    return readonlyViewOf(computed);
  }
  return computed;
}

export function ensureAncestorsFresh(target, hostResolveComputedStyle, options = {}) {
  if (options.ensureParentFresh === false) return;
  const chain = [];
  let p = target.parentElement || target.parentNode || null;
  while (p) {
    chain.push(p);
    p = p.parentElement || p.parentNode || null;
  }
  for (let i = chain.length - 1; i >= 0; i -= 1) {
    const ancestor = chain[i];
    // Skip ancestors that have no cached `_computed` and were never touched by the bridge
    // (their host resolution may not use this hook at all). If `ensureUntouchedAncestors`
    // is explicitly true, also materialize untouched ancestors.
    const untouchedUncached = ancestor._computed == null && !ancestor._computedTouched
      && ancestor._selfStyleInvalid !== true && ancestor._computedInvalid !== true
      && typeof ancestor.inheritRev !== 'number';
    if (untouchedUncached && options.ensureUntouchedAncestors !== true) continue;
    // Let expectedMetaFor derive the ancestor's own parentVarsRef from ITS parent
    // (never carry child's parentVarsRef — which refers to this ancestor's _vars!).
    const ancestorOptions = Object.assign({}, options, {
      parentVarsRef: undefined,
      inheritedVarsRef: undefined,
      pseudoElement: undefined,
    });
    const checkOpts = ancestorOptions;
    if (isComputedCacheStale(ancestor, checkOpts)) {
      // Recurse via ensureAncestorsFresh already ordered root->leaf: parent at chain[i-1] is now fresh.
      resolveAndStore(ancestor, hostResolveComputedStyle, ancestorOptions);
    }
  }
}

function resolveAndStore(target, hostResolveComputedStyle, options) {
  const prev = target._computed || null;
  const parent = target.parentElement || target.parentNode || null;
  const prevParentInheritRev = parent && typeof parent.inheritRev === 'number' ? parent.inheritRev : undefined;

  const next = hostResolveComputedStyle(target, options);
  if (next === undefined) {
    throw new Error('getComputedStyleBridged: hostResolveComputedStyle returned undefined');
  }

  const inheritedProps = options.inheritedProps || DEFAULT_INHERITED_PROPS;
  let chosen = next;
  if (prev && next && prev !== next) {
    const equal = options.sameComputed ? options.sameComputed(prev, next) : sameComputedValues(prev, next);
    if (equal) chosen = prev;
  }

  if (typeof target.inheritRev !== 'number') {
    target.inheritRev = Number.isFinite(options.initialInheritRev) ? options.initialInheritRev : 0;
  } else if (prev) {
    const inheritedChanged = !(options.sameInherited ? options.sameInherited(prev, chosen) : inheritedComputedEqual(prev, chosen, inheritedProps));
    if (inheritedChanged) {
      target.inheritRev = (target.inheritRev + 1) | 0;
    }
  }

  target._computed = chosen;
  target._computedStale = null;
  target._computedTouched = true;
  target._selfStyleInvalid = false;
  target._computedInvalid = false;
  target._computedInvalidReason = null;
  target._inheritDirtyCandidate = false;
  writeStampsFromOptions(target, options);
  if (prevParentInheritRev !== undefined) {
    target._computedInheritRev = prevParentInheritRev;
  } else {
    target._computedInheritRev = target.inheritRev;
  }
  return target._computed;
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

  // Pseudo-elements (::before/::after/::first-line) do not live in `_computed` on tree.js
  // (shim.js:503-517 handles them separately); pass straight through to the host.
  if (options.pseudoElement) {
    return hostResolveComputedStyle(target, options);
  }

  // Crucial: ensure ancestors are fresh BEFORE checking the child's freshness.
  // If an ancestor is dirty it is resolved first here, which bumps its `inheritRev`
  // (when inherited values actually change) and refreshes its `_vars` reference — and
  // only THEN can the child's `_computedInheritRev` / parentVarsRef comparison tell
  // whether the child is still clean. Without this, a dirty-but-not-yet-resolved
  // parent returns stale inherited styles to children (review P1-1).
  const hasParent = !!(target.parentElement || target.parentNode);
  if (hasParent && options.ensureParentFresh !== false) {
    ensureAncestorsFresh(target, hostResolveComputedStyle, options);
  }

  const freshness = checkComputedFreshness(target, options);
  if (freshness.fresh) {
    return finalizeResult(target, options);
  }

  if (!hasParent && options.ensureParentFresh !== false) {
    ensureAncestorsFresh(target, hostResolveComputedStyle, options);
  }

  resolveAndStore(target, hostResolveComputedStyle, options);
  return finalizeResult(target, options);
}

export function invalidateComputedSelf(node, detail = {}) {
  if (!node || typeof node !== 'object') return false;
  if (node._computed === null && !node._computedTouched) {
    // Never materialized: nothing cached to invalidate.
    if (detail.forceFlag) node._selfStyleInvalid = true;
    return false;
  }
  node._selfStyleInvalid = true;
  node._computedInvalid = true;
  node._computedInvalidReason = detail.reason || 'self';
  if (detail.affectsInherited || detail.hasVar) {
    node._inheritDirtyCandidate = true;
  }
  return true;
}

function nodeReferencesVar(node, varNames) {
  if (!varNames || varNames.length === 0) return true;
  const bags = [];
  if (node.style && node.style._values) bags.push(node.style._values);
  if (node._computed) bags.push(node._computed);
  if (node.attrs && typeof node.attrs.style === 'string') bags.push({ style: node.attrs.style });
  if (bags.length === 0) return false;
  const needles = varNames.map((name) => 'var(' + String(name));
  const needlesSpaced = varNames.map((name) => 'var( ' + String(name));
  for (const bag of bags) {
    for (const key of Object.keys(bag)) {
      const v = bag[key];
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
  if (typeof options.matches === 'function') {
    try { return !!options.matches(node, selector); } catch { return true; }
  }
  if (node && typeof node.matches === 'function') {
    try { return !!node.matches(selector); } catch { return true; }
  }
  return true;
}

function normalizeScopedSpec(reason, changes) {
  let spec = {};
  let label = 'scoped';
  if (reason && typeof reason === 'object') {
    spec = Object.assign({}, reason);
    label = spec.reason || spec.kind || spec.type || 'scoped';
  } else {
    label = typeof reason === 'string' ? reason : 'scoped';
    if (changes && typeof changes === 'object') spec = Object.assign({}, changes);
    else if (changes !== undefined && (label === 'context' || label === 'contextSignature')) spec.contextSignature = changes;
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
  if (!root || typeof root !== 'object') {
    return { visited: 0, invalidated: 0, pruned: 0, affected: [], prunedNodes: [], reason: String(reason || 'scoped') };
  }

  const { spec, label } = normalizeScopedSpec(reason, changes);
  const mismatchKeys = Array.isArray(spec.mismatchKeys)
    ? spec.mismatchKeys
    : META_KEYS.filter((k) => spec[k] !== undefined);
  const expectedMeta = expectedMetaFor(root, spec);
  const explicitMismatch = mismatchKeys.length > 0 && mismatchKeys.some((k) => spec[k] !== undefined || expectedMeta[k] !== undefined);

  const affected = [];
  const prunedNodes = [];
  let visited = 0;
  let invalidated = 0;
  let prunedCount = 0;
  let skippedClean = 0;

  const boundaryFn = typeof spec.pruneWhen === 'function'
    ? spec.pruneWhen
    : (typeof spec.boundary === 'function' ? spec.boundary : (spec.boundary === true ? null : null));
  const boundarySelector = typeof spec.boundary === 'string' ? spec.boundary : spec.boundarySelector;
  const isBoundary = (node, isRoot) => {
    if (isRoot && spec.stopAtRootBoundary !== true) return false;
    if (spec.respectBoundary === false) return false;
    if (boundaryFn) {
      try { return !!boundaryFn(node); } catch { return false; }
    }
    if (boundarySelector && !isRoot) {
      return matchesSelectorBridged(node, boundarySelector, spec);
    }
    return false;
  };

  const nonInheritedOnly = spec.selfOnly || spec.affectsInherited === false || spec.inherited === false
    || (typeof spec.property === 'string' && isNonInheritedProp(spec.property, spec));

  const varNames = [];
  if (Array.isArray(spec.varNames)) varNames.push(...spec.varNames.map(String));
  else if (spec.varNames instanceof Set) for (const v of spec.varNames) varNames.push(String(v));
  if (typeof spec.variable === 'string') varNames.push(spec.variable);
  if (typeof spec.varName === 'string') varNames.push(spec.varName);
  if (typeof spec.property === 'string' && spec.property.startsWith('--')) varNames.push(spec.property);

  const shouldInvalidateNode = (node) => {
    if (spec.selfOnly && node !== root) return false;
    if (typeof spec.predicate === 'function') {
      return !!spec.predicate(node);
    }
    if (spec.selector) {
      if (!matchesSelectorBridged(node, spec.selector, spec)) return false;
    }
    if (mismatchKeys.length > 0 && spec.onlyMismatch !== false) {
      const expected = expectedMetaFor(node, spec);
      if (!explicitMismatch) {
        // Epoch-dimension invalidation without a specific target epoch value:
        // touch only nodes that participate in that dimension (e.g. have mediaEpoch stamp).
        let participates = false;
        for (const key of mismatchKeys) {
          const st = stampOf(node, key);
          if (st !== undefined && st !== null) participates = true;
          if (key === 'mediaEpoch' && node.mediaIndependent === true) participates = false;
          if (key === 'containerEpoch' && node.containerIndependent === true) participates = false;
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
      if (typeof spec.dependsOnVar === 'function') {
        let used = false;
        for (const vn of varNames) {
          if (spec.dependsOnVar(node, vn)) { used = true; break; }
        }
        if (!used) return false;
      } else if (!nodeReferencesVar(node, varNames)) {
        return false;
      }
    }
    return true;
  };

  const mark = (node) => {
    if (node._computed !== null || node._computedTouched || spec.markUntouched === true) {
      node._selfStyleInvalid = true;
      node._computedInvalid = true;
      node._computedInvalidReason = label;
      if (varNames.length > 0 || nonInheritedOnly === false) {
        if (varNames.length > 0) node._inheritDirtyCandidate = true;
      }
      invalidated += 1;
      affected.push(node);
    }
  };

  const stack = [root];
  while (stack.length > 0) {
    const node = stack.pop();
    if (!node) continue;
    visited += 1;

    if (shouldInvalidateNode(node)) mark(node);
    else skippedClean += 1;

    if (nonInheritedOnly) {
      prunedCount += countChildBranches(node);
      continue;
    }

    if (isBoundary(node, node === root)) {
      prunedCount += countChildBranches(node);
      prunedNodes.push(node);
      continue;
    }

    // Variable-scoped pruning: do not descend into a branch that cannot consume the var.
    if (varNames.length > 0 && node !== root && spec.pruneUnrelatedVars !== false) {
      const subtreeUsesVar = branchUsesVar(node, varNames, spec);
      if (!subtreeUsesVar) {
        prunedCount += countChildBranches(node);
        prunedNodes.push(node);
        continue;
      }
    }

    const children = node._children;
    if (Array.isArray(children)) {
      for (let i = children.length - 1; i >= 0; i -= 1) {
        if (children[i] && !children[i]._pseudo) stack.push(children[i]);
      }
    } else if (typeof node.children === 'object' && node.children !== null) {
      const list = Array.isArray(node.children) ? node.children : null;
      if (list) for (let i = list.length - 1; i >= 0; i -= 1) stack.push(list[i]);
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
  if (prop.startsWith('--')) return false;
  const kebab = prop.replace(/[A-Z]/g, (c) => '-' + c.toLowerCase());
  const camel = kebab.replace(/-([a-z])/g, (_, c) => c.toUpperCase());
  const set = spec.inheritedProps || DEFAULT_INHERITED_PROPS;
  return !set.has(camel) && !set.has(prop);
}

function branchUsesVar(node, varNames, spec) {
  if (nodeReferencesVar(node, varNames)) return true;
  if (typeof spec.dependsOnVar === 'function' && spec.conservativeVarBranches !== false) return true;
  if (node._children) {
    for (const child of node._children) {
      if (child && !child._pseudo && branchUsesVar(child, varNames, spec)) return true;
    }
  }
  return false;
}

function countChildBranches(node) {
  let count = 0;
  if (node && Array.isArray(node._children)) {
    for (const child of node._children) {
      if (child && !child._pseudo) count += 1 + countChildBranches(child);
    }
  }
  return count;
}
