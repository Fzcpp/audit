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

export function encodeVq1Snapshot(root, options = {}) {
  const includeRoot = options.includeRoot !== false;
  const maxNodes = options.maxNodes ?? VQ1_MAX_NODES;
  const maxBytes = options.maxBytes ?? VQ1_MAX_BYTES;
  if (!root || typeof root !== 'object') return { supported: false };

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
    const kids = el.childNodes;
    if (kids) {
      for (let i = 0; i < kids.length; i++) {
        const c = kids[i];
        if (c && c.nodeType === 1 && !visit(c)) return false;
      }
    }
    return true;
  };
  for (let i = 0; i < topNodes.length; i++) {
    if (!visit(topNodes[i])) return { supported: false };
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

  let stringBuf = new Uint16Array(65536);
  let stringUnitsLen = 0;
  let lastStringOff = 0;
  const ensureStringCapacity = (extra) => {
    if (stringUnitsLen + extra <= stringBuf.length) return;
    let cap = stringBuf.length;
    while (cap < stringUnitsLen + extra) cap *= 2;
    const next = new Uint16Array(cap);
    next.set(stringBuf.subarray(0, stringUnitsLen));
    stringBuf = next;
  };
  const pushString = (s) => {
    const str = typeof s === 'string' ? s : String(s);
    const len = str.length;
    lastStringOff = stringUnitsLen * 2;
    ensureStringCapacity(len);
    for (let i = 0; i < len; i++) stringBuf[stringUnitsLen++] = str.charCodeAt(i);
    return len;
  };

  let classBuf = new Uint32Array(1024);
  let classLen = 0;
  let attrBuf = new Uint32Array(1024);
  let attrLen = 0;
  const pushClassRef = (off, len) => {
    if ((classLen + 2) > classBuf.length) {
      const next = new Uint32Array(classBuf.length * 2);
      next.set(classBuf);
      classBuf = next;
    }
    classBuf[classLen++] = off;
    classBuf[classLen++] = len;
  };
  const pushAttrRef = (nameOff, nameLen, valOff, valLen) => {
    if ((attrLen + 4) > attrBuf.length) {
      const next = new Uint32Array(attrBuf.length * 2);
      next.set(attrBuf);
      attrBuf = next;
    }
    attrBuf[attrLen++] = nameOff;
    attrBuf[attrLen++] = nameLen;
    attrBuf[attrLen++] = valOff;
    attrBuf[attrLen++] = valLen;
  };

  const parentChildCache = new Map();
  const childInfoOf = (parent) => {
    let info = parentChildCache.get(parent);
    if (info !== undefined) return info;
    const pk = parent.childNodes || [];
    const els = [];
    const positions = new Map();
    for (let i = 0; i < pk.length; i++) {
      const c = pk[i];
      if (c && c.nodeType === 1) {
        if (!positions.has(c)) positions.set(c, els.length);
        els.push(c);
      }
    }
    info = { els, positions };
    parentChildCache.set(parent, info);
    return info;
  };

  const flagsMemo = {
    disabledFieldset: new Map(),
    ceState: new Map(),
    formSubmits: new Map(),
    dir: new Map(),
  };
  const ROW_U32 = 18;
  const rowWords = new Uint32Array(nodeCount * ROW_U32);
  const rowBytes = new Uint8Array(nodeCount * 2);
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
        for (let ci = 0; ci < clsArr.length; ci++) {
          const c = clsArr[ci];
          const cl = pushString(c);
          pushClassRef(lastStringOff, cl);
        }
      }
    } else {
      const tokens = parseClassList(readAttr(el, 'class') ?? '');
      classCount = tokens.length;
      if (classCount) {
        classRefIndex = classLen >>> 1;
        for (let ci = 0; ci < tokens.length; ci++) {
          const cl = pushString(tokens[ci]);
          pushClassRef(lastStringOff, cl);
        }
      }
    }
    let attrRefIndex = VQ1_NO_INDEX;
    let attrCount = 0;
    if (el._attrs && typeof el._attrs.entries === 'function') {
      for (const entry of el._attrs.entries()) {
        const key = String(entry[0]);
        const effective = readAttr(el, key);
        if (effective === null || effective === undefined) continue;
        if (attrRefIndex === VQ1_NO_INDEX) attrRefIndex = attrLen >>> 2;
        const kl = pushString(key);
        const kOff = lastStringOff;
        const vl = pushString(String(effective));
        pushAttrRef(kOff, kl, lastStringOff, vl);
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
    const parentIndex = parentNode && parentNode.nodeType === 1 && indexByNode.has(parentNode)
      ? indexByNode.get(parentNode)
      : VQ1_NO_INDEX;
    let nextSibling = VQ1_NO_INDEX;
    let prevSibling = VQ1_NO_INDEX;
    let liveIndex = 0;
    let siblingCount = 1;
    if (parentNode) {
      const pinfo = childInfoOf(parentNode);
      const pos = pinfo.positions.get(el);
      if (pos !== undefined) {
        liveIndex = pos;
        if (pos + 1 < pinfo.els.length) nextSibling = indexByNode.get(pinfo.els[pos + 1]);
        if (pos - 1 >= 0) prevSibling = indexByNode.get(pinfo.els[pos - 1]);
      } else {
        liveIndex = -1;
      }
      siblingCount = pinfo.els.length;
    }

    const ro = i * ROW_U32;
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
    rowBytes[i * 2] = 0;
    rowBytes[i * 2 + 1] = el._tagLower === 'template' ? 1 : 0;
  }
  for (let i = nodeCount - 1; i >= 0; i--) {
    rowBytes[i * 2] = firstStrongDirOf(nodes[i], flagsMemo);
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
  const put32 = (o, v) => {
    bytes[o] = v;
    bytes[o + 1] = v >>> 8;
    bytes[o + 2] = v >>> 16;
    bytes[o + 3] = v >>> 24;
  };
  for (let i = 0; i < 4; i++) bytes[i] = VQ1_MAGIC.charCodeAt(i);
  const flags = (docElIndex !== VQ1_NO_INDEX ? 1 : 0) | (activeIndex !== VQ1_NO_INDEX ? 2 : 0);
  put32(4, VQ1_VERSION);
  put32(8, flags);
  put32(12, nodeCount);
  put32(16, rootIndex);
  put32(20, docElIndex);
  put32(24, activeIndex);
  put32(28, walkRootsOff);
  put32(32, walkRoots.length);
  put32(36, nodesOff);
  put32(40, stringsOff);
  put32(44, stringsLen);
  put32(48, classOff);
  put32(52, classLen >>> 1);
  put32(56, attrOff);
  put32(60, attrLen >>> 2);
  put32(64, totalBytes);
  put32(68, 0);
  for (let i = 0; i < nodeCount; i++) {
    const ro = i * ROW_U32;
    const base = nodesOff + i * VQ1_NODE_STRIDE;
    for (let f = 0; f < 18; f++) put32(base + f * 4, rowWords[ro + f]);
    bytes[base + 72] = rowBytes[i * 2];
    bytes[base + 73] = rowBytes[i * 2 + 1];
  }
  for (let i = 0; i < walkRoots.length; i++) {
    put32(walkRootsOff + i * 4, walkRoots[i]);
  }
  for (let i = 0; i < classLen; i += 2) {
    const base = classOff + (i >>> 1) * VQ1_CLASS_REF_STRIDE;
    put32(base, classBuf[i]);
    put32(base + 4, classBuf[i + 1]);
  }
  for (let i = 0; i < attrLen; i += 4) {
    const base = attrOff + (i >>> 2) * VQ1_ATTR_REF_STRIDE;
    put32(base, attrBuf[i]);
    put32(base + 4, attrBuf[i + 1]);
    put32(base + 8, attrBuf[i + 2]);
    put32(base + 12, attrBuf[i + 3]);
  }
  for (let i = 0; i < stringUnitsLen; i++) {
    const o = stringsOff + i * 2;
    const v = stringBuf[i];
    bytes[o] = v;
    bytes[o + 1] = v >>> 8;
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
