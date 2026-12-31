/**
 * M432 VNODE-1b test helper: VQ1 snapshot encoder (mirrors the M427 survey
 * §2.3–2.5 rules and the `src/air-vnode/query.mjs` state derivations) plus a
 * Node harness for the selector-query surface carried by the unified core
 * (`crates/audit-core/dist-v5/audit_core.wasm`; the retired standalone
 * `dist-selector-query` style-kernel artifact is gone, ADR-033).
 *
 * Test-only helper (reads the wasm artifact via node:fs) and M432 reference
 * oracle. M451 production wiring lives in `src/air-vnode/vq1-encode.mjs` +
 * `src/air-vnode/query-core-adapter.mjs` + `src/air-vnode/query.mjs`; this
 * helper stays the independent reference encoder / wasm harness.
 */

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parseClassList, isAncestorFieldsetDisabled } from '../../src/air-vnode/helpers.mjs';
import { CORE_WASM_RELATIVE_PATH } from '../../src/air-kernel-core/core-loader.mjs';

export const QUERY_WASM_PATH = fileURLToPath(
  new URL(`../../${CORE_WASM_RELATIVE_PATH}`, import.meta.url),
);

export const VQ1_MAGIC = 'VQ1\0';
export const VQ1_VERSION = 1;
export const VQ1_HEADER_BYTES = 72;
export const VQ1_NODE_STRIDE = 80;
export const NO_INDEX = 0xffffffff;
export const MAX_NODES = 1_000_000;
export const MAX_BYTES = 64 * 1024 * 1024;

export const MODE_ALL = 0;
export const MODE_FIRST = 1;
export const MODE_MATCHES = 2;
export const MODE_CLOSEST = 3;

export const STATUS = Object.freeze({
  OK: 0,
  INVALID_SNAPSHOT: 1,
  INVALID_SNAPSHOT_GRAPH: 2,
  INVALID_PROGRAM: 3,
  INVALID_MODE: 4,
  INVALID_TARGET: 5,
  INVALID_SCOPE: 6,
  RESULT_OVERFLOW: 7,
  EMPTY_PROGRAM: 8,
  OUT_OF_BOUNDS: 11,
  MISALIGNED: 12,
});

export const PSEUDO_BITS = Object.freeze({
  hover: 1 << 0,
  active: 1 << 1,
  focus: 1 << 2,
  'focus-visible': 1 << 3,
  'focus-within': 1 << 4,
  visited: 1 << 5,
  target: 1 << 6,
  checked: 1 << 7,
  disabled: 1 << 8,
  required: 1 << 9,
  optional: 1 << 10,
  indeterminate: 1 << 11,
  default: 1 << 12,
  'read-only': 1 << 13,
  'read-write': 1 << 14,
  'placeholder-shown': 1 << 15,
  autofill: 1 << 16,
  'user-invalid': 1 << 17,
  'user-valid': 1 << 18,
  valid: 1 << 19,
  invalid: 1 << 20,
  'in-range': 1 << 21,
  'out-of-range': 1 << 22,
  link: 1 << 23,
  'any-link': 1 << 24,
  'local-link': 1 << 25,
  lang: 1 << 26,
  dir: 1 << 27,
});

export const STATE_BITS = Object.freeze({
  disableable: 1 << 0,
  effectiveDisabled: 1 << 1,
  checkedNatural: 1 << 2,
  requiredNatural: 1 << 3,
  optionalNatural: 1 << 4,
  writableNatural: 1 << 5,
  validNatural: 1 << 6,
  invalidNatural: 1 << 7,
  inRangeNatural: 1 << 8,
  outOfRangeNatural: 1 << 9,
  indeterminateNatural: 1 << 10,
  defaultNatural: 1 << 11,
  placeholderShownNatural: 1 << 12,
  linkNatural: 1 << 13,
  localLinkNatural: 1 << 14,
  hasNonEmptyTextChild: 1 << 15,
  isTemplate: 1 << 16,
  isSvg: 1 << 17,
});

export class Vq1EncodeError extends Error {
  constructor(message, code = 'ERR_VQ1_ENCODE') {
    super(message);
    this.name = 'Vq1EncodeError';
    this.code = code;
  }
}

// ---- shadow gates (mirrors query.mjs readAttr/hasAttr) ----
let ElementProtoGetAttribute = null;
let ElementProtoHasAttribute = null;
function attrProtoOf(el) {
  const proto = Object.getPrototypeOf(el);
  if (proto && ElementProtoGetAttribute === null) {
    try {
      const ga = proto.getAttribute;
      const ha = proto.hasAttribute;
      if (typeof ga === 'function' && typeof ha === 'function') {
        ElementProtoGetAttribute = ga;
        ElementProtoHasAttribute = ha;
      }
    } catch { /* exotic prototype: fast reads stay disabled */ }
  }
}
function readAttr(el, name) {
  const attrs = el && el._attrs;
  if (attrs && typeof attrs.get === 'function') {
    if (ElementProtoGetAttribute === null) attrProtoOf(el);
    if (el.getAttribute === ElementProtoGetAttribute) {
      const key = typeof el._attrKey === 'function' ? el._attrKey(name) : String(name);
      const v = attrs.get(key);
      return v === undefined ? null : v;
    }
  }
  if (typeof el.getAttribute === 'function') return el.getAttribute(name);
  return null;
}
function hasAttr(el, name) {
  const attrs = el && el._attrs;
  if (attrs && typeof attrs.has === 'function') {
    if (ElementProtoHasAttribute === null) attrProtoOf(el);
    if (el.hasAttribute === ElementProtoHasAttribute) {
      const key = typeof el._attrKey === 'function' ? el._attrKey(name) : String(name);
      return attrs.has(key);
    }
  }
  if (typeof el.hasAttribute === 'function') return el.hasAttribute(name);
  return readAttr(el, name) !== null;
}
function hasPseudo(el, name) {
  return !!(el && el._pseudo && typeof el._pseudo.has === 'function' && el._pseudo.has(name));
}

const DISABLEABLE_TAGS = new Set(['button', 'input', 'select', 'textarea', 'optgroup', 'option', 'fieldset', 'object']);
const READ_WRITE_EXCLUDED_INPUT_TYPES = new Set([
  'hidden', 'checkbox', 'radio', 'file', 'submit', 'image', 'reset', 'button',
]);
const INPUT_KEYWORDS = [
  'hidden', 'text', 'search', 'tel', 'url', 'email', 'password', 'date', 'month',
  'week', 'time', 'datetime-local', 'number', 'range', 'color', 'checkbox',
  'radio', 'file', 'submit', 'image', 'reset', 'button',
];

function tagLowerOf(el) {
  return el && typeof el._tagLower === 'string' ? el._tagLower : String((el && el.tagName) || '').toLowerCase();
}
function inputTypeOf(el) {
  const raw = el && el._attrs ? el._attrs.get('type') : undefined;
  const v = raw === undefined ? 'text' : String(raw).toLowerCase();
  return INPUT_KEYWORDS.includes(v) ? v : 'text';
}
function inputTypeRawForValidation(el) {
  return String((el && el._attrs && el._attrs.get('type')) || 'text').toLowerCase();
}
function contentEditableState(el) {
  if (!hasAttr(el, 'contenteditable')) return 'inherit';
  const v = String(readAttr(el, 'contenteditable') ?? '').toLowerCase();
  if (v === '' || v === 'true') return 'true';
  if (v === 'false') return 'false';
  return 'inherit';
}
function isContentEditableTrue(el) {
  let cur = el;
  while (cur && cur.nodeType === 1) {
    const st = contentEditableState(cur);
    if (st !== 'inherit') return st === 'true';
    cur = cur.parentNode;
  }
  return false;
}
function isDisabled(el) {
  if (hasPseudo(el, 'disabled')) return true;
  if (el && el.disabled === true) return true;
  if (hasAttr(el, 'disabled')) return true;
  if (isAncestorFieldsetDisabled(el)) return true;
  if (el && el._tagLower === 'option') {
    let cur = el.parentNode;
    while (cur && !(cur.nodeType === 1 && cur._tagLower === 'select')) {
      if (cur.nodeType === 1 && cur._tagLower === 'optgroup' && cur._attrs && cur._attrs.has('disabled')) return true;
      cur = cur.parentNode;
    }
  }
  return false;
}
function compareTreeOrderSafe(a, b) {
  const pa = []; let cur = a;
  while (cur) { pa.push(cur); cur = cur.parentNode; }
  const pb = []; cur = b;
  while (cur) { pb.push(cur); cur = cur.parentNode; }
  pa.reverse(); pb.reverse();
  const len = Math.min(pa.length, pb.length);
  for (let i = 0; i < len; i++) {
    if (pa[i] !== pb[i]) {
      const parent = pa[i - 1];
      const sibs = parent && parent.childNodes ? parent.childNodes : [];
      return sibs.indexOf(pa[i]) - sibs.indexOf(pb[i]);
    }
  }
  return pa.length - pb.length;
}
function isDefaultButton(el) {
  let form = el.parentNode;
  let root = el;
  while (root.parentNode) root = root.parentNode;
  while (form && !(form.nodeType === 1 && form._tagLower === 'form')) form = form.parentNode;
  let firstSubmit = null;
  const visit = (node) => {
    if (firstSubmit) return;
    if (node.nodeType === 1 && node !== el) {
      const t = node._tagLower;
      const isSubmit = (t === 'input' && inputTypeOf(node) === 'submit')
        || (t === 'button' && String((node._attrs && node._attrs.get('type')) || 'submit').toLowerCase() === 'submit');
      if (isSubmit) {
        let anc = node.parentNode;
        let nearestForm = null;
        while (anc) { if (anc.nodeType === 1 && anc._tagLower === 'form') { nearestForm = anc; break; } anc = anc.parentNode; }
        if (form ? nearestForm === form : nearestForm === null) { firstSubmit = node; return; }
      }
    }
    for (const c of node.childNodes || []) {
      if (firstSubmit) return;
      if (c.nodeType === 1 || c.nodeType === 11) visit(c);
    }
  };
  visit(root);
  if (firstSubmit) return compareTreeOrderSafe(el, firstSubmit) < 0;
  const selfT = el._tagLower;
  if (selfT === 'input') return inputTypeOf(el) === 'submit';
  if (selfT === 'button') return String((el._attrs && el._attrs.get('type')) || 'submit').toLowerCase() === 'submit';
  return false;
}
function isDefaultElement(el) {
  if (!el || el.nodeType !== 1) return false;
  const tag = el._tagLower;
  if (tag === 'input') {
    const it = inputTypeOf(el);
    if ((it === 'checkbox' || it === 'radio') && hasAttr(el, 'checked')) return true;
    if (it === 'submit') return isDefaultButton(el);
    return false;
  }
  if (tag === 'option') return hasAttr(el, 'selected');
  if (tag === 'button') return isDefaultButton(el);
  return false;
}

function firstStrongDirOf(el) {
  const txt = String(el.textContent ?? '');
  for (const ch of txt) {
    const cp = ch.codePointAt(0);
    if (cp >= 0x0590 && cp <= 0x08ff) return 2;
    if ((cp >= 0x41 && cp <= 0x5a) || (cp >= 0x61 && cp <= 0x7a)) return 1;
  }
  return 0;
}

function isGenuineElement(el) {
  return !!(
    el
    && el.nodeType === 1
    && el._attrs
    && typeof el._attrs.get === 'function'
    && typeof el._attrs.has === 'function'
    && Array.isArray(el._cls)
    && el._pseudo
    && typeof el._pseudo.has === 'function'
  );
}

function elementChildrenOf(node) {
  const out = [];
  const kids = node && node.childNodes;
  if (!kids) return out;
  for (const c of kids) if (c && c.nodeType === 1) out.push(c);
  return out;
}

function elementIndexOf(el) {
  if (!el.parentNode) return 0;
  const kids = el.parentNode.childNodes || [];
  let idx = 0;
  for (let i = 0; i < kids.length; i++) {
    const c = kids[i];
    if (c === el) return idx;
    if (c && c.nodeType === 1) idx++;
  }
  return -1;
}
function elementCountOf(el) {
  if (!el.parentNode) return 1;
  const kids = el.parentNode.childNodes || [];
  let n = 0;
  for (let i = 0; i < kids.length; i++) if (kids[i] && kids[i].nodeType === 1) n++;
  return n;
}

function computeFlagsB(el) {
  let fb = 0;
  const tag = tagLowerOf(el);
  if (DISABLEABLE_TAGS.has(tag)) fb |= STATE_BITS.disableable;
  if (isDisabled(el)) fb |= STATE_BITS.effectiveDisabled;
  if (el.checked === true || hasAttr(el, 'checked')) fb |= STATE_BITS.checkedNatural;
  if (hasAttr(el, 'required')) {
    const t = el._tagLower;
    if (t === 'textarea' || t === 'select') {
      fb |= STATE_BITS.requiredNatural;
    } else if (t === 'input') {
      const it = inputTypeRawForValidation(el);
      if (it !== 'hidden' && it !== 'submit' && it !== 'reset' && it !== 'button' && it !== 'image') {
        fb |= STATE_BITS.requiredNatural;
      }
    }
  }
  {
    const t = el._tagLower;
    let candidate = t === 'textarea' || t === 'select';
    if (t === 'input') {
      const it = inputTypeRawForValidation(el);
      candidate = it !== 'hidden' && it !== 'submit' && it !== 'reset' && it !== 'button' && it !== 'image';
    }
    if (candidate && !(hasPseudo(el, 'required') || hasAttr(el, 'required'))) {
      fb |= STATE_BITS.optionalNatural;
    }
  }
  {
    let writable = false;
    const t = el._tagLower;
    if (t === 'textarea') {
      writable = !hasAttr(el, 'readonly') && !isDisabled(el);
    } else if (t === 'input') {
      const it = inputTypeOf(el);
      writable = !READ_WRITE_EXCLUDED_INPUT_TYPES.has(it) && !hasAttr(el, 'readonly') && !isDisabled(el);
    } else if (isContentEditableTrue(el)) {
      writable = true;
    }
    if (writable) fb |= STATE_BITS.writableNatural;
  }
  if (typeof el.willValidate === 'boolean' && el.validity) {
    if (el.willValidate === true) {
      if (el.validity.valid === true) fb |= STATE_BITS.validNatural;
      else fb |= STATE_BITS.invalidNatural;
    }
  }
  if (el._tagLower === 'input') {
    const it = inputTypeOf(el);
    if (it === 'number' || it === 'range') {
      const v = el.value;
      if (!(v === '' || v === undefined || v === null)) {
        const num = Number(v);
        if (Number.isFinite(num)) {
          const minRaw = readAttr(el, 'min');
          const maxRaw = readAttr(el, 'max');
          const minN = minRaw != null && String(minRaw).trim() !== '' ? Number(minRaw) : NaN;
          const maxN = maxRaw != null && String(maxRaw).trim() !== '' ? Number(maxRaw) : NaN;
          const hasMin = Number.isFinite(minN);
          const hasMax = Number.isFinite(maxN);
          if (hasMin || hasMax) {
            const under = hasMin && num < minN;
            const over = hasMax && num > maxN;
            if (under || over) fb |= STATE_BITS.outOfRangeNatural;
            else fb |= STATE_BITS.inRangeNatural;
          }
        }
      }
    }
    if ((it === 'checkbox' || it === 'radio') && el.indeterminate === true) {
      fb |= STATE_BITS.indeterminateNatural;
    }
  }
  if (isDefaultElement(el)) fb |= STATE_BITS.defaultNatural;
  if (el._tagLower === 'input' || el._tagLower === 'textarea') {
    if (hasAttr(el, 'placeholder')) {
      const v = el.value;
      if (v === '' || v === undefined || v === null) fb |= STATE_BITS.placeholderShownNatural;
    }
  }
  {
    let linkNatural = false;
    if (el.nodeType === 1 && hasAttr(el, 'href')) {
      const ht = el._tagLower;
      if (ht === 'a' || ht === 'area' || ht === 'link') linkNatural = true;
    }
    if (linkNatural) {
      fb |= STATE_BITS.linkNatural;
      const href = String(readAttr(el, 'href') ?? '').trim();
      let local = true;
      if (href.startsWith('#')) local = true;
      else if (/^[a-z][a-z0-9+.-]*:/i.test(href) || href.startsWith('//')) local = false;
      if (local) fb |= STATE_BITS.localLinkNatural;
    }
  }
  for (const c of el.childNodes || []) {
    if (c && c.nodeType === 3 && String(c.data ?? '').length > 0) {
      fb |= STATE_BITS.hasNonEmptyTextChild;
      break;
    }
  }
  if (el._tagLower === 'template') fb |= STATE_BITS.isTemplate;
  if (el._svgNamespace === true) fb |= STATE_BITS.isSvg;
  return fb >>> 0;
}

function computeFlagsA(el) {
  let fa = 0;
  for (const [name, bit] of Object.entries(PSEUDO_BITS)) {
    if (hasPseudo(el, name)) fa |= bit;
  }
  return fa >>> 0;
}

/**
 * Encode a VQ1 snapshot for `root`.
 * @param {object} root VElement | VFragment | VirtualDocument
 * @param {{includeRoot?: boolean, maxNodes?: number, maxBytes?: number}} [options]
 * @returns {{supported:false}|{supported:true,bytes:Uint8Array,nodes:object[],indexByNode:Map<object,number>}}
 */
export function encodeVq1Snapshot(root, options = {}) {
  const includeRoot = options.includeRoot !== false;
  const maxNodes = options.maxNodes ?? MAX_NODES;
  const maxBytes = options.maxBytes ?? MAX_BYTES;
  if (!root) return { supported: false };

  // Determine topmost node set.
  let topNodes;
  if (root.nodeType === 1) {
    if (!isGenuineElement(root)) return { supported: false };
    let top = root;
    while (top.parentNode && top.parentNode.nodeType === 1) top = top.parentNode;
    topNodes = [top];
  } else if (root.nodeType === 9 || root.nodeType === 11) {
    topNodes = elementChildrenOf(root);
  } else {
    return { supported: false };
  }

  // Pre-order flatten including template children.
  const nodes = [];
  const indexByNode = new Map();
  const visit = (el) => {
    if (!isGenuineElement(el)) return false;
    const idx = nodes.length;
    if (idx >= maxNodes) throw new Vq1EncodeError(`VQ1 node limit exceeded (${maxNodes})`, 'ERR_VQ1_LIMIT');
    nodes.push(el);
    indexByNode.set(el, idx);
    for (const c of elementChildrenOf(el)) {
      if (!visit(c)) return false;
    }
    return true;
  };
  for (const t of topNodes) {
    if (!visit(t)) return { supported: false };
  }

  const nodeCount = nodes.length;
  const rootIndex = root.nodeType === 1 ? indexByNode.get(root) : NO_INDEX;
  const doc = root.nodeType === 9 ? root : root.ownerDocument;
  const docEl = doc && doc.documentElement ? doc.documentElement : null;
  const docElIndex = docEl && indexByNode.has(docEl) ? indexByNode.get(docEl) : NO_INDEX;
  const active = doc && doc.activeElement ? doc.activeElement : null;
  const activeIndex = active && indexByNode.has(active) ? indexByNode.get(active) : NO_INDEX;
  let walkRoots;
  if (includeRoot && root.nodeType === 1) {
    walkRoots = [rootIndex];
  } else {
    walkRoots = elementChildrenOf(root).map((c) => indexByNode.get(c)).filter((v) => v !== undefined);
  }

  // Strings/tables (byte offsets relative to strings area).
  const stringUnits = [];
  const pushString = (s) => {
    const units = [];
    const str = String(s);
    for (let i = 0; i < str.length; i++) units.push(str.charCodeAt(i));
    const off = stringUnits.length * 2;
    for (const u of units) stringUnits.push(u);
    return { off, len: units.length };
  };
  const classRefs = [];
  const attrRefs = [];
  const rows = [];
  for (let i = 0; i < nodeCount; i++) {
    const el = nodes[i];
    const tag = String(el.tagName || '').toUpperCase();
    const tagRef = tag.length ? pushString(tag) : { off: NO_INDEX, len: 0 };
    const idVal = readAttr(el, 'id');
    const idRef = typeof idVal === 'string' ? pushString(idVal) : { off: NO_INDEX, len: 0 };
    let classRefIndex = NO_INDEX;
    const classTokens = Array.isArray(el._cls)
      ? el._cls.map(String)
      : parseClassList(readAttr(el, 'class') ?? '');
    if (classTokens.length) {
      classRefIndex = classRefs.length;
      for (const c of classTokens) {
        const r = pushString(c);
        classRefs.push({ off: r.off, len: r.len });
      }
    }
    let attrRefIndex = NO_INDEX;
    const attrs = [];
    if (el._attrs && typeof el._attrs.entries === 'function') {
      for (const [k] of el._attrs.entries()) {
        const key = String(k);
        const effective = readAttr(el, key);
        if (effective === null || effective === undefined) continue;
        attrs.push([key, String(effective)]);
      }
    }
    if (attrs.length) {
      attrRefIndex = attrRefs.length;
      for (const [k, v] of attrs) {
        const kn = pushString(k);
        const vv = pushString(v);
        attrRefs.push({ nameOff: kn.off, nameLen: kn.len, valOff: vv.off, valLen: vv.len });
      }
    }
    const kids = elementChildrenOf(el);
    const firstChild = kids.length ? indexByNode.get(kids[0]) : NO_INDEX;
    const lastChild = kids.length ? indexByNode.get(kids[kids.length - 1]) : NO_INDEX;
    const parentNode = el.parentNode;
    const parentIndex = parentNode && parentNode.nodeType === 1 && indexByNode.has(parentNode)
      ? indexByNode.get(parentNode)
      : NO_INDEX;
    let nextSibling = NO_INDEX;
    let prevSibling = NO_INDEX;
    if (parentNode && parentNode.childNodes) {
      const sibs = elementChildrenOf(parentNode);
      const pos = sibs.indexOf(el);
      if (pos >= 0) {
        if (pos + 1 < sibs.length) nextSibling = indexByNode.get(sibs[pos + 1]);
        if (pos - 1 >= 0) prevSibling = indexByNode.get(sibs[pos - 1]);
      }
    }
    rows.push({
      parentIndex,
      firstChild,
      lastChild,
      nextSibling,
      prevSibling,
      childCount: kids.length,
      elementIndex: elementIndexOf(el),
      siblingCount: elementCountOf(el),
      tagRef,
      idRef,
      classRefIndex,
      classCount: classTokens.length,
      attrRefIndex,
      attrCount: attrs.length,
      flagsA: computeFlagsA(el),
      flagsB: computeFlagsB(el),
      firstStrongDir: firstStrongDirOf(el),
      isTemplate: el._tagLower === 'template' ? 1 : 0,
    });
  }

  const nodesOff = VQ1_HEADER_BYTES;
  const walkRootsOff = nodesOff + nodeCount * VQ1_NODE_STRIDE;
  const classOff = walkRootsOff + walkRoots.length * 4;
  const attrOff = classOff + classRefs.length * 8;
  const stringsOff = attrOff + attrRefs.length * 16;
  const stringsLen = stringUnits.length * 2;
  const totalBytes = (stringsOff + stringsLen + 3) & ~3;
  if (totalBytes > maxBytes) {
    throw new Vq1EncodeError(`VQ1 byte limit exceeded (${maxBytes})`, 'ERR_VQ1_LIMIT');
  }
  const bytes = new Uint8Array(totalBytes);
  const view = new DataView(bytes.buffer);
  for (let i = 0; i < 4; i++) bytes[i] = VQ1_MAGIC.charCodeAt(i);
  const flags = (docElIndex !== NO_INDEX ? 1 : 0) | (activeIndex !== NO_INDEX ? 2 : 0);
  view.setUint32(4, VQ1_VERSION, true);
  view.setUint32(8, flags, true);
  view.setUint32(12, nodeCount, true);
  view.setUint32(16, rootIndex >>> 0, true);
  view.setUint32(20, docElIndex >>> 0, true);
  view.setUint32(24, activeIndex >>> 0, true);
  view.setUint32(28, walkRootsOff, true);
  view.setUint32(32, walkRoots.length, true);
  view.setUint32(36, nodesOff, true);
  view.setUint32(40, stringsOff, true);
  view.setUint32(44, stringsLen, true);
  view.setUint32(48, classOff, true);
  view.setUint32(52, classRefs.length, true);
  view.setUint32(56, attrOff, true);
  view.setUint32(60, attrRefs.length, true);
  view.setUint32(64, totalBytes, true);
  view.setUint32(68, 0, true);
  for (let i = 0; i < nodeCount; i++) {
    const r = rows[i];
    const base = nodesOff + i * VQ1_NODE_STRIDE;
    view.setUint32(base, r.parentIndex >>> 0, true);
    view.setUint32(base + 4, r.firstChild >>> 0, true);
    view.setUint32(base + 8, r.lastChild >>> 0, true);
    view.setUint32(base + 12, r.nextSibling >>> 0, true);
    view.setUint32(base + 16, r.prevSibling >>> 0, true);
    view.setUint32(base + 20, r.childCount >>> 0, true);
    view.setUint32(base + 24, r.elementIndex >>> 0, true);
    view.setUint32(base + 28, r.siblingCount >>> 0, true);
    view.setUint32(base + 32, r.tagRef.off >>> 0, true);
    view.setUint32(base + 36, r.tagRef.len >>> 0, true);
    view.setUint32(base + 40, r.idRef.off >>> 0, true);
    view.setUint32(base + 44, r.idRef.len >>> 0, true);
    view.setUint32(base + 48, r.classRefIndex >>> 0, true);
    view.setUint32(base + 52, r.classCount >>> 0, true);
    view.setUint32(base + 56, r.attrRefIndex >>> 0, true);
    view.setUint32(base + 60, r.attrCount >>> 0, true);
    view.setUint32(base + 64, r.flagsA >>> 0, true);
    view.setUint32(base + 68, r.flagsB >>> 0, true);
    bytes[base + 72] = r.firstStrongDir;
    bytes[base + 73] = r.isTemplate;
  }
  for (let i = 0; i < walkRoots.length; i++) {
    view.setUint32(walkRootsOff + i * 4, walkRoots[i] >>> 0, true);
  }
  for (let i = 0; i < classRefs.length; i++) {
    const base = classOff + i * 8;
    view.setUint32(base, classRefs[i].off >>> 0, true);
    view.setUint32(base + 4, classRefs[i].len >>> 0, true);
  }
  for (let i = 0; i < attrRefs.length; i++) {
    const base = attrOff + i * 16;
    view.setUint32(base, attrRefs[i].nameOff >>> 0, true);
    view.setUint32(base + 4, attrRefs[i].nameLen >>> 0, true);
    view.setUint32(base + 8, attrRefs[i].valOff >>> 0, true);
    view.setUint32(base + 12, attrRefs[i].valLen >>> 0, true);
  }
  for (let i = 0; i < stringUnits.length; i++) {
    view.setUint16(stringsOff + i * 2, stringUnits[i], true);
  }
  return { supported: true, bytes, nodes, indexByNode, rootIndex, walkRoots };
}

/** Decode a VQ1 snapshot back into a plain object (for flag-parity asserts). */
export function decodeVq1Snapshot(bytes) {
  const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  const view = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  let magic = '';
  for (let i = 0; i < 4; i++) magic += String.fromCharCode(u8[i]);
  const header = {
    magic,
    version: view.getUint32(4, true),
    flags: view.getUint32(8, true),
    nodeCount: view.getUint32(12, true),
    rootIndex: view.getUint32(16, true),
    documentElementIndex: view.getUint32(20, true),
    activeElementIndex: view.getUint32(24, true),
    walkRootsOffset: view.getUint32(28, true),
    walkRootsCount: view.getUint32(32, true),
    nodesOffset: view.getUint32(36, true),
    stringsOffset: view.getUint32(40, true),
    stringsLen: view.getUint32(44, true),
    classRefsOffset: view.getUint32(48, true),
    classRefsCount: view.getUint32(52, true),
    attrRefsOffset: view.getUint32(56, true),
    attrRefsCount: view.getUint32(60, true),
    totalBytes: view.getUint32(64, true),
    reserved: view.getUint32(68, true),
  };
  const str = (off, len) => {
    if (off === NO_INDEX) return null;
    let out = '';
    const start = off / 2;
    for (let i = 0; i < len; i++) out += String.fromCharCode(view.getUint16(header.stringsOffset + (start + i) * 2, true));
    return out;
  };
  const walkRoots = [];
  for (let i = 0; i < header.walkRootsCount; i++) {
    walkRoots.push(view.getUint32(header.walkRootsOffset + i * 4, true));
  }
  const nodes = [];
  for (let i = 0; i < header.nodeCount; i++) {
    const b = header.nodesOffset + i * VQ1_NODE_STRIDE;
    const classRefIndex = view.getUint32(b + 48, true);
    const classCount = view.getUint32(b + 52, true);
    const classes = [];
    for (let k = 0; k < classCount; k++) {
      const r = header.classRefsOffset + (classRefIndex + k) * 8;
      classes.push(str(view.getUint32(r, true), view.getUint32(r + 4, true)));
    }
    const attrRefIndex = view.getUint32(b + 56, true);
    const attrCount = view.getUint32(b + 60, true);
    const attrs = [];
    for (let k = 0; k < attrCount; k++) {
      const r = header.attrRefsOffset + (attrRefIndex + k) * 16;
      attrs.push([str(view.getUint32(r, true), view.getUint32(r + 4, true)), str(view.getUint32(r + 8, true), view.getUint32(r + 12, true))]);
    }
    nodes.push({
      parentIndex: view.getUint32(b, true),
      firstChild: view.getUint32(b + 4, true),
      lastChild: view.getUint32(b + 8, true),
      nextSibling: view.getUint32(b + 12, true),
      prevSibling: view.getUint32(b + 16, true),
      childCount: view.getUint32(b + 20, true),
      elementIndex: view.getUint32(b + 24, true),
      siblingCount: view.getUint32(b + 28, true),
      tag: str(view.getUint32(b + 32, true), view.getUint32(b + 36, true)),
      id: str(view.getUint32(b + 40, true), view.getUint32(b + 44, true)),
      classes,
      attrs,
      flagsA: view.getUint32(b + 64, true),
      flagsB: view.getUint32(b + 68, true),
      firstStrongDir: u8[b + 72],
      isTemplate: u8[b + 73],
    });
  }
  return { header, walkRoots, nodes };
}

// ---- wasm harness ----

let cachedExports = null;

export function loadQueryWasmBytes() {
  return new Uint8Array(readFileSync(QUERY_WASM_PATH));
}

export async function instantiateQueryKernel() {
  if (cachedExports) return cachedExports;
  const { instance } = await WebAssembly.instantiate(loadQueryWasmBytes(), {});
  cachedExports = instance.exports;
  return cachedExports;
}

const encoder = new TextEncoder();

/** Parse a query-dialect selector through `air_style_selector_parse`. */
export function parseQueryProgram(exports, selector) {
  const input = encoder.encode(String(selector));
  const ptr = exports.air_style_input_ensure(input.length) >>> 0;
  if (input.length > 0) {
    if (ptr === 0) throw new Error('air_style_input_ensure returned 0');
    new Uint8Array(exports.memory.buffer, ptr, input.length).set(input);
  }
  const status = exports.air_style_selector_parse(ptr, input.length, 1) >>> 0;
  if (status !== 0) {
    return { ok: false, status, errorCode: exports.air_style_selector_error_code() >>> 0 };
  }
  return {
    ok: true,
    status: 0,
    ptr: exports.air_style_selector_program_ptr() >>> 0,
    len: exports.air_style_selector_program_len() >>> 0,
  };
}

/** Stage program bytes via `air_style_selector_query_program_ensure`. */
export function stageQueryProgram(exports, programBytes) {
  const ptr = exports.air_style_selector_query_program_ensure(programBytes.length) >>> 0;
  if (ptr === 0) return { ok: false, ptr: 0 };
  new Uint8Array(exports.memory.buffer, ptr, programBytes.length).set(programBytes);
  return { ok: true, ptr, len: programBytes.length };
}

/** Stage snapshot bytes in the arena Style slot and call `air_style_selector_query`. */
export function runQueryRaw(exports, snapshotBytes, program, mode, targetIndex, scopeIndex) {
  const snapPtr = exports.air_style_input_ensure(snapshotBytes.length) >>> 0;
  if (snapshotBytes.length > 0) {
    if (snapPtr === 0) throw new Error('air_style_input_ensure returned 0');
    new Uint8Array(exports.memory.buffer, snapPtr, snapshotBytes.length).set(snapshotBytes);
  }
  const status = exports.air_style_selector_query(
    snapPtr,
    snapshotBytes.length,
    program.ptr >>> 0,
    program.len >>> 0,
    mode >>> 0,
    targetIndex >>> 0,
    scopeIndex >>> 0,
  ) >>> 0;
  const count = exports.air_style_selector_query_result_count() >>> 0;
  const resPtr = exports.air_style_selector_query_result_ptr() >>> 0;
  const results = [];
  if (count > 0 && resPtr !== 0) {
    const view = new DataView(exports.memory.buffer, resPtr, count * 4);
    for (let i = 0; i < count; i++) results.push(view.getUint32(i * 4, true));
  }
  return { status, results };
}

function indexToNodes(enc, indices) {
  return indices.map((i) => enc.nodes[i]);
}

/** Kernel querySelectorAll / querySelector / matches / closest using encoded snapshots. */
export function kernelQueryAll(exports, root, includeRoot, selector) {
  const enc = encodeVq1Snapshot(root, { includeRoot });
  if (!enc.supported) return { supported: false };
  const program = parseQueryProgram(exports, selector);
  if (!program.ok) return { supported: true, ok: false, programStatus: program.status };
  const scope = root.nodeType === 1 ? enc.rootIndex : NO_INDEX;
  const { status, results } = runQueryRaw(exports, enc.bytes, program, MODE_ALL, 0, scope);
  if (status !== 0) return { supported: true, ok: false, queryStatus: status };
  return { supported: true, ok: true, nodes: indexToNodes(enc, results) };
}

export function kernelQueryOne(exports, root, includeRoot, selector) {
  const enc = encodeVq1Snapshot(root, { includeRoot });
  if (!enc.supported) return { supported: false };
  const program = parseQueryProgram(exports, selector);
  if (!program.ok) return { supported: true, ok: false, programStatus: program.status };
  const scope = root.nodeType === 1 ? enc.rootIndex : NO_INDEX;
  const { status, results } = runQueryRaw(exports, enc.bytes, program, MODE_FIRST, 0, scope);
  if (status !== 0) return { supported: true, ok: false, queryStatus: status };
  return { supported: true, ok: true, node: results.length ? enc.nodes[results[0]] : null };
}

export function kernelMatches(exports, el, selector) {
  const enc = encodeVq1Snapshot(el, { includeRoot: true });
  if (!enc.supported) return { supported: false };
  const program = parseQueryProgram(exports, selector);
  if (!program.ok) return { supported: true, ok: false, programStatus: program.status };
  const idx = enc.indexByNode.get(el);
  const { status, results } = runQueryRaw(exports, enc.bytes, program, MODE_MATCHES, idx, idx);
  if (status !== 0) return { supported: true, ok: false, queryStatus: status };
  return { supported: true, ok: true, matched: results.length === 1 && results[0] === idx };
}

export function kernelClosest(exports, el, selector) {
  const enc = encodeVq1Snapshot(el, { includeRoot: true });
  if (!enc.supported) return { supported: false };
  const program = parseQueryProgram(exports, selector);
  if (!program.ok) return { supported: true, ok: false, programStatus: program.status };
  const idx = enc.indexByNode.get(el);
  const { status, results } = runQueryRaw(exports, enc.bytes, program, MODE_CLOSEST, idx, idx);
  if (status !== 0) return { supported: true, ok: false, queryStatus: status };
  return { supported: true, ok: true, node: results.length ? enc.nodes[results[0]] : null };
}
