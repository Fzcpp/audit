/**
 * M875: TREEENCODEOPT differential correctness + cache-hit teeth for
 * `src/air-style/kernel-tree-encode.mjs`.
 *
 * - Verifies byte-for-byte AST1 equivalence between the optimized `encodeTreeV2`
 *   (warm, cold and across cache eviction) and a verbatim uncached reference
 *   encoder implementing the exact pre-M875 declaration collection, string
 *   normalization, CSS text tokenizer and UTF-16LE writer layout.
 * - Feeds both byte streams into independent Rust style-core sessions to verify
 *   identical resolved StyleRecord v2 rows and FNV-1a hashes (independent of the
 *   in-flight `kernel-resolver.mjs` module under M873).
 * - Verifies `normalizeResolverViewport` value parity with an uncached reference,
 *   cross-object-identity value-cache hits on fresh equal-value viewport objects,
 *   zero-allocation fast-hit discipline (no snapshot object/array per check,
 *   single-read width/height, and unchanged raw-field getter read counts on hit
 *   compared with an uncached pass), in-place mutations, throwing getters and
 *   stateful non-primitive field values.
 */

import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import {
  KIND_PSEUDO,
  TREE_FLAG_MEDIA_CONTEXT,
  TREE_FLAG_SAFE_AREA_INSETS,
  TREE_FLAG_SCHEMA_REV1,
  TREE_FLAG_SCHEMA_REV2,
  TREE_FLAG_SCHEMA_REV3,
  TREE_FLAG_UA_DEFAULTS,
  TREE_MAGIC,
  TREE_VERSION,
  encodeTreeV2,
  normalizeResolverViewport,
} from '../../src/air-style/kernel-tree-encode.mjs';
import { ByteWriter, STYLE_KERNEL_PSEUDO_BITS as REF_PSEUDO_BITS } from '../../src/air-style/kernel-common.mjs';
import { getSafeAreaInsets } from '../../src/viewport-env/safe-area.mjs';
import { resolvePseudoStates } from '../../src/air-style/selector.mjs';
import { createStyleCoreAdapter } from '../../src/air-style/style-core-adapter.mjs';
import {
  createInlineCoreAdapter,
  getInlineCoreAdapterProvider,
  setInlineCoreAdapterProvider,
} from '../../src/air-vnode/inline-core-adapter.mjs';
import { createVirtualDocument } from '../../src/air-vnode/document.mjs';
import { parseSelectorList } from '../../src/air-style/selector.mjs';
import { encodePrecompiledRules } from '../../tools/air-compiler/precompiled-rules.mjs';
import { doc, el, textNode } from './helpers.mjs';

// ---------------------------------------------------------------------------
// Inline + unified core setup (restored after the suite)
// ---------------------------------------------------------------------------

const CORE_WASM_PATH = fileURLToPath(new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url));
let cachedCoreInstance = null;
function coreBinding() {
  if (!cachedCoreInstance) {
    cachedCoreInstance = new WebAssembly.Instance(
      new WebAssembly.Module(new Uint8Array(readFileSync(CORE_WASM_PATH))),
      {},
    );
  }
  return { exports: cachedCoreInstance.exports, memory: cachedCoreInstance.exports.memory };
}

let initialInlineProvider = null;
let sharedInlineAdapter = null;
before(() => {
  initialInlineProvider = getInlineCoreAdapterProvider();
  sharedInlineAdapter = createInlineCoreAdapter(coreBinding());
  setInlineCoreAdapterProvider(() => sharedInlineAdapter);
});
after(() => {
  setInlineCoreAdapterProvider(initialInlineProvider);
});

// ---------------------------------------------------------------------------
// Verbatim pre-M875 uncached reference encoder (no caches of any kind)
// ---------------------------------------------------------------------------

const REF_POINTER_KEYWORDS = new Set(['coarse', 'fine', 'none']);
const REF_HOVER_KEYWORDS = new Set(['hover', 'none']);
const REF_PROPERTY_ALIASES = Object.freeze({ 'word-wrap': 'overflow-wrap' });

function refWriteString(writer, value) {
  const text = typeof value === 'string' ? value : String(value);
  writer.u32(text.length);
  if (text.length === 0) return;
  writer.ensure(text.length * 2);
  const buffer = writer.buffer;
  const o = writer.length;
  for (let i = 0; i < text.length; i += 1) {
    const unit = text.charCodeAt(i);
    buffer[o + i * 2] = unit & 0xff;
    buffer[o + i * 2 + 1] = (unit >>> 8) & 0xff;
  }
  writer.length = o + text.length * 2;
}

function refNormalizePropertyName(prop) {
  let p = String(prop).trim();
  if (!p) return '';
  if (p.startsWith('--')) return p;
  p = p.replace(/([a-z0-9])([A-Z])/g, '$1-$2').replace(/([A-Z]+)([A-Z][a-z])/g, '$1-$2').toLowerCase();
  p = p.replace(/^-(webkit|moz|ms|o)-/, '').replace(/^(webkit|moz|ms|o)-/, '');
  return REF_PROPERTY_ALIASES[p] || p;
}

function refSplitImportant(rawValue, important) {
  let value = rawValue === null || rawValue === undefined ? '' : String(rawValue).trim();
  let imp = important === true || important === 'important';
  const m = /^(.*?)\s*!\s*important\s*$/i.exec(value);
  if (m) {
    value = m[1].trim();
    imp = true;
  }
  return { value, important: imp };
}

function refParseStyleText(text, push) {
  if (typeof text !== 'string') return;
  let depth = 0;
  let quote = null;
  let cur = '';
  const flush = () => {
    const entry = cur.trim();
    cur = '';
    if (!entry) return;
    let idx = -1;
    let d = 0;
    let q = null;
    for (let i = 0; i < entry.length; i += 1) {
      const ch = entry[i];
      if (q) {
        if (ch === q) q = null;
        continue;
      }
      if (ch === '"' || ch === "'") {
        q = ch;
        continue;
      }
      if (ch === '(') d += 1;
      else if (ch === ')') d = Math.max(0, d - 1);
      else if (ch === ':' && d === 0) {
        idx = i;
        break;
      }
    }
    if (idx <= 0) return;
    push(entry.slice(0, idx).trim(), entry.slice(idx + 1).trim());
  };
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (quote) {
      cur += ch;
      if (ch === '\\' && i + 1 < text.length) {
        cur += text[i + 1];
        i += 1;
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      cur += ch;
      continue;
    }
    if (ch === '(') {
      depth += 1;
      cur += ch;
      continue;
    }
    if (ch === ')') {
      depth = Math.max(0, depth - 1);
      cur += ch;
      continue;
    }
    if (ch === ';' && depth === 0) {
      flush();
      continue;
    }
    cur += ch;
  }
  flush();
}

function refCollectInlineDeclarations(node) {
  const style = node ? node.style : null;
  if (!style) return [];
  const out = [];
  const addRaw = (prop, value, important) => {
    const name = refNormalizePropertyName(prop);
    if (!name) return;
    const parsed = refSplitImportant(value, important);
    if (!parsed.value) return;
    out.push([name, parsed.value, parsed.important]);
  };
  if (typeof style === 'string') {
    refParseStyleText(style, (p, v) => addRaw(p, v, undefined));
    return out;
  }
  if (typeof style !== 'object' || Array.isArray(style)) return out;
  let cssText = null;
  try {
    cssText = style.cssText;
  } catch {
    cssText = null;
  }
  if (typeof cssText === 'string' && cssText) {
    refParseStyleText(cssText, (p, v) => addRaw(p, v, undefined));
  }
  for (const key of Object.keys(style)) {
    if (key === 'cssText' || key === 'length') continue;
    const val = style[key];
    if (val === null || val === undefined || typeof val === 'function') continue;
    if (typeof val === 'object') {
      if (val.value !== undefined && val.value !== null) addRaw(key, val.value, val.important === true);
      continue;
    }
    addRaw(key, val, false);
  }
  return out;
}

function refAttributeValueText(value) {
  if (value === false || value === null || value === undefined) return null;
  if (value === true) return '';
  return String(value);
}

function refReadAttributeEntries(node) {
  const attrs = node.attributes;
  if (!attrs || typeof attrs !== 'object') return [];
  if (typeof attrs.forEach === 'function' && typeof attrs.get === 'function') {
    const out = [];
    attrs.forEach((value, key) => {
      if (value !== null && typeof value === 'object') return;
      if (typeof value === 'function') return;
      const text = refAttributeValueText(value);
      if (text === null) return;
      out.push([String(key), text]);
    });
    return out;
  }
  const out = [];
  for (const key of Object.keys(attrs)) {
    const text = refAttributeValueText(attrs[key]);
    if (text === null) continue;
    out.push([String(key), text]);
  }
  return out;
}

function refNodeKindOf(node) {
  const tagName = node.tagName;
  if (tagName === '#DOCUMENT' || node.nodeType === 9) return 2;
  if (tagName === '#TEXT' || tagName === '#CDATA_SECTION_NODE' || node.nodeType === 3 || node.nodeType === 4) return 1;
  if (tagName === '#COMMENT' || node.nodeType === 8) return 3;
  return 0;
}

function refIsElementNode(node) {
  if (!node || typeof node !== 'object') return false;
  if (node.nodeType === 1) return true;
  return typeof node.tagName === 'string' && node.tagName.length > 0 && node.tagName[0] !== '#';
}

function refNodeTextOf(node) {
  if (typeof node.textContent === 'string') return node.textContent;
  if (typeof node.data === 'string') return node.data;
  return '';
}

function refPseudoNamesOf(value) {
  if (value === undefined || value === null) return [];
  if (Array.isArray(value)) return value;
  if (value instanceof Set) return [...value];
  if (typeof value === 'string') return [value];
  if (typeof value === 'object') return Object.keys(value).filter((k) => value[k] === true);
  return [];
}

function refBitsFromTokens(tokens, strict, label) {
  let bits = 0;
  for (const token of tokens) {
    if (typeof token !== 'string') {
      if (strict) throw new RangeError(`encodeTree: ${label} entries must be strings`);
      continue;
    }
    const bit = REF_PSEUDO_BITS[token.trim().toLowerCase()];
    if (!bit) {
      if (strict) throw new RangeError(`encodeTree: unknown pseudo state ${token}`);
      continue;
    }
    bits |= bit;
  }
  return bits;
}

function refNormalizePseudoName(pseudo) {
  let s = String(pseudo).trim();
  if (!s) return null;
  if (s.startsWith('::')) s = s.slice(2);
  else if (s.startsWith(':')) s = s.slice(1);
  const m = /^([A-Za-z_-][A-Za-z0-9_-]*)(?:\(([\s\S]*)\))?$/.exec(s);
  if (!m) return null;
  if (m[2] !== undefined && m[2].trim() === '') return null;
  const args = m[2] !== undefined ? `(${m[2].trim()})` : '';
  return `::${m[1].toLowerCase()}${args}`;
}

function refMediaFieldOf(media, keys) {
  if (!media || typeof media !== 'object') return undefined;
  for (const key of keys) {
    if (Object.prototype.hasOwnProperty.call(media, key) && media[key] !== undefined) return media[key];
  }
  return undefined;
}

function refMediaPointerCode(raw) {
  if (raw === undefined || raw === null) return 0;
  if (typeof raw !== 'string') throw new RangeError(`media.pointer must be string, got ${String(raw)}`);
  const v = raw.trim().toLowerCase();
  if (v === 'fine' || v === 'coarse' || v === 'none') return { fine: 1, coarse: 2, none: 3 }[v];
  throw new RangeError(`media.pointer must be fine/coarse/none, got ${String(raw)}`);
}

function refMediaHoverCode(raw) {
  if (raw === undefined || raw === null) return 0;
  if (typeof raw === 'boolean') return raw ? 1 : 2;
  if (typeof raw !== 'string') throw new RangeError(`media.hover must be string, got ${String(raw)}`);
  const v = raw.trim().toLowerCase();
  if (v === 'hover' || v === 'none') return v === 'hover' ? 1 : 2;
  throw new RangeError(`media.hover invalid ${raw}`);
}

function refEncodeMediaContext(media) {
  const raw = media && typeof media === 'object' ? media : {};
  const pointerRaw = refMediaFieldOf(raw, ['pointer']);
  let pointerCode;
  if (pointerRaw === undefined) {
    const coarse = refMediaFieldOf(raw, ['pointerCoarse', 'pointer-coarse']);
    if (coarse === true) pointerCode = 2;
    else if (coarse === false) pointerCode = 1;
    else if (coarse === undefined) pointerCode = 0;
    else throw new RangeError(`media.pointerCoarse must be boolean, got ${String(coarse)}`);
  } else {
    pointerCode = refMediaPointerCode(pointerRaw);
  }
  const hoverCode = refMediaHoverCode(refMediaFieldOf(raw, ['hover']));
  const anyPointerCode = refMediaPointerCode(refMediaFieldOf(raw, ['anyPointer', 'any-pointer']));
  const anyHoverCode = refMediaHoverCode(refMediaFieldOf(raw, ['anyHover', 'any-hover']));
  const rmRaw = refMediaFieldOf(raw, [
    'prefersReducedMotion', 'prefers-reduced-motion', 'reducedMotion', 'reduced-motion', 'preferReducedMotion', 'prefer-reduced-motion',
  ]);
  let reducedMotion = 0;
  if (rmRaw === undefined || rmRaw === null) reducedMotion = 0;
  else if (typeof rmRaw === 'boolean') reducedMotion = rmRaw ? 1 : 0;
  else if (typeof rmRaw === 'string') {
    const v = rmRaw.trim().toLowerCase();
    if (v !== 'reduce' && v !== 'no-preference') throw new RangeError(`media.prefersReducedMotion invalid ${rmRaw}`);
    reducedMotion = v === 'reduce' ? 1 : 0;
  } else throw new RangeError(`media.prefersReducedMotion invalid ${String(rmRaw)}`);
  const aspectRaw = refMediaFieldOf(raw, ['aspectRatio', 'aspect-ratio']);
  let aspectRatio = 0;
  if (aspectRaw !== undefined) {
    if (typeof aspectRaw === 'number') {
      if (!Number.isFinite(aspectRaw) || aspectRaw < 0) throw new RangeError('aspectRatio invalid');
      aspectRatio = aspectRaw;
    } else if (typeof aspectRaw === 'string') {
      const text = aspectRaw.trim().toLowerCase();
      if (!text) throw new RangeError('aspectRatio empty');
      if (text.includes('/')) {
        const parts = text.split('/');
        if (parts.length !== 2 || !parts[0].trim() || !parts[1].trim()) throw new RangeError('ratio invalid');
        aspectRatio = Number(parts[0].trim()) / Number(parts[1].trim());
      } else {
        aspectRatio = Number(text);
      }
    } else throw new RangeError('aspectRatio invalid type');
  }
  return { pointer: pointerCode, hover: hoverCode, anyPointer: anyPointerCode, anyHover: anyHoverCode, reducedMotion, aspectRatio };
}

function referenceEncodeTreeV2(root, options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const viewport = opts.viewport || { width: 0, height: 0 };
  const defaultFontSize = opts.defaultFontSize === undefined ? 16 : opts.defaultFontSize;
  const schemaRev = opts.schemaRev === undefined ? 0 : opts.schemaRev;
  let safeArea = null;
  if (opts.safeAreaInsets !== undefined && opts.safeAreaInsets !== null) {
    const raw = opts.safeAreaInsets;
    const readInset = (key, index) => {
      const value = Array.isArray(raw) ? raw[index] : raw[key];
      if (value === undefined) return 0;
      return Number(value) > 0 ? Number(value) : 0;
    };
    safeArea = [readInset('top', 0), readInset('right', 1), readInset('bottom', 2), readInset('left', 3)];
  }
  const hasMediaOption = opts.media !== undefined && opts.media !== null;
  const pseudoRaw = opts.pseudoStates !== undefined ? opts.pseudoStates : opts.globalPseudoStates;
  let globalPseudoRaw = null;
  let nodePseudoSource = null;
  if (pseudoRaw !== undefined && pseudoRaw !== null) {
    const globalShape = typeof pseudoRaw === 'string' || pseudoRaw instanceof Set || Array.isArray(pseudoRaw)
      || (typeof pseudoRaw === 'object' && Object.keys(pseudoRaw).every((k) => typeof pseudoRaw[k] === 'boolean'));
    if (globalShape) globalPseudoRaw = pseudoRaw;
    else nodePseudoSource = pseudoRaw;
  }
  if (opts.nodePseudoStates !== undefined && opts.nodePseudoStates !== null) {
    nodePseudoSource = opts.nodePseudoStates;
  }
  const hasGlobalPseudoOption = globalPseudoRaw !== null;
  const hasExplicitPseudoSource = hasGlobalPseudoOption || nodePseudoSource !== null;
  let mediaBlock = null;
  if (hasMediaOption || hasGlobalPseudoOption) {
    const encoded = encodeTreeMediaSafe(opts.media, hasMediaOption);
    mediaBlock = { ...encoded, pseudoBits: hasGlobalPseudoOption ? refBitsFromTokens(refPseudoNamesOf(globalPseudoRaw), true, 'pseudoStates') : 0 };
  }
  const flags = (opts.uaDefaults === false ? 0 : TREE_FLAG_UA_DEFAULTS)
    | (schemaRev === 3 ? TREE_FLAG_SCHEMA_REV1 | TREE_FLAG_SCHEMA_REV2 | TREE_FLAG_SCHEMA_REV3
      : (schemaRev === 2 ? TREE_FLAG_SCHEMA_REV1 | TREE_FLAG_SCHEMA_REV2 : (schemaRev === 1 ? TREE_FLAG_SCHEMA_REV1 : 0)))
    | (safeArea !== null ? TREE_FLAG_SAFE_AREA_INSETS : 0)
    | (mediaBlock !== null ? TREE_FLAG_MEDIA_CONTEXT : 0);

  const entries = [];
  const visit = (node, parentIndex) => {
    const index = entries.length;
    const kind = refNodeKindOf(node);
    const isElement = kind === 0 && refIsElementNode(node);
    entries.push({ node, parentIndex, index, kind, isElement });
    const children = node.childNodes || [];
    for (const child of children) visit(child, index);
  };
  visit(root, -1);
  const pseudoEntries = [];
  const globalPseudos = Array.isArray(opts.pseudoElements) && opts.pseudoElements.length > 0 ? opts.pseudoElements : null;
  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i];
    if (!entry.isElement) continue;
    const node = entry.node;
    let pseudos = null;
    if (Array.isArray(node.__pseudoElements)) pseudos = node.__pseudoElements;
    else if (globalPseudos !== null) pseudos = globalPseudos;
    if (pseudos === null) continue;
    for (const pseudo of pseudos) {
      pseudoEntries.push({
        node,
        originIndex: i,
        pseudo,
        normalizedPseudo: refNormalizePseudoName(pseudo),
        index: entries.length + pseudoEntries.length,
      });
    }
  }

  const writer = new ByteWriter(1024);
  writer.ascii(TREE_MAGIC);
  writer.u32(TREE_VERSION);
  writer.u32(entries.length + pseudoEntries.length);
  writer.f64(viewport.width || 0);
  writer.f64(viewport.height || 0);
  writer.f64(defaultFontSize);
  writer.u32(flags);
  if (safeArea !== null) for (const inset of safeArea) writer.f64(inset);
  if (mediaBlock !== null) {
    writer.u32(mediaBlock.pointer);
    writer.u32(mediaBlock.hover);
    writer.u32(mediaBlock.anyPointer);
    writer.u32(mediaBlock.anyHover);
    writer.u32(mediaBlock.reducedMotion);
    writer.u32(mediaBlock.pseudoBits);
    writer.f64(mediaBlock.aspectRatio);
  }

  for (const entry of entries) {
    const { node, parentIndex, kind, isElement } = entry;
    writer.i32(parentIndex);
    writer.u8(kind);
    let nodeFlags = 0;
    if (isElement) {
      if (node.disabled === true) nodeFlags |= 1;
      if (node.checked === true) nodeFlags |= 2;
    }
    const text = refNodeTextOf(node);
    const hasChildren = Array.isArray(node.childNodes) && node.childNodes.length > 0;
    if (kind === 1) {
      if (text.length > 0) nodeFlags |= 4;
    } else if (!hasChildren && text.length > 0) {
      nodeFlags |= 4;
    }
    writer.u32(nodeFlags);
    let pseudoBits = 0;
    if (nodePseudoSource !== null) {
      pseudoBits = refBitsFromTokens(refPseudoNamesOf(resolvePseudoStates(nodePseudoSource, node)), false, 'nodePseudoStates');
    } else if (isElement && !hasExplicitPseudoSource) {
      if (node.__pseudoStates) pseudoBits = refBitsFromTokens(refPseudoNamesOf(node.__pseudoStates), false, 'pseudoStates');
      else if (node._pseudo instanceof Set) pseudoBits = refBitsFromTokens(refPseudoNamesOf(node._pseudo), false, 'pseudoStates');
    }
    writer.u32(pseudoBits);
    refWriteString(writer, typeof node.tagName === 'string' ? node.tagName : '');
    refWriteString(writer, typeof node.id === 'string' ? node.id : '');
    refWriteString(writer, typeof node.className === 'string' ? node.className : '');
    const attrEntries = refReadAttributeEntries(node);
    writer.u32(attrEntries.length);
    for (let a = 0; a < attrEntries.length; a += 1) {
      refWriteString(writer, attrEntries[a][0]);
      refWriteString(writer, attrEntries[a][1]);
    }
    const inline = refCollectInlineDeclarations(node);
    writer.u32(inline.length);
    for (let d = 0; d < inline.length; d += 1) {
      refWriteString(writer, inline[d][0]);
      refWriteString(writer, inline[d][1]);
      writer.u8(inline[d][2] ? 1 : 0);
    }
  }
  for (const pseudo of pseudoEntries) {
    writer.i32(pseudo.originIndex);
    writer.u8(KIND_PSEUDO);
    writer.u32(0);
    writer.u32(0);
    refWriteString(writer, '');
    refWriteString(writer, '');
    refWriteString(writer, '');
    writer.u32(0);
    writer.u32(0);
    refWriteString(writer, pseudo.pseudo);
  }
  return writer.toUint8Array();
}

function encodeTreeMediaSafe(media, present) {
  if (!present) return { pointer: 0, hover: 0, anyPointer: 0, anyHover: 0, reducedMotion: 0, aspectRatio: 0 };
  return refEncodeMediaContext(media);
}

// ---------------------------------------------------------------------------
// Uncached reference viewport normalizer (pre-M851 semantics)
// ---------------------------------------------------------------------------

function refReadMediaField(source, camelKey, kebabKey) {
  if (!source || typeof source !== 'object') return undefined;
  try {
    if (camelKey !== kebabKey && source[camelKey] !== undefined) return source[camelKey];
    return source[kebabKey];
  } catch {
    return undefined;
  }
}

function refMediaFieldValue(sources, camelKey, kebabKey) {
  for (const source of sources) {
    const v = refReadMediaField(source, camelKey, kebabKey);
    if (v !== undefined) return v;
  }
  return undefined;
}

function refParseAspectRatioValue(raw) {
  if (typeof raw === 'number') return Number.isFinite(raw) && raw >= 0 ? raw : null;
  if (typeof raw !== 'string') return null;
  const text = raw.trim().toLowerCase();
  if (!text) return null;
  if (text.includes('/')) {
    const parts = text.split('/');
    if (parts.length !== 2) return null;
    const numText = parts[0].trim();
    const denText = parts[1].trim();
    if (!numText || !denText) return null;
    const num = Number(numText);
    const den = Number(denText);
    if (!Number.isFinite(num) || !Number.isFinite(den) || num < 0 || den <= 0) return null;
    return num / den;
  }
  const n = Number(text);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

function referenceNormalizeResolverViewport(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const viewport = opts.viewport;
  if (!viewport || typeof viewport !== 'object') {
    return {
      width: 0,
      height: 0,
      safeArea: { top: 0, right: 0, bottom: 0, left: 0 },
      pointer: 'fine',
      hover: 'hover',
      anyPointer: 'fine',
      anyHover: 'hover',
      prefersReducedMotion: 'no-preference',
      aspectRatio: null,
      media: {
        pointer: 'fine', hover: 'hover', anyPointer: 'fine', anyHover: 'hover',
        prefersReducedMotion: 'no-preference', aspectRatio: 0,
      },
    };
  }
  let width = 0;
  let height = 0;
  try { const n = Number(viewport.width); width = Number.isFinite(n) ? n : 0; } catch { width = 0; }
  try { const n = Number(viewport.height); height = Number.isFinite(n) ? n : 0; } catch { height = 0; }
  const insets = getSafeAreaInsets(viewport);
  const safeArea = {
    top: insets && Number.isFinite(insets.top) ? insets.top : 0,
    right: insets && Number.isFinite(insets.right) ? insets.right : 0,
    bottom: insets && Number.isFinite(insets.bottom) ? insets.bottom : 0,
    left: insets && Number.isFinite(insets.left) ? insets.left : 0,
  };
  let nestedEnv;
  let nestedMedia;
  try {
    nestedEnv = viewport.env;
    nestedMedia = viewport.media;
  } catch {
    nestedEnv = undefined;
    nestedMedia = undefined;
  }
  const sources = [viewport, nestedEnv, nestedMedia, opts.env, opts.media]
    .filter((source) => source && typeof source === 'object');
  const pRaw = refMediaFieldValue(sources, 'pointer', 'pointer');
  const pNormStr = pRaw === undefined || pRaw === null || typeof pRaw === 'boolean' ? null : String(pRaw).trim().toLowerCase();
  let pointer = pNormStr !== null && REF_POINTER_KEYWORDS.has(pNormStr) ? pNormStr : null;
  if (pointer === null) {
    const coarse = refMediaFieldValue(sources, 'pointerCoarse', 'pointer-coarse');
    pointer = coarse === true ? 'coarse' : 'fine';
  }
  const hRaw = refMediaFieldValue(sources, 'hover', 'hover');
  const hNormStr = hRaw === undefined || hRaw === null || typeof hRaw === 'boolean' ? null : String(hRaw).trim().toLowerCase();
  const hoverNorm = hRaw === undefined || hRaw === null ? null
    : (typeof hRaw === 'boolean' ? (hRaw ? 'hover' : 'none') : (REF_HOVER_KEYWORDS.has(hNormStr) ? hNormStr : null));
  const hover = hoverNorm !== null ? hoverNorm : 'hover';
  const apRaw = refMediaFieldValue(sources, 'anyPointer', 'any-pointer');
  const apNormStr = apRaw === undefined || apRaw === null || typeof apRaw === 'boolean' ? null : String(apRaw).trim().toLowerCase();
  const apNorm = apNormStr !== null && REF_POINTER_KEYWORDS.has(apNormStr) ? apNormStr : null;
  const anyPointer = apNorm !== null ? apNorm : pointer;
  const ahRaw = refMediaFieldValue(sources, 'anyHover', 'any-hover');
  const ahNormStr = ahRaw === undefined || ahRaw === null || typeof ahRaw === 'boolean' ? null : String(ahRaw).trim().toLowerCase();
  const ahNorm = ahRaw === undefined || ahRaw === null ? null
    : (typeof ahRaw === 'boolean' ? (ahRaw ? 'hover' : 'none') : (REF_HOVER_KEYWORDS.has(ahNormStr) ? ahNormStr : null));
  const anyHover = ahNorm !== null ? ahNorm : hover;
  const aspectRaw = refParseAspectRatioValue(refMediaFieldValue(sources, 'aspectRatio', 'aspect-ratio'));
  let prefersReducedMotion = 'no-preference';
  for (const source of sources) {
    let raw;
    try {
      raw = source.prefersReducedMotion;
      if (raw === undefined) raw = source['prefers-reduced-motion'];
      if (raw === undefined) raw = source.reducedMotion;
    } catch {
      continue;
    }
    if (raw !== undefined) {
      if (raw === null || typeof raw === 'boolean') prefersReducedMotion = typeof raw === 'boolean' ? (raw ? 'reduce' : 'no-preference') : 'no-preference';
      else prefersReducedMotion = String(raw).trim().toLowerCase() === 'reduce' ? 'reduce' : 'no-preference';
      break;
    }
  }
  const aspectRatio = aspectRaw !== null && aspectRaw > 0 ? aspectRaw : (height > 0 ? width / height : null);
  return {
    width,
    height,
    safeArea,
    pointer,
    hover,
    anyPointer,
    anyHover,
    prefersReducedMotion,
    aspectRatio,
    media: {
      pointer,
      hover,
      anyPointer,
      anyHover,
      prefersReducedMotion,
      aspectRatio: aspectRatio !== null && aspectRatio > 0 ? aspectRatio : 0,
    },
  };
}

// ---------------------------------------------------------------------------
// Helpers: byte comparison, decoding inline segments, rule + kernel hashing
// ---------------------------------------------------------------------------

function assertBytesEqual(actual, expected, label) {
  assert.ok(actual instanceof Uint8Array, `${label}: expected Uint8Array`);
  assert.equal(actual.byteLength, expected.byteLength, `${label}: byte length mismatch`);
  assert.equal(actual.byteOffset, 0, `${label}: byteOffset 0`);
  assert.equal(actual.byteLength, actual.buffer.byteLength, `${label}: exact backing buffer`);
  for (let i = 0; i < actual.length; i += 1) {
    if (actual[i] !== expected[i]) {
      assert.fail(`${label}: byte mismatch at offset ${i}: ${actual[i]} vs ${expected[i]}`);
    }
  }
}

function fnv1aBytes(bytes, seed = 0x811c9dc5) {
  let h = seed >>> 0;
  for (let i = 0; i < bytes.length; i += 1) {
    h ^= bytes[i];
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
}

function decodeInlineByTag(bytes, tagName) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const nodeCount = view.getUint32(8, true);
  const flags = view.getUint32(36, true);
  let o = 40;
  if (flags & TREE_FLAG_SAFE_AREA_INSETS) o += 32;
  if (flags & TREE_FLAG_MEDIA_CONTEXT) o += 32;
  const readString = () => {
    const n = view.getUint32(o, true); o += 4;
    let s = '';
    for (let i = 0; i < n; i += 1) { s += String.fromCharCode(view.getUint16(o, true)); o += 2; }
    return s;
  };
  const result = [];
  for (let i = 0; i < nodeCount; i += 1) {
    o += 4; // parentIndex
    o += 1; // kind
    o += 4; // nodeFlags
    o += 4; // pseudoBits
    const tag = readString();
    readString(); // id
    readString(); // class
    const attrCount = view.getUint32(o, true); o += 4;
    for (let a = 0; a < attrCount; a += 1) { readString(); readString(); }
    const inlineCount = view.getUint32(o, true); o += 4;
    const inline = [];
    for (let d = 0; d < inlineCount; d += 1) {
      const p = readString();
      const v = readString();
      const imp = view.getUint8(o) === 1; o += 1;
      inline.push([p, v, imp]);
    }
    if (tag === tagName) result.push(inline);
  }
  return result;
}

const CORPUS_RULES_FOR_DIFF = [
  { selector: 'div', declarations: { color: 'rgb(10, 20, 30)', 'font-size': '14px', display: 'block' } },
  { selector: '.card', declarations: { padding: '4px 8px', background: '#112233', opacity: '0.9' } },
  { selector: 'button', declarations: { border: '1px solid #333', color: '#222', 'font-weight': 'bold' } },
  { selector: ':root', declarations: { '--Foo': 'var(--Foo)' } },
  { selector: 'span', declarations: { margin: '2px', 'line-height': '1.4' } },
];

function rulesApr1() {
  return encodePrecompiledRules({
    version: 1,
    rules: CORPUS_RULES_FOR_DIFF.map((rule, index) => {
      const ast = parseSelectorList(rule.selector);
      return {
        selector: ast,
        declarations: Object.entries(rule.declarations).map(([prop, value]) => ({
          prop, value, important: false,
        })),
        media: null,
        specificity: ast.specificity,
        order: index,
      };
    }),
  });
}

function makeCoreSessions(ruleBytes) {
  const adapter = createStyleCoreAdapter(coreBinding());
  const make = () => {
    const session = adapter.createSession();
    session.registerRules(ruleBytes);
    return session;
  };
  return { sessionA: make(), sessionB: make() };
}

function resolveTreeHashWithSession(session, treeBytes) {
  session.setTree(treeBytes);
  session.resolve();
  const out = session.readOutputs();
  let hash = 0x811c9dc5;
  let wordTotal = 0;
  const wordBuf = new ArrayBuffer(4);
  const view = new DataView(wordBuf);
  const viewBytes = new Uint8Array(wordBuf);
  for (let r = 0; r < out.records.length; r += 1) {
    const row = out.records[r];
    assert.ok(row instanceof Uint32Array || ArrayBuffer.isView(row) || Array.isArray(row), 'record row is a word array');
    for (let w = 0; w < row.length; w += 1) {
      view.setUint32(0, row[w] >>> 0, true);
      hash = fnv1aBytes(viewBytes, hash);
      wordTotal += 1;
    }
  }
  return {
    hash,
    wordTotal,
    nodeCount: out.nodeCount,
    nodeErrors: out.nodeErrors.length,
    records: out.records.map((row) => Array.from(row)),
  };
}

function assertOptMatchesUncachedBytes(root, options, label) {
  const expected = referenceEncodeTreeV2(root, options);
  const actual = encodeTreeV2(root, options);
  assertBytesEqual(actual, expected, label);
  return actual;
}

// ---------------------------------------------------------------------------
// Tests: inline style byte parity
// ---------------------------------------------------------------------------

test('M875 inline string cssText matrix matches verbatim uncached reference byte-for-byte (cold + warm)', () => {
  const cssSamples = [
    'color:red;font-size:12px',
    'color:red;color:blue;color:green !important',
    'COLOR: red; Font-Size: 14px; FONT-WEIGHT: bold; BackgroundColor: #abc',
    '-webkit-transform: scale(1); webkitTransform: rotate(2deg); -moz-appearance: none; ms-user-select: none; -o-object-fit: cover',
    'word-wrap: break-word; wordWrap: anywhere; overflow-wrap: break-word',
    '--Foo: 12px; --foo: 13px; --Foo: 14px !important; color: var(--Foo)',
    '/* comment */ color : red ; ; \n\t background-image: url(data:image/png;base64,AAAA;BBBB/CCCC==) ; margin: 1px 2px',
    'content: "a;b:c:d"; font-family: \'X; Y\', sans-serif; --custom: "semicolon; inside"',
    'background: url("http://example.test/a;b:c.png") no-repeat, linear-gradient(red, blue) ! important ;',
    'width: calc(100% - (10px + 2em)); height: min(50vh, 400px); aspect-ratio: 16 / 9',
    '   ;; ; \n\n  color:   red   ;   ;   ',
    '',
    '   ',
    'no-colon-here; :no-prop; color:',
    'color: !important; color: red ! bogus; opacity: 0.5 ! IMPORTANT',
    'color: red; /* unterminated comment; : still literal here',
    '"unclosed: quote; color: blue',
    'escaped\\"quote: value; a\\;b: c:d',
    'margin: 0; margin: 1px 2px 3px 4px; margin-top: 9px; margin-top: 10px !important',
    'float: left; cssFloat: right',
    'z-index: 10; Z-Index: 20; ZIndex: 30',
  ];
  const children = cssSamples.map((s, i) => el(i % 2 === 0 ? 'div' : 'span', { className: `c${i % 3}`, style: s }));
  // Mix in empty/no-style nodes interleaved so empty segments run cold and warm.
  const root = doc([
    el('div', { style: '' }),
    ...children,
    el('section', { style: '' }),
    textNode('plain text'),
    el('p'),
  ]);
  for (const schemaRev of [0, 1, 2, 3]) {
    const options = { viewport: { width: 1280, height: 720 }, schemaRev, defaultFontSize: 18, uaDefaults: schemaRev !== 0 };
    assertOptMatchesUncachedBytes(root, options, `schemaRev=${schemaRev} cold-ish`);
    for (let round = 0; round < 5; round += 1) {
      assertOptMatchesUncachedBytes(root, options, `schemaRev=${schemaRev} warm round ${round}`);
    }
  }
  const dupTree = doc([
    el('div', { style: 'color:red;font-size:12px' }),
    el('div', { style: 'color:red;color:blue;color:green !important' }),
  ]);
  const divInline = decodeInlineByTag(encodeTreeV2(dupTree, {}), 'DIV');
  assert.deepEqual(divInline[0], [['color', 'red', false], ['font-size', '12px', false]]);
  assert.deepEqual(divInline[1], [
    ['color', 'red', false], ['color', 'blue', false], ['color', 'green', true],
  ], 'duplicate inline properties stay in original sequence and order');
});

test('M875 plain style objects (camel/kebab/vendor/custom/important/value objects) match uncached reference', () => {
  const styleObjs = [
    { color: 'red', fontSize: '12px' },
    { color: { value: 'red', important: true }, fontSize: { value: '12px', important: false } },
    { WebkitTransform: 'scale(2)', webkitTransform: 'scale(3)', MozUserSelect: 'none', msFlex: '1', OTransition: 'all' },
    { '--Foo': '1', '--foo': '2', wordWrap: 'break-word', cssFloat: 'left' },
    { cssText: 'color: red; font-size: 10px' },
    { cssText: 'margin: 1px 2px; color: red !important', marginTop: '5px', color: 'blue' },
    { cssText: '', color: 'green', length: 2 },
    { color: null, fontSize: undefined, background: () => 'red', display: 0, visibility: false, border: true },
    { color: { value: '', important: true }, opacity: { value: '0.25', important: 'important' } },
    { Color: 'RED', COLOR: 'blue', fontSize: '1rem', 'FONT-SIZE': '2rem' },
  ];
  for (let r = 0; r < 5; r += 1) {
    const root = doc(styleObjs.map((s) => el('div', { style: s })));
    assertOptMatchesUncachedBytes(root, { viewport: { width: 800, height: 600 } }, `plain style objects round ${r}`);
  }
});

test('M875 Proxy style objects, throwing cssText getters, and string style inputs match uncached reference', () => {
  const roots = [
    doc([el('div', { style: new Proxy({ color: 'red', fontSize: '11px' }, {}) })]),
    doc([el('div', {
      style: new Proxy({ cssText: 'color: red; margin: 2px', color: 'blue' }, {
        get(t, k) { return t[k]; },
      }),
    })]),
    doc([el('div', {
      style: new Proxy({ color: 'red' }, {
        get(t, k) { if (k === 'cssText') throw new Error('no cssText'); return t[k]; },
      }),
    })]),
    doc([el('div', {
      style: new Proxy({ cssText: 'color: blue', x: 1 }, {
        get(t, k) { if (k === 'x') throw new Error('throwing style.x'); return t[k]; },
        ownKeys(t) { return ['cssText', 'x']; },
        getOwnPropertyDescriptor() { return { enumerable: true, configurable: true }; },
      }),
    })]),
  ];
  for (let i = 0; i < roots.length; i += 1) {
    let refThrew = false;
    try { referenceEncodeTreeV2(roots[i], {}); } catch { refThrew = true; }
    for (let round = 0; round < 4; round += 1) {
      let actualThrew = false;
      let actualBytes = null;
      try { actualBytes = encodeTreeV2(roots[i], {}); } catch { actualThrew = true; }
      assert.equal(actualThrew, refThrew, `proxy case ${i} throw parity round ${round}`);
      if (!refThrew) assertBytesEqual(actualBytes, referenceEncodeTreeV2(roots[i], {}), `proxy case ${i} round ${round}`);
    }
  }
});

test('M875 production VStyleDeclaration (via VirtualDocument) cache hit parity, cssText values, vendor prefixes, background synthesis and mutation', () => {
  const vdoc = createVirtualDocument();
  const a = vdoc.createElement('div');
  a.setAttribute('style', 'color: red; font-size: 12px; margin: 2px 4px; --Foo: 7');
  const b = vdoc.createElement('span');
  b.setAttribute('style', 'COLOR: BLUE !important; -webkit-transform: scale(1.5); font-size: 12px');
  b.style.setProperty('color', 'green', 'important');
  b.style.fontSize = '13px';
  const c = vdoc.createElement('div');
  c.setAttribute('style', 'background-image: none; background-position-x: 0%; background-position-y: 0%; background-size: auto; background-repeat: repeat; background-attachment: scroll; background-origin: border-box; background-clip: border-box; background-color: red;');
  const empty = vdoc.createElement('p');
  vdoc.body.append(a, b, c, empty);

  for (let round = 0; round < 5; round += 1) {
    assertOptMatchesUncachedBytes(vdoc, { viewport: { width: 1024, height: 768 }, schemaRev: 3 }, `production VStyleDeclaration warm round ${round}`);
  }

  // Mutate in place without replacing the VStyleDeclaration proxy object.
  a.style.setProperty('color', 'rebeccapurple');
  b.style.removeProperty('font-size');
  c.style.backgroundColor = 'rgba(1, 2, 3, 0.5)';
  for (let round = 0; round < 4; round += 1) {
    assertOptMatchesUncachedBytes(vdoc, { viewport: { width: 1024, height: 768 } }, `after mutation round ${round}`);
  }

  // Change cssText string without changing length parity then restore.
  a.style.cssText = '';
  assertOptMatchesUncachedBytes(vdoc, {}, 'empty cssText on reused VStyleDeclaration');
  a.style.cssText = 'border: 2px solid rgb(1,2,3); padding: 3px;';
  assertOptMatchesUncachedBytes(vdoc, {}, 'reassigned cssText on reused VStyleDeclaration');
});

test('M875 inline segment cache clear-on-full bound (512 entries) keeps byte identity and never aliases returned buffers', () => {
  const children = [];
  for (let i = 0; i < 1300; i += 1) {
    children.push(el('div', {
      className: 'pool',
      style: `color: rgb(${i % 251}, ${(i * 3) % 251}, ${(i * 7) % 251}); font-size: ${(i % 32) + 8}px; --tag-${i}: ${i};`,
    }));
  }
  const root = doc(children);
  const cold = referenceEncodeTreeV2(root, { viewport: { width: 1280, height: 720 }, schemaRev: 1 });
  assertBytesEqual(encodeTreeV2(root, { viewport: { width: 1280, height: 720 }, schemaRev: 1 }), cold, 'overflow pass 1');
  assertBytesEqual(encodeTreeV2(root, { viewport: { width: 1280, height: 720 }, schemaRev: 1 }), cold, 'overflow pass 2 after clear-on-full');

  const first = encodeTreeV2(root, {});
  first.fill(0xab);
  assertBytesEqual(encodeTreeV2(root, {}), referenceEncodeTreeV2(root, {}), 'mutating returned buffer does not poison cached segments');
});

// ---------------------------------------------------------------------------
// Tests: end-to-end resolved StyleRecord hashes via independent core sessions
// ---------------------------------------------------------------------------

test('M875 encodeTreeV2 output drives byte-identical Rust StyleRecord v2 outputs and FNV-1a hashes vs reference AST1 across mutations and viewport changes', () => {
  const apr1 = rulesApr1();
  const { sessionA, sessionB } = makeCoreSessions(apr1);
  try {
    const vdoc = createVirtualDocument();
    const styles = [
      'color: red; font-size: 12px',
      'color: blue !important; margin: 1px 2px; --Foo: 9',
      'background-color: rgb(1, 2, 3); font-weight: 700',
      'COLOR: #ff00ff; FONT-SIZE: 20px',
      'opacity: 0.75; text-align: center',
    ];
    for (let i = 0; i < 60; i += 1) {
      const elNode = vdoc.createElement(i % 3 === 0 ? 'button' : (i % 3 === 1 ? 'div' : 'span'));
      if (i % 7 !== 0) elNode.setAttribute('style', styles[i % styles.length]);
      if (i % 5 === 0) elNode.className = 'card';
      elNode.appendChild(vdoc.createTextNode(`t${i % 4}`));
      vdoc.body.appendChild(elNode);
    }

    const viewports = [
      { width: 1280, height: 720 },
      { width: 390, height: 844 },
      { width: 1280, height: 720 }, // equal fresh identity
    ];
    for (let pass = 0; pass < 4; pass += 1) {
      const vp = viewports[pass % viewports.length];
      const normalized = normalizeResolverViewport({ viewport: vp });
      assert.deepEqual(normalized, referenceNormalizeResolverViewport({ viewport: vp }));
      const opts = {
        viewport: { width: normalized.width, height: normalized.height },
        schemaRev: pass % 2 === 0 ? 1 : 3,
        safeAreaInsets: normalized.safeArea,
        media: normalized.media,
      };
      const refBytes = referenceEncodeTreeV2(vdoc, opts);
      const optBytes = encodeTreeV2(vdoc, opts);
      assertBytesEqual(optBytes, refBytes, `pass ${pass} AST1 bytes`);
      const refKernel = resolveTreeHashWithSession(sessionA, refBytes);
      const optKernel = resolveTreeHashWithSession(sessionB, optBytes);
      assert.deepEqual(optKernel, refKernel, `pass ${pass} kernel resolved record hash/count parity`);
      assert.equal(refKernel.nodeErrors, 0, `pass ${pass} no kernel node errors`);
      assert.ok(refKernel.wordTotal > 0, 'kernel produced style words');
      assert.ok(refKernel.hash !== 0x811c9dc5, 'hash reflects real kernel output words');
    }

    // Concrete CSS semantic teeth: later declaration overrides earlier and !important wins.
    const semanticRoot = doc([
      el('div', { style: 'color: rgb(10, 20, 30); color: rgb(200, 100, 50); font-size: 11px; font-size: 22px' }),
      el('div', { style: 'color: rgb(1, 2, 3) !important; color: rgb(200, 100, 50)' }),
    ]);
    const semanticOpts = { viewport: { width: 800, height: 600 }, schemaRev: 1 };
    const sRef = referenceEncodeTreeV2(semanticRoot, semanticOpts);
    const sOpt = encodeTreeV2(semanticRoot, semanticOpts);
    assertBytesEqual(sOpt, sRef, 'semantic override AST1 bytes');
    resolveTreeHashWithSession(sessionA, sRef);
    const semanticOptOut = resolveTreeHashWithSession(sessionB, sOpt);
    assert.deepEqual(semanticOptOut, resolveTreeHashWithSession(sessionA, sRef), 'semantic override resolved hash');
    // Find the two DIV rows by checking node order against decoded AST1 node order (doc + 2 divs).
    // With schemaRev:1 and no safe-area/media options, AST1 header has only 40 bytes and nodes are doc, div, div.
    const view = new DataView(sOpt.buffer, sOpt.byteOffset, sOpt.byteLength);
    assert.equal(view.getUint32(8, true), 3, 'doc + 2 divs');
    // Row 0 = document, row 1 = first div, row 2 = second div (when nodeErrors is 0 and kernel emits all nodes).
    assert.equal(semanticOptOut.records.length, 3);
    const readF32 = (row, wordIdx) => {
      view.setUint32(0, row[wordIdx] >>> 0, true);
      return view.getFloat32(0, true);
    };
    // COLOR_R/G/B words are 93, 94, 95 per style-side-tables-core.mjs.
    assert.equal(Math.round(readF32(semanticOptOut.records[1], 93) * 255), 200);
    assert.equal(Math.round(readF32(semanticOptOut.records[1], 94) * 255), 100);
    assert.equal(Math.round(readF32(semanticOptOut.records[1], 95) * 255), 50);
    assert.equal(Math.round(readF32(semanticOptOut.records[2], 93) * 255), 1, '!important keeps first color R=1');
    assert.equal(Math.round(readF32(semanticOptOut.records[2], 94) * 255), 2, '!important keeps first color G=2');
    assert.equal(Math.round(readF32(semanticOptOut.records[2], 95) * 255), 3, '!important keeps first color B=3');

    // Mutate a subset of nodes' inline style strings & objects and re-verify.
    const elements = vdoc.body.childNodes;
    for (let i = 0; i < elements.length; i += 2) {
      elements[i].style.fontSize = `${14 + (i % 6)}px`;
      elements[i].style.color = i % 4 === 0 ? { value: 'red', important: true } : 'green';
    }
    for (let pass = 0; pass < 3; pass += 1) {
      const opts = { viewport: { width: 800 + pass * 40, height: 600 }, schemaRev: 1 };
      const refBytes = referenceEncodeTreeV2(vdoc, opts);
      const optBytes = encodeTreeV2(vdoc, opts);
      assertBytesEqual(optBytes, refBytes, `mutation pass ${pass} bytes`);
      assert.deepEqual(
        resolveTreeHashWithSession(sessionB, optBytes),
        resolveTreeHashWithSession(sessionA, refBytes),
        `mutation pass ${pass} resolved hash`,
      );
    }
  } finally {
    sessionA.dispose();
    sessionB.dispose();
  }
});

// ---------------------------------------------------------------------------
// Tests: normalizeResolverViewport cache semantics & allocation discipline
// ---------------------------------------------------------------------------

test('M875 normalizeResolverViewport matches uncached reference across fresh equal-value objects, mutations and viewport/media/env precedence', () => {
  const baseInputs = [
    undefined,
    {},
    { viewport: null },
    { viewport: 0 },
    { viewport: 'x' },
    { viewport: { width: 1280, height: 720 } },
    { viewport: { width: '390', height: '844', safeAreaInsets: { top: 47, right: 0, bottom: 34, left: 0 } } },
    { viewport: { width: 390, height: 844, pointerCoarse: true, hover: false }, env: { pointer: 'fine' }, media: { aspectRatio: '16/9' } },
    { viewport: { width: 1000, height: 500, aspectRatio: '4 / 3', prefersReducedMotion: 'REDUCE' } },
    { viewport: { width: -10, height: 0, pointer: 'bogus', pointerCoarse: false } },
    { viewport: { width: 1000, height: 600, 'prefers-reduced-motion': 'reduce', 'any-pointer': 'coarse' } },
    { viewport: { width: 500, height: 500, env: { pointer: 'coarse', safeAreaInsets: { top: 11 } }, media: { pointer: 'none' } }, env: { pointer: 'fine' }, media: { hover: 'none' } },
  ];
  for (let i = 0; i < baseInputs.length; i += 1) {
    const input = baseInputs[i];
    const expected = referenceNormalizeResolverViewport(input);
    const first = normalizeResolverViewport(input);
    assert.deepEqual(first, expected, `case ${i} first call`);
    for (let r = 0; r < 4; r += 1) {
      assert.deepEqual(normalizeResolverViewport(input), expected, `case ${i} repeat ${r}`);
    }
    if (input && input.viewport && typeof input.viewport === 'object') {
      const freshOpts = { ...input, viewport: { ...input.viewport } };
      const freshOut = normalizeResolverViewport(freshOpts);
      assert.deepEqual(freshOut, expected, `case ${i} fresh equal viewport`);
    }
  }

  // Fresh objects with equal values hit the SAME cached normalized reference.
  const sharedEnv = { pointer: 'coarse', safeAreaInsets: { top: 12 } };
  const sharedMedia = { aspectRatio: '16/9' };
  const f1 = normalizeResolverViewport({ viewport: { width: 777, height: 555 }, env: sharedEnv, media: sharedMedia });
  for (let i = 0; i < 10; i += 1) {
    const fNext = normalizeResolverViewport({
      viewport: { width: 777, height: 555 },
      env: { ...sharedEnv, safeAreaInsets: { ...sharedEnv.safeAreaInsets } },
      media: { ...sharedMedia },
    });
    assert.strictEqual(fNext, f1, 'fresh equal-valued viewport/env/media objects hit value cache and return the same normalized result');
    assert.deepEqual(fNext, referenceNormalizeResolverViewport({ viewport: { width: 777, height: 555 }, env: sharedEnv, media: sharedMedia }));
  }

  // In-place mutations invalidate immediately.
  const mutVp = { width: 800, height: 600, pointer: 'fine', safeAreaInsets: { top: 10 } };
  const mutOpts = { viewport: mutVp, media: { hover: 'hover' } };
  const beforeMut = normalizeResolverViewport(mutOpts);
  for (let i = 0; i < 5; i += 1) assert.strictEqual(normalizeResolverViewport(mutOpts), beforeMut);
  const changes = [
    () => { mutVp.width = '1024'; },
    () => { mutVp.height = 700; },
    () => { mutVp.safeAreaInsets.top = 50; },
    () => { mutVp.pointer = 'coarse'; },
    () => { mutOpts.media.hover = 'none'; },
    () => { mutVp.pointer = undefined; },
  ];
  for (const mutate of changes) {
    mutate();
    assert.deepEqual(normalizeResolverViewport(mutOpts), referenceNormalizeResolverViewport(mutOpts), 'in-place mutation parity');
  }

  // -0 vs +0 distinction and NaN handling.
  assert.deepEqual(
    normalizeResolverViewport({ viewport: { width: -0, height: 0, aspectRatio: -0 } }),
    referenceNormalizeResolverViewport({ viewport: { width: -0, height: 0, aspectRatio: -0 } }),
  );
});

test('M875 normalizeResolverViewport hostile getters, reentrancy and non-primitive stateful values never serve stale results', () => {
  for (const key of ['width', 'height', 'env', 'media', 'pointer', 'hover', 'aspectRatio', 'prefersReducedMotion', 'safeAreaInsets']) {
    const viewport = { width: 900, height: 600, pointer: 'fine', safeAreaInsets: { top: 11 } };
    Object.defineProperty(viewport, key, { configurable: true, get() { throw new Error(`hostile ${key}`); } });
    const input = { viewport, env: { hover: 'none' }, media: { aspectRatio: '4/3' } };
    for (let i = 0; i < 4; i += 1) {
      let refErr = null;
      let optErr = null;
      let refOut;
      let optOut;
      try { refOut = referenceNormalizeResolverViewport(input); } catch (e) { refErr = e; }
      try { optOut = normalizeResolverViewport(input); } catch (e) { optErr = e; }
      assert.equal(optErr !== null, refErr !== null, `hostile ${key} throw parity`);
      if (!refErr) assert.deepEqual(optOut, refOut, `hostile ${key} value parity`);
    }
  }

  // Width getter counts: cached hit must not re-read width 3 times like the naive original.
  let widthReads = 0;
  const countedVp = { height: 600 };
  Object.defineProperty(countedVp, 'width', {
    configurable: true,
    get() { widthReads += 1; return 1234; },
  });
  normalizeResolverViewport({ viewport: countedVp });
  widthReads = 0;
  for (let i = 0; i < 10; i += 1) normalizeResolverViewport({ viewport: countedVp });
  assert.equal(widthReads, 10, 'cached viewport hit reads viewport.width exactly once per call');

  // Media getter read count on a cache hit equals exactly one per slot read (no double snapshot pass).
  let pointerReads = 0;
  const countedMediaVp = { width: 400, height: 300 };
  Object.defineProperty(countedMediaVp, 'pointer', {
    configurable: true,
    get() { pointerReads += 1; return 'coarse'; },
  });
  const countedInput = { viewport: countedMediaVp, media: { hover: 'hover' } };
  normalizeResolverViewport(countedInput);
  pointerReads = 0;
  for (let i = 0; i < 10; i += 1) normalizeResolverViewport(countedInput);
  assert.equal(pointerReads, 10, 'cache hit reads each raw media slot once per check (not twice per check)');

  // Non-primitive stateful valueOf/toString object is NEVER cached by reference equality.
  let toStringCalls = 0;
  const statefulPointer = {
    toString() {
      toStringCalls += 1;
      return toStringCalls % 2 === 1 ? 'coarse' : 'none';
    },
  };
  const statefulInput = { viewport: { width: 640, height: 480, pointer: statefulPointer } };
  for (let i = 0; i < 10; i += 1) {
    toStringCalls = 0;
    const expected = referenceNormalizeResolverViewport(statefulInput);
    toStringCalls = 0;
    const actual = normalizeResolverViewport(statefulInput);
    assert.deepEqual(actual, expected, `stateful non-primitive pointer iteration ${i}`);
  }

  // Object-typed pointerCoarse or reducedMotion object never enters the value cache.
  let motionCalls = 0;
  const statefulMotion = {
    toString() {
      motionCalls += 1;
      return motionCalls % 2 === 1 ? 'reduce' : 'no-preference';
    },
  };
  const motionInput = { viewport: { width: 640, height: 480, prefersReducedMotion: statefulMotion } };
  for (let i = 0; i < 8; i += 1) {
    motionCalls = 0;
    const expected = referenceNormalizeResolverViewport(motionInput);
    motionCalls = 0;
    assert.deepEqual(normalizeResolverViewport(motionInput), expected, `stateful reducedMotion iteration ${i}`);
  }

  // Reentrant getter calling normalizeResolverViewport does not corrupt the outer check.
  let innerOut = null;
  const reentrantVp = { width: 1100, height: 700 };
  Object.defineProperty(reentrantVp, 'pointer', {
    get() {
      innerOut = normalizeResolverViewport({ viewport: { width: 7, height: 9, pointer: 'none' } });
      return 'coarse';
    },
  });
  for (let i = 0; i < 3; i += 1) {
    const out = normalizeResolverViewport({ viewport: reentrantVp });
    assert.equal(out.pointer, 'coarse');
    assert.equal(out.width, 1100);
    assert.equal(innerOut.pointer, 'none');
    assert.equal(innerOut.width, 7);
  }
});

test('M875 normalizeResolverViewport >capacity value-cache churn stays bounded and value-accurate', () => {
  for (let i = 0; i < 200; i += 1) {
    const input = { viewport: { width: 500 + i, height: 900, pointer: i % 2 === 0 ? 'fine' : 'coarse' } };
    const out = normalizeResolverViewport(input);
    assert.deepEqual(out, referenceNormalizeResolverViewport(input), `churn ${i}`);
    assert.deepEqual(normalizeResolverViewport(input), referenceNormalizeResolverViewport(input), `churn repeat ${i}`);
  }
});

test('M875 pseudo states, pseudo-elements and per-node pseudo maps stay byte-identical with cached inline segments', () => {
  const a = el('button', {
    className: 'btn primary',
    style: 'color: red !important; -webkit-appearance: none; font-size: 12px',
    attributes: { type: 'button', disabled: true },
    disabled: true,
  });
  a.__pseudoStates = ['hover', 'focus-visible'];
  a.__pseudoElements = ['::before', '::after'];
  const b = el('input', {
    style: 'COLOR: blue; content: "a;b"',
    checked: true,
  });
  b._pseudo = new Set(['checked', 'hover']);
  const c = el('div', { style: 'margin: 1px; margin: 2px !important' });
  c.__pseudoElements = [':first-child'];
  const root = doc([a, b, c, textNode('tail')]);

  const optionSets = [
    { viewport: { width: 1024, height: 768 }, schemaRev: 3, pseudoElements: ['::before', '::marker'] },
    { viewport: { width: 1024, height: 768 }, schemaRev: 1, pseudoStates: ['hover', 'active'] },
    { viewport: { width: 1024, height: 768 }, schemaRev: 2, pseudoStates: { hover: true, active: false } },
    { viewport: { width: 1024, height: 768 }, schemaRev: 3, nodePseudoStates: new Map([[a, ['focus']], [b, ['active', 'hover']]]) },
    { viewport: { width: 1024, height: 768 }, schemaRev: 3, media: { pointer: 'coarse', hover: 'none', aspectRatio: '16/9' }, safeAreaInsets: { top: 10, right: 2, bottom: 3, left: 4 } },
  ];
  for (let round = 0; round < 3; round += 1) {
    for (let i = 0; i < optionSets.length; i += 1) {
      assertOptMatchesUncachedBytes(root, optionSets[i], `pseudo combo ${i} round ${round}`);
    }
  }
});

// Pinned byteLength + SHA-256 vectors generated from the unmodified baseline
// module at commit e78c011f (`git show e78c011f:src/air-style/kernel-tree-encode.mjs`)
// for inputs whose `PROPERTY_ALIASES[p]` lookup hits Object.prototype members
// (`__proto__` -> `Object.prototype`, `constructor`/`CONSTRUCTOR` -> `Object`
// function, both stringified by baseline `writeString`), while names like
// `toString` become kebab-case `to-string` before reaching `PROPERTY_ALIASES`.
// Tests assert BOTH byteLength + SHA-256 against the pinned baseline AND
// byte-for-byte equality with the verbatim reference encoder in this file,
// plus decoding of sibling AST1 nodes to prove the byte stream is not corrupted.
import { createHash as createSha256Hash } from 'node:crypto';

const P1_PINNED_VECTORS = Object.freeze({
  'string:__proto__': { byteLength: 613, sha256: '071278ae1255db9d2d33196180b4a033ba40481cc57b030448b4cf3fa5b17ee7' },
  'string:constructor': { byteLength: 653, sha256: '51655b71ff870c4bd4d7ba18bcc7249ec77aca56f0f77079754a9b2dc543e081' },
  'string:CONSTRUCTOR': { byteLength: 653, sha256: '51655b71ff870c4bd4d7ba18bcc7249ec77aca56f0f77079754a9b2dc543e081' },
  'string:__PROTO__': { byteLength: 613, sha256: '071278ae1255db9d2d33196180b4a033ba40481cc57b030448b4cf3fa5b17ee7' },
  'string:toString': { byteLength: 601, sha256: '4a75757eb523b16817ab0902ba31551624ea6273bc7c3231165182089af73345' },
  'string:valueOf': { byteLength: 599, sha256: '9b923ffed24a766d05bc83db92c8b4b3109148ea5e89e88a5003b71908526bef' },
  'string:hasOwnProperty': { byteLength: 615, sha256: '498b5d8d6160e58138ae21d341a4122f1e21aa6ac0e66afe366c3c1df5a107ce' },
  'string:__defineGetter__': { byteLength: 617, sha256: '0682d7a1f6df6b2ccec4faf5421bd324e0b3ac4b891b59dfed2b45f9f203b0d6' },
  'string:__lookupSetter__': { byteLength: 617, sha256: '8dcfa89a792ae05891cdb3038ba82c78c108433e9ab2dd069e57ccd4fff5da11' },
  'string:propertyIsEnumerable': { byteLength: 627, sha256: '98de85db118ae45f0e5eb4a63cd121dd8ba7842f3adb8fe66de0b7134b7e7ce8' },
  'string:isPrototypeOf': { byteLength: 613, sha256: 'ecb899d7a2034e1a1dc6bc1165062cdba708493f4e443ab34918c1f603ead25d' },
  'string:toLocaleString': { byteLength: 615, sha256: '183d1b22d51eb77e036040bdc1b5fca574d311b9676036d765969c8238af6d46' },
  'plain:json-constructor': { byteLength: 468, sha256: 'fde0b9d844e65ceab47063a7fa1db2626045f82d45d299f7aeb123e09e7bc844' },
  'plain:json-proto': { byteLength: 422, sha256: 'c5e52384377ebb3fc54af32c3a28a38ae57c491dbbe7a57ef880293448a994a3' },
  'plain:json-mixed': { byteLength: 685, sha256: '2202e7ab8307d033836ca42e59b55187513df3e4fdccad105ea2a795f1242ed6' },
  'plain:json-value-obj': { byteLength: 484, sha256: '407ce3973095d39a8cc0187b95948782c7270eb91000dbaf30742f614ddac26a' },
  'vstyle:cssText:__proto__': { byteLength: 521, sha256: '535c5666dd443e59305086c6d2fc543b742d090307a6d70a2e25e49dfc9f7357' },
  'vstyle:cssText:constructor': { byteLength: 605, sha256: '9441c14685d044264b8881ba02fde7354e035813495d2775b69dc3ae48e0bedd' },
  'vstyle:cssText:toString': { byteLength: 497, sha256: '71640c6bc9155f1cbb6af02edade32aa5e5a7d86533023d2f4ae505d13c3cae5' },
  'vstyle:cssText:valueOf': { byteLength: 491, sha256: '3e58e6c38305ce3e8e9d155145ad9865ae6c8a62e4721c33014b02fcfba2a5d3' },
  'vstyle:cssText:hasOwnProperty': { byteLength: 539, sha256: 'a4075b88ca7df42952e5644d6a620930d024d42a869ed0de233e4669de28c3d7' },
  'vstyle:cssText:__defineGetter__': { byteLength: 545, sha256: '172cf94f99693a13da0746602767d20c7db92f5207999a8dfad8aaace97c25af' },
  'vstyle:setProperty:__proto__': { byteLength: 455, sha256: 'c993424609250d3c3533f09d4df572b6a5decc15dd0ffd9cd7acc1f17640cb69' },
  'vstyle:setProperty:constructor': { byteLength: 539, sha256: 'a30db6d129187a471214fd705aa43c7844aaa3df60c2485a824f76852b261e54' },
  'vstyle:cssText:upper-mixed': { byteLength: 735, sha256: 'c88d873b929b007decc279d4b4bc8e28b1d18e9d34b33d531c28fd8c0fb4f1c3' },
});

function assertMatchesPinnedBaselineVector(actualBytes, expectedRefBytes, key) {
  const expected = P1_PINNED_VECTORS[key];
  assert.ok(expected, `missing pinned baseline vector ${key}`);
  assert.equal(actualBytes.byteLength, expected.byteLength, `${key}: baseline byteLength`);
  const digest = createSha256Hash('sha256').update(actualBytes).digest('hex');
  assert.equal(digest, expected.sha256, `${key}: baseline sha256`);
  assertBytesEqual(actualBytes, expectedRefBytes, `${key}: reference byte equality`);
}

function decodeAllNodesInline(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const nodeCount = view.getUint32(8, true);
  const flags = view.getUint32(36, true);
  let o = 40;
  if (flags & TREE_FLAG_SAFE_AREA_INSETS) o += 32;
  if (flags & TREE_FLAG_MEDIA_CONTEXT) o += 32;
  const readString = () => {
    const n = view.getUint32(o, true); o += 4;
    let s = '';
    for (let i = 0; i < n; i += 1) { s += String.fromCharCode(view.getUint16(o, true)); o += 2; }
    return s;
  };
  const all = [];
  for (let i = 0; i < nodeCount; i += 1) {
    o += 4;
    const kind = view.getUint8(o); o += 1;
    o += 8;
    const tag = readString();
    readString();
    readString();
    const attrCount = view.getUint32(o, true); o += 4;
    for (let a = 0; a < attrCount; a += 1) { readString(); readString(); }
    const inlineCount = view.getUint32(o, true); o += 4;
    const inline = [];
    for (let d = 0; d < inlineCount; d += 1) {
      const p = readString();
      const v = readString();
      const imp = view.getUint8(o) === 1; o += 1;
      inline.push([p, v, imp]);
    }
    all.push({ kind, tag, inline });
  }
  assert.equal(o, bytes.byteLength, `decoded AST1 cursor consumed all ${bytes.byteLength} bytes`);
  return all;
}

test('M875 P1 regression: __proto__ / constructor / prototype-named inline props match e78c011f baseline byte-for-byte across string, JSON object and VStyleDeclaration styles', () => {
  const options = { viewport: { width: 1280, height: 720 }, schemaRev: 1, defaultFontSize: 16, uaDefaults: true };
  const siblingCss = 'color:blue;font-size:11px';

  // a) String node.style inputs (case variants + following sibling styles).
  for (const key of Object.keys(P1_PINNED_VECTORS).filter((k) => k.startsWith('string:'))) {
    const propName = key.slice('string:'.length);
    const tree = doc([
      el('div', { style: `${propName}:abc;color:red` }),
      el('span', { style: siblingCss }),
      el('p', { style: 'constructor:xyz;opacity:0.5' }),
      el('section', { style: 'CONSTRUCTOR:1;color:#123456' }),
    ]);
    for (let round = 0; round < 3; round += 1) {
      const out = encodeTreeV2(tree, options);
      assertMatchesPinnedBaselineVector(out, referenceEncodeTreeV2(tree, options), key);
      const nodes = decodeAllNodesInline(out);
      assert.equal(nodes.length, 5, `${key}: AST1 stream intact (doc + 4 elements)`);
      const spanNode = nodes.find((n) => n.tag === 'SPAN');
      assert.deepEqual(spanNode.inline, [['color', 'blue', false], ['font-size', '11px', false]], `${key}: sibling inline declarations intact`);
      const divNode = nodes.find((n) => n.tag === 'DIV');
      assert.equal(divNode.inline.length, 2, `${key}: prototype-named declaration is retained, not dropped`);
      assert.equal(divNode.inline[1][0], 'color');
      assert.equal(divNode.inline[1][1], 'red');
    }
  }
  {
    const protoTree = doc([
      el('div', { style: '__proto__:abc;color:red' }),
      el('span', { style: siblingCss }),
      el('p', { style: 'constructor:xyz;opacity:0.5' }),
      el('section', { style: 'CONSTRUCTOR:1;color:#123456' }),
    ]);
    const protoBytes = encodeTreeV2(protoTree, options);
    assertMatchesPinnedBaselineVector(protoBytes, referenceEncodeTreeV2(protoTree, options), 'string:__proto__');
    const divInline = decodeAllNodesInline(protoBytes).find((n) => n.tag === 'DIV').inline;
    assert.deepEqual(divInline[0], ['[object Object]', 'abc', false], '__proto__ stringifies like baseline writeString');

    const ctorTree = doc([
      el('div', { style: 'constructor:abc;color:red' }),
      el('span', { style: siblingCss }),
      el('p', { style: 'constructor:xyz;opacity:0.5' }),
      el('section', { style: 'CONSTRUCTOR:1;color:#123456' }),
    ]);
    const ctorBytes = encodeTreeV2(ctorTree, options);
    assertMatchesPinnedBaselineVector(ctorBytes, referenceEncodeTreeV2(ctorTree, options), 'string:constructor');
    const ctorInline = decodeAllNodesInline(ctorBytes).find((n) => n.tag === 'DIV').inline;
    assert.deepEqual(ctorInline[0], ['function Object() { [native code] }', 'abc', false], 'constructor stringifies Object function like baseline writeString');
  }

  // b) Plain JSON.parse object styles.
  const plainCases = {
    'plain:json-constructor': JSON.parse('{"constructor":"blue","color":"red"}'),
    'plain:json-proto': JSON.parse('{"__proto__":"1","color":"red"}'),
    'plain:json-mixed': JSON.parse('{"__proto__":"abc","constructor":"12px","toString":"bold","valueOf":"1px","hasOwnProperty":"none","__defineGetter__":"block","color":"green"}'),
    'plain:json-value-obj': JSON.parse('{"constructor":{"value":"blue","important":true},"__proto__":{"value":"x","important":false}}'),
  };
  for (const [key, styleObj] of Object.entries(plainCases)) {
    const tree = doc([
      el('div', { style: styleObj }),
      el('span', { style: siblingCss }),
      el('article', { style: '__proto__:tail;padding:2px' }),
    ]);
    for (let round = 0; round < 3; round += 1) {
      const out = encodeTreeV2(tree, options);
      assertMatchesPinnedBaselineVector(out, referenceEncodeTreeV2(tree, options), key);
      const nodes = decodeAllNodesInline(out);
      assert.equal(nodes.length, 4, `${key}: AST1 stream intact`);
      assert.deepEqual(nodes.find((n) => n.tag === 'SPAN').inline, [['color', 'blue', false], ['font-size', '11px', false]], `${key}: sibling intact`);
    }
  }

  // c) Production VStyleDeclaration styles bound to the real unified core inline adapter.
  const vdoc = createVirtualDocument();
  const vdCases = [];
  for (const k of ['__proto__', 'constructor', 'toString', 'valueOf', 'hasOwnProperty', '__defineGetter__']) {
    const e = vdoc.createElement('div');
    e.style.cssText = `${k}: blue; color: red`;
    vdCases.push([`vstyle:cssText:${k}`, e]);
  }
  for (const k of ['__proto__', 'constructor']) {
    const e = vdoc.createElement('span');
    e.style.setProperty(k, 'green');
    vdCases.push([`vstyle:setProperty:${k}`, e]);
  }
  const eMixed = vdoc.createElement('div');
  eMixed.style.cssText = 'CONSTRUCTOR: 5px; __PROTO__: z; color: purple';
  vdCases.push(['vstyle:cssText:upper-mixed', eMixed]);

  for (const [key, ve] of vdCases) {
    const tree = doc([ve, el('div', { style: siblingCss }), el('span', { style: 'color:#abcdef' })]);
    for (let round = 0; round < 3; round += 1) {
      const out = encodeTreeV2(tree, options);
      assertMatchesPinnedBaselineVector(out, referenceEncodeTreeV2(tree, options), key);
      const nodes = decodeAllNodesInline(out);
      assert.equal(nodes.length, 4, `${key}: AST1 stream intact`);
      assert.equal(nodes[2].tag, 'DIV', `${key}: sibling node position preserved`);
      assert.deepEqual(nodes[2].inline, [['color', 'blue', false], ['font-size', '11px', false]], `${key}: sibling intact`);
    }
  }

  // Interleave prototype-alias inputs with normal encodes to prove the property name cache is not poisoned.
  const cleanRoot = doc([el('div', { style: 'color:purple;font-size:12px' })]);
  for (let i = 0; i < 10; i += 1) {
    encodeTreeV2(doc([el('div', { style: '__proto__:1;constructor:2;color:red' })]), options);
    const cleanBytes = assertOptMatchesUncachedBytes(cleanRoot, options, `clean after proto pollution attempt #${i}`);
    assert.deepEqual(decodeInlineByTag(cleanBytes, 'DIV')[0], [['color', 'purple', false], ['font-size', '12px', false]]);
  }
});


// ---------------------------------------------------------------------------
// M1081 KTENCODEOPT: fillSource7 / normalizeResolverViewport / encodeTreeV2
// differential parity against fixed-SHA baseline module + mutation negatives.
// ---------------------------------------------------------------------------

import fsM1081 from 'node:fs';
import osM1081 from 'node:os';
import pathM1081 from 'node:path';
import cpM1081 from 'node:child_process';
import { pathToFileURL as pathToFileURLM1081, fileURLToPath as fileURLToPathM1081 } from 'node:url';

const M1081_BASE_SHA = '80db9817b5d663985f221d42b4db43ae9aedc8d7';
const M1081_MODULE_REL = 'src/air-style/kernel-tree-encode.mjs';
const M1081_HERE = pathM1081.dirname(fileURLToPathM1081(import.meta.url));
const M1081_REPO_ROOT = pathM1081.resolve(M1081_HERE, '..', '..');

async function m1081LoadBaseline() {
  assert.match(M1081_BASE_SHA, /^[0-9a-f]{40}$/, 'fixed 40-hex BASE_SHA');
  const rawSource = cpM1081.execFileSync('git', ['show', `${M1081_BASE_SHA}:${M1081_MODULE_REL}`], {
    cwd: M1081_REPO_ROOT,
    maxBuffer: 32 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'],
  }).toString('utf8');
  const moduleDir = pathM1081.dirname(pathM1081.join(M1081_REPO_ROOT, M1081_MODULE_REL));
  const rewritten = rawSource.replace(
    /(from\s+')(\.\.?\/[^']+)(')/g,
    (full, pre, spec, post) => `${pre}${pathToFileURLM1081(pathM1081.resolve(moduleDir, spec)).href}${post}`,
  );
  const dir = fsM1081.mkdtempSync(pathM1081.join(osM1081.tmpdir(), 'm1081-kte-base-'));
  const file = pathM1081.join(dir, 'kernel-tree-encode-base.mjs');
  try {
    fsM1081.writeFileSync(file, rewritten, 'utf8');
    return await import(pathToFileURLM1081(file).href);
  } finally {
    fsM1081.rmSync(dir, { recursive: true, force: true });
  }
}

const m1081BaselineMod = await m1081LoadBaseline();
const m1081CurrentMod = await import('../../src/air-style/kernel-tree-encode.mjs');

function m1081Rng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function m1081Pick(rng, arr) {
  return arr[Math.floor(rng() * arr.length)];
}

function m1081AssertBytesExact(actual, expected, label) {
  assert.ok(actual instanceof Uint8Array, `${label}: Uint8Array`);
  assert.equal(actual.byteLength, expected.byteLength, `${label}: byteLength`);
  assert.deepStrictEqual(actual, expected, `${label}: deepStrictEqual bytes`);
  for (let i = 0; i < actual.length; i += 1) {
    if (actual[i] !== expected[i]) assert.fail(`${label}: byte ${i} differs: ${actual[i]} vs ${expected[i]}`);
  }
}

function m1081Words(bytes) {
  const padded = new Uint8Array(Math.ceil(bytes.length / 4) * 4);
  padded.set(bytes);
  const out = [];
  const dv = new DataView(padded.buffer);
  for (let o = 0; o < padded.length; o += 4) out.push(dv.getUint32(o, true));
  return out;
}

function m1081BuildTree(rng, maxDepth, maxNodes) {
  let budget = 0;
  const tags = ['div', 'span', 'a', 'button', 'input', 'section', '自定义-tag', 'svg'];
  const classes = ['a b c', 'item active', '多 类 名', 'x'.repeat(140), '', 'row col-3'];
  const texts = ['', 'hello', '中文🚀😀混合', 'line1\nline2\t"q"\'s', 'z'.repeat(300)];
  function makeNode(depth) {
    budget += 1;
    if (depth >= maxDepth || budget >= maxNodes || rng() < 0.28) {
      const kind = rng();
      if (kind < 0.7) return textNode(m1081Pick(rng, texts));
      if (kind < 0.85) return { tagName: '#COMMENT', nodeType: 8, textContent: m1081Pick(rng, texts), childNodes: [] };
      return { tagName: '#CDATA_SECTION_NODE', nodeType: 4, data: m1081Pick(rng, texts), childNodes: [] };
    }
    const attrs = rng() < 0.4
      ? new Map([['data-x', `${budget}`], ['title', m1081Pick(rng, ['t"<>', '中文', null, false, true])], ['hidden', true], ['obj', { skip: 1 }]])
      : {
        'data-idx': budget,
        'aria-label': m1081Pick(rng, ['label', '', null, false, true, 42]),
        title: m1081Pick(rng, ['t"q', 'a&b', undefined]),
        empty: '',
      };
    const node = {
      nodeType: 1,
      tagName: m1081Pick(rng, tags),
      id: rng() < 0.5 ? `id-${budget}` : undefined,
      className: m1081Pick(rng, classes),
      attributes: attrs,
      style: m1081Pick(rng, [
        'color: red; font-size: 12px !important; --custom: url(a;b:c)',
        { color: 'blue', marginTop: '4px ! important', wordWrap: 'break-word', '--x': '1' },
        { constructor: 'bold', '__proto__': 'x', display: 'flex' },
        '',
        {},
        null,
      ]),
      textContent: rng() < 0.2 ? m1081Pick(rng, texts) : '',
      disabled: rng() < 0.2,
      checked: rng() < 0.2,
      childNodes: [],
    };
    const kids = 1 + Math.floor(rng() * 4);
    for (let i = 0; i < kids && budget < maxNodes; i += 1) node.childNodes.push(makeNode(depth + 1));
    if (rng() < 0.3) node.__pseudoStates = m1081Pick(rng, [['hover'], ['focus', 'active'], 'hover', new Set(['focus-visible'])]);
    if (rng() < 0.2) node.__pseudoElements = m1081Pick(rng, [['::before'], [':after'], ['::part(label)']]);
    return node;
  }
  return { nodeType: 9, tagName: '#DOCUMENT', childNodes: [makeNode(0), makeNode(0)], attributes: {} };
}

function m1081DeepTree(depth) {
  let root = { nodeType: 1, tagName: 'div', className: 'deep', childNodes: [], attributes: { 'data-depth': depth } };
  let cur = root;
  for (let d = 1; d < depth; d += 1) {
    const next = { nodeType: 1, tagName: d % 2 ? 'span' : 'div', className: `lvl-${d}`, childNodes: [], attributes: {}, style: `color: rgb(${d}, 0, 1)` };
    cur.childNodes.push(next);
    cur = next;
  }
  cur.childNodes.push(textNode(`leaf-${depth}`));
  return root;
}

function m1081FlatTree(count) {
  const children = [];
  for (let i = 0; i < count; i += 1) {
    children.push(el(i % 3 === 0 ? 'li' : 'div', {
      className: `c1 c2 c3-${i % 11}`,
      attributes: { 'data-k': `${i}`, 'data-v': `v-${i % 37}` },
      style: i % 2 ? 'padding: 2px; border: 1px solid #000' : { fontSize: '13px' },
    }, [textNode(`row ${i}`)]));
  }
  return { nodeType: 1, tagName: 'ul', className: 'flat', childNodes: children, attributes: {} };
}

test('M1081 export surface, fn.length and pure ESM source match fixed-SHA baseline', () => {
  const curKeys = Object.keys(m1081CurrentMod).sort();
  const baseKeys = Object.keys(m1081BaselineMod).sort();
  assert.deepStrictEqual(curKeys, baseKeys, 'export names and count unchanged');
  for (const key of curKeys) {
    const c = m1081CurrentMod[key];
    const b = m1081BaselineMod[key];
    assert.equal(typeof c, typeof b, `${key} typeof`);
    if (typeof c === 'function') {
      assert.equal(c.length, b.length, `${key}.length unchanged`);
    } else {
      assert.equal(c, b, `${key} const value`);
    }
  }
  assert.equal(m1081CurrentMod.normalizeResolverViewport.length, 0);
  assert.equal(m1081CurrentMod.encodeTreeV2.length, 1);
  assert.equal(m1081CurrentMod.collectTreeEntries.length, 1);
  assert.equal(m1081CurrentMod.treeNodeCount.length, 1);
  const src = fsM1081.readFileSync(pathM1081.join(M1081_REPO_ROOT, M1081_MODULE_REL), 'utf8');
  assert.equal(src.includes('\r'), false, 'LF only');
  assert.equal(/from\s+['"]node:/.test(src), false, 'no node: imports');
  assert.equal(/import\s*\(\s*['"]node:/.test(src), false, 'no dynamic node: imports');
});

test('M1081 encodeTreeV2 bytes and words match fixed-SHA baseline across shapes, options and VirtualDocument', () => {
  const rng = m1081Rng(0x1081c0de);
  const optionSets = [
    {},
    { viewport: { width: 1280, height: 800 }, schemaRev: 1, defaultFontSize: 18, uaDefaults: false },
    { viewport: { width: 390, height: 844, safeAreaInsets: { top: 47 } }, schemaRev: 2, safeAreaInsets: { top: 47, right: 0, bottom: 34, left: 0 }, media: { pointer: 'coarse', hover: 'none', anyPointer: 'fine', anyHover: 'hover', prefersReducedMotion: 'reduce', aspectRatio: '16/9' } },
    { schemaRev: 3, safeAreaInsets: [10, 20, 30, 40], pseudoStates: ['hover', 'focus'], pseudoElements: ['::before', ':after'] },
    { pseudoElements: ['::marker', '::part(x)'], globalPseudoStates: new Set(['active', 'disabled']) },
    { nodePseudoStates: (node) => (node.tagName === 'button' ? ['hover'] : []), viewport: { width: -0, height: 0 }, defaultFontSize: 14.5 },
  ];
  const special = doc([
    el('DIV', { id: 'id"special', className: 'a  b\tc', attributes: { title: 'a"b<c>&d', 'data-unicode': '🚀\u0000\uFFFF', boolT: true, boolF: false, nil: null }, style: 'content: "a;b:c"; --Foo: 10px; width: calc(100% - 2px) !IMPORTANT' }, [
      textNode('text\0with\u0000null🎉'),
      { tagName: '#COMMENT', textContent: 'comment <>&', childNodes: [] },
    ]),
  ]);
  const trees = [
    doc([]),
    el('div'),
    textNode('single root text'),
    m1081FlatTree(300),
    m1081DeepTree(80),
    special,
  ];
  for (let i = 0; i < 24; i += 1) trees.push(m1081BuildTree(rng, 3 + (i % 4), 40 + i * 9));

  for (let t = 0; t < trees.length; t += 1) {
    for (let o = 0; o < optionSets.length; o += 1) {
      if ((t + o) % 2 !== 0 && t > 5) continue;
      const opts = optionSets[o];
      const expected = m1081BaselineMod.encodeTreeV2(trees[t], opts);
      const actual = m1081CurrentMod.encodeTreeV2(trees[t], opts);
      const label = `tree[${t}] opts[${o}]`;
      m1081AssertBytesExact(actual, expected, label);
      assert.deepStrictEqual(m1081Words(actual), m1081Words(expected), `${label}: uint32 words match`);
      assert.equal(m1081CurrentMod.treeNodeCount(trees[t], opts), m1081BaselineMod.treeNodeCount(trees[t], opts), `${label}: treeNodeCount`);
      const curColl = m1081CurrentMod.collectTreeEntries(trees[t], opts);
      const baseColl = m1081BaselineMod.collectTreeEntries(trees[t], opts);
      assert.deepStrictEqual(
        { entries: curColl.entries, pseudoEntries: curColl.pseudoEntries },
        { entries: baseColl.entries, pseudoEntries: baseColl.pseudoEntries },
        `${label}: collectTreeEntries deep parity`,
      );
    }
  }

  const vdoc = createVirtualDocument();
  const root = vdoc.createElement('div');
  root.className = 'root cls';
  root.setAttribute('data-id', '7');
  for (let i = 0; i < 25; i += 1) {
    const child = vdoc.createElement(i % 2 ? 'span' : 'p');
    child.textContent = `node ${i} 中文`;
    child.style.cssText = i % 3 === 0 ? 'color: red; font-weight: bold' : 'margin: 0; padding: 4px';
    root.appendChild(child);
  }
  for (const schemaRev of [0, 1, 2, 3]) {
    const opts = { viewport: { width: 1024, height: 768 }, schemaRev, media: { pointer: 'fine', aspectRatio: 4 / 3 } };
    m1081AssertBytesExact(
      m1081CurrentMod.encodeTreeV2(root, opts),
      m1081BaselineMod.encodeTreeV2(root, opts),
      `VirtualDocument schemaRev=${schemaRev}`,
    );
  }

  const badInputs = [
    [null, {}],
    ['bad', {}],
    [m1081FlatTree(3), { schemaRev: 5 }],
    [m1081FlatTree(3), { media: ['pointer'] }],
    [{ tagName: 'div', childNodes: [null] }, {}],
    [m1081FlatTree(3), { pseudoElements: [''] }],
    [m1081FlatTree(3), { safeAreaInsets: { top: NaN } }],
    [m1081FlatTree(3), { media: { pointer: 'invalid' } }],
  ];
  for (let i = 0; i < badInputs.length; i += 1) {
    const [r, o] = badInputs[i];
    let bErr = null;
    let cErr = null;
    try { m1081BaselineMod.encodeTreeV2(r, o); } catch (e) { bErr = e; }
    try { m1081CurrentMod.encodeTreeV2(r, o); } catch (e) { cErr = e; }
    assert.equal(Boolean(cErr), Boolean(bErr), `bad input ${i} throw parity`);
    if (bErr) {
      assert.equal(cErr.name, bErr.name, `bad input ${i} error name`);
      assert.equal(cErr.message, bErr.message, `bad input ${i} error message`);
    }
  }
});

test('M1081 normalizeResolverViewport matches fixed-SHA baseline on defaults, partial fields, boundary numbers and getter traces', () => {
  const boundaryNums = [0, -0, 1, -1, -42.5, NaN, Infinity, -Infinity, Number.MAX_SAFE_INTEGER, '1280', '-0', ' 640.5 ', '', 'abc', '0x20', null, undefined, true, false, 10n, Symbol('w')];
  const inputs = [
    undefined, null, 0, 'x', {}, { viewport: null }, { viewport: 0 }, { viewport: 'str' },
    { viewport: {} }, { viewport: { width: 1280, height: 720 } },
  ];
  for (const w of boundaryNums) {
    for (const h of [0, -0, NaN, Infinity, -10, '800']) {
      inputs.push({ viewport: { width: w, height: h, aspectRatio: w } });
    }
  }
  const mediaVals = [undefined, null, 'fine', 'coarse', 'none', ' FINE ', true, false, 'hover', 'reduce', 'no-preference', 0, -0, NaN, 1.5, '16/9', ' 4 / 3 ', '16/0', 'bogus', '', 'a/b/c'];
  for (let i = 0; i < 200; i += 1) {
    const vp = { width: mediaVals[i % mediaVals.length], height: mediaVals[(i * 3) % mediaVals.length] };
    if (i % 2 === 0) vp.pointer = mediaVals[(i * 7) % mediaVals.length];
    if (i % 3 === 0) vp.hover = mediaVals[(i * 5) % mediaVals.length];
    if (i % 5 === 0) vp.aspectRatio = mediaVals[(i * 11) % mediaVals.length];
    if (i % 7 === 0) vp['prefers-reduced-motion'] = mediaVals[(i * 13) % mediaVals.length];
    const input = { viewport: vp };
    if (i % 3 === 0) vp.env = { pointer: mediaVals[i % mediaVals.length], safeAreaInsets: { top: mediaVals[i % 8], left: '12' } };
    if (i % 4 === 0) vp.media = { hover: mediaVals[(i + 1) % mediaVals.length], aspectRatio: mediaVals[(i + 2) % mediaVals.length] };
    if (i % 6 === 0) input.env = { pointerCoarse: true, anyPointer: 'coarse' };
    if (i % 8 === 0) input.media = { anyHover: false, prefersReducedMotion: 'reduce' };
    inputs.push(input);
  }

  for (const pass of [0, 1]) {
    const baseRes = inputs.map((inp) => {
      try { return { value: m1081BaselineMod.normalizeResolverViewport(inp) }; }
      catch (e) { return { err: { name: e.name, message: e.message } }; }
    });
    const curRes = inputs.map((inp) => {
      try { return { value: m1081CurrentMod.normalizeResolverViewport(inp) }; }
      catch (e) { return { err: { name: e.name, message: e.message } }; }
    });
    for (let i = 0; i < inputs.length; i += 1) {
      if (baseRes[i].err || curRes[i].err) {
        assert.deepStrictEqual(curRes[i].err, baseRes[i].err, `pass ${pass} input ${i} error parity`);
        continue;
      }
      assert.deepStrictEqual(curRes[i].value, baseRes[i].value, `pass ${pass} input ${i} deepStrictEqual value`);
      assert.deepStrictEqual(Object.keys(curRes[i].value), Object.keys(baseRes[i].value), `input ${i} outer key order`);
      assert.deepStrictEqual(Object.keys(curRes[i].value.safeArea), Object.keys(baseRes[i].value.safeArea), `input ${i} safeArea keys`);
      assert.deepStrictEqual(Object.keys(curRes[i].value.media), Object.keys(baseRes[i].value.media), `input ${i} media keys`);
      assert.deepStrictEqual(Object.getOwnPropertyDescriptors(curRes[i].value), Object.getOwnPropertyDescriptors(baseRes[i].value), `input ${i} property descriptors`);
      assert.equal(Object.isFrozen(curRes[i].value), true, `input ${i} result frozen`);
    }
  }

  const defaultOut = m1081CurrentMod.normalizeResolverViewport();
  assert.strictEqual(m1081CurrentMod.normalizeResolverViewport({}), defaultOut);
  assert.strictEqual(m1081CurrentMod.normalizeResolverViewport({ viewport: null }), defaultOut);
  assert.deepStrictEqual(defaultOut, m1081BaselineMod.normalizeResolverViewport());

  const liveVp = { width: 1000, height: 500 };
  const sharedOpts = { viewport: liveVp };
  const first = m1081CurrentMod.normalizeResolverViewport(sharedOpts);
  liveVp.width = 1500;
  const second = m1081CurrentMod.normalizeResolverViewport(sharedOpts);
  assert.equal(second.width, 1500, 'live width re-read on mutation (no compiled.viewport baking)');
  assert.notStrictEqual(second, first);

  const runScript = (fn) => {
    const logs = [];
    const outputs = [];
    // Use a fresh log array via closure: rebuild with explicit log capture.
    const localInputs = [];
    const makeLogged = (tag, fields) => {
      const target = { width: 500, height: 250 };
      for (const [k, v] of Object.entries(fields)) {
        Object.defineProperty(target, k, {
          configurable: true,
          get() {
            logs.push(`${tag}.${k}`);
            if (v === 'THROW') throw new Error(`${tag}.${k}`);
            if (v && v.__nested) return v.obj;
            return v;
          },
        });
      }
      return target;
    };
    for (let i = 0; i < 20; i += 1) {
      const vp = makeLogged('vp', {
        pointer: i % 4 === 0 ? 'THROW' : 'coarse',
        pointerCoarse: undefined,
        hover: i % 5 === 0 ? 'THROW' : 'none',
        aspectRatio: i % 3 === 0 ? 1.5 : '4/3',
        prefersReducedMotion: i % 6 === 0 ? 'THROW' : undefined,
        'prefers-reduced-motion': i % 6 === 0 ? 'reduce' : undefined,
        env: { __nested: true, obj: { pointer: 'fine' } },
        media: { __nested: true, obj: { hover: 'hover' } },
      });
      const opts = { viewport: vp };
      if (i % 3 === 0) opts.env = makeLogged('env', { anyPointer: 'fine' });
      if (i % 4 === 0) opts.media = makeLogged('media', { aspectRatio: '16/9' });
      localInputs.push(opts);
      localInputs.push(opts);
    }
    for (const opts of localInputs) {
      const before = logs.length;
      let res;
      let err = null;
      try { res = fn(opts); } catch (e) { err = e.message; }
      outputs.push({ err, value: res || null, reads: logs.slice(before) });
    }
    return outputs;
  };
  assert.deepStrictEqual(runScript(m1081CurrentMod.normalizeResolverViewport), runScript(m1081BaselineMod.normalizeResolverViewport), 'getter read order/count and error parity across warm/miss');
});

test('M1081 mutation negatives: corrupted tree bytes or mutated viewport outputs are rejected by parity checks', () => {
  const rng = m1081Rng(0xbadc0ffe);
  const tree = m1081BuildTree(rng, 4, 120);
  const opts = { viewport: { width: 1280, height: 720 }, schemaRev: 3, safeAreaInsets: { top: 10, right: 5, bottom: 20, left: 5 }, media: { pointer: 'coarse', hover: 'hover' }, pseudoElements: ['::before'] };

  const expectedBytes = m1081BaselineMod.encodeTreeV2(tree, opts);
  const actualBytes = m1081CurrentMod.encodeTreeV2(tree, opts);
  m1081AssertBytesExact(actualBytes, expectedBytes, 'pre-mutation baseline equality');

  const corruptedBit = actualBytes.slice();
  corruptedBit[36] ^= 1;
  assert.notDeepStrictEqual(corruptedBit, expectedBytes, 'single-bit AST1 flag mutation changes bytes');
  assert.notDeepStrictEqual(m1081Words(corruptedBit), m1081Words(expectedBytes), 'flag mutation changes uint32 words');

  const corruptedByte = actualBytes.slice();
  corruptedByte[Math.min(corruptedByte.length - 1, 44)] ^= 0xff;
  assert.notDeepStrictEqual(corruptedByte, expectedBytes, 'payload byte mutation changes bytes');
  assert.throws(() => m1081AssertBytesExact(corruptedByte, expectedBytes, 'mutant'), /byteLength|deepStrictEqual|differ/);

  const truncated = actualBytes.slice(0, actualBytes.length - 4);
  assert.throws(() => m1081AssertBytesExact(truncated, expectedBytes, 'truncated'), /byteLength/);

  const vpInput = { viewport: { width: 1200, height: 600, pointer: 'fine', hover: 'hover', aspectRatio: '16/9' } };
  const expectedVp = m1081BaselineMod.normalizeResolverViewport(vpInput);
  const actualVp = m1081CurrentMod.normalizeResolverViewport(vpInput);
  assert.deepStrictEqual(actualVp, expectedVp);
  const mutantVp = { ...actualVp, width: actualVp.width + 1 };
  assert.notDeepStrictEqual(mutantVp, expectedVp, 'mutated width fails deepStrictEqual');
  const mutantKeyOrder = { height: actualVp.height, width: actualVp.width };
  assert.notDeepStrictEqual(Object.keys(mutantKeyOrder), Object.keys(actualVp).slice(0, 2), 'mutated key order differs');
  assert.throws(() => assert.deepStrictEqual({ ...actualVp, pointer: 'none' }, expectedVp), assert.AssertionError);
  assert.throws(() => assert.deepStrictEqual({ ...actualVp, media: { ...actualVp.media, aspectRatio: 1 } }, expectedVp), assert.AssertionError);
});
