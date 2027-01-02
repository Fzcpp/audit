/**
 * Pure JS URL parsing, relative resolution, URL/URLSearchParams classes and
 * the per-window blob object-URL registry for the virtual window. Uses only
 * ECMAScript string/regex operations (no host URL constructor or DOM
 * globals); any injectable platform hooks arrive through factory options.
 */

export function defaultBaseHref() {
  return 'http' + '://' + 'localhost/';
}

class URLHostError extends TypeError {
  constructor(code, message, options) {
    super(message, options);
    this.name = 'URLHostError';
    this.code = code;
  }
}

const SPECIAL_DEFAULT_PORTS = Object.freeze({
  http: '80',
  https: '443',
  ws: '80',
  wss: '443',
  ftp: '21',
});

function isSpecialScheme(scheme) {
  return scheme === 'http' || scheme === 'https' || scheme === 'ws' || scheme === 'wss' || scheme === 'ftp' || scheme === 'file';
}

function isUrlSchemeText(scheme) {
  return /^[A-Za-z][A-Za-z0-9+.-]*$/.test(scheme);
}

// Bracketed hostnames must hold a colon-bearing IPv6-ish literal; empty
// brackets and IPvFuture forms are invalid hosts (native rejects both).
function bracketHostnameValid(hostname) {
  if (!hostname.startsWith('[') || !hostname.endsWith(']')) return false;
  const inner = hostname.slice(1, -1);
  return inner.includes(':') && /^[0-9A-Fa-f:.%]+$/.test(inner);
}

function hasForbiddenHostChar(hostname) {
  return /[\u0000-\u0020\u007f#\/:;<>?@\[\\\]^|]/.test(hostname);
}

// Hostname normalization for one parsed authority: special-scheme hosts are
// lower-cased (native IDNA maps non-ASCII labels onto xn-- forms; the
// virtual host never needs DNS — non-ASCII labels stay verbatim). Returns
// null when the host portion must hard-fail parsing (port overflow or
// malformed port, which native rejects as an invalid URL).
function normalizeHostPart(hostPart, scheme) {
  const special = isSpecialScheme(scheme);
  let username = '';
  let password = null;
  let rest = hostPart;
  const at = rest.lastIndexOf('@');
  if (at >= 0) {
    const userinfo = rest.slice(0, at);
    rest = rest.slice(at + 1);
    const colon = userinfo.indexOf(':');
    if (colon >= 0) {
      username = encodeUserinfoPart(userinfo.slice(0, colon));
      password = encodeUserinfoPart(userinfo.slice(colon + 1));
    } else {
      username = encodeUserinfoPart(userinfo);
    }
  }
  let hostname = rest;
  let port = '';
  if (rest.startsWith('[')) {
    const close = rest.indexOf(']');
    if (close < 0) return null;
    hostname = rest.slice(0, close + 1);
    if (!bracketHostnameValid(hostname)) return null;
    const tail = rest.slice(close + 1);
    if (tail !== '') {
      if (!tail.startsWith(':')) return null;
      port = tail.slice(1);
    }
  } else {
    const colon = rest.lastIndexOf(':');
    if (colon >= 0) {
      hostname = rest.slice(0, colon);
      port = rest.slice(colon + 1);
    }
  }
  if (port !== '') {
    if (!/^\d+$/.test(port)) return null;
    const numericPort = Number(port);
    if (numericPort > 65535) return null;
    if (scheme === 'file') return null;
    port = String(numericPort);
    const defaultPort = SPECIAL_DEFAULT_PORTS[scheme];
    if (defaultPort !== undefined && numericPort === Number(defaultPort)) port = '';
  }
  if (!hostname.startsWith('[') && hasForbiddenHostChar(hostname)) return null;
  // Special-scheme hosts (file included) are ASCII case-insensitive and
  // serialize lower-cased; non-special hosts stay verbatim.
  if (special) hostname = hostname.toLowerCase();
  return { username, password, hostname, port };
}

function splitAuthority(authority, scheme) {
  const normalized = normalizeHostPart(authority, scheme);
  if (normalized === null) return null;
  const { username, password, hostname, port } = normalized;
  let userinfo = '';
  if (username !== '' || password !== null) {
    userinfo = username + (password !== null ? ':' + password : '') + '@';
  }
  return {
    host: hostname + (port ? ':' + port : ''),
    hostname,
    port,
    username,
    password: password === null ? '' : password,
    userinfo,
  };
}

function hexByte(byte) {
  return '%' + (byte < 16 ? '0' : '') + byte.toString(16).toUpperCase();
}

// Byte-sequence percent-encoding without the intermediate code-point array:
// each branch wires the UTF-8 bytes straight through hexByte.
function utf8PercentEncode(cp) {
  if (cp <= 0x7f) return hexByte(cp);
  if (cp <= 0x7ff) {
    return hexByte(0xc0 | (cp >> 6)) + hexByte(0x80 | (cp & 0x3f));
  }
  if (cp <= 0xffff) {
    return hexByte(0xe0 | (cp >> 12)) + hexByte(0x80 | ((cp >> 6) & 0x3f)) + hexByte(0x80 | (cp & 0x3f));
  }
  return hexByte(0xf0 | (cp >> 18)) + hexByte(0x80 | ((cp >> 12) & 0x3f))
    + hexByte(0x80 | ((cp >> 6) & 0x3f)) + hexByte(0x80 | (cp & 0x3f));
}

function isSurrogatePairAt(s, i) {
  const code = s.charCodeAt(i);
  if (code >= 0xd800 && code <= 0xdbff && i + 1 < s.length) {
    const low = s.charCodeAt(i + 1);
    if (low >= 0xdc00 && low <= 0xdfff) return 0x10000 + ((code - 0xd800) << 10) + (low - 0xdc00);
  }
  return null;
}

export function encodeUrlText(text, mode) {
  // WebIDL DOMString conversion of Symbol arguments throws a TypeError;
  // mirror that here so every setter sharing this path matches native.
  if (typeof text === 'symbol') {
    throw new TypeError('Cannot convert a Symbol value to a string');
  }
  let out = '';
  const s = String(text == null ? '' : text);
  for (let i = 0; i < s.length; i += 1) {
    const ch = s[i];
    const code = s.charCodeAt(i);
    if (ch === '%') {
      // Stray '%' (not part of a %XX triplet) survives serialization
      // verbatim, exactly like valid triplets do.
      out += ch;
      continue;
    }
    if (code >= 0x20 && code <= 0x7e) {
      let encode = false;
      if (mode === 'path') {
        // WHATWG path percent-encode set (special and non-special alike)
        // does not force-encode '\': special-scheme backslashes turn into
        // '/' separators before this runs, non-special ones stay literal.
        encode = ch === ' ' || ch === '"' || ch === '<' || ch === '>' || ch === '`'
          || ch === '{' || ch === '}' || ch === '?' || ch === '#' || ch === '^';
      } else if (mode === 'query' || mode === 'special-query') {
        // Native query serialization keeps '\' verbatim; special schemes
        // additionally percent-encode apostrophes (special-query set).
        encode = ch === ' ' || ch === '"' || ch === '<' || ch === '>' || ch === '#'
          || (mode === 'special-query' && ch === "'");
      } else if (mode === 'opaque') {
        // The opaque path percent-encode set is the C0 control set only:
        // spaces and quotes stay literal in data, blob and non-special
        // opaque paths.
        encode = false;
      } else {
        // Fragment percent-encode set: backslashes stay literal here too.
        encode = ch === ' ' || ch === '"' || ch === '<' || ch === '>' || ch === '`';
      }
      out += encode ? hexByte(code) : ch;
      continue;
    }
    if (code < 0x20 || code === 0x7f) {
      out += hexByte(code);
      continue;
    }
    let cp = code;
    if (code >= 0xd800 && code <= 0xdbff && i + 1 < s.length) {
      const pair = isSurrogatePairAt(s, i);
      if (pair !== null) {
        cp = pair;
        i += 1;
      } else {
        cp = 0xfffd;
      }
    } else if (code >= 0xd800 && code <= 0xdfff) {
      cp = 0xfffd;
    }
    out += utf8PercentEncode(cp);
  }
  return out;
}

function encodeUserinfoPart(text) {
  if (typeof text === 'symbol') {
    throw new TypeError('Cannot convert a Symbol value to a string');
  }
  // WHATWG userinfo percent-encode set: everything outside the URL code
  // points plus `/ : ; = @ [ \ ] ^ |` (for passwords `/ : ; = @ [ \ ] ^ |`).
  const s = String(text == null ? '' : text);
  let out = '';
  for (let i = 0; i < s.length; i += 1) {
    const ch = s[i];
    const code = s.charCodeAt(i);
    if (ch === '%') {
      // Stray '%' (not part of a %XX triplet) survives serialization
      // verbatim, exactly like valid triplets do.
      out += ch;
      continue;
    }
    if (code >= 0x20 && code <= 0x7e) {
      const encode = ch === '/' || ch === ':' || ch === ';' || ch === '='
        || ch === '@' || ch === '[' || ch === ']' || ch === '^' || ch === '|' || ch === '\\'
        || ch === '?' || ch === '#'
        || ch === ' ' || ch === '"' || ch === '<' || ch === '>' || ch === '`';
      out += encode ? hexByte(code) : ch;
      continue;
    }
    if (code < 0x20 || code === 0x7f) {
      out += hexByte(code);
      continue;
    }
    let cp = code;
    if (code >= 0xd800 && code <= 0xdbff) {
      const pair = isSurrogatePairAt(s, i);
      if (pair !== null) {
        cp = pair;
        i += 1;
      } else {
        cp = 0xfffd;
      }
    } else if (code >= 0xd800 && code <= 0xdfff) {
      cp = 0xfffd;
    }
    out += utf8PercentEncode(cp);
  }
  return out;
}

// Scheme scan without RegExp: returns the index just past the ':' that ends
// a leading scheme, or -1 when the text has no such prefix. Keeps the parse
// hot path free of the anchored RegExp match array.
function schemePrefixEnd(s) {
  const len = s.length;
  if (len === 0) return -1;
  const c0 = s.charCodeAt(0);
  if (!((c0 >= 65 && c0 <= 90) || (c0 >= 97 && c0 <= 122))) return -1;
  for (let i = 1; i < len; i += 1) {
    const c = s.charCodeAt(i);
    if (c === 58) return i + 1;
    const isAlpha = (c >= 65 && c <= 90) || (c >= 97 && c <= 122);
    if (!isAlpha && !(c >= 48 && c <= 57) && c !== 43 && c !== 45 && c !== 46) return -1;
  }
  return -1;
}

function indexOfQueryOrHash(s) {
  for (let i = 0; i < s.length; i += 1) {
    const c = s.charCodeAt(i);
    if (c === 63 || c === 35) return i;
  }
  return -1;
}

function indexOfPathDelimiter(s) {
  for (let i = 0; i < s.length; i += 1) {
    const c = s.charCodeAt(i);
    if (c === 47 || c === 63 || c === 35) return i;
  }
  return -1;
}

function backslashesToSlashes(s) {
  return s.indexOf('\\') < 0 ? s : s.replace(/\\/g, '/');
}

// Strip C0 controls and space from both ends, then remove every ASCII tab /
// LF / CR anywhere (WHATWG basic URL parser preprocessing). Clean input
// returns itself without regex or a rebuilt string.
function preprocessUrlText(input) {
  let s = String(input == null ? '' : input);
  const n = s.length;
  let start = 0;
  while (start < n && s.charCodeAt(start) <= 0x20) start += 1;
  let end = n;
  while (end > start && s.charCodeAt(end - 1) <= 0x20) end -= 1;
  if (start !== 0 || end !== n) s = s.slice(start, end);
  const m = s.length;
  let i = 0;
  while (i < m) {
    const c = s.charCodeAt(i);
    if (c === 0x09 || c === 0x0a || c === 0x0d) break;
    i += 1;
  }
  if (i === m) return s;
  let out = s.slice(0, i);
  for (; i < m; i += 1) {
    const c = s.charCodeAt(i);
    if (c !== 0x09 && c !== 0x0a && c !== 0x0d) out += s[i];
  }
  return out;
}

// Dot-segment tests without RegExp: a segment is a single dot iff it is
// '.' or '%2e' (case-insensitive); a double dot iff it is '..' or any
// two-char combination of '.' / '%2e'. Plain string compares keep these
// allocation-free on the per-segment path of normalizePath.
function isSingleDotSegment(seg) {
  if (seg === '.') return true;
  if (seg.length !== 3 || seg.charCodeAt(0) !== 37) return false; // '%'
  const c1 = seg.charCodeAt(1);
  const c2 = seg.charCodeAt(2);
  return (c1 === 50 || c1 === 69 || c1 === 101) && (c2 === 69 || c2 === 101); // '2'/'E'/'e'
}

function isPercent2eAt(seg, off) {
  if (seg.charCodeAt(off) !== 37) return false; // '%'
  const c1 = seg.charCodeAt(off + 1);
  const c2 = seg.charCodeAt(off + 2);
  return (c1 === 50 || c1 === 69 || c1 === 101) && (c2 === 69 || c2 === 101);
}

function isDoubleDotSegment(seg) {
  if (seg === '..') return true;
  // Two halves, each '.' (1 char) or '%2e' (3 chars): total length 2, 4 or 6.
  const len = seg.length;
  if (len === 4) {
    // '.%2e' or '%2e.'
    if (seg.charCodeAt(0) === 46) return isPercent2eAt(seg, 1); // '.'
    if (seg.charCodeAt(3) === 46) return isPercent2eAt(seg, 0); // '.'
    return false;
  }
  if (len !== 6) return false;
  return isPercent2eAt(seg, 0) && isPercent2eAt(seg, 3);
}

// WHATWG path normalization. Rooted paths retain empty segments ('//'
// stays). The one WHATWG exception (single-dot handling): a '..' segment
// pops the previous segment even when that segment is empty, so
// '/a//../b' -> '/a/b' while '/a//b' stays '/a//b'. Segments are scanned
// in place (indexOf + slice) instead of materializing split()'s array.
function normalizePath(raw, rooted) {
  const input = String(raw == null ? '/' : raw);
  const len = input.length;
  const lastSegment = input.slice(input.lastIndexOf('/') + 1);
  const trailingDot = isSingleDotSegment(lastSegment) || isDoubleDotSegment(lastSegment);
  const stack = [];
  if (rooted) stack.push('');
  let pos = 0;
  if (rooted) {
    const firstSlash = input.indexOf('/');
    pos = firstSlash < 0 ? -1 : firstSlash + 1;
  }
  while (pos >= 0) {
    const slash = input.indexOf('/', pos);
    const end = slash < 0 ? len : slash;
    const segment = input.slice(pos, end);
    if (isSingleDotSegment(segment)) {
      // dropped
    } else if (isDoubleDotSegment(segment)) {
      if (stack.length > (rooted ? 1 : 0)) stack.pop();
    } else {
      stack.push(segment);
    }
    if (slash < 0) break;
    pos = slash + 1;
  }
  // A trailing '.'/'..' leaves an empty final segment per WHATWG, so
  // '/a//b/..' serializes as '/a//' rather than '/a/'.
  if (trailingDot) stack.push('');
  let out = stack.length === 0 ? '' : stack.join('/');
  if (rooted && out === '') out = '/';
  return out;
}

/**
 * Parse an absolute URL string into location components.
 * Returns null for relative input, strings without a scheme, opaque-path
 * mismatches (special schemes require a host), and invalid hosts/ports.
 * Path dot-segments are normalized (empty segments retained) except for
 * opaque paths, which stay verbatim.
 * @param {string} input
 * @returns {null|{href:string,protocol:string,host:string,hostname:string,port:string,username:string,password:string,pathname:string,search:string,hash:string,origin:string,scheme:string,hasSearch:boolean,hasHash:boolean,isOpaquePath:boolean}}
 */
export function parseUrl(input) {
  const s = preprocessUrlText(input);
  const schemeEnd = schemePrefixEnd(s);
  if (schemeEnd < 0) return null;
  const scheme = s.slice(0, schemeEnd - 1).toLowerCase();
  const protocol = scheme + ':';
  const special = isSpecialScheme(scheme);
  let rest = s.slice(schemeEnd);
  // Special schemes collapse every leading slash run (with optional
  // backslashes) onto exactly '//host'; a missing host is a hard failure
  // (except file:, whose host may be empty).
  let hasAuthority = false;
  let authority = '';
  let isOpaquePath = false;
  if (special) {
    // WHATWG special-scheme parsing. After the scheme, any leading run of
    // '/' + '\' is skipped; one further slash pair beyond the canonical
    // '//' makes the next segment the host (three slashes then a path
    // name the path name as host), while the plain '//' followed
    // immediately by '?'/'#' or end-of-input has an empty host and fails.
    // Exactly two leading slashes are consumed as the authority marker;
    // zero/one slash leaves the first segment as the host. file:
    // additionally treats 0/1-slash forms as an empty host with a rooted
    // path, and a two-slash form as a named host.
    const rawAfterScheme = rest;
    const qfIdx = indexOfQueryOrHash(rawAfterScheme);
    const slashed = qfIdx >= 0
      ? backslashesToSlashes(rawAfterScheme.slice(0, qfIdx)) + rawAfterScheme.slice(qfIdx)
      : backslashesToSlashes(rawAfterScheme);
    let slashCount = 0;
    while (slashCount < slashed.length && slashed[slashCount] === '/') slashCount += 1;
    rest = slashed.slice(slashCount);
    if (scheme === 'file') {
      if (slashCount === 2) {
        const cut = indexOfPathDelimiter(rest);
        if (cut >= 0) {
          authority = rest.slice(0, cut);
          rest = rest.slice(cut);
        } else {
          authority = rest;
          rest = '';
        }
      } else if (slashCount > 2) {
        // Canonical three-slash form: empty host and the third slash
        // opens the path. Surplus slashes beyond that stay verbatim in
        // the pathname, so the run from slash 3 onward is the path.
        authority = '';
        rest = slashed.slice(2);
      } else {
        authority = '';
        rest = '/' + rest;
      }
    } else {
      // slashCount 3+: the next segment is the host — skip only the
      // surplus slashes beyond the first (i.e. keep one segment worth of
      // the run intact). Native consumes slashCount-1 slashes.
      if (slashCount > 2) {
        // Drop the surplus slashes so the following segment becomes the
        // host.
        const afterRun = slashed.slice(slashCount);
        rest = afterRun.startsWith('/') ? afterRun.slice(1) : afterRun;
      }
      const cut = indexOfPathDelimiter(rest);
      if (cut >= 0) {
        authority = rest.slice(0, cut);
        rest = rest.slice(cut);
      } else {
        authority = rest;
        rest = '';
      }
    }
    hasAuthority = true;
    if (scheme !== 'file' && authority === '') return null;
  } else if (rest.startsWith('//')) {
    hasAuthority = true;
    rest = rest.slice(2);
    const cut = indexOfPathDelimiter(rest);
    if (cut >= 0) {
      authority = rest.slice(0, cut);
      rest = rest.slice(cut);
    } else {
      authority = rest;
      rest = '';
    }
  }
  let rawHash = null;
  const hashIdx = rest.indexOf('#');
  if (hashIdx >= 0) {
    rawHash = rest.slice(hashIdx + 1);
    rest = rest.slice(0, hashIdx);
  }
  let rawSearch = null;
  const queryIdx = rest.indexOf('?');
  if (queryIdx >= 0) {
    rawSearch = rest.slice(queryIdx + 1);
    rest = rest.slice(0, queryIdx);
  }
  const parts = splitAuthority(authority, scheme);
  if (hasAuthority && parts === null) return null;
  const { host, hostname, port, username, password, userinfo } = parts || {
    host: '', hostname: '', port: '', username: '', password: '', userinfo: '',
  };
  let pathname;
  if (!hasAuthority) {
    isOpaquePath = true;
    pathname = rest === '' ? '' : encodeUrlText(rest, 'opaque');
  } else if (scheme === 'file') {
    // Surplus leading slashes on file: stay in the pathname verbatim; a
    // missing leading slash gets one rooted. Dot-segments still
    // normalize within the path.
    pathname = rest === '' ? '/' : encodeUrlText(normalizePath(rest.startsWith('/') ? rest : '/' + rest, true), 'path');
    if (!pathname.startsWith('/')) pathname = '/' + pathname;
  } else if (special) {
    pathname = rest === '' ? '/' : encodeUrlText(normalizePath(rest.startsWith('/') ? rest : '/' + rest, true), 'path');
  } else {
    pathname = rest === '' ? '' : encodeUrlText(normalizePath(rest, rest.startsWith('/')), 'path');
  }
  const search = rawSearch !== null ? '?' + encodeUrlText(rawSearch, special ? 'special-query' : 'query') : '';
  const hash = rawHash !== null ? '#' + encodeUrlText(rawHash, 'hash') : '';
  // Trailing '?' / '#' (empty query/fragment) stay in the href like native
  // URLs, with search/hash getters reading '' respectively; the hasSearch /
  // hasHash flags let the location component setters preserve them.
  // file: empty-host hrefs carry the pathname's leading slashes verbatim;
  // no extra slash is synthesized (it would double-count).
  const href = protocol + (hasAuthority ? '//' + userinfo + host : '') + pathname + search + hash;
  let origin = 'null';
  if (scheme === 'http' || scheme === 'https' || scheme === 'ws' || scheme === 'wss' || scheme === 'ftp') {
    origin = protocol + '//' + host;
  } else if (scheme === 'blob') {
    const inner = parseUrl(pathname);
    if (inner && (inner.scheme === 'http' || inner.scheme === 'https' || inner.scheme === 'ws' || inner.scheme === 'wss' || inner.scheme === 'ftp')) {
      origin = inner.origin;
    }
  }
  return {
    href, protocol, host, hostname, port, username, password, pathname, search, hash,
    origin, scheme, hasSearch: rawSearch !== null, hasHash: rawHash !== null, isOpaquePath,
  };
}

/**
 * Resolve a possibly relative URL reference against a base URL.
 * Returns null when the reference cannot be resolved against the base
 * (relative reference against an opaque-path base, or an invalid absolute
 * reference). A relative string base resolves against defaultBaseHref();
 * an invalid absolute or non-string base fails closed with a TypeError
 * carrying code ERR_INVALID_URL_BASE. Empty segments ('//') inside paths
 * are retained.
 * @param {string} input
 * @param {string} baseHref
 * @returns {string|null}
 */
// parseUrl returns a fresh immutable component record and resolveUrl only
// reads it, so repeated resolutions against the same absolute base reuse
// one parse. Non-string bases skip the memo so their coercion side effects
// stay per-call.
const BASE_CACHE_LIMIT = 32;
const BASE_CACHE = new Map();

function parseBaseHref(baseHref) {
  if (typeof baseHref !== 'string') {
    const parsed = parseUrl(baseHref);
    if (parsed === null) throw new URLHostError('ERR_INVALID_URL_BASE', 'Invalid base URL');
    return parsed;
  }
  const key = preprocessUrlText(baseHref);
  const cached = BASE_CACHE.get(key);
  if (cached !== undefined) return cached;
  let parsed = parseUrl(key);
  if (parsed === null && schemePrefixEnd(key) < 0) {
    const defaultBase = parseUrl(defaultBaseHref());
    const resolved = defaultBase === null ? null : resolveUrl(key, defaultBase.href);
    parsed = resolved === null ? null : parseUrl(resolved);
  }
  if (parsed === null) throw new URLHostError('ERR_INVALID_URL_BASE', 'Invalid base URL');
  if (BASE_CACHE.size >= BASE_CACHE_LIMIT) BASE_CACHE.clear();
  BASE_CACHE.set(key, parsed);
  return parsed;
}

export function resolveUrl(input, baseHref) {
  let rawInput = preprocessUrlText(input);
  const base = parseBaseHref(baseHref);
  const special = isSpecialScheme(base.scheme);
  const schemeEnd = schemePrefixEnd(rawInput);
  if (schemeEnd > 0) {
    const scheme = rawInput.slice(0, schemeEnd - 1).toLowerCase();
    if (special && scheme === base.scheme) {
      // WHATWG special relative-or-authority: a same-scheme special
      // reference written without a host authority resolves against the
      // base instead of starting a fresh host parse.
      rawInput = rawInput.slice(schemeEnd);
    } else {
      const absolute = parseUrl(rawInput);
      if (absolute) return absolute.href;
      return null;
    }
  }
  if (rawInput.startsWith('//')) {
    if (base.isOpaquePath) return null;
    const absolute = parseUrl(base.protocol + rawInput);
    return absolute ? absolute.href : null;
  }
  if (special) {
    // A special base treats backslashes as slashes in the path head, so
    // two leading slash-like characters (any '/' + '\' mix) open a
    // scheme-relative reference; a single leading backslash stays a
    // relative path segment.
    const qfIdx = indexOfQueryOrHash(rawInput);
    const head = backslashesToSlashes(qfIdx >= 0 ? rawInput.slice(0, qfIdx) : rawInput);
    if (head.startsWith('//')) {
      const absolute = parseUrl(base.protocol + rawInput);
      return absolute ? absolute.href : null;
    }
  }
  const hasAuthorityPrefix = base.href.startsWith(base.protocol + '//');
  // username/password travel with the authority in resolved hrefs.
  const userinfo = base.username || base.password ? base.username + (base.password ? ':' + base.password : '') + '@' : '';
  const authPrefix = hasAuthorityPrefix ? '//' + userinfo + base.host : '';
  if (rawInput.startsWith('#')) {
    return base.protocol + authPrefix + base.pathname + base.search + '#' + encodeUrlText(rawInput.slice(1), 'hash');
  }
  if (special && rawInput.startsWith(BACKSLASH) && !rawInput.startsWith(BACKSLASH + BACKSLASH)) {
    // Single leading backslash against a special base: it is a path
    // segment boundary, so '/\evil.com/x' above already became
    // scheme-relative while '\evil.com/x' resolves as a plain relative
    // path segment under the base directory.
  }
  if (rawInput === '') {
    if (base.isOpaquePath) return null;
    return base.protocol + authPrefix + base.pathname + (base.hasSearch ? base.search : '');
  }
  let rest = rawInput;
  if (special) {
    // Backslashes become separators only in the path portion; the query
    // and fragment keep them verbatim (native '?q=a\b' stays '?q=a\b').
    const qsIdx = indexOfQueryOrHash(rest);
    rest = qsIdx >= 0
      ? backslashesToSlashes(rest.slice(0, qsIdx)) + rest.slice(qsIdx)
      : backslashesToSlashes(rest);
  }
  // Fragment-only input (rest starts with '#') and the empty reference
  // are resolved before this point; reaching here with a leading '#'
  // means a special base turned backslashes in the head into a path
  // (handled above), so plain fragment handling below is correct.
  let fragment = null;
  const hashIdx = rest.indexOf('#');
  if (hashIdx >= 0) {
    fragment = rest.slice(hashIdx + 1);
    rest = rest.slice(0, hashIdx);
  }
  let query = null;
  const queryIdx = rest.indexOf('?');
  if (queryIdx >= 0) {
    query = rest.slice(queryIdx + 1);
    rest = rest.slice(0, queryIdx);
  }
  const search = query === null ? '' : '?' + encodeUrlText(query, special ? 'special-query' : 'query');
  const hashOut = fragment === null ? '' : '#' + encodeUrlText(fragment, 'hash');
  if (rest === '') {
    if (base.isOpaquePath) return null;
    const keptSearch = query !== null ? search : (base.hasSearch ? base.search : '');
    return base.protocol + authPrefix + base.pathname + keptSearch + hashOut;
  }
  if (base.isOpaquePath) return null;
  let pathname;
  if (rest.startsWith('/')) {
    pathname = normalizePath(rest, true);
  } else {
    const basePath = base.pathname || '/';
    const slash = basePath.lastIndexOf('/');
    const dir = slash >= 0 ? basePath.slice(0, slash + 1) : '/';
    pathname = normalizePath(dir + rest, true);
  }
  pathname = encodeUrlText(pathname, 'path');
  return base.protocol + authPrefix + pathname + search + hashOut;
}

const BACKSLASH = '\\';

function decodeUtf8ByteArray(bytes) {
  let out = '';
  let i = 0;
  const len = bytes.length;
  while (i < len) {
    const b0 = bytes[i];
    if (b0 < 0x80) {
      out += String.fromCharCode(b0);
      i += 1;
      continue;
    }
    if (b0 >= 0xc2 && b0 <= 0xdf && i + 1 < len && (bytes[i + 1] & 0xc0) === 0x80) {
      out += String.fromCharCode(((b0 & 0x1f) << 6) | (bytes[i + 1] & 0x3f));
      i += 2;
      continue;
    }
    if (
      b0 >= 0xe0 && b0 <= 0xef && i + 2 < len
      && (bytes[i + 1] & 0xc0) === 0x80 && (bytes[i + 2] & 0xc0) === 0x80
    ) {
      const cp = ((b0 & 0x0f) << 12) | ((bytes[i + 1] & 0x3f) << 6) | (bytes[i + 2] & 0x3f);
      if (cp >= 0x800 && !(cp >= 0xd800 && cp <= 0xdfff)) {
        out += String.fromCharCode(cp);
        i += 3;
        continue;
      }
    }
    if (
      b0 >= 0xf0 && b0 <= 0xf4 && i + 3 < len
      && (bytes[i + 1] & 0xc0) === 0x80 && (bytes[i + 2] & 0xc0) === 0x80 && (bytes[i + 3] & 0xc0) === 0x80
    ) {
      const cp = ((b0 & 0x07) << 18) | ((bytes[i + 1] & 0x3f) << 12)
        | ((bytes[i + 2] & 0x3f) << 6) | (bytes[i + 3] & 0x3f);
      if (cp >= 0x10000 && cp <= 0x10ffff) {
        out += String.fromCodePoint(cp);
        i += 4;
        continue;
      }
    }
    out += '\ufffd';
    i += 1;
  }
  return out;
}

// Hex digit value without RegExp/slice: -1 when not a hex digit. The
// i+2<n bound is kept by callers exactly as the old test had it (a %XX
// triplet needs i+2 <= n-1, i.e. i+2 < n).
function hexDigitValue(code) {
  if (code >= 48 && code <= 57) return code - 48; // 0-9
  if (code >= 65 && code <= 70) return code - 55; // A-F
  if (code >= 97 && code <= 102) return code - 87; // a-f
  return -1;
}

function percentDecode(input) {
  const s = String(input == null ? '' : input);
  let out = '';
  let i = 0;
  const n = s.length;
  while (i < n) {
    const ch = s[i];
    if (ch === '+') {
      out += ' ';
      i += 1;
      continue;
    }
    if (ch === '%' && i + 2 < n) {
      const hi = hexDigitValue(s.charCodeAt(i + 1));
      const lo = hi >= 0 ? hexDigitValue(s.charCodeAt(i + 2)) : -1;
      if (hi >= 0 && lo >= 0) {
        const bytes = [];
        let hi2 = hi;
        let lo2 = lo;
        while (true) {
          bytes.push((hi2 << 4) | lo2);
          i += 3;
          if (!(i + 2 < n && s[i] === '%')) break;
          const h = hexDigitValue(s.charCodeAt(i + 1));
          const l = h >= 0 ? hexDigitValue(s.charCodeAt(i + 2)) : -1;
          if (h < 0 || l < 0) break;
          hi2 = h;
          lo2 = l;
        }
        out += decodeUtf8ByteArray(bytes);
        continue;
      }
    }
    out += ch;
    i += 1;
  }
  return out;
}

function percentEncodeQueryComponent(value) {
  const s = String(value);
  let out = '';
  for (const ch of s) {
    let cp = ch.codePointAt(0);
    if (cp >= 0xd800 && cp <= 0xdfff) cp = 0xfffd;
    if (cp === 0x20) {
      out += '+';
      continue;
    }
    if (
      cp < 0x80
      && ((cp >= 0x30 && cp <= 0x39) || (cp >= 0x41 && cp <= 0x5a) || (cp >= 0x61 && cp <= 0x7a)
        || cp === 0x2a || cp === 0x2d || cp === 0x2e || cp === 0x5f)
    ) {
      out += ch;
      continue;
    }
    out += utf8PercentEncode(cp);
  }
  return out;
}

function requireParamsArgument(args, method) {
  if (args.length === 0 || args[0] === undefined) {
    throw new TypeError('URLSearchParams.' + method + ' requires a name argument');
  }
  if (args.length < 2 || args[1] === undefined) {
    throw new TypeError('URLSearchParams.' + method + ' requires a value argument');
  }
}

function toParamsString(value) {
  // WebIDL DOMString conversion: ToString throws on Symbols.
  if (typeof value === 'symbol') {
    throw new TypeError('Cannot convert a Symbol value to a string');
  }
  return String(value);
}

// Serialized-query memo (M81) lives in a WeakMap, not on the params
// instance: toString() is a read-only operation and must keep working on
// Object.freeze'd params, and adding own properties would change the
// object's enumerable shape. Entry pairs are frozen so in-place mutation
// of a returned/private pair cannot desync the memo from get()/toString().
const PARAMS_MEMO = new WeakMap();
function paramsMemoState(params) {
  let state = PARAMS_MEMO.get(params);
  if (!state) {
    state = { version: 0, cachedVersion: -1, entries: null, text: '' };
    PARAMS_MEMO.set(params, state);
  }
  return state;
}
function paramsEntry(name, value) {
  return Object.freeze([name, value]);
}

/**
 * Pure JS application/x-www-form-urlencoded URLSearchParams implementation
 * exposed on the virtual window (or replaced by an injected env constructor).
 * Supports string, record, sequence-of-pairs, URLSearchParams copy and any
 * arbitrary iterable of pairs (Map, generators) as WHATWG requires. Entries
 * handed out by entries()/Symbol.iterator are fresh arrays per call.
 */
export class VURLSearchParams {
  constructor(init) {
    this._entries = [];
    if (init === undefined || init === null) return;
    if (typeof init === 'string') {
      this._parseString(init);
      return;
    }
    if (init instanceof VURLSearchParams) {
      for (const [name, value] of init._entries) this._entries.push(paramsEntry(name, value));
      return;
    }
    const readPair = (pair) => {
      // Native requires each entry to be an iterable [name, value] of
      // exactly two items; strings (even two-character ones) and
      // array-like non-iterables are rejected.
      if (typeof pair === 'string' || !pair || typeof pair[Symbol.iterator] !== 'function') {
        throw new TypeError('Each query pair must be an iterable [name, value] tuple');
      }
      const items = [...pair];
      if (items.length !== 2) {
        throw new TypeError('Each query pair must be an iterable [name, value] tuple');
      }
      return paramsEntry(toParamsString(items[0]), toParamsString(items[1]));
    };
    if (Array.isArray(init)) {
      for (const pair of init) this._entries.push(readPair(pair));
      return;
    }
    if (typeof init === 'object' && typeof init[Symbol.iterator] === 'function') {
      for (const pair of init) this._entries.push(readPair(pair));
      return;
    }
    if (typeof init === 'object') {
      for (const key of Object.keys(init)) this._entries.push(paramsEntry(String(key), toParamsString(init[key])));
      return;
    }
    this._parseString(toParamsString(init));
  }

  _parseString(input) {
    let s = String(input);
    if (s.startsWith('?')) s = s.slice(1);
    if (s === '') return;
    for (const part of s.split('&')) {
      if (part === '') continue;
      const eq = part.indexOf('=');
      const rawName = eq >= 0 ? part.slice(0, eq) : part;
      const rawValue = eq >= 0 ? part.slice(eq + 1) : '';
      this._entries.push(paramsEntry(percentDecode(rawName), percentDecode(rawValue)));
    }
  }

  get size() { return this._entries.length; }

  _notifyChange() {
    paramsMemoState(this).version += 1;
    if (typeof this._onChange === 'function') this._onChange();
  }

  append(...args) {
    requireParamsArgument(args, 'append');
    this._entries.push(paramsEntry(toParamsString(args[0]), toParamsString(args[1])));
    this._notifyChange();
  }

  delete(...args) {
    if (args.length === 0 || args[0] === undefined) {
      throw new TypeError('URLSearchParams.delete requires a name argument');
    }
    const target = toParamsString(args[0]);
    if (args.length < 2 || args[1] === undefined) {
      this._entries = this._entries.filter(([key]) => key !== target);
      this._notifyChange();
      return;
    }
    const targetValue = toParamsString(args[1]);
    this._entries = this._entries.filter(([key, existing]) => key !== target || existing !== targetValue);
    this._notifyChange();
  }

  get(...args) {
    if (args.length === 0 || args[0] === undefined) {
      throw new TypeError('URLSearchParams.get requires a name argument');
    }
    const target = toParamsString(args[0]);
    for (const [key, value] of this._entries) if (key === target) return value;
    return null;
  }

  getAll(...args) {
    if (args.length === 0 || args[0] === undefined) {
      throw new TypeError('URLSearchParams.getAll requires a name argument');
    }
    const target = toParamsString(args[0]);
    const out = [];
    for (const [key, value] of this._entries) if (key === target) out.push(value);
    return out;
  }

  has(...args) {
    if (args.length === 0 || args[0] === undefined) {
      throw new TypeError('URLSearchParams.has requires a name argument');
    }
    const target = toParamsString(args[0]);
    if (args.length < 2 || args[1] === undefined) {
      return this._entries.some(([key]) => key === target);
    }
    const targetValue = toParamsString(args[1]);
    return this._entries.some(([key, existing]) => key === target && existing === targetValue);
  }

  set(...args) {
    requireParamsArgument(args, 'set');
    const target = toParamsString(args[0]);
    const nextValue = toParamsString(args[1]);
    let found = false;
    const next = [];
    for (const [key, existing] of this._entries) {
      if (key === target) {
        if (!found) {
          next.push(paramsEntry(target, nextValue));
          found = true;
        }
        continue;
      }
      next.push(paramsEntry(key, existing));
    }
    if (!found) next.push(paramsEntry(target, nextValue));
    this._entries = next;
    this._notifyChange();
  }

  sort() {
    // WHATWG sort is stable by name only (values keep their relative order
    // within equal names). Native Array.prototype.sort has been stable
    // since ES2019, so the in-place name-only sort below keeps equal
    // names in their original relative order without a decorate/undecorate
    // pass over every entry.
    this._entries.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
    this._notifyChange();
  }

  forEach(callback, thisArg) {
    if (typeof callback !== 'function') {
      throw new TypeError('URLSearchParams.forEach requires a callback function');
    }
    for (let index = 0; index < this._entries.length; index += 1) {
      const [key, value] = this._entries[index];
      callback.call(thisArg, value, key, this);
    }
  }

  *keys() {
    for (const [key] of this._entries) yield key;
  }

  *values() {
    for (const [, value] of this._entries) yield value;
  }

  *entries() {
    for (const [key, value] of this._entries) yield [key, value];
  }

  [Symbol.iterator]() {
    return this.entries();
  }

  toString() {
    const state = paramsMemoState(this);
    const entries = this._entries;
    if (state.entries === entries && state.cachedVersion === state.version) {
      return state.text;
    }
    const text = entries
      .map(([key, value]) => percentEncodeQueryComponent(key) + '=' + percentEncodeQueryComponent(value))
      .join('&');
    state.entries = entries;
    state.cachedVersion = state.version;
    state.text = text;
    return text;
  }
}

Object.defineProperty(VURLSearchParams.prototype, Symbol.toStringTag, {
  value: 'URLSearchParams',
  configurable: true,
});

function computeOrigin(parts) {
  const scheme = parts.scheme;
  if (scheme === 'http' || scheme === 'https' || scheme === 'ws' || scheme === 'wss' || scheme === 'ftp') {
    return parts.protocol + '//' + parts.host;
  }
  if (scheme === 'blob' && !parts.isOpaquePath) {
    const inner = parseUrl(parts.pathname);
    if (inner && (inner.scheme === 'http' || inner.scheme === 'https' || inner.scheme === 'ws' || inner.scheme === 'wss' || inner.scheme === 'ftp')) {
      return inner.origin;
    }
  }
  return 'null';
}

function partsHasAuthority(parts) {
  return parts.href.startsWith(parts.protocol + '//');
}

// Serialize parts back to href (shared by every component setter).
function serializeParts(parts) {
  let href = parts.protocol;
  if (partsHasAuthority(parts)) {
    href += '//' + (parts.username || parts.password
      ? parts.username + (parts.password ? ':' + parts.password : '') + '@' : '') + parts.host;
  }
  href += parts.pathname + parts.search + parts.hash;
  return { ...parts, href, origin: computeOrigin(parts) };
}

function partsWithSearch(parts, rawSearch) {
  // rawSearch is the query text without the leading '?'.
  const search = rawSearch === '' ? '' : '?' + encodeUrlText(rawSearch, isSpecialScheme(parts.scheme) ? 'special-query' : 'query');
  const hasSearch = rawSearch !== '';
  let href = parts.protocol;
  if (partsHasAuthority(parts)) {
    href += '//' + (parts.username ? parts.username + (parts.password ? ':' + parts.password : '') + '@' : '') + parts.host;
  }
  href += parts.pathname + (hasSearch ? search : '') + parts.hash;
  return { ...parts, search: hasSearch ? search : '', hasSearch, href, origin: computeOrigin({ ...parts, href }) };
}

function partsWithHash(parts, rawHash) {
  const hash = rawHash === '' ? (parts.hash === '#' ? '#' : '') : '#' + encodeUrlText(rawHash, 'hash');
  let href = parts.protocol;
  if (partsHasAuthority(parts)) {
    href += '//' + (parts.username ? parts.username + (parts.password ? ':' + parts.password : '') + '@' : '') + parts.host;
  }
  href += parts.pathname + parts.search + hash;
  return { ...parts, hash, hasHash: rawHash !== '', href, origin: computeOrigin({ ...parts, href }) };
}

// WHATWG protocol setter: only special->special, file->special-host and
// non-special->non-special (same slash shape) transitions apply; every
// other combination is silently ignored.
function applyProtocolSetter(parts, rawValue) {
  if (typeof rawValue === 'symbol') {
    throw new TypeError('Cannot convert a Symbol value to a string');
  }
  let value = String(rawValue == null ? '' : rawValue).toLowerCase();
  if (value.endsWith(':')) value = value.slice(0, -1);
  if (value === '' || !isUrlSchemeText(value)) return parts;
  if (value === parts.scheme) return parts;
  const specialCurrent = isSpecialScheme(parts.scheme);
  const specialNext = isSpecialScheme(value);
  if (specialNext && value === 'file' && !specialCurrent) return parts;
  if (specialNext && parts.isOpaquePath) return parts;
  if (!specialNext && !parts.isOpaquePath && parts.scheme !== 'file' && !specialCurrent) {
    // non-special with authority -> non-special with authority
  } else if (!specialNext && specialCurrent && parts.scheme === 'file'
    && (parts.hostname !== '' || parts.pathname.startsWith('//'))) {
    // file with a host (or '\\' path head) may become special
  } else if (!specialNext && specialCurrent && parts.scheme !== 'file') {
    return parts;
  } else if (!specialNext && !specialCurrent && parts.isOpaquePath) {
    // opaque -> opaque stays
  } else if (specialNext && specialCurrent && parts.scheme === 'file' && parts.hostname === '' && !parts.pathname.startsWith('//')) {
    return parts;
  } else if (specialNext && !specialCurrent && !parts.isOpaquePath
    && parts.scheme !== 'file') {
    return parts;
  }
  const next = { ...parts, scheme: value, protocol: value + ':' };
  const defaultPort = SPECIAL_DEFAULT_PORTS[value];
  if (next.port && defaultPort !== undefined && Number(next.port) === Number(defaultPort)) {
    next.port = '';
    next.host = next.hostname;
  }
  let href = next.protocol;
  if (partsHasAuthority(parts)) {
    href += '//' + (next.username ? next.username + (next.password ? ':' + next.password : '') + '@' : '') + next.host;
  }
  href += next.pathname + next.search + next.hash;
  return { ...next, href, origin: computeOrigin(next) };
}

function stripUrlStateForSetter(value) {
  // WHATWG path-state terminators end a host assignment; the host setter
  // therefore only sees the text before '/', '\', '?' or '#'.
  const cut = value.search(/[\/?#\\]/);
  return cut >= 0 ? value.slice(0, cut) : value;
}

function authorityHref(parts) {
  const userinfo = parts.username || parts.password
    ? parts.username + (parts.password ? ':' + parts.password : '') + '@'
    : '';
  return parts.protocol + '//' + userinfo + parts.host + parts.pathname + parts.search + parts.hash;
}

function splitHostPortText(value) {
  // Split a raw host-assignment value into its hostname text and its
  // port syntax. The port is the digit run immediately after the FIRST
  // colon ('b.com:99x' -> port 99, trailing junk discarded), matching
  // native's port state; an empty/absent digit run keeps the current
  // port. Returns null when no usable hostname/port shape exists.
  if (value.startsWith('[')) {
    const close = value.indexOf(']');
    if (close < 0) return null;
    const hostname = value.slice(0, close + 1);
    if (!bracketHostnameValid(hostname)) return null;
    const tail = value.slice(close + 1);
    if (tail === '') return { hostname, portText: '', hasColon: false };
    if (!tail.startsWith(':')) return null;
    const digits = /^(\d*)/.exec(tail.slice(1))[1];
    return { hostname, portText: digits, hasColon: true };
  }
  const colon = value.indexOf(':');
  if (colon < 0) return { hostname: value, portText: '', hasColon: false };
  const hostname = value.slice(0, colon);
  if (hostname.includes('[') || hostname.includes(']')) return null;
  const digits = /^(\d*)/.exec(value.slice(colon + 1))[1];
  return { hostname, portText: digits, hasColon: true };
}

function applyHostSetter(parts, rawValue, hostnameOnly) {
  if (typeof rawValue === 'symbol') {
    throw new TypeError('Cannot convert a Symbol value to a string');
  }
  if (!partsHasAuthority(parts) && parts.scheme !== 'file') return parts;
  let value = String(rawValue == null ? '' : rawValue);
  const special = isSpecialScheme(parts.scheme);
  // Special-scheme setters treat backslash as a path terminator only;
  // splitting below handles it, so no blanket replacement is needed.
  value = stripUrlStateForSetter(value);
  const defaultPort = SPECIAL_DEFAULT_PORTS[parts.scheme];

  // Empty assignments never clear the port: special schemes (except
  // file:) ignore them outright, file: clears the host, and a
  // non-special empty host only applies when no port is present.
  if (value === '') {
    if (parts.scheme === 'file') {
      const next = { ...parts, hostname: '', host: '', port: '' };
      const href = next.protocol + '//' + next.pathname + next.search + next.hash;
      return { ...next, href, origin: computeOrigin(next) };
    }
    if (!special) {
      if (parts.port) return parts;
      const next = { ...parts, hostname: '', host: '', port: '' };
      const path = next.pathname.startsWith('/') ? next.pathname : '/' + next.pathname;
      const href = next.protocol + '//' + path + next.search + next.hash;
      return { ...next, href, origin: computeOrigin(next) };
    }
    return parts;
  }

  if (hostnameOnly) {
    // The hostname setter keeps the current port and accepts only a bare
    // hostname (a bracketed IPv6 literal included): any '@', any ':'
    // port text (digits or not, even an empty digit run), or unusable
    // hostname makes the whole assignment a no-op.
    if (value.includes('@')) return parts;
    const split = splitHostPortText(value);
    if (split === null || split.hostname === '' || split.hasColon) return parts;
    const checked = normalizeHostPart(split.hostname, parts.scheme);
    if (checked === null) return parts;
    const hostname = checked.hostname;
    const next = { ...parts, hostname, host: hostname + (parts.port ? ':' + parts.port : '') };
    return { ...next, href: authorityHref(next), origin: computeOrigin(next) };
  }

  // Host setter: native re-parses the text as an authority prefix. With
  // an '@' present, the host/port state machine runs over the text
  // before the FIRST '@' (read as userinfo garbage, then hostname/port);
  // the text after it is discarded. A head without a ':' port separator
  // ('u@b.com', 'b.com@p:99') leaves the URL untouched entirely.
  const firstAt = value.indexOf('@');
  if (firstAt >= 0) {
    const headSplit = splitHostPortText(value.slice(0, firstAt));
    if (headSplit === null || headSplit.hostname === '' || !headSplit.hasColon) return parts;
    if (parts.scheme === 'file') return parts;
    const headChecked = normalizeHostPart(headSplit.hostname, parts.scheme);
    if (headChecked === null) return parts;
    let port = parts.port;
    if (headSplit.portText !== '') {
      const numeric = Number(headSplit.portText);
      if (numeric <= 65535) {
        port = defaultPort !== undefined && numeric === Number(defaultPort) ? '' : String(numeric);
      }
    }
    const hostname = headChecked.hostname;
    const next = { ...parts, hostname, port, host: hostname + (port ? ':' + port : '') };
    return { ...next, href: authorityHref(next), origin: computeOrigin(next) };
  }
  if (value.includes('[') && !value.startsWith('[')) return parts;
  const split = splitHostPortText(value);
  if (split === null || split.hostname === '') return parts;
  const checked = normalizeHostPart(split.hostname, parts.scheme);
  if (checked === null) return parts;
  const hostname = checked.hostname;
  let port = parts.port;
  if (split.hasColon && parts.scheme === 'file') {
    // file: never carries a port; any port text voids the whole set.
    return parts;
  }
  if (split.portText !== '') {
    const numeric = Number(split.portText);
    if (numeric > 65535) {
      // Overflow invalidates only the port; hostname still applies.
      port = parts.port;
    } else {
      port = defaultPort !== undefined && numeric === Number(defaultPort) ? '' : String(numeric);
    }
  }
  const next = { ...parts, hostname, port, host: hostname + (port ? ':' + port : '') };
  return { ...next, href: authorityHref(next), origin: computeOrigin(next) };
}

function applyPortSetter(parts, rawValue) {
  if (!partsHasAuthority(parts) || parts.scheme === 'file') return parts;
  if (typeof rawValue === 'symbol') {
    throw new TypeError('Cannot convert a Symbol value to a string');
  }
  const value = String(rawValue == null ? '' : rawValue);
  if (value === '') {
    if (!parts.port) return parts;
    const next = { ...parts, port: '', host: parts.hostname };
    const href = next.protocol + '//' + (next.username ? next.username + (next.password ? ':' + next.password : '') + '@' : '') + next.host + next.pathname + next.search + next.hash;
    return { ...next, href, origin: computeOrigin(next) };
  }
  if (!/^\d+$/.test(value)) return parts;
  const numeric = Number(value);
  if (numeric > 65535) return parts;
  const defaultPort = SPECIAL_DEFAULT_PORTS[parts.scheme];
  const port = defaultPort !== undefined && numeric === Number(defaultPort) ? '' : String(numeric);
  const next = { ...parts, port, host: parts.hostname + (port ? ':' + port : '') };
  const href = next.protocol + '//' + (next.username ? next.username + (next.password ? ':' + next.password : '') + '@' : '') + next.host + next.pathname + next.search + next.hash;
  return { ...next, href, origin: computeOrigin(next) };
}

function applyUserinfoSetter(parts, rawValue, isPassword) {
  if (typeof rawValue === 'symbol') {
    throw new TypeError('Cannot convert a Symbol value to a string');
  }
  if (!partsHasAuthority(parts) || parts.scheme === 'file') return parts;
  if (parts.scheme === 'blob') return parts;
  const encoded = encodeUserinfoPart(rawValue == null ? '' : rawValue);
  const next = { ...parts };
  if (isPassword) next.password = encoded;
  else next.username = encoded;
  if (next.username === '' && next.password === '') next.password = '';
  const href = next.protocol + '//'
    + (next.username || next.password ? next.username + (next.password ? ':' + next.password : '') + '@' : '')
    + next.host + next.pathname + next.search + next.hash;
  return { ...next, href, origin: computeOrigin(next) };
}

function applyPathnameSetter(parts, rawValue) {
  // Opaque paths ignore the setter entirely, except a non-special URL
  // whose path already starts with '/', which the setter rewrites like
  // an authority path.
  if (typeof rawValue === 'symbol') {
    throw new TypeError('Cannot convert a Symbol value to a string');
  }
  if (parts.isOpaquePath && !(parts.pathname.startsWith('/') && !isSpecialScheme(parts.scheme))) return parts;
  let path = String(rawValue == null ? '' : rawValue);
  if (isSpecialScheme(parts.scheme)) path = path.replace(/\\/g, '/');
  if (path === '') {
    if (isSpecialScheme(parts.scheme)) {
      const next = { ...parts, pathname: '/' };
      const href = next.protocol + '//' + (next.username ? next.username + (next.password ? ':' + next.password : '') + '@' : '') + next.host + '/' + next.search + next.hash;
      return { ...next, href, origin: computeOrigin(next) };
    }
    if (partsHasAuthority(parts)) {
      const next = { ...parts, pathname: '' };
      const href = next.protocol + '//' + (next.username ? next.username + (next.password ? ':' + next.password : '') + '@' : '') + next.host + next.search + next.hash;
      return { ...next, href, origin: computeOrigin(next) };
    }
    return parts;
  }
  const rooted = path.startsWith('/') ? path : '/' + path;
  const nextPath = encodeUrlText(normalizePath(rooted, true), 'path');
  const next = { ...parts, pathname: nextPath };
  const href = next.protocol + (partsHasAuthority(parts) ? '//' + (next.username ? next.username + (next.password ? ':' + next.password : '') + '@' : '') + next.host : '') + nextPath + next.search + next.hash;
  return { ...next, href, origin: computeOrigin(next) };
}

function rebuildSearchParams(parts) {
  const params = new VURLSearchParams(parts.search.startsWith('?') ? parts.search.slice(1) : parts.search);
  return params;
}

/**
 * WHATWG URL class backed by the pure-JS parser in this module. Every
 * instance owns a live URLSearchParams bound to its query (mutations flow
 * back into `href`/`search`); setters follow the native ignore-on-invalid
 * rules. `canParse`/`parse` statics mirror the platform URL surface.
 */
function toDomString(value) {
  if (typeof value === 'symbol') {
    throw new TypeError('Cannot convert a Symbol value to a string');
  }
  return String(value);
}

export class VURL {
  constructor(input, base) {
    if (arguments.length === 0) {
      throw new TypeError('Failed to construct URL: 1 argument required, but only 0 present.');
    }
    // Native URL parses `undefined` as the literal text 'undefined' and
    // treats '' or null as an (invalid) base even for absolute inputs;
    // only an absent-or-undefined base argument skips base resolution.
    const hasBase = arguments.length >= 2 && base !== undefined;
    const baseHref = hasBase ? (base instanceof VURL ? base.href : toDomString(base)) : undefined;
    if (hasBase && parseUrl(baseHref) === null) {
      throw new TypeError('Failed to construct URL: Invalid URL');
    }
    let parsed = null;
    if (input instanceof VURL && !hasBase) {
      parsed = parseUrl(input.href);
    } else if (input instanceof VURL) {
      const resolved = resolveUrl(input.href, baseHref);
      parsed = resolved === null ? null : parseUrl(resolved);
    } else {
      const inputText = toDomString(input);
      if (hasBase) {
        const resolved = resolveUrl(inputText, baseHref);
        parsed = resolved === null ? null : parseUrl(resolved);
      } else {
        parsed = parseUrl(inputText);
      }
    }
    if (!parsed) throw new TypeError('Failed to construct URL: Invalid URL');
    this._parts = parsed;
    this._searchParams = rebuildSearchParams(parsed);
    this._syncedSearch = parsed.search;
    this._searchParams._onChange = () => {
      const current = this._parts;
      const raw = this._searchParams.toString();
      this._parts = partsWithSearch(current, raw);
      this._syncedSearch = this._parts.search;
    };
  }

  get _hrefParts() { return this._parts; }

  _replaceParts(next) {
    this._parts = next;
    this._searchParams._entries = [];
    const fresh = rebuildSearchParams(next);
    this._searchParams._entries = fresh._entries;
    this._syncedSearch = next.search;
  }

  get href() { return this._parts.href; }
  set href(value) {
    // Native URL href setters are absolute-only (no base): a relative or
    // empty assignment throws and leaves the URL untouched.
    const parsed = parseUrl(toDomString(value));
    if (!parsed) throw new TypeError('Failed to set URL href: Invalid URL');
    this._replaceParts(parsed);
  }

  get protocol() { return this._parts.protocol; }
  set protocol(value) { this._parts = applyProtocolSetter(this._parts, value); this._syncSearchParams(); }

  get host() { return this._parts.host; }
  set host(value) { this._parts = applyHostSetter(this._parts, value, false); this._syncSearchParams(); }

  get hostname() { return this._parts.hostname; }
  set hostname(value) { this._parts = applyHostSetter(this._parts, value, true); this._syncSearchParams(); }

  get port() { return this._parts.port; }
  set port(value) { this._parts = applyPortSetter(this._parts, value); this._syncSearchParams(); }

  get username() { return this._parts.username; }
  set username(value) { this._parts = applyUserinfoSetter(this._parts, value, false); this._syncSearchParams(); }

  get password() { return this._parts.password; }
  set password(value) { this._parts = applyUserinfoSetter(this._parts, value, true); this._syncSearchParams(); }

  get pathname() { return this._parts.pathname; }
  set pathname(value) { this._parts = applyPathnameSetter(this._parts, value); this._syncSearchParams(); }

  get search() {
    const s = this._parts.search;
    return s === '?' ? '' : s;
  }
  set search(value) {
    if (typeof value === 'symbol') {
      throw new TypeError('Cannot convert a Symbol value to a string');
    }
    const raw = String(value == null ? '' : value);
    const query = raw.startsWith('?') ? raw.slice(1) : raw;
    if (query === '') {
      this._parts = partsWithSearch(this._parts, '');
      // bare '?' keeps an empty query present in the href
      if (raw.startsWith('?')) {
        const p = this._parts;
        const href = p.protocol + (partsHasAuthority(p) ? '//' + (p.username ? p.username + (p.password ? ':' + p.password : '') + '@' : '') + p.host : '') + p.pathname + '?' + p.hash;
        this._parts = { ...p, search: '?', hasSearch: true, href, origin: computeOrigin(p) };
      }
    } else {
      this._parts = partsWithSearch(this._parts, query);
    }
    this._syncSearchParams();
  }

  get hash() {
    const h = this._parts.hash;
    return h === '#' ? '' : h;
  }
  set hash(value) {
    if (typeof value === 'symbol') {
      throw new TypeError('Cannot convert a Symbol value to a string');
    }
    const raw = String(value == null ? '' : value);
    if (raw === '') {
      // clearing via '' removes the fragment entirely, even a bare '#'
      const p = this._parts;
      const href = p.protocol + (partsHasAuthority(p) ? '//' + (p.username ? p.username + (p.password ? ':' + p.password : '') + '@' : '') + p.host : '') + p.pathname + p.search;
      this._parts = { ...p, hash: '', hasHash: false, href, origin: computeOrigin(p) };
    } else {
      const fragment = raw.startsWith('#') ? raw.slice(1) : raw;
      this._parts = partsWithHash(this._parts, fragment);
      if (fragment === '') {
        const p = this._parts;
        const href = p.protocol + (partsHasAuthority(p) ? '//' + (p.username ? p.username + (p.password ? ':' + p.password : '') + '@' : '') + p.host : '') + p.pathname + p.search + '#';
        this._parts = { ...p, hash: '#', hasHash: true, href, origin: computeOrigin(p) };
      }
    }
    this._syncSearchParams();
  }

  get origin() { return this._parts.origin; }

  get searchParams() { return this._searchParams; }

  _syncSearchParams() {
    // Component setters that leave `search` untouched (protocol/host/
    // pathname/hash...) still route here; when the query string is
    // unchanged the live params already match it, so the re-parse is
    // pure waste. Params mutations keep _syncedSearch current via
    // _onChange, and _replaceParts resets it after an href swap.
    if (this._syncedSearch === this._parts.search) return;
    const fresh = rebuildSearchParams(this._parts);
    this._searchParams._entries = fresh._entries;
    this._syncedSearch = this._parts.search;
  }

  toString() { return this._parts.href; }
  toJSON() { return this._parts.href; }

  static canParse(input, base) {
    // WebIDL conversions and host getters (Symbol, throwing toString or
    // href getter) throw straight through; only genuine URL parse failures
    // return false.
    if (arguments.length === 0) {
      throw new TypeError('Failed to execute canParse on URL: 1 argument required, but only 0 present.');
    }
    const hasBase = arguments.length >= 2 && base !== undefined;
    const inputText = input instanceof VURL ? input.href : toDomString(input);
    if (hasBase) {
      const baseText = base instanceof VURL ? base.href : toDomString(base);
      if (parseUrl(baseText) === null) return false;
      const resolved = resolveUrl(inputText, baseText);
      return resolved !== null && parseUrl(resolved) !== null;
    }
    return parseUrl(inputText) !== null;
  }

  static parse(input, base) {
    // Native URL.parse always builds the base URL class, even when
    // invoked on a subclass; subclasses that need their own instances
    // override this (see createURLConstructor). WebIDL conversions
    // (missing/Symbol arguments) and throwing conversions/getters throw;
    // genuine URL parse failures return null.
    if (arguments.length === 0) {
      throw new TypeError('Failed to execute parse on URL: 1 argument required, but only 0 present.');
    }
    const hasBase = arguments.length >= 2 && base !== undefined;
    const inputText = input instanceof VURL ? input.href : toDomString(input);
    if (hasBase) {
      const baseText = base instanceof VURL ? base.href : toDomString(base);
      if (parseUrl(baseText) === null) return null;
      const resolved = resolveUrl(inputText, baseText);
      if (resolved === null || parseUrl(resolved) === null) return null;
      return new VURL(resolved);
    }
    return parseUrl(inputText) === null ? null : new VURL(inputText);
  }
}

Object.defineProperty(VURL.prototype, Symbol.toStringTag, {
  value: 'URL',
  configurable: true,
});

// ---------------------------------------------------------------------------
// Blob object-URL registry (per factory / per host window).
//
// createObjectURL accepts any Blob-like value: native Blob instances,
// cross-realm Blobs (duck-typed via size/type/arrayBuffer/text), and
// host-provided blob records. The registry mints `blob:nodedata:` URLs and
// hands them to an injected platform hook (`registerBlobUrl` /
// `revokeBlobUrl` / `resolveBlobUrl`) when present so an injected fetch or
// resource loader can serve the bytes; otherwise the registry itself keeps
// the blob reachable via `resolveBlobUrl(url)` for fetch wrappers that
// consult it. Revoked URLs are removed after the hook succeeds. Hook
// failures fail closed with a typed error carrying `code` and `cause` and
// never mutate local registry state.
// ---------------------------------------------------------------------------

let blobUrlCounter = 0;

function mintBlobUrlId() {
  // Uniqueness within the process is enough (the counter is monotonic);
  // no clock read is needed, keeping the module free of ambient globals.
  blobUrlCounter += 1;
  const rand = Math.random().toString(36).slice(2, 10);
  return blobUrlCounter.toString(36) + '-' + rand + '-' + Math.random().toString(36).slice(2, 6);
}

function isBlobLike(value) {
  if (!value || (typeof value !== 'object' && typeof value !== 'function')) return false;
  if (typeof value.size !== 'number' || typeof value.type !== 'string') return false;
  return typeof value.arrayBuffer === 'function' || typeof value.text === 'function' || typeof value.slice === 'function';
}

export function createBlobUrlRegistry(options) {
  const opts = options && typeof options === 'object' ? options : {};
  const platform = opts.platform && typeof opts.platform === 'object' ? opts.platform : null;
  const registerHook = typeof opts.registerBlobUrl === 'function'
    ? opts.registerBlobUrl
    : (platform && typeof platform.registerBlobUrl === 'function' ? platform.registerBlobUrl : null);
  const revokeHook = typeof opts.revokeBlobUrl === 'function'
    ? opts.revokeBlobUrl
    : (platform && typeof platform.revokeBlobUrl === 'function' ? platform.revokeBlobUrl : null);
  const resolveHook = typeof opts.resolveBlobUrl === 'function'
    ? opts.resolveBlobUrl
    : (platform && typeof platform.resolveBlobUrl === 'function' ? platform.resolveBlobUrl : null);
  const origin = typeof opts.origin === 'string' && opts.origin ? opts.origin : null;
  const store = new Map();

  function createObjectURL(blob) {
    if (!isBlobLike(blob)) {
      throw new TypeError('URL.createObjectURL requires a Blob argument');
    }
    const id = mintBlobUrlId();
    const url = origin ? 'blob:' + origin + '/' + id : 'blob:nodedata:' + id;
    if (registerHook) {
      try {
        registerHook(url, blob);
      } catch (err) {
        throw new URLHostError('ERR_BLOB_REGISTER_HOOK_FAILED', 'registerBlobUrl hook failed', { cause: err });
      }
    }
    store.set(url, blob);
    return url;
  }

  function revokeObjectURL(url) {
    if (typeof url === 'symbol') {
      throw new TypeError('Cannot convert a Symbol value to a string');
    }
    const text = String(url == null ? '' : url);
    if (revokeHook) {
      try {
        revokeHook(text);
      } catch (err) {
        throw new URLHostError('ERR_BLOB_REVOKE_HOOK_FAILED', 'revokeBlobUrl hook failed', { cause: err });
      }
    }
    store.delete(text);
  }

  function resolveBlobUrl(url) {
    const text = String(url == null ? '' : url);
    if (store.has(text)) return store.get(text);
    if (resolveHook) {
      try {
        return resolveHook(text) || null;
      } catch (err) {
        throw new URLHostError('ERR_BLOB_RESOLVE_HOOK_FAILED', 'resolveBlobUrl hook failed', { cause: err });
      }
    }
    return null;
  }

  function hasBlobUrl(url) {
    return resolveBlobUrl(url) !== null;
  }

  function clear() {
    for (const url of [...store.keys()]) revokeObjectURL(url);
  }

  return { createObjectURL, revokeObjectURL, resolveBlobUrl, hasBlobUrl, clear, store };
}

/**
 * Build a VURL constructor bound to one blob registry (and, optionally, one
 * registry shared with fetch wrappers through the same options).
 * The returned class is what `createAirWebHost` installs as `window.URL`
 * when no realm/injected constructor is available.
 */
export function createURLConstructor(options) {
  const opts = options && typeof options === 'object' ? options : {};
  const registry = opts.blobRegistry && typeof opts.blobRegistry === 'object' && typeof opts.blobRegistry.createObjectURL === 'function'
    ? opts.blobRegistry
    : createBlobUrlRegistry(opts);

  class BoundURL extends VURL {
    static createObjectURL(blob) {
      return registry.createObjectURL(blob);
    }

    static revokeObjectURL(url) {
      registry.revokeObjectURL(url);
    }

    static parse(input, base) {
      // The bound class is installed as the realm URL, so parse() must
      // return instances of it (games check instanceof against it).
      // Missing/Symbol arguments and throwing conversions/getters throw;
      // genuine URL parse failures return null.
      if (arguments.length === 0) {
        throw new TypeError('Failed to execute parse on URL: 1 argument required, but only 0 present.');
      }
      const hasBase = arguments.length >= 2 && base !== undefined;
      const inputText = input instanceof VURL ? input.href : toDomString(input);
      if (hasBase) {
        const baseText = base instanceof VURL ? base.href : toDomString(base);
        if (parseUrl(baseText) === null) return null;
        const resolved = resolveUrl(inputText, baseText);
        if (resolved === null || parseUrl(resolved) === null) return null;
        return new BoundURL(resolved);
      }
      return parseUrl(inputText) === null ? null : new BoundURL(inputText);
    }
  }
  Object.defineProperty(BoundURL, 'name', { value: 'URL' });
  return { URL: BoundURL, blobRegistry: registry };
}
