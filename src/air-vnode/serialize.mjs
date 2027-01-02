import { canonicalAttrName, canonicalSvgTagName } from './helpers.mjs';
/**
 * 纯 JS HTML 序列化与实体辅助（无 DOM 依赖，可浏览器/wx 复用）。
 * rawtext（script/style）内容原样输出；RCDATA（textarea/title）按文本转义，
 * 以便再次解析时实体解码回原文。公开的 parse/serialize 入口在 html-parser.mjs。
 *
 * Serialization rules (HTML fragment serialization, M1030):
 * - Text nodes: `&` -> `&amp;`, `<` -> `&lt;`, `>` -> `&gt;`, NBSP -> `&nbsp;`.
 *   A node value is already the unescaped string, so escaping each `&` once
 *   is correct, never a double-escape: value `&amp;` serializes to
 *   `&amp;amp;` and parses back to `&amp;`.
 * - Attributes (always double-quoted): `&` -> `&amp;`, `"` -> `&quot;`,
 *   NBSP -> `&nbsp;`. `<`/`>` stay literal inside the quoted value and
 *   round-trip unchanged.
 * - Raw-text children of HTML `script`/`style` print verbatim (no entity
 *   escaping); SVG `script`/`style`/`title` are ordinary elements there.
 * - Void HTML elements (`img`, `br`, `input`, ...) print no end tag and no
 *   `/>` when childless. Per the documented AIR (M599) tolerance a void
 *   element that was given children keeps them visible (`<br>x</br>`)
 *   instead of silently dropping them. Foreign (SVG) elements always print
 *   an explicit end tag (`<rect></rect>`, never a void shortcut), even when
 *   the tag name collides with an HTML void name.
 * - SVG tag/attribute case is preserved via `canonicalSvgTagName` /
 *   `canonicalAttrName` (e.g. `viewBox`, `preserveAspectRatio`,
 *   `linearGradient`); HTML names are lowercased.
 */
// Serializers emit NBSP as &nbsp; (HTML fragment serialization), so a
// parse->serialize->parse round trip preserves U+00A0 and stays byte stable.
const ESCAPE_TEXT_FIRST_RE = /[&<>\u00a0]/;
// HOTB11: escapeText/escapeAttr are pure string functions (same input, same
// output, no DOM state), so short strings get a bounded memo. Long inputs skip
// the memo so cache entries stay small; the memo clears when it fills.
const ESCAPE_MEMO_MAX = 512;
const ESCAPE_MEMO_MAX_INPUT = 128;
const ESCAPE_TEXT_MEMO = new Map();
const ESCAPE_ATTR_MEMO = new Map();
function escapeMemoPut(memo, key, value) {
  if (memo.size >= ESCAPE_MEMO_MAX) memo.clear();
  memo.set(key, value);
  return value;
}
export function escapeText(s) {
  const str = String(s);
  const cacheable = str.length <= ESCAPE_MEMO_MAX_INPUT;
  if (cacheable) {
    const hit = ESCAPE_TEXT_MEMO.get(str);
    if (hit !== undefined) return hit;
  }
  let first;
  if (str.length <= 256) {
    first = str.search(ESCAPE_TEXT_FIRST_RE);
  } else {
    const a = str.indexOf('&');
    const b = str.indexOf('<');
    const c = str.indexOf('>');
    const d = str.indexOf('\u00a0');
    first = a;
    if (b !== -1 && (first === -1 || b < first)) first = b;
    if (c !== -1 && (first === -1 || c < first)) first = c;
    if (d !== -1 && (first === -1 || d < first)) first = d;
  }
  if (first < 0) return cacheable ? escapeMemoPut(ESCAPE_TEXT_MEMO, str, str) : str;
  const n = str.length;
  let out = str.slice(0, first);
  let start = first;
  for (let i = first; i < n; i++) {
    const c = str.charCodeAt(i);
    let rep;
    if (c === 38) rep = '&amp;';
    else if (c === 60) rep = '&lt;';
    else if (c === 62) rep = '&gt;';
    else if (c === 160) rep = '&nbsp;';
    else continue;
    out += str.slice(start, i) + rep;
    start = i + 1;
  }
  const result = out + str.slice(start);
  return cacheable ? escapeMemoPut(ESCAPE_TEXT_MEMO, str, result) : result;
}
const ESCAPE_ATTR_FIRST_RE = /[&"\u00a0]/;
export function escapeAttr(s) {
  const str = String(s);
  const cacheable = str.length <= ESCAPE_MEMO_MAX_INPUT;
  if (cacheable) {
    const hit = ESCAPE_ATTR_MEMO.get(str);
    if (hit !== undefined) return hit;
  }
  let first;
  if (str.length <= 256) {
    first = str.search(ESCAPE_ATTR_FIRST_RE);
  } else {
    const a = str.indexOf('&');
    const b = str.indexOf('"');
    const d = str.indexOf('\u00a0');
    first = a;
    if (b !== -1 && (first === -1 || b < first)) first = b;
    if (d !== -1 && (first === -1 || d < first)) first = d;
  }
  if (first < 0) return cacheable ? escapeMemoPut(ESCAPE_ATTR_MEMO, str, str) : str;
  const n = str.length;
  let out = str.slice(0, first);
  let start = first;
  for (let i = first; i < n; i++) {
    const c = str.charCodeAt(i);
    let rep;
    if (c === 38) rep = '&amp;';
    else if (c === 34) rep = '&quot;';
    else if (c === 160) rep = '&nbsp;';
    else continue;
    out += str.slice(start, i) + rep;
    start = i + 1;
  }
  const result = out + str.slice(start);
  return cacheable ? escapeMemoPut(ESCAPE_ATTR_MEMO, str, result) : result;
}
function entityTable(cpMap) {
  const out = { __proto__: null };
  for (const [k, v] of Object.entries(cpMap)) out[k] = String.fromCodePoint(v);
  return Object.freeze(out);
}
// Semicolon named references: the M633 core set (24) plus the Latin-1 /
// symbol / ASCII-punctuation subset added in M649 (279). Multi-code-point
// HTML names (e.g. &NotEqualT;) and the remaining ~2000 names stay literal.
const NAMED_ENTITIES = entityTable({
  AMP: 0x0026, COPY: 0x00A9, GT: 0x003E, LT: 0x003C, QUOT: 0x0022, REG: 0x00AE,
  amp: 0x0026, apos: 0x0027, copy: 0x00A9, gt: 0x003E, hellip: 0x2026, laquo: 0x00AB,
  ldquo: 0x201C, lsquo: 0x2018, lt: 0x003C, mdash: 0x2014, nbsp: 0x00A0, ndash: 0x2013,
  quot: 0x0022, raquo: 0x00BB, rdquo: 0x201D, reg: 0x00AE, rsquo: 0x2019, trade: 0x2122,
  Alpha: 0x0391, Beta: 0x0392, Chi: 0x03A7, Dagger: 0x2021, Delta: 0x0394, Epsilon: 0x0395,
  Eta: 0x0397, Gamma: 0x0393, Iota: 0x0399, Kappa: 0x039A, Lambda: 0x039B, Mu: 0x039C,
  NewLine: 0x000A, Nu: 0x039D, OElig: 0x0152, Omega: 0x03A9, Omicron: 0x039F, Phi: 0x03A6,
  Pi: 0x03A0, Prime: 0x2033, Psi: 0x03A8, Rho: 0x03A1, Scaron: 0x0160, Sigma: 0x03A3,
  Tab: 0x0009, Tau: 0x03A4, Theta: 0x0398, Upsilon: 0x03A5, Xi: 0x039E, Yuml: 0x0178,
  Zeta: 0x0396, alefsym: 0x2135, alpha: 0x03B1, and: 0x2227, ang: 0x2220, asymp: 0x2248,
  bdquo: 0x201E, beta: 0x03B2, bull: 0x2022, cap: 0x2229, chi: 0x03C7, circ: 0x02C6,
  clubs: 0x2663, colon: 0x003A, comma: 0x002C, cong: 0x2245, cup: 0x222A, dagger: 0x2020,
  darr: 0x2193, delta: 0x03B4, empty: 0x2205, emsp: 0x2003, ensp: 0x2002, epsilon: 0x03B5,
  equals: 0x003D, equiv: 0x2261, eta: 0x03B7, euro: 0x20AC, excl: 0x0021, exist: 0x2203,
  fnof: 0x0192, forall: 0x2200, frasl: 0x2044, gamma: 0x03B3, ge: 0x2265, harr: 0x2194,
  hearts: 0x2665, image: 0x2111, infin: 0x221E, int: 0x222B, iota: 0x03B9, isin: 0x2208,
  kappa: 0x03BA, lambda: 0x03BB, lang: 0x27E8, larr: 0x2190, lceil: 0x2308, lcub: 0x007B,
  le: 0x2264, lfloor: 0x230A, lowast: 0x2217, loz: 0x25CA, lpar: 0x0028, lrm: 0x200E,
  lsaquo: 0x2039, lsqb: 0x005B, minus: 0x2212, mu: 0x03BC, nabla: 0x2207, ne: 0x2260,
  ni: 0x220B, notin: 0x2209, nsub: 0x2284, nu: 0x03BD, num: 0x0023, oelig: 0x0153,
  oline: 0x203E, omega: 0x03C9, omicron: 0x03BF, oplus: 0x2295, or: 0x2228, otimes: 0x2297,
  part: 0x2202, percnt: 0x0025, period: 0x002E, permil: 0x2030, perp: 0x22A5, phi: 0x03C6,
  pi: 0x03C0, piv: 0x03D6, plus: 0x002B, prime: 0x2032, prod: 0x220F, prop: 0x221D,
  psi: 0x03C8, quest: 0x003F, radic: 0x221A, rang: 0x27E9, rarr: 0x2192, rceil: 0x2309,
  rcub: 0x007D, real: 0x211C, rfloor: 0x230B, rho: 0x03C1, rlm: 0x200F, rpar: 0x0029,
  rsaquo: 0x203A, rsqb: 0x005D, sbquo: 0x201A, scaron: 0x0161, sdot: 0x22C5, semi: 0x003B,
  sigma: 0x03C3, sigmaf: 0x03C2, sim: 0x223C, sol: 0x002F, spades: 0x2660, sub: 0x2282,
  sube: 0x2286, sum: 0x2211, sup: 0x2283, supe: 0x2287, tau: 0x03C4, there4: 0x2234,
  theta: 0x03B8, thetasym: 0x03D1, thinsp: 0x2009, tilde: 0x02DC, uarr: 0x2191, upsih: 0x03D2,
  upsilon: 0x03C5, weierp: 0x2118, xi: 0x03BE, zeta: 0x03B6, zwj: 0x200D, zwnj: 0x200C,
  // Remaining Latin-1 / ASCII-alias semicolon forms (123), M649: every
  // name below also has a no-semicolon form in the HTML table.
  AElig: 0x00C6, Aacute: 0x00C1, Acirc: 0x00C2, Agrave: 0x00C0, Aring: 0x00C5, Atilde: 0x00C3,
  Auml: 0x00C4, Ccedil: 0x00C7, Cedilla: 0x00B8, CenterDot: 0x00B7, DiacriticalAcute: 0x00B4, DiacriticalGrave: 0x0060,
  Dot: 0x00A8, DoubleDot: 0x00A8, ETH: 0x00D0, Eacute: 0x00C9, Ecirc: 0x00CA, Egrave: 0x00C8,
  Euml: 0x00CB, Hat: 0x005E, Iacute: 0x00CD, Icirc: 0x00CE, Igrave: 0x00CC, Iuml: 0x00CF,
  NonBreakingSpace: 0x00A0, Ntilde: 0x00D1, Oacute: 0x00D3, Ocirc: 0x00D4, Ograve: 0x00D2, Oslash: 0x00D8,
  Otilde: 0x00D5, Ouml: 0x00D6, PlusMinus: 0x00B1, THORN: 0x00DE, Uacute: 0x00DA, Ucirc: 0x00DB,
  Ugrave: 0x00D9, UnderBar: 0x005F, Uuml: 0x00DC, VerticalLine: 0x007C, Yacute: 0x00DD, aacute: 0x00E1,
  acirc: 0x00E2, acute: 0x00B4, aelig: 0x00E6, agrave: 0x00E0, angst: 0x00C5, aring: 0x00E5,
  ast: 0x002A, atilde: 0x00E3, auml: 0x00E4, brvbar: 0x00A6, bsol: 0x005C, ccedil: 0x00E7,
  cedil: 0x00B8, cent: 0x00A2, centerdot: 0x00B7, circledR: 0x00AE, commat: 0x0040, curren: 0x00A4,
  deg: 0x00B0, die: 0x00A8, div: 0x00F7, divide: 0x00F7, dollar: 0x0024, eacute: 0x00E9,
  ecirc: 0x00EA, egrave: 0x00E8, eth: 0x00F0, euml: 0x00EB, frac12: 0x00BD, frac14: 0x00BC,
  frac34: 0x00BE, grave: 0x0060, half: 0x00BD, iacute: 0x00ED, icirc: 0x00EE, iexcl: 0x00A1,
  igrave: 0x00EC, iquest: 0x00BF, iuml: 0x00EF, lbrace: 0x007B, lbrack: 0x005B, lowbar: 0x005F,
  macr: 0x00AF, micro: 0x00B5, midast: 0x002A, middot: 0x00B7, not: 0x00AC, ntilde: 0x00F1,
  oacute: 0x00F3, ocirc: 0x00F4, ograve: 0x00F2, ordf: 0x00AA, ordm: 0x00BA, oslash: 0x00F8,
  otilde: 0x00F5, ouml: 0x00F6, para: 0x00B6, plusmn: 0x00B1, pm: 0x00B1, pound: 0x00A3,
  rbrace: 0x007D, rbrack: 0x005D, sect: 0x00A7, shy: 0x00AD, strns: 0x00AF, sup1: 0x00B9,
  sup2: 0x00B2, sup3: 0x00B3, szlig: 0x00DF, thorn: 0x00FE, times: 0x00D7, uacute: 0x00FA,
  ucirc: 0x00FB, ugrave: 0x00F9, uml: 0x00A8, uuml: 0x00FC, verbar: 0x007C, vert: 0x007C,
  yacute: 0x00FD, yen: 0x00A5, yuml: 0x00FF,
});
const VOID_TAGS_FOR_SERIALIZE = new Set([
  'area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta',
  'param', 'source', 'track', 'wbr',
]);
const RAWTEXT_TAGS_FOR_SERIALIZE = new Set(['script', 'style']);
// RCDATA (textarea/title) needs no special case here: its text children
// take the ordinary escapeText path, which is exactly the RCDATA rule.
function serializeChildren(node, rawText) {
  const kids = node.childNodes;
  if (!kids || !kids.length) return '';
  const n = kids.length;
  let out = '';
  for (let i = 0; i < n; i++) {
    const c = kids[i];
    const nt = c.nodeType;
    if (nt === 3 || nt === 4) {
      // HOT3: text/CDATA children of the node being serialized are handled
      // inline; only a child whose parentNode is a different node needs the
      // serializeNode round trip (which consults that parent for raw text).
      const p = c.parentNode;
      if (rawText) {
        out += String(c.data ?? '');
      } else if (p != null && p !== node) {
        out += serializeNode(c);
      } else if (nt === 3) {
        out += escapeText(c.data ?? '');
      } else {
        out += '<![CDATA[' + (c.data ?? '') + ']]>';
      }
    } else {
      out += serializeNode(c);
    }
  }
  return out;
}
function isRawTextParent(node) {
  const parent = node && node.parentNode;
  if (!parent || parent.nodeType !== 1 || parent._svgNamespace === true) return false;
  const pos = parent._tagLower || parent.tagName || '';
  if (pos === 'script' || pos === 'style') return true;
  return RAWTEXT_TAGS_FOR_SERIALIZE.has(String(pos).toLowerCase());
}
function serializeAttrs(node, isSvg) {
  let attrs = '';
  const map = node._attrs;
  if (map && typeof map.entries === 'function') {
    // HOT3: a plain Map walks via forEach (no per-entry [name, value] array);
    // custom iterables and Map subclasses keep the iterator path.
    if (map instanceof Map && map.forEach === Map.prototype.forEach &&
        map.entries === Map.prototype.entries && map[Symbol.iterator] === Map.prototype[Symbol.iterator]) {
      map.forEach((value, name) => {
        attrs += ' ' + canonicalAttrName(name, isSvg) + '="' + escapeAttr(value ?? '') + '"';
      });
      return attrs;
    }
    for (const [name, value] of map) {
      attrs += ' ' + canonicalAttrName(name, isSvg) + '="' + escapeAttr(value ?? '') + '"';
    }
    return attrs;
  }
  const names = typeof node.getAttributeNames === 'function' ? node.getAttributeNames() : [];
  for (let i = 0; i < names.length; i++) {
    const name = names[i];
    const v = typeof node.getAttribute === 'function' ? node.getAttribute(name) : '';
    attrs += ' ' + canonicalAttrName(name, isSvg) + '="' + escapeAttr(v ?? '') + '"';
  }
  return attrs;
}
export function serializeNode(node) {
  if (!node) return '';
  // Fragment serialization is context-dependent: a text/CDATA child of an
  // HTML raw-text element serializes verbatim. This keeps a direct
  // serializeNode(child) call (e.g. the innerHTML getter mapping over
  // childNodes) in agreement with the parent's outerHTML.
  if (node.nodeType === 3) return isRawTextParent(node) ? String(node.data ?? '') : escapeText(node.data ?? '');
  if (node.nodeType === 4) return isRawTextParent(node) ? String(node.data ?? '') : `<![CDATA[${node.data ?? ''}]]>`;
  if (node.nodeType === 8) return `<!--${node.data ?? ''}-->`;
  if (node.nodeType === 11 || node.nodeType === 9) return serializeChildren(node, false);
  if (node.nodeType === 1) {
    const isSvg = node._svgNamespace === true;
    const tagLower = String(node._tagLower || node.tagName || 'div').toLowerCase();
    // Tag case: trust canonical SVG names verbatim (mixed case from
    // createElementNS survives); otherwise re-derive so a node whose
    // _tagCanonical was lowercased (or is missing) still prints the
    // canonical camelCase SVG name instead of a lossy lowercase form.
    const tag = isSvg
      ? (typeof node._tagCanonical === 'string' && /[A-Z]/.test(node._tagCanonical)
        ? node._tagCanonical
        : canonicalSvgTagName(tagLower))
      : tagLower;
    const attrs = serializeAttrs(node, isSvg);
    const raw = !isSvg && RAWTEXT_TAGS_FOR_SERIALIZE.has(tagLower);
    const kids = node.childNodes;
    if (!isSvg && VOID_TAGS_FOR_SERIALIZE.has(tagLower) && !(kids && kids.length)) return `<${tag}${attrs}>`;
    const inner = serializeChildren(node, raw);
    return `<${tag}${attrs}>${inner}</${tag}>`;
  }
  return '';
}
/**
 * Serialize only the children of `node` (what `innerHTML` reads).
 * A raw-text parent (`script`/`style`, HTML namespace only) keeps its
 * text children verbatim instead of escaping them as ordinary text, so
 * `serializeInner(script)` agrees with the innerHTML getter (which maps
 * `serializeNode` over the children; text nodes consult their parent).
 */
export function serializeInner(node) {
  if (!node || node.nodeType !== 1) return serializeNode(node);
  const isSvg = node._svgNamespace === true;
  const tagLower = String(node._tagLower || node.tagName || '').toLowerCase();
  const rawText = !isSvg && RAWTEXT_TAGS_FOR_SERIALIZE.has(tagLower);
  return serializeChildren(node, rawText);
}
/*
 * HTML numeric-reference C1 remap (0x80-0x9F windows-1252 table).
 * Unlisted C1 points (0x81,0x8D,0x8F,0x90,0x9D) stay as-is per spec.
 */
const C1_REMAP = Object.freeze({
  0x80: 0x20ac, 0x82: 0x201a, 0x83: 0x0192, 0x84: 0x201e, 0x85: 0x2026,
  0x86: 0x2020, 0x87: 0x2021, 0x88: 0x02c6, 0x89: 0x2030, 0x8a: 0x0160,
  0x8b: 0x2039, 0x8c: 0x0152, 0x8e: 0x017d, 0x91: 0x2018, 0x92: 0x2019,
  0x93: 0x201c, 0x94: 0x201d, 0x95: 0x2022, 0x96: 0x2013, 0x97: 0x2014,
  0x98: 0x02dc, 0x99: 0x2122, 0x9a: 0x0161, 0x9b: 0x203a, 0x9c: 0x0153,
  0x9e: 0x017e, 0x9f: 0x0178,
});
/*
 * HTML named references decodable without a trailing semicolon
 * (named-reference table entries lacking ';'). Text context decodes them;
 * inside attribute values they stay literal when followed by alphanumeric
 * or '=' (spec in-attribute rule) — see decodeEntities opts.
 */
// Full HTML no-semicolon set (106 names, all Latin-1), M649.
const NO_SEMICOLON_NAMED_ENTITIES = entityTable({
  AElig: 0x00C6, AMP: 0x0026, Aacute: 0x00C1, Acirc: 0x00C2, Agrave: 0x00C0, Aring: 0x00C5,
  Atilde: 0x00C3, Auml: 0x00C4, COPY: 0x00A9, Ccedil: 0x00C7, ETH: 0x00D0, Eacute: 0x00C9,
  Ecirc: 0x00CA, Egrave: 0x00C8, Euml: 0x00CB, GT: 0x003E, Iacute: 0x00CD, Icirc: 0x00CE,
  Igrave: 0x00CC, Iuml: 0x00CF, LT: 0x003C, Ntilde: 0x00D1, Oacute: 0x00D3, Ocirc: 0x00D4,
  Ograve: 0x00D2, Oslash: 0x00D8, Otilde: 0x00D5, Ouml: 0x00D6, QUOT: 0x0022, REG: 0x00AE,
  THORN: 0x00DE, Uacute: 0x00DA, Ucirc: 0x00DB, Ugrave: 0x00D9, Uuml: 0x00DC, Yacute: 0x00DD,
  aacute: 0x00E1, acirc: 0x00E2, acute: 0x00B4, aelig: 0x00E6, agrave: 0x00E0, amp: 0x0026,
  aring: 0x00E5, atilde: 0x00E3, auml: 0x00E4, brvbar: 0x00A6, ccedil: 0x00E7, cedil: 0x00B8,
  cent: 0x00A2, copy: 0x00A9, curren: 0x00A4, deg: 0x00B0, divide: 0x00F7, eacute: 0x00E9,
  ecirc: 0x00EA, egrave: 0x00E8, eth: 0x00F0, euml: 0x00EB, frac12: 0x00BD, frac14: 0x00BC,
  frac34: 0x00BE, gt: 0x003E, iacute: 0x00ED, icirc: 0x00EE, iexcl: 0x00A1, igrave: 0x00EC,
  iquest: 0x00BF, iuml: 0x00EF, laquo: 0x00AB, lt: 0x003C, macr: 0x00AF, micro: 0x00B5,
  middot: 0x00B7, nbsp: 0x00A0, not: 0x00AC, ntilde: 0x00F1, oacute: 0x00F3, ocirc: 0x00F4,
  ograve: 0x00F2, ordf: 0x00AA, ordm: 0x00BA, oslash: 0x00F8, otilde: 0x00F5, ouml: 0x00F6,
  para: 0x00B6, plusmn: 0x00B1, pound: 0x00A3, quot: 0x0022, raquo: 0x00BB, reg: 0x00AE,
  sect: 0x00A7, shy: 0x00AD, sup1: 0x00B9, sup2: 0x00B2, sup3: 0x00B3, szlig: 0x00DF,
  thorn: 0x00FE, times: 0x00D7, uacute: 0x00FA, ucirc: 0x00FB, ugrave: 0x00F9, uml: 0x00A8,
  uuml: 0x00FC, yacute: 0x00FD, yen: 0x00A5, yuml: 0x00FF,
});
// Longest-first so prefix collisions (..&notit;) resolve like the spec table.
const NO_SEMICOLON_NAMES_LONGEST_FIRST = Object.keys(NO_SEMICOLON_NAMED_ENTITIES).sort((a, b) => b.length - a.length);
// M82 round 3: no-semicolon lookup by first char. Each bucket keeps longest-first
// order (the sort above is stable per V8/ES2019, so bucket order = global
// order restricted to that first char — byte-identical winner selection),
// and position 1 of every candidate equals the source char by construction.
const NO_SEMICOLON_FIRST_CHAR = Object.create(null);
for (const _ln of NO_SEMICOLON_NAMES_LONGEST_FIRST) {
  const _fc = _ln[0];
  if (!NO_SEMICOLON_FIRST_CHAR[_fc]) NO_SEMICOLON_FIRST_CHAR[_fc] = [];
  NO_SEMICOLON_FIRST_CHAR[_fc].push(_ln);
}
function mapNumericRef(cp) {
  // HTML tokenization: NUL, surrogates and out-of-range -> U+FFFD; C1 -> table.
  if (!Number.isFinite(cp) || cp <= 0 || cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)) return '\uFFFD';
  const mapped = cp >= 0x80 && cp <= 0x9f ? (C1_REMAP[cp] ?? cp) : cp;
  const n = Number(mapped);
  return Number.isInteger(n) && n >= 0 && n <= 0x10ffff ? String.fromCodePoint(n) : '\uFFFD';
}
function isDigitCh(c) { return c >= '0' && c <= '9'; }
function isHexCh(c) { return isDigitCh(c) || (c >= 'a' && c <= 'f') || (c >= 'A' && c <= 'F'); }
function isAlphaCh(c) { return (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z'); }
function isAlnumCh(c) { return isAlphaCh(c) || isDigitCh(c); }
export function decodeEntities(input, opts) {
  const s = String(input);
  const inAttribute = !!(opts && opts.inAttribute);
  // M82 round 3: single linear pass WITHOUT per-& slice/regex allocation.
  // Order is the oracle's: semicolon numeric, semicolon named (table hit
  // only), no-semicolon numeric, no-semicolon named (longest prefix,
  // attribute-blocked when followed by [0-9A-Za-z=]). Scans run in place on `s`.
  let out = '';
  let i = 0;
  const n = s.length;
  while (i < n) {
    const amp = s.indexOf('&', i);
    if (amp < 0) { out += s.slice(i); break; }
    out += s.slice(i, amp);
    const p = amp + 1;
    if (p >= n) { out += '&'; i = n; break; }
    const c1 = s[p];
    // Numeric forms (#[0-9] / #x hex). Semicolon consumed when present.
    if (c1 === '#') {
      const q = p + 1;
      if (q < n && (s[q] === 'x' || s[q] === 'X')) {
        let r = q + 1;
        while (r < n && isHexCh(s[r])) r++;
        if (r > q + 1) {
          out += mapNumericRef(parseInt(s.slice(q + 1, r), 16));
          i = s[r] === ';' ? r + 1 : r;
          continue;
        }
      } else {
        let r = q;
        while (r < n && isDigitCh(s[r])) r++;
        if (r > q) {
          out += mapNumericRef(parseInt(s.slice(q, r), 10));
          i = s[r] === ';' ? r + 1 : r;
          continue;
        }
      }
      out += '&';
      i = amp + 1;
      continue;
    }
    if (isAlphaCh(c1)) {
      // Named with semicolon: greedy alnum run terminated by ';'.
      let r = p + 1;
      while (r < n && isAlnumCh(s[r])) r++;
      if (s[r] === ';') {
        const hit = NAMED_ENTITIES[s.slice(p, r)];
        if (hit !== undefined) {
          out += hit;
          i = r + 1;
          continue;
        }
      }
      // No-semicolon form: longest table prefix within the bucket of
      // the first character (bucket built longest-first, M82).
      const bucket = NO_SEMICOLON_FIRST_CHAR[c1];
      let matched = null;
      if (bucket) {
        for (let b = 0; b < bucket.length; b++) {
          const name = bucket[b];
          if (s.startsWith(name, p)) { matched = name; break; }
        }
      }
      if (matched) {
        const after = s[p + matched.length];
        const blocked = inAttribute && after !== undefined && (isAlnumCh(after) || after === '=');
        if (!blocked) {
          out += NO_SEMICOLON_NAMED_ENTITIES[matched];
          i = p + matched.length;
          continue;
        }
      }
      out += '&';
      i = amp + 1;
      continue;
    }
    out += '&';
    i = amp + 1;
  }
  return out;
}
