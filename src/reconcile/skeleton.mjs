// Pure-JS HTML fragment tokenizer/parser, template plan compiler and shape keys.
// Zero host/runtime dependencies (no builtin module imports, no DOM, no script execution).

export const VOID_TAGS = new Set([
  'area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta',
  'param', 'source', 'track', 'wbr',
]);

export const RAW_TEXT_TAGS = new Set(['script', 'style', 'textarea', 'title']);

const RC_DATA_TAGS = new Set(['textarea', 'title']);
const SVG_TAGS = new Set([
  'svg', 'path', 'rect', 'circle', 'ellipse', 'line', 'polyline', 'polygon', 'g', 'text', 'tspan',
  'defs', 'lineargradient', 'radialgradient', 'stop', 'clippath', 'mask', 'pattern', 'use', 'symbol',
  'foreignobject', 'filter', 'fegaussianblur', 'marker', 'desc',
]);
const TABLE_TAGS = new Set([
  'table', 'thead', 'tbody', 'tfoot', 'tr', 'td', 'th', 'caption', 'colgroup',
]);

const P_CLOSERS = new Set([
  'address', 'article', 'aside', 'blockquote', 'center', 'details', 'dialog', 'dir',
  'div', 'dl', 'fieldset', 'figcaption', 'figure', 'footer', 'form', 'h1', 'h2', 'h3',
  'h4', 'h5', 'h6', 'header', 'hgroup', 'hr', 'listing', 'main', 'menu', 'nav', 'ol',
  'p', 'plaintext', 'pre', 'search', 'section', 'summary', 'table', 'ul', 'xmp',
]);

const BUTTON_SCOPE_BOUNDARY_TAGS = new Set([
  'applet', 'caption', 'html', 'table', 'td', 'th', 'marquee', 'object', 'template', 'button',
]);

function impliesClose(openTag, topTag) {
  if (openTag === 'li') return topTag === 'li';
  if (P_CLOSERS.has(openTag)) return topTag === 'p';
  if (openTag === 'tr') return topTag === 'tr' || topTag === 'td' || topTag === 'th';
  if (openTag === 'td' || openTag === 'th') return topTag === 'td' || topTag === 'th';
  if (openTag === 'option') return topTag === 'option';
  return false;
}

const M0_MARKER_RE = /^__M0_EXPR_(\d+)__$/;
const SIMPLE_PATH_RE = /^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*$/;

// ---------------------------------------------------------------------------
// small deterministic helpers

function codeUnitCompare(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

function isAsciiAlpha(code) {
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
}

function isSpaceCode(code) {
  return code === 32 || code === 9 || code === 10 || code === 13 || code === 12;
}

// ---------------------------------------------------------------------------
// SHA-256 (pure JS, UTF-8 input) for shape keys and fingerprints

const SHA256_K = [
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
];

function utf8Encode(input) {
  const s = String(input);
  const out = [];
  for (let i = 0; i < s.length; i += 1) {
    let cp = s.charCodeAt(i);
    if (cp >= 0xd800 && cp <= 0xdbff && i + 1 < s.length) {
      const low = s.charCodeAt(i + 1);
      if (low >= 0xdc00 && low <= 0xdfff) {
        cp = 0x10000 + ((cp - 0xd800) << 10) + (low - 0xdc00);
        i += 1;
      } else {
        cp = 0xfffd;
      }
    } else if (cp >= 0xd800 && cp <= 0xdfff) {
      cp = 0xfffd;
    }
    if (cp <= 0x7f) {
      out.push(cp);
    } else if (cp <= 0x7ff) {
      out.push(0xc0 | (cp >> 6), 0x80 | (cp & 0x3f));
    } else if (cp <= 0xffff) {
      out.push(0xe0 | (cp >> 12), 0x80 | ((cp >> 6) & 0x3f), 0x80 | (cp & 0x3f));
    } else {
      out.push(
        0xf0 | (cp >> 18),
        0x80 | ((cp >> 12) & 0x3f),
        0x80 | ((cp >> 6) & 0x3f),
        0x80 | (cp & 0x3f),
      );
    }
  }
  return Uint8Array.from(out);
}

function rotr(x, n) {
  return (x >>> n) | (x << (32 - n));
}

export function sha256Hex(input) {
  const bytes = utf8Encode(input);
  const len = bytes.length;
  const paddedLen = (((len + 9) + 63) >> 6) << 6;
  const data = new Uint8Array(paddedLen);
  data.set(bytes);
  data[len] = 0x80;
  const bitLen = len * 8;
  const hi = Math.floor(bitLen / 4294967296) >>> 0;
  const lo = bitLen >>> 0;
  data[paddedLen - 8] = (hi >>> 24) & 0xff;
  data[paddedLen - 7] = (hi >>> 16) & 0xff;
  data[paddedLen - 6] = (hi >>> 8) & 0xff;
  data[paddedLen - 5] = hi & 0xff;
  data[paddedLen - 4] = (lo >>> 24) & 0xff;
  data[paddedLen - 3] = (lo >>> 16) & 0xff;
  data[paddedLen - 2] = (lo >>> 8) & 0xff;
  data[paddedLen - 1] = lo & 0xff;

  let h0 = 0x6a09e667;
  let h1 = 0xbb67ae85;
  let h2 = 0x3c6ef372;
  let h3 = 0xa54ff53a;
  let h4 = 0x510e527f;
  let h5 = 0x9b05688c;
  let h6 = 0x1f83d9ab;
  let h7 = 0x5be0cd19;

  const w = new Uint32Array(64);
  for (let off = 0; off < paddedLen; off += 64) {
    for (let i = 0; i < 16; i += 1) {
      const p = off + i * 4;
      w[i] = ((data[p] << 24) | (data[p + 1] << 16) | (data[p + 2] << 8) | data[p + 3]) >>> 0;
    }
    for (let i = 16; i < 64; i += 1) {
      const s0 = (rotr(w[i - 15], 7) ^ rotr(w[i - 15], 18) ^ (w[i - 15] >>> 3)) >>> 0;
      const s1 = (rotr(w[i - 2], 17) ^ rotr(w[i - 2], 19) ^ (w[i - 2] >>> 10)) >>> 0;
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }
    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;
    let f = h5;
    let g = h6;
    let h = h7;
    for (let i = 0; i < 64; i += 1) {
      const S1 = (rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25)) >>> 0;
      const ch = ((e & f) ^ (~e & g)) >>> 0;
      const t1 = (h + S1 + ch + SHA256_K[i] + w[i]) >>> 0;
      const S0 = (rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22)) >>> 0;
      const maj = ((a & b) ^ (a & c) ^ (b & c)) >>> 0;
      const t2 = (S0 + maj) >>> 0;
      h = g;
      g = f;
      f = e;
      e = (d + t1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (t1 + t2) >>> 0;
    }
    h0 = (h0 + a) >>> 0;
    h1 = (h1 + b) >>> 0;
    h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0;
    h5 = (h5 + f) >>> 0;
    h6 = (h6 + g) >>> 0;
    h7 = (h7 + h) >>> 0;
  }

  const parts = [h0, h1, h2, h3, h4, h5, h6, h7];
  let out = '';
  for (const word of parts) {
    out += (word >>> 0).toString(16).padStart(8, '0');
  }
  return out;
}

// ---------------------------------------------------------------------------
// HTML entities (static template text / attribute values only; slot values stay raw)

const NAMED_ENTITIES = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: '\u00a0',
  copy: '\u00a9', reg: '\u00ae', trade: '\u2122', hellip: '\u2026',
  mdash: '\u2014', ndash: '\u2013', laquo: '\u00ab', raquo: '\u00bb',
  lsquo: '\u2018', rsquo: '\u2019', ldquo: '\u201c', rdquo: '\u201d',
  bull: '\u2022', middot: '\u00b7', times: '\u00d7', divide: '\u00f7',
  plusmn: '\u00b1', deg: '\u00b0', micro: '\u00b5', para: '\u00b6', sect: '\u00a7',
  cent: '\u00a2', pound: '\u00a3', yen: '\u00a5', euro: '\u20ac',
  frac12: '\u00bd', frac14: '\u00bc', frac34: '\u00be', sup2: '\u00b2', sup3: '\u00b3',
  larr: '\u2190', uarr: '\u2191', rarr: '\u2192', darr: '\u2193',
  hearts: '\u2665', spades: '\u2660', clubs: '\u2663', diamonds: '\u2666', check: '\u2713',
};

const ENTITY_RE = /&(#[xX][0-9a-fA-F]+|#[0-9]+|[A-Za-z][A-Za-z0-9]+);/g;

function codePointText(cp) {
  if (!Number.isFinite(cp) || cp <= 0 || cp > 0x10ffff) return '\ufffd';
  if (cp >= 0xd800 && cp <= 0xdfff) return '\ufffd';
  if (cp <= 0xffff) return String.fromCharCode(cp);
  const v = cp - 0x10000;
  return String.fromCharCode(0xd800 + (v >> 10), 0xdc00 + (v & 0x3ff));
}

export function decodeHtmlEntities(input) {
  const s = String(input == null ? '' : input);
  if (s.indexOf('&') === -1) return s;
  return s.replace(ENTITY_RE, (whole, body) => {
    if (body[0] === '#') {
      const isHex = body[1] === 'x' || body[1] === 'X';
      const digits = isHex ? body.slice(2) : body.slice(1);
      const cp = parseInt(digits, isHex ? 16 : 10);
      return codePointText(cp);
    }
    if (Object.prototype.hasOwnProperty.call(NAMED_ENTITIES, body)) return NAMED_ENTITIES[body];
    return whole;
  });
}

// ---------------------------------------------------------------------------
// interpolation scanning & HTML tokenizer

const REGEX_ALLOWED_KEYWORDS = new Set([
  'return', 'typeof', 'case', 'void', 'delete', 'in', 'of', 'instanceof', 'new',
  'yield', 'await', 'else', 'do', 'throw',
]);
const MULTI_PUNCT = [
  '>>>=', '===', '!==', '**=', '&&=', '||=', '??=', '>>>', '<<=', '>>=',
  '...', '=>', '==', '!=', '<=', '>=', '&&', '||', '??', '?.', '++', '--',
  '+=', '-=', '*=', '/=', '%=', '&=', '|=', '^=', '**', '<<', '>>',
];

function isIdentStartCode(code) {
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code === 95 || code === 36 || code > 127;
}

function isIdentPartCode(code) {
  return isIdentStartCode(code) || (code >= 48 && code <= 57);
}

function scanQuotedString(s, start, end) {
  const quote = s[start];
  let i = start + 1;
  while (i < end) {
    const code = s.charCodeAt(i);
    if (code === 92) {
      i += 2;
      continue;
    }
    if (s[i] === quote) return i + 1;
    if (code === 10 || code === 13) return -1;
    i += 1;
  }
  return -1;
}

function scanRegexLiteral(s, start, end) {
  let i = start + 1;
  let inClass = false;
  while (i < end) {
    const code = s.charCodeAt(i);
    if (code === 10 || code === 13) return -1;
    if (code === 92) {
      i += 2;
      continue;
    }
    const ch = s[i];
    if (ch === '[') inClass = true;
    else if (ch === ']') inClass = false;
    else if (ch === '/' && !inClass) {
      i += 1;
      while (i < end && /[A-Za-z]/.test(s[i])) i += 1;
      return i;
    }
    i += 1;
  }
  return -1;
}

function regexAllowedAfter(prevKind, prevVal) {
  if (!prevKind) return true;
  if (prevKind === 'num' || prevKind === 'string' || prevKind === 'template' || prevKind === 'regex') return false;
  if (prevKind === 'ident') return REGEX_ALLOWED_KEYWORDS.has(prevVal);
  if (prevKind === 'punct') {
    if (prevVal === ')' || prevVal === ']' || prevVal === '++' || prevVal === '--') return false;
    return true;
  }
  return true;
}

function scanTemplateLiteral(s, start, end) {
  let i = start + 1;
  while (i < end) {
    const code = s.charCodeAt(i);
    if (code === 92) {
      i += 2;
      continue;
    }
    if (code === 96) return i + 1;
    if (code === 36 && s[i + 1] === '{') {
      const r = scanJsBraces(s, i + 2, end);
      if (!r.ok) return -1;
      i = r.end;
      continue;
    }
    i += 1;
  }
  return -1;
}

function scanJsBraces(s, from, end) {
  let depth = 1;
  let parenDepth = 0;
  let bracketDepth = 0;
  let i = from;
  let prevKind = null;
  let prevVal = null;
  while (i < end) {
    const ch = s[i];
    const code = s.charCodeAt(i);
    if (isSpaceCode(code)) {
      i += 1;
      continue;
    }
    if (ch === '/' && s[i + 1] === '/') {
      i += 2;
      while (i < end) {
        const c = s.charCodeAt(i);
        if (c === 10 || c === 13) break;
        i += 1;
      }
      continue;
    }
    if (ch === '/' && s[i + 1] === '*') {
      const close = s.indexOf('*/', i + 2);
      if (close === -1 || close + 2 > end) return { ok: false, reason: 'unterminated-comment' };
      i = close + 2;
      continue;
    }
    if (ch === "'" || ch === '"') {
      const next = scanQuotedString(s, i, end);
      if (next === -1) return { ok: false, reason: 'unterminated-string' };
      i = next;
      prevKind = 'string';
      prevVal = null;
      continue;
    }
    if (code === 96) {
      const next = scanTemplateLiteral(s, i, end);
      if (next === -1) return { ok: false, reason: 'unterminated-template' };
      i = next;
      prevKind = 'template';
      prevVal = null;
      continue;
    }
    if (ch === '/' && regexAllowedAfter(prevKind, prevVal)) {
      const next = scanRegexLiteral(s, i, end);
      if (next === -1) return { ok: false, reason: 'unterminated-regex' };
      i = next;
      prevKind = 'regex';
      prevVal = null;
      continue;
    }
    if (ch === '<' && s[i + 1] === '/') {
      return { ok: false, reason: 'html-close-tag-in-expression' };
    }
    if (ch === '(') {
      parenDepth += 1;
      i += 1;
      prevKind = 'punct';
      prevVal = '(';
      continue;
    }
    if (ch === ')') {
      parenDepth -= 1;
      if (parenDepth < 0) return { ok: false, reason: 'unbalanced-parenthesis' };
      i += 1;
      prevKind = 'punct';
      prevVal = ')';
      continue;
    }
    if (ch === '[') {
      bracketDepth += 1;
      i += 1;
      prevKind = 'punct';
      prevVal = '[';
      continue;
    }
    if (ch === ']') {
      bracketDepth -= 1;
      if (bracketDepth < 0) return { ok: false, reason: 'unbalanced-bracket' };
      i += 1;
      prevKind = 'punct';
      prevVal = ']';
      continue;
    }
    if (ch === '{') {
      depth += 1;
      i += 1;
      prevKind = 'punct';
      prevVal = '{';
      continue;
    }
    if (ch === '}') {
      depth -= 1;
      i += 1;
      if (depth === 0) {
        if (parenDepth !== 0) return { ok: false, reason: 'unbalanced-parenthesis' };
        if (bracketDepth !== 0) return { ok: false, reason: 'unbalanced-bracket' };
        return { ok: true, end: i };
      }
      prevKind = 'punct';
      prevVal = '}';
      continue;
    }
    if (isIdentStartCode(code)) {
      const st = i;
      i += 1;
      while (i < end && isIdentPartCode(s.charCodeAt(i))) i += 1;
      const word = s.slice(st, i);
      const wasProperty = prevKind === 'punct' && (prevVal === '.' || prevVal === '?.');
      prevKind = 'ident';
      prevVal = wasProperty ? '' : word;
      continue;
    }
    if (code >= 48 && code <= 57) {
      i += 1;
      while (i < end) {
        const c = s.charCodeAt(i);
        if ((c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95 || c === 46) i += 1;
        else break;
      }
      prevKind = 'num';
      prevVal = null;
      continue;
    }
    let matched = null;
    for (const punct of MULTI_PUNCT) {
      if (s.startsWith(punct, i) && i + punct.length <= end) {
        matched = punct;
        break;
      }
    }
    if (matched) {
      i += matched.length;
      prevKind = 'punct';
      prevVal = matched;
    } else {
      i += 1;
      prevKind = 'punct';
      prevVal = ch;
    }
  }
  return { ok: false, reason: 'unterminated-interpolation' };
}

function scanInterpolation(s, start) {
  const r = scanJsBraces(s, start + 2, s.length);
  if (!r.ok) return r;
  const expr = s.slice(start + 2, r.end - 1);
  if (!expr.trim()) return { ok: false, reason: 'empty-interpolation' };
  return { ok: true, end: r.end, expr };
}

function skipM0Marker(s, start) {
  if (!s.startsWith('__M0_EXPR_', start)) return -1;
  let j = start + '__M0_EXPR_'.length;
  const ds = j;
  while (j < s.length && s.charCodeAt(j) >= 48 && s.charCodeAt(j) <= 57) j += 1;
  if (j === ds) return -1;
  if (!s.startsWith('__', j)) return -1;
  return j + 2;
}

function scanCommentToken(s, start) {
  const n = s.length;
  let j = start + 4;
  if (j < n && s[j] === '>') return { end: j + 1, data: '' };
  if (j < n && s[j] === '-' && s[j + 1] === '>') return { end: j + 2, data: '' };
  let data = '';
  while (j < n) {
    if (s[j] !== '-') {
      data += s[j];
      j += 1;
      continue;
    }
    if (j + 1 >= n) return { end: n, data };
    if (s[j + 1] !== '-') {
      data += '-';
      j += 1;
      continue;
    }
    let k = j + 2;
    while (k < n) {
      if (s[k] === '>') return { end: k + 1, data };
      if (s[k] === '!') {
        if (s[k + 1] === '>') return { end: k + 2, data };
        if (k + 1 >= n) return { end: n, data };
        data += '--!';
        j = k + 1;
        break;
      }
      if (s[k] === '-') {
        data += '-';
        k += 1;
        continue;
      }
      data += '--';
      j = k;
      break;
    }
    if (k >= n) return { end: n, data };
  }
  return { end: n, data };
}

function scanBogusCommentToken(s, start, dataStart) {
  const gt = s.indexOf('>', dataStart);
  const end = gt === -1 ? s.length : gt + 1;
  return { end, data: s.slice(dataStart, gt === -1 ? s.length : gt) };
}

function scanLfCharRefEnd(s, start) {
  const n = s.length;
  if (s[start] !== '&' || s[start + 1] !== '#') return -1;
  let j = start + 2;
  let isHex = false;
  if (j < n && (s[j] === 'x' || s[j] === 'X')) {
    isHex = true;
    j += 1;
  }
  const digitsStart = j;
  while (j < n) {
    const c = s.charCodeAt(j);
    const ok = isHex
      ? ((c >= 48 && c <= 57) || (c >= 65 && c <= 70) || (c >= 97 && c <= 102))
      : (c >= 48 && c <= 57);
    if (!ok) break;
    j += 1;
  }
  if (j === digitsStart) return -1;
  let firstNonZero = digitsStart;
  while (firstNonZero < j && s[firstNonZero] === '0') firstNonZero += 1;
  const significant = s.slice(firstNonZero, j);
  const isTen = isHex ? (significant === 'a' || significant === 'A') : significant === '10';
  if (!isTen) return -1;
  return s[j] === ';' ? j + 1 : j;
}

const TEMPLATE_KEEP_INSERTION_MODE_TAGS = new Set(['col', 'link', 'meta', 'script', 'style']);

export function commentDataFromRaw(raw) {
  const s = String(raw == null ? '' : raw);
  if (s.startsWith('<!--')) return scanCommentToken(s, 0).data;
  if (s.startsWith('<?')) return s.slice(1, s.endsWith('>') ? -1 : undefined);
  if (s.startsWith('<!')) return s.slice(2, s.endsWith('>') ? -1 : undefined);
  if (s.startsWith('</')) return s.slice(2, s.endsWith('>') ? -1 : undefined);
  return s;
}

function findRawTextClose(s, lower, tag, from) {
  const needle = `</${tag}`;
  let pos = from;
  while (pos < s.length) {
    const idx = lower.indexOf(needle, pos);
    if (idx === -1) return -1;
    const after = idx + needle.length;
    if (after >= s.length) return idx;
    const code = s.charCodeAt(after);
    if (isSpaceCode(code) || s[after] === '>' || s[after] === '/') return idx;
    pos = after;
  }
  return -1;
}

export function tokenizeHtml(input, options = {}) {
  const rawInput = String(input == null ? '' : input);
  const s = options.normalizeNewlines === false || rawInput.indexOf('\r') === -1
    ? rawInput
    : rawInput.replace(/\r\n?/g, '\n');
  const n = s.length;
  const lower = s.toLowerCase();
  const interpolate = options.interpolate !== false;
  const flags = options.flags || null;
  const markMalformed = (reason) => {
    if (!flags) return;
    flags.malformedInterpolation = true;
    if (!flags.malformedInterpolationReason) flags.malformedInterpolationReason = reason || 'malformed-interpolation';
  };
  const tokens = [];
  const pushText = (text) => {
    if (!text) return;
    const last = tokens[tokens.length - 1];
    if (last && last.type === 'text') last.text += text;
    else tokens.push({ type: 'text', text });
  };
  let i = 0;

  while (i < n) {
    if (interpolate && s[i] === '$' && s[i + 1] === '{') {
      const r = scanInterpolation(s, i);
      if (r.ok) {
        pushText(s.slice(i, r.end));
        i = r.end;
        continue;
      }
      markMalformed(r.reason);
      pushText('$');
      i += 1;
      continue;
    }
    if (s[i] !== '<') {
      const nextLt = s.indexOf('<', i);
      const end = nextLt === -1 ? n : nextLt;
      pushText(s.slice(i, end));
      i = end;
      continue;
    }

    if (s.startsWith('<!--', i)) {
      const c = scanCommentToken(s, i);
      tokens.push({ type: 'comment', raw: s.slice(i, c.end), data: c.data, text: c.data });
      i = c.end;
      continue;
    }

    if (s.startsWith('<!', i)) {
      if (s.slice(i + 2, i + 9).toLowerCase() === 'doctype') {
        const gt = s.indexOf('>', i + 9);
        const end = gt === -1 ? n : gt + 1;
        tokens.push({ type: 'decl', raw: s.slice(i, end) });
        i = end;
        continue;
      }
      const b = scanBogusCommentToken(s, i, i + 2);
      tokens.push({ type: 'comment', raw: s.slice(i, b.end), data: b.data, text: b.data });
      i = b.end;
      continue;
    }

    if (s.startsWith('<?', i)) {
      const b = scanBogusCommentToken(s, i, i + 1);
      tokens.push({ type: 'comment', raw: s.slice(i, b.end), data: b.data, text: b.data });
      i = b.end;
      continue;
    }

    if (s.startsWith('</', i)) {
      if (i + 2 >= n) {
        pushText('</');
        i = n;
        continue;
      }
      if (s[i + 2] === '>') {
        i += 3;
        continue;
      }
      if (!isAsciiAlpha(s.charCodeAt(i + 2))) {
        const b = scanBogusCommentToken(s, i, i + 2);
        tokens.push({ type: 'comment', raw: s.slice(i, b.end), data: b.data, text: b.data });
        i = b.end;
        continue;
      }
      const gt = s.indexOf('>', i + 3);
      if (gt === -1) { // EOF inside an end tag: discard the incomplete end tag (Chrome).
        i = n;
        continue;
      }
      let j = i + 2;
      while (j < n && !isSpaceCode(s.charCodeAt(j)) && s[j] !== '>' && s[j] !== '/') j += 1;
      const rawTag = s.slice(i + 2, j);
      tokens.push({ type: 'close', tag: rawTag.toLowerCase(), raw: s.slice(i, gt + 1) });
      i = gt + 1;
      continue;
    }

    if (i + 1 < n && isAsciiAlpha(s.charCodeAt(i + 1))) {
      let j = i + 1;
      while (j < n && !isSpaceCode(s.charCodeAt(j)) && s[j] !== '>' && s[j] !== '/') j += 1;
      const tag = s.slice(i + 1, j).toLowerCase();
      const attrs = [];
      let selfClosing = false;
      let closed = false;

      while (j < n) {
        while (j < n && isSpaceCode(s.charCodeAt(j))) j += 1;
        if (j >= n) break;
        if (s[j] === '>') {
          j += 1;
          closed = true;
          break;
        }
        if (s[j] === '/' && s[j + 1] === '>') {
          selfClosing = true;
          j += 2;
          closed = true;
          break;
        }
        if (s[j] === '/') {
          j += 1;
          continue;
        }
        const as = j;
        while (j < n && !isSpaceCode(s.charCodeAt(j)) && s[j] !== '=' && s[j] !== '/' && s[j] !== '>') j += 1;
        if (j === as) {
          j += 1;
          continue;
        }
        const name = s.slice(as, j);
        while (j < n && isSpaceCode(s.charCodeAt(j))) j += 1;
        let value = '';
        let hasValue = false;
        if (s[j] === '=') {
          hasValue = true;
          j += 1;
          while (j < n && isSpaceCode(s.charCodeAt(j))) j += 1;
          if (s[j] === '"' || s[j] === "'") {
            const q = s[j];
            j += 1;
            while (j < n && s[j] !== q) {
              if (interpolate && s[j] === '$' && s[j + 1] === '{') {
                const r = scanInterpolation(s, j);
                if (r.ok) {
                  value += s.slice(j, r.end);
                  j = r.end;
                  continue;
                }
                markMalformed(r.reason);
                value += '$';
                j += 1;
                continue;
              }
              value += s[j];
              j += 1;
            }
            if (j < n) j += 1;
          } else {
            while (j < n) {
              if (interpolate && s[j] === '$' && s[j + 1] === '{') {
                const r = scanInterpolation(s, j);
                if (r.ok) {
                  value += s.slice(j, r.end);
                  j = r.end;
                  continue;
                }
                markMalformed(r.reason);
                value += '$';
                j += 1;
                continue;
              }
              if (isSpaceCode(s.charCodeAt(j)) || s[j] === '>') break;
              value += s[j];
              j += 1;
            }
          }
        }
        attrs.push({ name, nameLower: name.toLowerCase(), value, hasValue });
      }

      tokens.push({ type: 'open', tag, attrs, selfClosing, closed, raw: s.slice(i, j) });
      if (!closed) markMalformed('unterminated-tag');
      i = j;

      if (!selfClosing && (tag === 'pre' || tag === 'listing' || tag === 'textarea')) {
        if (s[i] === '\n') {
          i += 1;
        } else if (s[i] === '&') {
          const lfEnd = scanLfCharRefEnd(s, i);
          if (lfEnd !== -1) i = lfEnd;
        }
      }

      if (RAW_TEXT_TAGS.has(tag) && !selfClosing) {
        const closePos = findRawTextClose(s, lower, tag, i);
        if (closePos === -1) {
          if (i < n) tokens.push({ type: 'rawtext', text: s.slice(i), tag });
          i = n;
        } else {
          if (closePos > i) tokens.push({ type: 'rawtext', text: s.slice(i, closePos), tag });
          const gt = s.indexOf('>', closePos + 2 + tag.length);
          const end = gt === -1 ? n : gt + 1;
          tokens.push({ type: 'close', tag, raw: s.slice(closePos, end) });
          i = end;
        }
      }
      continue;
    }

    pushText('<');
    i += 1;
  }

  return tokens;
}

// ---------------------------------------------------------------------------
// CSS declaration splitting (quote & parenthesis aware; never compiles CSS)

export function splitCssDeclarations(text) {
  const s = String(text == null ? '' : text);
  const out = [];
  const pushChunk = (chunk) => {
    const trimmed = chunk.trim();
    if (!trimmed) return;
    const colon = trimmed.indexOf(':');
    if (colon <= 0) return;
    const property = trimmed.slice(0, colon).trim();
    const value = trimmed.slice(colon + 1).trim();
    if (!property) return;
    out.push({ property, value });
  };
  let start = 0;
  let quote = '';
  let paren = 0;
  let i = 0;
  while (i < s.length) {
    const ch = s[i];
    if (quote) {
      if (ch === '\\') {
        i += 2;
        continue;
      }
      if (ch === quote) quote = '';
      i += 1;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      i += 1;
      continue;
    }
    if (ch === '(') {
      paren += 1;
      i += 1;
      continue;
    }
    if (ch === ')') {
      if (paren > 0) paren -= 1;
      i += 1;
      continue;
    }
    if (ch === ';' && paren === 0) {
      pushChunk(s.slice(start, i));
      start = i + 1;
    }
    i += 1;
  }
  pushChunk(s.slice(start));
  return out;
}

export function styleObjectFromDeclarations(declarations) {
  const style = {};
  if (!declarations) return style;
  for (const decl of declarations) {
    if (!decl || decl.property == null) continue;
    let name = String(decl.property).trim();
    if (!name) continue;
    if (!name.startsWith('--')) name = name.toLowerCase();
    Object.defineProperty(style, name, {
      value: decl.value, enumerable: true, writable: true, configurable: true,
    });
  }
  return style;
}

export function parseInlineStyle(text) {
  return styleObjectFromDeclarations(splitCssDeclarations(text));
}

// ---------------------------------------------------------------------------
// plan tree (template-aware) and concrete tree materialization

function makeStaticPart(value) {
  return { type: 'static', value };
}

function partsAllStatic(parts) {
  if (!Array.isArray(parts)) return false;
  for (const part of parts) if (!part || part.type !== 'static') return false;
  return true;
}

function compileParts(raw, interpolate, state, kindInfo) {
  const text = String(raw == null ? '' : raw);
  if (!interpolate) return [makeStaticPart(decodeHtmlEntities(text))];
  const parts = [];
  let last = 0;
  let i = 0;
  while (i < text.length) {
    let start = -1;
    let end = -1;
    let expr = '';
    let m0Index = null;
    if (text[i] === '$' && text[i + 1] === '{') {
      const r = scanInterpolation(text, i);
      if (!r.ok) {
        if (state && state.flags) {
          state.flags.malformedInterpolation = true;
          if (!state.flags.malformedInterpolationReason) state.flags.malformedInterpolationReason = r.reason || 'malformed-interpolation';
        }
        i += 1;
        continue;
      }
      start = i;
      end = r.end;
      expr = text.slice(i + 2, end - 1);
    } else if (text[i] === '_' && text.startsWith('__M0_EXPR_', i)) {
      const mEnd = skipM0Marker(text, i);
      if (mEnd !== -1) {
        start = i;
        end = mEnd;
        expr = text.slice(i, end);
        const m = M0_MARKER_RE.exec(expr);
        m0Index = m ? Number(m[1]) : null;
      }
    }
    if (start === -1) {
      i += 1;
      continue;
    }
    if (start > last) parts.push(makeStaticPart(decodeHtmlEntities(text.slice(last, start))));
    const slotIndex = state.slotCounter;
    state.slotCounter += 1;
    state.slots.push({
      slotIndex,
      expr,
      kind: kindInfo.kind,
      attrName: kindInfo.attrName || null,
      m0Index,
    });
    parts.push({ type: 'slot', expr, slotIndex, m0Index });
    last = end;
    i = end;
  }
  if (last < text.length) parts.push(makeStaticPart(decodeHtmlEntities(text.slice(last))));
  if (parts.length === 0) parts.push(makeStaticPart(''));
  return parts;
}

function classTokensFromParts(parts) {
  const tokens = [];
  let text = '';
  let hasSlot = false;
  const flush = () => {
    if (text || hasSlot) tokens.push({ text, hasSlot });
    text = '';
    hasSlot = false;
  };
  for (const part of parts) {
    if (part.type === 'static') {
      for (let i = 0; i < part.value.length; i += 1) {
        const ch = part.value[i];
        if (isSpaceCode(part.value.charCodeAt(i))) flush();
        else text += ch;
      }
    } else {
      hasSlot = true;
    }
  }
  flush();
  return tokens;
}

function staticClassesFromParts(parts) {
  const set = new Set();
  for (const tok of classTokensFromParts(parts)) {
    if (!tok.hasSlot && tok.text) set.add(tok.text);
  }
  return Array.from(set).sort(codeUnitCompare);
}

function rawTextStatic(text, tag) {
  return [makeStaticPart(RC_DATA_TAGS.has(tag) ? decodeHtmlEntities(text) : text)];
}

function scanFragmentPieces(raw, fragmentSpecs) {
  const pieces = [];
  let last = 0;
  let i = 0;
  while (i < raw.length) {
    let ph = null;
    if (raw[i] === '$' && raw[i + 1] === '{') {
      const r = scanInterpolation(raw, i);
      if (r.ok) ph = { expr: r.expr, start: i, end: r.end };
    } else if (raw[i] === '_' && raw.startsWith('__M0_EXPR_', i)) {
      const me = skipM0Marker(raw, i);
      if (me !== -1) ph = { expr: raw.slice(i, me), start: i, end: me };
    }
    if (ph) {
      if (Object.prototype.hasOwnProperty.call(fragmentSpecs, ph.expr)) {
        if (ph.start > last) pieces.push({ kind: 'text', raw: raw.slice(last, ph.start) });
        pieces.push({ kind: 'fragment', expr: ph.expr });
        last = ph.end;
      }
      i = ph.end;
      continue;
    }
    i += 1;
  }
  if (last < raw.length) pieces.push({ kind: 'text', raw: raw.slice(last) });
  return pieces;
}

function buildPlanTree(source, options) {
  const { interpolate, fragmentSpecs, state, preserveComments = false, normalizeNewlines } = options;
  const flags = {
    hasScriptTag: false,
    hasStyleTag: false,
    hasStylesheetLink: false,
    hasCanvas: false,
    hasSvg: false,
    hasTable: false,
    dynamicAttrName: false,
    fragmentInNonText: false,
    malformedInterpolation: false,
    malformedInterpolationReason: null,
    closedTag: true,
  };
  state.flags = flags;
  const tokens = tokenizeHtml(source, { interpolate, flags, normalizeNewlines });
  flags.closedTag = tokens.every((tok) => tok.type !== 'open' || tok.closed !== false);
  const root = { type: 'root', children: [] };
  const stack = [root];
  let hasCommentNode = false;
  let hasSourceComment = false;
  const templateInsertionModeByNode = new Map();

  const emitFragment = (top, expr) => {
    const slotIndex = state.slotCounter;
    state.slotCounter += 1;
    state.slots.push({ slotIndex, expr, kind: 'fragment', attrName: null, m0Index: null });
    top.children.push({ type: 'fragment-slot', expr, slotIndex, fragmentMap: fragmentSpecs });
  };

  const markNonTextFragments = (parts) => {
    if (!fragmentSpecs || !parts) return;
    for (const part of parts) {
      if (part.type === 'slot' && Object.prototype.hasOwnProperty.call(fragmentSpecs, part.expr)) {
        flags.fragmentInNonText = true;
      }
    }
  };

  const pushTextNodes = (raw, rawTag) => {
    const top = stack[stack.length - 1];
    if (top === root) {
      // keep top-level text as well (whitespace matters for concrete trees)
    }
    if (rawTag) {
      top.children.push({ type: 'text', parts: rawTextStatic(raw, rawTag) });
      return;
    }
    if (interpolate && fragmentSpecs && Object.keys(fragmentSpecs).length) {
      const pieces = scanFragmentPieces(raw, fragmentSpecs);
      let hasFragment = false;
      for (const piece of pieces) {
        if (piece.kind === 'fragment') {
          hasFragment = true;
          break;
        }
      }
      if (hasFragment) {
        for (const piece of pieces) {
          if (piece.kind === 'fragment') {
            emitFragment(top, piece.expr);
          } else {
            top.children.push({
              type: 'text',
              parts: compileParts(piece.raw, interpolate, state, { kind: 'text', attrName: null }),
            });
          }
        }
        return;
      }
    }
    top.children.push({ type: 'text', parts: compileParts(raw, interpolate, state, { kind: 'text', attrName: null }) });
  };

  for (const tok of tokens) {
    if (tok.type === 'comment') {
      hasSourceComment = true;
      if (preserveComments) {
        hasCommentNode = true;
        const top = stack[stack.length - 1];
        top.children.push({
          type: 'comment',
          nodeType: 8,
          text: tok.data !== undefined ? tok.data : commentDataFromRaw(tok.raw),
        });
      }
      continue;
    }
    if (tok.type === 'decl') continue;
    if (tok.type === 'text') {
      pushTextNodes(tok.text, null);
      continue;
    }
    if (tok.type === 'rawtext') {
      pushTextNodes(tok.text, tok.tag);
      continue;
    }
    if (tok.type === 'open') {
      const tag = tok.tag;
      if (tag === 'script') flags.hasScriptTag = true;
      else if (tag === 'style') flags.hasStyleTag = true;
      else if (tag === 'canvas') flags.hasCanvas = true;
      else if (tag === 'table' || TABLE_TAGS.has(tag)) flags.hasTable = true;
      if (SVG_TAGS.has(tag)) flags.hasSvg = true;

      while (stack.length > 1 && impliesClose(tag, stack[stack.length - 1].tag)) stack.pop();

      if (tag !== 'template' && !TEMPLATE_KEEP_INSERTION_MODE_TAGS.has(tag)) {
        for (let s = stack.length - 1; s >= 1; s -= 1) {
          if (stack[s].tag === 'template') {
            if (templateInsertionModeByNode.get(stack[s]) === 'in template') {
              templateInsertionModeByNode.set(stack[s], 'in body');
            }
            break;
          }
        }
      }

      const seen = new Set();
      const attrs = [];
      let classParts = null;
      let styleParts = null;

      for (const rawAttr of tok.attrs) {
        const nameLower = rawAttr.nameLower;
        if (seen.has(nameLower)) continue;
        seen.add(nameLower);
        if (interpolate && (rawAttr.name.includes('${') || rawAttr.name.includes('__M0_EXPR_'))) {
          flags.dynamicAttrName = true;
        }
        if (nameLower === 'class') {
          classParts = rawAttr.hasValue
            ? compileParts(rawAttr.value, interpolate, state, { kind: 'class', attrName: null })
            : [makeStaticPart('')];
          markNonTextFragments(classParts);
          continue;
        }
        if (nameLower === 'style') {
          styleParts = rawAttr.hasValue
            ? compileParts(rawAttr.value, interpolate, state, { kind: 'style', attrName: null })
            : [makeStaticPart('')];
          markNonTextFragments(styleParts);
          continue;
        }
        const parts = rawAttr.hasValue
          ? compileParts(rawAttr.value, interpolate, state, { kind: 'attr', attrName: nameLower })
          : [makeStaticPart('')];
        markNonTextFragments(parts);
        attrs.push({ name: nameLower, parts, hasValue: rawAttr.hasValue });
      }

      if (tag === 'link') {
        const relAttr = tok.attrs.find((a) => a.nameLower === 'rel');
        if (relAttr && String(relAttr.value || '').toLowerCase().split(/\s+/).includes('stylesheet')) {
          flags.hasStylesheetLink = true;
        }
      }

      const node = {
        type: 'element',
        tag,
        attrs,
        classParts,
        styleParts,
        staticClasses: classParts ? staticClassesFromParts(classParts) : [],
        children: [],
      };
      const top = stack[stack.length - 1];
      top.children.push(node);
      if (tag === 'template') templateInsertionModeByNode.set(node, 'in template');
      if (!tok.selfClosing && !VOID_TAGS.has(tag)) stack.push(node);
      continue;
    }
    if (tok.type === 'close') {
      if (tok.tag === 'p') {
        let pIndex = -1;
        for (let s = stack.length - 1; s >= 1; s -= 1) {
          const openTag = stack[s].tag;
          if (openTag === 'p') {
            pIndex = s;
            break;
          }
          if (BUTTON_SCOPE_BOUNDARY_TAGS.has(openTag)) break;
        }
        let inTemplateInsertionMode = false;
        if (pIndex === -1) {
          for (let s = stack.length - 1; s >= 1; s -= 1) {
            if (stack[s].tag === 'template') {
              inTemplateInsertionMode = templateInsertionModeByNode.get(stack[s]) === 'in template';
              break;
            }
          }
        }
        if (pIndex !== -1) {
          stack.length = pIndex;
        } else if (!inTemplateInsertionMode) {
          stack[stack.length - 1].children.push({
            type: 'element',
            tag: 'p',
            attrs: [],
            classParts: null,
            styleParts: null,
            staticClasses: [],
            children: [],
          });
        }
        continue;
      }
      for (let s = stack.length - 1; s >= 1; s -= 1) {
        if (stack[s].tag === tok.tag) {
          stack.length = s;
          break;
        }
      }
    }
  }

  return { root, flags, hasCommentNode, hasSourceComment };
}

function ineligibleReasonOfFlags(flags) {
  if (flags.hasScriptTag) return 'script-tag';
  if (flags.hasStyleTag) return 'style-tag';
  if (flags.hasStylesheetLink) return 'stylesheet-link';
  if (flags.hasCanvas) return 'canvas-tag';
  if (flags.hasSvg) return 'svg-subtree';
  if (flags.hasTable) return 'table-markup';
  if (flags.dynamicAttrName) return 'dynamic-attr-name';
  if (flags.fragmentInNonText) return 'fragment-in-non-text';
  if (flags.malformedInterpolation) return 'malformed-interpolation';
  return null;
}

// ---------------------------------------------------------------------------
// rendering helpers used by both concrete parseHtml and reconcile

function stripJsComments(raw) {
  const s = String(raw);
  let out = '';
  let i = 0;
  while (i < s.length) {
    const ch = s[i];
    if (ch === "'" || ch === '"' || ch === '`') {
      const quote = ch;
      out += ch;
      i += 1;
      while (i < s.length) {
        out += s[i];
        if (s[i] === '\\') {
          if (i + 1 < s.length) out += s[i + 1];
          i += 2;
          continue;
        }
        if (s[i] === quote) {
          i += 1;
          break;
        }
        i += 1;
      }
      continue;
    }
    if (ch === '/' && s[i + 1] === '/') {
      i += 2;
      while (i < s.length) {
        const c = s.charCodeAt(i);
        if (c === 10 || c === 13) break;
        i += 1;
      }
      continue;
    }
    if (ch === '/' && s[i + 1] === '*') {
      const close = s.indexOf('*/', i + 2);
      if (close === -1) return null;
      i = close + 2;
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

function pathLookup(data, path) {
  if (data == null) return { ok: false, value: undefined };
  if (SIMPLE_PATH_RE.test(path)) {
    const segs = path.split('.');
    let cur = data;
    for (const seg of segs) {
      if (cur == null || !(typeof cur === 'object' || typeof cur === 'function') || !Object.prototype.hasOwnProperty.call(cur, seg)) {
        return { ok: false, value: undefined };
      }
      cur = cur[seg];
    }
    return { ok: true, value: cur };
  }
  return { ok: false, value: undefined };
}

function resolveValueFromData(data, part) {
  if (data == null) throw new Error(`resolveSlotValue: missing slot data for expression "${part.expr}"`);
  if (Array.isArray(data)) {
    if (part.slotIndex >= 0 && part.slotIndex < data.length) return data[part.slotIndex];
    if (part.m0Index != null && part.m0Index < data.length) return data[part.m0Index];
    throw new Error(`resolveSlotValue: array slotData missing index ${part.slotIndex} for "${part.expr}"`);
  }
  if (data instanceof Map) {
    if (data.has(part.expr)) return data.get(part.expr);
    const strippedKey = stripJsComments(part.expr);
    if (strippedKey !== null && data.has(strippedKey.trim())) return data.get(strippedKey.trim());
    throw new Error(`resolveSlotValue: Map slotData missing expression "${part.expr}"`);
  }
  if (typeof data === 'object' || typeof data === 'function') {
    if (Object.prototype.hasOwnProperty.call(data, part.expr)) return data[part.expr];
    if (part.m0Index != null && Object.prototype.hasOwnProperty.call(data, part.expr)) return data[part.expr];
    const direct = pathLookup(data, part.expr.trim());
    if (direct.ok) return direct.value;
    const stripped = stripJsComments(part.expr);
    if (stripped !== null) {
      const normalized = stripped.trim();
      if (normalized !== part.expr && Object.prototype.hasOwnProperty.call(data, normalized)) return data[normalized];
      const viaStripped = pathLookup(data, normalized);
      if (viaStripped.ok) return viaStripped.value;
    }
  }
  throw new Error(`resolveSlotValue: missing slot data for expression "${part.expr}"`);
}

export { resolveValueFromData };

export function resolveSlotData(data, expr, slotIndex, m0Index = null) {
  return resolveValueFromData(data, { expr, slotIndex, m0Index });
}

function toDisplayString(value) {
  return value == null ? '' : String(value);
}

export function renderPartsToString(parts, resolveValue) {
  let out = '';
  if (!Array.isArray(parts)) return out;
  for (const part of parts) {
    if (!part) continue;
    if (part.type === 'static') out += part.value == null ? '' : part.value;
    else out += toDisplayString(typeof resolveValue === 'function' ? resolveValue(part) : '');
  }
  return out;
}

export function renderClassList(parts, resolveValue) {
  if (!parts) return [];
  const text = renderPartsToString(parts, resolveValue);
  const out = [];
  const seen = new Set();
  const re = /[^\t\n\f\r ]+/g;
  let m;
  while ((m = re.exec(text)) !== null) {
    const token = m[0];
    if (!token || seen.has(token)) continue;
    seen.add(token);
    out.push(token);
  }
  return out;
}

export function renderStyle(parts, resolveValue) {
  if (!parts) return {};
  return parseInlineStyle(renderPartsToString(parts, resolveValue));
}

export function renderAttrMap(planElement, resolveValue) {
  const attrs = {};
  if (!planElement || !Array.isArray(planElement.attrs)) return attrs;
  for (const attr of planElement.attrs) {
    Object.defineProperty(attrs, attr.name, {
      value: renderPartsToString(attr.parts, resolveValue), enumerable: true, writable: true, configurable: true,
    });
  }
  return attrs;
}

export function renderTextPlan(planText, resolveValue) {
  if (!planText) return '';
  return renderPartsToString(planText.parts, resolveValue);
}

// ---------------------------------------------------------------------------
// shape keys (same ordinal algorithm as the M0 analyzer)

function planElementChildren(node) {
  if (!node || typeof node !== 'object') return [];
  const children = Array.isArray(node.children) ? node.children : [];
  return children.filter((c) => c && c.type === 'element');
}

function serializeTagShapePlan(node) {
  if (!node || node.type !== 'element') return '';
  return `${node.tag}(${planElementChildren(node).map(serializeTagShapePlan).join(',')})`;
}

function serializeComponentShapePlan(node) {
  if (!node || node.type !== 'element') return '';
  const classes = node.staticClasses || [];
  const tagPart = classes.length ? `${node.tag}.${classes.join('.')}` : node.tag;
  return `${tagPart}(${planElementChildren(node).map(serializeComponentShapePlan).join(',')})`;
}

export function shapeKeysOfPlan(root) {
  const top = planElementChildren(root);
  const tagShapeSignature = `root(${top.map(serializeTagShapePlan).join(',')})`;
  const componentShapeSignature = `root(${top.map(serializeComponentShapePlan).join(',')})`;
  const componentShapeKey = `cs_${sha256Hex(componentShapeSignature).slice(0, 16)}`;
  return {
    tagShapeSignature,
    tagShapeKey: tagShapeSignature,
    componentShapeSignature,
    componentShapeKey,
    shapeKey: componentShapeKey,
  };
}

// ---------------------------------------------------------------------------
// parseTemplate

function normalizeFragmentSpecs(fragmentsInput) {
  const specs = Object.create(null);
  if (!fragmentsInput) return specs;
  if (typeof fragmentsInput !== 'object' || Array.isArray(fragmentsInput)) {
    throw new TypeError('parseTemplate: fragments must be an object map');
  }
  for (const expr of Object.keys(fragmentsInput)) {
    const raw = fragmentsInput[expr];
    let spec;
    if (typeof raw === 'string') spec = { itemTemplate: raw, key: null };
    else if (raw && raw.isParsedTemplate === true) spec = { itemTemplate: raw, key: null };
    else if (raw && typeof raw === 'object') {
      const itemSource = raw.itemTemplate !== undefined
        ? raw.itemTemplate
        : (raw.template !== undefined ? raw.template : raw.html);
      spec = {
        itemTemplate: itemSource,
        key: raw.key !== undefined ? raw.key : (raw.keyField !== undefined ? raw.keyField : null),
      };
    } else {
      throw new TypeError(`parseTemplate: fragment "${expr}" spec must be a string, template object or parsed template`);
    }
    if (spec.itemTemplate === undefined || spec.itemTemplate === null) {
      throw new TypeError(`parseTemplate: fragment "${expr}" is missing itemTemplate`);
    }
    const itemTemplate = parseTemplate(spec.itemTemplate);
    const meaningful = itemTemplate.root.children.filter((c) => {
      if (c.type !== 'text') return true;
      if (!partsAllStatic(c.parts)) return true;
      for (const p of c.parts) if (p.value.trim() !== '') return true;
      return false;
    });
    if (meaningful.length !== 1 || meaningful[0].type !== 'element') {
      throw new Error(`parseTemplate: fragment "${expr}" itemTemplate must contain exactly one root element`);
    }
    specs[expr] = {
      expr,
      key: spec.key == null ? null : spec.key,
      itemTemplate,
      itemRoot: meaningful[0],
    };
  }
  return specs;
}

// parseTemplate(template) accepts:
//   - a source string with `${expr}` placeholders (or legacy `__M0_EXPR_n__` markers), or
//   - { key?, html, templateSourceId?, fragments? } where fragments maps a standalone
//     placeholder expression to { itemTemplate, key? }. `key` is a property path,
//     an array of property paths, or `(item, index) => key`; when omitted the item root's
//     data-key/id attribute is used and then stable positional slots (`pos:<index>`).
// Registered fragment placeholders are split at placeholder boundaries even when
// mixed with static text, other slots, adjacent fragment placeholders or comments.
// Malformed/suspicious interpolation is flagged fastEligible=false for fullReplace.
// By default comments are omitted from the plan skeleton (keeping comment-separated
// fragment/text anchors adjacent) and templates containing HTML comments are marked
// fastEligible=false with ineligibleReason 'comment-nodes' (unless allowCommentFallbackPlan
// is set), so innerHTML callers fall back to the host HTML5 parser instead of losing
// comments or their text boundaries. Pass { preserveComments: true } (or the same field
// on an input object) to keep `{ type: 'comment', nodeType: 8, text }` plan nodes; pair
// with planReconcile(..., { allowIneligible: true }) in pure-JS virtual-tree planners.
// Shape keys never depend on comments.
// Returned plan records expose shapeKey/componentShapeKey/tagShapeKey, slots, flags,
// fastEligible/ineligibleReason and the parsed root plan (no DOM side effects).
export function parseTemplate(input, options) {
  const opts = options && typeof options === 'object' ? options : {};
  if (input && input.isParsedTemplate === true) return input;
  let source;
  let explicitKey = null;
  let templateSourceId = null;
  let fragmentsInput = null;
  let inputPreserveComments;
  let inputAllowCommentPlan;
  if (typeof input === 'string') {
    source = input;
  } else if (input && typeof input === 'object') {
    source = input.html !== undefined ? input.html : (input.template !== undefined ? input.template : input.source);
    if (typeof source !== 'string') throw new TypeError('parseTemplate: template object must have a string html/template field');
    if (input.key !== undefined && input.key !== null) explicitKey = String(input.key);
    if (input.templateSourceId !== undefined && input.templateSourceId !== null) templateSourceId = String(input.templateSourceId);
    if (input.fragments !== undefined) fragmentsInput = input.fragments;
    if (input.preserveComments !== undefined) inputPreserveComments = input.preserveComments === true;
    if (input.allowCommentFallbackPlan !== undefined) inputAllowCommentPlan = input.allowCommentFallbackPlan === true;
  } else {
    throw new TypeError('parseTemplate: expected template string or object');
  }

  const preserveComments = opts.preserveComments !== undefined
    ? opts.preserveComments === true
    : inputPreserveComments === true;
  const allowCommentFallbackPlan = opts.allowCommentFallbackPlan !== undefined
    ? opts.allowCommentFallbackPlan === true
    : inputAllowCommentPlan === true;

  const fragmentSpecs = normalizeFragmentSpecs(fragmentsInput);
  const state = { slots: [], slotCounter: 0 };
  const built = buildPlanTree(source, {
    interpolate: true,
    fragmentSpecs,
    state,
    preserveComments,
    normalizeNewlines: opts.normalizeNewlines,
  });
  const shape = shapeKeysOfPlan(built.root);
  let ineligibleReason = ineligibleReasonOfFlags(built.flags);
  if (ineligibleReason === null && built.hasSourceComment && !allowCommentFallbackPlan) {
    ineligibleReason = 'comment-nodes';
  }
  if (ineligibleReason === null) {
    for (const expr of Object.keys(fragmentSpecs).sort(codeUnitCompare)) {
      const itemTpl = fragmentSpecs[expr].itemTemplate;
      if (!itemTpl.fastEligible) {
        ineligibleReason = `fragment-item:${itemTpl.ineligibleReason}`;
        break;
      }
    }
  }
  const parsed = {
    isParsedTemplate: true,
    source,
    explicitKey,
    templateKey: explicitKey !== null ? explicitKey : `shape:${shape.componentShapeKey}`,
    templateSourceId,
    root: built.root,
    fragments: fragmentSpecs,
    hasComments: built.hasSourceComment,
    preserveComments,
    slots: state.slots,
    slotCounts: countSlotKinds(state.slots),
    flags: built.flags,
    fastEligible: ineligibleReason === null,
    ineligibleReason,
    tagShapeSignature: shape.tagShapeSignature,
    tagShapeKey: shape.tagShapeKey,
    componentShapeSignature: shape.componentShapeSignature,
    componentShapeKey: shape.componentShapeKey,
    shapeKey: shape.shapeKey,
  };
  return parsed;
}

function countSlotKinds(slots) {
  const counts = { text: 0, attr: 0, class: 0, style: 0, fragment: 0 };
  for (const slot of slots) {
    if (counts[slot.kind] !== undefined) counts[slot.kind] += 1;
  }
  return counts;
}

// ---------------------------------------------------------------------------
// parseHtml (concrete virtual node tree)

function concreteResolve(part) {
  if (part.type !== 'static') throw new Error('parseHtml: unexpected slot in concrete parse');
  return part.value;
}

function makeCommentNodeShape(text, id) {
  const node = { type: 'comment', id, nodeType: 8, tag: '#comment', text: String(text == null ? '' : text), key: null };
  const read = () => node.text;
  for (const key of ['nodeValue', 'data']) {
    Object.defineProperty(node, key, { get: read, set: (v) => { node.text = String(v == null ? '' : v); }, enumerable: false, configurable: true });
  }
  return node;
}

function materializePlanNode(planNode, idState) {
  if (planNode.type === 'text') {
    const text = renderPartsToString(planNode.parts, concreteResolve);
    const id = `n${idState.next}`;
    idState.next += 1;
    return { type: 'text', id, text, key: null };
  }
  if (planNode.type === 'comment') {
    const id = `n${idState.next}`;
    idState.next += 1;
    return makeCommentNodeShape(planNode.text, id);
  }
  if (planNode.type === 'element') {
    const attrs = renderAttrMap(planNode, concreteResolve);
    const classes = renderClassList(planNode.classParts, concreteResolve);
    const style = renderStyle(planNode.styleParts, concreteResolve);
    const id = `n${idState.next}`;
    idState.next += 1;
    const children = [];
    for (const child of planNode.children) {
      if (child.type === 'fragment-slot') continue;
      children.push(materializePlanNode(child, idState));
    }
    return { type: 'element', id, tag: planNode.tag, attrs, classes, style, children, key: null };
  }
  throw new Error(`materializePlanNode: unsupported plan node "${planNode.type}"`);
}

// Default contract is element + text only (base compatibility: comments are skipped without
// merging boundary text nodes or shifting node ids). Pass { preserveComments: true } to
// materialize comment nodes ({ type: 'comment', nodeType: 8, tag: '#comment', text }).
export function parseHtml(input, options) {
  const opts = options && typeof options === 'object' ? options : {};
  const source = String(input == null ? '' : input);
  const preserveComments = opts.preserveComments === true;
  const state = { slots: [], slotCounter: 0 };
  const built = buildPlanTree(source, {
    interpolate: false,
    fragmentSpecs: null,
    state,
    preserveComments,
    normalizeNewlines: opts.normalizeNewlines,
  });
  const shape = shapeKeysOfPlan(built.root);
  const idState = { next: 1 };
  const children = [];
  for (const child of built.root.children) {
    if (child.type === 'fragment-slot') continue;
    children.push(materializePlanNode(child, idState));
  }
  return {
    type: 'root',
    id: 'root',
    tag: '#root',
    children,
    templateKey: null,
    templateSourceId: null,
    shapeKey: shape.shapeKey,
    componentShapeKey: shape.componentShapeKey,
    componentShapeSignature: shape.componentShapeSignature,
    tagShapeKey: shape.tagShapeKey,
    tagShapeSignature: shape.tagShapeSignature,
  };
}

export { partsAllStatic };

// ---------------------------------------------------------------------------
// HTML / textContent serialization (matches Chrome's innerHTML / textContent rules)

function escapeHtmlText(value) {
  const s = String(value == null ? '' : value);
  if (s === '') return '';
  let out = '';
  for (let i = 0; i < s.length; i += 1) {
    const ch = s[i];
    if (ch === '&') out += '&amp;';
    else if (ch === '<') out += '&lt;';
    else if (ch === '>') out += '&gt;';
    else if (ch === '\u00a0') out += '&nbsp;';
    else out += ch;
  }
  return out;
}

function escapeHtmlAttr(value) {
  const s = String(value == null ? '' : value);
  if (s === '') return '';
  let out = '';
  for (let i = 0; i < s.length; i += 1) {
    const ch = s[i];
    if (ch === '&') out += '&amp;';
    else if (ch === '<') out += '&lt;';
    else if (ch === '>') out += '&gt;';
    else if (ch === '"') out += '&quot;';
    else if (ch === '\u00a0') out += '&nbsp;';
    else out += ch;
  }
  return out;
}

function escapeCommentData(data) {
  return String(data == null ? '' : data).replace(/--!?>/g, (m) => (m === '-->' ? '--&gt;' : '--!&gt;'));
}

function defaultSlotValue(slotData, part) {
  if (!part || !part.expr || slotData == null) return '';
  if (!Object.prototype.hasOwnProperty.call(slotData, part.expr)) return '';
  const value = slotData[part.expr];
  return value == null ? '' : String(value);
}

function formatStyleAttr(style) {
  const keys = Object.keys(style).sort(codeUnitCompare);
  return keys.map((k) => `${k}: ${style[k]}`).join('; ');
}

function serializeNodeInnerHtml(node, rawTextParent, resolveValue) {
  if (!node || typeof node !== 'object') return '';
  if (node.type === 'text') {
    const text = node.text !== undefined
      ? String(node.text)
      : (Array.isArray(node.parts) ? renderPartsToString(node.parts, resolveValue) : '');
    return rawTextParent ? text : escapeHtmlText(text);
  }
  if (node.type === 'comment') {
    const text = node.text !== undefined
      ? String(node.text)
      : (node.data !== undefined ? String(node.data) : String(node._text || ''));
    return `<!--${escapeCommentData(text)}-->`;
  }
  if (node.type === 'root' || node.tag === '#root') {
    const children = Array.isArray(node.children) ? node.children : [];
    return children.map((c) => serializeNodeInnerHtml(c, false, resolveValue)).join('');
  }
  if (node.type !== 'element') return '';
  const tag = String(node.tag || 'div');
  let attrHtml = '';
  if (Array.isArray(node.attrs)) {
    const classParts = node.classParts || (node.attrs.find((a) => a.name === 'class') || {}).parts || null;
    const styleParts = node.styleParts || (node.attrs.find((a) => a.name === 'style') || {}).parts || null;
    for (const attr of node.attrs) {
      if (attr.name === 'class' || attr.name === 'style') continue;
      const value = Array.isArray(attr.parts) ? renderPartsToString(attr.parts, resolveValue) : '';
      attrHtml += ` ${attr.name}="${escapeHtmlAttr(value)}"`;
    }
    if (classParts) {
      attrHtml += ` class="${escapeHtmlAttr(renderPartsToString(classParts, resolveValue))}"`;
    }
    if (styleParts) {
      const styleObj = renderStyle(styleParts, resolveValue);
      const styleStr = formatStyleAttr(styleObj);
      if (styleStr) attrHtml += ` style="${escapeHtmlAttr(styleStr)}"`;
    }
  } else {
    const attrs = node.attrs || {};
    for (const name of Object.keys(attrs)) {
      if (name === 'class' || name === 'style') continue;
      attrHtml += ` ${name}="${escapeHtmlAttr(attrs[name])}"`;
    }
    const classes = Array.isArray(node.classes)
      ? node.classes
      : (typeof attrs.class === 'string' ? attrs.class.split(/\s+/).filter(Boolean) : []);
    if (classes.length > 0) attrHtml += ` class="${escapeHtmlAttr(classes.join(' '))}"`;
    const style = node.style || (attrs.style && typeof attrs.style === 'object' ? attrs.style : null);
    if (style && typeof style === 'object' && Object.keys(style).length > 0) {
      attrHtml += ` style="${escapeHtmlAttr(formatStyleAttr(style))}"`;
    } else if (typeof attrs.style === 'string' && attrs.style !== '') {
      attrHtml += ` style="${escapeHtmlAttr(attrs.style)}"`;
    }
  }
  const tagLower = tag.toLowerCase();
  if (VOID_TAGS.has(tagLower)) return `<${tag}${attrHtml}>`;
  const isRaw = tagLower === 'script' || tagLower === 'style';
  const children = Array.isArray(node.children) ? node.children : [];
  const inner = children.map((c) => serializeNodeInnerHtml(c, isRaw, resolveValue)).join('');
  return `<${tag}${attrHtml}>${inner}</${tag}>`;
}

export function nodeToHtml(node, options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const resolveValue = typeof opts.resolveValue === 'function'
    ? opts.resolveValue
    : (part) => defaultSlotValue(opts.slotData, part);
  return serializeNodeInnerHtml(node, false, resolveValue);
}

export function serializeNodeToHtml(node, options = {}) {
  return nodeToHtml(node, options);
}

export function serializeHtml(rootOrNodes, options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const resolveValue = typeof opts.resolveValue === 'function'
    ? opts.resolveValue
    : (part) => defaultSlotValue(opts.slotData, part);
  if (Array.isArray(rootOrNodes)) {
    return rootOrNodes.map((c) => serializeNodeInnerHtml(c, false, resolveValue)).join('');
  }
  return serializeNodeInnerHtml(rootOrNodes, false, resolveValue);
}

export function textContentOf(node) {
  if (!node || typeof node !== 'object') return '';
  if (node.type === 'comment' || node.nodeType === 8 || node.tag === '#comment' || node.tagName === '#COMMENT') {
    return node.text !== undefined ? String(node.text) : String(node.data || '');
  }
  if (node.type === 'text' || node.nodeType === 3 || node.tag === '#text' || node.tagName === '#TEXT') {
    return node.text !== undefined ? String(node.text) : '';
  }
  if (!Array.isArray(node.children)) return '';
  let out = '';
  for (const child of node.children) {
    if (!child || child.type === 'comment' || child.nodeType === 8) continue;
    out += textContentOf(child);
  }
  return out;
}
