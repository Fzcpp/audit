/**
 * MatchMedia tracker for the virtual window: each query is evaluated with the
 * air-style matchesMedia implementation against the live viewport; resize()
 * re-evaluates all lists and dispatches `change` (and onchange) when matches
 * flips.
 */
import { matchesMedia } from '../air-style/resolver.mjs';
import { VEvent, addListener, removeListener, dispatchTo } from '../air-vnode/events.mjs';

export function createMediaTracker(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const getViewport = typeof opts.getViewport === 'function' ? opts.getViewport : () => ({ width: 0, height: 0 });
  const onHandlerError = typeof opts.onHandlerError === 'function' ? opts.onHandlerError : null;
  const lists = new Set();

  function createChangeEvent(mql) {
    if (typeof opts.createChangeEvent === 'function') return opts.createChangeEvent(mql);
    const event = new VEvent('change');
    event.matches = mql.matches;
    event.media = mql.media;
    return event;
  }

  function createQueryList(query) {
    const media = String(query == null ? '' : query);
    const mql = {
      media,
      matches: matchesMedia(media, getViewport()),
      onchange: null,
    };
    mql.addEventListener = (type, listener, listenerOptions) => addListener(mql, type, listener, listenerOptions);
    mql.removeEventListener = (type, listener, listenerOptions) => removeListener(mql, type, listener, listenerOptions);
    mql.addListener = (listener) => addListener(mql, 'change', listener);
    mql.removeListener = (listener) => removeListener(mql, 'change', listener);
    mql.dispatchEvent = (event) => dispatchTo(mql, event);
    lists.add(mql);
    return mql;
  }

  function update() {
    const viewport = getViewport();
    const changed = [];
    for (const mql of lists) {
      const next = matchesMedia(mql.media, viewport);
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
