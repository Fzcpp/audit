import { setOffset, getOffset, canUseG0, relativeRect } from '../runtime/geometry.mjs';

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
// - Shrinking contentSize does not synchronously rewrite scrollLeft/scrollTop; clampToBounds()
//   (called by coordinator.commit()) clamps any out-of-range offset back to legal bounds.
// - scrollBehavior: 'smooth' is recorded and validated but applied synchronously (no fake inertia
//   physics); rAF-driven smooth animation can feed intermediate targets through setScroll.

export const OVERFLOW_MODES = Object.freeze(['auto', 'scroll', 'visible', 'hidden']);
export const SCROLL_BEHAVIORS = Object.freeze(['auto', 'smooth']);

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

function makeViewportObject(rect) {
  const obj = { x: rect.x, y: rect.y, w: rect.w, h: rect.h };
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
    this._viewportRect = makeViewportObject(readViewportParts(vpInput));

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
    this._scrollBehavior = validateScrollBehavior(options.scrollBehavior);
    this._scrollLeft = 0;
    this._scrollTop = 0;
    this.overscanPx = options.overscanPx !== undefined ? assertNonNegative(options.overscanPx, 'overscanPx') : 0;

    this._children = new Map();
    this._originTable = new Map();
    this._listeners = new Set();
    this._nextInsertionOrder = 1;
    this._autoApplyOrigins = options.autoApplyOrigins === true;
    this.g0MissCount = 0;
    this.g0ApplyCount = 0;

    const initX = options.scrollLeft !== undefined ? options.scrollLeft : 0;
    const initY = options.scrollTop !== undefined ? options.scrollTop : 0;
    const clamped = this._clampPair(initX, initY);
    this._scrollLeft = clamped.scrollLeft;
    this._scrollTop = clamped.scrollTop;
    this._syncOriginTable();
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
    this.setScroll(value, this._scrollTop);
  }

  get scrollTop() {
    return this._scrollTop;
  }

  set scrollTop(value) {
    this.setScroll(this._scrollLeft, value);
  }

  get overflowX() {
    return this._overflowX;
  }

  set overflowX(value) {
    this._overflowX = validateOverflow(value, 'overflowX');
    this.clampToBounds();
  }

  get overflowY() {
    return this._overflowY;
  }

  set overflowY(value) {
    this._overflowY = validateOverflow(value, 'overflowY');
    this.clampToBounds();
  }

  get scrollBehavior() {
    return this._scrollBehavior;
  }

  set scrollBehavior(value) {
    this._scrollBehavior = validateScrollBehavior(value);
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
    return this._originTable;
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
    return this.setScroll(this._scrollLeft, this._scrollTop);
  }

  setOverflow(overflowX, overflowY) {
    if (overflowX !== undefined) this._overflowX = validateOverflow(overflowX, 'overflowX');
    if (overflowY !== undefined) this._overflowY = validateOverflow(overflowY, 'overflowY');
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
    this._viewportRect.x = parts.x;
    this._viewportRect.y = parts.y;
    this._viewportRect.w = parts.w;
    this._viewportRect.h = parts.h;
    this._syncOriginTable();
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
    this._syncOriginTable();
    return this._contentSize;
  }

  getViewportRectSnapshot() {
    const { x, y, w, h } = this._viewportRect;
    return { x, y, w, h, width: w, height: h, x0: x, y0: y, x1: x + w, y1: y + h };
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
    if (offsetX !== null && typeof offsetX === 'object') {
      reqX = offsetX.left !== undefined ? offsetX.left : offsetX.x;
      reqY = offsetX.top !== undefined ? offsetX.top : offsetX.y;
    }
    if (reqX === undefined) reqX = this._scrollLeft;
    if (reqY === undefined) reqY = this._scrollTop;

    const prevX = this._scrollLeft;
    const prevY = this._scrollTop;
    const clamped = this._clampPair(reqX, reqY);
    this._scrollLeft = clamped.scrollLeft;
    this._scrollTop = clamped.scrollTop;

    const deltaX = normZero(this._scrollLeft - prevX);
    const deltaY = normZero(this._scrollTop - prevY);
    const changed = this._scrollLeft !== prevX || this._scrollTop !== prevY;

    const shift = this.computeOriginShift(prevX, prevY, this._scrollLeft, this._scrollTop);
    this._syncOriginTable();
    if (this._autoApplyOrigins && (changed || shift.items.length > 0)) {
      this.applyOriginShiftToTargets(shift.items);
    }

    const result = {
      scrollLeft: this._scrollLeft,
      scrollTop: this._scrollTop,
      deltaX,
      deltaY,
      changed,
    };
    defineAliases(result, {
      originDeltaX: { value: shift.dx, enumerable: false },
      originDeltaY: { value: shift.dy, enumerable: false },
      originShift: { value: shift, enumerable: false },
      items: { value: shift.items, enumerable: false },
      kernelSteps: { value: 0, enumerable: false },
      kernelDeltaCalls: { value: 0, enumerable: false },
      sendDeltaCalls: { value: 0, enumerable: false },
    });

    if (changed) this._notifyScrollResult(result);
    return result;
  }

  scrollBy(dx, dy) {
    let offX = dx;
    let offY = dy;
    if (dx !== null && typeof dx === 'object') {
      offX = dx.left !== undefined ? dx.left : dx.x;
      offY = dx.top !== undefined ? dx.top : dx.y;
    }
    if (offX === undefined) offX = 0;
    if (offY === undefined) offY = 0;
    assertFiniteNumber(offX, 'scrollBy.dx');
    assertFiniteNumber(offY, 'scrollBy.dy');
    return this.setScroll(this._scrollLeft + offX, this._scrollTop + offY);
  }

  scrollTo(x, y) {
    return this.setScroll(x, y);
  }

  registerChild(childKey, options = {}) {
    if (childKey === undefined || childKey === null) {
      throw new TypeError('registerChild: childKey must not be null or undefined');
    }
    if (!options || typeof options !== 'object') throw new TypeError('registerChild: options must be an object');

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
    this._updateChildOriginRecord(record);
    return record;
  }

  unregisterChild(childKey) {
    const existed = this._children.delete(childKey);
    this._originTable.delete(childKey);
    return existed;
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
    let viewX;
    if (child.stickyLeft !== undefined) {
      viewX = Math.max(child.localX - scrollLeft, child.stickyLeft);
    } else if (child.followsScroll) {
      viewX = child.localX - scrollLeft;
    } else {
      viewX = child.localX;
    }

    let viewY;
    if (child.stickyTop !== undefined) {
      viewY = Math.max(child.localY - scrollTop, child.stickyTop);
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

  _syncOriginTable() {
    for (const child of this._children.values()) {
      this._updateChildOriginRecord(child);
    }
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
      instanceId: { value: child.instanceId, enumerable: false },
      handle: { value: child.handle, enumerable: false },
    });
    return item;
  }

  getChildPosition(childKey, scrollLeft = this._scrollLeft, scrollTop = this._scrollTop) {
    const child = this._requireChild(childKey, 'getChildPosition');
    const pos = this._computePositionForRecord(child, scrollLeft, scrollTop);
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

  computeOriginShift(fromScrollLeft, fromScrollTop, toScrollLeft = this._scrollLeft, toScrollTop = this._scrollTop, opts = {}) {
    assertFiniteNumber(fromScrollLeft, 'fromScrollLeft');
    assertFiniteNumber(fromScrollTop, 'fromScrollTop');
    assertFiniteNumber(toScrollLeft, 'toScrollLeft');
    assertFiniteNumber(toScrollTop, 'toScrollTop');
    const includeUnapplied = Boolean(opts && opts.includeUnapplied);
    const items = [];
    for (const child of this.getChildren({ sorted: true })) {
      const fromPos = this._computePositionForRecord(child, fromScrollLeft, fromScrollTop);
      const toPos = this._computePositionForRecord(child, toScrollLeft, toScrollTop);
      let itemDx = normZero(toPos.viewX - fromPos.viewX);
      let itemDy = normZero(toPos.viewY - fromPos.viewY);
      const needsTargetSync = includeUnapplied && this._childNeedsTargetSync(child, toPos);
      if (includeUnapplied && !child._originApplied && (toPos.originX !== 0 || toPos.originY !== 0 || needsTargetSync)) {
        itemDx = toPos.originX;
        itemDy = toPos.originY;
      }
      if (itemDx !== 0 || itemDy !== 0 || needsTargetSync) {
        items.push(this._makeShiftItem(child, toPos, itemDx, itemDy));
      }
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
    for (const child of this.getChildren({ sorted: false })) {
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
      if (child) child._originApplied = true;
    }
  }

  applyOriginShiftToTargets(itemsOrShift) {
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
      child._originApplied = true;
    }
    return { applied, kernelSteps: 0, kernelDeltaCalls: 0 };
  }

  buildCullItems() {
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
    const clip = options.clipToViewport !== false
      && (this._overflowX !== 'visible' || this._overflowY !== 'visible');
    if (clip) {
      const vp = this._viewportRect;
      if (x < vp.x || x > vp.x + vp.w || y < vp.y || y > vp.y + vp.h) return null;
    }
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
