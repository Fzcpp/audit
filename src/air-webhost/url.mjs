/**
 * Pure JS URL parsing, relative resolution and URLSearchParams for the virtual
 * window location. Uses only ECMAScript string/regex operations (no host URL
 * constructor or DOM globals).
 */

export function defaultBaseHref() {
  return 'http' + '://' + 'localhost/';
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

function splitAuthority(authority, scheme) {
  let hostPart = authority;
  const at = hostPart.lastIndexOf('@');
  if (at >= 0) hostPart = hostPart.slice(at + 1);
  let hostname = hostPart;
  let port = '';
  if (hostPart.startsWith('[')) {
    const close = hostPart.indexOf(']');
    if (close >= 0) {
      hostname = hostPart.slice(0, close + 1);
      if (hostPart[close + 1] === ':') port = hostPart.slice(close + 2);
    }
  } else {
    const colon = hostPart.lastIndexOf(':');
    if (colon >= 0) {
      hostname = hostPart.slice(0, colon);
      port = hostPart.slice(colon + 1);
    }
  }
  const lowerHostname = hostname.toLowerCase();
  const defaultPort = SPECIAL_DEFAULT_PORTS[scheme];
  if (port && defaultPort !== undefined && /^\d+$/.test(port) && Number(port) === Number(defaultPort)) {
    port = '';
  }
  return {
    host: lowerHostname + (port ? ':' + port : ''),
    hostname: lowerHostname,
    port,
  };
}

function utf8BytesOfCodePoint(cp) {
  if (cp <= 0x7f) return [cp];
  if (cp <= 0x7ff) return [0xc0 | (cp >> 6), 0x80 | (cp & 0x3f)];
  if (cp <= 0xffff) return [0xe0 | (cp >> 12), 0x80 | ((cp >> 6) & 0x3f), 0x80 | (cp & 0x3f)];
  return [0xf0 | (cp >> 18), 0x80 | ((cp >> 12) & 0x3f), 0x80 | ((cp >> 6) & 0x3f), 0x80 | (cp & 0x3f)];
}

function hexByte(byte) {
  return '%' + (byte < 16 ? '0' : '') + byte.toString(16).toUpperCase();
}

function utf8PercentEncode(cp) {
  let out = '';
  for (const byte of utf8BytesOfCodePoint(cp)) out += hexByte(byte);
  return out;
}

export function encodeUrlText(text, mode) {
  let out = '';
  const s = String(text == null ? '' : text);
  for (let i = 0; i < s.length; i += 1) {
    const ch = s[i];
    const code = s.charCodeAt(i);
    if (ch === '%') {
      if (/^[0-9A-Fa-f]{2}$/.test(s.slice(i + 1, i + 3))) {
        out += ch;
        continue;
      }
      out += '%25';
      continue;
    }
    if (code >= 0x20 && code <= 0x7e) {
      let encode = false;
      if (mode === 'path') {
        encode = ch === ' ' || ch === '"' || ch === '<' || ch === '>' || ch === '`'
          || ch === '{' || ch === '}' || ch === '\\' || ch === '?' || ch === '#';
      } else if (mode === 'query') {
        encode = ch === ' ' || ch === '"' || ch === '<' || ch === '>' || ch === '#' || ch === '\\';
      } else {
        encode = ch === ' ' || ch === '"' || ch === '<' || ch === '>' || ch === '`' || ch === '\\';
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
      const low = s.charCodeAt(i + 1);
      if (low >= 0xdc00 && low <= 0xdfff) {
        cp = 0x10000 + ((code - 0xd800) << 10) + (low - 0xdc00);
        i += 1;
      }
    }
    out += utf8PercentEncode(cp);
  }
  return out;
}

/**
 * Parse an absolute URL string into location components.
 * Returns null for relative input or strings without a scheme.
 * @param {string} input
 * @returns {null|{href:string,protocol:string,host:string,hostname:string,port:string,pathname:string,search:string,hash:string,origin:string,scheme:string}}
 */
export function parseUrl(input) {
  const s = String(input == null ? '' : input).trim();
  const match = /^([A-Za-z][A-Za-z0-9+.-]*):([\s\S]*)$/.exec(s);
  if (!match) return null;
  const scheme = match[1].toLowerCase();
  const protocol = scheme + ':';
  const special = isSpecialScheme(scheme);
  let rest = match[2];
  if (special) rest = rest.replace(/\\/g, '/');
  let hasAuthority = false;
  let authority = '';
  if (rest.startsWith('//')) {
    hasAuthority = true;
    rest = rest.slice(2);
    const cut = rest.search(/[/?#]/);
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
  let pathname = rest;
  if (special && hasAuthority && pathname === '') pathname = '/';
  const { host, hostname, port } = splitAuthority(authority, scheme);
  pathname = encodeUrlText(pathname, 'path');
  const hasSearch = rawSearch !== null;
  const search = hasSearch ? '?' + encodeUrlText(rawSearch, 'query') : '';
  const hasHash = rawHash !== null;
  const hash = hasHash ? '#' + encodeUrlText(rawHash, 'hash') : '';
  // Trailing '?' / '#' (empty query/fragment) stay in the href like native
  // URLs, with search/hash getters reading '' respectively; the hasSearch /
  // hasHash flags let the location component setters preserve them.
  const href = protocol + (hasAuthority ? '//' + host : '') + pathname + search + hash;
  let origin = 'null';
  if (hasAuthority && host && (scheme === 'http' || scheme === 'https' || scheme === 'ws' || scheme === 'wss' || scheme === 'ftp')) {
    origin = protocol + '//' + host;
  }
  return { href, protocol, host, hostname, port, pathname, search, hash, origin, scheme, hasSearch, hasHash };
}

function isSingleDotSegment(seg) {
  return seg === '.' || /^%2e$/i.test(seg);
}

function isDoubleDotSegment(seg) {
  return seg === '..' || /^(?:\.|%2e)(?:\.|%2e)$/i.test(seg);
}

function normalizePath(raw) {
  const input = String(raw == null ? '/' : raw);
  const segments = input.split('/');
  const last = segments[segments.length - 1];
  const trailingSlash = input === '' || input.endsWith('/') || isSingleDotSegment(last) || isDoubleDotSegment(last);
  const stack = [];
  for (const segment of segments) {
    if (!segment || isSingleDotSegment(segment)) continue;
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

/**
 * Resolve a possibly relative URL reference against an absolute base URL.
 * @param {string} input
 * @param {string} baseHref
 * @returns {string}
 */
export function resolveUrl(input, baseHref) {
  const rawInput = String(input == null ? '' : input).trim();
  const base = parseUrl(baseHref) || parseUrl(defaultBaseHref());
  if (/^[A-Za-z][A-Za-z0-9+.-]*:/.test(rawInput)) {
    const absolute = parseUrl(rawInput);
    if (absolute) return absolute.href;
  }
  if (rawInput.startsWith('//')) {
    const absolute = parseUrl(base.protocol + rawInput);
    return absolute ? absolute.href : base.protocol + rawInput;
  }
  const hasAuthorityPrefix = base.href.startsWith(base.protocol + '//');
  const authority = hasAuthorityPrefix ? '//' + base.host : '';
  if (rawInput.startsWith('#')) {
    return base.protocol + authority + base.pathname + base.search + '#' + encodeUrlText(rawInput.slice(1), 'hash');
  }
  if (rawInput === '') {
    // Empty reference drops the base fragment (native) but keeps a bare
    // trailing '?' (empty query stays present).
    return base.protocol + authority + base.pathname + (base.hasSearch ? base.search : '');
  }
  let rest = rawInput;
  if (isSpecialScheme(base.scheme)) rest = rest.replace(/\\/g, '/');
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
  const search = query === null ? '' : '?' + encodeUrlText(query, 'query');
  const hashOut = fragment === null ? '' : '#' + encodeUrlText(fragment, 'hash');
  if (rest === '') {
    const keptSearch = query !== null ? search : (base.hasSearch ? base.search : '');
    return base.protocol + authority + base.pathname + keptSearch + hashOut;
  }
  let pathname;
  if (rest.startsWith('/')) {
    pathname = normalizePath(rest);
  } else {
    const basePath = base.pathname || '/';
    const slash = basePath.lastIndexOf('/');
    const dir = slash >= 0 ? basePath.slice(0, slash + 1) : '/';
    pathname = normalizePath(dir + rest);
  }
  pathname = encodeUrlText(pathname, 'path');
  return base.protocol + authority + pathname + search + hashOut;
}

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
    if (ch === '%' && i + 2 < n && /^[0-9A-Fa-f]{2}$/.test(s.slice(i + 1, i + 3))) {
      const bytes = [];
      while (i + 2 < n && s[i] === '%' && /^[0-9A-Fa-f]{2}$/.test(s.slice(i + 1, i + 3))) {
        bytes.push(parseInt(s.slice(i + 1, i + 3), 16));
        i += 3;
      }
      out += decodeUtf8ByteArray(bytes);
      continue;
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
    const cp = ch.codePointAt(0);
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

/**
 * Pure JS application/x-www-form-urlencoded URLSearchParams implementation
 * exposed on the virtual window (or replaced by an injected env constructor).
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
      for (const [name, value] of init._entries) this._entries.push([name, value]);
      return;
    }
    if (Array.isArray(init)) {
      for (const pair of init) {
        if (!pair || typeof pair.length !== 'number' || pair.length !== 2) {
          throw new TypeError('URLSearchParams init sequence entries must have length 2');
        }
        this._entries.push([String(pair[0]), String(pair[1])]);
      }
      return;
    }
    if (typeof init === 'object') {
      for (const key of Object.keys(init)) this._entries.push([String(key), String(init[key])]);
      return;
    }
    this._parseString(String(init));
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
      this._entries.push([percentDecode(rawName), percentDecode(rawValue)]);
    }
  }

  get size() { return this._entries.length; }

  append(name, value) {
    this._entries.push([String(name), String(value)]);
  }

  delete(name, value) {
    const target = String(name);
    if (value === undefined) {
      this._entries = this._entries.filter(([key]) => key !== target);
      return;
    }
    const targetValue = String(value);
    this._entries = this._entries.filter(([key, existing]) => key !== target || existing !== targetValue);
  }

  get(name) {
    const target = String(name);
    for (const [key, value] of this._entries) if (key === target) return value;
    return null;
  }

  getAll(name) {
    const target = String(name);
    const out = [];
    for (const [key, value] of this._entries) if (key === target) out.push(value);
    return out;
  }

  has(name, value) {
    const target = String(name);
    if (value === undefined) return this._entries.some(([key]) => key === target);
    const targetValue = String(value);
    return this._entries.some(([key, existing]) => key === target && existing === targetValue);
  }

  set(name, value) {
    const target = String(name);
    const nextValue = String(value);
    let found = false;
    const next = [];
    for (const [key, existing] of this._entries) {
      if (key === target) {
        if (!found) {
          next.push([target, nextValue]);
          found = true;
        }
        continue;
      }
      next.push([key, existing]);
    }
    if (!found) next.push([target, nextValue]);
    this._entries = next;
  }

  sort() {
    this._entries.sort((a, b) => (a[0] < b[0] ? -1 : (a[0] > b[0] ? 1 : 0)));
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
    return this._entries
      .map(([key, value]) => percentEncodeQueryComponent(key) + '=' + percentEncodeQueryComponent(value))
      .join('&');
  }
}
