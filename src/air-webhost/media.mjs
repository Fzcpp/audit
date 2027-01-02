/**
 * MatchMedia tracker for the virtual window: each query is evaluated against
 * the live viewport; `update()` re-evaluates all lists and dispatches
 * `change` (and `onchange`) when matches flips.
 *
 * Evaluation delegates to `evaluateMediaQuery` (viewport-env) instead of the
 * air-style `matchesMedia` subset: the media-feature vocabulary the host must
 * answer covers far more than width/height — `pointer` / `any-pointer`,
 * `hover` / `any-hover`, `aspect-ratio` (incl. min/max), `orientation`,
 * `prefers-reduced-motion`, `prefers-color-scheme`, `resolution`, media
 * types (`screen` / `print` / `all` / unknown), `not` / `only` modifiers and
 * non-px lengths (`em` …). The air-style matcher only understood
 * width/height plus `prefers-reduced-motion`, so every other feature
 * failed closed (`false` for both polarities — e.g. `(pointer: fine)` and
 * `(hover: hover)` were both false), which silently broke games that
 * feature-detect the pointer device at boot (crossy-road reads
 * `(pointer: coarse)` to pick its shadow resolution) or listen for
 * reduced-motion changes (fruit-ninja / crossy-road).
 *
 * The viewport handed to the evaluator carries more than width/height:
 * `getViewport()` / `options.viewport` may additionally carry `dpr`,
 * `pointer`, `pointerCoarse`, `anyPointer`, `hover`, `anyHover`,
 * `orientation`, `prefersReducedMotion` (or the `prefers-reduced-motion` /
 * `reducedMotion` spellings), `prefersColorScheme` (or `colorScheme` /
 * `prefers-color-scheme`), `colorGamut`, `rootPx` and a nested `viewport`
 * object — all duck-typed by the evaluator, which applies the same
 * defaults as `viewport-env` (pointer `fine`, hover `hover`,
 * `prefers-reduced-motion` `no-preference`, `prefers-color-scheme`
 * `light`, orientation derived from width/height). The host forwards its
 * live viewport fields verbatim, so pointer/hover/motion/scheme changes
 * supplied through `host.resize({ ... })` re-evaluate and fire `change`
 * exactly like size-driven flips.
 *
 * The MediaQueryList surface mirrors the DOM contract:
 *   - `matches` starts at the initial evaluation and only changes via
 *     `update()`;
 *   - change listeners run on `update()` flips in registration order,
 *     before `onchange` (which receives the same event object);
 *   - `dispatchEvent` returns `!event.defaultPrevented` like a DOM target
 *     and throws on a missing/empty event type;
 *   - `addListener` / `removeListener` are the legacy aliases of
 *     `add/removeEventListener('change', …)`;
 *   - failures fail closed (ADR-037/038): a throwing `getViewport`, a
 *     throwing query `String()` coercion, a throwing change listener (or
 *     `dispatchTo`) and a throwing `onchange` surface as a typed
 *     `MediaTrackerError` (`code` + `cause`) to the caller instead of
 *     synthesizing `matches: false`, dropping events or swallowing errors;
 *     non-matching or syntactically invalid query grammar still evaluates
 *     to `matches: false` per CSS Media Queries (L0 contract).
 */
import { evaluateMediaQuery } from '../viewport-env/env-state.mjs';
import { VEvent, addListener, removeListener, dispatchTo } from '../air-vnode/events.mjs';

class MediaTrackerError extends Error {
  constructor(message, code, cause) {
    super(message, { cause });
    this.name = 'MediaTrackerError';
    this.code = code;
  }
}

function mediaFailure(code, message, cause) {
  return new MediaTrackerError(message, code, cause);
}

export function createMediaTracker(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const getViewport = typeof opts.getViewport === 'function' ? opts.getViewport : () => ({ width: 0, height: 0 });
  const lists = new Set();

  function readViewport() {
    try {
      return getViewport();
    } catch (err) {
      throw mediaFailure('MEDIA_VIEWPORT_FAILED', 'matchMedia getViewport failed', err);
    }
  }

  function evaluateAgainst(media, viewport) {
    try {
      return Boolean(evaluateMediaQuery(media, viewport));
    } catch (err) {
      throw mediaFailure('MEDIA_QUERY_EVAL_FAILED', 'matchMedia media query evaluation failed', err);
    }
  }

  function evaluate(media) {
    return evaluateAgainst(media, readViewport());
  }

  function normalizeMediaQuery(query) {
    if (query == null) return '';
    try {
      return String(query);
    } catch (err) {
      throw mediaFailure('MEDIA_QUERY_COERCE_FAILED', 'matchMedia query String() coercion failed', err);
    }
  }

  function createChangeEvent(mql) {
    if (typeof opts.createChangeEvent === 'function') {
      try {
        return opts.createChangeEvent(mql);
      } catch (err) {
        throw mediaFailure('MEDIA_CHANGE_EVENT_FAILED', 'matchMedia createChangeEvent failed', err);
      }
    }
    const event = new VEvent('change');
    event.matches = mql.matches;
    event.media = mql.media;
    return event;
  }

  function deliverChange(mql, event) {
    try {
      dispatchTo(mql, event);
    } catch (err) {
      throw mediaFailure('MEDIA_DISPATCH_FAILED', 'MediaQueryList change listener dispatch failed', err);
    }
    if (typeof mql.onchange === 'function') {
      try {
        mql.onchange.call(mql, event);
      } catch (err) {
        throw mediaFailure('MEDIA_ONCHANGE_FAILED', 'MediaQueryList onchange failed', err);
      }
    }
  }

  function createQueryList(query) {
    const media = normalizeMediaQuery(query);
    const mql = {
      media,
      matches: evaluate(media),
      onchange: null,
    };
    mql.addEventListener = (type, listener, listenerOptions) => addListener(mql, type, listener, listenerOptions);
    mql.removeEventListener = (type, listener, listenerOptions) => removeListener(mql, type, listener, listenerOptions);
    mql.addListener = (listener) => addListener(mql, 'change', listener);
    mql.removeListener = (listener) => removeListener(mql, 'change', listener);
    mql.dispatchEvent = (event) => {
      if (!event || typeof event !== 'object' || typeof event.type !== 'string' || event.type === '') {
        throw new TypeError('dispatchEvent requires an event with a non-empty type');
      }
      if (event.type !== 'change') {
        try {
          return dispatchTo(mql, event);
        } catch (err) {
          throw mediaFailure('MEDIA_DISPATCH_FAILED', 'MediaQueryList event dispatch failed', err);
        }
      }
      deliverChange(mql, event);
      return !event.defaultPrevented;
    };
    lists.add(mql);
    return mql;
  }

  function update() {
    // One viewport fetch per update, shared by every tracked list. A throwing
    // viewport getter fails closed before any list state or event changes.
    const viewport = readViewport();
    const changed = [];
    for (const mql of lists) {
      const next = evaluateAgainst(mql.media, viewport);
      if (next !== mql.matches) {
        mql.matches = next;
        changed.push(mql);
      }
    }
    for (const mql of changed) {
      const event = createChangeEvent(mql);
      deliverChange(mql, event);
    }
    return changed;
  }

  function clear() {
    lists.clear();
  }

  return {
    matchMedia: createQueryList,
    update,
    clear,
    get trackedCount() { return lists.size; },
  };
}
