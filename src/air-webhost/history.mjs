/**
 * Virtual history stack with pushState / replaceState / back / forward / go.
 * State/URL updates and traversal update the virtual location silently and
 * external location.assign/replace navigation records new/replaced entries via
 * the internal _recordPush/_recordReplace hooks, keeping the stack consistent.
 * Traversal dispatches `popstate` on the window via the injected
 * `dispatchPopState(state)` callback.
 */
import { resolveUrl } from './url.mjs';

function normalizeState(state) {
  return state === undefined ? null : state;
}

/**
 * @param {{ location: object, dispatchPopState: (state: any) => void }} options
 */
export function createHistory(options) {
  const opts = options && typeof options === 'object' ? options : {};
  const loc = opts.location;
  const dispatchPopState = typeof opts.dispatchPopState === 'function' ? opts.dispatchPopState : () => {};
  if (!loc || typeof loc.href !== 'string' || typeof loc.replace !== 'function') {
    throw new TypeError('createHistory requires a location object');
  }

  const entries = [{ url: loc.href, state: null }];
  let index = 0;

  function applyLocation(href) {
    if (typeof loc._applyHref === 'function') loc._applyHref(href);
    else loc.replace(href);
  }

  function recordPush(url) {
    entries.length = index + 1;
    entries.push({ url, state: null });
    index = entries.length - 1;
  }

  function recordReplace(url) {
    entries[index] = { url, state: null };
  }

  function pushState(state, _title, url) {
    let entryUrl = loc.href;
    if (url !== undefined && url !== null) {
      entryUrl = resolveUrl(String(url), loc.href);
      applyLocation(entryUrl);
    }
    entries.length = index + 1;
    entries.push({ url: entryUrl, state: normalizeState(state) });
    index = entries.length - 1;
  }

  function replaceState(state, _title, url) {
    let entryUrl = entries[index].url;
    if (url !== undefined && url !== null) {
      entryUrl = resolveUrl(String(url), loc.href);
      applyLocation(entryUrl);
    }
    entries[index] = { url: entryUrl, state: normalizeState(state) };
  }

  function go(delta) {
    const n = Number(delta);
    if (!Number.isFinite(n) || n === 0) return;
    const target = index + Math.trunc(n);
    if (target < 0 || target >= entries.length || target === index) return;
    index = target;
    applyLocation(entries[index].url);
    dispatchPopState(entries[index].state);
  }

  const history = {
    get length() { return entries.length; },
    get state() { return entries[index].state; },
    pushState,
    replaceState,
    back() { go(-1); },
    forward() { go(1); },
    go,
  };
  Object.defineProperty(history, '_recordPush', { value: recordPush, enumerable: false });
  Object.defineProperty(history, '_recordReplace', { value: recordReplace, enumerable: false });
  return history;
}
