import { cullItemsByViewport } from '../render-plan/visibility.mjs';
import { ScrollModel, createScrollContainer } from './scroll-model.mjs';
import { distributeScrollDelta } from './overscroll-chain.mjs';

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
  }

  get scrollModel() { return this.model; }
  get container() { return this.model; }

  get containerId() { return this.model.containerId; }
  set containerId(value) { this.model.containerId = value; }

  get scrollTop() { return this.model.scrollTop; }
  set scrollTop(value) { this.model.scrollTop = value; }

  get scrollLeft() { return this.model.scrollLeft; }
  set scrollLeft(value) { this.model.scrollLeft = value; }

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
    if (this._unsubscribe) this._unsubscribe();
    this._unsubscribe = null;
  }
}

export function createScrollCoordinator(options = {}) {
  return new ScrollCoordinator(options);
}

export { ScrollModel, createScrollContainer };
export default createScrollCoordinator;
