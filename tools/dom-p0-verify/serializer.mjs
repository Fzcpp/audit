// Deterministic DOM serialization for trace snapshots (pure JS, no Node builtins).
// Canonical outerHTML is identical on real DOM Elements and pure-JS host nodes:
//  - attributes sorted by name, values HTML-escaped
//  - class reduced to its non-empty ordered token list (class="" omitted when no tokens)
//  - inline style declarations normalized to sorted `prop:value` pairs
//  - data-* internal uid bookkeeping attributes stripped

export const HTML_VOID_TAGS = new Set([
  'area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta',
  'param', 'source', 'track', 'wbr',
]);

const RAW_TEXT_TAGS = new Set(['script', 'style']);

export function escapeTextForHtml(value) {
  return String(value == null ? '' : value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/\u00a0/g, '&nbsp;');
}

export function escapeAttrForHtml(value) {
  return String(value == null ? '' : value)
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/\u00a0/g, '&nbsp;');
}

function compareStrings(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function splitStyleDeclarationsSafe(text) {
  const out = [];
  const s = String(text || '');
  let start = 0;
  let depth = 0;
  let quote = '';
  for (let i = 0; i < s.length; i += 1) {
    const ch = s[i];
    if (quote) {
      if (ch === '\\') { i += 1; continue; }
      if (ch === quote) quote = '';
      continue;
    }
    if (ch === '"' || ch === "'") { quote = ch; continue; }
    if (ch === '(') depth += 1;
    else if (ch === ')' && depth > 0) depth -= 1;
    else if (ch === ';' && depth === 0) {
      out.push(s.slice(start, i));
      start = i + 1;
    }
  }
  out.push(s.slice(start));
  return out;
}

export function canonicalStyleString(styleText) {
  const decls = new Map();
  for (const part of splitStyleDeclarationsSafe(styleText)) {
    let colon = -1;
    let depth = 0;
    let quote = '';
    for (let i = 0; i < part.length; i += 1) {
      const ch = part[i];
      if (quote) {
        if (ch === '\\') { i += 1; continue; }
        if (ch === quote) quote = '';
        continue;
      }
      if (ch === '"' || ch === "'") { quote = ch; continue; }
      if (ch === '(') depth += 1;
      else if (ch === ')' && depth > 0) depth -= 1;
      else if (ch === ':' && depth === 0) { colon = i; break; }
    }
    if (colon < 0) continue;
    const prop = part.slice(0, colon).trim().toLowerCase();
    const val = part.slice(colon + 1).trim();
    if (prop && val) decls.set(prop, val);
  }
  return Array.from(decls.entries()).sort((a, b) => compareStrings(a[0], b[0]))
    .map(([k, v]) => `${k}:${v}`).join(';');
}

export function canonicalizeOuterHtml(html) {
  let s = String(html == null ? '' : html).replace(/\s+data-uid="[^"]*"/g, '');
  s = s.replace(/(<[a-zA-Z][a-zA-Z0-9:-]*)((?:\s+[a-zA-Z_:][a-zA-Z0-9_:.-]*(?:="[^"]*")?)*)\s*>/g, (whole, tag, rawAttrs) => {
    const lowerTag = tag.toLowerCase().replace(/^</, '');
    const pairs = [];
    const re = /\s+([a-zA-Z_:][a-zA-Z0-9_:.-]*)(?:="([^"]*)")?/g;
    let m;
    while ((m = re.exec(rawAttrs))) {
      const name = m[1];
      const val = m[2] === undefined ? '' : m[2];
      if (name === 'class') {
        const toks = val.split(/[\t\n\f\r ]+/).filter(Boolean);
        if (toks.length) pairs.push(['class', toks.join(' ')]);
      } else if (name === 'style') {
        const cs = canonicalStyleString(val.replace(/&quot;/g, '"'));
        if (cs) pairs.push(['style', cs.replace(/"/g, '&quot;')]);
      } else {
        pairs.push([name, val]);
      }
    }
    pairs.sort((a, b) => compareStrings(a[0], b[0]));
    const attrStr = pairs.map(([k, v]) => ` ${k}="${v}"`).join('');
    if (HTML_VOID_TAGS.has(lowerTag)) return `<${lowerTag}${attrStr}>`;
    return `<${lowerTag}${attrStr}>`;
  });
  return s;
}

function isTextLike(node) {
  return node && (node.nodeType === 3 || node.tagName === '#TEXT' || node.tagName === '#text');
}

function nodeChildrenArray(node) {
  if (!node) return [];
  if (node.childNodes && typeof node.childNodes.length === 'number') {
    return Array.from(node.childNodes).filter((c) => c && !c._pseudo);
  }
  if (Array.isArray(node._children)) return node._children.filter((c) => c && !c._pseudo);
  return [];
}

function toKebab(key) {
  return String(key).startsWith('--') ? String(key) : String(key).replace(/[A-Z]/g, (c) => '-' + c.toLowerCase());
}

function styleBagString(node) {
  if (node.style && node.style._values) {
    const sv = node.style._values;
    const keys = Object.keys(sv).filter((k) => sv[k] !== undefined && sv[k] !== '');
    return keys.map((k) => `${toKebab(k)}:${sv[k]}`).join(';');
  }
  if (node.attrs && typeof node.attrs.style === 'string') return node.attrs.style;
  return '';
}

function isRealDomElement(node) {
  return !!(node && typeof node.getAttributeNames === 'function' && typeof node.attributes === 'object' && node.attributes !== null && typeof node.attributes.length === 'number');
}

function classRawOfNode(node) {
  if (!node || typeof node !== 'object') return undefined;
  if (Object.prototype.hasOwnProperty.call(node, '_classAttr')) {
    if (node._classAttr !== undefined && node._classAttr !== null) return String(node._classAttr);
  }
  if (node.attrs && typeof node.attrs === 'object' && Object.prototype.hasOwnProperty.call(node.attrs, 'class')) {
    const v = node.attrs.class;
    if (v !== undefined && v !== null) return String(v);
  }
  return undefined;
}

function classTokensCollapsed(raw) {
  return String(raw).split(/[\t\n\f\r ]+/).filter(Boolean);
}

function attrPairsOf(node) {
  const pairs = new Map();
  if (isRealDomElement(node) || node.__domNode) {
    const realEl = node.__domNode || node;
    for (const k of realEl.getAttributeNames()) {
      if (k === 'data-uid') continue;
      const v = realEl.getAttribute(k);
      if (v !== null && v !== undefined) pairs.set(String(k), String(v));
    }
    // On real DOM keep class attr if non-empty tokens
    const c = realEl.getAttribute('class');
    if (c !== null) {
      const toks = String(c).split(/[\t\n\f\r ]+/).filter(Boolean);
      if (toks.length) pairs.set('class', toks.join(' '));
      else pairs.delete('class');
    }
  } else {
    if (node.attrs && typeof node.attrs === 'object') {
      for (const k of Object.keys(node.attrs)) {
        const v = node.attrs[k];
        if (v !== undefined && v !== null && k !== 'class' && k !== 'id' && k !== 'data-uid') {
          pairs.set(String(k), String(v));
        }
      }
    }
    const idVal = node._id !== undefined && node._id !== null && node._id !== ''
      ? String(node._id) : (node.id ? String(node.id) : '');
    if (idVal) pairs.set('id', idVal);
    const clsRaw = classRawOfNode(node);
    if (clsRaw !== undefined) {
      // Chrome class snapshots collapse ASCII whitespace runs without deduplicating tokens.
      const toks = classTokensCollapsed(clsRaw);
      if (toks.length) pairs.set('class', toks.join(' '));
    } else {
      const clsTokens = node._classes instanceof Set
        ? Array.from(node._classes).map(String)
        : (typeof node.className === 'string' ? classTokensCollapsed(node.className) : []);
      if (clsTokens.length) pairs.set('class', clsTokens.join(' '));
    }
    const s = styleBagString(node);
    if (s) pairs.set('style', s);
  }
  const out = [];
  for (const [k, v] of pairs) {
    if (k === 'class') {
      const toks = v.split(/[\t\n\f\r ]+/).filter(Boolean);
      if (toks.length) out.push(['class', toks.join(' ')]);
    } else if (k === 'style') {
      const cs = canonicalStyleString(v);
      if (cs) out.push(['style', cs]);
    } else {
      out.push([k, v]);
    }
  }
  out.sort((a, b) => compareStrings(a[0], b[0]));
  return out;
}

export function serializeNodeOuter(node) {
  if (!node) return '';
  if (node.nodeType === 8 || node.tagName === '#COMMENT') {
    return '<!--' + String(node._text !== undefined ? node._text : (node.nodeValue || node.textContent || '')) + '-->';
  }
  if (isTextLike(node)) {
    const t = (node.nodeValue !== undefined && node.nodeValue !== null) && node.nodeType === 3
      ? node.nodeValue
      : (node._text !== undefined ? node._text : (node.textContent || ''));
    return escapeTextForHtml(t);
  }
  const tag = String(node.tagName || node.nodeName || 'div').toLowerCase();
  const attrs = attrPairsOf(node).map(([k, v]) => ` ${k}="${escapeAttrForHtml(v)}"`).join('');
  if (HTML_VOID_TAGS.has(tag)) return `<${tag}${attrs}>`;
  let inner;
  if (RAW_TEXT_TAGS.has(tag)) {
    inner = nodeChildrenArray(node).map((c) => String(c.nodeType === 3 ? (c.nodeValue !== undefined && c.nodeValue !== null ? c.nodeValue : (c._text || '')) : (c._text !== undefined ? c._text : (c.textContent || '')))).join('');
  } else {
    inner = nodeChildrenArray(node).map(serializeNodeOuter).join('');
  }
  return `<${tag}${attrs}>${inner}</${tag}>`;
}

export function serializeNodeInner(node) {
  if (!node) return '';
  return nodeChildrenArray(node).map(serializeNodeOuter).join('');
}

export function nodeTextContent(node) {
  if (!node) return '';
  if (node.nodeType === 8 || node.tagName === '#COMMENT') return '';
  if (typeof node.textContent === 'string') {
    if (node.childNodes && typeof node.childNodes.length === 'number') return node.textContent;
    if (node.nodeType === 3 || isTextLike(node)) return node._text !== undefined ? String(node._text) : node.textContent;
  }
  if (Array.isArray(node._children)) {
    return node._children.filter((c) => c && !c._pseudo).map(nodeTextContent).join('');
  }
  return node._text !== undefined ? String(node._text) : '';
}

export function attributesSnapshot(node) {
  const out = {};
  for (const [k, v] of attrPairsOf(node)) {
    if (k === 'class' || k === 'style') continue;
    out[k] = v;
  }
  if (isRealDomElement(node) || node.__domNode) {
    const realEl = node.__domNode || node;
    const c = realEl.getAttribute('class');
    if (c !== null && c !== undefined) {
      const toks = classTokensCollapsed(c);
      if (toks.length) out.class = toks.join(' ');
    }
  } else if (out.class === undefined) {
    const clsRaw = classRawOfNode(node);
    if (clsRaw !== undefined) {
      const toks = classTokensCollapsed(clsRaw);
      if (toks.length) out.class = toks.join(' ');
    } else if (node._classes && node._classes.size > 0) {
      out.class = Array.from(node._classes).join(' ');
    }
  }
  return out;
}

export function datasetSnapshot(node) {
  const out = {};
  const pairs = attrPairsOf(node);
  for (const [k, v] of pairs) {
    if (k.startsWith('data-') && k.length > 5) out[k.slice(5)] = v;
  }
  return out;
}
