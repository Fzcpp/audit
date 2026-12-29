/**
 * Virtual history stack with pushState / replaceState / back / forward / go.
 * State/URL updates and traversal update the virtual location silently and
 * external location.assign/replace navigation records new/replaced entries via
 * the internal _recordPush/_recordReplace hooks, keeping the stack consistent.
 * Traversal dispatches `popstate` on the window via the injected
 * `dispatchPopState(state, previousUrl, nextUrl)` callback, where
 * `previousUrl` is the URL of the entry being left (captured before the index
 * moves), so the host can attribute a fragment-only traversal to the correct
 * oldURL instead of relying on any separately tracked href — silent
 * pushState/replaceState moves never disturb that attribution. pushState /
 * replaceState throw a SecurityError synchronously when the resolved URL is
 * cross-origin (or has a different origin) relative to the current entry URL,
 * leaving the stack and location untouched, like real History methods. The
 * origin is checked against the current entry URL (not a same-URL href that
 * an external navigation may have moved away from the entry stack).
 * pushState/replaceState never dispatch `popstate` or `hashchange`.
 */
import { parseUrl, resolveUrl } from './url.mjs';

function originOf(href) {
  const parsed = parseUrl(String(href == null ? '' : href));
  return parsed ? parsed.origin : 'null';
}

function normalizeState(state) {
  return state === undefined ? null : state;
}

/**
 * @param {{ location: object, dispatchPopState: (state: any, previousUrl?: string, nextUrl?: string) => void }} options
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

  function resolvePushUrl(url) {
    // Resolve against the current entry URL, which is also the origin the
    // spec compares against: an external location.assign already moved
    // loc.href (and recorded its entry), so both agree in normal flow, but
    // pinning the entry keeps a diverged same-URL href from weakening the
    // cross-origin guard.
    const baseHref = entries.length > 0 ? entries[index].url : loc.href;
    const entryUrl = resolveUrl(String(url), baseHref);
    // One parse each for the two origins (originOf re-parsed both).
    const nextParsed = parseUrl(entryUrl);
    const nextOrigin = nextParsed ? nextParsed.origin : 'null';
    const baseParsed = parseUrl(baseHref);
    const currentOrigin = baseParsed ? baseParsed.origin : 'null';
    if (nextOrigin !== currentOrigin) {
      const err = new Error(`Cannot access a cross-origin state object from location '${currentOrigin}' for '${entryUrl}'`);
      err.name = 'SecurityError';
      err.code = 18;
      throw err;
    }
    return entryUrl;
  }

  function pushState(state, _title, url) {
    let entryUrl = loc.href;
    if (url !== undefined && url !== null) {
      entryUrl = resolvePushUrl(url);
      applyLocation(entryUrl);
    }
    entries.length = index + 1;
    entries.push({ url: entryUrl, state: normalizeState(state) });
    index = entries.length - 1;
  }

  function replaceState(state, _title, url) {
    let entryUrl = entries[index].url;
    if (url !== undefined && url !== null) {
      entryUrl = resolvePushUrl(url);
      applyLocation(entryUrl);
    }
    entries[index] = { url: entryUrl, state: normalizeState(state) };
  }

  function go(delta) {
    const n = Number(delta);
    if (!Number.isFinite(n) || n === 0) return;
    const target = index + Math.trunc(n);
    if (target < 0 || target >= entries.length || target === index) return;
    const previousUrl = entries[index].url;
    index = target;
    applyLocation(entries[index].url);
    dispatchPopState(entries[index].state, previousUrl, entries[index].url);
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
