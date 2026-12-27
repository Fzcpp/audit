// Overscroll-behavior containment/chaining math (M902), kept free of ScrollModel imports so
// the model and coordinator can share it without a cycle. Duck-typed over any object exposing
// scrollLeft/scrollTop, maxScrollLeft/maxScrollTop, overscrollBehaviorX/overscrollBehaviorY,
// containerId, and setScroll(left, top) — ScrollModel instances and coordinators
// both qualify.
//
// Per-axis values (CSS Overscroll Behavior 1, MDN `overscroll-behavior`):
// - auto:    chain remaining delta to the parent scroller and show the overscroll affordance.
// - chain:   chain remaining delta, but suppress the overscroll affordance (no bounce).
// - contain: swallow the remaining delta (no chaining); the affordance may still show.
// - none:    swallow the remaining delta and suppress the affordance.
// A container already at (or with no room from) its boundary — including maxScroll === 0 from
// overflow:visible or content smaller than the viewport — applies zero locally, so an `auto`/
// `chain` container propagates the whole delta and a `contain`/`none` one swallows it whole.

export const OVERSCROLL_BEHAVIORS = Object.freeze(['auto', 'chain', 'contain', 'none']);

function isFiniteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value);
}

function assertFiniteNumber(value, label) {
  if (!isFiniteNumber(value)) {
    throw new TypeError(`${label}: expected finite number, got ${String(value)}`);
  }
  return value;
}

function normZero(value) {
  return value === 0 ? 0 : value;
}

export function normalizeOverscrollBehavior(value, label = 'overscrollBehavior') {
  if (value === undefined) return 'auto';
  if (!OVERSCROLL_BEHAVIORS.includes(value)) {
    throw new RangeError(
      `${label}: expected one of ${OVERSCROLL_BEHAVIORS.join('/')}, got ${String(value)}`,
    );
  }
  return value;
}

// Shorthand semantics: one keyword sets both axes, two keywords set x then y. `undefined`
// (absent property) yields the initial value on both axes.
export function parseOverscrollBehavior(value, label = 'overscrollBehavior') {
  if (value === undefined) return { x: 'auto', y: 'auto' };
  if (typeof value !== 'string') {
    throw new TypeError(`${label}: expected string, got ${typeof value}`);
  }
  const parts = value.trim().split(/\s+/).filter((part) => part.length > 0);
  if (parts.length < 1 || parts.length > 2) {
    throw new RangeError(`${label}: expected one or two of ${OVERSCROLL_BEHAVIORS.join('/')}, got ${String(value)}`);
  }
  for (const part of parts) normalizeOverscrollBehavior(part, label);
  if (parts.length === 1) return { x: parts[0], y: parts[0] };
  return { x: parts[0], y: parts[1] };
}

export function overscrollAllowsChain(mode) {
  return mode === 'auto' || mode === 'chain';
}

export function overscrollShowsBounce(mode) {
  return mode === 'auto' || mode === 'contain';
}

function clamp(value, lo, hi) {
  return Math.min(Math.max(value, lo), hi);
}

// One axis of one container: apply `delta` against [0, max], split the unconsumed remainder
// into the part propagated to the parent chain vs swallowed per the container's mode.
// `current` is clamped into [0, max] first: a stale offset above max (content shrank before
// clampToBounds ran) must not flip the remainder's sign — computing against the raw current
// would report applied=-100/remaining=+50 for delta=-50, propagating the wrong direction.
// Clamping the base also makes scrollTop=900/max=800 with delta=-50 a clean -50 (no bounce:
// the clamped-to-bounds move is ordinary scrolling, not overscroll at the boundary).
export function computeAxisOverscroll(current, maxScroll, delta, mode, label = 'delta') {
  assertFiniteNumber(current, 'currentScroll');
  assertFiniteNumber(maxScroll, 'maxScroll');
  assertFiniteNumber(delta, label);
  const normalizedMode = normalizeOverscrollBehavior(mode, label);
  const max = Math.max(0, maxScroll);
  const base = clamp(current, 0, max);
  const target = clamp(base + delta, 0, max);
  const applied = normZero(target - base);
  const remaining = normZero(delta - applied);
  const allowsChain = overscrollAllowsChain(normalizedMode);
  const bounce = remaining !== 0 && overscrollShowsBounce(normalizedMode);
  return {
    applied,
    remaining,
    propagated: allowsChain ? remaining : 0,
    swallowed: allowsChain ? 0 : remaining,
    bounce,
    allowsChain,
    target: normZero(target),
  };
}

function readModelScroll(model, index) {
  if (!model || typeof model.setScroll !== 'function') {
    throw new TypeError(`distributeScrollDelta: models[${index}] must expose setScroll(left, top)`);
  }
  const scrollLeft = assertFiniteNumber(model.scrollLeft, `models[${index}].scrollLeft`);
  const scrollTop = assertFiniteNumber(model.scrollTop, `models[${index}].scrollTop`);
  const maxScrollLeft = assertFiniteNumber(model.maxScrollLeft, `models[${index}].maxScrollLeft`);
  const maxScrollTop = assertFiniteNumber(model.maxScrollTop, `models[${index}].maxScrollTop`);
  const modeX = normalizeOverscrollBehavior(model.overscrollBehaviorX, `models[${index}].overscrollBehaviorX`);
  const modeY = normalizeOverscrollBehavior(model.overscrollBehaviorY, `models[${index}].overscrollBehaviorY`);
  return { scrollLeft, scrollTop, maxScrollLeft, maxScrollTop, modeX, modeY };
}

// Walk a scroll chain innermost-first applying (dx, dy): each container consumes what its
// bounds allow; the leftover propagates per-axis unless that container's overscroll mode is
// contain/none, in which case it is swallowed and the walk stops on that axis only. Returns
// the per-container trail plus whatever delta no container consumed.
//
// Atomicity + freshness (fix pass): every model's scroll state, bounds, and mode is read and
// validated BEFORE the first setScroll, so a malformed model later in the chain cannot leave
// earlier containers already scrolled. Each write then re-reads the model's actual offsets:
// setScroll may clamp tighter than maxScroll* advertised (e.g. overflow changed mid-walk), and
// the trail must report what actually applied, with the shortfall kept in the propagated
// remainder instead of vanishing. A throwing setScroll rolls back every earlier write in this
// call (best-effort: a rollback write that throws replaces the chain's original offsets).
export function distributeScrollDelta(models, dx, dy) {
  if (!Array.isArray(models)) {
    throw new TypeError('distributeScrollDelta: models must be an array');
  }
  assertFiniteNumber(dx, 'distributeScrollDelta.dx');
  assertFiniteNumber(dy, 'distributeScrollDelta.dy');
  // Pre-validate the whole chain up front (M120 atomic-validation discipline): readModelScroll
  // throws on a missing setScroll or non-finite scroll/bounds/mode before anything moves.
  const states = models.map((model, i) => readModelScroll(model, i));
  let remainingX = normZero(dx);
  let remainingY = normZero(dy);
  const trail = [];
  const written = []; // { model, left, top } pre-write offsets, for rollback on a throwing setScroll
  try {
    for (let i = 0; i < models.length; i += 1) {
      if (remainingX === 0 && remainingY === 0) break;
      const model = models[i];
      const state = states[i];
      const axisX = computeAxisOverscroll(state.scrollLeft, state.maxScrollLeft, remainingX, state.modeX, 'dx');
      const axisY = computeAxisOverscroll(state.scrollTop, state.maxScrollTop, remainingY, state.modeY, 'dy');
      const nextLeft = normZero(state.scrollLeft + axisX.applied);
      const nextTop = normZero(state.scrollTop + axisY.applied);
      let actualLeft = state.scrollLeft;
      let actualTop = state.scrollTop;
      if (axisX.applied !== 0 || axisY.applied !== 0) {
        written.push({ model, left: state.scrollLeft, top: state.scrollTop });
        model.setScroll(nextLeft, nextTop);
        // Re-read: report what actually landed. A tighter clamp means part of `applied` never
        // moved; that shortfall returns to the propagated remainder (same sign as the delta
        // remainder) rather than being reported consumed.
        actualLeft = assertFiniteNumber(model.scrollLeft, `models[${i}].scrollLeft`);
        actualTop = assertFiniteNumber(model.scrollTop, `models[${i}].scrollTop`);
        if (actualLeft !== nextLeft || actualTop !== nextTop) {
          const appliedX = normZero(actualLeft - clamp(state.scrollLeft, 0, Math.max(0, state.maxScrollLeft)));
          const appliedY = normZero(actualTop - clamp(state.scrollTop, 0, Math.max(0, state.maxScrollTop)));
          const restX = normZero(remainingX - appliedX);
          const restY = normZero(remainingY - appliedY);
          const allowsX = overscrollAllowsChain(state.modeX);
          const allowsY = overscrollAllowsChain(state.modeY);
          trail.push({
            model,
            containerId: model.containerId !== undefined ? model.containerId : null,
            deltaX: appliedX,
            deltaY: appliedY,
            remainingDeltaX: allowsX ? restX : 0,
            remainingDeltaY: allowsY ? restY : 0,
            swallowedDeltaX: allowsX ? 0 : restX,
            swallowedDeltaY: allowsY ? 0 : restY,
            bounceX: restX !== 0 && overscrollShowsBounce(state.modeX),
            bounceY: restY !== 0 && overscrollShowsBounce(state.modeY),
            scrollLeft: actualLeft,
            scrollTop: actualTop,
          });
          remainingX = allowsX ? restX : 0;
          remainingY = allowsY ? restY : 0;
          continue;
        }
      }
      trail.push({
        model,
        containerId: model.containerId !== undefined ? model.containerId : null,
        deltaX: axisX.applied,
        deltaY: axisY.applied,
        remainingDeltaX: axisX.propagated,
        remainingDeltaY: axisY.propagated,
        swallowedDeltaX: axisX.swallowed,
        swallowedDeltaY: axisY.swallowed,
        bounceX: axisX.bounce,
        bounceY: axisY.bounce,
        scrollLeft: actualLeft,
        scrollTop: actualTop,
      });
      remainingX = axisX.propagated;
      remainingY = axisY.propagated;
    }
  } catch (err) {
    // Roll back every container this call already moved (reverse order) before rethrowing, so a
    // mid-chain failure never leaves a half-applied chain. The throwing write itself is included:
    // a setScroll that moved then threw is restored too. Rollback failures attach to the error.
    for (let i = written.length - 1; i >= 0; i -= 1) {
      const { model, left, top } = written[i];
      try { model.setScroll(left, top); } catch (rollbackErr) {
        if (err && typeof err === 'object') {
          (err.rollbackErrors = err.rollbackErrors || []).push(rollbackErr);
        }
      }
    }
    throw err;
  }
  return {
    trail,
    remainingDeltaX: normZero(remainingX),
    remainingDeltaY: normZero(remainingY),
    exhausted: remainingX === 0 && remainingY === 0,
  };
}
