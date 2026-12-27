// scrollIntoView alignment computation (M902): pure per-axis math returning the target scroll
// offset for one scroller, plus helpers to apply it through ScrollModel/ScrollCoordinator.
// CSSOM View semantics (block axis = vertical, inline axis = horizontal, LTR):
// - start:  target start edge flush with the visible-area start.
// - center: target center flush with the visible-area center.
// - end:    target end edge flush with the visible-area end.
// - nearest: smallest scroll that makes the target fully visible; no move when already fully
//   visible. For a target larger than the visible area the CSSOM View algorithm keeps the
//   nearer visible edge as-is: if the start edge is outside above and the end edge is also
//   outside below, nothing moves; only the start edge outside (end inside) aligns start, and
//   only the end edge outside (start inside) aligns end. A fully off-window larger target
//   aligns its nearer edge (start edge below the window -> end alignment, and vice versa).
// Defaults mirror the platform method: block 'start', inline 'nearest', booleans true ->
// { block: 'start', inline: 'nearest' }, false -> { block: 'end', inline: 'nearest' }.
// scroll-margin expands the effective target box on every side (start margin before the start
// edge, end margin past the end edge). Targets come from registered children, whose localX/
// localY are content-local (unscrolled) coordinates.

export const SCROLL_INTO_VIEW_ALIGNMENTS = Object.freeze(['start', 'center', 'end', 'nearest']);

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
    // nearest — CSSOM View "determine the scroll-into-view position" (spec draft). An edge is
    // "outside" the scrolling box when it lies beyond either window edge. The spec's rules, with
    // strict size comparisons:
    //   both edges outside           -> do nothing
    //   A out & size < box           -> align B ... but ONLY in the spec's nesting can this fire
    //                                   when B is inside; a wholly-below smaller target has BOTH
    //                                   edges outside per the spec's "outside" definition, so
    //                                   the both-outside guard would freeze it. Browsers (and the
    //                                   minimal-scroll meaning of `nearest`) move it: align the
    //                                   nearer edge. The guard therefore excludes only the
    //                                   STRADDLING case (A above the window start AND B below
    //                                   the window end) — see below.
    // Edge inclusivity: an edge exactly on the window boundary counts as inside (closed
    // interval), matching the existing equal-size-flush behaviour. Equal size (effSize ===
    // clientSize) fires no strict rule: a partially-out equal-size target does not move.
    const viewStart = currentScroll;
    const viewEnd = currentScroll + clientSize;
    const effSize = effEnd - effStart;
    // Straddling: target covers the whole window. Doing nothing here is the CSSOM
    // both-outside rule for larger targets. A wholly-below/above target also has both edges
    // outside but is not straddling and must move to its nearer edge.
    const straddles = effStart < viewStart && effEnd > viewEnd;
    if (straddles) {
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
    } else {
      // Fully visible, exactly window-sized (strict rules do not fire), or larger with only
      // its end edge below (start inside — impossible without straddling, kept as no-op).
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

// Options may also carry scrollMarginBlock/scrollMarginInline ({start, end}) per axis.
export function computeScrollIntoViewTarget(scroller, targetRect, options) {
  if (!scroller || typeof scroller !== 'object') {
    throw new TypeError('computeScrollIntoViewTarget: scroller must be an object');
  }
  if (!targetRect || typeof targetRect !== 'object') {
    throw new TypeError('computeScrollIntoViewTarget: targetRect must be an object');
  }
  const normalized = normalizeScrollIntoViewOptions(options);
  const optsObject = options !== null && typeof options === 'object' ? options : {};
  const marginBlock = readScrollMargin(optsObject.scrollMarginBlock, 'scrollMarginBlock');
  const marginInline = readScrollMargin(optsObject.scrollMarginInline, 'scrollMarginInline');

  const targetX = targetRect.x !== undefined ? targetRect.x
    : (targetRect.localX !== undefined ? targetRect.localX : targetRect.left);
  const targetY = targetRect.y !== undefined ? targetRect.y
    : (targetRect.localY !== undefined ? targetRect.localY : targetRect.top);
  const targetW = targetRect.width !== undefined ? targetRect.width : targetRect.w;
  const targetH = targetRect.height !== undefined ? targetRect.height : targetRect.h;

  const axisX = computeScrollIntoViewAxis({
    targetStart: targetX,
    targetSize: targetW,
    clientSize: scroller.clientWidth,
    currentScroll: scroller.scrollLeft,
    maxScroll: scroller.maxScrollLeft,
    alignment: normalized.inline,
    marginStart: marginInline.start,
    marginEnd: marginInline.end,
    label: 'scrollIntoView.inline',
  });
  const axisY = computeScrollIntoViewAxis({
    targetStart: targetY,
    targetSize: targetH,
    clientSize: scroller.clientHeight,
    currentScroll: scroller.scrollTop,
    maxScroll: scroller.maxScrollTop,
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
    axisX,
    axisY,
  };
}

// ScrollModel.scrollIntoViewRect: targetRect in content-local coordinates ({x,y,width,height}
// or {localX,localY,width,height}). Returns the computed target plus the applied deltas.
export function scrollIntoViewRectForModel(model, targetRect, options) {
  if (!model || typeof model.setScroll !== 'function') {
    throw new TypeError('scrollIntoViewRect: model must expose setScroll(left, top)');
  }
  const computed = computeScrollIntoViewTarget(model, targetRect, options);
  if (computed.changed) {
    model.setScroll(computed.scrollLeft, computed.scrollTop);
  }
  return Object.freeze({
    scrollLeft: computed.scrollLeft,
    scrollTop: computed.scrollTop,
    deltaX: computed.deltaX,
    deltaY: computed.deltaY,
    changed: computed.changed,
    block: computed.block,
    inline: computed.inline,
    axisX: Object.freeze({ ...computed.axisX }),
    axisY: Object.freeze({ ...computed.axisY }),
  });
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
