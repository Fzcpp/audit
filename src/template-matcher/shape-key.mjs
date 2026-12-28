const VOID_TAGS = new Set([
  'area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta',
  'param', 'source', 'track', 'wbr',
]);

const RAW_TEXT_TAGS = new Set(['script', 'style']);

const IMPLIED_CLOSE = {
  li: new Set(['li']),
  p: new Set(['p', 'div', 'section', 'ul', 'ol', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6']),
  tr: new Set(['tr']),
  td: new Set(['td', 'th', 'tr']),
  th: new Set(['td', 'th', 'tr']),
  option: new Set(['option']),
};

export const DEFAULT_STATE_CLASSES = Object.freeze([
  'in-deck',
  'selected',
  'active',
  'disabled',
  'hovered',
  'focused',
  'pressed',
  'dragging',
  'placing',
  'open',
  'show',
  'shown',
  'filled',
  'menu-open',
  'in-game',
  'in-battle',
  'dragging-card',
]);

const DEFAULT_STATE_CLASS_SET = new Set(DEFAULT_STATE_CLASSES);
const DEFAULT_STATE_PREFIXES = Object.freeze(['is-', 'rarity-']);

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

function codeUnitCompare(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

const MAX_NESTING_DEPTH = 512;

function safeGet(obj, key) {
  try {
    if (obj == null) return undefined;
    return obj[key];
  } catch {
    return undefined;
  }
}

function safeStringify(value) {
  try {
    if (typeof value === 'symbol') return '';
    return String(value);
  } catch {
    return '';
  }
}

function isArraySafe(value) {
  try {
    return Array.isArray(value);
  } catch {
    return false;
  }
}

function safeOption(options, key) {
  return safeGet(options, key);
}

function isTagLike(value) {
  const t = typeof value;
  return t === 'string' || t === 'number' || t === 'bigint';
}

function utf8Encode(input) {
  const s = typeof input === 'string' ? input : safeStringify(input);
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
      const s1 = (rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25)) >>> 0;
      const ch = ((e & f) ^ (~e & g)) >>> 0;
      const t1 = (h + s1 + ch + SHA256_K[i] + w[i]) >>> 0;
      const s0 = (rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22)) >>> 0;
      const maj = ((a & b) ^ (a & c) ^ (b & c)) >>> 0;
      const t2 = (s0 + maj) >>> 0;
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
  for (let i = 0; i < parts.length; i += 1) {
    out += parts[i].toString(16).padStart(8, '0');
  }
  return out;
}

function normalizeTagName(rawTag) {
  if (rawTag == null || !isTagLike(rawTag)) return '';
  const t = safeStringify(rawTag).toLowerCase();
  return t.includes('__m0_expr_') ? '[dynamic]' : t;
}

function escapeSignatureToken(token) {
  const s = typeof token === 'string' ? token : safeStringify(token);
  return s
    .replace(/\\/g, '\\\\')
    .replace(/\./g, '\\.')
    .replace(/,/g, '\\,')
    .replace(/\(/g, '\\(')
    .replace(/\)/g, '\\)')
    .replace(/\s/g, (ch) => `\\${ch}`);
}

function unescapeSignatureToken(token) {
  const s = typeof token === 'string' ? token : safeStringify(token);
  return s.replace(/\\(.)/g, '$1');
}

function tokenizeHtmlFragment(input) {
  const s = input == null ? '' : safeStringify(input);
  const n = s.length;
  const sLower = s.toLowerCase();
  const tokens = [];
  let i = 0;

  while (i < n) {
    if (s[i] !== '<') {
      const nextLt = s.indexOf('<', i);
      const end = nextLt === -1 ? n : nextLt;
      if (end > i) tokens.push({ type: 'text', text: s.slice(i, end) });
      i = end;
      continue;
    }

    if (s.startsWith('<!--', i)) {
      const close = s.indexOf('-->', i + 4);
      const end = close === -1 ? n : close + 3;
      tokens.push({ type: 'comment' });
      i = end;
      continue;
    }

    if (s.startsWith('<!', i) || s.startsWith('<?', i)) {
      const close = s.indexOf('>', i + 2);
      const end = close === -1 ? n : close + 1;
      tokens.push({ type: 'decl' });
      i = end;
      continue;
    }

    if (s.startsWith('</', i)) {
      let j = i + 2;
      while (j < n && /\s/.test(s[j])) j += 1;
      const ts = j;
      while (j < n && /[^\s>]/.test(s[j])) j += 1;
      const rawTag = s.slice(ts, j);
      const gt = s.indexOf('>', j);
      if (rawTag && /[a-zA-Z_]/.test(rawTag[0]) && gt !== -1) {
        tokens.push({ type: 'close', tag: normalizeTagName(rawTag) });
        i = gt + 1;
      } else {
        tokens.push({ type: 'text', text: '<' });
        i += 1;
      }
      continue;
    }

    if (i + 1 < n && /[a-zA-Z_]/.test(s[i + 1])) {
      let j = i + 1;
      while (j < n && /[^\s/>]/.test(s[j])) j += 1;
      const rawTag = s.slice(i + 1, j);
      const tag = normalizeTagName(rawTag);
      const attrs = [];
      let selfClosing = false;

      while (j < n) {
        while (j < n && /\s/.test(s[j])) j += 1;
        if (j >= n) break;
        if (s[j] === '>') {
          j += 1;
          break;
        }
        if (s[j] === '/' && s[j + 1] === '>') {
          selfClosing = true;
          j += 2;
          break;
        }
        if (s[j] === '/') {
          j += 1;
          continue;
        }
        const as = j;
        while (j < n && !/[\s=/>]/.test(s[j])) j += 1;
        if (j === as) {
          j += 1;
          continue;
        }
        const name = s.slice(as, j);
        while (j < n && /\s/.test(s[j])) j += 1;
        let value = '';
        let hasValue = false;
        if (s[j] === '=') {
          hasValue = true;
          j += 1;
          while (j < n && /\s/.test(s[j])) j += 1;
          if (s[j] === '"' || s[j] === "'") {
            const q = s[j];
            j += 1;
            const vs = j;
            while (j < n && s[j] !== q) j += 1;
            value = s.slice(vs, j);
            if (j < n) j += 1;
          } else {
            const vs = j;
            while (j < n && !/[\s>]/.test(s[j])) j += 1;
            value = s.slice(vs, j);
          }
        }
        attrs.push({ name, nameLower: name.toLowerCase(), value, hasValue });
      }

      tokens.push({ type: 'open', tag, attrs, selfClosing });
      i = j;

      if (RAW_TEXT_TAGS.has(tag) && !selfClosing) {
        const closeNeedle = `</${tag}`;
        const closePos = sLower.indexOf(closeNeedle, i);
        if (closePos === -1) {
          if (i < n) tokens.push({ type: 'text', text: s.slice(i) });
          i = n;
        } else {
          if (closePos > i) tokens.push({ type: 'text', text: s.slice(i, closePos) });
          const gt = s.indexOf('>', closePos + closeNeedle.length);
          const end = gt === -1 ? n : gt + 1;
          tokens.push({ type: 'close', tag });
          i = end;
        }
      }
      continue;
    }

    tokens.push({ type: 'text', text: '<' });
    i += 1;
  }

  return tokens;
}

export function parseHtmlFragmentTree(input) {
  const tokens = isArraySafe(input) ? input : tokenizeHtmlFragment(input);
  const root = { tag: '#root', attrs: [], children: [] };
  const stack = [root];

  for (let ti = 0; ti < tokens.length; ti += 1) {
    const tok = tokens[ti];
    if (!tok || typeof tok !== 'object') continue;
    const tokType = safeGet(tok, 'type');
    if (tokType === 'comment' || tokType === 'decl') continue;
    const top = stack[stack.length - 1];
    if (tokType === 'text') {
      const text = safeGet(tok, 'text');
      if (text) top.children.push({ tag: '#text', text: typeof text === 'string' ? text : safeStringify(text), attrs: [], children: [] });
      continue;
    }
    if (tokType === 'open') {
      const rawTag = safeGet(tok, 'tag');
      const tag = isTagLike(rawTag) ? normalizeTagName(rawTag) : '';
      if (!tag) continue;
      const implied = Object.prototype.hasOwnProperty.call(IMPLIED_CLOSE, tag) ? IMPLIED_CLOSE[tag] : undefined;
      while (stack.length > 1 && implied && implied.has(stack[stack.length - 1].tag)) {
        stack.pop();
      }
      const rawAttrs = safeGet(tok, 'attrs');
      const attrs = isArraySafe(rawAttrs) ? rawAttrs.map((a) => {
        if (!a || typeof a !== 'object') return null;
        const an = safeGet(a, 'name');
        const al = safeGet(a, 'nameLower');
        const av = safeGet(a, 'value');
        const ah = safeGet(a, 'hasValue');
        return {
          name: typeof an === 'string' ? an : (an == null ? undefined : safeStringify(an)),
          nameLower: typeof al === 'string' ? al : (al == null ? undefined : safeStringify(al)),
          value: av == null ? '' : (typeof av === 'string' ? av : safeStringify(av)),
          hasValue: ah === true,
        };
      }).filter(Boolean) : [];
      const node = { tag, attrs, children: [] };
      stack[stack.length - 1].children.push(node);
      if (!safeGet(tok, 'selfClosing') && !VOID_TAGS.has(tag) && tag !== '[dynamic]') {
        if (stack.length <= MAX_NESTING_DEPTH) stack.push(node);
      }
      continue;
    }
    if (tokType === 'close') {
      const rawTag = safeGet(tok, 'tag');
      const tag = isTagLike(rawTag) ? normalizeTagName(rawTag) : '';
      if (!tag) continue;
      for (let s = stack.length - 1; s >= 1; s -= 1) {
        if (stack[s].tag === tag) {
          stack.length = s;
          break;
        }
      }
    }
  }

  return root;
}

function m0StaticClassesOf(node) {
  const out = new Set();
  const attrs = safeGet(node, 'attrs');
  if (!isArraySafe(attrs)) return [];
  for (const a of attrs) {
    if (!a || typeof a !== 'object') continue;
    const nameLower = safeGet(a, 'nameLower');
    const name = safeGet(a, 'name');
    const isClass = nameLower === 'class'
      || (nameLower == null && typeof name === 'string' && name.toLowerCase() === 'class');
    if (!isClass) continue;
    const v = safeGet(a, 'value');
    const s = v == null ? '' : safeStringify(v);
    for (const cls of s.split(/\s+/)) {
      if (cls && !cls.includes('__M0_EXPR_')) out.add(cls);
    }
  }
  return Array.from(out).sort(codeUnitCompare);
}

function splitClassTokens(classValue) {
  if (classValue == null) return [];
  if (isArraySafe(classValue)) {
    const out = [];
    for (let idx = 0; idx < classValue.length; idx += 1) {
      let item;
      try { item = classValue[idx]; } catch { continue; }
      if (item == null) continue;
      if (typeof item === 'number' && !Number.isFinite(item)) continue;
      const s = typeof item === 'string' ? item : (typeof item === 'number' || typeof item === 'bigint' || typeof item === 'boolean' ? safeStringify(item) : safeStringify(item));
      for (const tok of s.split(/\s+/)) {
        if (tok) out.push(tok);
      }
    }
    return out;
  }
  try {
    if (typeof Set !== 'undefined' && classValue instanceof Set) {
      let arr;
      try { arr = Array.from(classValue); } catch { return []; }
      return splitClassTokens(arr);
    }
  } catch { return []; }
  const t = typeof classValue;
  if (t === 'number') return Number.isFinite(classValue) ? safeStringify(classValue).split(/\s+/).filter(Boolean) : [];
  if (t === 'string' || t === 'bigint' || t === 'boolean') return safeStringify(classValue).split(/\s+/).filter(Boolean);
  if (t === 'symbol') return [];
  if (t === 'function') return [];
  return safeStringify(classValue).split(/\s+/).filter(Boolean);
}

function isFiniteNumberTokenOrBool(v) {
  return v === undefined || (typeof v === 'number' && Number.isFinite(v)) || typeof v === 'boolean';
}

function matchesDynamicToken(token, dynamicTokens, seen, depth) {
  if (!dynamicTokens) return false;
  const d = depth || 0;
  if (d > 32) return false;
  const seenSet = seen || new Set();
  if ((typeof dynamicTokens === 'object') || typeof dynamicTokens === 'function') {
    if (seenSet.has(dynamicTokens)) return false;
    if (typeof dynamicTokens === 'object') seenSet.add(dynamicTokens);
  }
  try {
    if (typeof dynamicTokens === 'function') {
      try { return Boolean(dynamicTokens(token)); } catch { return false; }
    }
    if (dynamicTokens instanceof RegExp) {
      try {
        const saved = dynamicTokens.lastIndex;
        let result = false;
        try {
          dynamicTokens.lastIndex = 0;
          result = dynamicTokens.test(token);
        } catch {
          const clone = new RegExp(dynamicTokens.source, dynamicTokens.flags);
          result = clone.test(token);
        } finally {
          try { dynamicTokens.lastIndex = typeof saved === 'number' ? saved : 0; } catch { /* ignore frozen */ }
        }
        return result;
      } catch { return false; }
    }
    if (isArraySafe(dynamicTokens) || dynamicTokens instanceof Set) {
      let items = [];
      try { items = Array.isArray(dynamicTokens) ? dynamicTokens : Array.from(dynamicTokens); } catch { return false; }
      for (let idx = 0; idx < items.length; idx += 1) {
        let item;
        try { item = items[idx]; } catch { continue; }
        if (matchesDynamicToken(token, item, seenSet, d + 1)) return true;
      }
      return false;
    }
    if (typeof dynamicTokens === 'string') return token === dynamicTokens;
    if (typeof dynamicTokens === 'object') {
      const nestedTokens = safeGet(dynamicTokens, 'tokens');
      if (nestedTokens && matchesDynamicToken(token, nestedTokens, seenSet, d + 1)) return true;
      const nestedPatterns = safeGet(dynamicTokens, 'patterns');
      if (nestedPatterns && matchesDynamicToken(token, nestedPatterns, seenSet, d + 1)) return true;
      const prefixes = safeGet(dynamicTokens, 'prefixes');
      const prefixList = normalizeStatePrefixes(prefixes, []);
      for (const prefix of prefixList) {
        if (typeof prefix === 'string' && prefix && token.startsWith(prefix)) return true;
      }
    }
    return false;
  } catch {
    return false;
  }
}

function normalizeStatePrefixes(input) {
  if (input === undefined) return undefined;
  if (input == null) return [];
  if (typeof input === 'string') return input ? [input] : [];
  if (isArraySafe(input)) {
    const out = [];
    for (let idx = 0; idx < input.length; idx += 1) {
      let item;
      try { item = input[idx]; } catch { continue; }
      if (item == null) continue;
      if (typeof item !== 'string') continue;
      out.push(item);
    }
    return out;
  }
  try {
    if (input instanceof Set) {
      const out = [];
      for (const item of input) if (typeof item === 'string') out.push(item);
      return out;
    }
  } catch { return []; }
  return [];
}

export function normalizeClasses(classValue, dynamicTokens, options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const keepStateClasses = safeGet(opts, 'keepStateClasses') === true;
  const keepRarityRaw = safeGet(opts, 'keepRarity');
  const keepRarity = keepRarityRaw === true || (keepStateClasses && keepRarityRaw === undefined);
  const keepNumericRaw = safeGet(opts, 'keepNumericClasses');
  const keepNumericClasses = keepNumericRaw === true || (keepStateClasses && keepNumericRaw === undefined);
  const stateClassesRaw = safeGet(opts, 'stateClasses');
  const extraState = stateClassesRaw ? new Set(splitClassTokens(stateClassesRaw)) : null;
  const statePrefixesRaw = safeGet(opts, 'statePrefixes');
  const prefixes = statePrefixesRaw !== undefined
    ? (normalizeStatePrefixes(statePrefixesRaw) || [])
    : (keepStateClasses ? [] : DEFAULT_STATE_PREFIXES);

  const out = new Set();
  for (const token of splitClassTokens(classValue)) {
    if (!token) continue;
    if (token.includes('__M0_EXPR_') || token.includes('__m0_expr_')) continue;
    if (token.includes('<') || token.includes('>')) continue;
    if (matchesDynamicToken(token, dynamicTokens)) continue;
    if (!keepNumericClasses && /^\d+$/.test(token)) continue;
    if (!keepRarity && token.startsWith('rarity-')) continue;
    if (!keepStateClasses) {
      if (DEFAULT_STATE_CLASS_SET.has(token)) continue;
      if (extraState && extraState.has(token)) continue;
      let hitPrefix = false;
      for (const prefix of prefixes) {
        if (prefix && token.startsWith(prefix)) {
          hitPrefix = true;
          break;
        }
      }
      if (hitPrefix) continue;
    }
    out.add(token);
  }
  return Array.from(out).sort(codeUnitCompare);
}

function attrValueFromList(attrs, wantedLower) {
  if (!attrs) return undefined;
  if (isArraySafe(attrs)) {
    for (let idx = 0; idx < attrs.length; idx += 1) {
      let a;
      try { a = attrs[idx]; } catch { continue; }
      if (!a || typeof a !== 'object') continue;
      let nameRaw = safeGet(a, 'nameLower');
      if (nameRaw == null || nameRaw === '') nameRaw = safeGet(a, 'name');
      const name = (typeof nameRaw === 'string' ? nameRaw : safeStringify(nameRaw || '')).toLowerCase();
      if (name === wantedLower) {
        const v = safeGet(a, 'value');
        return v == null ? '' : safeStringify(v);
      }
    }
    return undefined;
  }
  if (typeof attrs === 'object') {
    let keys;
    try { keys = Object.keys(attrs); } catch { return undefined; }
    for (const key of keys) {
      if (typeof key === 'string' && key.toLowerCase() === wantedLower) {
        const v = safeGet(attrs, key);
        return v == null ? '' : safeStringify(v);
      }
    }
  }
  return undefined;
}

function makeElementNode(tag, classValue, childNodes) {
  const attrs = [];
  if (classValue !== undefined && classValue !== null) {
    let value = '';
    let iterableItems = null;
    if (typeof classValue !== 'string') {
      try {
        if (classValue instanceof Set) iterableItems = Array.from(classValue);
      } catch { iterableItems = null; }
    }
    if (iterableItems) {
      value = iterableItems.map((c) => {
        if (c == null) return '';
        if (typeof c === 'number' && !Number.isFinite(c)) return '';
        return typeof c === 'string' ? c : safeStringify(c);
      }).filter(Boolean).join(' ');
    } else if (isArraySafe(classValue)) {
      value = classValue.map((c) => {
        if (c == null) return '';
        if (typeof c === 'number' && !Number.isFinite(c)) return '';
        return typeof c === 'string' ? c : safeStringify(c);
      }).filter(Boolean).join(' ');
    } else if (typeof classValue === 'number') {
      value = Number.isFinite(classValue) ? safeStringify(classValue) : '';
    } else if (typeof classValue === 'string' || typeof classValue === 'bigint' || typeof classValue === 'boolean') {
      value = safeStringify(classValue);
    } else {
      value = safeStringify(classValue);
    }
    attrs.push({ name: 'class', nameLower: 'class', value, hasValue: true });
  }
  return { tag: normalizeTagName(tag), attrs, children: isArraySafe(childNodes) ? childNodes : [] };
}

function collectAttrClassTokens(desc) {
  const tokens = [];
  const addValue = (v) => {
    if (v == null) return;
    if (isArraySafe(v)) {
      for (let idx = 0; idx < v.length; idx += 1) {
        let item;
        try { item = v[idx]; } catch { continue; }
        if (item == null) continue;
        const s = typeof item === 'string' ? item : safeStringify(item);
        for (const tok of s.split(/\s+/)) if (tok) tokens.push(tok);
      }
    } else {
      const s = typeof v === 'string' ? v : safeStringify(v);
      for (const tok of s.split(/\s+/)) if (tok) tokens.push(tok);
    }
  };
  const attrs = safeGet(desc, 'attrs');
  if (isArraySafe(attrs)) {
    for (let idx = 0; idx < attrs.length; idx += 1) {
      let a;
      try { a = attrs[idx]; } catch { continue; }
      if (!a || typeof a !== 'object') continue;
      let nameRaw = safeGet(a, 'nameLower');
      if (nameRaw == null || nameRaw === '') nameRaw = safeGet(a, 'name');
      const name = (typeof nameRaw === 'string' ? nameRaw : safeStringify(nameRaw || '')).toLowerCase();
      if (name === 'class') addValue(safeGet(a, 'value'));
    }
  } else if (attrs && typeof attrs === 'object') {
    let keys;
    try { keys = Object.keys(attrs); } catch { keys = []; }
    for (const key of keys) {
      if (typeof key === 'string' && key.toLowerCase() === 'class') addValue(safeGet(attrs, key));
    }
  }
  return tokens.length ? tokens.join(' ') : undefined;
}

function descriptorToNode(desc, options, depth) {
  const d = depth || 0;
  if (d > MAX_NESTING_DEPTH) return null;
  if (desc == null) return null;
  if (typeof desc === 'string') return makeElementNode(desc, undefined, []);
  if (typeof desc !== 'object') return null;
  let rawTag = safeGet(desc, 'tag');
  if (rawTag === undefined) rawTag = safeGet(desc, 'tagName');
  if (rawTag === '#text') {
    const t = safeGet(desc, 'text');
    return { tag: '#text', text: t == null ? '' : (typeof t === 'string' ? t : safeStringify(t)), attrs: [], children: [] };
  }
  if (rawTag === undefined || rawTag === null || rawTag === '') return null;
  if (!isTagLike(rawTag)) return null;

  const normalizedTag = normalizeTagName(rawTag);
  if (!normalizedTag) return null;
  let classValue;
  const classesRaw = safeGet(desc, 'classes');
  if (classesRaw !== undefined) classValue = classesRaw;
  else {
    const staticCls = attrValueFromList(safeGet(desc, 'staticAttrs'), 'class');
    const classNameRaw = safeGet(desc, 'className');
    const attrCls = collectAttrClassTokens(desc);
    classValue = staticCls !== undefined ? staticCls : (classNameRaw !== undefined ? classNameRaw : attrCls);
  }
  const childList = descriptorChildren(desc, options, d + 1);
  let effectiveClassValue = classValue;
  if (effectiveClassValue === undefined || effectiveClassValue === null || effectiveClassValue === '') {
    const parsedRaw = parsedRawSignatureChildren(desc, normalizedTag);
    if (parsedRaw && parsedRaw.node) {
      const rawClasses = m0StaticClassesOf(parsedRaw.node);
      if (rawClasses.length) effectiveClassValue = rawClasses;
    }
  }
  const node = makeElementNode(rawTag, effectiveClassValue, childList);
  node.tag = normalizedTag;
  return node;
}

function parseLooseShapeNodes(text) {
  const s = typeof text === 'string' ? text : safeStringify(text);
  const n = s.length;
  let i = 0;
  function skipSep() {
    while (i < n && (/\s/.test(s[i]) || s[i] === ',')) i += 1;
  }
  function readToken(stopAtParenComma) {
    let out = '';
    while (i < n) {
      const ch = s[i];
      if (ch === '\\' && i + 1 < n) {
        out += s[i + 1];
        i += 2;
        continue;
      }
      if (/\s/.test(ch) || ch === '.') break;
      if (stopAtParenComma && (ch === '(' || ch === ')' || ch === ',')) break;
      out += ch;
      i += 1;
    }
    return out;
  }
  function parseNode(depth) {
    if (depth > MAX_NESTING_DEPTH) return null;
    skipSep();
    const rawTag = readToken(true);
    if (!rawTag) return null;
    const tag = normalizeTagName(rawTag);
    if (!tag) return null;
    const classes = [];
    while (i < n && s[i] === '.') {
      i += 1;
      const cls = readToken(true);
      if (!cls) return null;
      classes.push(cls);
    }
    while (i < n && /\s/.test(s[i])) i += 1;
    if (s[i] !== '(') return null;
    i += 1;
    const children = [];
    for (;;) {
      skipSep();
      if (i >= n) return null;
      if (s[i] === ')') {
        i += 1;
        break;
      }
      const child = parseNode(depth + 1);
      if (!child) return null;
      children.push(child);
    }
    return makeElementNode(tag, classes.length ? classes : undefined, children);
  }
  const out = [];
  for (;;) {
    skipSep();
    if (i >= n) break;
    const node = parseNode(0);
    if (!node) return null;
    out.push(node);
  }
  return out.length ? out : null;
}

function rawSignatureOf(desc) {
  const tagSig = safeGet(desc, 'rawTagSignature');
  if (tagSig !== undefined) return tagSig;
  return safeGet(desc, 'rawComponentSignature');
}

function parsedRawSignatureChildren(desc, normalizedTag) {
  const rawSig = rawSignatureOf(desc);
  if (typeof rawSig !== 'string' || !rawSig.trim()) return null;
  const parsed = parseLooseShapeNodes(rawSig.trim());
  if (!parsed) return null;
  let nodes = parsed;
  if (nodes.length === 1 && nodes[0].tag === 'root' && normalizedTag !== 'root') {
    nodes = nodes[0].children;
  }
  if (nodes.length === 1 && normalizedTag && nodes[0].tag === normalizedTag) {
    return { node: nodes[0], children: nodes[0].children };
  }
  return { node: null, children: nodes };
}

function descriptorChildren(desc, opts, depth) {
  const d = depth || 0;
  if (d > MAX_NESTING_DEPTH) return [];
  const rawSig = rawSignatureOf(desc);
  if (rawSig !== undefined) {
    if (typeof rawSig !== 'string' || !rawSig.trim()) return [];
    const descTagRaw = safeGet(desc, 'tag') !== undefined ? safeGet(desc, 'tag') : safeGet(desc, 'tagName');
    const descTag = normalizeTagName(descTagRaw);
    const parsed = parsedRawSignatureChildren(desc, descTag);
    if (parsed) return parsed.children;
    return [{ tag: '#raw', rawChildSummary: rawSig.trim(), attrs: [], children: [] }];
  }
  const childrenRaw = safeGet(desc, 'children');
  if (isArraySafe(childrenRaw)) {
    const out = [];
    for (let idx = 0; idx < childrenRaw.length; idx += 1) {
      let child;
      try { child = childrenRaw[idx]; } catch { continue; }
      const n = descriptorToNode(child, opts, d);
      if (n) out.push(n);
    }
    return out;
  }
  if (childrenRaw && typeof childrenRaw === 'object') {
    const n = descriptorToNode(childrenRaw, opts, d);
    return n ? [n] : [];
  }
  if (typeof childrenRaw === 'string' && childrenRaw.trim() !== '') {
    const n = makeElementNode(childrenRaw.trim(), undefined, []);
    return n && n.tag ? [n] : [];
  }
  const childSummaryRaw = safeGet(desc, 'childSummary');
  if (childSummaryRaw !== undefined && childSummaryRaw !== null) {
    if (isArraySafe(childSummaryRaw)) {
      const out = [];
      for (let idx = 0; idx < childSummaryRaw.length; idx += 1) {
        let child;
        try { child = childSummaryRaw[idx]; } catch { continue; }
        const n = descriptorToNode(child, opts, d);
        if (n) out.push(n);
      }
      return out;
    }
    if (typeof childSummaryRaw !== 'string') return [];
    const text = childSummaryRaw.trim();
    if (!text) return [];
    if (text.includes('(')) {
      const parsed = parseLooseShapeNodes(text);
      if (parsed) return parsed;
      return [{ tag: '#raw', rawChildSummary: text, attrs: [], children: [] }];
    }
    return text.split(/[\s,]+/).filter(Boolean).map((t) => makeElementNode(t, undefined, [])).filter((n) => n.tag);
  }
  const childTagNamesRaw = safeGet(desc, 'childTagNames');
  if (childTagNamesRaw !== undefined && childTagNamesRaw !== null) {
    let tags;
    if (isArraySafe(childTagNamesRaw)) tags = childTagNamesRaw;
    else if (typeof childTagNamesRaw === 'string') tags = childTagNamesRaw.split(/[\s,]+/).filter(Boolean);
    else return [];
    const childClassesRaw = safeGet(desc, 'childClasses');
    const childClasses = isArraySafe(childClassesRaw) ? childClassesRaw : undefined;
    const out = [];
    for (let idx = 0; idx < tags.length; idx += 1) {
      let item;
      try { item = tags[idx]; } catch { continue; }
      if (item && typeof item === 'object') {
        const n = descriptorToNode(item, opts, d);
        if (n) out.push(n);
      } else if (isTagLike(item)) {
        let childCls;
        if (childClasses) {
          try { childCls = childClasses[idx]; } catch { childCls = undefined; }
        }
        const n = makeElementNode(item, childCls, []);
        if (n.tag) out.push(n);
      }
    }
    return out;
  }
  return [];
}

function inputToTreeRoot(input, options) {
  if (typeof input === 'string') {
    return parseHtmlFragmentTree(input);
  }
  if (input && typeof input === 'object') {
    const tag = safeGet(input, 'tag');
    const tagName = safeGet(input, 'tagName');
    const fragment = safeGet(input, 'fragment');
    const asFragment = safeGet(options, 'asFragment');
    if (tag === '#root' || tag === 'root' || tagName === '#root' || fragment === true || asFragment === true) {
      return { tag: '#root', attrs: [], children: descriptorChildren(input, options, 0) };
    }
    const node = descriptorToNode(input, options, 0);
    return { tag: '#root', attrs: [], children: node ? [node] : [] };
  }
  return { tag: '#root', attrs: [], children: [] };
}

function serializeTagShape(node, depth) {
  const d = depth || 0;
  if (!node || typeof node !== 'object') return '';
  const tag = safeGet(node, 'tag');
  if (tag === '#text') return '';
  if (tag === '#raw') {
    const r = safeGet(node, 'rawTagShape') || safeGet(node, 'rawChildSummary') || '';
    return `${tag}(${escapeSignatureToken(typeof r === 'string' ? r : safeStringify(r))},raw)`;
  }
  if (d > MAX_NESTING_DEPTH) return '';
  if (!tag) return '';
  const children = safeGet(node, 'children');
  const childList = isArraySafe(children) ? children.filter((c) => c && typeof c === 'object' && safeGet(c, 'tag') !== '#text') : [];
  const childShapes = [];
  for (const c of childList) {
    const s = serializeTagShape(c, d + 1);
    if (s !== '') childShapes.push(s);
  }
  return `${escapeSignatureToken(tag)}(${childShapes.join(',')})`;
}

function serializeComponentShape(node, depth) {
  const d = depth || 0;
  if (!node || typeof node !== 'object') return '';
  const tag = safeGet(node, 'tag');
  if (tag === '#text') return '';
  if (tag === '#raw') {
    const r = safeGet(node, 'rawChildSummary') || safeGet(node, 'rawComponentShape') || safeGet(node, 'rawTagShape') || '';
    return `${tag}(${escapeSignatureToken(typeof r === 'string' ? r : safeStringify(r))},raw)`;
  }
  if (d > MAX_NESTING_DEPTH) return '';
  if (!tag) return '';
  const classes = m0StaticClassesOf(node);
  const tagPart = classes.length
    ? `${escapeSignatureToken(tag)}.${classes.map((c) => escapeSignatureToken(c)).join('.')}`
    : escapeSignatureToken(tag);
  const children = safeGet(node, 'children');
  const childList = isArraySafe(children) ? children.filter((c) => c && typeof c === 'object' && safeGet(c, 'tag') !== '#text') : [];
  const childShapes = [];
  for (const c of childList) {
    const s = serializeComponentShape(c, d + 1);
    if (s !== '') childShapes.push(s);
  }
  return `${tagPart}(${childShapes.join(',')})`;
}

function countSignatureNodes(text) {
  if (typeof text !== 'string' || !text) return 0;
  let count = 0;
  let i = 0;
  let escaped = false;
  while (i < text.length) {
    const ch = text[i];
    if (escaped) { escaped = false; i += 1; continue; }
    if (ch === '\\') { escaped = true; i += 1; continue; }
    if (ch === '(') count += 1;
    i += 1;
  }
  return count;
}

function countElementNodesInTree(node, isRoot, depth) {
  const d = depth || 0;
  if (!node || typeof node !== 'object') return 0;
  const tag = safeGet(node, 'tag');
  if (tag === '#text') return 0;
  if (d > MAX_NESTING_DEPTH) return 0;
  if (tag === '#raw') {
    const raw = safeGet(node, 'rawChildSummary') || safeGet(node, 'rawTagShape') || safeGet(node, 'rawComponentShape') || '';
    return countSignatureNodes(typeof raw === 'string' ? raw : safeStringify(raw)) ;
  }
  let count = isRoot ? 0 : 1;
  const children = safeGet(node, 'children');
  if (isArraySafe(children)) {
    for (const child of children) count += countElementNodesInTree(child, false, d + 1);
  }
  return count;
}

function keysFromTreeRoot(root) {
  const children = safeGet(root, 'children');
  const top = isArraySafe(children) ? children.filter((c) => c && typeof c === 'object' && safeGet(c, 'tag') !== '#text') : [];
  const tagShapeSignature = `root(${top.map((n) => serializeTagShape(n, 0)).filter((s) => s !== '').join(',')})`;
  const componentShapeSignature = `root(${top.map((n) => serializeComponentShape(n, 0)).filter((s) => s !== '').join(',')})`;
  return {
    tagShapeSignature,
    tagShapeKey: tagShapeSignature,
    componentShapeSignature,
    componentShapeKey: `cs_${sha256Hex(componentShapeSignature).slice(0, 16)}`,
    elementCount: countElementNodesInTree(root, true, 0),
  };
}

export function computeShapeKeys(input, options) {
  const opts = options && typeof options === 'object' ? options : {};
  const root = inputToTreeRoot(input, opts);
  const keys = keysFromTreeRoot(root);
  if (safeGet(opts, 'includeTree') === true) return { ...keys, tree: root };
  return keys;
}

export function analyzeShapeKeys(input, options) {
  const opts = options && typeof options === 'object' ? options : {};
  let merged;
  try { merged = { ...opts, includeTree: true }; } catch { merged = { includeTree: true }; }
  return computeShapeKeys(input, merged);
}

export function tagShapeKey(input, options) {
  return computeShapeKeys(input, options).tagShapeKey;
}

export function componentShapeKey(input, options) {
  return computeShapeKeys(input, options).componentShapeKey;
}

function mapNodeClassesForBase(node, options, depth) {
  const d = depth || 0;
  if (!node || typeof node !== 'object') return;
  const tag = safeGet(node, 'tag');
  if (tag === '#text') return;
  if (d > MAX_NESTING_DEPTH) return;
  const mapped = safeGet(options, 'dynamicTokens') || undefined;
  const cleaned = normalizeClasses(m0StaticClassesOf(node), mapped, options);
  try {
    node.attrs = [{ name: 'class', nameLower: 'class', value: cleaned.join(' '), hasValue: true }];
  } catch { /* node may be frozen; internal nodes are ours, ignore */ }
  const children = safeGet(node, 'children');
  if (isArraySafe(children)) {
    for (const child of children) mapNodeClassesForBase(child, options, d + 1);
  }
}

export function computeBaseShapeKeys(input, options) {
  const opts = options && typeof options === 'object' ? options : {};
  const classOpts = {
    keepRarity: safeGet(opts, 'keepRarity') === true,
    keepStateClasses: safeGet(opts, 'keepStateClasses') === true,
    keepNumericClasses: safeGet(opts, 'keepNumericClasses') === true,
    stateClasses: safeGet(opts, 'stateClasses'),
    statePrefixes: safeGet(opts, 'statePrefixes'),
    dynamicTokens: safeGet(opts, 'dynamicTokens'),
  };
  const root = inputToTreeRoot(input, opts);
  const children = safeGet(root, 'children');
  if (isArraySafe(children)) {
    for (const child of children) mapNodeClassesForBase(child, classOpts, 0);
  }
  return keysFromTreeRoot(root);
}

export function parseShapeSignature(signature) {
  const s = signature == null ? '' : (typeof signature === 'string' ? signature : safeStringify(signature));
  let i = 0;
  const n = s.length;
  function fail(message) {
    throw new Error(`invalid shape signature at ${i}: ${message}`);
  }
  function skipWs() {
    while (i < n && /\s/.test(s[i])) i += 1;
  }
  function isStop(ch) {
    return ch === '.' || ch === '(' || ch === ',' || ch === ')' || /\s/.test(ch);
  }
  function readWord() {
    const start = i;
    let out = '';
    while (i < n) {
      if (s[i] === '\\' && i + 1 < n) {
        out += s[i + 1];
        i += 2;
        continue;
      }
      if (isStop(s[i])) break;
      out += s[i];
      i += 1;
    }
    if (i === start) fail('expected token');
    return out;
  }
  function parseRawToken() {
    const start = i;
    let out = '';
    while (i < n) {
      if (s[i] === '\\' && i + 1 < n) {
        out += s[i + 1];
        i += 2;
        continue;
      }
      if (s[i] === ',') break;
      if (s[i] === ')') break;
      out += s[i];
      i += 1;
    }
    if (i === start) fail('expected raw token');
    return out;
  }
  function parseNode(depth) {
    if (depth > MAX_NESTING_DEPTH) fail('nesting too deep');
    skipWs();
    const tag = readWord();
    if (tag === '#raw' && s[i] === '(') {
      i += 1;
      const raw = parseRawToken();
      if (s[i] !== ',') fail('expected "," in #raw node');
      i += 1;
      skipWs();
      const marker = readWord();
      if (marker !== 'raw') fail('expected "raw" marker in #raw node');
      skipWs();
      if (s[i] !== ')') fail('expected ")" after #raw node');
      i += 1;
      return { tag: '#raw', classes: [], children: [], raw };
    }
    const classes = [];
    while (i < n && s[i] === '.') {
      i += 1;
      classes.push(readWord());
    }
    skipWs();
    if (s[i] !== '(') fail(`expected "(" after ${tag}`);
    i += 1;
    const children = [];
    skipWs();
    if (s[i] === ')') {
      i += 1;
      return { tag, classes, children };
    }
    for (;;) {
      children.push(parseNode(depth + 1));
      skipWs();
      if (s[i] === ',') {
        i += 1;
        continue;
      }
      if (s[i] === ')') {
        i += 1;
        break;
      }
      fail('expected "," or ")"');
    }
    return { tag, classes, children };
  }
  const root = parseNode(0);
  skipWs();
  if (i !== n) fail('trailing characters');
  if (root.tag !== 'root') fail('signature must start with root(...)');
  return root;
}

function signatureNodeToInternal(node, depth) {
  const d = depth || 0;
  if (d > MAX_NESTING_DEPTH) return null;
  if (!node || typeof node !== 'object') return null;
  const rawChildren = safeGet(node, 'children');
  const children = [];
  if (isArraySafe(rawChildren)) {
    for (let idx = 0; idx < rawChildren.length; idx += 1) {
      let child;
      try { child = rawChildren[idx]; } catch { continue; }
      if (!child || typeof child !== 'object') continue;
      const c = signatureNodeToInternal(child, d + 1);
      if (c) children.push(c);
    }
  }
  let classValue = '';
  const classesRaw = safeGet(node, 'classes');
  if (isArraySafe(classesRaw) && classesRaw.length) {
    classValue = classesRaw.map((c) => {
      if (c == null) return '';
      if (typeof c === 'number' && !Number.isFinite(c)) return '';
      return typeof c === 'string' ? c : safeStringify(c);
    }).filter(Boolean).join(' ');
  } else if (typeof classesRaw === 'string' && classesRaw) {
    classValue = classesRaw;
  }
  const attrs = classValue
    ? [{ name: 'class', nameLower: 'class', value: classValue, hasValue: true }]
    : [];
  const rawTag = safeGet(node, 'tag');
  const tag = isTagLike(rawTag) ? normalizeTagName(rawTag) : '';
  if (!tag) return null;
  if (tag === '#raw') {
    const raw = safeGet(node, 'raw');
    return { tag: '#raw', rawChildSummary: typeof raw === 'string' ? raw : safeStringify(raw == null ? '' : raw), attrs: [], children };
  }
  return { tag, attrs, children };
}

export function shapeKeysFromSignature(signature, options) {
  const opts = options && typeof options === 'object' ? options : {};
  const parsed = typeof signature === 'string' ? parseShapeSignature(signature) : signature;
  let childList = [];
  if (parsed && typeof parsed === 'object') {
    const rawChildren = safeGet(parsed, 'children');
    if (isArraySafe(rawChildren)) {
      childList = [];
      for (let idx = 0; idx < rawChildren.length; idx += 1) {
        let child;
        try { child = rawChildren[idx]; } catch { continue; }
        if (!child || typeof child !== 'object') continue;
        const c = signatureNodeToInternal(child, 0);
        if (c) childList.push(c);
      }
    }
  }
  const root = { tag: '#root', attrs: [], children: childList };
  const keys = keysFromTreeRoot(root);
  if (safeGet(opts, 'normalized')) {
    const classOpts = {
      keepRarity: safeGet(opts, 'keepRarity') === true,
      keepStateClasses: safeGet(opts, 'keepStateClasses') === true,
      keepNumericClasses: safeGet(opts, 'keepNumericClasses') === true,
      dynamicTokens: safeGet(opts, 'dynamicTokens'),
    };
    for (const child of root.children) mapNodeClassesForBase(child, classOpts, 0);
    return keysFromTreeRoot(root);
  }
  return keys;
}
