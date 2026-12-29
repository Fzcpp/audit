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
 *   - listener errors are not isolated by the tracker: `dispatchTo`
 *     routes them to the document error handler (a null handler swallows),
 *     and a throwing `onchange` is routed to `onHandlerError` when
 *     supplied, otherwise swallowed — a game bug never kills the host
 *     resize caller either way.
 */
import { evaluateMediaQuery } from '../viewport-env/env-state.mjs';
import { VEvent, addListener, removeListener, dispatchTo } from '../air-vnode/events.mjs';

export function createMediaTracker(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const getViewport = typeof opts.getViewport === 'function' ? opts.getViewport : () => ({ width: 0, height: 0 });
  const onHandlerError = typeof opts.onHandlerError === 'function' ? opts.onHandlerError : null;
  const lists = new Set();

  function evaluate(media) {
    let viewport;
    try {
      viewport = getViewport();
    } catch {
      return false;
    }
    try {
      return Boolean(evaluateMediaQuery(media, viewport));
    } catch {
      return false;
    }
  }

  function normalizeMediaQuery(query) {
    if (query == null) return '';
    try {
      return String(query);
    } catch {
      return '';
    }
  }

  function createChangeEvent(mql) {
    if (typeof opts.createChangeEvent === 'function') return opts.createChangeEvent(mql);
    const event = new VEvent('change');
    event.matches = mql.matches;
    event.media = mql.media;
    return event;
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
      const result = dispatchTo(mql, event);
      if (event.type === 'change' && typeof mql.onchange === 'function') {
        try {
          mql.onchange.call(mql, event);
        } catch (err) {
          if (onHandlerError) {
            try { onHandlerError(err, mql); } catch { /* ignore */ }
          }
        }
      }
      return result;
    };
    lists.add(mql);
    return mql;
  }

  function update() {
    // One viewport fetch per update: evaluate() reads getViewport() itself,
    // so the common no-flip resize (host.resize with unchanged media state)
    // evaluated every tracked list against a fresh copy. Fetch once here
    // and evaluate every list against that snapshot; a throwing getter
    // fails closed to `false` exactly as evaluate() did per list.
    let viewport = null;
    let viewportFailed = false;
    try {
      viewport = getViewport();
    } catch {
      viewportFailed = true;
    }
    const changed = [];
    for (const mql of lists) {
      let next = false;
      if (!viewportFailed) {
        try {
          next = Boolean(evaluateMediaQuery(mql.media, viewport));
        } catch {
          next = false;
        }
      }
      if (next !== mql.matches) {
        mql.matches = next;
        changed.push(mql);
      }
    }
    for (const mql of changed) {
      const event = createChangeEvent(mql);
      dispatchTo(mql, event);
      if (typeof mql.onchange === 'function') {
        try {
          mql.onchange.call(mql, event);
        } catch (err) {
          if (onHandlerError) {
            try { onHandlerError(err, mql); } catch { /* ignore */ }
          }
        }
      }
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
