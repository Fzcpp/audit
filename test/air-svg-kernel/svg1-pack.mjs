/**
 * M202 SVG1 packer + JS oracle helpers for the `audit-svg-kernel` parity
 * tests. Packs a VNode-like tree (the duck-typed nodes used by
 * `test/air-svg/serialize*.test.mjs`) into the M199 §5 SVG1 word blob and
 * mirrors `src/air-svg/serialize.mjs` `serializeSvgNode` as the oracle.
 *
 * Parity contract (see crates/audit-svg-kernel/README.md):
 *  - options.width/height arrive as normalized strings (`fmtDim` host-side);
 *  - options.color/overrideColor arrive as strings;
 *  - options.customProps are folded into the root node's CustomRows;
 *  - resolveStyle is a function, Map, or `{ get(node) }` returning a plain
 *    object/Map (no StyleRecord, no StyleResolver object);
 *  - node types are element (1), text (3), comment (8); fragments (9/11) are
 *    not representable in SVG1;
 *  - strings must be valid UTF-8 (no unpaired UTF-16 surrogates).
 */

import { serializeSvgNode } from '../../src/air-svg/serialize.mjs';
import { customScopeFor } from '../../src/air-svg/svg-query.mjs';

export const SVG1_MAGIC = 0x31475653; // "SVG1" LE
export const SVG1_VERSION = 1;
export const HEADER_WORDS = 20;
export const NODE_STRIDE = 16;
export const ATTR_STRIDE = 3;
export const STYLE_STRIDE = 3;
export const CUSTOM_STRIDE = 2;

export const PRESENTATION_PROPS = [
  'fill', 'stroke', 'color', 'opacity',
  'fill-opacity', 'stroke-opacity', 'stroke-width',
  'stop-color', 'flood-color', 'lighting-color',
];

export const RESOLVED_KEYWORD_PROPS = [
  'text-decoration', 'paint-order', 'vector-effect',
  'shape-rendering', 'text-rendering', 'image-rendering',
  'color-interpolation', 'color-rendering', 'pointer-events',
  'dominant-baseline', 'alignment-baseline', 'baseline-shift',
  'mix-blend-mode', 'display', 'overflow',
];

export const RESOLVED_URL_PROPS = [
  'clip-path', 'mask', 'filter',
  'marker-start', 'marker-mid', 'marker-end', 'cursor',
  'font-variant-numeric',
];

export const RESOLVED_EXTRA_PROPS = [
  'stop-opacity', 'flood-opacity',
  'font-size', 'font-family', 'font-weight', 'font-style',
  'letter-spacing', 'word-spacing', 'text-anchor',
  'stroke-dasharray', 'stroke-dashoffset', 'stroke-linecap',
  'stroke-linejoin', 'stroke-miterlimit', 'fill-rule', 'clip-rule',
  'visibility',
  ...RESOLVED_KEYWORD_PROPS,
  ...RESOLVED_URL_PROPS,
];

export const PRESENTATION_PLUS_EXTRA_PROPS = [...PRESENTATION_PROPS, ...RESOLVED_EXTRA_PROPS];

function kebabToCamel(name) {
  return String(name).replace(/-([a-zA-Z])/g, (_m, c) => c.toUpperCase());
}
const PRESENTATION_CAMEL_NAMES = PRESENTATION_PLUS_EXTRA_PROPS.map(kebabToCamel);

const CUSTOM_PROP_NAME_RE = /^--[A-Za-z0-9_-]+$/;

// ---- JS oracle node helpers ----

export function el(tag, attrs = {}, children = []) {
  const node = {
    nodeType: 1,
    tagName: String(tag).toUpperCase(),
    _tagLower: String(tag).toLowerCase(),
    _attrs: new Map(Object.entries(attrs)),
    childNodes: children,
    parentNode: null,
  };
  for (const child of children) child.parentNode = node;
  return node;
}

export function text(data) {
  return { nodeType: 3, data: String(data), parentNode: null };
}

export function comment(data) {
  return { nodeType: 8, data: String(data), parentNode: null };
}

export function chain(node) {
  const kids = Array.isArray(node.childNodes) ? node.childNodes : [];
  for (const kid of kids) {
    kid.parentNode = node;
    if (kid.nodeType === 1) chain(kid);
  }
  return node;
}

// ---- JS-side option normalization (mirrors serializeSvgNode) ----

function fmtNumJs(n) {
  return String(Math.round(n * 10000) / 10000);
}

function fmtDimJs(n) {
  return Number.isInteger(n) ? String(n) : fmtNumJs(n);
}

export function normalizeDimOptionJs(v) {
  if (v === null || v === undefined) return null;
  if (typeof v === 'number') {
    if (!Number.isFinite(v) || v <= 0) {
      throw new RangeError('width/height must be a positive number');
    }
    return fmtDimJs(v);
  }
  if (typeof v === 'string') {
    const t = v.trim();
    if (!/^(\d+\.?\d*|\.\d+)(px|%)?$/.test(t)) {
      throw new TypeError('invalid width/height value');
    }
    return t;
  }
  throw new TypeError('width/height must be a number or string');
}

function normalizeResolvedLikeJs(raw) {
  if (raw === null || raw === undefined) return null;
  const source = raw instanceof Map ? Object.fromEntries(raw) : raw;
  if (!source || typeof source !== 'object') return null;
  const props = [];
  for (let pi = 0; pi < PRESENTATION_PLUS_EXTRA_PROPS.length; pi += 1) {
    const prop = PRESENTATION_PLUS_EXTRA_PROPS[pi];
    let v = source[prop];
    if (v === null || v === undefined) v = source[PRESENTATION_CAMEL_NAMES[pi]];
    if (v === null || v === undefined) continue;
    if (typeof v === 'number') {
      if (Number.isFinite(v)) props.push([prop, String(v)]);
    } else if (typeof v === 'string') {
      const t = v.trim();
      if (t) props.push([prop, t]);
    }
  }
  const custom = [];
  for (const key of Object.keys(source)) {
    // Host contract: custom rows require `^--[A-Za-z0-9_-]+$` (decode
    // rejects anything else with 121); JS var() lookup can never reference
    // an invalid name, so the packer drops those keys.
    if (key.startsWith('--') && CUSTOM_PROP_NAME_RE.test(key) && typeof source[key] === 'string') {
      custom.push([key, source[key]]);
    }
  }
  // normalizeResolved returns null when no presentation prop survived
  // (Object.keys ignores the symbol-keyed custom bag).
  if (props.length === 0) return null;
  return { props, custom };
}

function tagLowerOfJs(node) {
  let lower;
  try { lower = node._tagLower; } catch { lower = undefined; }
  if (typeof lower === 'string' && lower) return lower.toLowerCase();
  let t;
  try { t = node.tagName; } catch { t = undefined; }
  if (typeof t !== 'string' || !t) {
    try { t = node.nodeName; } catch { t = undefined; }
  }
  return typeof t === 'string' ? t.toLowerCase() : '';
}

function textDataOfJs(node) {
  if (typeof node.data === 'string') return node.data;
  if (typeof node.textContent === 'string') return node.textContent;
  if (typeof node.nodeValue === 'string') return node.nodeValue;
  return '';
}

function attrEntriesJs(node) {
  const mapOf = (key) => {
    let v;
    try { v = node ? node[key] : undefined; } catch { return null; }
    return v instanceof Map ? v : null;
  };
  const attrsMap = mapOf('_attrs');
  if (attrsMap) return [...attrsMap.entries()];
  const named = mapOf('attributes');
  if (named) return [...named.entries()];
  if (node && node.attributes && typeof node.attributes === 'object') {
    return Object.entries(node.attributes);
  }
  return [];
}

function encodeUtf8(str) {
  return Array.from(new TextEncoder().encode(str));
}

function hasUnpairedSurrogate(s) {
  for (let i = 0; i < s.length; i += 1) {
    const code = s.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < s.length ? s.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) { i += 1; continue; }
      return true;
    }
    if (code >= 0xdc00 && code <= 0xdfff) return true;
  }
  return false;
}

// ---- low-level SVG1 builder ----

/**
 * Build an SVG1 word stream from explicit section rows.
 * `nodes`: array of 16-word arrays (or objects with named fields via nodeRow),
 * `attrs`: 3-word arrays, `styles`: 3-word arrays, `customs`: 2-word arrays,
 * `strings`: array of strings (StringId i = strings[i-1]).
 * Returns a plain array of u32 words.
 */
export function buildSvg1({
  flags = 0,
  nodes = [],
  attrs = [],
  styles = [],
  customs = [],
  strings = [],
  widthStringId = 0,
  heightStringId = 0,
  colorStringId = 0,
  overrideColorStringId = 0,
  reserved0 = 0,
} = {}) {
  const nodeOff = HEADER_WORDS;
  const attrOff = nodeOff + nodes.length * NODE_STRIDE;
  const styleOff = attrOff + attrs.length * ATTR_STRIDE;
  const customOff = styleOff + styles.length * STYLE_STRIDE;
  const poolOff = customOff + customs.length * CUSTOM_STRIDE;
  const pool = [];
  for (const s of strings) {
    if (hasUnpairedSurrogate(s)) throw new TypeError('SVG1 strings must not contain unpaired surrogates');
    const bytes = encodeUtf8(s);
    pool.push(bytes.length);
    while (bytes.length % 4 !== 0) bytes.push(0);
    for (let i = 0; i < bytes.length; i += 4) {
      pool.push((bytes[i] | (bytes[i + 1] << 8) | (bytes[i + 2] << 16) | (bytes[i + 3] << 24)) >>> 0);
    }
  }
  const total = poolOff + pool.length;
  const words = new Array(total).fill(0);
  words[0] = SVG1_MAGIC;
  words[1] = SVG1_VERSION;
  words[2] = flags >>> 0;
  words[3] = total;
  words[4] = nodes.length;
  words[5] = nodeOff;
  words[6] = attrs.length;
  words[7] = attrOff;
  words[8] = styles.length;
  words[9] = styleOff;
  words[10] = customs.length;
  words[11] = customOff;
  words[12] = strings.length;
  words[13] = poolOff;
  words[14] = pool.length;
  words[15] = reserved0 >>> 0;
  words[16] = widthStringId >>> 0;
  words[17] = heightStringId >>> 0;
  words[18] = colorStringId >>> 0;
  words[19] = overrideColorStringId >>> 0;
  let at = nodeOff;
  for (const row of nodes) {
    const arr = Array.isArray(row) ? row : nodeRow(row);
    for (let i = 0; i < NODE_STRIDE; i += 1) words[at + i] = (arr[i] ?? 0) >>> 0;
    at += NODE_STRIDE;
  }
  at = attrOff;
  for (const row of attrs) {
    for (let i = 0; i < ATTR_STRIDE; i += 1) words[at + i] = (row[i] ?? 0) >>> 0;
    at += ATTR_STRIDE;
  }
  at = styleOff;
  for (const row of styles) {
    for (let i = 0; i < STYLE_STRIDE; i += 1) words[at + i] = (row[i] ?? 0) >>> 0;
    at += STYLE_STRIDE;
  }
  at = customOff;
  for (const row of customs) {
    for (let i = 0; i < CUSTOM_STRIDE; i += 1) words[at + i] = (row[i] ?? 0) >>> 0;
    at += CUSTOM_STRIDE;
  }
  for (let i = 0; i < pool.length; i += 1) words[poolOff + i] = pool[i] >>> 0;
  return words;
}

export function nodeRow({
  parent = -1,
  childStart = 0,
  childCount = 0,
  nodeId = 0,
  nodeType = 1,
  tagStringId = 0,
  attrStart = 0,
  attrCount = 0,
  textStringId = 0,
  styleStart = 0,
  styleCount = 0,
  customStart = 0,
  customCount = 0,
  flags = 0,
} = {}) {
  return [
    parent >>> 0, childStart, childCount, nodeId >>> 0, nodeType, tagStringId,
    attrStart, attrCount, textStringId, styleStart, styleCount,
    customStart, customCount, flags, 0, 0,
  ];
}

// ---- high-level packer ----

/**
 * Pack a VNode-like `<svg>` tree plus options into an SVG1 word stream.
 * `options`: {width, height, color, overrideColor, customProps, resolveStyle}.
 * Throws when a JS-oracle option is invalid (mirrors serializeSvgNode).
 */
export function packSvg1(root, options = {}) {
  if (!root || typeof root !== 'object' || root.nodeType !== 1
    || tagLowerOfJs(root) !== 'svg') {
    throw new TypeError('packSvg1: expected an <svg> element node');
  }
  const opts = options ?? {};
  const widthStr = normalizeDimOptionJs(opts.width);
  const heightStr = normalizeDimOptionJs(opts.height);
  const resolveStyle = opts.resolveStyle ?? null;
  const strings = [];
  const stringIds = new Map();
  const sid = (s) => {
    const str = String(s);
    if (hasUnpairedSurrogate(str)) throw new TypeError('packSvg1: unpaired surrogate');
    if (!stringIds.has(str)) {
      stringIds.set(str, strings.length + 1);
      strings.push(str);
    }
    return stringIds.get(str);
  };

  // options string ids (kept as authored strings; the kernel validates them)
  let colorStr = null;
  if (opts.color !== null && opts.color !== undefined) {
    if (typeof opts.color !== 'string') throw new TypeError('color must be a string');
    colorStr = opts.color;
  }
  let overrideStr = null;
  if (opts.overrideColor !== null && opts.overrideColor !== undefined) {
    if (typeof opts.overrideColor !== 'string') throw new TypeError('overrideColor must be a string');
    overrideStr = opts.overrideColor;
  }

  // BFS row layout (parent < child, contiguous child CSR).
  const rows = [];
  const queue = [];
  rows.push({ node: root, parent: -1, childRows: [] });
  queue.push(0);
  for (let qi = 0; qi < queue.length; qi += 1) {
    const rowIdx = queue[qi];
    const node = rows[rowIdx].node;
    if (node.nodeType !== 1) continue;
    const kids = Array.isArray(node.childNodes) ? node.childNodes : [];
    for (const kid of kids) {
      if (!kid || typeof kid !== 'object') continue;
      if (kid.nodeType !== 1 && kid.nodeType !== 3 && kid.nodeType !== 8) continue;
      const idx = rows.length;
      rows.push({ node: kid, parent: rowIdx, childRows: [] });
      rows[rowIdx].childRows.push(idx);
      queue.push(idx);
    }
  }

  // root customProps folded into the root node's CustomRow list (after the
  // ancestor inline custom scope, mirroring the production packer and
  // serializeSvgNode's bootScope -> customProps merge order).
  const ancestorCustoms = [];
  try {
    const parent = root && typeof root === 'object' ? root.parentNode : null;
    if (parent && typeof parent === 'object') {
      for (const [k, v] of customScopeFor(parent, null)) {
        if (typeof k === 'string' && CUSTOM_PROP_NAME_RE.test(k) && typeof v === 'string') {
          ancestorCustoms.push([k, v]);
        }
      }
    }
  } catch {
    ancestorCustoms.length = 0;
  }
  const rootCustomProps = [];
  if (opts.customProps !== null && opts.customProps !== undefined) {
    const cp = opts.customProps;
    if (cp instanceof Map) {
      for (const [k, v] of cp) {
        if (typeof k === 'string' && CUSTOM_PROP_NAME_RE.test(k) && typeof v === 'string') {
          rootCustomProps.push([k, v]);
        }
      }
    } else if (typeof cp === 'object') {
      for (const k of Object.keys(cp)) {
        if (CUSTOM_PROP_NAME_RE.test(k) && typeof cp[k] === 'string') {
          rootCustomProps.push([k, cp[k]]);
        }
      }
    } else {
      throw new TypeError('customProps must be an object or a Map');
    }
  }

  const resolveFor = (node) => {
    if (resolveStyle === null || resolveStyle === undefined) return null;
    let raw = null;
    try {
      if (typeof resolveStyle === 'function') {
        raw = resolveStyle(node);
      } else if (typeof resolveStyle.get === 'function') {
        raw = resolveStyle.get(node);
      } else {
        return null;
      }
    } catch {
      return null;
    }
    return normalizeResolvedLikeJs(raw ?? null);
  };

  const attrRows = [];
  const styleRows = [];
  const customRows = [];
  const nodeRows = [];

  for (let i = 0; i < rows.length; i += 1) {
    const { node, parent, childRows } = rows[i];
    const childStart = childRows.length > 0 ? childRows[0] : rows.length;
    const childCount = childRows.length;
    let nodeType = 0;
    let tagId = 0;
    let textId = 0;
    let attrStart = 0;
    let attrCount = 0;
    let styleStart = 0;
    let styleCount = 0;
    let customStart = 0;
    let customCount = 0;
    if (node.nodeType === 1) {
      nodeType = 1;
      tagId = sid(tagLowerOfJs(node));
      const entries = attrEntriesJs(node);
      attrStart = attrRows.length;
      for (const [rawName, rawValue] of entries) {
        const name = String(rawName);
        const value = String(rawValue ?? '');
        attrRows.push([sid(name), sid(value), name.includes(':') ? 1 : 0]);
      }
      attrCount = attrRows.length - attrStart;
      const resolved = resolveFor(node);
      styleStart = styleRows.length;
      customStart = customRows.length;
      if (i === 0) {
        for (const [k, v] of ancestorCustoms) customRows.push([sid(k), sid(v)]);
        for (const [k, v] of rootCustomProps) customRows.push([sid(k), sid(v)]);
      }
      if (resolved) {
        for (const [prop, value] of resolved.props) {
          styleRows.push([sid(prop), sid(value), 0]);
        }
        for (const [k, v] of resolved.custom) customRows.push([sid(k), sid(v)]);
      }
      styleCount = styleRows.length - styleStart;
      customCount = customRows.length - customStart;
    } else if (node.nodeType === 3) {
      nodeType = 3;
      textId = sid(textDataOfJs(node));
    } else if (node.nodeType === 8) {
      nodeType = 8;
    } else {
      throw new TypeError('packSvg1: unsupported child node type');
    }
    nodeRows.push([
      parent >>> 0, childStart, childCount, i, nodeType, tagId,
      attrStart, attrCount, textId, styleStart, styleCount,
      customStart, customCount, 0, 0, 0,
    ]);
  }

  const widthId = widthStr === null ? 0 : sid(widthStr);
  const heightId = heightStr === null ? 0 : sid(heightStr);
  const colorId = colorStr === null ? 0 : sid(colorStr);
  const overrideId = overrideStr === null ? 0 : sid(overrideStr);
  let flags = 0;
  if (widthId !== 0) flags |= 1 << 0;
  if (heightId !== 0) flags |= 1 << 1;
  if (colorId !== 0) flags |= 1 << 2;
  if (overrideId !== 0) flags |= 1 << 3;

  return buildSvg1({
    flags,
    nodes: nodeRows,
    attrs: attrRows,
    styles: styleRows,
    customs: customRows,
    strings,
    widthStringId: widthId,
    heightStringId: heightId,
    colorStringId: colorId,
    overrideColorStringId: overrideId,
  });
}

/** JS oracle: serialize the same tree/options with serializeSvgNode. */
export function oracleSerialize(root, options = {}) {
  return serializeSvgNode(root, options);
}

/** Word <-> byte helpers. */
export function wordsToBytes(words) {
  const out = new Uint8Array(words.length * 4);
  const view = new DataView(out.buffer);
  for (let i = 0; i < words.length; i += 1) view.setUint32(i * 4, words[i] >>> 0, true);
  return out;
}

export function cloneWords(words) {
  return words.map((w) => w >>> 0);
}

export class WordView {
  constructor(words) {
    this.words = words;
    this.data = new DataView(new Uint8Array(0).buffer);
    this.bytes = wordsToBytes(words);
    this.data = new DataView(this.bytes.buffer);
    this.data = new DataView(this.bytes.buffer, 0, this.bytes.byteLength);
  }

  u32(wordIndex) {
    return this.data.getUint32(wordIndex * 4, true);
  }

  setU32(wordIndex, value) {
    this.data.setUint32(wordIndex * 4, value >>> 0, true);
    return this;
  }

  i32(wordIndex) {
    return this.data.getInt32(wordIndex * 4, true);
  }

  setI32(wordIndex, value) {
    this.data.setInt32(wordIndex * 4, value | 0, true);
    return this;
  }

  toWords() {
    const out = new Array(this.words.length);
    for (let i = 0; i < out.length; i += 1) out[i] = this.data.getUint32(i * 4, true);
    return out;
  }
}

export function wordView(words) {
  return new WordView(cloneWords(words));
}

/** Minimal valid SVG1 stream: `<svg xmlns=.../>` with no attributes. */
export function minimalSvg1Words({ tag = 'svg' } = {}) {
  return buildSvg1({
    nodes: [nodeRow({ parent: -1, nodeId: 0, nodeType: 1, tagStringId: 1 })],
    strings: [tag],
  });
}
