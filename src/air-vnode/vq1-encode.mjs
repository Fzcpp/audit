/**
 * M451 VNODE-1b VQ1 snapshot encoder (pure JS object-layer extraction).
 *
 * Builds the deterministic little-endian `VQ1` byte snapshot consumed by the
 * Rust selector query kernel (`air_style_selector_query`, M432,
 * `crates/audit-style-kernel/src/selector_query.rs`). The encoder owns all
 * semantic state extraction: form validity, disabled chains, default-button
 * tree order, contenteditable, link classification and first-strong
 * direction are computed here via `query-state.mjs` (the same helpers the JS
 * matcher oracle uses) and carried as `flagsA` (injected `_pseudo` mask) /
 * `flagsB` (derived effective state). The kernel only evaluates predicates
 * over those bits and the element graph.
 *
 * Layout (matches the Rust decoder; see selector_query.rs header):
 *   header 72 bytes, node row stride 80 bytes, classRefs 8 bytes,
 *   attrRefs 16 bytes, strings UTF-16LE, walkRoots u32[].
 *
 * Foreign element shapes (missing VElement fields) return
 * `{ supported: false }` so callers keep the JS oracle; capacity limits throw
 * `Vq1EncodeError` and callers fall back to the JS oracle as well.
 */
import { parseClassList } from './helpers.mjs';
import {
  readAttr,
  computeQueryFlagsA,
  computeQueryFlagsB,
  firstStrongDirOf,
  isGenuineVElement,
  elementIndexOf,
  elementCountOf,
  VQ1_PSEUDO_BITS,
  VQ1_STATE_BITS,
} from './query-state.mjs';

export const VQ1_MAGIC = 'VQ1\0';
export const VQ1_VERSION = 1;
export const VQ1_HEADER_BYTES = 72;
export const VQ1_NODE_STRIDE = 80;
export const VQ1_CLASS_REF_STRIDE = 8;
export const VQ1_ATTR_REF_STRIDE = 16;
export const VQ1_NO_INDEX = 0xffffffff;
export const VQ1_MAX_NODES = 1_000_000;
export const VQ1_MAX_BYTES = 64 * 1024 * 1024;

export { VQ1_PSEUDO_BITS, VQ1_STATE_BITS };

export class Vq1EncodeError extends Error {
  constructor(message, code = 'ERR_VQ1_ENCODE') {
    super(message);
    this.name = 'Vq1EncodeError';
    this.code = code;
  }
}

function elementChildrenOf(node) {
  const out = [];
  const kids = node && node.childNodes;
  if (!kids) return out;
  for (let i = 0; i < kids.length; i++) {
    const c = kids[i];
    if (c && c.nodeType === 1) out.push(c);
  }
  return out;
}

/**
 * Encode a VQ1 snapshot for `root`.
 * @param {object} root VElement | VFragment | VirtualDocument
 * @param {{includeRoot?: boolean, maxNodes?: number, maxBytes?: number}} [options]
 * @returns {{supported:false}|{supported:true,bytes:Uint8Array,nodes:object[],indexByNode:Map<object,number>,rootIndex:number,documentElementIndex:number,activeElementIndex:number,walkRoots:number[]}}
 */
export function encodeVq1Snapshot(root, options = {}) {
  const includeRoot = options.includeRoot !== false;
  const maxNodes = options.maxNodes ?? VQ1_MAX_NODES;
  const maxBytes = options.maxBytes ?? VQ1_MAX_BYTES;
  if (!root || typeof root !== 'object') return { supported: false };

  // Determine the topmost element node set: element roots encode the whole
  // element tree from the topmost element ancestor (combinators and :has
  // look above the query root); document/fragment roots encode their element
  // children.
  let topNodes;
  if (root.nodeType === 1) {
    if (!isGenuineVElement(root)) return { supported: false };
    let top = root;
    while (top.parentNode && top.parentNode.nodeType === 1) top = top.parentNode;
    topNodes = [top];
  } else if (root.nodeType === 9 || root.nodeType === 11) {
    topNodes = elementChildrenOf(root);
  } else {
    return { supported: false };
  }

  // Pre-order flatten including template children (template.childNodes is the
  // content view; :has reaches template children while the walk skips them).
  const nodes = [];
  const indexByNode = new Map();
  const visit = (el) => {
    if (!isGenuineVElement(el)) return false;
    const idx = nodes.length;
    if (idx >= maxNodes) {
      throw new Vq1EncodeError(`VQ1 node limit exceeded (${maxNodes})`, 'ERR_VQ1_LIMIT');
    }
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
  const rootIndex = root.nodeType === 1 ? indexByNode.get(root) : VQ1_NO_INDEX;
  const doc = root.nodeType === 9 ? root : root.ownerDocument;
  const docEl = doc && doc.documentElement ? doc.documentElement : null;
  const docElIndex = docEl && indexByNode.has(docEl) ? indexByNode.get(docEl) : VQ1_NO_INDEX;
  const active = doc && doc.activeElement ? doc.activeElement : null;
  const activeIndex = active && indexByNode.has(active) ? indexByNode.get(active) : VQ1_NO_INDEX;
  let walkRoots;
  if (includeRoot && root.nodeType === 1) {
    walkRoots = [rootIndex];
  } else {
    walkRoots = elementChildrenOf(root)
      .map((c) => indexByNode.get(c))
      .filter((v) => v !== undefined);
  }

  // String area / class + attr ref tables (string offsets are byte offsets
  // relative to the strings area, always 2-byte aligned).
  const stringUnits = [];
  const pushString = (s) => {
    const str = String(s);
    const off = stringUnits.length * 2;
    const len = str.length;
    for (let i = 0; i < len; i++) stringUnits.push(str.charCodeAt(i));
    return { off, len };
  };
  const classRefs = [];
  const attrRefs = [];
  const rows = [];
  for (let i = 0; i < nodeCount; i++) {
    const el = nodes[i];
    const tag = String(el.tagName || '').toUpperCase();
    const tagRef = tag.length ? pushString(tag) : { off: VQ1_NO_INDEX, len: 0 };
    const idVal = readAttr(el, 'id');
    const idRef = typeof idVal === 'string' ? pushString(idVal) : { off: VQ1_NO_INDEX, len: 0 };
    let classRefIndex = VQ1_NO_INDEX;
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
    let attrRefIndex = VQ1_NO_INDEX;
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
    const firstChild = kids.length ? indexByNode.get(kids[0]) : VQ1_NO_INDEX;
    const lastChild = kids.length ? indexByNode.get(kids[kids.length - 1]) : VQ1_NO_INDEX;
    const parentNode = el.parentNode;
    const parentIndex = parentNode && parentNode.nodeType === 1 && indexByNode.has(parentNode)
      ? indexByNode.get(parentNode)
      : VQ1_NO_INDEX;
    let nextSibling = VQ1_NO_INDEX;
    let prevSibling = VQ1_NO_INDEX;
    if (parentNode && parentNode.childNodes) {
      const sibs = elementChildrenOf(parentNode);
      const pos = sibs.indexOf(el);
      if (pos >= 0) {
        if (pos + 1 < sibs.length) nextSibling = indexByNode.get(sibs[pos + 1]);
        if (pos - 1 >= 0) prevSibling = indexByNode.get(sibs[pos - 1]);
      }
    }
    const liveIndex = elementIndexOf(el);
    rows.push({
      parentIndex,
      firstChild,
      lastChild,
      nextSibling,
      prevSibling,
      childCount: kids.length,
      elementIndex: liveIndex < 0 ? VQ1_NO_INDEX : liveIndex,
      siblingCount: elementCountOf(el),
      tagRef,
      idRef,
      classRefIndex,
      classCount: classTokens.length,
      attrRefIndex,
      attrCount: attrs.length,
      flagsA: computeQueryFlagsA(el),
      flagsB: computeQueryFlagsB(el),
      firstStrongDir: firstStrongDirOf(el),
      isTemplate: el._tagLower === 'template' ? 1 : 0,
    });
  }

  const nodesOff = VQ1_HEADER_BYTES;
  const walkRootsOff = nodesOff + nodeCount * VQ1_NODE_STRIDE;
  const classOff = walkRootsOff + walkRoots.length * 4;
  const attrOff = classOff + classRefs.length * VQ1_CLASS_REF_STRIDE;
  const stringsOff = attrOff + attrRefs.length * VQ1_ATTR_REF_STRIDE;
  const stringsLen = stringUnits.length * 2;
  const totalBytes = (stringsOff + stringsLen + 3) & ~3;
  if (totalBytes > maxBytes) {
    throw new Vq1EncodeError(`VQ1 byte limit exceeded (${maxBytes})`, 'ERR_VQ1_LIMIT');
  }
  const bytes = new Uint8Array(totalBytes);
  const view = new DataView(bytes.buffer);
  for (let i = 0; i < 4; i++) bytes[i] = VQ1_MAGIC.charCodeAt(i);
  const flags = (docElIndex !== VQ1_NO_INDEX ? 1 : 0) | (activeIndex !== VQ1_NO_INDEX ? 2 : 0);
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
    const base = classOff + i * VQ1_CLASS_REF_STRIDE;
    view.setUint32(base, classRefs[i].off >>> 0, true);
    view.setUint32(base + 4, classRefs[i].len >>> 0, true);
  }
  for (let i = 0; i < attrRefs.length; i++) {
    const base = attrOff + i * VQ1_ATTR_REF_STRIDE;
    view.setUint32(base, attrRefs[i].nameOff >>> 0, true);
    view.setUint32(base + 4, attrRefs[i].nameLen >>> 0, true);
    view.setUint32(base + 8, attrRefs[i].valOff >>> 0, true);
    view.setUint32(base + 12, attrRefs[i].valLen >>> 0, true);
  }
  for (let i = 0; i < stringUnits.length; i++) {
    view.setUint16(stringsOff + i * 2, stringUnits[i], true);
  }
  return {
    supported: true,
    bytes,
    nodes,
    indexByNode,
    rootIndex,
    documentElementIndex: docElIndex,
    activeElementIndex: activeIndex,
    walkRoots,
  };
}
