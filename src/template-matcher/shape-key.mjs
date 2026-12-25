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
  const t = String(rawTag == null ? '' : rawTag).toLowerCase();
  return t.includes('__m0_expr_') ? '[dynamic]' : t;
}

function tokenizeHtmlFragment(input) {
  const s = String(input == null ? '' : input);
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
  const tokens = Array.isArray(input) ? input : tokenizeHtmlFragment(input);
  const root = { tag: '#root', attrs: [], children: [] };
  const stack = [root];

  for (const tok of tokens) {
    if (tok.type === 'comment' || tok.type === 'decl') continue;
    const top = stack[stack.length - 1];
    if (tok.type === 'text') {
      if (tok.text) top.children.push({ tag: '#text', text: tok.text, attrs: [], children: [] });
      continue;
    }
    if (tok.type === 'open') {
      const implied = IMPLIED_CLOSE[tok.tag];
      while (stack.length > 1 && implied && implied.has(stack[stack.length - 1].tag)) {
        stack.pop();
      }
      const node = { tag: tok.tag, attrs: tok.attrs.map((a) => ({ name: a.name, nameLower: a.nameLower, value: a.value, hasValue: a.hasValue })), children: [] };
      stack[stack.length - 1].children.push(node);
      if (!tok.selfClosing && !VOID_TAGS.has(tok.tag) && tok.tag !== '[dynamic]') {
        stack.push(node);
      }
      continue;
    }
    if (tok.type === 'close') {
      for (let s = stack.length - 1; s >= 1; s -= 1) {
        if (stack[s].tag === tok.tag) {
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
  for (const a of node.attrs || []) {
    if (a.nameLower === 'class') {
      for (const cls of String(a.value || '').split(/\s+/)) {
        if (cls && !cls.includes('__M0_EXPR_')) out.add(cls);
      }
    }
  }
  return Array.from(out).sort(codeUnitCompare);
}

function splitClassTokens(classValue) {
  if (classValue == null) return [];
  if (Array.isArray(classValue)) {
    const out = [];
    for (const item of classValue) {
      if (item == null) continue;
      for (const tok of String(item).split(/\s+/)) {
        if (tok) out.push(tok);
      }
    }
    return out;
  }
  if (typeof Set !== 'undefined' && classValue instanceof Set) {
    return splitClassTokens(Array.from(classValue));
  }
  return String(classValue).split(/\s+/).filter(Boolean);
}

function matchesDynamicToken(token, dynamicTokens) {
  if (!dynamicTokens) return false;
  if (typeof dynamicTokens === 'function') return Boolean(dynamicTokens(token));
  if (dynamicTokens instanceof RegExp) {
    dynamicTokens.lastIndex = 0;
    return dynamicTokens.test(token);
  }
  if (Array.isArray(dynamicTokens) || dynamicTokens instanceof Set) {
    for (const item of dynamicTokens) {
      if (matchesDynamicToken(token, item)) return true;
    }
    return false;
  }
  if (typeof dynamicTokens === 'string') return token === dynamicTokens;
  if (typeof dynamicTokens === 'object') {
    if (dynamicTokens.tokens && matchesDynamicToken(token, dynamicTokens.tokens)) return true;
    if (dynamicTokens.patterns && matchesDynamicToken(token, dynamicTokens.patterns)) return true;
    if (Array.isArray(dynamicTokens.prefixes)) {
      for (const prefix of dynamicTokens.prefixes) {
        if (prefix && token.startsWith(prefix)) return true;
      }
    }
  }
  return false;
}

export function normalizeClasses(classValue, dynamicTokens, options = {}) {
  const opts = options || {};
  const keepStateClasses = opts.keepStateClasses === true;
  const keepRarity = opts.keepRarity === true || (keepStateClasses && opts.keepRarity === undefined);
  const keepNumericClasses = opts.keepNumericClasses === true || (keepStateClasses && opts.keepNumericClasses === undefined);
  const extraState = opts.stateClasses ? new Set(splitClassTokens(opts.stateClasses)) : null;
  const prefixes = opts.statePrefixes !== undefined
    ? (opts.statePrefixes || [])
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
  if (Array.isArray(attrs)) {
    for (const a of attrs) {
      if (!a) continue;
      const name = String(a.nameLower || a.name || '').toLowerCase();
      if (name === wantedLower) return String(a.value == null ? '' : a.value);
    }
    return undefined;
  }
  if (typeof attrs === 'object') {
    for (const key of Object.keys(attrs)) {
      if (key.toLowerCase() === wantedLower) return String(attrs[key] == null ? '' : attrs[key]);
    }
  }
  return undefined;
}

function makeElementNode(tag, classValue, childNodes) {
  const attrs = [];
  if (classValue !== undefined && classValue !== null) {
    const value = Array.isArray(classValue) ? classValue.join(' ') : String(classValue);
    attrs.push({ name: 'class', nameLower: 'class', value, hasValue: true });
  }
  return { tag: normalizeTagName(tag), attrs, children: childNodes || [] };
}

function descriptorToNode(desc, options) {
  const opts = options || {};
  if (desc == null) return null;
  if (typeof desc === 'string') return makeElementNode(desc, undefined, []);
  if (typeof desc !== 'object') return null;
  const rawTag = desc.tag !== undefined ? desc.tag : desc.tagName;
  if (rawTag === '#text') return { tag: '#text', text: desc.text || '', attrs: [], children: [] };
  if (rawTag === undefined || rawTag === null || rawTag === '') return null;

  const normalizedTag = normalizeTagName(rawTag);
  let classValue;
  if (desc.classes !== undefined) classValue = desc.classes;
  else {
    const staticCls = attrValueFromList(desc.staticAttrs, 'class');
    classValue = staticCls !== undefined ? staticCls : (desc.className !== undefined ? desc.className : attrValueFromList(desc.attrs, 'class'));
  }
  const childList = descriptorChildren(desc, opts);
  const node = makeElementNode(rawTag, classValue, childList);
  node.tag = normalizedTag;
  return node;
}

function descriptorChildren(desc, opts) {
  if (desc.rawTagSignature !== undefined || desc.rawComponentSignature !== undefined) {
    return [];
  }
  if (Array.isArray(desc.children)) {
    const out = [];
    for (const child of desc.children) {
      const n = descriptorToNode(child, opts);
      if (n) out.push(n);
    }
    return out;
  }
  if (desc.childSummary !== undefined && desc.childSummary !== null) {
    if (Array.isArray(desc.childSummary)) {
      const out = [];
      for (const child of desc.childSummary) {
        const n = descriptorToNode(child, opts);
        if (n) out.push(n);
      }
      return out;
    }
    const text = String(desc.childSummary).trim();
    if (!text) return [];
    if (text.includes('(')) return [{ tag: '#raw', rawChildSummary: text, attrs: [], children: [] }];
    return text.split(/[\s,]+/).filter(Boolean).map((t) => makeElementNode(t, undefined, []));
  }
  if (desc.childTagNames !== undefined && desc.childTagNames !== null) {
    const tags = Array.isArray(desc.childTagNames)
      ? desc.childTagNames
      : String(desc.childTagNames).split(/[\s,]+/).filter(Boolean);
    const out = [];
    tags.forEach((item, idx) => {
      if (item && typeof item === 'object') {
        const n = descriptorToNode(item, opts);
        if (n) out.push(n);
      } else {
        const childCls = Array.isArray(desc.childClasses) ? desc.childClasses[idx] : undefined;
        out.push(makeElementNode(String(item), childCls, []));
      }
    });
    return out;
  }
  return [];
}

function inputToTreeRoot(input, options = {}) {
  if (typeof input === 'string') {
    return parseHtmlFragmentTree(input);
  }
  if (input && typeof input === 'object') {
    if (input.tag === '#root' || input.tag === 'root' || input.tagName === '#root' || input.fragment === true || options.asFragment === true) {
      return { tag: '#root', attrs: [], children: descriptorChildren(input, options) };
    }
    const node = descriptorToNode(input, options);
    return { tag: '#root', attrs: [], children: node ? [node] : [] };
  }
  return { tag: '#root', attrs: [], children: [] };
}

function serializeTagShape(node) {
  if (!node || node.tag === '#text') return '';
  if (node.tag === '#raw') return String(node.rawTagShape || node.rawChildSummary || '');
  const childShapes = (node.children || []).filter((c) => c && c.tag !== '#text').map(serializeTagShape).filter((s) => s !== '');
  return `${node.tag}(${childShapes.join(',')})`;
}

function serializeComponentShape(node) {
  if (!node || node.tag === '#text') return '';
  if (node.tag === '#raw') return String(node.rawChildSummary || '');
  const classes = m0StaticClassesOf(node);
  const tagPart = classes.length ? `${node.tag}.${classes.join('.')}` : node.tag;
  const childShapes = (node.children || []).filter((c) => c && c.tag !== '#text').map(serializeComponentShape).filter((s) => s !== '');
  return `${tagPart}(${childShapes.join(',')})`;
}

function countElementNodesInTree(node, isRoot = false) {
  if (!node || node.tag === '#text') return 0;
  let count = isRoot ? 0 : (node.tag === '#raw' ? 0 : 1);
  for (const child of node.children || []) count += countElementNodesInTree(child, false);
  return count;
}

function keysFromTreeRoot(root) {
  const top = (root.children || []).filter((c) => c && c.tag !== '#text');
  const tagShapeSignature = `root(${top.map(serializeTagShape).join(',')})`;
  const componentShapeSignature = `root(${top.map(serializeComponentShape).join(',')})`;
  return {
    tagShapeSignature,
    tagShapeKey: tagShapeSignature,
    componentShapeSignature,
    componentShapeKey: `cs_${sha256Hex(componentShapeSignature).slice(0, 16)}`,
    elementCount: countElementNodesInTree(root, true),
  };
}

export function computeShapeKeys(input, options = {}) {
  const root = inputToTreeRoot(input, options);
  const keys = keysFromTreeRoot(root);
  if (options.includeTree === true) return { ...keys, tree: root };
  return keys;
}

export function analyzeShapeKeys(input, options = {}) {
  return computeShapeKeys(input, { ...options, includeTree: true });
}

export function tagShapeKey(input, options = {}) {
  return computeShapeKeys(input, options).tagShapeKey;
}

export function componentShapeKey(input, options = {}) {
  return computeShapeKeys(input, options).componentShapeKey;
}

function mapNodeClassesForBase(node, options) {
  if (!node || node.tag === '#text') return;
  const mapped = options && options.dynamicTokens ? options.dynamicTokens : undefined;
  const cleaned = normalizeClasses(m0StaticClassesOf(node), mapped, options);
  node.attrs = [{ name: 'class', nameLower: 'class', value: cleaned.join(' '), hasValue: true }];
  for (const child of node.children || []) mapNodeClassesForBase(child, options);
}

export function computeBaseShapeKeys(input, options = {}) {
  const opts = options || {};
  const classOpts = {
    keepRarity: opts.keepRarity === true,
    keepStateClasses: opts.keepStateClasses === true,
    keepNumericClasses: opts.keepNumericClasses === true,
    stateClasses: opts.stateClasses,
    statePrefixes: opts.statePrefixes,
    dynamicTokens: opts.dynamicTokens,
  };
  const root = inputToTreeRoot(input, options);
  for (const child of root.children || []) mapNodeClassesForBase(child, classOpts);
  return keysFromTreeRoot(root);
}

export function parseShapeSignature(signature) {
  const s = String(signature == null ? '' : signature);
  let i = 0;
  const n = s.length;
  function fail(message) {
    throw new Error(`invalid shape signature at ${i}: ${message}`);
  }
  function skipWs() {
    while (i < n && /\s/.test(s[i])) i += 1;
  }
  function readWord(stops) {
    const start = i;
    while (i < n && !stops.has(s[i])) i += 1;
    if (i === start) fail('expected token');
    return s.slice(start, i);
  }
  function parseNode() {
    skipWs();
    const tag = readWord(new Set(['.', '(', ',', ')', ' ']));
    const classes = [];
    while (i < n && s[i] === '.') {
      i += 1;
      classes.push(readWord(new Set(['.', '(', ',', ')', ' '])));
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
      children.push(parseNode());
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
  const root = parseNode();
  skipWs();
  if (i !== n) fail('trailing characters');
  if (root.tag !== 'root') fail('signature must start with root(...)');
  return root;
}

function signatureNodeToInternal(node) {
  const children = [];
  for (const child of node.children || []) {
    const c = signatureNodeToInternal(child);
    if (c) children.push(c);
  }
  const attrs = node.classes && node.classes.length
    ? [{ name: 'class', nameLower: 'class', value: node.classes.join(' '), hasValue: true }]
    : [];
  return { tag: normalizeTagName(node.tag), attrs, children };
}

export function shapeKeysFromSignature(signature, options = {}) {
  const parsed = typeof signature === 'string' ? parseShapeSignature(signature) : signature;
  const root = { tag: '#root', attrs: [], children: (parsed.children || []).map(signatureNodeToInternal) };
  const keys = keysFromTreeRoot(root);
  if (options.normalized) {
    const classOpts = {
      keepRarity: options.keepRarity === true,
      keepStateClasses: options.keepStateClasses === true,
      keepNumericClasses: options.keepNumericClasses === true,
      dynamicTokens: options.dynamicTokens,
    };
    for (const child of root.children) mapNodeClassesForBase(child, classOpts);
    return keysFromTreeRoot(root);
  }
  return keys;
}
