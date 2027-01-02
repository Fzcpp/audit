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
export const VQ1_MAX_NODES = 1000000;
export const VQ1_MAX_BYTES = 64 * 1024 * 1024;

export { VQ1_PSEUDO_BITS, VQ1_STATE_BITS };

export class Vq1EncodeError extends Error {
  constructor(message, code = 'ERR_VQ1_ENCODE') {
    super(message);
    this.name = 'Vq1EncodeError';
    this.code = code;
  }
}

let scratchStrings = new Uint16Array(65536);
let scratchClasses = new Uint32Array(1024);
let scratchAttrs = new Uint32Array(1024);
let scratchRows = new Uint32Array(20 * 256);
let scratchSib = new Int32Array(4 * 256);
const scratchParents = new Set();
let stringUnitsLen = 0;
let lastStringOff = 0;

const flagsMemo = {
  disabledFieldset: new Map(),
  ceState: new Map(),
  formSubmits: new Map(),
  dir: new Map(),
};

function pushString(s) {
  const str = typeof s === 'string' ? s : String(s);
  const len = str.length;
  const start = stringUnitsLen;
  lastStringOff = start * 2;
  if (len === 0) return 0;
  const end = start + len;
  let u = scratchStrings;
  if (end > u.length) {
    let cap = u.length;
    while (cap < end) cap *= 2;
    const next = new Uint16Array(cap);
    next.set(u.subarray(0, start));
    scratchStrings = next;
    u = next;
  }
  let w = start;
  let i = 0;
  for (; i <= len - 8; i += 8) {
    u[w] = str.charCodeAt(i);
    u[w + 1] = str.charCodeAt(i + 1);
    u[w + 2] = str.charCodeAt(i + 2);
    u[w + 3] = str.charCodeAt(i + 3);
    u[w + 4] = str.charCodeAt(i + 4);
    u[w + 5] = str.charCodeAt(i + 5);
    u[w + 6] = str.charCodeAt(i + 6);
    u[w + 7] = str.charCodeAt(i + 7);
    w += 8;
  }
  for (; i < len; i++) u[w++] = str.charCodeAt(i);
  stringUnitsLen = end;
  return len;
}

function visitNode(el, nodes, indexByNode, maxNodes) {
  if (!isGenuineVElement(el)) return false;
  const idx = nodes.length;
  if (idx >= maxNodes) {
    throw new Vq1EncodeError(`VQ1 node limit exceeded (${maxNodes})`, 'ERR_VQ1_LIMIT');
  }
  nodes.push(el);
  indexByNode.set(el, idx);
  const kids = el.childNodes;
  if (kids) {
    for (let i = 0; i < kids.length; i++) {
      const c = kids[i];
      if (c && c.nodeType === 1 && !visitNode(c, nodes, indexByNode, maxNodes)) return false;
    }
  }
  return true;
}

function fillSiblings(ek, indexByNode, sib) {
  if (!ek) return;
  let prevCi = -1;
  let prevOwnerCi = -1;
  let pos = 0;
  for (let k = 0; k < ek.length; k++) {
    const c = ek[k];
    if (!c || c.nodeType !== 1) continue;
    const got = indexByNode.get(c);
    const ci = got === undefined ? -1 : got;
    if (prevOwnerCi >= 0) sib[prevOwnerCi * 4] = ci >= 0 ? ci : 0;
    let isFirst = false;
    if (ci >= 0) {
      const so = ci * 4;
      if (sib[so + 2] < 0) {
        sib[so + 1] = pos === 0 ? -1 : prevCi;
        sib[so + 2] = pos;
        isFirst = true;
      }
    }
    prevOwnerCi = isFirst ? ci : -1;
    prevCi = ci >= 0 ? ci : 0;
    pos++;
  }
  if (prevOwnerCi >= 0) sib[prevOwnerCi * 4] = -1;
  for (let k = 0; k < ek.length; k++) {
    const c = ek[k];
    if (c && c.nodeType === 1) {
      const ci = indexByNode.get(c);
      if (ci !== undefined) sib[ci * 4 + 3] = pos;
    }
  }
}

export function encodeVq1Snapshot(root, options = {}) {
  const includeRoot = options.includeRoot !== false;
  const maxNodes = options.maxNodes ?? VQ1_MAX_NODES;
  const maxBytes = options.maxBytes ?? VQ1_MAX_BYTES;
  if (!root || typeof root !== 'object') return { supported: false };

  const rootType = root.nodeType;
  if (rootType === 1 && !isGenuineVElement(root)) return { supported: false };
  const nodes = [];
  const indexByNode = new Map();
  if (rootType === 1) {
    let top = root;
    while (top.parentNode && top.parentNode.nodeType === 1) top = top.parentNode;
    if (!visitNode(top, nodes, indexByNode, maxNodes)) return { supported: false };
  } else if (rootType === 9 || rootType === 11) {
    const rk = root.childNodes;
    if (rk) {
      for (let i = 0; i < rk.length; i++) {
        const c = rk[i];
        if (c && c.nodeType === 1 && !visitNode(c, nodes, indexByNode, maxNodes)) {
          return { supported: false };
        }
      }
    }
  } else {
    return { supported: false };
  }

  const nodeCount = nodes.length;
  const rootIndex = rootType === 1 ? indexByNode.get(root) : VQ1_NO_INDEX;
  const doc = rootType === 9 ? root : root.ownerDocument;
  const docEl = doc && doc.documentElement ? doc.documentElement : null;
  const docElIndex = docEl && indexByNode.has(docEl) ? indexByNode.get(docEl) : VQ1_NO_INDEX;
  const active = doc && doc.activeElement ? doc.activeElement : null;
  const activeIndex = active && indexByNode.has(active) ? indexByNode.get(active) : VQ1_NO_INDEX;
  let walkRoots;
  if (includeRoot && rootType === 1) {
    walkRoots = [rootIndex];
  } else {
    walkRoots = [];
    const rk = root.childNodes;
    if (rk) {
      for (let i = 0; i < rk.length; i++) {
        const c = rk[i];
        if (c && c.nodeType === 1) {
          const vi = indexByNode.get(c);
          if (vi !== undefined) walkRoots.push(vi);
        }
      }
    }
  }

  if (nodeCount * 20 > scratchRows.length) {
    let cap = scratchRows.length;
    while (cap < nodeCount * 20) cap *= 2;
    scratchRows = new Uint32Array(cap);
  }
  if (nodeCount * 4 > scratchSib.length) {
    let cap = scratchSib.length;
    while (cap < nodeCount * 4) cap *= 2;
    scratchSib = new Int32Array(cap);
  }
  const rowWords = scratchRows;
  const sib = scratchSib;
  for (let i = 0, e = nodeCount; i < e; i++) {
    const so = i * 4;
    sib[so] = -1;
    sib[so + 1] = -1;
    sib[so + 2] = -1;
    sib[so + 3] = 0;
  }
  scratchParents.clear();
  for (let i = 0; i < nodeCount; i++) {
    const pn = nodes[i].parentNode;
    if (pn && !scratchParents.has(pn)) {
      scratchParents.add(pn);
      fillSiblings(pn.childNodes, indexByNode, sib);
    }
  }
  scratchParents.clear();

  let classBuf = scratchClasses;
  let attrBuf = scratchAttrs;
  stringUnitsLen = 0;
  lastStringOff = 0;
  let classLen = 0;
  let attrLen = 0;
  flagsMemo.disabledFieldset.clear();
  flagsMemo.ceState.clear();
  flagsMemo.formSubmits.clear();
  flagsMemo.dir.clear();

  for (let i = 0; i < nodeCount; i++) {
    const el = nodes[i];
    const tag = String(el.tagName || '').toUpperCase();
    const tagLen = tag.length ? pushString(tag) : 0;
    const tagOff = tag.length ? lastStringOff : VQ1_NO_INDEX;
    const idVal = readAttr(el, 'id');
    let idOff = VQ1_NO_INDEX;
    let idLen = 0;
    if (typeof idVal === 'string') {
      idLen = pushString(idVal);
      idOff = lastStringOff;
    }
    let classRefIndex = VQ1_NO_INDEX;
    let classCount = 0;
    const clsArr = el._cls;
    if (Array.isArray(clsArr)) {
      classCount = clsArr.length;
      if (classCount) {
        classRefIndex = classLen >>> 1;
        const endCls = classLen + classCount * 2;
        if (endCls > classBuf.length) {
          let cap = classBuf.length * 2;
          while (cap < endCls) cap *= 2;
          const next = new Uint32Array(cap);
          next.set(classBuf.subarray(0, classLen));
          classBuf = next;
        }
        let cw = classLen;
        for (let ci = 0; ci < classCount; ci++) {
          const cl = pushString(clsArr[ci]);
          classBuf[cw] = lastStringOff;
          classBuf[cw + 1] = cl;
          cw += 2;
        }
        classLen = cw;
      }
    } else {
      const tokens = parseClassList(readAttr(el, 'class') ?? '');
      classCount = tokens.length;
      if (classCount) {
        classRefIndex = classLen >>> 1;
        const endCls = classLen + classCount * 2;
        if (endCls > classBuf.length) {
          let cap = classBuf.length * 2;
          while (cap < endCls) cap *= 2;
          const next = new Uint32Array(cap);
          next.set(classBuf.subarray(0, classLen));
          classBuf = next;
        }
        let cw = classLen;
        for (let ci = 0; ci < classCount; ci++) {
          const cl = pushString(tokens[ci]);
          classBuf[cw] = lastStringOff;
          classBuf[cw + 1] = cl;
          cw += 2;
        }
        classLen = cw;
      }
    }
    let attrRefIndex = VQ1_NO_INDEX;
    let attrCount = 0;
    const attrs = el._attrs;
    if (attrs && typeof attrs.keys === 'function') {
      for (const k of attrs.keys()) {
        const key = String(k);
        const effective = readAttr(el, key);
        if (effective === null || effective === undefined) continue;
        if (attrRefIndex === VQ1_NO_INDEX) attrRefIndex = attrLen >>> 2;
        const kl = pushString(key);
        const kOff = lastStringOff;
        const vl = pushString(String(effective));
        if (attrLen + 4 > attrBuf.length) {
          const next = new Uint32Array(attrBuf.length * 2);
          next.set(attrBuf.subarray(0, attrLen));
          attrBuf = next;
        }
        attrBuf[attrLen++] = kOff;
        attrBuf[attrLen++] = kl;
        attrBuf[attrLen++] = lastStringOff;
        attrBuf[attrLen++] = vl;
        attrCount++;
      }
    } else if (attrs && typeof attrs.entries === 'function') {
      for (const entry of attrs.entries()) {
        const key = String(entry[0]);
        const effective = readAttr(el, key);
        if (effective === null || effective === undefined) continue;
        if (attrRefIndex === VQ1_NO_INDEX) attrRefIndex = attrLen >>> 2;
        const kl = pushString(key);
        const kOff = lastStringOff;
        const vl = pushString(String(effective));
        if (attrLen + 4 > attrBuf.length) {
          const next = new Uint32Array(attrBuf.length * 2);
          next.set(attrBuf.subarray(0, attrLen));
          attrBuf = next;
        }
        attrBuf[attrLen++] = kOff;
        attrBuf[attrLen++] = kl;
        attrBuf[attrLen++] = lastStringOff;
        attrBuf[attrLen++] = vl;
        attrCount++;
      }
    }
    let firstChild = VQ1_NO_INDEX;
    let lastChild = VQ1_NO_INDEX;
    let childCount = 0;
    const ek = el.childNodes;
    if (ek) {
      for (let ci = 0; ci < ek.length; ci++) {
        const c = ek[ci];
        if (c && c.nodeType === 1) {
          childCount++;
          lastChild = indexByNode.get(c);
          if (childCount === 1) firstChild = lastChild;
        }
      }
    }
    const parentNode = el.parentNode;
    const pIdx = parentNode && parentNode.nodeType === 1 ? indexByNode.get(parentNode) : undefined;
    const parentIndex = pIdx !== undefined ? pIdx : VQ1_NO_INDEX;
    let nextSibling = VQ1_NO_INDEX;
    let prevSibling = VQ1_NO_INDEX;
    let liveIndex = 0;
    let siblingCount = 1;
    if (parentNode) {
      const so = i * 4;
      const pos = sib[so + 2];
      if (pos >= 0) {
        liveIndex = pos;
        const nx = sib[so];
        const pv = sib[so + 1];
        nextSibling = nx < 0 ? VQ1_NO_INDEX : nx;
        prevSibling = pv < 0 ? VQ1_NO_INDEX : pv;
        siblingCount = sib[so + 3];
      } else {
        liveIndex = -1;
        const pk = parentNode.childNodes;
        siblingCount = 0;
        if (pk) {
          for (let k = 0; k < pk.length; k++) {
            if (pk[k] && pk[k].nodeType === 1) siblingCount++;
          }
        }
      }
    }

    const ro = i * 20;
    rowWords[ro] = parentIndex;
    rowWords[ro + 1] = firstChild;
    rowWords[ro + 2] = lastChild;
    rowWords[ro + 3] = nextSibling;
    rowWords[ro + 4] = prevSibling;
    rowWords[ro + 5] = childCount;
    rowWords[ro + 6] = liveIndex < 0 ? VQ1_NO_INDEX : liveIndex;
    rowWords[ro + 7] = siblingCount;
    rowWords[ro + 8] = tagOff;
    rowWords[ro + 9] = tagLen;
    rowWords[ro + 10] = idOff;
    rowWords[ro + 11] = idLen;
    rowWords[ro + 12] = classRefIndex;
    rowWords[ro + 13] = classCount;
    rowWords[ro + 14] = attrRefIndex;
    rowWords[ro + 15] = attrCount;
    rowWords[ro + 16] = computeQueryFlagsA(el);
    rowWords[ro + 17] = computeQueryFlagsB(el, flagsMemo);
    rowWords[ro + 18] = el._tagLower === 'template' ? 256 : 0;
    rowWords[ro + 19] = 0;
  }
  for (let i = nodeCount - 1; i >= 0; i--) {
    rowWords[i * 20 + 18] |= firstStrongDirOf(nodes[i], flagsMemo);
  }

  const nodesOff = VQ1_HEADER_BYTES;
  const walkRootsOff = nodesOff + nodeCount * VQ1_NODE_STRIDE;
  const classOff = walkRootsOff + walkRoots.length * 4;
  const attrOff = classOff + (classLen >>> 1) * VQ1_CLASS_REF_STRIDE;
  const stringsOff = attrOff + (attrLen >>> 2) * VQ1_ATTR_REF_STRIDE;
  const stringsLen = stringUnitsLen * 2;
  const totalBytes = (stringsOff + stringsLen + 3) & ~3;
  if (totalBytes > maxBytes) {
    throw new Vq1EncodeError(`VQ1 byte limit exceeded (${maxBytes})`, 'ERR_VQ1_LIMIT');
  }

  const bytes = new Uint8Array(totalBytes);
  const u32 = new Uint32Array(bytes.buffer, 0, totalBytes >>> 2);
  bytes[0] = 86;
  bytes[1] = 81;
  bytes[2] = 49;
  bytes[3] = 0;
  u32[1] = VQ1_VERSION;
  u32[2] = (docElIndex !== VQ1_NO_INDEX ? 1 : 0) | (activeIndex !== VQ1_NO_INDEX ? 2 : 0);
  u32[3] = nodeCount;
  u32[4] = rootIndex;
  u32[5] = docElIndex;
  u32[6] = activeIndex;
  u32[7] = walkRootsOff;
  u32[8] = walkRoots.length;
  u32[9] = nodesOff;
  u32[10] = stringsOff;
  u32[11] = stringsLen;
  u32[12] = classOff;
  u32[13] = classLen >>> 1;
  u32[14] = attrOff;
  u32[15] = attrLen >>> 2;
  u32[16] = totalBytes;
  u32[17] = 0;

  if (nodeCount) u32.set(rowWords.subarray(0, nodeCount * 20), nodesOff >>> 2);
  if (walkRoots.length) u32.set(walkRoots, walkRootsOff >>> 2);
  if (classLen) u32.set(classBuf.subarray(0, classLen), classOff >>> 2);
  if (attrLen) u32.set(attrBuf.subarray(0, attrLen), attrOff >>> 2);
  if (stringUnitsLen) {
    new Uint16Array(bytes.buffer, stringsOff, stringUnitsLen).set(scratchStrings.subarray(0, stringUnitsLen));
  }
  if (classBuf !== scratchClasses) scratchClasses = classBuf;
  if (attrBuf !== scratchAttrs) scratchAttrs = attrBuf;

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
