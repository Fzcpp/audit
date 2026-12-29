/**
 * Virtual location object backed by pure JS URL parsing (no host URL global).
 * `assign` / `replace` / `href` setter resolve relative references against the
 * current href and notify optional navigation hooks so the history stack stays
 * in sync with location navigation (`_applyHref` updates silently for history
 * traversal and pushState/replaceState). The `hash` / `search` setters rewrite
 * only that component of the current document URL (like real Location setters:
 * an empty value clears the component, a lone `#` / `?` keeps an empty
 * component present in the href while the getter reads `''`); the `pathname`
 * setter root-normalizes dot segments like native (empty becomes `/` for
 * special or slash-rooted URLs, `''` for non-special authority URLs, and the
 * value is ignored for opaque-path URLs). A component assignment that does
 * not change the URL is a complete no-op (no hooks, no history entry), like
 * native setters; an effective one navigates through the same hooks, so the
 * history stack stays in sync and the host layer turns a fragment-only
 * change into an asynchronous `hashchange` event.
 */
import { defaultBaseHref, encodeUrlText, parseUrl, resolveUrl } from './url.mjs';

const LOCATION_COMPONENTS = Object.freeze(['protocol', 'host', 'hostname', 'port', 'pathname', 'search', 'hash', 'origin']);
const LOCATION_WRITABLE = Object.freeze(['pathname', 'search', 'hash']);

function isSingleDotSegment(seg) {
  return seg === '.' || /^%2e$/i.test(seg);
}

function isDoubleDotSegment(seg) {
  return seg === '..' || /^(?:\.|%2e)(?:\.|%2e)$/i.test(seg);
}

// Dot-segment normalization for a rooted pathname value, retaining empty
// segments (native pathname setter: '/a//../b' -> '/a/b', '//a' stays '//a').
function normalizeRootedPath(path) {
  const segments = path.split('/');
  const last = segments[segments.length - 1];
  const trailingSlash = path.endsWith('/') || isSingleDotSegment(last) || isDoubleDotSegment(last);
  const stack = [];
  for (let i = 1; i < segments.length; i += 1) {
    const segment = segments[i];
    if (isSingleDotSegment(segment)) continue;
    if (isDoubleDotSegment(segment)) {
      if (stack.length > 0) stack.pop();
      continue;
    }
    stack.push(segment);
  }
  let out = '/' + stack.join('/');
  if (trailingSlash && !out.endsWith('/')) out += '/';
  return out;
}

function authorityPartOf(current) {
  return current.href.startsWith(current.protocol + '//') ? '//' + current.host : '';
}

function searchPartOf(current) {
  return current.hasSearch ? (current.search || '?') : (current.search || '');
}

function hashPartOf(current) {
  return current.hasHash ? (current.hash || '#') : (current.hash || '');
}

function isSpecialScheme(scheme) {
  return scheme === 'http' || scheme === 'https' || scheme === 'ws' || scheme === 'wss' || scheme === 'ftp' || scheme === 'file';
}

function withComponent(current, prop, value) {
  const originPart = current.protocol + authorityPartOf(current);
  if (prop === 'hash') {
    const raw = String(value == null ? '' : value);
    if (raw === '') return originPart + current.pathname + searchPartOf(current);
    const fragment = raw.startsWith('#') ? raw.slice(1) : raw;
    return originPart + current.pathname + searchPartOf(current) + '#' + encodeUrlText(fragment, 'hash');
  }
  if (prop === 'search') {
    const raw = String(value == null ? '' : value);
    if (raw === '') return originPart + current.pathname + hashPartOf(current);
    const query = raw.startsWith('?') ? raw.slice(1) : raw;
    return originPart + current.pathname + '?' + encodeUrlText(query, 'query') + hashPartOf(current);
  }
  const hasAuthority = current.href.startsWith(current.protocol + '//');
  if (!hasAuthority && !(current.pathname || '').startsWith('/')) return current.href;
  let path = String(value == null ? '' : value);
  if (isSpecialScheme(current.scheme)) path = path.replace(/\\/g, '/');
  if (path === '') {
    const rooted = isSpecialScheme(current.scheme)
      || (!hasAuthority && (current.pathname || '').startsWith('/'));
    return originPart + (rooted ? '/' : '') + searchPartOf(current) + hashPartOf(current);
  }
  const rootedPath = path.startsWith('/') ? path : '/' + path;
  const nextPath = encodeUrlText(normalizeRootedPath(rootedPath), 'path');
  return originPart + nextPath + searchPartOf(current) + hashPartOf(current);
}

/**
 * @param {string} [baseUrl]
 * @param {{ onAssign?: (nextHref: string, previousHref: string) => void, onReplace?: (nextHref: string, previousHref: string) => void }} [options]
 * @returns {{href:string,protocol:string,host:string,hostname:string,port:string,pathname:string,search:string,hash:string,origin:string,assign:(url:string)=>void,replace:(url:string)=>void,reload:()=>void,toString:()=>string}}
 */
export function createLocation(baseUrl, options) {
  const opts = options && typeof options === 'object' ? options : {};
  const onAssign = typeof opts.onAssign === 'function' ? opts.onAssign : null;
  const onReplace = typeof opts.onReplace === 'function' ? opts.onReplace : null;
  const raw = baseUrl === undefined || baseUrl === null ? '' : String(baseUrl);
  let current = parseUrl(raw) || parseUrl(resolveUrl(raw, defaultBaseHref())) || parseUrl(defaultBaseHref());

  function applyUrl(input) {
    const text = String(input == null ? '' : input);
    // Absolute authority-form input parses identically with or without a
    // base (resolveUrl returns parseUrl(input).href for those), so skip
    // the resolve round-trip. Scheme-relative forms ('http:foo' against
    // an http base) keep the full resolve path.
    if (/^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(text)) {
      const direct = parseUrl(text);
      if (direct) {
        current = direct;
        return current.href;
      }
    }
    const resolved = resolveUrl(text, current.href);
    const parsed = parseUrl(resolved);
    if (parsed) current = parsed;
    return current.href;
  }

  function navigate(input) {
    const previous = current.href;
    const next = applyUrl(input);
    return { next, previous };
  }

  function componentNavigate(prop, value) {
    // A setter that leaves the URL unchanged (same fragment/search/path, or
    // an ignored opaque-path pathname write) is a no-op in native browsers:
    // no navigation hooks fire, so no spurious history entry or hashchange.
    const target = withComponent(current, prop, value);
    // `target` is assembled from the current parts, so it is absolute
    // whenever it parses at all; only an unparseable target needs the
    // full resolve fallback (which preserves the legacy behavior).
    const parsed = parseUrl(target) || parseUrl(resolveUrl(target, current.href));
    const next = parsed ? parsed.href : target;
    if (next === current.href) return;
    const previous = current.href;
    if (parsed) current = parsed;
    if (onAssign) onAssign(next, previous);
  }

  const loc = {
    assign(url) {
      const { next, previous } = navigate(url);
      if (onAssign) onAssign(next, previous);
    },
    replace(url) {
      const { next, previous } = navigate(url);
      if (onReplace) onReplace(next, previous);
    },
    reload() {},
    toString() { return current.href; },
    valueOf() { return current.href; },
  };
  Object.defineProperty(loc, '_applyHref', {
    enumerable: false,
    configurable: true,
    value(input) { return applyUrl(input); },
  });
  for (const prop of LOCATION_COMPONENTS) {
    const descriptor = {
      enumerable: true,
      configurable: true,
      get() {
        // Native getters read '' for a bare trailing '?' / '#' even though
        // the href retains the separator.
        if (prop === 'search' && current.search === '?') return '';
        if (prop === 'hash' && current.hash === '#') return '';
        return current[prop];
      },
    };
    if (LOCATION_WRITABLE.includes(prop)) {
      descriptor.set = (value) => { componentNavigate(prop, value); };
    }
    Object.defineProperty(loc, prop, descriptor);
  }
  Object.defineProperty(loc, 'href', {
    enumerable: true,
    configurable: true,
    get() { return current.href; },
    set(value) { loc.assign(String(value == null ? '' : value)); },
  });
  return loc;
}
