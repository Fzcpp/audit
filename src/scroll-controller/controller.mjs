import { cullItemsByViewport } from '../render-plan/visibility.mjs';
import { ScrollModel, createScrollContainer } from './scroll-model.mjs';
import {
  computeAxisOverscroll,
  distributeScrollDelta,
  normalizeOverscrollBehavior,
  parseOverscrollBehavior,
} from './overscroll-chain.mjs';

// ScrollCoordinator couples a ScrollModel with visibility culling and coalesced G0 origin shifts.
// - Multiple scrollTop/scrollLeft writes within one frame are immediately readable via CSSOM
//   properties, and collapse into at most one onOriginShift({ dx, dy, items }) per flush/commit.
// - readChildRect(childKey) before commit synchronously flushes the pending origin translation
//   (incrementing syncFlushCount once per non-empty flush) and returns current screen coordinates.
// - commit() clamps out-of-range scroll after contentSize shrink, flushes origin once, then runs
//   renderVisibilityFn(items, viewportRect, { cullMargin: overscanPx }) and diffs visible keys.
// - 'scroll' events are dispatched at most once per frame epoch with the latest scrollLeft/scrollTop
//   and bubbles:false, scheduled through scheduleFrame(fn) (default manual queue -> flushFrame()).
// - Pure G0 translation path: never calls session.sendDelta; kernelDeltaCalls is always 0.
// - M120: commits and geometry reads delegate the O(1) clamp/write path to the model and only
//   materialize origin items for children whose origin actually changed (unchanged children are
//   skipped via the model's origin table); getMetricsSnapshot() also exposes nodeVisitCount /
//   stickyEvalCount / originSyncCount so tests can prove the incremental bound without wall-clock.
//   Nested containers compose independently: each coordinator owns one model's scroll interval.
// - M902: overscrollBehaviorX/Y delegate to the model; distributeScrollDelta(dx, dy) walks this
//   coordinator's chain (this model, then each parentScroller) innermost-first, letting each
//   scroller consume what its bounds allow and propagating the leftover only under auto/chain
//   (contain/none swallow it). scrollChildIntoView/scrollIntoViewRect delegate to the model's
//   CSSOM View alignment computation.
// - M1073: wheel/drag dispatch (handleWheel/dispatchWheel/onWheel/scrollByDelta/dispatchDelta,
//   handleDragStart/Move/End, attach/attachWheel/attachDrag/detach) resolves the chain from the
//   event target (or attached target) innermost-first — never document root before an inner
//   scrollable child — and consumes each delta slice ONCE across the chain via model.setScroll
//   clamps plus per-axis overscroll-behavior (auto/chain propagate unconsumed remainder only;
//   contain/none swallow it without moving outer scrollers). Non-finite deltas and (0,0) deltas
//   are no-ops; pre-defaultPrevented or already-handled wheel events never double-apply.

function isFiniteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value);
}

function assertNonNegative(value, label) {
  if (!isFiniteNumber(value) || value < 0) {
    throw new RangeError(`${label}: expected finite number >= 0, got ${String(value)}`);
  }
  return value;
}

function normZero(value) {
  return value === 0 ? 0 : value;
}

function defineHidden(target, descriptors) {
  Object.defineProperties(target, descriptors);
  return target;
}

const NON_SCROLLABLE_OVERFLOW = new Set(['visible', 'clip']);
const LINE_HEIGHT_PX = 16;
const DEFAULT_PAGE_PX = 400;

function isObjectLike(value) {
  return value !== null && (typeof value === 'object' || typeof value === 'function');
}

function finiteOr(value, fallback) {
  return isFiniteNumber(value) ? value : fallback;
}

function readFiniteField(obj, key) {
  if (!isObjectLike(obj)) return undefined;
  try {
    const value = obj[key];
    return isFiniteNumber(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

function isNonScrollableOverflow(value) {
  return typeof value === 'string' && NON_SCROLLABLE_OVERFLOW.has(value.trim().toLowerCase());
}

function isGestureOverflow(value) {
  return typeof value === 'string'
    && (value.trim().toLowerCase() === 'auto' || value.trim().toLowerCase() === 'scroll');
}

function hasExplicitOverflow(value) {
  return typeof value === 'string' && value.trim() !== '';
}

function readStyleOverflow(style, axis) {
  if (!isObjectLike(style)) return undefined;
  const camel = axis === 'x' ? 'overflowX' : 'overflowY';
  const kebab = axis === 'x' ? 'overflow-x' : 'overflow-y';
  try {
    if (hasExplicitOverflow(style[camel])) return style[camel];
    if (hasExplicitOverflow(style[kebab])) return style[kebab];
    if (typeof style.getPropertyValue === 'function') {
      const viaGetter = style.getPropertyValue(kebab);
      if (hasExplicitOverflow(viaGetter)) return viaGetter;
    }
    const shorthand = style.overflow !== undefined ? style.overflow : style['overflow'];
    if (typeof shorthand === 'string') {
      const tokens = shorthand.trim().toLowerCase().split(/\s+/).filter(Boolean);
      if (tokens.length === 1) return tokens[0];
      if (tokens.length === 2) return axis === 'x' ? tokens[0] : tokens[1];
    }
  } catch {
    return undefined;
  }
  return undefined;
}

function readComputedOverflow(candidate, axis) {
  if (!isObjectLike(candidate)) return undefined;
  try {
    let cs = null;
    const view = candidate.ownerDocument && candidate.ownerDocument.defaultView;
    if (view && typeof view.getComputedStyle === 'function') cs = view.getComputedStyle(candidate);
    if (!cs && typeof candidate.getComputedStyle === 'function') cs = candidate.getComputedStyle();
    if (!cs && typeof globalThis !== 'undefined' && typeof globalThis.getComputedStyle === 'function'
      && candidate.nodeType !== undefined) {
      cs = globalThis.getComputedStyle(candidate);
    }
    if (isObjectLike(cs)) {
      const value = readStyleOverflow(cs, axis);
      if (hasExplicitOverflow(value)) return value;
    }
  } catch { /* computed style is best-effort */ }
  return undefined;
}

function readComputedOverscroll(candidate, axis) {
  if (!isObjectLike(candidate)) return undefined;
  try {
    let cs = null;
    const view = candidate.ownerDocument && candidate.ownerDocument.defaultView;
    if (view && typeof view.getComputedStyle === 'function') cs = view.getComputedStyle(candidate);
    if (!cs && typeof candidate.getComputedStyle === 'function') cs = candidate.getComputedStyle();
    if (!cs && typeof globalThis !== 'undefined' && typeof globalThis.getComputedStyle === 'function'
      && candidate.nodeType !== undefined) {
      cs = globalThis.getComputedStyle(candidate);
    }
    if (isObjectLike(cs)) return readNodeOverscrollMode(cs, axis);
  } catch { /* best-effort */ }
  return undefined;
}

function readNodeOverscrollMode(node, axis) {
  if (!isObjectLike(node)) return undefined;
  try {
    const longhand = axis === 'x' ? node.overscrollBehaviorX : node.overscrollBehaviorY;
    if (typeof longhand === 'string' && longhand.trim() !== '') return longhand;
    const style = node.style;
    if (isObjectLike(style)) {
      const camel = axis === 'x' ? 'overscrollBehaviorX' : 'overscrollBehaviorY';
      const kebab = axis === 'x' ? 'overscroll-behavior-x' : 'overscroll-behavior-y';
      const fromCamel = style[camel];
      if (typeof fromCamel === 'string' && fromCamel.trim() !== '') return fromCamel;
      const fromKebab = style[kebab];
      if (typeof fromKebab === 'string' && fromKebab.trim() !== '') return fromKebab;
      if (typeof style.getPropertyValue === 'function') {
        const viaGetter = style.getPropertyValue(kebab);
        if (typeof viaGetter === 'string' && viaGetter.trim() !== '') return viaGetter;
      }
      const styleShorthand = style.overscrollBehavior !== undefined ? style.overscrollBehavior : style['overscroll-behavior'];
      if (typeof styleShorthand === 'string' && styleShorthand.trim() !== '') {
        return parseOverscrollBehavior(styleShorthand)[axis];
      }
    }
    const shorthand = node.overscrollBehavior;
    if (typeof shorthand === 'string' && shorthand.trim() !== '') {
      return parseOverscrollBehavior(shorthand)[axis];
    }
    return undefined;
  } catch {
    return undefined;
  }
}

function readCandidateOverflow(candidate, axis) {
  const own = candidate && (axis === 'x' ? candidate.overflowX : candidate.overflowY);
  if (hasExplicitOverflow(own)) return own;
  const model = candidate && candidate.model;
  const fromModel = model && (axis === 'x' ? model.overflowX : model.overflowY);
  if (hasExplicitOverflow(fromModel)) return fromModel;
  const style = isObjectLike(candidate) ? (candidate.style || candidate.computedStyle) : undefined;
  const fromStyle = readStyleOverflow(style, axis);
  if (hasExplicitOverflow(fromStyle)) return fromStyle;
  const shorthand = candidate && candidate.overflow;
  if (typeof shorthand === 'string') {
    const tokens = shorthand.trim().toLowerCase().split(/\s+/).filter(Boolean);
    if (tokens.length >= 1) return axis === 'x' ? tokens[0] : (tokens[1] !== undefined ? tokens[1] : tokens[0]);
  }
  const fromComputed = readComputedOverflow(candidate, axis);
  if (hasExplicitOverflow(fromComputed)) return fromComputed;
  return undefined;
}

function candidateAxisMaxScroll(candidate, axis) {
  if (!isObjectLike(candidate)) return 0;
  const model = candidate.model;
  const explicitMax = readFiniteField(candidate, axis === 'x' ? 'maxScrollLeft' : 'maxScrollTop')
    ?? (model ? readFiniteField(model, axis === 'x' ? 'maxScrollLeft' : 'maxScrollTop') : undefined);
  let max = explicitMax;
  if (max === undefined) {
    const scrollSize = readFiniteField(candidate, axis === 'x' ? 'scrollWidth' : 'scrollHeight')
      ?? (model ? readFiniteField(model, axis === 'x' ? 'scrollWidth' : 'scrollHeight') : undefined);
    const clientSize = readFiniteField(candidate, axis === 'x' ? 'clientWidth' : 'clientHeight')
      ?? (model ? readFiniteField(model, axis === 'x' ? 'clientWidth' : 'clientHeight') : undefined);
    if (scrollSize !== undefined && clientSize !== undefined) max = scrollSize - clientSize;
  }
  if (max === undefined || !isFiniteNumber(max) || max <= 0) return 0;
  const overflow = readCandidateOverflow(candidate, axis);
  if (isNonScrollableOverflow(overflow)) return 0;
  return max;
}

function candidateAxisScrollable(candidate, axis, { gestureOnly = false } = {}) {
  if (!isObjectLike(candidate)) return false;
  const overflow = readCandidateOverflow(candidate, axis);
  if (isNonScrollableOverflow(overflow)) return false;
  if (overflow === 'hidden') return !gestureOnly;
  if (gestureOnly) {
    if (hasExplicitOverflow(overflow)) return isGestureOverflow(overflow);
    return candidateAxisMaxScroll(candidate, axis) > 0;
  }
  if (overflow === undefined) return true;
  return overflow === 'auto' || overflow === 'scroll' || overflow === 'hidden';
}

function entryGestureConsumable(entry, axis) {
  const overflow = entryOverflowMode(entry, axis);
  if (isNonScrollableOverflow(overflow)) return false;
  if (overflow === 'hidden') return false;
  if (hasExplicitOverflow(overflow)) return isGestureOverflow(overflow);
  const targetObj = entry.model || entry.node || entry.source;
  return candidateAxisMaxScroll(targetObj, axis) > 0 || (entry.model ? true : false);
}

function resolveEntryScroller(entry) {
  if (!entry) return null;
  if (entry.model) return entry;
  const node = entry.node || entry.source;
  if (isObjectLike(node)) {
    const assoc = node[CONTROLLER_ASSOC] || node.scrollCoordinator || node.coordinator || node._scrollCoordinator;
    if (assoc instanceof ScrollCoordinator) {
      return { source: assoc, model: assoc.model, coordinator: assoc, node, order: entry.order };
    }
    if (isObjectLike(assoc) && assoc.model && typeof assoc.model.setScroll === 'function') {
      return { source: node, model: assoc.model, coordinator: assoc instanceof ScrollCoordinator ? assoc : null, node, order: entry.order };
    }
  }
  return entry;
}

function spliceCoordinatorEntry(chain, coord) {
  if (!coord || !(coord.model instanceof ScrollModel)) return chain;
  if (chain.some((entry) => entry.model === coord.model || entry.coordinator === coord)) return chain;
  const anchorNodes = [coord._wheelTarget, coord._attachedElement, coord._target, coord.target];
  const anchorModels = [coord.model];
  let idx = chain.findIndex((entry) => (entry.node && anchorNodes.includes(entry.node)) || entry.source === coord.model);
  if (idx === -1) {
    idx = chain.findIndex((entry) => anchorModels.includes(entry.model) || anchorModels.includes(entry.source));
  }
  const coordEntry = toScrollerEntry(coord, idx === -1 ? chain.length : idx);
  if (!coordEntry) return chain;
  if (idx === -1) {
    chain.unshift(coordEntry);
    return chain;
  }
  chain.splice(idx, 0, coordEntry);
  return chain;
}

function originContainsCoord(chain, coord) {
  if (!coord || !isObjectLike(coord)) return false;
  return chain.some((entry) => entry.model === coord.model || entry.coordinator === coord
    || entry.source === coord || entry.source === coord.model
    || (entry.node && (entry.node === coord._wheelTarget || entry.node === coord._attachedElement || entry.node === coord._target)));
}

function candidateOffset(candidate, axis) {
  const key = axis === 'x' ? 'scrollLeft' : 'scrollTop';
  const direct = readFiniteField(candidate, key);
  if (direct !== undefined) return direct;
  const model = candidate && candidate.model;
  const fromModel = model ? readFiniteField(model, key) : undefined;
  return fromModel !== undefined ? fromModel : 0;
}

function axisHasRoom(candidate, axis, delta, { gestureOnly = false } = {}) {
  if (delta === 0 || !candidateAxisScrollable(candidate, axis, { gestureOnly })) return false;
  const max = candidateAxisMaxScroll(candidate, axis);
  const cur = Math.min(Math.max(candidateOffset(candidate, axis), 0), max);
  if (delta > 0) return cur < max;
  return cur > 0;
}

function canConsumeDelta(candidate, deltaX, deltaY, opts = {}) {
  if (!isObjectLike(candidate) || !isFiniteNumber(deltaX) || !isFiniteNumber(deltaY)) return false;
  if (deltaX === 0 && deltaY === 0) return false;
  const gestureOnly = opts.gestureOnly !== false;
  return (deltaX !== 0 && axisHasRoom(candidate, 'x', deltaX, { gestureOnly }))
    || (deltaY !== 0 && axisHasRoom(candidate, 'y', deltaY, { gestureOnly }));
}

function isDomNodeLike(value) {
  if (!isObjectLike(value) || value instanceof ScrollModel || value instanceof ScrollCoordinator) return false;
  if (value.nodeType !== undefined || typeof value.tagName === 'string') return true;
  return value.style !== undefined
    || value.parentNode !== undefined
    || typeof value.getBoundingClientRect === 'function';
}

function isCoordinatorLike(value) {
  return value instanceof ScrollCoordinator || (isObjectLike(value) && value.model instanceof ScrollModel);
}

const MODEL_TO_ELEMENT = new WeakMap();

function toScrollerEntry(value, index = 0) {
  if (!isObjectLike(value)) return null;
  if (value instanceof ScrollModel) {
    const node = MODEL_TO_ELEMENT.get(value) || null;
    return { source: value, model: value, coordinator: null, node, order: index };
  }
  if (isCoordinatorLike(value)) {
    const node = value._wheelTarget || value._attachedElement || MODEL_TO_ELEMENT.get(value.model) || null;
    return { source: value, model: value.model, coordinator: value, node, order: index };
  }
  const associated = value[CONTROLLER_ASSOC] || value.scrollCoordinator || value.coordinator || value._scrollCoordinator;
  if (associated instanceof ScrollCoordinator) {
    return { source: value, model: associated.model, coordinator: associated, node: value, order: index };
  }
  if (associated instanceof ScrollModel) {
    return { source: value, model: associated, coordinator: null, node: value, order: index };
  }
  if (value instanceof ScrollModel || typeof value.setScroll === 'function') {
    const model = value;
    const node = MODEL_TO_ELEMENT.get(model) || null;
    return { source: value, model, coordinator: null, node, order: index };
  }
  return { source: value, model: null, coordinator: null, node: value, order: index };
}

function entryParentNode(entry) {
  if (entry.node) {
    const parent = entry.node.parentNode || entry.node.parentElement || entry.node.parent;
    if (parent) return parent;
  }
  if (entry.model) {
    const parent = entry.model.parentScroller;
    if (!parent) return null;
    if (parent instanceof ScrollModel || isCoordinatorLike(parent)) return parent;
    if (isDomNodeLike(parent)) return parent;
  }
  return null;
}

function buildCandidateChain(start, options = {}) {
  const rawList = Array.isArray(options.chain)
    ? options.chain
    : (Array.isArray(options.candidates) ? options.candidates : (Array.isArray(options.models) ? options.models : null));
  if (rawList) {
    const out = [];
    const seen = new Set();
    for (const item of rawList) {
      const entry = toScrollerEntry(item, out.length);
      if (!entry || seen.has(entry.source)) continue;
      seen.add(entry.source);
      out.push(entry);
    }
    return out;
  }

  const chain = [];
  const seen = new Set();
  const visit = (raw, depth) => {
    if (depth > 256 || raw === null || raw === undefined) return;
    const key = isObjectLike(raw) ? raw : null;
    if (key && seen.has(key)) return;
    if (key) seen.add(key);

    const entry = toScrollerEntry(raw, chain.length);
    if (entry) chain.push(entry);

    let next = null;
    if (isCoordinatorLike(raw)) {
      next = raw.parentScroller || (raw.model && raw.model.parentScroller) || null;
    } else if (raw instanceof ScrollModel) {
      next = raw.parentScroller || null;
    } else if (isObjectLike(raw)) {
      next = raw.parentNode || raw.parentElement || raw.parentScroller || raw.scrollParent || null;
      if (next === raw) next = null;
      if (!next && raw[CONTROLLER_ASSOC]) {
        next = raw[CONTROLLER_ASSOC].parentScroller || null;
      }
    }
    visit(next, depth + 1);
  };
  visit(start, 0);

  if (options.root && !chain.some((entry) => entry.source === options.root)) {
    const rootEntry = toScrollerEntry(options.root, chain.length);
    if (rootEntry) chain.push(rootEntry);
  }
  return chain;
}

function readViewportSize(viewport) {
  if (!isObjectLike(viewport)) return { w: undefined, h: undefined, lineHeight: undefined };
  const readFrom = (obj) => ({
    w: finiteOr(obj.w, undefined) ?? finiteOr(obj.width, undefined) ?? finiteOr(obj.clientWidth, undefined),
    h: finiteOr(obj.h, undefined) ?? finiteOr(obj.height, undefined) ?? finiteOr(obj.clientHeight, undefined),
    lineHeight: finiteOr(obj.lineHeight, undefined),
  });
  const direct = readFrom(viewport);
  if ((direct.w !== undefined && direct.h !== undefined) || !isObjectLike(viewport.viewportRect)) {
    return direct;
  }
  const nested = readFrom(viewport.viewportRect);
  return {
    w: direct.w !== undefined ? direct.w : nested.w,
    h: direct.h !== undefined ? direct.h : nested.h,
    lineHeight: direct.lineHeight !== undefined ? direct.lineHeight : nested.lineHeight,
  };
}

function toCssDelta(deltaX, deltaY, deltaMode, viewport) {
  if (!isFiniteNumber(deltaX) || !isFiniteNumber(deltaY)) return null;
  const mode = isFiniteNumber(deltaMode) ? Math.trunc(deltaMode) : 0;
  let scaleX = 1;
  let scaleY = 1;
  if (mode === 1) {
    const { lineHeight } = readViewportSize(viewport);
    scaleX = lineHeight !== undefined && lineHeight > 0 ? lineHeight : LINE_HEIGHT_PX;
    scaleY = scaleX;
  } else if (mode === 2) {
    const { w: vpW, h: vpH } = readViewportSize(viewport);
    scaleX = vpW !== undefined && vpW > 0 ? vpW : DEFAULT_PAGE_PX;
    scaleY = vpH !== undefined && vpH > 0 ? vpH : DEFAULT_PAGE_PX;
  }
  const outX = normZero(deltaX * scaleX);
  const outY = normZero(deltaY * scaleY);
  if (!isFiniteNumber(outX) || !isFiniteNumber(outY)) return null;
  return { dx: outX, dy: outY };
}

function entryOverflowMode(entry, axis) {
  const value = readCandidateOverflow(entry.model || entry.node || entry.source, axis);
  if (typeof value === 'string') return value.trim().toLowerCase();
  return undefined;
}

function entryOverscrollMode(entry, axis) {
  try {
    if (entry.model) {
      const mode = axis === 'x' ? entry.model.overscrollBehaviorX : entry.model.overscrollBehaviorY;
      if (mode !== undefined) return normalizeOverscrollBehavior(mode);
      if (entry.model.overscrollBehavior !== undefined) {
        return normalizeOverscrollBehavior(parseOverscrollBehavior(entry.model.overscrollBehavior)[axis]);
      }
    }
    const node = entry.node || entry.source;
    const fromNode = readNodeOverscrollMode(node, axis);
    if (fromNode !== undefined) return normalizeOverscrollBehavior(fromNode);
    const fromComputed = readComputedOverscroll(node, axis);
    if (fromComputed !== undefined) return normalizeOverscrollBehavior(fromComputed);
    if (entry.model) return 'auto';
    return 'auto';
  } catch {
    return 'auto';
  }
}

function applyAxisSlice(entry, axis, delta) {
  if (delta === 0) return { applied: 0, propagated: 0, swallowed: 0 };
  const overflow = entryOverflowMode(entry, axis);
  const isModel = Boolean(entry.model);
  if (overflow === 'visible' || overflow === 'clip') {
    return { applied: 0, propagated: normZero(delta), swallowed: 0 };
  }
  if (!isModel && overflow !== undefined && !isGestureOverflow(overflow)) {
    return { applied: 0, propagated: normZero(delta), swallowed: 0 };
  }

  const targetObj = entry.model || entry.node || entry.source;
  const curX = candidateOffset(targetObj, 'x');
  const curY = candidateOffset(targetObj, 'y');
  const current = axis === 'x' ? curX : curY;
  const maxScroll = entry.model
    ? finiteOr(axis === 'x' ? entry.model.maxScrollLeft : entry.model.maxScrollTop, 0)
    : candidateAxisMaxScroll(targetObj, axis);
  const mode = entryOverscrollMode(entry, axis);
  const plan = computeAxisOverscroll(current, maxScroll, delta, mode, axis === 'x' ? 'dx' : 'dy');
  if (plan.applied === 0) {
    return { applied: 0, propagated: plan.propagated, swallowed: plan.swallowed };
  }

  const nextLeft = axis === 'x' ? plan.target : curX;
  const nextTop = axis === 'y' ? plan.target : curY;
  let afterX = curX;
  let afterY = curY;
  if (entry.model) {
    try {
      entry.model.setScroll(nextLeft, nextTop);
    } catch {
      return { applied: 0, propagated: 0, swallowed: normZero(delta) };
    }
    afterX = candidateOffset(entry.model, 'x');
    afterY = candidateOffset(entry.model, 'y');
  } else {
    const node = entry.node || entry.source;
    try {
      if (axis === 'x') node.scrollLeft = nextLeft;
      else node.scrollTop = nextTop;
    } catch {
      return { applied: 0, propagated: 0, swallowed: normZero(delta) };
    }
    afterX = candidateOffset(node, 'x');
    afterY = candidateOffset(node, 'y');
  }

  const actualApplied = axis === 'x' ? afterX - curX : afterY - curY;
  const signedApplied = (actualApplied !== 0 && Math.sign(actualApplied) === Math.sign(delta))
    ? Math.sign(delta) * Math.min(Math.abs(actualApplied), Math.abs(plan.applied))
    : 0;
  if (signedApplied !== 0) dispatchLocalScrollEvent(entry);
  const rest = normZero(delta - signedApplied);
  const allowsChain = mode === 'auto' || mode === 'chain';
  return {
    applied: normZero(signedApplied),
    propagated: allowsChain ? rest : 0,
    swallowed: allowsChain ? 0 : rest,
  };
}

function applyLocalOnlySlice(entry, dx, dy) {
  const targetObj = entry.model || entry.node || entry.source;
  const curX = candidateOffset(targetObj, 'x');
  const curY = candidateOffset(targetObj, 'y');
  const maxX = entry.model ? finiteOr(entry.model.maxScrollLeft, 0) : candidateAxisMaxScroll(targetObj, 'x');
  const maxY = entry.model ? finiteOr(entry.model.maxScrollTop, 0) : candidateAxisMaxScroll(targetObj, 'y');
  const canX = dx !== 0 && isFiniteNumber(dx) && candidateAxisScrollable(targetObj, 'x', { gestureOnly: true });
  const canY = dy !== 0 && isFiniteNumber(dy) && candidateAxisScrollable(targetObj, 'y', { gestureOnly: true });
  const overflowX = entryOverflowMode(entry, 'x');
  const overflowY = entryOverflowMode(entry, 'y');
  const nextX = (canX && !isNonScrollableOverflow(overflowX))
    ? Math.min(Math.max(curX + dx, 0), Math.max(0, maxX))
    : curX;
  const nextY = (canY && !isNonScrollableOverflow(overflowY))
    ? Math.min(Math.max(curY + dy, 0), Math.max(0, maxY))
    : curY;

  let afterX = curX;
  let afterY = curY;
  if (nextX !== curX || nextY !== curY) {
    try {
      if (entry.model) {
        entry.model.setScroll(nextX, nextY);
        afterX = candidateOffset(entry.model, 'x');
        afterY = candidateOffset(entry.model, 'y');
      } else {
        const node = entry.node || entry.source;
        node.scrollLeft = nextX;
        node.scrollTop = nextY;
        afterX = candidateOffset(node, 'x');
        afterY = candidateOffset(node, 'y');
      }
    } catch {
      afterX = curX;
      afterY = curY;
    }
  }
  const appliedX = normZero(afterX - curX);
  const appliedY = normZero(afterY - curY);
  if (appliedX !== 0 || appliedY !== 0) dispatchLocalScrollEvent(entry);
  return { appliedX, appliedY };
}

function emptyDispatchResult() {
  return {
    trail: [],
    deltaX: 0,
    deltaY: 0,
    appliedX: 0,
    appliedY: 0,
    remainingDeltaX: 0,
    remainingDeltaY: 0,
    exhausted: true,
    consumed: false,
    prevented: false,
    handled: false,
    target: null,
    entry: null,
  };
}

function executeDeltaDispatch(coord, deltaX, deltaY, options = {}, startTarget = null) {
  if (!isFiniteNumber(deltaX) || !isFiniteNumber(deltaY) || (deltaX === 0 && deltaY === 0)) {
    return emptyDispatchResult();
  }
  const event = isObjectLike(options.event) ? options.event : (isObjectLike(deltaX) ? deltaX : null);
  if (isEventAlreadyHandled(event)) return emptyDispatchResult();

  let chain;
  if (Array.isArray(options.chain)) {
    chain = buildCandidateChain(null, { chain: options.chain }).map((entry) => resolveEntryScroller(entry));
  } else if (Array.isArray(options.candidates) || Array.isArray(options.models)) {
    chain = buildCandidateChain(null, {
      candidates: options.candidates,
      models: options.models,
      root: options.root,
    }).map((entry) => resolveEntryScroller(entry));
  } else {
    const explicitOrigin = startTarget || options.startTarget || options.from || options.element || options.target;
    const origin = explicitOrigin || (coord ? (coord._target || coord._wheelTarget || coord.model) : null);
    chain = buildCandidateChain(origin, { root: options.root }).map((entry) => resolveEntryScroller(entry));
    if (coord && coord.model) {
      spliceCoordinatorEntry(chain, coord);
      const originIsSelf = !explicitOrigin || origin === coord.model || origin === coord._target || origin === coord._wheelTarget
        || chain.some((entry) => entry.model === coord.model || entry.coordinator === coord);
      if (originIsSelf) {
        const seenModels = new Set(chain.map((entry) => entry.model).filter(Boolean));
        let parentRaw = coord.model.parentScroller;
        const seenRaw = new Set();
        while (parentRaw && !seenRaw.has(parentRaw)) {
          seenRaw.add(parentRaw);
          const parentEntry = resolveEntryScroller(toScrollerEntry(parentRaw, chain.length));
          parentRaw = parentEntry ? entryParentNode(parentEntry) : null;
          if (!parentEntry) continue;
          if (parentEntry.model && seenModels.has(parentEntry.model)) continue;
          if (parentEntry.model) seenModels.add(parentEntry.model);
          chain.push(parentEntry);
        }
      }
    }
  }


  const result = emptyDispatchResult();
  const singleScroller = options.chainRemainder === false || options.contain === true || options.chain === false;

  if (singleScroller) {
    const gestureOnly = options.gestureOnly !== false;
    let firstEntry = null;
    const entryCanConsume = (entry) => {
      if (!gestureOnly) {
        const targetObj = entry.model || entry.node || entry.source;
        return canConsumeDelta(targetObj, deltaX, deltaY, { gestureOnly });
      }
      const canX = deltaX !== 0 && entryGestureConsumable(entry, 'x') && axisHasRoom(entry.model || entry.node || entry.source, 'x', deltaX, { gestureOnly: true });
      const canY = deltaY !== 0 && entryGestureConsumable(entry, 'y') && axisHasRoom(entry.model || entry.node || entry.source, 'y', deltaY, { gestureOnly: true });
      return canX || canY;
    };
    // Single-scroller mode consumes on the FIRST scroller in the chain only. Non-scrollable
    // wrappers (visible/clip, or non-gesture overflow) ahead of it pass through, but once the
    // first scrollable entry is reached the delta never escapes to an ancestor — even at its
    // limit — because the remainder is swallowed locally per single-consume semantics. An
    // explicit `target` option still names that first entry directly.
    for (const entry of chain) {
      firstEntry = entry;
      if (entryCanConsume(entry)) break;
      const anyGesture = entryGestureConsumable(entry, 'x') || entryGestureConsumable(entry, 'y');
      if (anyGesture) break;
    }
    if (!firstEntry) return result;
    // A non-gesture first entry (visible/clip/hidden wrapper placed first explicitly) that
    // cannot consume must not block silently: treat as pass-through by delegating to the
    // generic gesture search only when the caller explicitly placed it via `target`.
    if (!entryCanConsume(firstEntry) && options.target && chain.length > 1) {
      const fallback = chain.find((entry) => entryCanConsume(entry));
      if (fallback) firstEntry = fallback;
    }
    const applied = applyLocalOnlySlice(firstEntry, deltaX, deltaY);
    const targetObj = firstEntry.source;
    result.target = targetObj;
    result.entry = firstEntry;
    result.appliedX = applied.appliedX;
    result.appliedY = applied.appliedY;
    result.remainingDeltaX = normZero(deltaX - applied.appliedX);
    result.remainingDeltaY = normZero(deltaY - applied.appliedY);
    result.consumed = applied.appliedX !== 0 || applied.appliedY !== 0;
    result.exhausted = result.consumed;
    result.trail.push({
      model: firstEntry.model || undefined,
      target: targetObj,
      node: firstEntry.node || undefined,
      containerId: (firstEntry.model || targetObj).containerId ?? null,
      deltaX: applied.appliedX,
      deltaY: applied.appliedY,
      appliedX: applied.appliedX,
      appliedY: applied.appliedY,
      remainingDeltaX: 0,
      remainingDeltaY: 0,
      swallowedDeltaX: result.remainingDeltaX,
      swallowedDeltaY: result.remainingDeltaY,
    });
    result.prevented = stopEventPropagation(event, true);
    markEventHandled(event);
    result.handled = true;
    return result;
  }

  let remainingX = deltaX;
  let remainingY = deltaY;
  let swallowedOnly = false;

  for (let i = 0; i < chain.length; i += 1) {
    if (remainingX === 0 && remainingY === 0) break;
    const entry = chain[i];
    const ax = applyAxisSlice(entry, 'x', remainingX);
    const ay = applyAxisSlice(entry, 'y', remainingY);
    const touched = ax.applied !== 0 || ay.applied !== 0 || ax.swallowed !== 0 || ay.swallowed !== 0;
    if (touched) {
      const targetObj = entry.source;
      if (!result.target) {
        result.target = targetObj;
        result.entry = entry;
      }
      result.trail.push({
        model: entry.model || undefined,
        target: targetObj,
        node: entry.node || undefined,
        containerId: (entry.model || targetObj).containerId ?? null,
        deltaX: ax.applied,
        deltaY: ay.applied,
        appliedX: ax.applied,
        appliedY: ay.applied,
        remainingDeltaX: ax.propagated,
        remainingDeltaY: ay.propagated,
        swallowedDeltaX: ax.swallowed,
        swallowedDeltaY: ay.swallowed,
      });
      result.appliedX = normZero(result.appliedX + ax.applied);
      result.appliedY = normZero(result.appliedY + ay.applied);
    }
    if (ax.swallowed !== 0 || ay.swallowed !== 0) swallowedOnly = true;
    remainingX = ax.propagated;
    remainingY = ay.propagated;
  }

  result.consumed = result.appliedX !== 0 || result.appliedY !== 0;
  result.remainingDeltaX = remainingX;
  result.remainingDeltaY = remainingY;
  result.exhausted = remainingX === 0 && remainingY === 0;

  if (result.consumed || swallowedOnly) {
    result.prevented = stopEventPropagation(event, true);
    markEventHandled(event);
    result.handled = true;
  }
  return result;
}

export function normalizeWheelDelta(deltaX, deltaY, deltaMode, viewport) {
  if (isObjectLike(deltaX)) {
    const ev = deltaX;
    const vp = viewport !== undefined ? viewport : deltaY;
    return toCssDelta(
      ev.deltaX !== undefined ? ev.deltaX : 0,
      ev.deltaY !== undefined ? ev.deltaY : 0,
      ev.deltaMode !== undefined ? ev.deltaMode : 0,
      vp,
    );
  }
  return toCssDelta(deltaX, deltaY, deltaMode, viewport);
}

export function canConsumeScrollDelta(candidate, deltaX, deltaY, options) {
  if (isObjectLike(deltaX)) {
    const opts = isObjectLike(deltaY) ? deltaY : (options || {});
    const dx = deltaX.deltaX !== undefined ? deltaX.deltaX : (deltaX.dx !== undefined ? deltaX.dx : 0);
    const dy = deltaX.deltaY !== undefined ? deltaX.deltaY : (deltaX.dy !== undefined ? deltaX.dy : 0);
    return canConsumeDelta(candidate, dx, dy, opts);
  }
  if (!isFiniteNumber(deltaX) || !isFiniteNumber(deltaY)) return false;
  return canConsumeDelta(candidate, deltaX, deltaY, options || {});
}

export function pickScrollTarget(target, deltaX, deltaY, options = {}) {
  if (!isFiniteNumber(deltaX) || !isFiniteNumber(deltaY) || (deltaX === 0 && deltaY === 0)) return null;
  const chain = buildCandidateChain(target, options);
  for (const entry of chain) {
    const candidate = entry.model || entry.node || entry.source;
    if (canConsumeDelta(candidate, deltaX, deltaY, { gestureOnly: options.gestureOnly !== false })) {
      return entry.node || entry.source;
    }
  }
  return null;
}

export function findScrollTarget(target, deltaX, deltaY, options) {
  return pickScrollTarget(target, deltaX, deltaY, options);
}

export function dispatchWheelToChain(startTarget, deltaX, deltaY, options = {}) {
  if (isObjectLike(deltaX) && (deltaX.type === 'wheel' || deltaX.deltaY !== undefined || deltaX.deltaX !== undefined)) {
    const ev = deltaX;
    const opts = (deltaY && typeof deltaY === 'object') ? deltaY : (options || {});
    const css = toCssDelta(
      ev.deltaX !== undefined ? ev.deltaX : 0,
      ev.deltaY !== undefined ? ev.deltaY : 0,
      ev.deltaMode !== undefined ? ev.deltaMode : 0,
      opts.viewport || (startTarget && startTarget.viewportRect) || startTarget || undefined,
    );
    if (!css) return emptyDispatchResult();
    return executeDeltaDispatch(opts.coordinator || null, css.dx, css.dy, { ...opts, event: ev }, startTarget);
  }
  if (!isFiniteNumber(deltaX) || !isFiniteNumber(deltaY)) return emptyDispatchResult();
  return executeDeltaDispatch(null, deltaX, deltaY, { ...options, event: options.event }, startTarget);
}

function dispatchLocalScrollEvent(entry) {
  const target = entry.node || entry.source;
  if (!target || typeof target.dispatchEvent !== 'function') return;
  if (entry.model) return;
  try {
    const doc = target.ownerDocument;
    let event;
    if (doc && typeof doc.createEvent === 'function') {
      event = doc.createEvent('Event');
      event.initEvent('scroll', false, false);
    } else {
      event = { type: 'scroll', bubbles: false, cancelable: false };
    }
    target.dispatchEvent(event);
  } catch { /* dispatch failures never break scroll position updates */ }
}

function stopEventPropagation(event, consumedOrPrevented) {
  if (!isObjectLike(event) || !consumedOrPrevented) return false;
  let prevented = false;
  try {
    if (event.cancelable !== false && typeof event.preventDefault === 'function') {
      event.preventDefault();
      prevented = event.defaultPrevented !== false;
    }
    if (typeof event.stopPropagation === 'function') event.stopPropagation();
  } catch { /* host event objects may throw on cancel */ }
  return prevented || true;
}

function isEventAlreadyHandled(event) {
  if (!isObjectLike(event)) return false;
  try {
    if (event.defaultPrevented === true) return true;
    if (event.scrollControllerHandled === true || event.__scrollControllerHandled === true) return true;
    return false;
  } catch {
    return false;
  }
}

function markEventHandled(event) {
  if (!isObjectLike(event)) return;
  try {
    event.scrollControllerHandled = true;
  } catch { /* frozen event */ }
}

const CONTROLLER_ASSOC = Symbol('lowpoly.scrollCoordinator');

function resolveModelFromOptions(options) {
  const candidate = options.model || options.scrollModel
    || (options.container && typeof options.container.setScroll === 'function' ? options.container : null);
  if (candidate) {
    if (typeof candidate.setScroll !== 'function' || typeof candidate.registerChild !== 'function') {
      throw new TypeError('createScrollCoordinator: model must be a ScrollModel instance');
    }
    return candidate;
  }
  const base = options.containerOptions || options.modelOptions;
  const modelOpts = base ? Object.assign({}, options, base) : options;
  return new ScrollModel(modelOpts);
}

function extractChildKeyFromEntry(entry, fallbackLookup) {
  if (entry === null || entry === undefined) return undefined;
  if (typeof entry !== 'object') return entry;
  if (entry.childKey !== undefined) return entry.childKey;
  if (entry.key !== undefined && entry.rect === undefined) return entry.key;
  if (entry.item && typeof entry.item === 'object') {
    return extractChildKeyFromEntry(entry.item, fallbackLookup);
  }
  if (fallbackLookup && fallbackLookup.has(entry)) return fallbackLookup.get(entry);
  if (entry.key !== undefined) return entry.key;
  if (entry.id !== undefined) return entry.id;
  return undefined;
}

export class ScrollCoordinator {
  constructor(options = {}) {
    if (!options || typeof options !== 'object') throw new TypeError('createScrollCoordinator: options must be an object');
    this.model = resolveModelFromOptions(options);

    this.renderVisibilityFn = typeof options.renderVisibilityFn === 'function'
      ? options.renderVisibilityFn
      : cullItemsByViewport;
    this.onOriginShift = typeof options.onOriginShift === 'function' ? options.onOriginShift : null;
    this.onScrollEvent = typeof options.onScrollEvent === 'function' ? options.onScrollEvent : null;

    this._customScheduleFrame = typeof options.scheduleFrame === 'function' ? options.scheduleFrame : null;
    this._customCancelFrame = typeof options.cancelFrame === 'function' ? options.cancelFrame : null;
    this._manualFrameQueue = [];
    this._inScheduleCall = false;

    this._overscanPx = options.overscanPx !== undefined
      ? assertNonNegative(options.overscanPx, 'overscanPx')
      : (options.overscan !== undefined ? assertNonNegative(options.overscan, 'overscan') : 0);
    this.applyToTargets = options.applyToTargets !== false;

    this._committedScrollLeft = this.model.scrollLeft;
    this._committedScrollTop = this.model.scrollTop;
    this._visibleKeys = new Set();
    this._lastVisibleResult = null;

    this.syncFlushCount = 0;
    this.commitCount = 0;
    this.originShiftCount = 0;
    this.kernelDeltaCalls = 0;
    this.kernelSteps = 0;
    this._scrollEventPending = false;
    this._scrollRafPending = false;
    this._scrollRafEntry = null;
    this._disposed = false;

    const self = this;
    this.metrics = {
      get syncFlushCount() { return self.syncFlushCount; },
      get commitCount() { return self.commitCount; },
      get originShiftCount() { return self.originShiftCount; },
      get kernelDeltaCalls() { return 0; },
      get kernelSteps() { return 0; },
      get lastCommit() { return self._lastVisibleResult; },
    };

    this._unsubscribe = this.model.subscribe((result) => {
      if (result && result.changed) this._onModelScrollChanged();
    });

    if (Array.isArray(options.children)) {
      for (const entry of options.children) {
        if (!entry || typeof entry !== 'object') continue;
        const key = entry.childKey !== undefined
          ? entry.childKey
          : (entry.key !== undefined ? entry.key : entry.id);
        this.registerChild(key, entry);
      }
    }

    this._target = options.target && !options.target.model ? options.target : (options.element || this.model);
    this._root = options.root || null;
    this._wheelOptions = isObjectLike(options.wheelOptions) ? { ...options.wheelOptions } : {};
    this._wheelListeners = [];
    this._dragListeners = [];
    this._dragState = null;
    this._attachedElement = null;
    if (this._wheelOptions.deltaMode !== undefined && options.deltaMode === undefined) {
      this._defaultDeltaMode = this._wheelOptions.deltaMode;
    } else {
      this._defaultDeltaMode = options.deltaMode !== undefined ? options.deltaMode : 0;
    }

    const attachElement = options.element
      || (options.target && typeof options.target.addEventListener === 'function' ? options.target : null);
    if (attachElement && typeof attachElement.addEventListener === 'function'
      && options.attachWheel !== false && options.autoAttach !== false) {
      this.attach(attachElement, isObjectLike(options.wheelOptions) ? options.wheelOptions : undefined);
    }
  }

  get target() { return this._target; }
  set target(value) { this._target = value; }

  get scrollModel() { return this.model; }
  get container() { return this.model; }

  get containerId() { return this.model.containerId; }
  set containerId(value) { this.model.containerId = value; }

  get scrollTop() { return this.model.scrollTop; }
  set scrollTop(value) {
    if (typeof value === 'number' && !Number.isFinite(value)) return;
    this.model.scrollTop = value;
  }

  get scrollLeft() { return this.model.scrollLeft; }
  set scrollLeft(value) {
    if (typeof value === 'number' && !Number.isFinite(value)) return;
    this.model.scrollLeft = value;
  }

  get overflowX() { return this.model.overflowX; }
  set overflowX(value) { this.model.overflowX = value; }

  get overflowY() { return this.model.overflowY; }
  set overflowY(value) { this.model.overflowY = value; }

  get scrollBehavior() { return this.model.scrollBehavior; }
  set scrollBehavior(value) { this.model.scrollBehavior = value; }

  get overscrollBehaviorX() { return this.model.overscrollBehaviorX; }
  set overscrollBehaviorX(value) { this.model.overscrollBehaviorX = value; }

  get overscrollBehaviorY() { return this.model.overscrollBehaviorY; }
  set overscrollBehaviorY(value) { this.model.overscrollBehaviorY = value; }

  get overscrollBehavior() { return this.model.overscrollBehavior; }
  set overscrollBehavior(value) { this.model.overscrollBehavior = value; }

  get parentScroller() { return this.model.parentScroller; }
  set parentScroller(value) { this.model.parentScroller = value; }

  get viewportRect() { return this.model.viewportRect; }
  set viewportRect(value) { this.model.viewportRect = value; }

  get contentSize() { return this.model.contentSize; }
  set contentSize(value) { this.model.contentSize = value; }

  get clientWidth() { return this.model.clientWidth; }
  get clientHeight() { return this.model.clientHeight; }
  get scrollWidth() { return this.model.scrollWidth; }
  get scrollHeight() { return this.model.scrollHeight; }
  get maxScrollLeft() { return this.model.maxScrollLeft; }
  get maxScrollTop() { return this.model.maxScrollTop; }

  get overscanPx() { return this._overscanPx; }
  set overscanPx(value) { this._overscanPx = assertNonNegative(value, 'overscanPx'); }

  get visibleKeys() { return Array.from(this._visibleKeys.values()); }
  get originShiftCountValue() { return this.originShiftCount; }

  getClientWidth() { return this.model.clientWidth; }
  getClientHeight() { return this.model.clientHeight; }
  getScrollWidth() { return this.model.scrollWidth; }
  getScrollHeight() { return this.model.scrollHeight; }

  setContentSize(sizeOrW, maybeH) { return this.model.setContentSize(sizeOrW, maybeH); }
  setViewportRect(rectOrX, y, w, h) { return this.model.setViewportRect(rectOrX, y, w, h); }
  setOverflow(overflowX, overflowY) { return this.model.setOverflow(overflowX, overflowY); }
  setOverscrollBehavior(overscrollBehaviorX, overscrollBehaviorY) {
    return this.model.setOverscrollBehavior(overscrollBehaviorX, overscrollBehaviorY);
  }

  setParentScroller(parentScroller) {
    this.model.setParentScroller(parentScroller);
    return this;
  }

  whoChainsTo(axis) { return this.model.whoChainsTo(axis); }

  scrollChildIntoView(childKey, options) {
    return this.model.scrollChildIntoView(childKey, options);
  }

  scrollIntoViewRect(targetRect, options) {
    return this.model.scrollIntoViewRect(targetRect, options);
  }

  // Apply a wheel/pointer scroll delta to this scroller first, then propagate the unconsumed
  // remainder up the parentScroller chain per-axis unless a container's overscroll mode is
  // contain/none. The `models` option is the explicit escape hatch for a caller-managed chain;
  // the default chain is [this.model, ...ancestor models]. Accepts (dx, dy) or a {dx, dy} /
  // {deltaX, deltaY} object. Returns distributeScrollDelta's trail plus the unconsumed rest.
  distributeScrollDelta(dx, dy, opts = {}) {
    let deltaX = dx;
    let deltaY = dy;
    if (dx !== null && typeof dx === 'object') {
      // Object form ({dx, dy} / {deltaX, deltaY}): a missing axis defaults to 0 rather than
      // propagating `undefined` into the pure function's finite-number check.
      deltaX = dx.dx !== undefined ? dx.dx : (dx.deltaX !== undefined ? dx.deltaX : 0);
      deltaY = dx.dy !== undefined ? dx.dy : (dx.deltaY !== undefined ? dx.deltaY : 0);
      if (opts === undefined || opts === null) opts = {};
    }
    if (opts === undefined || opts === null) opts = {};
    if (!isFiniteNumber(deltaX) || !isFiniteNumber(deltaY)) {
      return {
        trail: [],
        remainingDeltaX: 0,
        remainingDeltaY: 0,
        exhausted: true,
        ignored: true,
      };
    }
    let chain;
    if (opts.models !== undefined) {
      if (!Array.isArray(opts.models)) {
        throw new TypeError('distributeScrollDelta: opts.models must be an array');
      }
      chain = opts.models;
    } else {
      chain = [];
      const seen = new Set();
      let current = this.model;
      while (current && !seen.has(current)) {
        seen.add(current);
        chain.push(current);
        const parent = current.parentScroller;
        // A coordinator parent contributes its model: coordinators expose the model's
        // geometry, but their scroll writes should land on the owned model.
        current = parent && parent.model && typeof parent.model.setScroll === 'function'
          && parent.scrollLeft !== undefined && parent.maxScrollLeft !== undefined
          ? parent.model
          : parent;
      }
    }
    return distributeScrollDelta(chain, deltaX, deltaY);
  }

  pickTarget(deltaX, deltaY, options = {}) {
    if (isObjectLike(deltaX)) {
      const ev = deltaX;
      const css = toCssDelta(
        ev.deltaX !== undefined ? ev.deltaX : 0,
        ev.deltaY !== undefined ? ev.deltaY : 0,
        ev.deltaMode !== undefined ? ev.deltaMode : this._defaultDeltaMode,
        options.viewport || this.model.viewportRect,
      );
      if (!css) return null;
      const merged = { ...(isObjectLike(deltaY) ? deltaY : {}), ...options };
      if (merged.from === undefined && merged.startTarget === undefined && merged.chain === undefined
        && ev.target !== undefined && ev.target !== ev) {
        merged.from = ev.target;
      }
      return this.pickTarget(css.dx, css.dy, merged);
    }
    if (!isFiniteNumber(deltaX) || !isFiniteNumber(deltaY)) return null;
    const gestureOnly = options.gestureOnly !== false;
    const opts = { root: options.root || this._root || undefined, gestureOnly };
    if (options.chain !== undefined) opts.chain = options.chain;
    if (options.candidates !== undefined) opts.candidates = options.candidates;
    if (options.models !== undefined) opts.models = options.models;
    const explicitOrigin = options.from || options.startTarget || options.target || options.element || null;
    let list = buildCandidateChain(explicitOrigin || this._wheelTarget || this.model, opts)
      .map((entry) => resolveEntryScroller(entry));
    if (explicitOrigin) {
      spliceCoordinatorEntry(list, this);
    } else if (!list.some((entry) => entry.model === this.model)) {
      list.unshift({ source: this.model, model: this.model, coordinator: this, node: this._wheelTarget || null, order: -1 });
    }
    // Include coordinator parent chain entries after the explicit origin so pickTarget can
    // resolve at-limit inners to their parent scroller (matches handleWheel chaining).
    if (explicitOrigin && list.some((entry) => entry.model === this.model || entry.coordinator === this)) {
      const seenModels = new Set(list.map((entry) => entry.model).filter(Boolean));
      let parentRaw = this.model.parentScroller;
      const seenRaw = new Set();
      while (parentRaw && !seenRaw.has(parentRaw)) {
        seenRaw.add(parentRaw);
        const parentEntry = resolveEntryScroller(toScrollerEntry(parentRaw, list.length));
        parentRaw = parentEntry ? entryParentNode(parentEntry) : null;
        if (!parentEntry) continue;
        if (parentEntry.model && seenModels.has(parentEntry.model)) continue;
        if (parentEntry.model) seenModels.add(parentEntry.model);
        list.push(parentEntry);
      }
    }
    for (const entry of list) {
      const canX = deltaX !== 0 && entryGestureConsumable(entry, 'x') && axisHasRoom(entry.model || entry.node || entry.source, 'x', deltaX, { gestureOnly: true });
      const canY = deltaY !== 0 && entryGestureConsumable(entry, 'y') && axisHasRoom(entry.model || entry.node || entry.source, 'y', deltaY, { gestureOnly: true });
      const can = gestureOnly ? (canX || canY)
        : canConsumeDelta(entry.model || entry.node || entry.source, deltaX, deltaY, { gestureOnly });
      if (can) return entry.node || entry.source;
    }
    return null;
  }

  findScrollTarget(deltaX, deltaY, options = {}) {
    return this.pickTarget(deltaX, deltaY, options);
  }

  handleWheel(eventOrDeltaX, maybeDeltaY, maybeOptions) {
    if (this._disposed) return emptyDispatchResult();
    let deltaX;
    let deltaY;
    let deltaMode = this._defaultDeltaMode;
    let options = {};
    let event = null;

    if (isObjectLike(eventOrDeltaX)) {
      event = eventOrDeltaX;
      options = isObjectLike(maybeDeltaY) ? { ...maybeDeltaY } : {};
      deltaX = event.deltaX !== undefined ? event.deltaX : (event.dx !== undefined ? event.dx : 0);
      deltaY = event.deltaY !== undefined ? event.deltaY : (event.dy !== undefined ? event.dy : 0);
      deltaMode = event.deltaMode !== undefined ? event.deltaMode : (options.deltaMode !== undefined ? options.deltaMode : this._defaultDeltaMode);
    } else {
      deltaX = eventOrDeltaX;
      deltaY = maybeDeltaY !== undefined ? maybeDeltaY : 0;
      if (isObjectLike(maybeOptions)) {
        options = maybeOptions;
        deltaMode = options.deltaMode !== undefined ? options.deltaMode : this._defaultDeltaMode;
      } else if (isFiniteNumber(maybeOptions)) {
        deltaMode = maybeOptions;
        if (isObjectLike(arguments[3])) options = arguments[3];
      }
      event = options.event || null;
    }

    const merged = { ...this._wheelOptions, ...options };
    if (event && event.ctrlKey === true && merged.allowCtrlWheel !== true) return emptyDispatchResult();
    if (event && !merged.event) merged.event = event;
    if (merged.viewport === undefined) merged.viewport = this.model.viewportRect;
    const css = toCssDelta(deltaX, deltaY, deltaMode, merged.viewport);
    if (!css) return emptyDispatchResult();
    const evTarget = event && isObjectLike(event.target) && event.target !== event ? event.target : null;
    return executeDeltaDispatch(this, css.dx, css.dy, merged, evTarget);
  }

  dispatchWheel(eventOrDeltaX, maybeDeltaY, maybeOptions) {
    return this.handleWheel(eventOrDeltaX, maybeDeltaY, maybeOptions);
  }

  wheel(eventOrDeltaX, maybeDeltaY, maybeOptions) {
    return this.handleWheel(eventOrDeltaX, maybeDeltaY, maybeOptions);
  }

  handleWheelEvent(eventOrDeltaX, maybeDeltaY, maybeOptions) {
    return this.handleWheel(eventOrDeltaX, maybeDeltaY, maybeOptions);
  }

  onWheel(eventOrDeltaX, maybeDeltaY, maybeOptions) {
    return this.handleWheel(eventOrDeltaX, maybeDeltaY, maybeOptions);
  }

  scrollByDelta(dx, dy, options = {}) {
    if (isObjectLike(dx)) {
      const opts = (dy && typeof dy === 'object') ? dy : {};
      const dxVal = dx.dx !== undefined ? dx.dx : (dx.deltaX !== undefined ? dx.deltaX : 0);
      const dyVal = dx.dy !== undefined ? dx.dy : (dx.deltaY !== undefined ? dx.deltaY : 0);
      if (!isFiniteNumber(dxVal) || !isFiniteNumber(dyVal)) return emptyDispatchResult();
      return this.scrollByDelta(dxVal, dyVal, opts);
    }
    if (!isFiniteNumber(dx) || !isFiniteNumber(dy) || (dx === 0 && dy === 0)) {
      return emptyDispatchResult();
    }
    const merged = { chainRemainder: false, ...options, event: options.event || null };
    return executeDeltaDispatch(this, dx, dy, merged, merged.startTarget || merged.target || null);
  }

  dispatchDelta(dx, dy, options = {}) {
    if (isObjectLike(dx)) {
      const ev = dx;
      const opts = (dy && typeof dy === 'object') ? dy : (options || {});
      if (ev.deltaY !== undefined || ev.deltaX !== undefined) return this.handleWheel(ev, opts);
      return this.scrollByDelta(dx, opts);
    }
    if (!isFiniteNumber(dx) || !isFiniteNumber(dy)) return emptyDispatchResult();
    if (options && (options.wheel || options.chainRemainder === false)) {
      return this.scrollByDelta(dx, dy, options);
    }
    return this.handleWheel(dx, dy, options || {});
  }

  handleDragStart(eventOrPoint, maybeOptions) {
    if (this._disposed) return false;
    const ev = isObjectLike(eventOrPoint) ? eventOrPoint : null;
    if (ev) {
      if (ev.defaultPrevented) return false;
      if (ev.button !== undefined && ev.button !== 0 && ev.pointerType !== 'touch') return false;
      if (isFiniteNumber(ev.pointerId) && this._dragState && this._dragState.pointerId !== ev.pointerId) return false;
    }
    const point = readPointerPoint(ev || eventOrPoint || {});
    if (!point) return false;
    const opts = { ...(this._dragOptions || {}), ...(isObjectLike(maybeOptions) ? maybeOptions : {}) };
    this._dragOptions = opts;
    this._dragState = {
      pointerId: ev && isFiniteNumber(ev.pointerId) ? ev.pointerId : null,
      lastX: point.x,
      lastY: point.y,
      moved: false,
      active: true,
    };
    return true;
  }

  handleDragMove(eventOrPoint, maybeOptions) {
    if (this._disposed || !this._dragState || !this._dragState.active) return emptyDispatchResult();
    const ev = isObjectLike(eventOrPoint) ? eventOrPoint : null;
    if (ev && isFiniteNumber(ev.pointerId) && this._dragState.pointerId !== null && ev.pointerId !== this._dragState.pointerId) {
      return emptyDispatchResult();
    }
    const point = readPointerPoint(ev || eventOrPoint || {});
    if (!point) return emptyDispatchResult();
    const state = this._dragState;
    const dxMove = point.x - state.lastX;
    const dyMove = point.y - state.lastY;
    const threshold = isObjectLike(maybeOptions) && isFiniteNumber(maybeOptions.threshold)
      ? maybeOptions.threshold
      : (isFiniteNumber(this._dragOptions && this._dragOptions.threshold) ? this._dragOptions.threshold : 0);
    if (!state.moved && (Math.abs(dxMove) > threshold || Math.abs(dyMove) > threshold || threshold === 0)) {
      if (dxMove === 0 && dyMove === 0) return emptyDispatchResult();
      state.moved = true;
    }
    if (!state.moved || (dxMove === 0 && dyMove === 0)) return emptyDispatchResult();

    state.lastX = point.x;
    state.lastY = point.y;
    const opts = { ...this._dragOptions, ...(isObjectLike(maybeOptions) ? maybeOptions : {}) };
    if (ev) opts.event = ev;
    const sensitivity = isFiniteNumber(opts.sensitivity) ? opts.sensitivity : 1;
    // Drag follows the same per-axis overscroll chaining/containment as wheel: a `contain`
    // scroller swallows the remainder at its limit, while `auto` chains it to the parent.
    // (`scrollByDelta` stays strictly single-consume for direct programmatic callers.)
    const dragOpts = { ...opts };
    delete dragOpts.chainRemainder;
    delete dragOpts.chain;
    delete dragOpts.contain;
    if (dragOpts.from === undefined && dragOpts.startTarget === undefined && dragOpts.target === undefined) {
      dragOpts.from = (_dragOriginOf(this, ev) || this.model);
    }
    return executeDeltaDispatch(this, -dxMove * sensitivity, -dyMove * sensitivity, dragOpts, dragOpts.from);
  }

  handleDragEnd(eventOrPoint, maybeOptions) {
    const state = this._dragState;
    if (!state) return false;
    if (isObjectLike(eventOrPoint) && isFiniteNumber(eventOrPoint.pointerId)
      && state.pointerId !== null && eventOrPoint.pointerId !== state.pointerId) {
      return false;
    }
    const wasActive = state.active;
    this._dragState = null;
    return wasActive;
  }

  onDragStart(e, opts) { return this.handleDragStart(e, opts); }
  onDragMove(e, opts) { return this.handleDragMove(e, opts); }
  onDragEnd(e, opts) { return this.handleDragEnd(e, opts); }

  attach(target, options = {}) {
    if (!target || typeof target.addEventListener !== 'function') {
      if (target === undefined || target === null) return () => {};
      throw new TypeError('ScrollCoordinator.attach: target must expose addEventListener');
    }
    this.detach();
    const opts = isObjectLike(options) ? options : {};
    this._wheelTarget = target;
    this._attachedElement = target;
    this._target = target;
    try {
      target[CONTROLLER_ASSOC] = this;
    } catch { /* non-extensible host object */ }
    if (target.model === undefined && !target.__scrollModelLinked) {
      try {
        MODEL_TO_ELEMENT.set(this.model, target);
      } catch { /* ignore */ }
    }

    const listenerOpts = { passive: false };
    const owner = this;
    const wheelListener = (ev) => {
      if (owner._disposed) return;
      owner.handleWheel(ev, opts);
    };
    safeAddListener(target, 'wheel', wheelListener, listenerOpts);
    this._wheelListeners.push({ target, type: 'wheel', listener: wheelListener, options: listenerOpts });

    const enableDrag = opts.drag !== false;
    if (enableDrag) {
      const down = (ev) => owner.handleDragStart(ev, opts);
      const move = (ev) => {
        const res = owner.handleDragMove(ev, opts);
        if (res && res.consumed) stopEventPropagation(ev, true);
      };
      const up = (ev) => owner.handleDragEnd(ev);
      safeAddListener(target, 'pointerdown', down, listenerOpts);
      this._dragListeners.push({ target, type: 'pointerdown', listener: down, options: listenerOpts });
      safeAddListener(target, 'pointermove', move, listenerOpts);
      this._dragListeners.push({ target, type: 'pointermove', listener: move, options: listenerOpts });
      safeAddListener(target, 'pointerup', up, listenerOpts);
      this._dragListeners.push({ target, type: 'pointerup', listener: up, options: listenerOpts });
      safeAddListener(target, 'pointercancel', up, listenerOpts);
      this._dragListeners.push({ target, type: 'pointercancel', listener: up, options: listenerOpts });
    }

    return () => {
      owner.detach();
    };
  }

  attachWheel(target, options = {}) {
    return this.attach(target, { ...options, drag: false });
  }

  attachDrag(target, options = {}) {
    if (!target || typeof target.addEventListener !== 'function') {
      throw new TypeError('ScrollCoordinator.attachDrag: target must expose addEventListener');
    }
    this.detachDrag();
    const opts = isObjectLike(options) ? options : {};
    this._dragOptions = opts;
    const owner = this;
    const listenerOpts = { passive: false };
    const down = (ev) => owner.handleDragStart(ev, opts);
    const move = (ev) => {
      const res = owner.handleDragMove(ev, opts);
      if (res && res.consumed) stopEventPropagation(ev, true);
    };
    const up = (ev) => owner.handleDragEnd(ev);
    for (const [type, listener] of [['pointerdown', down], ['pointermove', move], ['pointerup', up], ['pointercancel', up]]) {
      safeAddListener(target, type, listener, listenerOpts);
      this._dragListeners.push({ target, type, listener, options: listenerOpts });
    }
    return () => this.detachDrag();
  }

  detachDrag() {
    const records = this._dragListeners.splice(0);
    for (const rec of records) safeRemoveListener(rec.target, rec.type, rec.listener, rec.options);
    this._dragState = null;
    return records.length > 0;
  }

  detachWheel() {
    const records = this._wheelListeners.splice(0);
    for (const rec of records) safeRemoveListener(rec.target, rec.type, rec.listener, rec.options);
    return records.length > 0;
  }

  detach() {
    const had = this._wheelListeners.length > 0 || this._dragListeners.length > 0;
    this.detachWheel();
    this.detachDrag();
    if (this._wheelTarget && this._wheelTarget[CONTROLLER_ASSOC] === this) {
      try {
        delete this._wheelTarget[CONTROLLER_ASSOC];
      } catch { /* ignore */ }
    }
    if (MODEL_TO_ELEMENT.get(this.model) === this._wheelTarget) {
      MODEL_TO_ELEMENT.delete(this.model);
    }
    this._wheelTarget = null;
    return had;
  }

  setOverscanPx(value) {
    this.overscanPx = value;
    return this._overscanPx;
  }

  setScroll(offsetX, offsetY) { return this.model.setScroll(offsetX, offsetY); }
  scrollBy(dx, dy) { return this.model.scrollBy(dx, dy); }
  scrollTo(x, y) { return this.model.scrollTo(x, y); }

  registerChild(childKey, options) {
    return this.model.registerChild(childKey, options);
  }

  unregisterChild(childKey) {
    const removed = this.model.unregisterChild(childKey);
    if (removed) this._visibleKeys.delete(childKey);
    return removed;
  }

  updateChild(childKey, patch) { return this.model.updateChild(childKey, patch); }

  getChild(childKey) { return this.model.getChild(childKey); }
  hasChild(childKey) { return this.model.hasChild(childKey); }
  get childCount() { return this.model.childCount; }
  setChildVisible(childKey, visible) { return this.model.setChildVisible(childKey, visible); }
  hitTest(x, y, opts) { return this.model.hitTest(x, y, opts); }

  _onModelScrollChanged() {
    this._scrollEventPending = true;
    this._ensureScrollFrameScheduled();
  }

  _ensureScrollFrameScheduled() {
    if (this._scrollRafPending || this._disposed) return;
    this._scrollRafPending = true;

    const entry = { cancelled: false, ran: false, externalHandle: undefined, fn: null };
    entry.fn = () => {
      if (entry.cancelled || entry.ran || this._disposed) return;
      entry.ran = true;
      this._scrollRafPending = false;
      if (this._scrollRafEntry === entry) this._scrollRafEntry = null;
      if (this._scrollEventPending) {
        this._scrollEventPending = false;
        this._emitScrollEvent();
      }
    };

    if (!this._customScheduleFrame) {
      this._manualFrameQueue.push({ fn: entry.fn, cancelled: false, entry });
      this._scrollRafEntry = entry;
      return;
    }

    const runner = () => {
      if (this._inScheduleCall) {
        const deferred = { fn: entry.fn, cancelled: false, entry };
        entry.deferredItem = deferred;
        this._manualFrameQueue.push(deferred);
        return;
      }
      entry.fn();
    };

    this._scrollRafEntry = entry;
    this._inScheduleCall = true;
    try {
      entry.externalHandle = this._customScheduleFrame(runner);
    } finally {
      this._inScheduleCall = false;
    }
  }

  flushFrame() {
    if (this._disposed) return 0;
    const batch = this._manualFrameQueue.splice(0);
    let ran = 0;
    for (const item of batch) {
      if (item.cancelled) continue;
      ran += 1;
      item.fn();
    }
    return ran;
  }

  cancelScheduledFrame() {
    const entry = this._scrollRafEntry;
    if (!entry) return false;
    entry.cancelled = true;
    if (entry.deferredItem) entry.deferredItem.cancelled = true;
    for (const item of this._manualFrameQueue) {
      if (item.entry === entry) item.cancelled = true;
    }
    if (this._customCancelFrame && entry.externalHandle !== undefined) {
      this._customCancelFrame(entry.externalHandle);
    }
    this._scrollRafPending = false;
    this._scrollRafEntry = null;
    return true;
  }

  _emitScrollEvent() {
    const event = {
      type: 'scroll',
      scrollLeft: this.model.scrollLeft,
      scrollTop: this.model.scrollTop,
      bubbles: false,
    };
    defineHidden(event, {
      cancelable: { value: false, enumerable: false },
      target: { value: this, enumerable: false },
      containerId: { value: this.model.containerId, enumerable: false },
    });
    if (this.onScrollEvent) this.onScrollEvent(event);
    return event;
  }

  _flushOriginShift() {
    const fromX = this._committedScrollLeft;
    const fromY = this._committedScrollTop;
    const toX = this.model.scrollLeft;
    const toY = this.model.scrollTop;
    const scrollChanged = fromX !== toX || fromY !== toY;
    const shift = this.model.computeOriginShift(fromX, fromY, toX, toY, { includeUnapplied: true });
    const items = shift.items;
    const needsApply = scrollChanged || items.length > 0;

    this._committedScrollLeft = toX;
    this._committedScrollTop = toY;

    if (!needsApply) {
      return { applied: false, dx: 0, dy: 0, items: [] };
    }

    if (this.applyToTargets) {
      this.model.applyOriginShiftToTargets(items);
    } else {
      this.model.markOriginApplied(items);
    }

    const payload = { dx: normZero(shift.dx), dy: normZero(shift.dy), items };
    defineHidden(payload, {
      scrollLeft: { value: toX, enumerable: false },
      scrollTop: { value: toY, enumerable: false },
      containerId: { value: this.model.containerId, enumerable: false },
      kernelSteps: { value: 0, enumerable: false },
      kernelDeltaCalls: { value: 0, enumerable: false },
      sendDeltaCalls: { value: 0, enumerable: false },
    });

    this.originShiftCount += 1;
    if (this.onOriginShift) this.onOriginShift(payload);
    return { applied: true, dx: payload.dx, dy: payload.dy, items };
  }

  flushOrigin() {
    this.model.clampToBounds();
    return this._flushOriginShift();
  }

  readChildRect(childKey) {
    this.model.clampToBounds();
    const hasPendingScrollOrigin = this.model.scrollLeft !== this._committedScrollLeft
      || this.model.scrollTop !== this._committedScrollTop;
    let hasUnappliedOrigin = false;
    if (!hasPendingScrollOrigin) {
      hasUnappliedOrigin = this.model.hasPendingTargetSync();
    }
    if (hasPendingScrollOrigin || hasUnappliedOrigin) {
      this._flushOriginShift();
      this.syncFlushCount += 1;
    }
    return this.model.readChildRect(childKey);
  }

  getChildRect(childKey) { return this.readChildRect(childKey); }
  getBoundingClientRect(childKey) { return this.readChildRect(childKey); }
  clientRect(childKey) { return this.readChildRect(childKey); }

  _resolveVisibleKeys(cullResult, cullInput) {
    const visibleKeys = new Set();
    const objectToKey = new Map();
    for (const item of cullInput) objectToKey.set(item, item.childKey);

    if (cullResult && Array.isArray(cullResult.visible)) {
      for (const entry of cullResult.visible) {
        const key = extractChildKeyFromEntry(entry, objectToKey);
        if (key !== undefined) visibleKeys.add(key);
      }
    } else if (Array.isArray(cullResult)) {
      for (const entry of cullResult) {
        const key = extractChildKeyFromEntry(entry, objectToKey);
        if (key !== undefined) visibleKeys.add(key);
      }
    } else {
      // Fallback if a custom visibility function returns an unusual shape.
      for (const item of cullInput) visibleKeys.add(item.childKey);
    }
    return visibleKeys;
  }

  commit(options = {}) {
    const overscanPx = options.overscanPx !== undefined
      ? assertNonNegative(options.overscanPx, 'overscanPx')
      : (options.overscan !== undefined ? assertNonNegative(options.overscan, 'overscan') : this._overscanPx);

    this.model.clampToBounds();
    const originResult = this._flushOriginShift();

    const cullInput = this.model.buildCullItems();
    const viewportRect = this.model.getViewportRectSnapshot();
    const cullResult = this.renderVisibilityFn(cullInput, viewportRect, {
      cullMargin: overscanPx,
      margin: overscanPx,
      overscanPx,
    });

    const visibleKeysSet = this._resolveVisibleKeys(cullResult, cullInput);
    const visibleKeys = [];
    const culledKeys = [];
    const newlyVisible = [];
    const newlyHidden = [];
    const newlyVisibleItems = [];
    const newlyHiddenItems = [];
    const childByKey = new Map();

    for (const item of cullInput) {
      childByKey.set(item.childKey, item.child);
      if (visibleKeysSet.has(item.childKey)) {
        visibleKeys.push(item.childKey);
        if (!this._visibleKeys.has(item.childKey)) {
          newlyVisible.push(item.childKey);
          newlyVisibleItems.push(item.child);
        }
      } else {
        culledKeys.push(item.childKey);
      }
    }

    for (const prevKey of this._visibleKeys) {
      if (!visibleKeysSet.has(prevKey) && childByKey.has(prevKey)) {
        newlyHidden.push(prevKey);
        newlyHiddenItems.push(childByKey.get(prevKey));
      }
    }

    this._visibleKeys = visibleKeysSet;
    this.commitCount += 1;

    const summary = {
      visibleCount: visibleKeys.length,
      culledCount: culledKeys.length,
      newlyVisible,
      newlyHidden,
      kernelDeltaCalls: 0,
    };
    defineHidden(summary, {
      kernelSteps: { value: 0, enumerable: false },
      visibleKeys: { value: visibleKeys, enumerable: false },
      culledKeys: { value: culledKeys, enumerable: false },
      newlyVisibleItems: { value: newlyVisibleItems, enumerable: false },
      newlyHiddenItems: { value: newlyHiddenItems, enumerable: false },
      visibleSet: { value: new Set(visibleKeysSet), enumerable: false },
      scrollLeft: { value: this.model.scrollLeft, enumerable: false },
      scrollTop: { value: this.model.scrollTop, enumerable: false },
      syncFlushCount: { value: this.syncFlushCount, enumerable: false },
      originShiftApplied: { value: originResult.applied, enumerable: false },
      originShiftDx: { value: originResult.dx, enumerable: false },
      originShiftDy: { value: originResult.dy, enumerable: false },
      commitCount: { value: this.commitCount, enumerable: false },
    });
    this._lastVisibleResult = summary;
    return summary;
  }

  getMetricsSnapshot() {
    const inc = this.model.getIncMetrics ? this.model.getIncMetrics() : null;
    const snapshot = {
      syncFlushCount: this.syncFlushCount,
      commitCount: this.commitCount,
      originShiftCount: this.originShiftCount,
      kernelDeltaCalls: 0,
      kernelSteps: 0,
      visibleCount: this._visibleKeys.size,
      pendingScrollEvent: this._scrollEventPending,
      nodeVisitCount: inc ? inc.nodeVisitCount : 0,
      stickyEvalCount: inc ? inc.stickyEvalCount : 0,
      originSyncCount: inc ? inc.originSyncCount : 0,
    };
    defineHidden(snapshot, {
      dirtyIntervalX: { value: inc ? inc.dirtyIntervalX : null, enumerable: false },
      dirtyIntervalY: { value: inc ? inc.dirtyIntervalY : null, enumerable: false },
      originTableDirty: { value: inc ? inc.originTableDirty : false, enumerable: false },
    });
    return snapshot;
  }

  resetIncMetrics() {
    if (this.model.resetIncMetrics) this.model.resetIncMetrics();
  }

  getIncMetrics() {
    return this.model.getIncMetrics ? this.model.getIncMetrics() : null;
  }

  destroy() {
    if (this._disposed) return;
    this.cancelScheduledFrame();
    this._disposed = true;
    this.detach();
    if (this._unsubscribe) this._unsubscribe();
    this._unsubscribe = null;
  }
}

function safeAddListener(target, type, listener, options) {
  try {
    target.addEventListener(type, listener, options);
  } catch {
    try { target.addEventListener(type, listener); } catch { /* listener-less host */ }
  }
}

function safeRemoveListener(target, type, listener, options) {
  if (!target || typeof target.removeEventListener !== 'function') return;
  try {
    target.removeEventListener(type, listener, options);
  } catch {
    try { target.removeEventListener(type, listener); } catch { /* ignore */ }
  }
}

function _dragOriginOf(coord, ev) {
  const candidates = [
    ev && ev.target,
    coord._dragStartTarget,
    coord._wheelTarget,
    coord._attachedElement,
    coord._target,
  ];
  for (const candidate of candidates) {
    if (candidate && candidate !== ev) return candidate;
  }
  return null;
}

function readPointerPoint(input) {
  if (!isObjectLike(input)) return null;
  const touch = (input.touches && input.touches[0]) || (input.changedTouches && input.changedTouches[0]) || null;
  const source = touch || input;
  let x = finiteOr(source.clientX, undefined) ?? finiteOr(source.x, undefined);
  let y = finiteOr(source.clientY, undefined) ?? finiteOr(source.y, undefined);
  if (x === undefined || y === undefined) return null;
  return { x, y };
}

export function attachScrollController(target, options = {}) {
  const coord = options && options.coordinator instanceof ScrollCoordinator
    ? options.coordinator
    : createScrollCoordinator({ ...(isObjectLike(options) ? options : {}), autoAttach: false });
  const detach = coord.attach(target, options);
  return { coordinator: coord, controller: coord, detach };
}

export function createScrollCoordinator(options = {}) {
  return new ScrollCoordinator(options);
}

export { ScrollModel, createScrollContainer };
export default createScrollCoordinator;
