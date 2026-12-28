export const POINTER_INPUT_TYPES = Object.freeze([
  'pointerdown', 'pointermove', 'pointerup', 'pointercancel',
  'pointerover', 'pointerout', 'pointerenter', 'pointerleave',
  'click',
]);

const SHELL_REF_KEYS = Object.freeze([
  'shell', 'hostShell', 'uinode', 'shellNode', 'hostNode', 'ownerShell', 'boundShell', 'element',
]);

const LOGICAL_PARENT_KEYS = Object.freeze(['logicalParent', 'hostParent', 'parentNode', 'parent']);

const MAX_WALK = 128;

function isObject(value) {
  return value !== null && (typeof value === 'object' || typeof value === 'function');
}

function safeGet(value, key) {
  if (value === null || value === undefined) return undefined;
  try {
    return Reflect.get(value, key);
  } catch {
    return undefined;
  }
}

const PARENT_KEYS = Object.freeze(['parentElement', 'logicalParent', 'hostParent', 'parentNode', 'parent']);
const PARENT_KEYS_VIS = Object.freeze(['parentElement', 'parentNode', 'logicalParent', 'parent', 'hostParent']);
const PARENT_KEYS_INERT = Object.freeze(['parentElement', 'parentNode', 'logicalParent', 'parent']);
const PARENT_KEYS_MAP = Object.freeze(['logicalParent', 'hostParent', 'parent', 'parentNode', 'parentElement']);

function parentOf(node, keys) {
  for (const key of keys) {
    const value = safeGet(node, key);
    if (value) return value;
  }
  return null;
}

function defaultNow() {
  const perf = globalThis.performance;
  if (perf && typeof perf.now === 'function') return perf.now();
  return Date.now();
}

function isDomShell(value) {
  if (!isObject(value)) return false;
  if (typeof safeGet(value, 'tagName') === 'string') return true;
  if (safeGet(value, 'nodeType') === 1 || safeGet(value, 'nodeType') === 9) return true;
  if (typeof safeGet(value, 'addEventListener') === 'function' || typeof safeGet(value, 'dispatchEvent') === 'function') return true;
  if (safeGet(value, '_listeners') instanceof Map) return true;
  if (safeGet(value, '_children') !== undefined) return true;
  return false;
}

function hasAttr(node, name) {
  if (!isObject(node)) return false;
  const hasAttribute = safeGet(node, 'hasAttribute');
  if (typeof hasAttribute === 'function') {
    try {
      if (hasAttribute.call(node, name)) return true;
    } catch {
      // fall through to attrs lookup
    }
  }
  const attrs = safeGet(node, 'attrs');
  if (attrs && typeof attrs === 'object' && name in attrs) {
    const v = safeGet(attrs, name);
    if (v !== null && v !== false && v !== undefined) return true;
  }
  const attrValue = safeGetAttribute(node, name);
  if (attrValue !== undefined && attrValue !== null && attrValue !== false) return true;
  return false;
}

function safeGetAttribute(node, name) {
  try {
    const getAttribute = safeGet(node, 'getAttribute');
    return typeof getAttribute === 'function' ? getAttribute.call(node, name) : undefined;
  } catch {
    return undefined;
  }
}

function getStyleProp(node, prop, deps) {
  if (!isObject(node)) return undefined;
  try {
    const getComputedStyle = safeGet(deps, 'getComputedStyle');
    if (typeof getComputedStyle === 'function') {
      try {
        const computed = getComputedStyle.call(deps, node);
        if (computed) {
          const getPropertyValue = safeGet(computed, 'getPropertyValue');
          const v = typeof getPropertyValue === 'function' ? getPropertyValue.call(computed, prop) : safeGet(computed, prop);
          if (v !== undefined && v !== null && v !== '') return String(v);
        }
      } catch {
        // computed style lookup failed; fall back to inline/attrs
      }
    }
    const fromComputedField = safeGet(node, 'computedStyle') || safeGet(node, '_computed') || safeGet(node, 'computed');
    if (fromComputedField && typeof fromComputedField === 'object') {
      const v = safeGet(fromComputedField, prop);
      if (v !== undefined && v !== null && v !== '') return String(v);
    }
    const style = safeGet(node, 'style');
    if (style) {
      const camel = prop.replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
      const direct = safeGet(style, prop);
      const v = direct !== undefined ? direct : safeGet(style, camel);
      if (v !== undefined && v !== null && v !== '') return String(v);
      const getPropertyValue = safeGet(style, 'getPropertyValue');
      if (typeof getPropertyValue === 'function') {
        try {
          const sv = getPropertyValue.call(style, prop);
          if (sv) return String(sv);
        } catch {
          // ignore
        }
      }
    }
    if (hasAttr(node, prop)) return safeGetAttribute(node, prop) ?? '';
    return undefined;
  } catch {
    return undefined;
  }
}

function effectivePointerEvents(node, deps) {
  const seen = new Set();
  let current = node;
  for (let i = 0; current && i < MAX_WALK && !seen.has(current); i += 1) {
    seen.add(current);
    const value = getStyleProp(current, 'pointer-events', deps) ?? safeGet(current, 'pointerEvents');
    if (value !== undefined && value !== null) {
      const normalized = String(value).trim().toLowerCase();
      if (normalized && normalized !== 'inherit' && normalized !== 'unset') {
        // `initial` resolves to the property's initial value (auto for
        // pointer-events), so it stops the ancestor walk instead of
        // inheriting through to a `none` ancestor.
        return normalized === 'none' ? 'none' : 'auto';
      }
    }
    current = parentOf(current, PARENT_KEYS);
  }
  return 'auto';
}

function isPointerEventsNone(node, deps) {
  return effectivePointerEvents(node, deps) === 'none';
}

function isDisplayNoneValue(value) {
  return typeof value === 'string' && value.trim().toLowerCase() === 'none';
}

function hasDisplayNone(node, deps) {
  if (!isObject(node)) return false;
  if (isDisplayNoneValue(safeGet(node, 'display'))) return true;
  return isDisplayNoneValue(getStyleProp(node, 'display', deps));
}

function isSingleNodeHidden(node, deps) {
  if (!isObject(node)) return true;
  if (safeGet(node, 'visible') === false || safeGet(node, 'isVisible') === false) return true;
  if (safeGet(node, 'hidden') === true || hasAttr(node, 'hidden')) return true;
  if (hasDisplayNone(node, deps)) return true;
  const vis = getStyleProp(node, 'visibility', deps) ?? safeGet(node, 'visibility');
  if (typeof vis === 'string'
    && (vis.trim().toLowerCase() === 'hidden' || vis.trim().toLowerCase() === 'collapse')) return true;
  return false;
}

function normalizedVisibilityValue(node, deps) {
  const raw = getStyleProp(node, 'visibility', deps) ?? (isObject(node) ? safeGet(node, 'visibility') : undefined);
  if (typeof raw !== 'string') return null;
  const value = raw.trim().toLowerCase();
  return value === '' ? null : value;
}

function isNodeVisible(node, deps) {
  if (!isObject(node)) return false;
  // display:none / [hidden] on any ancestor hides the whole subtree in a
  // real browser, so that check spans the full chain. visibility instead
  // inherits: the nearest node with an explicit value decides, and an
  // explicit `visible` there covers any hidden ancestor above it.
  if (isSingleNodeHidden(node, deps)) return false;
  const ownVisibility = normalizedVisibilityValue(node, deps);
  let visibilityResolved = ownVisibility !== null && ownVisibility !== 'inherit' && ownVisibility !== 'unset';
  const seen = new Set([node]);
  let current = parentOf(node, PARENT_KEYS_VIS);
  for (let i = 0; current && i < MAX_WALK && !seen.has(current); i += 1) {
    seen.add(current);
    if (hasDisplayNone(current, deps)
      || safeGet(current, 'hidden') === true || hasAttr(current, 'hidden')) return false;
    if (!visibilityResolved) {
      const ancestorVis = normalizedVisibilityValue(current, deps);
      if (ancestorVis === 'hidden' || ancestorVis === 'collapse') return false;
      if (ancestorVis !== null && ancestorVis !== 'inherit' && ancestorVis !== 'unset') {
        visibilityResolved = true;
      }
    }
    current = parentOf(current, PARENT_KEYS_VIS);
  }

  const store = safeGet(node, 'store');
  if (store && typeof safeGet(store, 'getInstanceView') === 'function' && safeGet(node, 'slotIndex') !== undefined) {
    try {
      const views = store.getInstanceView(node);
      if (views) return true;
    } catch {
      return false;
    }
  }
  if (safeGet(node, 'alive') === false || safeGet(node, 'mounted') === false || safeGet(node, 'detached') === true) return false;
  return true;
}

function isDisabled(node) {
  if (!isObject(node)) return false;
  if (safeGet(node, 'disabled') === true || safeGet(node, 'isDisabled') === true) return true;
  return hasAttr(node, 'disabled');
}

function isBuiltInInert(node) {
  const seen = new Set();
  let current = node;
  for (let i = 0; current && i < MAX_WALK && !seen.has(current); i += 1) {
    seen.add(current);
    if (safeGet(current, 'inert') === true || hasAttr(current, 'inert')) return true;
    current = parentOf(current, PARENT_KEYS_INERT);
  }
  return false;
}

function shellRefOf(node) {
  for (const key of SHELL_REF_KEYS) {
    const ref = safeGet(node, key);
    if (isObject(ref)) return ref;
  }
  return null;
}

function ancestorsOf(node) {
  // Logical wrappers may sit between a candidate and its real parent chain
  // ({ shell: { shell: realNode } }); step through shell refs before
  // following each parent hop so the chain never breaks at a wrapper.
  const out = [];
  const seen = new Set();
  let current = node;
  for (let i = 0; current && i < MAX_WALK && !seen.has(current); i += 1) {
    seen.add(current);
    let next = parentOf(current, PARENT_KEYS_VIS);
    if (!next) {
      next = shellRefOf(current);
      if (next && next !== current) {
        let hop = next;
        for (let j = 0; hop && j < MAX_WALK && !seen.has(hop); j += 1) {
          seen.add(hop);
          const hopParent = parentOf(hop, PARENT_KEYS_VIS);
          if (hopParent) { next = hopParent; break; }
          if (!isObject(hop)) { next = null; break; }
          const following = shellRefOf(hop);
          if (!following || following === hop || seen.has(following)) { next = null; break; }
          hop = following;
        }
      }
    }
    if (!next || next === current || seen.has(next)) break;
    out.push(next);
    current = next;
    if (parentOf(next, PARENT_KEYS_VIS)) continue;
    // A parent reached through wrappers may itself be a plain shell-less
    // node; its own hop is resolved at the top of the next iteration.
  }
  return out;
}

function unwrapShellRef(node) {
  const seen = new Set();
  let current = node;
  for (let i = 0; isObject(current) && i < MAX_WALK && !seen.has(current); i += 1) {
    seen.add(current);
    const next = shellRefOf(current);
    if (!next || next === current) return current;
    current = next;
  }
  return current;
}

function safeContains(ancestor, descendant) {
  const contains = safeGet(ancestor, 'contains');
  if (typeof contains !== 'function') return false;
  try {
    return Boolean(contains.call(ancestor, descendant));
  } catch {
    return false;
  }
}

function isAncestorOf(ancestor, descendant) {
  if (!isObject(ancestor) || !isObject(descendant)) return false;
  const unwrappedAncestor = unwrapShellRef(ancestor);
  const unwrappedDescendant = unwrapShellRef(descendant);
  if (!isObject(unwrappedAncestor) || !isObject(unwrappedDescendant)) return false;
  if (unwrappedAncestor === unwrappedDescendant) return false;
  if (safeContains(unwrappedAncestor, descendant)) return true;
  if (safeContains(unwrappedAncestor, unwrappedDescendant)) return true;
  if (safeContains(ancestor, descendant)) return true;
  const chain = ancestorsOf(descendant);
  if (chain.includes(ancestor) || chain.includes(unwrappedAncestor)) return true;
  return ancestorsOf(unwrappedDescendant).includes(unwrappedAncestor);
}

function blockedReasonOfNode(node, deps, isInertCheck) {
  const chain = [node];
  for (const key of SHELL_REF_KEYS) {
    const ref = safeGet(node, key);
    if (isObject(ref)) chain.push(ref);
  }
  for (const item of chain) if (isInertCheck(item)) return 'inert';
  for (const item of chain) if (isPointerEventsNone(item, deps)) return 'pointer-events-none';
  for (const item of chain) if (isDisabled(item)) return 'disabled';
  return 'ineligible-node';
}

export function createPointerRouter(deps = {}) {
  if (!isObject(deps)) throw new TypeError('createPointerRouter: deps object is required');
  const {
    hitTest,
    getInstance,
    dispatchDomEvent: injectedDispatch,
    geometryGuard,
    isInert,
    now: nowOpt,
  } = deps;

  const now = typeof nowOpt === 'function' ? nowOpt : defaultNow;
  const synthesizeClick = deps.synthesizeClick === true;
  const clickMoveSlop = typeof deps.clickMoveSlop === 'number' && deps.clickMoveSlop > 0 ? deps.clickMoveSlop : 12;
  const strictPointerCapture = deps.strictPointerCapture === true;
  const clickDedupeWindowMs = typeof deps.clickDedupeWindowMs === 'number' ? deps.clickDedupeWindowMs : 500;
  const resolveInstanceIdOpt = deps.resolveInstanceId || null;

  const explicitCaptures = new Map();
  const implicitCaptures = new Map();
  const implicitReleaseSuppressed = new Set();
  const announcedCaptures = new Map();
  const activePointers = new Map();
  const endedPointers = new Map();
  const touchPrimaryHistory = new Map();
  const hoverTargets = new Map();
  const hoverPositions = new Map();
  let boundaryDepth = 0;
  const dirtyCaptureIds = new Set();
  let dispatchDepth = 0;
  let inCaptureReconcile = false;
  let lastSynthClick = null;

  function callGetInstance(ref) {
    if (typeof getInstance !== 'function' || ref === undefined || ref === null) return null;
    try {
      return getInstance(ref) ?? null;
    } catch {
      return null;
    }
  }

  function getInstanceForNode(node) {
    if (!isObject(node) && typeof node !== 'string' && typeof node !== 'number') return null;
    const direct = callGetInstance(node);
    if (direct) return direct;
    if (isObject(node)) {
      const keys = [safeGet(node, 'instanceId'), safeGet(node, 'nodeId'), safeGet(node, 'id'), safeGet(node, 'slotId')];
      const tried = new Set();
      for (const key of keys) {
        if (key === undefined || key === null || tried.has(key)) continue;
        tried.add(key);
        const found = callGetInstance(key);
        if (found) return found;
      }
    }
    return null;
  }

  function isIrManagedShell(shell) {
    if (!isObject(shell)) return true;
    if (safeGet(shell, 'irManaged') === false || safeGet(shell, '__irManaged') === false || safeGet(shell, 'isIRManaged') === false || safeGet(shell, 'isIR') === false) {
      return false;
    }
    return true;
  }

  function isInertNode(node) {
    if (!isObject(node)) return false;
    if (isBuiltInInert(node)) return true;
    if (typeof isInert === 'function') {
      const chain = [node, ...ancestorsOf(node)];
      for (const item of chain) {
        try {
          if (isInert(item)) return true;
        } catch {
          // ignore predicate failure on foreign node shapes
        }
      }
    }
    return false;
  }

  function isDisplayNoneOrDetached(node) {
    if (!isObject(node)) return true;
    if (safeGet(node, 'isConnected') === false) return true;
    if (safeGet(node, 'hidden') === true || hasAttr(node, 'hidden')) return true;
    if (hasDisplayNone(node, deps)) return true;
    return false;
  }

  function isCaptureTargetUsable(target) {
    if (!isObject(target)) return false;
    if (isDisplayNoneOrDetached(target)) return false;
    if (isInertNode(target)) return false;
    return true;
  }

  function isEligibleShell(shell, { forClick }) {
    if (!isObject(shell)) return false;
    if (!isNodeVisible(shell, deps)) return false;
    if (isPointerEventsNone(shell, deps)) return false;
    if (isInertNode(shell)) return false;
    if (forClick && isDisabled(shell)) return false;
    return true;
  }

  function makeDomLikeError(name, message) {
    const err = new Error(message);
    err.name = name;
    return err;
  }

  function normalizePointerId(pointerId) {
    if (typeof pointerId === 'number' && Number.isFinite(pointerId)) return pointerId;
    if (typeof pointerId === 'string' && pointerId.trim() !== '' && Number.isFinite(Number(pointerId))) {
      return Number(pointerId);
    }
    return 1;
  }

  function emitThrough(target, eventObj) {
    if (!isObject(target)) return { dispatched: false, result: undefined, defaultPrevented: false, propagationStopped: false };
    ensureCaptureApi(target);
    dispatchDepth += 1;
    let result;
    try {
      if (typeof injectedDispatch === 'function') {
        result = injectedDispatch(target, eventObj);
      } else {
        result = fallbackDispatch(target, eventObj);
      }
    } finally {
      dispatchDepth -= 1;
    }
    if (dispatchDepth === 0) drainCaptureChanges();
    const defaultPrevented = eventObj.defaultPrevented === true || result === false;
    if (defaultPrevented) eventObj.defaultPrevented = true;
    return {
      dispatched: true,
      result,
      defaultPrevented,
      propagationStopped: Boolean(eventObj.propagationStopped || eventObj.cancelBubble || eventObj.immediatePropagationStopped),
      event: eventObj,
      target,
    };
  }

  function fallbackDispatch(startTarget, eventObj) {
    const chain = [startTarget, ...ancestorsOf(startTarget)];
    const bubbles = eventObj.bubbles !== false;
    const order = bubbles ? chain : [startTarget];
    for (const node of order) {
      eventObj.currentTarget = node;
      const listenerMap = safeGet(node, '_listeners');
      const listeners = listenerMap instanceof Map ? listenerMap.get(eventObj.type) : null;
      if (listeners) {
        const list = Array.isArray(listeners) ? listeners.slice() : Array.from(listeners);
        for (const entry of list) {
          const rec = typeof entry === 'function' ? { handler: entry } : entry;
          if (!rec || safeGet(rec, 'removed') || !safeGet(rec, 'handler')) continue;
          const rawHandler = safeGet(rec, 'handler');
          const handler = typeof rawHandler === 'function' ? rawHandler : safeGet(rawHandler, 'handleEvent');
          if (typeof handler !== 'function') continue;
          if (safeGet(rec, 'once') && listeners && typeof listeners.delete === 'function') listeners.delete(entry);
          handler.call(node, eventObj);
          if (eventObj.immediatePropagationStopped || eventObj.__immStop) break;
        }
      }
      const onHandler = safeGet(node, `on${eventObj.type}`);
      if (typeof onHandler === 'function' && !(eventObj.immediatePropagationStopped || eventObj.__immStop)) {
        onHandler.call(node, eventObj);
      }
      if (!bubbles || eventObj.propagationStopped || eventObj.cancelBubble || eventObj.immediatePropagationStopped) break;
    }
    eventObj.currentTarget = null;
    return !eventObj.defaultPrevented;
  }

  function createEventObject(type, input, target, overrides = {}) {
    const pointerId = overrides.pointerId ?? normalizePointerId(input.pointerId);
    const pointerType = overrides.pointerType || input.pointerType || 'mouse';
    const clientX = overrides.clientX !== undefined ? overrides.clientX : Number(input.clientX || 0);
    const clientY = overrides.clientY !== undefined ? overrides.clientY : Number(input.clientY || 0);
    const isCancelable = overrides.cancelable !== undefined
      ? overrides.cancelable
      : (input.cancelable !== undefined ? Boolean(input.cancelable) : type !== 'pointercancel' && type !== 'gotpointercapture' && type !== 'lostpointercapture');
    const nativeSource = input.nativeEvent || input.originalEvent || (typeof input.preventDefault === 'function' && input !== target ? input : null);

    const eventObj = {
      type,
      bubbles: overrides.bubbles !== undefined ? overrides.bubbles : (input.bubbles !== undefined ? Boolean(input.bubbles) : true),
      cancelable: isCancelable,
      composed: overrides.composed !== undefined ? overrides.composed : Boolean(input.composed ?? true),
      pointerId,
      pointerType,
      isPrimary: overrides.isPrimary !== undefined ? overrides.isPrimary : Boolean(input.isPrimary !== false),
      clientX,
      clientY,
      pageX: overrides.pageX ?? input.pageX ?? clientX,
      pageY: overrides.pageY ?? input.pageY ?? clientY,
      screenX: overrides.screenX ?? input.screenX ?? clientX,
      screenY: overrides.screenY ?? input.screenY ?? clientY,
      button: overrides.button ?? input.button ?? 0,
      buttons: overrides.buttons ?? input.buttons ?? (type === 'pointermove' ? 0 : (type === 'pointerdown' || type === 'click' ? 1 : 0)),
      pressure: overrides.pressure ?? input.pressure ?? 0,
      width: overrides.width ?? input.width ?? 1,
      height: overrides.height ?? input.height ?? 1,
      detail: overrides.detail ?? input.detail ?? (type === 'click' ? 1 : 0),
      timeStamp: overrides.timeStamp ?? input.timeStamp ?? now(),
      target,
      currentTarget: null,
      relatedTarget: overrides.relatedTarget !== undefined
        ? overrides.relatedTarget
        : (input.relatedTarget !== undefined ? input.relatedTarget : null),
      defaultPrevented: Boolean(input.defaultPrevented),
      propagationStopped: false,
      immediatePropagationStopped: false,
      cancelBubble: false,
      nativeEvent: nativeSource || undefined,
      originalEvent: input.originalEvent || (nativeSource === input ? input : undefined),
      preventDefault() {
        if (this.cancelable !== false) this.defaultPrevented = true;
        if (nativeSource && nativeSource !== this && typeof nativeSource.preventDefault === 'function') {
          try { nativeSource.preventDefault(); } catch { /* ignore native failure */ }
        }
      },
      stopPropagation() {
        this.propagationStopped = true;
        this.cancelBubble = true;
        if (nativeSource && nativeSource !== this && typeof nativeSource.stopPropagation === 'function') {
          try { nativeSource.stopPropagation(); } catch { /* ignore native failure */ }
        }
      },
      stopImmediatePropagation() {
        this.immediatePropagationStopped = true;
        this.__immStop = true;
        this.stopPropagation();
        if (nativeSource && nativeSource !== this && typeof nativeSource.stopImmediatePropagation === 'function') {
          try { nativeSource.stopImmediatePropagation(); } catch { /* ignore native failure */ }
        }
      },
      composedPath() {
        return [this.target, ...ancestorsOf(this.target)];
      },
      getCoalescedEvents() {
        return [this];
      },
    };
    for (const key of Object.keys(input)) {
      if (!(key in eventObj) && !key.startsWith('__')) eventObj[key] = input[key];
    }
    return eventObj;
  }

  function hoverKeyFor(pointerId, pointerType) {
    return `${pointerType}:${pointerId}`;
  }

  function emitBoundaryEvent(target, type, normalizedInput, relatedTarget) {
    if (!isObject(target)) return null;
    const isOverOut = type === 'pointerover' || type === 'pointerout';
    const eventObj = createEventObject(type, normalizedInput, target, {
      bubbles: isOverOut,
      cancelable: isOverOut,
      composed: normalizedInput.composed !== undefined ? Boolean(normalizedInput.composed) : isOverOut,
      relatedTarget: relatedTarget ?? null,
      buttons: normalizedInput.buttons !== undefined ? normalizedInput.buttons : 0,
    });
    emitThrough(target, eventObj);
    return eventObj;
  }

  function dispatchHoverBoundaries(prevTarget, nextTarget, normalizedInput) {
    if (prevTarget === nextTarget || boundaryDepth >= 8) return [];
    const prevChain = prevTarget ? [prevTarget, ...ancestorsOf(prevTarget)] : [];
    const nextChain = nextTarget ? [nextTarget, ...ancestorsOf(nextTarget)] : [];
    const prevSet = new Set(prevChain);
    const nextSet = new Set(nextChain);
    const leaves = prevChain.filter((n) => !nextSet.has(n));
    const enters = nextChain.filter((n) => !prevSet.has(n)).reverse();
    const emitted = [];
    boundaryDepth += 1;
    try {
      if (prevTarget && !nextSet.has(prevTarget)) {
        const evt = emitBoundaryEvent(prevTarget, 'pointerout', normalizedInput, nextTarget);
        if (evt) emitted.push(evt);
      }
      for (const n of leaves) {
        const evt = emitBoundaryEvent(n, 'pointerleave', normalizedInput, nextTarget);
        if (evt) emitted.push(evt);
      }
      if (nextTarget && !prevSet.has(nextTarget)) {
        const evt = emitBoundaryEvent(nextTarget, 'pointerover', normalizedInput, prevTarget);
        if (evt) emitted.push(evt);
      }
      for (const n of enters) {
        const evt = emitBoundaryEvent(n, 'pointerenter', normalizedInput, prevTarget);
        if (evt) emitted.push(evt);
      }
    } finally {
      boundaryDepth -= 1;
    }
    return emitted;
  }

  function updateHoverTarget(pointerId, pointerType, target, normalizedInput, { emitBoundaries = true } = {}) {
    const key = hoverKeyFor(pointerId, pointerType);
    const prevTarget = hoverTargets.get(key) || null;
    if (target) hoverTargets.set(key, target);
    else hoverTargets.delete(key);
    if (normalizedInput) {
      hoverPositions.set(key, {
        clientX: normalizedInput.clientX,
        clientY: normalizedInput.clientY,
        target: target || null,
      });
    }
    if (!emitBoundaries || prevTarget === target) return [];
    return dispatchHoverBoundaries(prevTarget, target, normalizedInput);
  }

  function clearHoverTarget(pointerId, pointerType, normalizedInput) {
    const key = hoverKeyFor(pointerId, pointerType);
    const prevTarget = hoverTargets.get(key) || null;
    hoverTargets.delete(key);
    if (pointerType === 'touch') hoverPositions.delete(key);
    else if (normalizedInput) {
      hoverPositions.set(key, { clientX: normalizedInput.clientX, clientY: normalizedInput.clientY, target: null });
    }
    if (!prevTarget) return [];
    return dispatchHoverBoundaries(prevTarget, null, normalizedInput);
  }

  function syncBackInput(input, eventObj) {
    if (!isObject(input)) return;
    try {
      input.defaultPrevented = Boolean(eventObj.defaultPrevented);
      if (eventObj.propagationStopped) input.propagationStopped = true;
      if (eventObj.cancelBubble) input.cancelBubble = true;
      if (eventObj.immediatePropagationStopped) input.immediatePropagationStopped = true;
    } catch {
      // frozen input object: caller can read returned result instead
    }
  }

  function setPointerCaptureFor(target, rawPointerId) {
    if (!isObject(target)) throw new TypeError('setPointerCapture: target must be an object');
    const pointerId = normalizePointerId(rawPointerId);
    if (strictPointerCapture && !activePointers.has(pointerId)) {
      throw makeDomLikeError('NotFoundError', "Failed to execute 'setPointerCapture' on 'Element': No active pointer with the given id is found.");
    }
    explicitCaptures.set(pointerId, target);
    implicitReleaseSuppressed.delete(pointerId);
    dirtyCaptureIds.add(pointerId);
    if (dispatchDepth === 0 && !inCaptureReconcile) drainCaptureChanges();
    return true;
  }

  function releasePointerCaptureFor(target, rawPointerId, fromAutoRelease = false) {
    const pointerId = normalizePointerId(rawPointerId);
    const current = explicitCaptures.get(pointerId);
    const implicit = implicitCaptures.get(pointerId);
    const announced = announcedCaptures.get(pointerId);
    if (current === undefined && implicit === undefined && announced === undefined) return false;
    const effective = current !== undefined ? current : implicit;
    if (!fromAutoRelease && target && effective !== undefined && effective !== target) return false;

    explicitCaptures.delete(pointerId);
    implicitCaptures.delete(pointerId);
    implicitReleaseSuppressed.add(pointerId);
    dirtyCaptureIds.add(pointerId);
    if (dispatchDepth === 0 && !inCaptureReconcile) drainCaptureChanges();
    return true;
  }

  function hasPointerCaptureFor(target, rawPointerId) {
    const pointerId = normalizePointerId(rawPointerId);
    const desired = desiredCaptureFor(pointerId);
    return desired !== null && desired === target;
  }

  function desiredCaptureFor(pointerId) {
    return explicitCaptures.get(pointerId) || implicitCaptures.get(pointerId) || null;
  }

  function emitCaptureTransition(target, typeName, pointerId, pointerType, clientX, clientY, buttons) {
    const st = activePointers.get(pointerId);
    const pt = pointerType || st?.pointerType || 'mouse';
    const evt = createEventObject(typeName, {
      pointerId,
      pointerType: pt,
      isPrimary: st && typeof st.isPrimary === 'boolean' ? st.isPrimary : pt !== 'touch',
      clientX: clientX ?? st?.lastX ?? 0,
      clientY: clientY ?? st?.lastY ?? 0,
      timeStamp: now(),
    }, target, {
      pointerType: pt,
      buttons: buttons ?? (typeName === 'gotpointercapture' ? (activePointers.has(pointerId) ? 1 : 0) : 0),
      cancelable: false,
    });
    emitThrough(target, evt);
  }

  function reconcileCaptureFor(pointerId) {
    const desired = desiredCaptureFor(pointerId);
    const announced = announcedCaptures.get(pointerId) || null;
    if (desired === announced) return;
    if (announced) {
      announcedCaptures.delete(pointerId);
      emitCaptureTransition(announced, 'lostpointercapture', pointerId, undefined, undefined, undefined, 0);
    }
    if (desired) {
      announcedCaptures.set(pointerId, desired);
      emitCaptureTransition(desired, 'gotpointercapture', pointerId);
    }
  }

  function drainCaptureChanges() {
    if (inCaptureReconcile || dirtyCaptureIds.size === 0) return;
    inCaptureReconcile = true;
    try {
      for (let pass = 0; pass < 64 && dirtyCaptureIds.size > 0; pass += 1) {
        const ids = Array.from(dirtyCaptureIds);
        dirtyCaptureIds.clear();
        for (const pid of ids) reconcileCaptureFor(pid);
      }
    } finally {
      inCaptureReconcile = false;
    }
  }

  function ensureCaptureApi(target) {
    if (!isObject(target)) return;
    const methods = [
      ['setPointerCapture', function (pid) { return setPointerCaptureFor(this, pid); }],
      ['releasePointerCapture', function (pid) { return releasePointerCaptureFor(this, pid, false); }],
      ['hasPointerCapture', function (pid) { return hasPointerCaptureFor(this, pid); }],
    ];
    for (const [name, fn] of methods) {
      const existing = target[name];
      if (existing && existing.__auditPointerRouterMethod === true) continue;
      try {
        Object.defineProperty(target, name, {
          value: fn,
          configurable: true,
          writable: true,
          enumerable: false,
        });
        Object.defineProperty(fn, '__auditPointerRouterMethod', { value: true, configurable: true });
      } catch {
        // non-extensible host object: router-level capture methods remain available
      }
    }
  }

  function processPendingCaptureBeforeEvent(pointerId) {
    if (desiredCaptureFor(pointerId)) {
      drainCaptureChanges();
      reconcileCaptureFor(pointerId);
    }
  }

  function releaseCaptureAfterTerminalEvent(pointerId, pointerType, clientX, clientY) {
    const target = announcedCaptures.get(pointerId) || desiredCaptureFor(pointerId);
    explicitCaptures.delete(pointerId);
    implicitCaptures.delete(pointerId);
    implicitReleaseSuppressed.delete(pointerId);
    announcedCaptures.delete(pointerId);
    dirtyCaptureIds.delete(pointerId);
    if (target) {
      emitCaptureTransition(target, 'lostpointercapture', pointerId, pointerType, clientX, clientY, 0);
    }
  }

  function resolveInstanceIdForTarget(targetShell) {
    if (targetShell && (typeof targetShell === 'string' || typeof targetShell === 'number')) return targetShell;
    if (!isObject(targetShell)) return null;
    if (typeof resolveInstanceIdOpt === 'function') {
      try {
        const r = resolveInstanceIdOpt(targetShell);
        if (r !== undefined && r !== null) return isObject(r) ? (safeGet(r, 'instanceId') ?? r) : r;
      } catch {
        // continue with other resolution strategies
      }
    }
    if (typeof getInstance === 'function') {
      const inst = callGetInstance(targetShell) || callGetInstance(safeGet(targetShell, 'instanceId'));
      if (inst && typeof inst === 'object') {
        const id = safeGet(inst, 'instanceId') ?? safeGet(inst, 'id') ?? safeGet(inst, 'schedulerInstanceId');
        if (id !== undefined && id !== null) return id;
      } else if (inst !== undefined && inst !== null) {
        return inst;
      }
    }
    const direct = safeGet(targetShell, 'instanceId') ?? safeGet(targetShell, 'irInstanceId') ?? safeGet(targetShell, '__instanceId') ?? safeGet(targetShell, '_instanceId');
    if (direct !== undefined && direct !== null) return direct;
    const guardScheduler = safeGet(geometryGuard, 'scheduler');
    const records = safeGet(guardScheduler, 'records');
    if (records && typeof safeGet(records, 'get') === 'function' && typeof resolveInstanceIdOpt === 'function') {
      for (const [key, rec] of records.entries()) {
        if (rec && (safeGet(rec, 'shell') === targetShell || safeGet(rec, 'hostShell') === targetShell || safeGet(rec, 'uinode') === targetShell)) return key;
      }
    }
    return null;
  }

  function ensureGeometryFresh(input, pointerId, pointerType) {
    if (!geometryGuard) return null;
    const target = input.targetShell ?? null;
    const instanceId = resolveInstanceIdForTarget(target);
    const ctx = {
      target,
      shell: target,
      instanceId,
      x: input.clientX,
      y: input.clientY,
      clientX: input.clientX,
      clientY: input.clientY,
      type: input.type,
      hitTest: true,
      checkGlobalPending: true,
      pointerId,
      pointerType,
      reason: 'hit-test',
    };
    if (typeof geometryGuard === 'function') return geometryGuard(target, ctx);
    if (typeof geometryGuard.beforeHitTest === 'function') return geometryGuard.beforeHitTest(ctx);
    const freshInfo = { api: 'hitTest', reason: 'hit-test', instanceId, hitTest: true, checkGlobalPending: true };
    const firstArg = target != null ? target : instanceId;
    if (typeof geometryGuard.ensureFresh === 'function') {
      const res = geometryGuard.ensureFresh(firstArg, freshInfo);
      return fallbackSchedulerFlushIfPending(target, res);
    }
    if (typeof geometryGuard.ensureGeometryFresh === 'function') {
      const res = geometryGuard.ensureGeometryFresh(firstArg, freshInfo);
      return fallbackSchedulerFlushIfPending(target, res);
    }
    if (typeof geometryGuard.flushIfDirty === 'function') {
      const res = geometryGuard.flushIfDirty(firstArg, 'geometry-read');
      return fallbackSchedulerFlushIfPending(target, res);
    }
    if (typeof geometryGuard.sync === 'function') return geometryGuard.sync(target, freshInfo);
    if (typeof geometryGuard.getBoundingClientRect === 'function' && target != null) return geometryGuard.getBoundingClientRect(target);
    if (typeof geometryGuard.flush === 'function') return geometryGuard.flush('geometry-read');
    return fallbackSchedulerFlushIfPending(target, null);
  }

  function fallbackSchedulerFlushIfPending(target, guardResult) {
    if (guardResult && typeof guardResult === 'object' && (safeGet(guardResult, 'flushed') === true || safeGet(guardResult, 'clean') === true)) {
      return guardResult;
    }
    const scheduler = safeGet(geometryGuard, 'scheduler');
    if (scheduler && typeof safeGet(scheduler, 'flush') === 'function' && !safeGet(scheduler, 'flushing')) {
      const pending = (safeGet(scheduler, 'layoutQueue')?.size || 0) + (safeGet(scheduler, 'geomQueue')?.size || 0) + (safeGet(scheduler, 'originQueue')?.size || 0);
      if (pending > 0) {
        scheduler.flush('geometry-read');
      }
    }
    return guardResult;
  }

  function hasZeroAreaBox(node) {
    // A hitTest distractor may carry a fully degenerate box. Only an
    // explicit rect-like shape counts: {x,y,width,height} or
    // {left,top,right,bottom}. Nodes without geometry fields stay eligible
    // (the injected hitTest already proved containment).
    const nodeWidth = safeGet(node, 'width');
    const nodeHeight = safeGet(node, 'height');
    const nodeRight = safeGet(node, 'right');
    const nodeLeft = safeGet(node, 'left');
    const nodeX = safeGet(node, 'x');
    const nodeBottom = safeGet(node, 'bottom');
    const nodeTop = safeGet(node, 'top');
    const width = typeof nodeWidth === 'number' && Number.isFinite(nodeWidth)
      ? nodeWidth
      : (typeof nodeRight === 'number' && typeof nodeLeft === 'number'
        && (typeof nodeX === 'number' || typeof nodeLeft === 'number') ? nodeRight - nodeLeft : null);
    const height = typeof nodeHeight === 'number' && Number.isFinite(nodeHeight)
      ? nodeHeight
      : (typeof nodeBottom === 'number' && typeof nodeTop === 'number'
        ? nodeBottom - nodeTop : null);
    if (width === null || height === null) return false;
    return width <= 0 || height <= 0;
  }

  function isLogicalCandidateEligible(node, { forClick }) {
    if (!isObject(node)) return false;
    if (hasZeroAreaBox(node)) return false;
    if (!isNodeVisible(node, deps)) return false;
    if (isPointerEventsNone(node, deps)) return false;
    if (isDisabled(node)) return false;
    if (isInertNode(node)) return false;

    const shellsToCheck = [];
    for (const key of SHELL_REF_KEYS) {
      const ref = safeGet(node, key);
      if (isObject(ref) && !shellsToCheck.includes(ref)) shellsToCheck.push(ref);
    }
    for (const sh of shellsToCheck) {
      if (!isNodeVisible(sh, deps) || isPointerEventsNone(sh, deps) || isInertNode(sh)) return false;
      if (forClick && isDisabled(sh)) return false;
    }

    const inst = getInstanceForNode(node);
    if (inst && inst !== node) {
      if (safeGet(inst, 'visible') === false || safeGet(inst, 'hidden') === true) return false;
      if (safeGet(inst, 'pointerEvents') === 'none') return false;
      if (forClick && safeGet(inst, 'disabled') === true) return false;
      const instShell = safeGet(inst, 'shell');
      if (instShell && isInertNode(instShell)) return false;
      if (instShell && isPointerEventsNone(instShell, deps)) return false;
    }
    return true;
  }

  function explicitZIndex(node) {
    if (!isObject(node)) return null;
    const candidates = [safeGet(node, 'zIndex'), safeGet(node, 'z_index'), safeGet(node, 'zOrder'), safeGet(node, 'paintOrder'), safeGet(node, 'order')];
    for (const value of candidates) {
      if (typeof value === 'number' && Number.isFinite(value)) return value;
      if (typeof value === 'string' && value.trim() !== '' && Number.isFinite(Number(value))) {
        return Number(value);
      }
    }
    // Style may carry z-index even when the node model does not expose a field.
    // Reading it here must not fall back to inherited values: getStyleProp only
    // looks at the node's own computed/inline style, which matches hit-testing.
    const styled = getStyleProp(node, 'z-index', deps);
    if (typeof styled === 'string' && styled.trim() !== '' && styled.trim().toLowerCase() !== 'auto'
      && Number.isFinite(Number(styled))) return Number(styled);
    return null;
  }

  function zIndexOf(node) {
    // Follow shell refs: logical candidates carry their paint z on the
    // host shell ({ shell, zIndex } wrappers), not on the wrapper itself.
    const direct = explicitZIndex(node);
    if (direct !== null) return direct;
    if (isObject(node)) {
      for (const key of SHELL_REF_KEYS) {
        const ref = safeGet(node, key);
        if (isObject(ref)) {
          const viaRef = explicitZIndex(ref);
          if (viaRef !== null) return viaRef;
        }
      }
    }
    return null;
  }

  function candidateOutranks(candidate, best) {
    // Ancestor-related pair: the deeper node paints above its ancestor.
    if (isAncestorOf(best, candidate)) return true;
    if (isAncestorOf(candidate, best)) return false;
    // Unrelated overlapping nodes: explicit z-index decides; auto counts
    // as 0. Equal z falls back to later position in the hit list, which
    // hitTest sources return in back-to-front paint order.
    const zCandidate = zIndexOf(candidate) ?? 0;
    const zBest = zIndexOf(best) ?? 0;
    if (zCandidate !== zBest) return zCandidate > zBest;
    return true;
  }

  function deepestCandidate(candidates) {
    let best = null;
    for (let i = 0; i < candidates.length; i += 1) {
      const candidate = candidates[i];
      if (best === null || candidateOutranks(candidate, best)) best = candidate;
    }
    return best;
  }

  function shellFromInstance(inst) {
    if (!inst) return null;
    if (isDomShell(inst)) return inst;
    for (const key of SHELL_REF_KEYS) {
      const ref = safeGet(inst, key);
      if (isDomShell(ref)) return ref;
    }
    const hostShell = safeGet(safeGet(inst, 'host'), 'shell');
    if (isDomShell(hostShell)) return hostShell;
    const ownerShell = safeGet(safeGet(inst, 'owner'), 'shell');
    if (isDomShell(ownerShell)) return ownerShell;
    return null;
  }

  const INTERACTIVE_TAGS = new Set(['BUTTON', 'A', 'INPUT', 'SELECT', 'TEXTAREA']);

  function isInteractiveTag(n) {
    const tagName = safeGet(n, 'tagName');
    return isObject(n) && typeof tagName === 'string' && INTERACTIVE_TAGS.has(tagName.toUpperCase());
  }

  function nearestInteractiveHost(node, getInstFn) {
    const chain = ancestorsOf(node);
    for (const anc of chain) {
      if (isInteractiveTag(anc)) return anc;
      const ancShell = safeGet(anc, 'shell');
      if (ancShell && isDomShell(ancShell)) return ancShell;
      if (safeGet(anc, 'isIRHost') === true || safeGet(anc, 'hostBoundary') === true) return anc;
    }
    if (typeof getInstFn === 'function' && safeGet(node, 'instanceId') !== undefined) {
      const inst = getInstFn(node) || getInstFn(safeGet(node, 'instanceId'));
      const sh = shellFromInstance(inst);
      if (sh) return sh;
    }
    return null;
  }

  function mapToHostShell(node, input) {
    if (!isObject(node)) return null;

    // Multi-hop wrappers ({ shell: { shell: realNode } }) must land on the
    // real shell, matching the unwrap used by ancestor/z lookups.
    const unwrappedNode = unwrapShellRef(node);
    if (unwrappedNode !== node && isDomShell(unwrappedNode)) return unwrappedNode;
    for (const key of SHELL_REF_KEYS) {
      const ref = safeGet(node, key);
      if (isDomShell(ref)) return ref;
    }
    const host = safeGet(node, 'host');
    if (isDomShell(host)) return host;
    const hostShell = safeGet(host, 'shell');
    if (isDomShell(hostShell)) return hostShell;

    if (isDomShell(node)) {
      if (isInteractiveTag(node)) return node;
      const interactiveHost = nearestInteractiveHost(node, callGetInstance);
      return interactiveHost || node;
    }

    const inst = getInstanceForNode(node);
    const viaInst = shellFromInstance(inst);
    if (viaInst) return viaInst;

    const seen = new Set([node]);
    let current = parentOf(node, PARENT_KEYS_MAP);
    for (let i = 0; current && i < MAX_WALK && !seen.has(current); i += 1) {
      seen.add(current);
      for (const key of SHELL_REF_KEYS) {
        const ref = safeGet(current, key);
        if (isDomShell(ref)) return ref;
      }
      const curInst = callGetInstance(current);
      const curShell = shellFromInstance(curInst);
      if (curShell) return curShell;
      if (isDomShell(current) && (safeGet(current, 'isHost') === true || safeGet(current, 'isShell') === true || safeGet(current, 'hostBoundary') === true
        || typeof safeGet(current, 'tagName') === 'string' || safeGet(current, 'nodeType') === 1)) {
        return current;
      }
      current = parentOf(current, PARENT_KEYS_MAP);
    }

    if (isDomShell(node)) return node;
    if (isObject(safeGet(input, 'targetShell'))) return input.targetShell;
    return null;
  }

  function shellForDomOrLogical(node, input) {
    if (!isDomShell(node)) return mapToHostShell(node, input);
    for (const key of SHELL_REF_KEYS) {
      const ref = safeGet(node, key);
      if (isDomShell(ref)) return ref;
    }
    return node;
  }

  function hitCandidates(rawHit) {
    if (rawHit === null || rawHit === undefined) return { list: [], wasNull: true };
    if (Array.isArray(rawHit)) return { list: rawHit.filter((n) => n != null), wasNull: false };
    if (isObject(rawHit) && Array.isArray(safeGet(rawHit, 'path'))) return { list: rawHit.path.filter((n) => n != null), wasNull: false };
    if (isObject(rawHit) && Array.isArray(safeGet(rawHit, 'candidates'))) return { list: rawHit.candidates.filter((n) => n != null), wasNull: false };
    if (isObject(rawHit) && !isDomShell(rawHit) && typeof safeGet(rawHit, Symbol.iterator) === 'function' && safeGet(rawHit, 'slotIndex') === undefined && safeGet(rawHit, 'instanceId') === undefined) {
      return { list: Array.from(rawHit).filter((n) => n != null), wasNull: false };
    }
    return { list: [rawHit], wasNull: false };
  }

  function resolveUncapturedTarget(input, pointerId, pointerType, { forClick }) {
    const targetShell = input.targetShell ?? null;
    const useHitTest = typeof hitTest === 'function' && input.needsHitTest !== false;

    if (!useHitTest) {
      if (targetShell && isEligibleShell(targetShell, { forClick })) {
        return { target: targetShell, hitNode: null, blockedReason: null };
      }
      return { target: null, hitNode: null, blockedReason: targetShell ? 'ineligible-shell' : 'no-target' };
    }

    if (isIrManagedShell(targetShell)) {
      ensureGeometryFresh(input, pointerId, pointerType);
    }

    const rawHit = hitTest(input.clientX, input.clientY, {
      type: input.type,
      pointerId,
      pointerType,
      targetShell,
    });

    const { list, wasNull } = hitCandidates(rawHit);
    const eligible = [];
    for (const item of list) {
      if (isLogicalCandidateEligible(item, { forClick })) {
        eligible.push(item);
      }
    }

    if (eligible.length > 0) {
      const chosen = deepestCandidate(eligible);
      const mapped = mapToHostShell(chosen, input);
      if (mapped) {
        if (isEligibleShell(mapped, { forClick })) {
          return { target: mapped, hitNode: chosen, blockedReason: null };
        }
        return { target: null, hitNode: chosen, blockedReason: isInertNode(mapped) ? 'inert' : 'ineligible-shell' };
      }
      // Plain-object shells (no DOM markers) cannot be mapToHostShell-ed to
      // themselves above; routing still delivers to the eligible shell
      // instance the hit test returned instead of dropping the event.
      const plainShell = unwrapShellRef(chosen);
      if (isObject(plainShell)) {
        return { target: plainShell, hitNode: chosen, blockedReason: null };
      }
    }

    if (wasNull) {
      if (targetShell && isInertNode(targetShell)) {
        return { target: null, hitNode: null, blockedReason: 'inert' };
      }
      if (targetShell && isPointerEventsNone(targetShell, deps)) {
        return { target: null, hitNode: null, blockedReason: 'pointer-events-none' };
      }
      if (targetShell && (input.fallbackToTargetShell === true || deps.fallbackToTargetShell === true)) {
        if (isEligibleShell(targetShell, { forClick })) {
          return { target: targetShell, hitNode: null, blockedReason: null };
        }
      }
      return { target: null, hitNode: null, blockedReason: 'no-hit' };
    }

    const firstBlocked = list[0];
    const blockedReason = firstBlocked ? blockedReasonOfNode(firstBlocked, deps, isInertNode) : 'no-hit';
    return { target: null, hitNode: firstBlocked || null, blockedReason };
  }

  function resolveMoveUpTarget(input, state, pointerId, pointerType) {
    const captured = explicitCaptures.get(pointerId);
    if (captured) {
      if (isCaptureTargetUsable(captured)) {
        return { target: captured, fromCapture: 'explicit' };
      }
      explicitCaptures.delete(pointerId);
      dirtyCaptureIds.add(pointerId);
      drainCaptureChanges();
    }

    const isDirectManipulation = pointerType === 'touch' || pointerType === 'pen';
    if (state && isDirectManipulation && state.downTarget
      && !implicitReleaseSuppressed.has(pointerId) && !isDisplayNoneOrDetached(state.downTarget)) {
      if (isInertNode(state.downTarget) && input.type !== 'pointerup' && input.type !== 'pointercancel') {
        return resolveUncapturedTarget(input, pointerId, pointerType, { forClick: false });
      }
      implicitCaptures.set(pointerId, state.downTarget);
      return { target: state.downTarget, fromCapture: 'implicit' };
    }

    const resolved = resolveUncapturedTarget(input, pointerId, pointerType, { forClick: false });
    return { target: resolved.target, hitNode: resolved.hitNode, blockedReason: resolved.blockedReason, fromCapture: null };
  }

  function markPointerEnded(pointerId, reason) {
    endedPointers.set(pointerId, reason);
    if (endedPointers.size > 512) {
      const oldest = endedPointers.keys().next().value;
      endedPointers.delete(oldest);
    }
  }

  function buttonMaskForButton(button) {
    if (button === 1) return 4;
    if (button === 2) return 2;
    if (button === 3) return 8;
    if (button === 4) return 16;
    return 1;
  }

  function rememberTouchPrimary(pointerId, value) {
    touchPrimaryHistory.delete(pointerId);
    touchPrimaryHistory.set(pointerId, value);
    if (touchPrimaryHistory.size > 512) {
      const oldest = touchPrimaryHistory.keys().next().value;
      touchPrimaryHistory.delete(oldest);
    }
  }

  function route(input) {
    if (!isObject(input)) throw new TypeError('PointerRouter: input event object is required');
    const type = String(input.type || '');
    if (!POINTER_INPUT_TYPES.includes(type)) {
      throw new RangeError(`PointerRouter: unsupported event type '${type}'`);
    }

    const pointerId = normalizePointerId(input.pointerId);
    const targetShell = isObject(input.targetShell) ? input.targetShell : null;
    if (targetShell) ensureCaptureApi(targetShell);

    const existingState = activePointers.get(pointerId) || null;
    const pointerType = (typeof input.pointerType === 'string' && input.pointerType)
      || (existingState && existingState.pointerType)
      || 'mouse';

    const stateBeforeEvent = activePointers.get(pointerId) || null;
    let isPrimary;
    if (pointerType === 'mouse') {
      isPrimary = true;
    } else if (stateBeforeEvent && stateBeforeEvent.pointerType === pointerType && type !== 'pointerdown') {
      isPrimary = stateBeforeEvent.isPrimary;
    } else if (pointerType === 'touch') {
      if (type !== 'pointerdown' && stateBeforeEvent === null && type === 'click') {
        if (typeof input.isPrimary === 'boolean') isPrimary = input.isPrimary;
        else if (touchPrimaryHistory.has(pointerId)) isPrimary = touchPrimaryHistory.get(pointerId);
        else {
          let hasOtherActiveTouch = false;
          for (const [pid, st] of activePointers.entries()) {
            if (pid !== pointerId && st.pointerType === 'touch') { hasOtherActiveTouch = true; break; }
          }
          isPrimary = !hasOtherActiveTouch;
        }
      } else if (stateBeforeEvent && stateBeforeEvent.pointerType === 'touch' && type === 'pointerdown') {
        isPrimary = stateBeforeEvent.isPrimary;
      } else {
        let hasOtherActiveTouch = false;
        for (const [pid, st] of activePointers.entries()) {
          if (pid !== pointerId && st.pointerType === 'touch') { hasOtherActiveTouch = true; break; }
        }
        isPrimary = !hasOtherActiveTouch;
      }
    } else if (typeof input.isPrimary === 'boolean') {
      isPrimary = input.isPrimary;
    } else {
      isPrimary = true;
    }

    const clientX = Number(input.clientX || 0);
    const clientY = Number(input.clientY || 0);
    const timeStamp = input.timeStamp !== undefined ? input.timeStamp : now();
    const pressedButtons = stateBeforeEvent ? stateBeforeEvent.buttons : 0;
    const normalizedInput = Object.assign({}, input, { pointerId, pointerType, isPrimary, clientX, clientY, timeStamp });

    const baseResult = {
      type,
      pointerId,
      pointerType,
      isPrimary,
      dispatched: false,
      target: null,
      defaultPrevented: false,
      propagationStopped: false,
    };

    if (type === 'pointerdown') {
      endedPointers.delete(pointerId);
      implicitReleaseSuppressed.delete(pointerId);
      const downButton = input.button !== undefined ? Number(input.button) : 0;
      const downButtons = input.buttons !== undefined
        ? Number(input.buttons)
        : (pointerType === 'touch' ? 1 : buttonMaskForButton(downButton));
      const state = {
        pointerId,
        pointerType,
        isPrimary,
        button: downButton,
        buttons: downButtons,
        downX: clientX,
        downY: clientY,
        lastX: clientX,
        lastY: clientY,
        downTarget: null,
        downTargetShell: targetShell,
        moved: false,
        cancelled: false,
        defaultPrevented: false,
      };
      activePointers.set(pointerId, state);
      if (pointerType === 'touch') rememberTouchPrimary(pointerId, isPrimary);

      const resolved = resolveUncapturedTarget(normalizedInput, pointerId, pointerType, { forClick: false });
      const target = resolved.target;
      state.downTarget = target;
      if (!target) {
        updateHoverTarget(pointerId, pointerType, null, normalizedInput);
        return Object.assign(baseResult, { blockedReason: resolved.blockedReason });
      }
      const capturedTarget = explicitCaptures.get(pointerId);
      const useCaptureTarget = capturedTarget && isCaptureTargetUsable(capturedTarget) ? capturedTarget : null;
      if (useCaptureTarget) {
        state.downTarget = useCaptureTarget;
      }
      if ((pointerType === 'touch' || pointerType === 'pen') && !useCaptureTarget && target) {
        implicitCaptures.set(pointerId, target);
      }
      const downNormalized = Object.assign({}, normalizedInput, { buttons: downButtons });
      updateHoverTarget(pointerId, pointerType, useCaptureTarget || target, downNormalized);
      if (useCaptureTarget) processPendingCaptureBeforeEvent(pointerId);
      const eventTarget = useCaptureTarget || target;
      const eventObj = createEventObject('pointerdown', downNormalized, eventTarget, {
        pointerId, pointerType, isPrimary, button: downButton, buttons: downButtons,
      });
      const out = emitThrough(eventTarget, eventObj);
      if ((pointerType === 'touch' || pointerType === 'pen') && !useCaptureTarget
        && !implicitReleaseSuppressed.has(pointerId) && !explicitCaptures.has(pointerId)) {
        processPendingCaptureBeforeEvent(pointerId);
      }
      state.defaultPrevented = out.defaultPrevented;
      syncBackInput(input, eventObj);
      return Object.assign(baseResult, {
        dispatched: true,
        target: eventTarget,
        hitNode: resolved.hitNode,
        event: eventObj,
        defaultPrevented: out.defaultPrevented,
        propagationStopped: out.propagationStopped,
      });
    }

    if (type === 'pointermove') {
      const state = activePointers.get(pointerId) || null;
      if (!state && pointerType === 'touch') {
        return Object.assign(baseResult, { blockedReason: 'inactive-pointer' });
      }
      if (state) {
        state.lastX = clientX;
        state.lastY = clientY;
        if (input.buttons !== undefined) state.buttons = Number(input.buttons);
        const dist = Math.hypot(clientX - state.downX, clientY - state.downY);
        if (dist >= clickMoveSlop) state.moved = true;
      }

      const resolved = resolveMoveUpTarget(normalizedInput, state, pointerId, pointerType);
      const target = resolved.target;
      const buttons = input.buttons !== undefined ? input.buttons : (state ? state.buttons : 0);
      const moveNormalized = Object.assign({}, normalizedInput, { buttons });
      updateHoverTarget(pointerId, pointerType, target, moveNormalized);
      if (!target) {
        return Object.assign(baseResult, { blockedReason: resolved.blockedReason || 'no-target' });
      }
      processPendingCaptureBeforeEvent(pointerId);
      const eventObj = createEventObject('pointermove', moveNormalized, target, { pointerId, pointerType, isPrimary, buttons });
      const out = emitThrough(target, eventObj);
      syncBackInput(input, eventObj);
      return Object.assign(baseResult, {
        dispatched: true,
        target,
        fromCapture: resolved.fromCapture || null,
        event: eventObj,
        defaultPrevented: out.defaultPrevented,
        propagationStopped: out.propagationStopped,
      });
    }

    if (type === 'pointerup') {
      if (endedPointers.has(pointerId) && !activePointers.has(pointerId)) {
        return Object.assign(baseResult, { blockedReason: 'already-ended', endedAs: endedPointers.get(pointerId) });
      }
      const state = activePointers.get(pointerId) || null;
      const resolved = resolveMoveUpTarget(normalizedInput, state, pointerId, pointerType);
      const target = resolved.target;
      let out = { defaultPrevented: false, propagationStopped: false, event: null };
      let eventObj = null;
      if (target) {
        processPendingCaptureBeforeEvent(pointerId);
        eventObj = createEventObject('pointerup', normalizedInput, target, {
          pointerId,
          pointerType,
          isPrimary,
          buttons: input.buttons !== undefined ? input.buttons : 0,
        });
        out = emitThrough(target, eventObj);
        syncBackInput(input, eventObj);
      }

      releaseCaptureAfterTerminalEvent(pointerId, pointerType, clientX, clientY);
      activePointers.delete(pointerId);
      markPointerEnded(pointerId, 'up');
      if (pointerType === 'touch') rememberTouchPrimary(pointerId, isPrimary);

      const releaseNormalized = Object.assign({}, normalizedInput, { buttons: 0 });
      if (pointerType === 'touch') {
        clearHoverTarget(pointerId, pointerType, releaseNormalized);
      } else {
        const hoverResolved = resolveUncapturedTarget(releaseNormalized, pointerId, pointerType, { forClick: false });
        updateHoverTarget(pointerId, pointerType, hoverResolved.target, releaseNormalized);
      }

      let synthesizedClick = null;
      if (synthesizeClick && state && target && !state.moved && !state.cancelled
        && !state.defaultPrevented && !out.defaultPrevented
        && target === state.downTarget && isEligibleShell(target, { forClick: true })) {
        const clickEvt = createEventObject('click', normalizedInput, target, {
          pointerId,
          pointerType,
          isPrimary,
          detail: 1,
          button: 0,
          buttons: 0,
        });
        const clickOut = emitThrough(target, clickEvt);
        lastSynthClick = { pointerId, target, time: Number(now()) || timeStamp, x: clientX, y: clientY };
        synthesizedClick = clickEvt;
        void clickOut;
      }

      return Object.assign(baseResult, {
        dispatched: Boolean(target),
        target,
        fromCapture: resolved.fromCapture || null,
        event: eventObj,
        synthesizedClick,
        defaultPrevented: out.defaultPrevented,
        propagationStopped: out.propagationStopped,
      });
    }

    if (type === 'pointercancel') {
      if (endedPointers.has(pointerId) && !activePointers.has(pointerId)) {
        return Object.assign(baseResult, { blockedReason: 'already-ended', endedAs: endedPointers.get(pointerId) });
      }
      const state = activePointers.get(pointerId) || null;
      if (state) state.cancelled = true;
      const resolved = resolveMoveUpTarget(normalizedInput, state, pointerId, pointerType);
      const target = resolved.target;
      let out = { defaultPrevented: false, propagationStopped: false };
      let eventObj = null;
      if (target) {
        processPendingCaptureBeforeEvent(pointerId);
        eventObj = createEventObject('pointercancel', normalizedInput, target, {
          pointerId,
          pointerType,
          isPrimary,
          buttons: 0,
          cancelable: false,
        });
        out = emitThrough(target, eventObj);
        syncBackInput(input, eventObj);
      }
      releaseCaptureAfterTerminalEvent(pointerId, pointerType, clientX, clientY);
      activePointers.delete(pointerId);
      markPointerEnded(pointerId, 'cancel');
      if (pointerType === 'touch') rememberTouchPrimary(pointerId, isPrimary);

      const cancelNormalized = Object.assign({}, normalizedInput, { buttons: 0 });
      if (pointerType === 'touch') {
        clearHoverTarget(pointerId, pointerType, cancelNormalized);
      } else {
        const hoverResolved = resolveUncapturedTarget(cancelNormalized, pointerId, pointerType, { forClick: false });
        updateHoverTarget(pointerId, pointerType, hoverResolved.target, cancelNormalized);
      }
      return Object.assign(baseResult, {
        dispatched: Boolean(target),
        target,
        event: eventObj,
        defaultPrevented: out.defaultPrevented,
        propagationStopped: out.propagationStopped,
      });
    }

    const nowMs = Number(now()) || 0;
    if (type === 'click' && lastSynthClick && lastSynthClick.pointerId === pointerId && lastSynthClick.target
      && nowMs - lastSynthClick.time < clickDedupeWindowMs
      && Math.abs(lastSynthClick.x - clientX) <= 1 && Math.abs(lastSynthClick.y - clientY) <= 1) {
      return Object.assign(baseResult, { blockedReason: 'duplicate-click-deduped', deduped: true });
    }

    if (type !== 'click') {
      if (!stateBeforeEvent && pointerType === 'touch') {
        return Object.assign(baseResult, { blockedReason: 'inactive-pointer' });
      }
      const capturedTarget = explicitCaptures.get(pointerId);
      const prevHover = hoverTargets.get(hoverKeyFor(pointerId, pointerType)) || null;
      const isExitType = type === 'pointerout' || type === 'pointerleave';
      let resolved;
      if (capturedTarget && isCaptureTargetUsable(capturedTarget)) {
        resolved = { target: capturedTarget, fromCapture: 'explicit', blockedReason: null };
      } else if (isObject(input.targetShell) && input.needsHitTest !== true && isEligibleShell(input.targetShell, { forClick: false })) {
        resolved = { target: input.targetShell, fromCapture: null, blockedReason: null };
      } else if (isExitType && prevHover) {
        resolved = { target: prevHover, fromCapture: null, blockedReason: null };
      } else {
        const r = resolveUncapturedTarget(normalizedInput, pointerId, pointerType, { forClick: false });
        resolved = { target: r.target, hitNode: r.hitNode, blockedReason: r.blockedReason, fromCapture: null };
      }
      const target = resolved.target;
      if (type === 'pointerover' || type === 'pointerenter') {
        updateHoverTarget(pointerId, pointerType, target, normalizedInput, { emitBoundaries: false });
      } else if (type === 'pointerout' || type === 'pointerleave') {
        const nextHover = isObject(input.relatedTarget) ? input.relatedTarget : null;
        updateHoverTarget(pointerId, pointerType, nextHover, normalizedInput, { emitBoundaries: false });
      }
      const related = input.relatedTarget !== undefined
        ? input.relatedTarget
        : (type === 'pointerout' || type === 'pointerleave' ? null : prevHover);
      if (!target) {
        return Object.assign(baseResult, { blockedReason: resolved.blockedReason || 'no-target' });
      }
      processPendingCaptureBeforeEvent(pointerId);
      const isOverOut = type === 'pointerover' || type === 'pointerout';
      const eventObj = createEventObject(type, normalizedInput, target, {
        pointerId,
        pointerType,
        isPrimary,
        bubbles: isOverOut,
        cancelable: isOverOut,
        composed: input.composed !== undefined ? Boolean(input.composed) : isOverOut,
        buttons: input.buttons !== undefined ? input.buttons : (stateBeforeEvent ? stateBeforeEvent.buttons : 0),
        relatedTarget: related || null,
      });
      const out = emitThrough(target, eventObj);
      syncBackInput(input, eventObj);
      return Object.assign(baseResult, {
        dispatched: true,
        target,
        fromCapture: resolved.fromCapture || null,
        event: eventObj,
        defaultPrevented: out.defaultPrevented,
        propagationStopped: out.propagationStopped,
      });
    }

    let target = null;
    let hitNode = null;
    let blockedReason = null;
    const captured = explicitCaptures.get(pointerId);
    if (captured && isCaptureTargetUsable(captured)) {
      target = captured;
      processPendingCaptureBeforeEvent(pointerId);
    } else {
      const resolved = resolveUncapturedTarget(normalizedInput, pointerId, pointerType, { forClick: true });
      target = resolved.target;
      hitNode = resolved.hitNode || null;
      blockedReason = resolved.blockedReason;
    }

    if (!target) {
      return Object.assign(baseResult, { blockedReason });
    }
    if (isInertNode(target)) {
      return Object.assign(baseResult, { blockedReason: 'inert' });
    }
    if (isPointerEventsNone(target, deps)) {
      return Object.assign(baseResult, { blockedReason: 'pointer-events-none' });
    }
    if (isDisabled(target)) {
      return Object.assign(baseResult, { blockedReason: 'disabled' });
    }
    if (pointerType === 'mouse') {
      const clickNormalized = Object.assign({}, normalizedInput, { buttons: 0 });
      updateHoverTarget(pointerId, pointerType, target, clickNormalized);
    }

    const eventObj = createEventObject('click', normalizedInput, target, {
      pointerId,
      pointerType,
      isPrimary,
      detail: input.detail !== undefined ? input.detail : 1,
      button: input.button !== undefined ? input.button : 0,
      buttons: 0,
    });
    const out = emitThrough(target, eventObj);
    syncBackInput(input, eventObj);
    return Object.assign(baseResult, {
      dispatched: true,
      target,
      hitNode,
      event: eventObj,
      defaultPrevented: out.defaultPrevented,
      propagationStopped: out.propagationStopped,
    });
  }

  function normalizeCaptureArgs(a, b) {
    if (typeof a === 'number' || (typeof a === 'string' && b !== undefined && isObject(b))) {
      return { pointerId: a, target: b };
    }
    return { target: a, pointerId: b };
  }

  function installCaptureApi(target) {
    ensureCaptureApi(target);
    return target;
  }

  function elementFromPoint(x, y, options = {}) {
    const input = {
      type: 'elementFromPoint',
      pointerId: options.pointerId ?? 1,
      pointerType: options.pointerType || 'mouse',
      clientX: Number(x),
      clientY: Number(y),
      targetShell: options.targetShell ?? null,
    };
    if (isIrManagedShell(input.targetShell)) ensureGeometryFresh(input, input.pointerId, input.pointerType);
    const rawHit = typeof hitTest === 'function' ? hitTest(input.clientX, input.clientY, { type: 'elementFromPoint' }) : null;
    const { list } = hitCandidates(rawHit);
    // elementFromPoint returns the topmost element: scan paint order
    // top-down (explicit z, then later position), never first-in-list.
    const ordered = list.slice().sort((a, b) => {
      if (isAncestorOf(a, b)) return 1;
      if (isAncestorOf(b, a)) return -1;
      const za = zIndexOf(a) ?? 0;
      const zb = zIndexOf(b) ?? 0;
      if (za !== zb) return zb - za;
      return list.indexOf(b) - list.indexOf(a);
    });
    for (const item of ordered) {
      if (!isLogicalCandidateEligible(item, { forClick: false })) continue;
      const shell = mapToHostShell(item, input) || unwrapShellRef(item);
      if (shell && isNodeVisible(shell, deps) && !isInertNode(shell) && !isPointerEventsNone(shell, deps)) return shell;
    }
    if (input.targetShell && isEligibleShell(input.targetShell, { forClick: false })) return input.targetShell;
    return null;
  }

  const router = {
    handleEvent: route,
    dispatch: route,
    route,
    dispatchEvent: route,
    onPointerEvent: route,
    setPointerCapture(a, b) {
      const { target, pointerId } = normalizeCaptureArgs(a, b);
      return setPointerCaptureFor(target, pointerId);
    },
    releasePointerCapture(a, b) {
      const { target, pointerId } = normalizeCaptureArgs(a, b);
      if (!isObject(target)) {
        return releasePointerCaptureFor(explicitCaptures.get(pointerId), pointerId, true);
      }
      return releasePointerCaptureFor(target, pointerId, false);
    },
    hasPointerCapture(a, b) {
      if (b === undefined && (typeof a === 'number' || typeof a === 'string')) {
        return desiredCaptureFor(normalizePointerId(a)) !== null;
      }
      const { target, pointerId } = normalizeCaptureArgs(a, b);
      return hasPointerCaptureFor(target, pointerId);
    },
    getPointerCaptureTarget(pointerId) {
      return explicitCaptures.get(normalizePointerId(pointerId)) || null;
    },
    getActivePointer(pointerId) {
      const st = activePointers.get(normalizePointerId(pointerId));
      return st ? Object.assign({}, st) : null;
    },
    getActivePointers() {
      return Array.from(activePointers.values()).map((st) => Object.assign({}, st));
    },
    getHoverTarget(pointerId, pointerType = 'mouse') {
      const pt = pointerType || 'mouse';
      return hoverTargets.get(hoverKeyFor(normalizePointerId(pointerId), pt)) || null;
    },
    getHoveredTarget(pointerId, pointerType) {
      return this.getHoverTarget(pointerId, pointerType);
    },
    getHoverPosition(pointerId, pointerType = 'mouse') {
      const pos = hoverPositions.get(hoverKeyFor(normalizePointerId(pointerId), pointerType));
      return pos ? Object.assign({}, pos) : null;
    },
    installCaptureApi,
    attach: installCaptureApi,
    enhance: installCaptureApi,
    releaseAllCaptures() {
      explicitCaptures.clear();
      implicitCaptures.clear();
      implicitReleaseSuppressed.clear();
      touchPrimaryHistory.clear();
      for (const pid of Array.from(announcedCaptures.keys())) dirtyCaptureIds.add(pid);
      drainCaptureChanges();
      activePointers.clear();
      hoverTargets.clear();
      hoverPositions.clear();
    },
    elementFromPoint,
    hitTarget(x, y, options = {}) {
      return elementFromPoint(x, y, options);
    },
    isInert: isInertNode,
  };

  return router;
}

export default createPointerRouter;
