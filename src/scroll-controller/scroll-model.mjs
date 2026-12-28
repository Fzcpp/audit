import { setOffset, getOffset, canUseG0, relativeRect } from '../runtime/geometry.mjs';
import {
  OVERSCROLL_BEHAVIORS,
  normalizeOverscrollBehavior,
  parseOverscrollBehavior,
} from './overscroll-chain.mjs';
import {
  scrollChildIntoViewForModel,
  scrollIntoViewRectForModel,
} from './scroll-into-view.mjs';

// Scroll container model + subtree origin table for pure G0 origin panning.
//
// Coordinate spaces:
// - localX/localY: content-local coordinates relative to the container content origin at scroll 0.
// - viewX/viewY: container-viewport-relative coordinates (localX - scrollLeft for normal items;
//   stickyTop for pinned sticky items). This is the "screenY = max(localY - scrollTop, stickyTop)"
//   coordinate when viewportRect.x/y are 0.
// - x/y (screenX/screenY): screen-absolute position = viewportRect.x/y + viewX/viewY.
// - registerChild localX/localY are always content-local document coordinates (unscrolled), never
//   screen coordinates. Target base offsets come from the unscrolled relative rect (relativeRect(h)
//   or scheduler relativeRects), so re-registering a child that was already translated never
//   re-baselines from its current (already panned) g0 offset. Changing localX/localY re-baselines
//   target base offsets to match the new local position; re-registering with unchanged localX/localY
//   preserves target bases and applied state.
// - originX/originY on shift items: cumulative translation offset relative to localX/localY
//   (originX = viewX - localX, originY = viewY - localY). Adding these to the scroll-0 origin
//   (or G0 setOffset base offset) places the child at its current position without sendDelta.
//
// Sign convention:
// - setScroll deltaX/deltaY are scroll position deltas (nextScroll - prevScroll), so scrollBy(0, 100)
//   yields deltaY = +100. Same-value writes return changed:false, deltaX:0, deltaY:0.
// - Origin shift dx/dy (computeOriginShift and coordinator onOriginShift) are content translation
//   deltas (prevScroll - nextScroll), so scrolling down 0 -> 100 yields dy = -100 and child view y
//   moves from localY to localY - 100.
//
// CSSOM View overflow rules fixed here (per-axis, LTR):
// - overflow visible: not scrollable; scrollLeft/scrollTop writes clamp to 0.
// - overflow hidden: programmatic scrolling allowed; clamps to [0, maxScroll].
// - overflow auto / scroll: clamps to [0, maxScroll].
// - maxScroll = max(0, contentSize - clientSize), so contentSize < clientSize gives maxScroll = 0.
// - scrollWidth/scrollHeight are max(clientWidth/clientHeight, contentSize.w/h), so they never
//   read smaller than clientWidth/clientHeight and reflect contentSize increases immediately.
// - Shrinking contentSize or growing viewport size (shrinking maxScroll) does not synchronously
//   rewrite the stored scrollLeft/scrollTop fields (deferred writeback, M120 contract): the raw
//   getter may briefly report a stale above-max value until the next clamp. clampToBounds()
//   (called by coordinator.commit()), every model geometry read, and every write path
//   (setScroll/scrollBy/property setters clamp BOTH axes through _clampPair) settle the offset
//   back to [0, max(0, contentSize - clientSize)] per axis (0 when overflow is visible), so no
//   stale offset drives positions, culling, target origins, or subsequent writes. Pure probes
//   (maxScrollLeft/Top, scrollWidth/Height, clampOffset) never mutate offsets.
// - scrollLeft/scrollTop property setters follow CSSOM View: non-finite numbers (NaN/±Infinity)
//   are ignored without throwing. setScroll()/scrollBy() reject non-finite inputs atomically
//   (TypeError before any mutation). All offsets and deltas are CSS px (never scaled by DPR).
// - scrollBehavior: 'smooth' is recorded and validated but applied synchronously (no fake inertia
//   physics); rAF-driven smooth animation can feed intermediate targets through setScroll.
//
// Incremental dirty tracking (M120):
// - setScroll()/clampToBounds() are O(1): they only validate, clamp, and mark a pending origin
//   dirty interval [min(prev,next), max(prev,next)] per axis (merged locally, DirtyTracker-style
//   coalescing). No child scan, no origin-item materialization, no sticky re-evaluation on write.
// - The origin table is re-synced lazily by _ensureOriginTableSynced() at observation points
//   (originOffsets / computeOriginShift / hasPendingTargetSync / applyOriginShiftToTargets /
//   markOriginApplied / buildCullItems / hitTest) and only after a dirty mark. Pure scroll writes
//   therefore cost O(1) node visits; single-node reads (readChildRect/getChildOrigin) never scan.
// - computeOriginShift() syncs the table once, then emits items only for children whose origin
//   actually changed or that still need target sync (unchanged children are skipped via the
//   cached origin table); output order stays (depth, insertionOrder) via materialized sets.
// - Validation is atomic: NaN/Infinity/non-number scroll inputs throw before any mutation, so a
//   rejected write leaves scroll offsets, origin table, and applied flags untouched.
// - Target drift is never assumed absent: hasPendingTargetSync() probes only the target-child
//   set (_targetKeys, not the full child table) every call, so an external tamper with an
//   applied child's G0/scheduler offset is detected and repaired by the next sync flush.
// - Sticky Phase B (M846, plan M822 §5.4): stickyBottom/stickyRight mirror stickyTop/stickyLeft
//   (bottom/right stick against the scroller padding box, i.e. this model's viewportRect w/h),
//   and stickyCb{Top,Bottom,Left,Right} clamp the stuck box inside its containing block's
//   content box (content-local coords, same space as localX/localY). Order per axis: flow ->
//   top/left stick -> bottom/right stick -> CB clamp; an empty CB range (box larger than CB on
//   that axis) cancels sticking on that axis and falls back to flow. When no CB bounds are
//   registered the clamp is skipped, reducing to the Phase-A one-sided max() exactly.
// - setScroll() results freeze originShift/items on first read (memoized snapshot of the write
//   moment), so a retained result stays consistent with its originDeltaX/Y across later scrolls.
// - Overscroll behavior (M902, CSS Overscroll Behavior 1): overscrollBehaviorX/Y each accept
//   auto/chain/contain/none (initial auto). distributeScrollDelta() walks a chain
//   innermost-first: each scroller consumes what its bounds allow, and the leftover propagates
//   to the parent only under auto/chain — contain/none swallow it (auto/contain additionally
//   report the overscroll affordance as `bounce`). whoChainsTo() names the per-axis parent
//   that would receive overflow from this scroller (null when propagation is contained).
// - scrollIntoView alignment (M902, CSSOM View): scrollChildIntoView()/scrollIntoViewRect()
//   compute the per-axis target offset for block/inline start/center/end/nearest against the
//   registered child's content-local box (or an explicit content-local rect), clamp to
//   [0, maxScroll], and apply via setScroll only when the target differs. Nearest never moves
//   an already fully visible target; a target larger than the visible area aligns the edge
//   nearest the visible window.

export const OVERFLOW_MODES = Object.freeze(['auto', 'scroll', 'visible', 'hidden']);
export const SCROLL_BEHAVIORS = Object.freeze(['auto', 'smooth']);
export { OVERSCROLL_BEHAVIORS };

function isFiniteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value);
}

function assertFiniteNumber(value, label) {
  if (!isFiniteNumber(value)) {
    throw new TypeError(`${label}: expected finite number, got ${String(value)}`);
  }
  return value;
}

function assertNonNegative(value, label) {
  assertFiniteNumber(value, label);
  if (value < 0) throw new RangeError(`${label}: expected number >= 0, got ${String(value)}`);
  return value;
}

function normZero(value) {
  return value === 0 ? 0 : value;
}

function validateOverflow(value, label) {
  if (value === undefined) return 'auto';
  if (!OVERFLOW_MODES.includes(value)) {
    throw new RangeError(`${label}: expected one of ${OVERFLOW_MODES.join('/')}, got ${String(value)}`);
  }
  return value;
}

function validateScrollBehavior(value) {
  if (value === undefined) return 'auto';
  if (!SCROLL_BEHAVIORS.includes(value)) {
    throw new RangeError(`scrollBehavior: expected 'auto' or 'smooth', got ${String(value)}`);
  }
  return value;
}

function defineAliases(target, descriptors) {
  Object.defineProperties(target, descriptors);
  return target;
}

function makeViewportObject(rect, owner = null) {
  // x/y/w/h are accessor fields when an owner is given: direct field writes (e.g.
  // model.viewportRect.x = 25) notify the owner so target bases/origins re-sync, and
  // invalid values are rejected before assignment, matching setViewportRect.
  const obj = {};
  const defineField = (name, initial, nonNegative) => {
    let value = initial;
    Object.defineProperty(obj, name, {
      enumerable: true,
      configurable: true,
      get() { return value; },
      set(next) {
        if (value === next) return;
        if (nonNegative) assertNonNegative(next, `viewportRect.${name}`);
        else assertFiniteNumber(next, `viewportRect.${name}`);
        value = next;
        if (owner) owner._onViewportRectFieldMutation(name);
      },
    });
  };
  defineField('x', rect.x, false);
  defineField('y', rect.y, false);
  defineField('w', rect.w, true);
  defineField('h', rect.h, true);
  return defineAliases(obj, {
    width: { get() { return this.w; }, enumerable: false },
    height: { get() { return this.h; }, enumerable: false },
    left: { get() { return this.x; }, enumerable: false },
    top: { get() { return this.y; }, enumerable: false },
    right: { get() { return this.x + this.w; }, enumerable: false },
    bottom: { get() { return this.y + this.h; }, enumerable: false },
  });
}

function makeSizeObject(size) {
  const obj = { w: size.w, h: size.h };
  return defineAliases(obj, {
    width: { get() { return this.w; }, enumerable: false },
    height: { get() { return this.h; }, enumerable: false },
  });
}

export function makeDomRect(x, y, width, height, extra = {}) {
  const rect = { x: normZero(x), y: normZero(y), width, height };
  defineAliases(rect, {
    w: { get() { return this.width; }, enumerable: false },
    h: { get() { return this.height; }, enumerable: false },
    left: { get() { return this.x; }, enumerable: false },
    top: { get() { return this.y; }, enumerable: false },
    right: { get() { return this.x + this.width; }, enumerable: false },
    bottom: { get() { return this.y + this.height; }, enumerable: false },
    x0: { get() { return this.x; }, enumerable: false },
    y0: { get() { return this.y; }, enumerable: false },
    x1: { get() { return this.x + this.width; }, enumerable: false },
    y1: { get() { return this.y + this.height; }, enumerable: false },
    screenX: { get() { return this.x; }, enumerable: false },
    screenY: { get() { return this.y; }, enumerable: false },
  });
  for (const key of Object.keys(extra)) {
    Object.defineProperty(rect, key, {
      value: extra[key],
      enumerable: false,
      configurable: true,
      writable: true,
    });
  }
  return rect;
}

function readViewportParts(input, label = 'viewportRect') {
  if (!input || typeof input !== 'object') throw new TypeError(`${label}: expected object`);
  const x = input.x !== undefined ? input.x : (input.left !== undefined ? input.left : 0);
  const y = input.y !== undefined ? input.y : (input.top !== undefined ? input.top : 0);
  const w = input.w !== undefined ? input.w : input.width;
  const h = input.h !== undefined ? input.h : input.height;
  assertFiniteNumber(x, `${label}.x`);
  assertFiniteNumber(y, `${label}.y`);
  assertNonNegative(w, `${label}.w`);
  assertNonNegative(h, `${label}.h`);
  return { x: normZero(x), y: normZero(y), w: normZero(w), h: normZero(h) };
}

function readSizeParts(input, label = 'contentSize') {
  if (!input || typeof input !== 'object') throw new TypeError(`${label}: expected object`);
  const w = input.w !== undefined ? input.w : input.width;
  const h = input.h !== undefined ? input.h : input.height;
  const out = {};
  if (w !== undefined) out.w = normZero(assertNonNegative(w, `${label}.w`));
  if (h !== undefined) out.h = normZero(assertNonNegative(h, `${label}.h`));
  return out;
}

function compareChildOrder(a, b) {
  if (a.depth !== b.depth) return a.depth - b.depth;
  return a.insertionOrder - b.insertionOrder;
}

// M120 incremental dirty intervals: coalesce pending [lo, hi] scroll ranges per axis with the
// same overlap-merge semantics as src/runtime/dirty.mjs DirtyTracker (touching intervals merge),
// implemented locally so this module keeps its current import surface.
function mergeDirtyInterval(current, lo, hi) {
  if (lo > hi) { const t = lo; lo = hi; hi = t; }
  if (!current) return [lo, hi];
  return [Math.min(current[0], lo), Math.max(current[1], hi)];
}

function pickNumber(obj, keys, fallback) {
  for (const key of keys) {
    if (obj[key] !== undefined) return obj[key];
  }
  return fallback;
}

export class ScrollModel {
  constructor(options = {}) {
    if (!options || typeof options !== 'object') throw new TypeError('ScrollModel: options must be an object');
    this.containerId = options.containerId !== undefined ? options.containerId : (options.id !== undefined ? options.id : null);

    const vpInput = options.viewportRect || options.viewport || {
      x: options.x || 0,
      y: options.y || 0,
      w: options.clientWidth !== undefined ? options.clientWidth : (options.width !== undefined ? options.width : 0),
      h: options.clientHeight !== undefined ? options.clientHeight : (options.height !== undefined ? options.height : 0),
    };
    // Child/dirty state must exist before the viewport object (whose field setters notify
    // the owner on later direct writes) is created.
    this._children = new Map();
    this._originTable = new Map();
    this._dirtyChildKeys = new Set();
    this._dirtyUnapplied = false;
    this._unappliedSyncCount = 0;
    this._sensitiveKeys = new Set();
    this._targetKeys = new Set();
    this._originTableDirty = false;
    this._dirtyIntervalX = null;
    this._dirtyIntervalY = null;
    this._viewportRect = makeViewportObject(readViewportParts(vpInput), this);

    const csInput = options.contentSize || {
      w: options.contentWidth !== undefined ? options.contentWidth : this._viewportRect.w,
      h: options.contentHeight !== undefined ? options.contentHeight : this._viewportRect.h,
    };
    const csParts = readSizeParts(csInput);
    this._contentSize = makeSizeObject({
      w: csParts.w !== undefined ? csParts.w : this._viewportRect.w,
      h: csParts.h !== undefined ? csParts.h : this._viewportRect.h,
    });

    this._overflowX = validateOverflow(options.overflowX, 'overflowX');
    this._overflowY = validateOverflow(options.overflowY, 'overflowY');
    // Overscroll shorthand (one/two keywords) seeds both axes; per-axis options override it.
    const overscrollShorthand = parseOverscrollBehavior(options.overscrollBehavior);
    this._overscrollBehaviorX = options.overscrollBehaviorX !== undefined
      ? normalizeOverscrollBehavior(options.overscrollBehaviorX, 'overscrollBehaviorX')
      : overscrollShorthand.x;
    this._overscrollBehaviorY = options.overscrollBehaviorY !== undefined
      ? normalizeOverscrollBehavior(options.overscrollBehaviorY, 'overscrollBehaviorY')
      : overscrollShorthand.y;
    this._parentScroller = options.parentScroller !== undefined ? options.parentScroller : null;
    this._scrollBehavior = validateScrollBehavior(options.scrollBehavior);
    this._scrollLeft = 0;
    this._scrollTop = 0;
    this.overscanPx = options.overscanPx !== undefined ? assertNonNegative(options.overscanPx, 'overscanPx') : 0;

    this._listeners = new Set();
    this._nextInsertionOrder = 1;
    this._autoApplyOrigins = options.autoApplyOrigins === true;
    this.g0MissCount = 0;
    this.g0ApplyCount = 0;
    // M120 incremental counters (all O(1) to touch on a pure scroll write); the dirty sets
    // themselves were initialized above alongside the viewport object.
    this._nodeVisitCount = 0;
    this._stickyEvalCount = 0;
    this._originSyncCount = 0;

    const initX = options.scrollLeft !== undefined ? options.scrollLeft : 0;
    const initY = options.scrollTop !== undefined ? options.scrollTop : 0;
    const clamped = this._clampPair(initX, initY);
    this._scrollLeft = clamped.scrollLeft;
    this._scrollTop = clamped.scrollTop;
    this._originTableDirty = true;
    this._dirtyIntervalX = [clamped.scrollLeft, clamped.scrollLeft];
    this._dirtyIntervalY = [clamped.scrollTop, clamped.scrollTop];
    // Construction starts clean: origin table is empty and no child has been registered yet.
    this._clearOriginDirty();
  }

  get viewportRect() {
    return this._viewportRect;
  }

  set viewportRect(value) {
    this.setViewportRect(value);
  }

  get contentSize() {
    return this._contentSize;
  }

  set contentSize(value) {
    this.setContentSize(value);
  }

  get scrollLeft() {
    return this._scrollLeft;
  }

  set scrollLeft(value) {
    if (typeof value === 'number' && !Number.isFinite(value)) return;
    this.setScroll(value, this._scrollTop);
  }

  get scrollTop() {
    return this._scrollTop;
  }

  set scrollTop(value) {
    if (typeof value === 'number' && !Number.isFinite(value)) return;
    this.setScroll(this._scrollLeft, value);
  }

  get overflowX() {
    return this._overflowX;
  }

  set overflowX(value) {
    this._overflowX = validateOverflow(value, 'overflowX');
    this._originTableDirty = true;
    return this.clampToBounds();
  }

  get overflowY() {
    return this._overflowY;
  }

  set overflowY(value) {
    this._overflowY = validateOverflow(value, 'overflowY');
    this._originTableDirty = true;
    return this.clampToBounds();
  }

  get scrollBehavior() {
    return this._scrollBehavior;
  }

  set scrollBehavior(value) {
    this._scrollBehavior = validateScrollBehavior(value);
  }

  get overscrollBehaviorX() {
    return this._overscrollBehaviorX;
  }

  set overscrollBehaviorX(value) {
    this._overscrollBehaviorX = normalizeOverscrollBehavior(value, 'overscrollBehaviorX');
  }

  get overscrollBehaviorY() {
    return this._overscrollBehaviorY;
  }

  set overscrollBehaviorY(value) {
    this._overscrollBehaviorY = normalizeOverscrollBehavior(value, 'overscrollBehaviorY');
  }

  get overscrollBehavior() {
    return this._overscrollBehaviorX === this._overscrollBehaviorY
      ? this._overscrollBehaviorX
      : `${this._overscrollBehaviorX} ${this._overscrollBehaviorY}`;
  }

  set overscrollBehavior(value) {
    // Atomic: parseOverscrollBehavior throws before either axis is assigned.
    const parsed = parseOverscrollBehavior(value);
    this._overscrollBehaviorX = parsed.x;
    this._overscrollBehaviorY = parsed.y;
  }

  setOverscrollBehavior(overscrollBehaviorX, overscrollBehaviorY) {
    // Validate both axes before assigning either (same atomicity as setOverflow).
    const nextX = overscrollBehaviorX !== undefined
      ? normalizeOverscrollBehavior(overscrollBehaviorX, 'overscrollBehaviorX')
      : this._overscrollBehaviorX;
    const nextY = overscrollBehaviorY !== undefined
      ? normalizeOverscrollBehavior(overscrollBehaviorY, 'overscrollBehaviorY')
      : this._overscrollBehaviorY;
    this._overscrollBehaviorX = nextX;
    this._overscrollBehaviorY = nextY;
    return this.overscrollBehavior;
  }

  get parentScroller() {
    return this._parentScroller;
  }

  set parentScroller(value) {
    this._parentScroller = value === undefined ? null : value;
  }

  setParentScroller(parentScroller) {
    this._parentScroller = parentScroller === undefined ? null : parentScroller;
    return this._parentScroller;
  }

  // Per-axis parent that would receive this scroller's overflow delta: the registered parent
  // when this axis chains (auto/chain), otherwise null. A parent that is this model itself
  // (a cycle) never receives its own overflow.
  whoChainsTo(axis) {
    const isX = axis === 'x' || axis === 'horizontal';
    if (axis !== 'x' && axis !== 'y' && axis !== 'horizontal' && axis !== 'vertical') {
      throw new RangeError(`whoChainsTo: expected 'x' or 'y', got ${String(axis)}`);
    }
    const mode = isX ? this._overscrollBehaviorX : this._overscrollBehaviorY;
    if (mode !== 'auto' && mode !== 'chain') return null;
    const parent = this._parentScroller;
    if (!parent || parent === this) return null;
    return parent;
  }

  scrollChildIntoView(childKey, options) {
    return scrollChildIntoViewForModel(this, childKey, options);
  }

  scrollIntoViewRect(targetRect, options) {
    return scrollIntoViewRectForModel(this, targetRect, options);
  }

  get clientWidth() {
    return this._viewportRect.w;
  }

  get clientHeight() {
    return this._viewportRect.h;
  }

  get scrollWidth() {
    return Math.max(this.clientWidth, this._contentSize.w);
  }

  get scrollHeight() {
    return Math.max(this.clientHeight, this._contentSize.h);
  }

  get maxScrollLeft() {
    return this.maxScrollForAxis('x');
  }

  get maxScrollTop() {
    return this.maxScrollForAxis('y');
  }

  get childCount() {
    return this._children.size;
  }

  get originOffsets() {
    this.clampToBounds();
    this._ensureOriginTableSynced();
    return this._originTable;
  }

  // M120 observable incremental counters (read-only snapshot; not part of metrics objects).
  get nodeVisitCount() { return this._nodeVisitCount; }
  get stickyEvalCount() { return this._stickyEvalCount; }
  get originSyncCount() { return this._originSyncCount; }
  get originTableDirty() { return this._originTableDirty; }

  getIncMetrics() {
    return {
      nodeVisitCount: this._nodeVisitCount,
      stickyEvalCount: this._stickyEvalCount,
      originSyncCount: this._originSyncCount,
      originTableDirty: this._originTableDirty,
      dirtyIntervalX: this._dirtyIntervalX ? [this._dirtyIntervalX[0], this._dirtyIntervalX[1]] : null,
      dirtyIntervalY: this._dirtyIntervalY ? [this._dirtyIntervalY[0], this._dirtyIntervalY[1]] : null,
      dirtyChildCount: this._dirtyChildKeys.size,
      dirtyUnapplied: this._dirtyUnapplied,
      unappliedSyncCount: this._unappliedSyncCount,
    };
  }

  resetIncMetrics() {
    this._nodeVisitCount = 0;
    this._stickyEvalCount = 0;
    this._originSyncCount = 0;
  }

  _markOriginDirty(prevX, prevY, nextX, nextY) {
    if (prevX === nextX && prevY === nextY) return;
    this._originTableDirty = true;
    this._dirtyIntervalX = mergeDirtyInterval(this._dirtyIntervalX, prevX, nextX);
    this._dirtyIntervalY = mergeDirtyInterval(this._dirtyIntervalY, prevY, nextY);
  }

  _markChildDirty(childKey) {
    this._dirtyChildKeys.add(childKey);
  }

  _clearOriginDirty() {
    this._originTableDirty = false;
    this._dirtyIntervalX = null;
    this._dirtyIntervalY = null;
    this._dirtyChildKeys.clear();
  }

  _ensureOriginTableSynced() {
    if (!this._originTableDirty && this._dirtyChildKeys.size === 0) return;
    this._originSyncCount += 1;
    this._syncOriginTable();
    this._clearOriginDirty();
    // _syncOriginTable refreshes every child's cached origin but does not clear _originApplied:
    // a child registered at nonzero scroll is still unapplied until a flush applies its origin,
    // which hasPendingTargetSync() must keep observing (via its exact scan fallback).
  }

  getClientWidth() { return this.clientWidth; }
  getClientHeight() { return this.clientHeight; }
  getScrollWidth() { return this.scrollWidth; }
  getScrollHeight() { return this.scrollHeight; }

  maxScrollForAxis(axis) {
    const isX = axis === 'x' || axis === 'horizontal';
    const overflow = isX ? this._overflowX : this._overflowY;
    if (overflow === 'visible') return 0;
    const diff = isX
      ? this._contentSize.w - this.clientWidth
      : this._contentSize.h - this.clientHeight;
    return Math.max(0, diff);
  }

  _clampPair(x, y) {
    assertFiniteNumber(x, 'scrollLeft');
    assertFiniteNumber(y, 'scrollTop');
    const maxX = this.maxScrollForAxis('x');
    const maxY = this.maxScrollForAxis('y');
    const nextX = this._overflowX === 'visible' ? 0 : Math.min(Math.max(x, 0), maxX);
    const nextY = this._overflowY === 'visible' ? 0 : Math.min(Math.max(y, 0), maxY);
    return { scrollLeft: normZero(nextX), scrollTop: normZero(nextY) };
  }

  clampOffset(offsetX, offsetY) {
    return this._clampPair(offsetX, offsetY);
  }

  clampToBounds() {
    // M120: O(1) clamp-only path for sync geometry reads. Previously this delegated to setScroll,
    // which materialized a full origin shift and re-synced the whole origin table even when the
    // offset was already in bounds (the common pure-translation read case).
    const clampedNow = this._clampPair(this._scrollLeft, this._scrollTop);
    if (this._scrollLeft === clampedNow.scrollLeft && this._scrollTop === clampedNow.scrollTop) {
      const result = {
        scrollLeft: this._scrollLeft,
        scrollTop: this._scrollTop,
        deltaX: 0,
        deltaY: 0,
        changed: false,
      };
      const emptyShift = { dx: 0, dy: 0, items: [], kernelSteps: 0, kernelDeltaCalls: 0 };
      defineAliases(result, {
        originDeltaX: { value: 0, enumerable: false },
        originDeltaY: { value: 0, enumerable: false },
        originShift: { value: emptyShift, enumerable: false },
        items: { value: emptyShift.items, enumerable: false },
        kernelSteps: { value: 0, enumerable: false },
        kernelDeltaCalls: { value: 0, enumerable: false },
        sendDeltaCalls: { value: 0, enumerable: false },
      });
      return result;
    }
    return this.setScroll(this._scrollLeft, this._scrollTop);
  }

  setOverflow(overflowX, overflowY) {
    // Validate both axes before assigning either: a rejected second axis must not leave
    // the first axis applied (same atomicity contract as setScroll).
    const nextX = overflowX !== undefined ? validateOverflow(overflowX, 'overflowX') : this._overflowX;
    const nextY = overflowY !== undefined ? validateOverflow(overflowY, 'overflowY') : this._overflowY;
    this._overflowX = nextX;
    this._overflowY = nextY;
    this._originTableDirty = true;
    return this.clampToBounds();
  }

  setViewportRect(rectOrX, y, w, h) {
    let parts;
    if (typeof rectOrX === 'object' && rectOrX !== null) {
      parts = readViewportParts({
        x: rectOrX.x !== undefined ? rectOrX.x : this._viewportRect.x,
        y: rectOrX.y !== undefined ? rectOrX.y : this._viewportRect.y,
        w: pickNumber(rectOrX, ['w', 'width'], this._viewportRect.w),
        h: pickNumber(rectOrX, ['h', 'height'], this._viewportRect.h),
      });
    } else {
      parts = readViewportParts({
        x: rectOrX !== undefined ? rectOrX : this._viewportRect.x,
        y: y !== undefined ? y : this._viewportRect.y,
        w: w !== undefined ? w : this._viewportRect.w,
        h: h !== undefined ? h : this._viewportRect.h,
      });
    }
    // Field setters notify _onViewportRectFieldMutation (target-base invalidation) per
    // changed field; the trailing dirty marking below is the no-change safety net.
    this._viewportRect.x = parts.x;
    this._viewportRect.y = parts.y;
    this._viewportRect.w = parts.w;
    this._viewportRect.h = parts.h;
    this._originTableDirty = true;
    this._dirtyIntervalX = mergeDirtyInterval(this._dirtyIntervalX, this._scrollLeft, this._scrollLeft);
    this._dirtyIntervalY = mergeDirtyInterval(this._dirtyIntervalY, this._scrollTop, this._scrollTop);
    return this._viewportRect;
  }

  setContentSize(sizeOrW, maybeH) {
    let parts;
    if (typeof sizeOrW === 'object' && sizeOrW !== null) {
      parts = readSizeParts(sizeOrW);
    } else {
      parts = readSizeParts({ w: sizeOrW, h: maybeH });
    }
    if (parts.w !== undefined) this._contentSize.w = parts.w;
    if (parts.h !== undefined) this._contentSize.h = parts.h;
    // M120: content size alone does not move origins (scroll offsets are not eagerly clamped
    // here); only a bounds clamp can change offsets, and clampToBounds marks that dirty.
    // The stored offset may now exceed the shrunk maxScroll until the next clamp: every write
    // path and geometry read repairs it to [0, max(0, contentSize - clientSize)] per axis.
    // Getters intentionally return the stored value (deferred writeback); a raw post-shrink
    // getter read is the one surface that can still observe the pre-clamp offset.
    return this._contentSize;
  }

  getViewportRectSnapshot() {
    const { x, y, w, h } = this._viewportRect;
    return { x, y, w, h, width: w, height: h, x0: x, y0: y, x1: x + w, y1: y + h };
  }

  _onViewportRectFieldMutation(field) {
    // Guard: the viewport object is created before the child/dirty fields exist during
    // construction; a mutation can only be observed after the constructor completes.
    if (!this._children) return;
    // Target bases depend only on viewport x/y (the origin), never on w/h (the size):
    // a size-only resize moves no target, so invalidating applied state here would wedge
    // _unappliedSyncCount (no later shift ever re-applies the child) and degrade every
    // idle probe to a full-table scan. Size effects (bounds/clamp) ride the dirty path.
    if (field !== 'x' && field !== 'y') return;
    this._invalidateTargetBases();
  }

  // Drifting the viewport origin re-bases every target: cached baseX/baseY (and any
  // applied-origin bookkeeping) were computed against the old origin, so targets must
  // be re-captured from their relative rects and re-applied at the next flush.
  _invalidateTargetBases() {
    this._originTableDirty = true;
    this._dirtyIntervalX = mergeDirtyInterval(this._dirtyIntervalX, this._scrollLeft, this._scrollLeft);
    this._dirtyIntervalY = mergeDirtyInterval(this._dirtyIntervalY, this._scrollTop, this._scrollTop);
    for (const child of this._children.values()) {
      if (child.targetHandles.length > 0) {
        for (const target of child.targetHandles) {
          const rel = relativeRect(target.handle);
          target.baseX = normZero((this._viewportRect.x + child.localX) - rel.x0);
          target.baseY = normZero((this._viewportRect.y + child.localY) - rel.y0);
        }
      }
      if (child.scheduler && typeof child.scheduler.getInstance === 'function'
        && child.instanceId !== undefined) {
        try {
          const rec = child.scheduler.getInstance(child.instanceId);
          child.baseSchedulerOrigin = {
            x: normZero((this._viewportRect.x + child.localX) - rec.relativeRects[0]),
            y: normZero((this._viewportRect.y + child.localY) - rec.relativeRects[1]),
          };
        } catch {
          // Scheduler instance vanished after registration: leave the cached base; the
          // next flush probes it via _childNeedsTargetSync and reports drift honestly.
        }
      }
      if (child._originApplied && this._childMayNeedOriginSync(child)) {
        child._originApplied = false;
        this._unappliedSyncCount += 1;
      }
      this._dirtyChildKeys.add(child.key);
    }
    this._dirtyUnapplied = this._unappliedSyncCount > 0;
  }

  subscribe(listener) {
    if (typeof listener !== 'function') throw new TypeError('subscribe: listener must be a function');
    this._listeners.add(listener);
    return () => this._listeners.delete(listener);
  }

  _notifyScrollResult(result) {
    if (this._listeners.size === 0) return;
    for (const listener of Array.from(this._listeners)) listener(result);
  }

  setScroll(offsetX, offsetY) {
    let reqX = offsetX;
    let reqY = offsetY;
    if (Array.isArray(offsetX)) {
      // No array form is documented for setScroll (only {left,top}/{x,y} objects): reject
      // instead of silently keeping the current offsets, which looks like an applied write.
      throw new TypeError('setScroll: expected finite number offsets or {left, top}/{x, y} object, got array');
    }
    if (offsetX !== null && typeof offsetX === 'object') {
      reqX = offsetX.left !== undefined ? offsetX.left : offsetX.x;
      reqY = offsetX.top !== undefined ? offsetX.top : offsetX.y;
    }
    if (reqX === undefined) reqX = this._scrollLeft;
    if (reqY === undefined) reqY = this._scrollTop;

    // M120 atomic validation: _clampPair throws on NaN/Infinity/non-number before any mutation,
    // so a rejected write leaves offsets, origin table, and dirty state untouched (rollback).
    const clamped = this._clampPair(reqX, reqY);
    const prevX = this._scrollLeft;
    const prevY = this._scrollTop;
    this._scrollLeft = clamped.scrollLeft;
    this._scrollTop = clamped.scrollTop;

    const deltaX = normZero(this._scrollLeft - prevX);
    const deltaY = normZero(this._scrollTop - prevY);
    const changed = this._scrollLeft !== prevX || this._scrollTop !== prevY;

    // M120 O(1) write path: record the dirty scroll interval and defer origin materialization.
    // The autoApplyOrigins compatibility path still materializes synchronously here (it must:
    // targets are expected to move with the write), but that is an explicit opt-in.
    this._markOriginDirty(prevX, prevY, this._scrollLeft, this._scrollTop);

    let shift = null;
    if (this._autoApplyOrigins) {
      this._ensureOriginTableSynced();
      shift = this.computeOriginShift(prevX, prevY, this._scrollLeft, this._scrollTop);
      if (changed || shift.items.length > 0) {
        this.applyOriginShiftToTargets(shift.items);
      }
    }

    const result = {
      scrollLeft: this._scrollLeft,
      scrollTop: this._scrollTop,
      deltaX,
      deltaY,
      changed,
    };
    if (this._autoApplyOrigins) {
      defineAliases(result, {
        originDeltaX: { value: shift.dx, enumerable: false },
        originDeltaY: { value: shift.dy, enumerable: false },
        originShift: { value: shift, enumerable: false },
        items: { value: shift.items, enumerable: false },
        kernelSteps: { value: 0, enumerable: false },
        kernelDeltaCalls: { value: 0, enumerable: false },
        sendDeltaCalls: { value: 0, enumerable: false },
      });
    } else {
      // Memoized lazy snapshot: the first read materializes the shift for this write moment
      // (prev -> clamped offsets) and freezes it as a plain value, so retaining the result
      // across later scrolls cannot drift it away from originDeltaX/Y. `items` shares the
      // frozen shift's array, matching the eager baseline where result.items === shift.items.
      let frozenShift = null;
      const materializeShift = () => {
        if (frozenShift === null) {
          frozenShift = this.computeOriginShift(prevX, prevY, clamped.scrollLeft, clamped.scrollTop);
          Object.defineProperty(result, 'originShift', {
            value: frozenShift, enumerable: false, writable: true, configurable: true,
          });
          Object.defineProperty(result, 'items', {
            value: frozenShift.items, enumerable: false, writable: true, configurable: true,
          });
        }
        return frozenShift;
      };
      defineAliases(result, {
        originDeltaX: { value: normZero(prevX - clamped.scrollLeft), enumerable: false },
        originDeltaY: { value: normZero(prevY - clamped.scrollTop), enumerable: false },
        originShift: {
          get: () => materializeShift(),
          enumerable: false, configurable: true,
        },
        items: {
          get: () => materializeShift().items,
          enumerable: false, configurable: true,
        },
        kernelSteps: { value: 0, enumerable: false },
        kernelDeltaCalls: { value: 0, enumerable: false },
        sendDeltaCalls: { value: 0, enumerable: false },
      });
    }

    if (changed) this._notifyScrollResult(result);
    return result;
  }

  scrollBy(dx, dy) {
    if (Array.isArray(dx)) {
      // No array form is documented for scrollBy (only {left,top}/{x,y} objects): reject
      // instead of silently defaulting both axes to 0, which looks like an applied write.
      throw new TypeError('scrollBy: expected finite number offsets or {left, top}/{x, y} object, got array');
    }
    let offX = dx;
    let offY = dy;
    if (dx !== null && typeof dx === 'object') {
      offX = dx.left !== undefined ? dx.left : (dx.x !== undefined ? dx.x : dx.dx);
      offY = dx.top !== undefined ? dx.top : (dx.y !== undefined ? dx.y : dx.dy);
    }
    if (offX === undefined) offX = 0;
    if (offY === undefined) offY = 0;
    // Validate both deltas before mutating: a NaN on either axis must not move the other axis.
    assertFiniteNumber(offX, 'scrollBy.dx');
    assertFiniteNumber(offY, 'scrollBy.dy');
    // Accumulate in CSS px from a clamped base without overflowing to Infinity on huge
    // (but finite) deltas: compare against remaining room before adding.
    const maxX = this.maxScrollForAxis('x');
    const maxY = this.maxScrollForAxis('y');
    const curX = this._overflowX === 'visible' ? 0 : Math.min(Math.max(this._scrollLeft, 0), maxX);
    const curY = this._overflowY === 'visible' ? 0 : Math.min(Math.max(this._scrollTop, 0), maxY);
    const nextX = offX >= maxX - curX ? maxX : (offX <= -curX ? 0 : curX + offX);
    const nextY = offY >= maxY - curY ? maxY : (offY <= -curY ? 0 : curY + offY);
    return this.setScroll(nextX, nextY);
  }

  scrollTo(x, y) {
    return this.setScroll(x, y);
  }

  registerChild(childKey, options = {}) {
    if (childKey === undefined || childKey === null) {
      throw new TypeError('registerChild: childKey must not be null or undefined');
    }
    if (!options || typeof options !== 'object') throw new TypeError('registerChild: options must be an object');
    this.clampToBounds();

    const existing = this._children.get(childKey);
    const localX = normZero(assertFiniteNumber(pickNumber(options, ['localX', 'x'], existing ? existing.localX : 0), 'localX'));
    const localY = normZero(assertFiniteNumber(pickNumber(options, ['localY', 'y'], existing ? existing.localY : 0), 'localY'));
    const width = assertNonNegative(pickNumber(options, ['width', 'w'], existing ? existing.width : 0), 'width');
    const height = assertNonNegative(pickNumber(options, ['height', 'h'], existing ? existing.height : 0), 'height');
    const depth = assertFiniteNumber(options.depth !== undefined ? options.depth : (existing ? existing.depth : 0), 'depth');
    const fixedInScroll = options.fixedInScroll !== undefined
      ? Boolean(options.fixedInScroll)
      : (existing ? existing.fixedInScroll : false);

    const rawFollows = options.followsScroll !== undefined
      ? Boolean(options.followsScroll)
      : (existing && options.fixedInScroll === undefined ? existing.followsScroll : true);
    const followsScroll = rawFollows && !fixedInScroll && options.position !== 'fixed' && options.fixed !== true;

    const rawStickyTop = options.stickyTop !== undefined
      ? options.stickyTop
      : (options.stickyOffsetTop !== undefined
        ? options.stickyOffsetTop
        : ((options.position === 'sticky' || options.sticky === true) ? 0 : (existing && options.stickyTop === undefined && options.stickyOffsetTop === undefined ? existing.stickyTop : undefined)));
    const stickyTop = rawStickyTop === null || rawStickyTop === false
      ? undefined
      : (rawStickyTop !== undefined ? assertFiniteNumber(rawStickyTop, 'stickyTop') : undefined);

    const rawStickyLeft = options.stickyLeft !== undefined ? options.stickyLeft : (existing ? existing.stickyLeft : undefined);
    const stickyLeft = rawStickyLeft === null || rawStickyLeft === false
      ? undefined
      : (rawStickyLeft !== undefined ? assertFiniteNumber(rawStickyLeft, 'stickyLeft') : undefined);

    const rawStickyBottom = options.stickyBottom !== undefined ? options.stickyBottom : (existing ? existing.stickyBottom : undefined);
    const stickyBottom = rawStickyBottom === null || rawStickyBottom === false
      ? undefined
      : (rawStickyBottom !== undefined ? assertFiniteNumber(rawStickyBottom, 'stickyBottom') : undefined);

    const rawStickyRight = options.stickyRight !== undefined ? options.stickyRight : (existing ? existing.stickyRight : undefined);
    const stickyRight = rawStickyRight === null || rawStickyRight === false
      ? undefined
      : (rawStickyRight !== undefined ? assertFiniteNumber(rawStickyRight, 'stickyRight') : undefined);

    // Phase B CB clamp bounds (content-local content-box edges). Accepts the flat
    // stickyCbTop/... names or a stickyCb {top,bottom,left,right} / {x,y,w,h} object; a
    // w/h-shaped box derives the far edges (x + w, y + h). null/false clears a bound.
    const cbInput = options.stickyCb !== undefined && options.stickyCb !== null
      && typeof options.stickyCb === 'object'
      ? options.stickyCb
      : {};
    const readCbBound = (flatKey, objKeys, existingKey) => {
      if (options[flatKey] !== undefined) return options[flatKey];
      for (const k of objKeys) {
        if (cbInput[k] !== undefined) return cbInput[k];
      }
      return existing ? existing[existingKey] : undefined;
    };
    const normCbBound = (raw, label) => (raw === null || raw === false || raw === undefined
      ? undefined
      : normZero(assertFiniteNumber(raw, label)));
    const stickyCbTop = normCbBound(readCbBound('stickyCbTop', ['top', 'y', 'y0'], 'stickyCbTop'), 'stickyCbTop');
    const stickyCbLeft = normCbBound(readCbBound('stickyCbLeft', ['left', 'x', 'x0'], 'stickyCbLeft'), 'stickyCbLeft');
    let stickyCbBottom = normCbBound(readCbBound('stickyCbBottom', ['bottom', 'y1'], 'stickyCbBottom'), 'stickyCbBottom');
    let stickyCbRight = normCbBound(readCbBound('stickyCbRight', ['right', 'x1'], 'stickyCbRight'), 'stickyCbRight');
    // Validate w/h whenever present, even when the far edge is already given explicitly.
    const cbRawW = cbInput.w !== undefined ? cbInput.w : cbInput.width;
    const cbRawH = cbInput.h !== undefined ? cbInput.h : cbInput.height;
    if (cbRawW !== undefined) assertNonNegative(cbRawW, 'stickyCb.w');
    if (cbRawH !== undefined) assertNonNegative(cbRawH, 'stickyCb.h');
    if (stickyCbBottom === undefined && stickyCbTop !== undefined && cbRawH !== undefined) {
      stickyCbBottom = normZero(stickyCbTop + cbRawH);
    }
    if (stickyCbRight === undefined && stickyCbLeft !== undefined && cbRawW !== undefined) {
      stickyCbRight = normZero(stickyCbLeft + cbRawW);
    }

    const handle = options.handle !== undefined ? options.handle : (existing ? existing.handle : undefined);
    let handlesList = options.handles !== undefined ? options.handles : (existing ? existing.handles : undefined);
    if (handlesList !== undefined && !Array.isArray(handlesList)) {
      handlesList = Array.from(handlesList);
    }

    const targetHandles = [];
    const handlesToCapture = [];
    if (handle !== undefined && handle !== null) handlesToCapture.push(handle);
    if (Array.isArray(handlesList)) {
      for (const h of handlesList) {
        if (h && !handlesToCapture.includes(h)) handlesToCapture.push(h);
      }
    }
    const prevLocalUnchanged = existing && existing.localX === localX && existing.localY === localY;
    for (const h of handlesToCapture) {
      const rel = relativeRect(h);
      const prevTarget = prevLocalUnchanged && existing
        ? existing.targetHandles.find((t) => t.handle === h)
        : undefined;
      const baseX = prevTarget ? prevTarget.baseX : normZero((this._viewportRect.x + localX) - rel.x0);
      const baseY = prevTarget ? prevTarget.baseY : normZero((this._viewportRect.y + localY) - rel.y0);
      targetHandles.push({ handle: h, baseX, baseY });
    }

    const scheduler = options.scheduler !== undefined ? options.scheduler : (existing ? existing.scheduler : undefined);
    const instanceId = options.instanceId !== undefined
      ? options.instanceId
      : (existing ? existing.instanceId : undefined);
    let baseSchedulerOrigin = { x: 0, y: 0 };
    const keepExistingSchedulerBase = existing
      && existing.scheduler === scheduler
      && existing.instanceId === instanceId
      && existing.localX === localX
      && existing.localY === localY
      && existing.baseSchedulerOrigin;
    if (keepExistingSchedulerBase) {
      baseSchedulerOrigin = { x: existing.baseSchedulerOrigin.x, y: existing.baseSchedulerOrigin.y };
    } else if (scheduler && typeof scheduler.getInstance === 'function' && instanceId !== undefined) {
      const rec = scheduler.getInstance(instanceId);
      baseSchedulerOrigin = {
        x: normZero((this._viewportRect.x + localX) - rec.relativeRects[0]),
        y: normZero((this._viewportRect.y + localY) - rec.relativeRects[1]),
      };
    }

    const slotId = options.slotId !== undefined
      ? options.slotId
      : (handle && Number.isInteger(handle.slotId) ? handle.slotId : (typeof childKey === 'number' ? childKey : undefined));

    const localUnchanged = existing && existing.localX === localX && existing.localY === localY;
    const keepApplied = existing
      && localUnchanged
      && existing.followsScroll === followsScroll
      && existing.stickyTop === stickyTop
      && existing.stickyLeft === stickyLeft
      && existing.stickyBottom === stickyBottom
      && existing.stickyRight === stickyRight
      && existing.stickyCbTop === stickyCbTop
      && existing.stickyCbBottom === stickyCbBottom
      && existing.stickyCbLeft === stickyCbLeft
      && existing.stickyCbRight === stickyCbRight
      && existing.handle === handle;

    const record = {
      key: childKey,
      childKey,
      id: options.id !== undefined ? options.id : (existing ? existing.id : childKey),
      slotId,
      localX,
      localY,
      width,
      height,
      depth,
      fixedInScroll,
      followsScroll,
      stickyTop,
      stickyLeft,
      stickyBottom,
      stickyRight,
      stickyCbTop,
      stickyCbBottom,
      stickyCbLeft,
      stickyCbRight,
      visible: options.visible !== undefined ? Boolean(options.visible) : (existing ? existing.visible : true),
      handle,
      instanceId,
      scheduler,
      guard: options.guard !== undefined ? options.guard : (options.g0Guard !== undefined ? options.g0Guard : (existing ? existing.guard : undefined)),
      targetHandles,
      baseSchedulerOrigin,
      insertionOrder: existing ? existing.insertionOrder : this._nextInsertionOrder++,
      _originApplied: keepApplied ? existing._originApplied : false,
    };

    this._children.set(childKey, record);
    // M120: incremental child registration — only this child's origin row is refreshed now;
    // the rest of the origin table is untouched (O(1) node visits for the registration itself).
    this._updateChildOriginRecord(record);
    this._markChildDirty(childKey);
    if (this._childIsSensitive(record)) this._sensitiveKeys.add(childKey);
    else this._sensitiveKeys.delete(childKey);
    if (this._childMayNeedOriginSync(record)) {
      this._targetKeys.add(childKey);
      // Count each unapplied target child once: re-registration of an already-counted unapplied
      // child must not inflate the counter (keepApplied=false rows reset _originApplied below).
      const alreadyCounted = existing && this._childMayNeedOriginSync(existing) && !existing._originApplied;
      if (!record._originApplied && !alreadyCounted) {
        this._unappliedSyncCount += 1;
        this._dirtyUnapplied = true;
      }
    } else {
      this._targetKeys.delete(childKey);
    }
    return record;
  }

  unregisterChild(childKey) {
    const wasTarget = this._targetKeys.has(childKey);
    const prev = this._children.get(childKey);
    this._children.delete(childKey);
    this._originTable.delete(childKey);
    this._dirtyChildKeys.delete(childKey);
    this._sensitiveKeys.delete(childKey);
    this._targetKeys.delete(childKey);
    const existed = prev !== undefined;
    if (existed && wasTarget && prev && !prev._originApplied && this._unappliedSyncCount > 0) {
      this._unappliedSyncCount -= 1;
      this._dirtyUnapplied = this._unappliedSyncCount > 0;
    }
    return wasTarget || existed;
  }

  _childMayNeedOriginSync(child) {
    // A child needs target sync if it has G0 targets whose origin must be pushed. Targetless
    // fixed children never move, and targetless scrolling children are handled by candidate
    // axis-sensitivity alone (they still emit shift items on flush, but that is not "unapplied").
    return child.targetHandles.length > 0
      || (child.scheduler && typeof child.scheduler.getInstance === 'function'
        && child.instanceId !== undefined);
  }

  _noteChildApplied(child, wasApplied) {
    if (this._childMayNeedOriginSync(child) && !wasApplied && child._originApplied) {
      if (this._unappliedSyncCount > 0) this._unappliedSyncCount -= 1;
      this._dirtyUnapplied = this._unappliedSyncCount > 0;
    }
  }

  hasChild(childKey) {
    return this._children.has(childKey);
  }

  getChild(childKey) {
    return this._children.get(childKey);
  }

  _requireChild(childKey, label) {
    const record = this._children.get(childKey);
    if (!record) throw new Error(`${label}: unknown childKey ${String(childKey)}`);
    return record;
  }

  getChildren({ sorted = true } = {}) {
    const list = Array.from(this._children.values());
    if (sorted) list.sort(compareChildOrder);
    return list;
  }

  setChildVisible(childKey, visible) {
    const child = this._requireChild(childKey, 'setChildVisible');
    child.visible = Boolean(visible);
    return child;
  }

  updateChild(childKey, patch = {}) {
    return this.registerChild(childKey, patch);
  }

  _computePositionForRecord(child, scrollLeft, scrollTop) {
    this._nodeVisitCount += 1;
    const hasStickyX = child.stickyLeft !== undefined || child.stickyRight !== undefined;
    const hasStickyY = child.stickyTop !== undefined || child.stickyBottom !== undefined;
    if (hasStickyX || hasStickyY) this._stickyEvalCount += 1;

    let viewX;
    if (hasStickyX) {
      const flowX = child.localX - scrollLeft;
      viewX = flowX;
      if (child.stickyLeft !== undefined) viewX = Math.max(viewX, child.stickyLeft);
      if (child.stickyRight !== undefined) {
        const rightLine = this._viewportRect.w - child.stickyRight - child.width;
        // Over-constrained band narrower than the box: left wins, right is dropped (T4 pin).
        // The far-side stick only pulls the box toward the scroller; it never pushes the box
        // past its flow position away from the far edge (min with flow, not with the left stick).
        viewX = Math.min(viewX, rightLine);
        if (child.stickyLeft !== undefined && viewX < child.stickyLeft) viewX = Math.max(flowX, child.stickyLeft);
      }
      if (child.stickyCbLeft !== undefined || child.stickyCbRight !== undefined) {
        const cbMinX = child.stickyCbLeft !== undefined ? child.stickyCbLeft - scrollLeft : -Infinity;
        const cbMaxX = child.stickyCbRight !== undefined
          ? child.stickyCbRight - scrollLeft - child.width
          : Infinity;
        if (cbMinX > cbMaxX) viewX = flowX;
        else viewX = Math.min(Math.max(viewX, cbMinX), cbMaxX);
      }
    } else if (child.followsScroll) {
      viewX = child.localX - scrollLeft;
    } else {
      viewX = child.localX;
    }

    let viewY;
    if (hasStickyY) {
      const flowY = child.localY - scrollTop;
      viewY = flowY;
      if (child.stickyTop !== undefined) viewY = Math.max(viewY, child.stickyTop);
      if (child.stickyBottom !== undefined) {
        const bottomLine = this._viewportRect.h - child.stickyBottom - child.height;
        // Over-constrained band narrower than the box: top wins, bottom is dropped (T4 pin).
        // The far-side stick only pulls the box toward the scroller; it never pushes the box
        // past its flow position away from the far edge (min with flow, not with the top stick).
        viewY = Math.min(viewY, bottomLine);
        if (child.stickyTop !== undefined && viewY < child.stickyTop) viewY = Math.max(flowY, child.stickyTop);
      }
      if (child.stickyCbTop !== undefined || child.stickyCbBottom !== undefined) {
        const cbMinY = child.stickyCbTop !== undefined ? child.stickyCbTop - scrollTop : -Infinity;
        const cbMaxY = child.stickyCbBottom !== undefined
          ? child.stickyCbBottom - scrollTop - child.height
          : Infinity;
        if (cbMinY > cbMaxY) viewY = flowY;
        else viewY = Math.min(Math.max(viewY, cbMinY), cbMaxY);
      }
    } else if (child.followsScroll) {
      viewY = child.localY - scrollTop;
    } else {
      viewY = child.localY;
    }

    viewX = normZero(viewX);
    viewY = normZero(viewY);
    const originX = normZero(viewX - child.localX);
    const originY = normZero(viewY - child.localY);
    return {
      viewX,
      viewY,
      originX,
      originY,
      x: normZero(this._viewportRect.x + viewX),
      y: normZero(this._viewportRect.y + viewY),
    };
  }

  _updateChildOriginRecord(child) {
    const pos = this._computePositionForRecord(child, this._scrollLeft, this._scrollTop);
    this._originTable.set(child.key, { x: pos.originX, y: pos.originY, originX: pos.originX, originY: pos.originY });
  }

  _childIsSensitive(child) {
    return child.followsScroll
      || child.stickyTop !== undefined || child.stickyBottom !== undefined
      || child.stickyLeft !== undefined || child.stickyRight !== undefined;
  }

  _syncOriginTable() {
    // M120: only scrolling/sticky children can have a stale origin row; fixed children keep the
    // row already written at registration, so a pure scroll sync costs O(sensitive), not O(N).
    for (const key of this._sensitiveKeys) {
      const child = this._children.get(key);
      if (child) this._updateChildOriginRecord(child);
    }
    this._originTableDirty = false;
    this._dirtyChildKeys.clear();
    // M120: _dirtyUnapplied intentionally survives a table sync. A child can have a current
    // cached origin yet still be unapplied (registered at nonzero scroll); it clears only when
    // the child is applied (_noteChildApplied). hasPendingTargetSync() never treats
    // `_dirtyUnapplied === false` alone as "no drift": it always probes the target set below.
  }

  _makeShiftItem(child, pos, dx, dy) {
    const item = {
      key: child.key,
      childKey: child.key,
      id: child.id,
      localX: child.localX,
      localY: child.localY,
      width: child.width,
      height: child.height,
      x: pos.x,
      y: pos.y,
      originX: pos.originX,
      originY: pos.originY,
      dx: normZero(dx),
      dy: normZero(dy),
    };
    defineAliases(item, {
      w: { value: child.width, enumerable: false },
      h: { value: child.height, enumerable: false },
      screenX: { value: pos.x, enumerable: false },
      screenY: { value: pos.y, enumerable: false },
      viewX: { value: pos.viewX, enumerable: false },
      viewY: { value: pos.viewY, enumerable: false },
      offsetX: { value: pos.originX, enumerable: false },
      offsetY: { value: pos.originY, enumerable: false },
      shiftX: { value: normZero(dx), enumerable: false },
      shiftY: { value: normZero(dy), enumerable: false },
      depth: { value: child.depth, enumerable: false },
      followsScroll: { value: child.followsScroll, enumerable: false },
      stickyTop: { value: child.stickyTop === undefined ? null : child.stickyTop, enumerable: false },
      stickyLeft: { value: child.stickyLeft === undefined ? null : child.stickyLeft, enumerable: false },
      stickyBottom: { value: child.stickyBottom === undefined ? null : child.stickyBottom, enumerable: false },
      stickyRight: { value: child.stickyRight === undefined ? null : child.stickyRight, enumerable: false },
      instanceId: { value: child.instanceId, enumerable: false },
      handle: { value: child.handle, enumerable: false },
    });
    return item;
  }

  getChildPosition(childKey, scrollLeft, scrollTop) {
    const child = this._requireChild(childKey, 'getChildPosition');
    if (scrollLeft === undefined || scrollTop === undefined) this.clampToBounds();
    const sx = scrollLeft !== undefined ? scrollLeft : this._scrollLeft;
    const sy = scrollTop !== undefined ? scrollTop : this._scrollTop;
    const pos = this._computePositionForRecord(child, sx, sy);
    return {
      key: child.key,
      childKey: child.key,
      x: pos.x,
      y: pos.y,
      viewX: pos.viewX,
      viewY: pos.viewY,
      screenX: pos.x,
      screenY: pos.y,
      originX: pos.originX,
      originY: pos.originY,
      localX: child.localX,
      localY: child.localY,
      width: child.width,
      height: child.height,
    };
  }

  computeOriginShift(fromScrollLeft, fromScrollTop, toScrollLeft, toScrollTop, opts = {}) {
    assertFiniteNumber(fromScrollLeft, 'fromScrollLeft');
    assertFiniteNumber(fromScrollTop, 'fromScrollTop');
    if (toScrollLeft !== undefined) assertFiniteNumber(toScrollLeft, 'toScrollLeft');
    if (toScrollTop !== undefined) assertFiniteNumber(toScrollTop, 'toScrollTop');
    if (toScrollLeft === undefined || toScrollTop === undefined) {
      this.clampToBounds();
      if (toScrollLeft === undefined) toScrollLeft = this._scrollLeft;
      if (toScrollTop === undefined) toScrollTop = this._scrollTop;
    }
    const includeUnapplied = Boolean(opts && opts.includeUnapplied);
    const items = [];
    // M120 candidate sets: only children that can actually change origin between the two scroll
    // offsets (or that are dirty/unapplied/target-bearing on a flush) get position math. Pure
    // fixed children without targets are never candidates; targetless children are never probed
    // for target sync, so a pure scroll flush costs O(axis-sensitive), not O(N).
    const axisXChanged = fromScrollLeft !== toScrollLeft;
    const axisYChanged = fromScrollTop !== toScrollTop;
    const byKey = new Map();
    const visit = (child) => {
      const xSensitive = child.followsScroll
        || child.stickyLeft !== undefined || child.stickyRight !== undefined;
      const ySensitive = child.followsScroll
        || child.stickyTop !== undefined || child.stickyBottom !== undefined;
      const originMayChange = (axisXChanged && xSensitive) || (axisYChanged && ySensitive);
      const isDirty = this._dirtyChildKeys.has(child.key);
      const maySync = this._childMayNeedOriginSync(child);
      let candidate = originMayChange || isDirty;
      // On a flush every target-bearing child is a candidate: an applied child whose target
      // was externally tampered must be re-probed here even when nothing is dirty/unapplied
      // (the drift-repair path). Non-target children stay excluded unless they may change.
      if (includeUnapplied && maySync) candidate = true;
      if (!candidate) return;
      const fromPos = this._computePositionForRecord(child, fromScrollLeft, fromScrollTop);
      const toPos = this._computePositionForRecord(child, toScrollLeft, toScrollTop);
      let itemDx = normZero(toPos.viewX - fromPos.viewX);
      let itemDy = normZero(toPos.viewY - fromPos.viewY);
      const needsTargetSync = includeUnapplied && maySync && this._childNeedsTargetSync(child, toPos);
      // A drifted-but-applied child (externally tampered offset) must be re-applied at its
      // absolute origin, not at the from->to delta: the delta alone cannot repair absolute
      // target state. This mirrors the unapplied branch below.
      if (includeUnapplied && needsTargetSync
        && (!child._originApplied || toPos.originX !== 0 || toPos.originY !== 0)) {
        itemDx = toPos.originX;
        itemDy = toPos.originY;
      }
      if (itemDx !== 0 || itemDy !== 0 || needsTargetSync) {
        byKey.set(child.key, this._makeShiftItem(child, toPos, itemDx, itemDy));
      }
    };
    if (axisXChanged || axisYChanged || includeUnapplied) {
      for (const child of this._sensitiveKeys.size > 0 || this._targetKeys.size > 0
        ? [...this._sensitiveKeys, ...this._targetKeys].map((k) => this._children.get(k)).filter(Boolean)
        : this._children.values()) {
        visit(child);
      }
      // Fixed-with-target children are not in _sensitiveKeys but must still be visited on flush.
      for (const key of this._targetKeys) {
        const child = this._children.get(key);
        if (child && !this._sensitiveKeys.has(key)) visit(child);
      }
    }
    // Preserve the historical (depth, insertionOrder) output order.
    for (const child of this.getChildren({ sorted: true })) {
      const item = byKey.get(child.key);
      if (item) items.push(item);
    }
    return {
      dx: normZero(fromScrollLeft - toScrollLeft),
      dy: normZero(fromScrollTop - toScrollTop),
      items,
      kernelSteps: 0,
      kernelDeltaCalls: 0,
    };
  }

  readChildRect(childKey) {
    const child = this._requireChild(childKey, 'readChildRect');
    this.clampToBounds();
    const pos = this._computePositionForRecord(child, this._scrollLeft, this._scrollTop);
    return makeDomRect(pos.x, pos.y, child.width, child.height, {
      key: child.key,
      childKey: child.key,
      localX: child.localX,
      localY: child.localY,
      viewX: pos.viewX,
      viewY: pos.viewY,
      originX: pos.originX,
      originY: pos.originY,
    });
  }

  getChildRect(childKey) { return this.readChildRect(childKey); }
  getBoundingClientRect(childKey) { return this.readChildRect(childKey); }

  getChildOrigin(childKey) {
    const child = this._requireChild(childKey, 'getChildOrigin');
    this.clampToBounds();
    const pos = this._computePositionForRecord(child, this._scrollLeft, this._scrollTop);
    return { x: pos.originX, y: pos.originY };
  }

  getChildOriginOffset(childKey) {
    return this.getChildOrigin(childKey);
  }

  _childNeedsTargetSync(child, pos) {
    for (const target of child.targetHandles) {
      const wantX = Math.fround(target.baseX + pos.originX);
      const wantY = Math.fround(target.baseY + pos.originY);
      try {
        const cur = getOffset(target.handle);
        if (cur.x !== wantX || cur.y !== wantY) return true;
      } catch {
        return true;
      }
    }
    if (child.scheduler && typeof child.scheduler.getInstance === 'function' && child.instanceId !== undefined) {
      try {
        const rec = child.scheduler.getInstance(child.instanceId);
        const wantSX = Math.fround(child.baseSchedulerOrigin.x + pos.originX);
        const wantSY = Math.fround(child.baseSchedulerOrigin.y + pos.originY);
        if (Math.fround(rec.originX) !== wantSX || Math.fround(rec.originY) !== wantSY) return true;
      } catch {
        return true;
      }
    }
    return false;
  }

  hasPendingTargetSync() {
    this.clampToBounds();
    this._ensureOriginTableSynced();
    // Drift check is O(targets), never O(N): probe only target-bearing children. "Applied"
    // only proves this model pushed the origin once; it cannot prove an external writer has
    // not since moved the target, so the probe runs on every call regardless of
    // _dirtyUnapplied/_originTableDirty. Targetless children can never drift (no handle and
    // no scheduler instance to compare), and _targetKeys is maintained at (un)registration.
    if (this._targetKeys.size === 0 && !this._dirtyUnapplied && this._dirtyChildKeys.size === 0) {
      return false;
    }
    // Unapplied/dirty state still falls back to the exact full scan, preserving the baseline
    // detection for children that became target-bearing without a counter update.
    if (this._dirtyUnapplied || this._dirtyChildKeys.size > 0 || this._originTableDirty) {
      for (const child of this.getChildren({ sorted: false })) {
        const pos = this._computePositionForRecord(child, this._scrollLeft, this._scrollTop);
        if (this._childNeedsTargetSync(child, pos)) return true;
      }
      return false;
    }
    for (const key of this._targetKeys) {
      const child = this._children.get(key);
      if (!child) continue;
      const pos = this._computePositionForRecord(child, this._scrollLeft, this._scrollTop);
      if (this._childNeedsTargetSync(child, pos)) return true;
    }
    return false;
  }

  applyOriginShift(shiftOrItems) {
    return this.applyOriginShiftToTargets(shiftOrItems);
  }

  markOriginApplied(items) {
    for (const item of items) {
      const child = this._children.get(item.key !== undefined ? item.key : item.childKey);
      if (!child) continue;
      const wasApplied = child._originApplied;
      child._originApplied = true;
      this._noteChildApplied(child, wasApplied);
    }
  }

  applyOriginShiftToTargets(itemsOrShift) {
    this.clampToBounds();
    this._ensureOriginTableSynced();
    const items = Array.isArray(itemsOrShift)
      ? itemsOrShift
      : (itemsOrShift && Array.isArray(itemsOrShift.items) ? itemsOrShift.items : []);
    let applied = 0;
    for (const item of items) {
      const child = this._children.get(item.key !== undefined ? item.key : item.childKey);
      if (!child) continue;
      const originX = item.originX !== undefined ? item.originX : item.dx;
      const originY = item.originY !== undefined ? item.originY : item.dy;
      for (const target of child.targetHandles) {
        if (child.guard && !canUseG0(target.handle, child.guard)) {
          this.g0MissCount += 1;
          continue;
        }
        setOffset(target.handle, target.baseX + originX, target.baseY + originY);
        this.g0ApplyCount += 1;
        applied += 1;
      }
      if (child.scheduler && typeof child.scheduler.setOrigin === 'function' && child.instanceId !== undefined) {
        child.scheduler.setOrigin(
          child.instanceId,
          child.baseSchedulerOrigin.x + originX,
          child.baseSchedulerOrigin.y + originY,
        );
        applied += 1;
      }
      const wasApplied = child._originApplied;
      child._originApplied = true;
      this._noteChildApplied(child, wasApplied);
    }
    return { applied, kernelSteps: 0, kernelDeltaCalls: 0 };
  }

  buildCullItems() {
    this.clampToBounds();
    this._ensureOriginTableSynced();
    const list = [];
    for (const child of this.getChildren({ sorted: true })) {
      const pos = this._computePositionForRecord(child, this._scrollLeft, this._scrollTop);
      const item = {
        id: child.id,
        key: child.key,
        childKey: child.key,
        slotId: child.slotId !== undefined ? child.slotId : null,
        rect: { x: pos.x, y: pos.y, width: child.width, height: child.height },
        depth: child.depth,
        visible: child.visible !== false,
        followsScroll: child.followsScroll,
      };
      Object.defineProperty(item, 'child', { value: child, enumerable: false });
      list.push(item);
    }
    return list;
  }

  hitTest(x, y, options = {}) {
    assertFiniteNumber(x, 'hitTest.x');
    assertFiniteNumber(y, 'hitTest.y');
    this.clampToBounds();
    const clip = options.clipToViewport !== false
      && (this._overflowX !== 'visible' || this._overflowY !== 'visible');
    if (clip) {
      const vp = this._viewportRect;
      if (x < vp.x || x > vp.x + vp.w || y < vp.y || y > vp.y + vp.h) return null;
    }
    this._ensureOriginTableSynced();
    const ordered = this.getChildren({ sorted: true });
    for (let i = ordered.length - 1; i >= 0; i -= 1) {
      const child = ordered[i];
      if (child.visible === false) continue;
      const pos = this._computePositionForRecord(child, this._scrollLeft, this._scrollTop);
      if (x >= pos.x && x <= pos.x + child.width && y >= pos.y && y <= pos.y + child.height) {
        return child.key;
      }
    }
    return null;
  }
}

export function createScrollContainer(options = {}) {
  return new ScrollModel(options);
}

export default createScrollContainer;
