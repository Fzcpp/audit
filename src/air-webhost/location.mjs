/**
 * Virtual location object backed by pure JS URL parsing (no host URL global).
 * `assign` / `replace` / `href` setter resolve relative references against the
 * current href and notify optional navigation hooks so the history stack stays
 * in sync with location navigation (`_applyHref` updates silently for history
 * traversal and pushState/replaceState).
 */
import { defaultBaseHref, parseUrl, resolveUrl } from './url.mjs';

const LOCATION_COMPONENTS = Object.freeze(['protocol', 'host', 'hostname', 'port', 'pathname', 'search', 'hash', 'origin']);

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
    const resolved = resolveUrl(String(input == null ? '' : input), current.href);
    const parsed = parseUrl(resolved);
    if (parsed) current = parsed;
    return current.href;
  }

  function navigate(input) {
    const previous = current.href;
    const next = applyUrl(input);
    return { next, previous };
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
    Object.defineProperty(loc, prop, {
      enumerable: true,
      configurable: true,
      get() { return current[prop]; },
    });
  }
  Object.defineProperty(loc, 'href', {
    enumerable: true,
    configurable: true,
    get() { return current.href; },
    set(value) { loc.assign(String(value == null ? '' : value)); },
  });
  return loc;
}
