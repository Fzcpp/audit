// scrollIntoView alignment computation (M902, M1062): pure per-axis math returning the target
// scroll offset for one scroller, plus single-scroller and ancestor-chain helpers applied through
// ScrollModel/ScrollCoordinator. Pure computation is synchronous and never mutates scrollers.
// CSSOM View semantics (block axis = vertical, inline axis = horizontal, LTR):
// - start:  target start edge flush with the visible-area start.
// - center: target center flush with the visible-area center.
// - end:    target end edge flush with the visible-area end.
// - nearest: no move when the target is already fully inside the visible window (0 delta, closed
//   interval — flush edges count as visible). Otherwise smallest scroll per CSSOM View nearest
//   rules (with the M902 pinned cases: wholly-below aligns end, wholly-above aligns start, and an
//   equal-size partially-out target aligns nothing because CSSOM compares sizes strictly).
// Defaults and boolean argument forms follow CSSOM View and this module's contract:
// - omitted / undefined / {} / true -> { block: 'start', inline: 'nearest' } (inline defaults to
//   'nearest' per CSSOM View ScrollIntoViewOptions, not 'start').
// - false (legacy alignToTop = false) -> { block: 'end', inline: 'nearest' } (block 'end', not
//   'nearest'; CSSOM View step "Otherwise, if arg is false, then set block to 'end'").
// - behavior: 'auto' (default), 'instant', or 'smooth'. Position math is always synchronous; like
//   ScrollModel.setScroll, applying targets is synchronous for all three behaviors (smooth records
//   and returns the final target offset without fake inertia/rAF physics).
// - container: 'all' (default — scroll model plus its parentScroller ancestor chain) or 'nearest'
//   (stop after the innermost/model scroller). An explicit `ancestors` array (innermost-first) may
//   also be passed to override parentScroller discovery.
// Ancestor chain order is innermost -> outermost per CSSOM View "scroll a target into view": after
// an inner scroller moves by delta, the target's screen position shifts by -delta before computing
// the next outer scroller, so outer scrolling accounts for inner movement and is skipped when the
// inner movement already revealed the target. Scrollers establishing no scrolling on an axis
// (overflow 'visible'/'clip', or maxScroll 0) get 0 delta on that axis. Every computed offset is
// clamped to [0, max(0, scrollSize - clientSize)] (or scroller.maxScrollLeft/Top when present).
// scroll-margin expands the effective target box on every side (start margin before the start
// edge, end margin past the end edge). Targets come from registered children, whose localX/
// localY are content-local (unscrolled) coordinates.

export const SCROLL_INTO_VIEW_ALIGNMENTS = Object.freeze(['start', 'center', 'end', 'nearest']);
export const SCROLL_INTO_VIEW_BEHAVIORS = Object.freeze(['auto', 'instant', 'smooth']);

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

function clamp(value, lo, hi) {
  return Math.min(Math.max(value, lo), hi);
}

function validateAlignment(value, label) {
  if (value === undefined) return undefined;
  if (!SCROLL_INTO_VIEW_ALIGNMENTS.includes(value)) {
    throw new RangeError(
      `${label}: expected one of ${SCROLL_INTO_VIEW_ALIGNMENTS.join('/')}, got ${String(value)}`,
    );
  }
  return value;
}

// Platform argument forms: no arg / true / false / options object. Anything else is rejected
// rather than silently defaulted, matching the model's atomic-validation discipline.
export function normalizeScrollIntoViewOptions(options) {
  if (options === undefined) return { block: 'start', inline: 'nearest' };
  if (options === true) return { block: 'start', inline: 'nearest' };
  if (options === false) return { block: 'end', inline: 'nearest' };
  if (options === null || typeof options !== 'object') {
    throw new TypeError(
      `scrollIntoView: expected boolean or {block, inline} object, got ${options === null ? 'null' : typeof options}`,
    );
  }
  const block = validateAlignment(options.block, 'block');
  const inline = validateAlignment(options.inline, 'inline');
  return {
    block: block !== undefined ? block : 'start',
    inline: inline !== undefined ? inline : 'nearest',
  };
}

function readScrollMargin(margin, label) {
  if (margin === undefined) return { start: 0, end: 0 };
  if (margin === null || typeof margin !== 'object') {
    throw new TypeError(`${label}: expected object, got ${margin === null ? 'null' : typeof margin}`);
  }
  return {
    start: margin.start !== undefined ? assertFiniteNumber(margin.start, `${label}.start`) : 0,
    end: margin.end !== undefined ? assertFiniteNumber(margin.end, `${label}.end`) : 0,
  };
}

// One axis: effective target box [targetStart - marginStart, targetEnd + marginEnd] in
// content-local coordinates; the visible window is [currentScroll, currentScroll + clientSize].
export function computeScrollIntoViewAxis({
  targetStart,
  targetSize,
  clientSize,
  currentScroll,
  maxScroll,
  alignment,
  marginStart = 0,
  marginEnd = 0,
  label = 'scrollIntoView',
}) {
  assertFiniteNumber(targetStart, `${label}.targetStart`);
  assertNonNegative(targetSize, `${label}.targetSize`);
  assertNonNegative(clientSize, `${label}.clientSize`);
  assertFiniteNumber(currentScroll, `${label}.currentScroll`);
  assertNonNegative(maxScroll, `${label}.maxScroll`);
  assertFiniteNumber(marginStart, `${label}.marginStart`);
  assertFiniteNumber(marginEnd, `${label}.marginEnd`);
  const align = validateAlignment(alignment, `${label}.alignment`);
  if (align === undefined) {
    throw new RangeError(`${label}.alignment: expected one of ${SCROLL_INTO_VIEW_ALIGNMENTS.join('/')}, got undefined`);
  }

  const effStart = targetStart - marginStart;
  const effEnd = targetStart + targetSize + marginEnd;

  let desired;
  if (align === 'start') {
    desired = effStart;
  } else if (align === 'center') {
    desired = (effStart + effEnd) / 2 - clientSize / 2;
  } else if (align === 'end') {
    desired = effEnd - clientSize;
  } else {
    // nearest — CSSOM View "determine the scroll-into-view position". Edge inclusivity: an edge
    // exactly on the window boundary is inside (closed interval), so an already fully visible
    // target never moves (delta 0 — the classic focus/click page-jump bug). Wholly-outside and
    // equal-size rules keep the module's M902-pinned behavior.
    const viewStart = currentScroll;
    const viewEnd = currentScroll + clientSize;
    const effSize = effEnd - effStart;
    const straddles = effStart < viewStart && effEnd > viewEnd;
    const fullyInside = effStart >= viewStart && effEnd <= viewEnd;
    if (straddles || fullyInside) {
      // Covers the whole window, or already completely inside: do nothing.
      desired = viewStart;
    } else if (effStart >= viewEnd) {
      // Wholly at/below the window end: align the end edge (minimal scroll down).
      desired = effEnd - clientSize;
    } else if (effEnd <= viewStart) {
      // Wholly at/above the window start: align the start edge (minimal scroll up).
      desired = effStart;
    } else if (effSize < clientSize && effStart < viewStart) {
      // Smaller target clipped above the window start: align its start edge.
      desired = effStart;
    } else if (effSize < clientSize && effEnd > viewEnd) {
      // Smaller target clipped below the window end: align its end edge.
      desired = effEnd - clientSize;
    } else if (effSize > clientSize && effStart < viewStart) {
      // Larger target with only its start edge outside above (end inside): align start.
      desired = effStart;
    } else if (effSize > clientSize && effEnd > viewEnd) {
      // CSSOM nearest: end edge outside B and element size > box size -> align start edge A.
      desired = effStart;
    } else {
      // Equal size (effSize === clientSize) partially out: strict size comparisons fire nothing.
      desired = viewStart;
    }
  }

  const target = normZero(clamp(desired, 0, maxScroll));
  return {
    alignment: align,
    target,
    delta: normZero(target - currentScroll),
    changed: target !== currentScroll,
    effectiveStart: normZero(effStart),
    effectiveEnd: normZero(effEnd),
  };
}

export function normalizeScrollIntoViewBehavior(behavior) {
  if (behavior === undefined) return 'auto';
  if (!SCROLL_INTO_VIEW_BEHAVIORS.includes(behavior)) {
    throw new RangeError(
      `behavior: expected one of ${SCROLL_INTO_VIEW_BEHAVIORS.join('/')}, got ${String(behavior)}`,
    );
  }
  return behavior;
}

function normalizeContainerOption(options) {
  const opts = options !== null && typeof options === 'object' ? options : {};
  const container = opts.container;
  if (container === undefined || container === 'all') return 'all';
  if (container === 'nearest') return 'nearest';
  if (typeof container === 'object' && container !== null) return container;
  throw new RangeError(
    `container: expected 'all', 'nearest', or a scroll container object, got ${String(container)}`,
  );
}

function readTargetRect(targetRect, label = 'targetRect') {
  if (!targetRect || typeof targetRect !== 'object') {
    throw new TypeError(`${label}: expected object`);
  }
  const x = targetRect.x !== undefined ? targetRect.x
    : (targetRect.localX !== undefined ? targetRect.localX : targetRect.left);
  const y = targetRect.y !== undefined ? targetRect.y
    : (targetRect.localY !== undefined ? targetRect.localY : targetRect.top);
  const width = targetRect.width !== undefined ? targetRect.width : targetRect.w;
  const height = targetRect.height !== undefined ? targetRect.height : targetRect.h;
  return {
    x: assertFiniteNumber(x, `${label}.x`),
    y: assertFiniteNumber(y, `${label}.y`),
    width: assertNonNegative(width, `${label}.width`),
    height: assertNonNegative(height, `${label}.height`),
  };
}

// Prefer an explicit maxScrollLeft/maxScrollTop (ScrollModel), else max(0, scrollSize - clientSize).
// Overflow visible/clip never scrolls programmatically on that axis.
function resolveMaxScroll(scroller, isX) {
  const overflow = isX
    ? (scroller.overflowX !== undefined ? scroller.overflowX : scroller.overflow)
    : (scroller.overflowY !== undefined ? scroller.overflowY : scroller.overflow);
  if (overflow === 'visible' || overflow === 'clip') return 0;
  const explicit = isX ? scroller.maxScrollLeft : scroller.maxScrollTop;
  if (explicit !== undefined) {
    return Math.max(0, assertFiniteNumber(explicit, isX ? 'scroller.maxScrollLeft' : 'scroller.maxScrollTop'));
  }
  const clientSize = isX
    ? assertNonNegative(scroller.clientWidth, 'scroller.clientWidth')
    : assertNonNegative(scroller.clientHeight, 'scroller.clientHeight');
  const scrollSize = isX ? scroller.scrollWidth : scroller.scrollHeight;
  if (scrollSize !== undefined) {
    const size = assertFiniteNumber(scrollSize, isX ? 'scroller.scrollWidth' : 'scroller.scrollHeight');
    return Math.max(0, size - clientSize);
  }
  return 0;
}

// Options may also carry behavior ('auto'|'instant'|'smooth'), container, and
// scrollMarginBlock/scrollMarginInline ({start, end}) per axis. Pure and synchronous.
export function computeScrollIntoViewTarget(scroller, targetRect, options) {
  if (!scroller || typeof scroller !== 'object') {
    throw new TypeError('computeScrollIntoViewTarget: scroller must be an object');
  }
  const rect = readTargetRect(targetRect, 'computeScrollIntoViewTarget: targetRect');
  const normalized = normalizeScrollIntoViewOptions(options);
  const optsObject = options !== null && typeof options === 'object' ? options : {};
  const behavior = normalizeScrollIntoViewBehavior(optsObject.behavior);
  normalizeContainerOption(optsObject);
  const marginBlock = readScrollMargin(optsObject.scrollMarginBlock, 'scrollMarginBlock');
  const marginInline = readScrollMargin(optsObject.scrollMarginInline, 'scrollMarginInline');

  const maxScrollLeft = resolveMaxScroll(scroller, true);
  const maxScrollTop = resolveMaxScroll(scroller, false);

  const axisX = computeScrollIntoViewAxis({
    targetStart: rect.x,
    targetSize: rect.width,
    clientSize: scroller.clientWidth,
    currentScroll: scroller.scrollLeft,
    maxScroll: maxScrollLeft,
    alignment: normalized.inline,
    marginStart: marginInline.start,
    marginEnd: marginInline.end,
    label: 'scrollIntoView.inline',
  });
  const axisY = computeScrollIntoViewAxis({
    targetStart: rect.y,
    targetSize: rect.height,
    clientSize: scroller.clientHeight,
    currentScroll: scroller.scrollTop,
    maxScroll: maxScrollTop,
    alignment: normalized.block,
    marginStart: marginBlock.start,
    marginEnd: marginBlock.end,
    label: 'scrollIntoView.block',
  });

  return {
    scrollLeft: axisX.target,
    scrollTop: axisY.target,
    deltaX: axisX.delta,
    deltaY: axisY.delta,
    changed: axisX.changed || axisY.changed,
    block: normalized.block,
    inline: normalized.inline,
    behavior,
    axisX,
    axisY,
  };
}

// Coordinator instances delegate geometry and setScroll to their owned model; normalize chain
// entries the same way controller.mjs distributeScrollDelta does.
function unwrapScroller(scroller) {
  return scroller
    && scroller.model
    && typeof scroller.model.setScroll === 'function'
    && scroller.scrollLeft !== undefined
    && scroller.maxScrollLeft !== undefined
    ? scroller.model
    : scroller;
}

function readViewportOrigin(scroller, index) {
  const label = `scrollIntoView chain scroller[${index}]`;
  const vp = scroller.viewportRect;
  if (vp && typeof vp === 'object') {
    const x = vp.x !== undefined ? vp.x : (vp.left !== undefined ? vp.left : 0);
    const y = vp.y !== undefined ? vp.y : (vp.top !== undefined ? vp.top : 0);
    return {
      x: assertFiniteNumber(x, `${label}.viewportRect.x`),
      y: assertFiniteNumber(y, `${label}.viewportRect.y`),
    };
  }
  if (typeof scroller.getBoundingClientRect === 'function') {
    const r = scroller.getBoundingClientRect();
    if (r && typeof r === 'object') {
      const left = r.left !== undefined ? r.left : r.x;
      const top = r.top !== undefined ? r.top : r.y;
      const borderLeft = isFiniteNumber(scroller.clientLeft) ? scroller.clientLeft : 0;
      const borderTop = isFiniteNumber(scroller.clientTop) ? scroller.clientTop : 0;
      return {
        x: assertFiniteNumber(left, `${label}.rect.left`) + borderLeft,
        y: assertFiniteNumber(top, `${label}.rect.top`) + borderTop,
      };
    }
  }
  return { x: 0, y: 0 };
}

function normalizeScrollerList(scrollers) {
  if (!Array.isArray(scrollers) || scrollers.length === 0) {
    throw new TypeError('scrollIntoView chain: expected a non-empty array of scrollers');
  }
  const list = [];
  const seen = new Set();
  for (const item of scrollers) {
    const s = unwrapScroller(item);
    if (!s || typeof s !== 'object') {
      throw new TypeError('scrollIntoView chain: each scroller must be an object');
    }
    if (seen.has(s)) continue;
    seen.add(s);
    list.push(s);
  }
  return list;
}

function collectModelScrollChain(model, options) {
  const root = unwrapScroller(model);
  const container = normalizeContainerOption(options);
  if (container === 'nearest') return [root];
  const opts = options !== null && typeof options === 'object' ? options : {};
  if (opts.ancestors !== undefined) {
    if (!Array.isArray(opts.ancestors)) {
      throw new TypeError('options.ancestors must be an array of scrollers (innermost-first)');
    }
    return [root, ...opts.ancestors];
  }
  const chain = [root];
  const seen = new Set(chain);
  let current = root;
  while (current) {
    const rawParent = current.parentScroller !== undefined ? current.parentScroller : current.parentNode;
    if (!rawParent || typeof rawParent !== 'object') break;
    const next = unwrapScroller(rawParent);
    if (!next || typeof next !== 'object' || seen.has(next)) break;
    chain.push(next);
    seen.add(next);
    current = next;
    if (container !== 'all' && next === unwrapScroller(container)) break;
  }
  return chain;
}

// Pure, synchronous innermost -> outermost chain computation. Simulates each scroller's target
// offset without writing, shifting the target's screen box by -delta after each inner move so
// outer computations see positions adjusted for inner movement.
function computeChainPlan(list, targetRect, options) {
  const rect = readTargetRect(targetRect, 'scrollIntoView chain targetRect');
  const behavior = normalizeScrollIntoViewBehavior(
    options !== null && typeof options === 'object' ? options.behavior : undefined,
  );
  normalizeContainerOption(options);

  const firstOrigin = readViewportOrigin(list[0], 0);
  assertFiniteNumber(list[0].scrollLeft, 'scrollers[0].scrollLeft');
  assertFiniteNumber(list[0].scrollTop, 'scrollers[0].scrollTop');
  let screenBox = {
    x: firstOrigin.x + (rect.x - list[0].scrollLeft),
    y: firstOrigin.y + (rect.y - list[0].scrollTop),
    width: rect.width,
    height: rect.height,
  };

  const steps = [];
  for (let i = 0; i < list.length; i += 1) {
    const s = list[i];
    const clientWidth = assertNonNegative(s.clientWidth, `scrollers[${i}].clientWidth`);
    const clientHeight = assertNonNegative(s.clientHeight, `scrollers[${i}].clientHeight`);
    const curLeft = assertFiniteNumber(s.scrollLeft, `scrollers[${i}].scrollLeft`);
    const curTop = assertFiniteNumber(s.scrollTop, `scrollers[${i}].scrollTop`);
    const origin = i === 0 ? firstOrigin : readViewportOrigin(s, i);
    const maxScrollLeft = resolveMaxScroll(s, true);
    const maxScrollTop = resolveMaxScroll(s, false);

    const computed = computeScrollIntoViewTarget({
      clientWidth,
      clientHeight,
      scrollLeft: curLeft,
      scrollTop: curTop,
      maxScrollLeft,
      maxScrollTop,
    }, {
      x: screenBox.x - origin.x + curLeft,
      y: screenBox.y - origin.y + curTop,
      width: screenBox.width,
      height: screenBox.height,
    }, options);

    steps.push(Object.freeze({
      scroller: s,
      index: i,
      scrollLeft: computed.scrollLeft,
      scrollTop: computed.scrollTop,
      deltaX: computed.deltaX,
      deltaY: computed.deltaY,
      changed: computed.changed,
      block: computed.block,
      inline: computed.inline,
      behavior,
      axisX: Object.freeze({ ...computed.axisX }),
      axisY: Object.freeze({ ...computed.axisY }),
    }));

    const nextLeft = screenBox.x - computed.deltaX;
    const nextTop = screenBox.y - computed.deltaY;
    if (i < list.length - 1) {
      // Propagate to outer ancestors only the part still inside this scroller's viewport, so an
      // ancestor aligns a reachable portion of the target rather than overflow still clipped by
      // inner. Falls back to the unclipped box if intersection is degenerate (mirrors Blink).
      const vx0 = origin.x;
      const vy0 = origin.y;
      const ix0 = Math.max(nextLeft, vx0);
      const iy0 = Math.max(nextTop, vy0);
      const ix1 = Math.min(nextLeft + screenBox.width, vx0 + clientWidth);
      const iy1 = Math.min(nextTop + screenBox.height, vy0 + clientHeight);
      if (ix1 > ix0 && iy1 > iy0) {
        screenBox = { x: ix0, y: iy0, width: ix1 - ix0, height: iy1 - iy0 };
      } else {
        screenBox = { ...screenBox, x: nextLeft, y: nextTop };
      }
    }
  }

  return steps;
}

function summarizeChainSteps(steps) {
  const root = steps[0];
  const chainChanged = steps.some((step) => step.changed);
  return Object.freeze({
    scrollLeft: root.scrollLeft,
    scrollTop: root.scrollTop,
    deltaX: root.deltaX,
    deltaY: root.deltaY,
    changed: root.changed,
    chainChanged,
    block: root.block,
    inline: root.inline,
    behavior: root.behavior,
    axisX: root.axisX,
    axisY: root.axisY,
    steps: Object.freeze(steps.slice()),
    ancestors: Object.freeze(steps.slice(1)),
  });
}

function applyChainSteps(steps) {
  const pending = steps.filter((step) => step.changed);
  // Validate every write target up front so a non-scrollable entry never leaves a half-scrolled chain.
  for (const step of pending) {
    const s = step.scroller;
    const writable = typeof s.setScroll === 'function'
      || typeof s.scrollTo === 'function'
      || 'scrollLeft' in s
      || 'scrollTop' in s;
    if (!writable) {
      throw new TypeError(`scrollIntoView chain: scroller[${step.index}] does not support scroll writes`);
    }
  }
  for (const step of pending) {
    const s = step.scroller;
    if (typeof s.setScroll === 'function') {
      s.setScroll(step.scrollLeft, step.scrollTop);
    } else if (typeof s.scrollTo === 'function') {
      s.scrollTo(step.scrollLeft, step.scrollTop);
    } else {
      s.scrollLeft = step.scrollLeft;
      s.scrollTop = step.scrollTop;
    }
  }
}

// Pure chain computation over an explicit scroller list ordered innermost -> outermost. targetRect
// is in list[0]'s content-local coordinates. Never mutates any scroller.
export function computeScrollIntoViewChainForScrollers(scrollers, targetRect, options) {
  const list = normalizeScrollerList(scrollers);
  return summarizeChainSteps(computeChainPlan(list, targetRect, options));
}

// Apply an explicit innermost -> outermost scroller list synchronously.
export function scrollIntoViewChainForScrollers(scrollers, targetRect, options) {
  const list = normalizeScrollerList(scrollers);
  const steps = computeChainPlan(list, targetRect, options);
  applyChainSteps(steps);
  return summarizeChainSteps(steps);
}

// Pure ancestor-chain computation starting from model and walking its parentScroller links
// (unless options.container === 'nearest' or options.ancestors overrides the chain).
export function computeScrollIntoViewChain(model, targetRect, options) {
  if (!model || typeof model !== 'object') {
    throw new TypeError('computeScrollIntoViewChain: model must be an object');
  }
  const list = normalizeScrollerList(collectModelScrollChain(model, options));
  return summarizeChainSteps(computeChainPlan(list, targetRect, options));
}

export function scrollIntoViewChainForModel(model, targetRect, options) {
  if (!model || typeof model.setScroll !== 'function') {
    throw new TypeError('scrollIntoViewChainForModel: model must expose setScroll(left, top)');
  }
  return scrollIntoViewRectForModel(model, targetRect, options);
}

// ScrollModel.scrollIntoViewRect: targetRect in model's content-local coordinates
// ({x,y,width,height} or {localX,localY,width,height}). Computes the whole chain purely first
// (validating before any write), then applies inner scroller first, outer ancestors after.
// Top-level scrollLeft/scrollTop/deltaX/deltaY/changed describe `model` itself (unchanged from M902);
// `ancestors` holds per-ancestor steps and `chainChanged` is true if model or any ancestor moved.
export function scrollIntoViewRectForModel(model, targetRect, options) {
  if (!model || typeof model.setScroll !== 'function') {
    throw new TypeError('scrollIntoViewRect: model must expose setScroll(left, top)');
  }
  const list = normalizeScrollerList(collectModelScrollChain(model, options));
  const steps = computeChainPlan(list, targetRect, options);
  applyChainSteps(steps);
  return summarizeChainSteps(steps);
}

// ScrollModel.scrollChildIntoView: target is a registered child; its content-local box is
// localX/localY + width/height (sticky/fixed children use that flow box, not the stuck view
// box). Optional scrollMargin{Block,Inline} may ride on the options object.
export function scrollChildIntoViewForModel(model, childKey, options) {
  if (!model || typeof model.getChild !== 'function') {
    throw new TypeError('scrollChildIntoView: model must expose getChild(childKey)');
  }
  const child = model.getChild(childKey);
  if (!child) throw new Error(`scrollChildIntoView: unknown childKey ${String(childKey)}`);
  return scrollIntoViewRectForModel(model, {
    x: child.localX,
    y: child.localY,
    width: child.width,
    height: child.height,
  }, options);
}
