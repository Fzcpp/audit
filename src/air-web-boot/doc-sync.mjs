/**
 * Live VirtualDocument <-> AIR1 assembly document synchronization for air-web-boot.
 *
 * `createAir1RuntimeAssembly` always builds its own VirtualDocument from the serialized
 * HTML snapshot. Game scripts, however, keep mutating the webhost document after init.
 * This module keeps the rendered assembly document mirrored from the live document:
 *
 * - bidirectionally pairs live nodes with their assembly counterparts (skipping
 *   `<style>` elements, which are stripped from the assembly snapshot and travel through
 *   the compiled CSS rule set instead);
 * - consumes live document dirty batches (`{ node, mask }`) and browser-style
 *   MutationObserver records (`type: 'attributes'` + `target` + `attributeName`,
 *   `type: 'characterData'` + `target`, `type: 'childList'` + `target`), normalized to
 *   the same per-node dirty masks, and mirrors attribute / class / inline-style /
 *   pseudo-state / text / child-list changes onto the paired assembly nodes, creating
 *   (cloned) assembly mirrors for nodes added after init;
 * - when a class/attribute/pseudo change can affect sibling selectors or structural
 *   pseudo-classes (`+`, `~`, `:first-child`, `:last-child`, `:nth-child`) and the
 *   resolver has such rules, a extra dirty record for the changed node's parent is
 *   forwarded so `StyleResolver.resolveDirty` recomputes the sibling context;
 * - wraps the assembly `StyleResolver` methods (`resolveTree`, `resolveDirty`,
 *   `resolveNode`, `resolvePseudo`, `getRootFontSize`) to inject a live `pseudoStates`
 *   source (`:hover` / `:focus` / `:active`) for every lookup (including the per-text-node
 *   `resolveNode` calls runtime layout makes) and to copy resolved `StyleRecord`s back
 *   onto the paired live nodes (`node.styleRecord`), which `air-input` hit testing and
 *   layout pairing read;
 * - tracks state changes that have not yet been rendered so `air-input` can request an
 *   on-demand fresh `StyleRecord` for a live node between frames (class, attribute,
 *   inline style, pseudo-state, text, and child-list mutations on self, ancestors, or
 *   siblings are honored immediately; records flushed internally are re-buffered and
 *   still delivered on the next `flushLiveDirty()` so runtime layout/style forwarding
 *   never loses them).
 *
 * Pure JS: zero Node imports, zero bare host globals.
 */

import { DIRTY } from '../air-contracts/vnode-contract.mjs';

const REFLECTED_FIELDS = Object.freeze([
  '_value', '_valueDirty', '_checked', '_checkedDirty', '_indeterminate',
  '_selected', '_selectedDirty', '_hidden', '_disabled', '_scrollLeft', '_scrollTop',
  '_imgComplete', '_naturalWidth', '_naturalHeight', '_customValidity',
]);

const STYLE_RELEVANT_CHANGES = DIRTY.STYLE | DIRTY.CLASS | DIRTY.ATTR | DIRTY.PSEUDO_CLASS
  | DIRTY.CHILD_LIST | DIRTY.REMOVE | DIRTY.SUBTREE | DIRTY.TEXT;
const SIBLING_AFFECTING_CHANGES = DIRTY.CLASS | DIRTY.ATTR | DIRTY.PSEUDO_CLASS;

const RESOLVER_METHODS = Object.freeze([
  { name: 'resolveTree', optionsIndex: 1, kind: 'result' },
  { name: 'resolveDirty', optionsIndex: 1, kind: 'result' },
  { name: 'resolveNode', optionsIndex: 1, kind: 'chain' },
  { name: 'resolvePseudo', optionsIndex: 2, kind: 'plain' },
  { name: 'getRootFontSize', optionsIndex: 1, kind: 'plain' },
]);

function safeGet(obj, key) {
  try {
    return obj ? obj[key] : undefined;
  } catch {
    return undefined;
  }
}

function safeSet(obj, key, value) {
  try {
    obj[key] = value;
    return true;
  } catch {
    return false;
  }
}

function tagLowerOf(node) {
  if (!node || typeof node !== 'object') return '';
  const lower = safeGet(node, '_tagLower');
  if (typeof lower === 'string' && lower) return lower.toLowerCase();
  const name = safeGet(node, 'tagName') || safeGet(node, 'nodeName') || '';
  try {
    return String(name).toLowerCase();
  } catch {
    return '';
  }
}

// MutationObserver-style record -> dirty mask for the target node. Attribute changes
// keep dedicated CLASS / STYLE bits so resolvers invalidating on those categories see
// the forward pass; `hidden` and other attributes ride the generic ATTR bit.
function mutationRecordMaskOf(record) {
  const type = safeGet(record, 'type');
  if (type === 'attributes') {
    const rawName = safeGet(record, 'attributeName');
    const attr = typeof rawName === 'string' ? rawName.toLowerCase() : '';
    if (attr === 'class') return DIRTY.CLASS | DIRTY.ATTR;
    if (attr === 'style') return DIRTY.STYLE | DIRTY.ATTR;
    return DIRTY.ATTR;
  }
  if (type === 'characterData') return DIRTY.TEXT;
  if (type === 'childList') return DIRTY.CHILD_LIST;
  return null;
}

function shouldMirror(node) {
  if (!node || typeof node !== 'object') return false;
  const nodeType = safeGet(node, 'nodeType');
  if (nodeType === 1) return tagLowerOf(node) !== 'style';
  return nodeType === 3 || nodeType === 8;
}

function nodesCompatible(liveNode, asmNode) {
  if (!liveNode || !asmNode || typeof liveNode !== 'object' || typeof asmNode !== 'object') return false;
  if (safeGet(liveNode, 'nodeType') !== safeGet(asmNode, 'nodeType')) return false;
  if (safeGet(liveNode, 'nodeType') === 1) return tagLowerOf(liveNode) === tagLowerOf(asmNode);
  return true;
}

function mapsEqual(a, b) {
  if (a.size !== b.size) return false;
  for (const [key, value] of a) {
    if (b.get(key) !== value) return false;
  }
  return true;
}

// Attribute maps excluding `style` / `class` (tracked through their own state slots).
function nonStyleAttrsEqual(a, b) {
  if (!(a instanceof Map) || !(b instanceof Map)) return true;
  let countA = 0;
  for (const [key, value] of a) {
    if (key === 'style' || key === 'class') continue;
    countA += 1;
    if (!b.has(key) || b.get(key) !== value) return false;
  }
  let countB = 0;
  for (const key of b.keys()) {
    if (key === 'style' || key === 'class') continue;
    countB += 1;
  }
  return countA === countB;
}

function arraysEqual(a, b) {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function setsEqual(a, b) {
  if (a.size !== b.size) return false;
  for (const value of a) {
    if (!b.has(value)) return false;
  }
  return true;
}

function styleEntriesEqual(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    const ea = a[i];
    const eb = b[i];
    if (!Array.isArray(ea) || !Array.isArray(eb)) return false;
    if (ea[0] !== eb[0] || ea[1] !== eb[1] || (ea[2] || '') !== (eb[2] || '')) return false;
  }
  return true;
}

function styleEntriesOf(node) {
  if (!node || !node._styleDecl || typeof node._styleDecl._entriesArray !== 'function') return null;
  try {
    return node._styleDecl._entriesArray();
  } catch {
    return null;
  }
}

function pseudoSetOf(node) {
  return node && node._pseudo instanceof Set ? node._pseudo : null;
}

function cloneNodeDeep(liveNode) {
  try {
    if (!liveNode || typeof liveNode.cloneNode !== 'function') return null;
    return liveNode.cloneNode(true);
  } catch {
    return null;
  }
}

function childrenOf(node) {
  const kids = safeGet(node, 'childNodes');
  if (Array.isArray(kids)) return kids;
  if (kids && typeof kids === 'object' && typeof kids.length === 'number') {
    const out = [];
    for (let i = 0; i < kids.length && i < 100000; i += 1) out.push(safeGet(kids, i));
    return out;
  }
  return [];
}

function collectMirrorChildren(node, out, seen) {
  const target = out || [];
  const visited = seen || new Set();
  if (!node || typeof node !== 'object' || visited.has(node)) return target;
  visited.add(node);
  const kids = childrenOf(node);
  for (let i = 0; i < kids.length; i += 1) {
    const child = kids[i];
    if (!child || typeof child !== 'object' || visited.has(child)) continue;
    if (safeGet(child, 'nodeType') === 11) {
      collectMirrorChildren(child, target, visited);
      continue;
    }
    if (shouldMirror(child)) target.push(child);
  }
  return target;
}

function removeStyleDescendants(node, seen) {
  if (!node || typeof node !== 'object') return;
  const visited = seen || new Set();
  if (visited.has(node)) return;
  visited.add(node);
  const kids = safeGet(node, 'childNodes');
  if (!Array.isArray(kids)) return;
  let changed = false;
  const kept = [];
  for (let i = 0; i < kids.length; i += 1) {
    const child = kids[i];
    if (!shouldMirror(child)) {
      changed = true;
      continue;
    }
    removeStyleDescendants(child, visited);
    kept.push(child);
  }
  if (changed || kept.length !== kids.length) {
    safeSet(node, 'childNodes', kept);
    for (let i = 0; i < kept.length; i += 1) safeSet(kept[i], 'parentNode', node);
  }
}

function adoptDocument(node, doc, seen) {
  if (!node || typeof node !== 'object' || !doc) return;
  const visited = seen || new Set();
  if (visited.has(node)) return;
  visited.add(node);
  safeSet(node, 'ownerDocument', doc);
  const kids = safeGet(node, 'childNodes');
  if (!Array.isArray(kids)) return;
  for (let i = 0; i < kids.length; i += 1) adoptDocument(kids[i], doc, visited);
}

function textDataOf(node) {
  const internal = safeGet(node, '_data');
  if (typeof internal === 'string') return internal;
  const data = safeGet(node, 'data');
  if (typeof data === 'string') return data;
  const nodeValue = safeGet(node, 'nodeValue');
  if (typeof nodeValue === 'string') return nodeValue;
  const textContent = safeGet(node, 'textContent');
  if (typeof textContent === 'string') return textContent;
  if (internal !== undefined && internal !== null) {
    try { return String(internal); } catch { return ''; }
  }
  return '';
}

function classTokensOf(node, attrsMap) {
  const cls = safeGet(node, '_cls');
  if (Array.isArray(cls)) return cls.slice();
  const className = safeGet(node, 'className');
  if (typeof className === 'string') return className.split(/\s+/).filter(Boolean);
  if (attrsMap instanceof Map && attrsMap.has('class')) {
    return String(attrsMap.get('class') ?? '').split(/\s+/).filter(Boolean);
  }
  const list = safeGet(node, 'classList');
  if (list && typeof list.length === 'number') {
    const out = [];
    for (let i = 0; i < list.length; i += 1) {
      const item = typeof list.item === 'function' ? safeCallMethod(list, 'item', i) : safeGet(list, i);
      if (item !== null && item !== undefined && String(item)) out.push(String(item));
    }
    return out;
  }
  return null;
}

function safeCallMethod(obj, method, ...args) {
  try {
    const fn = safeGet(obj, method);
    return typeof fn === 'function' ? fn.apply(obj, args) : undefined;
  } catch {
    return undefined;
  }
}

function attrsMapOf(node) {
  const internal = safeGet(node, '_attrs');
  if (internal instanceof Map) return internal;
  const map = new Map();
  const names = safeCallMethod(node, 'getAttributeNames');
  if (Array.isArray(names)) {
    for (const name of names) {
      const value = safeCallMethod(node, 'getAttribute', name);
      if (value !== null && value !== undefined) map.set(String(name).toLowerCase(), String(value));
    }
    if (map.size > 0) return map;
  }
  const attrs = safeGet(node, 'attributes');
  if (attrs && typeof attrs === 'object' && typeof attrs.length === 'number' && typeof attrs.item === 'function') {
    for (let i = 0; i < attrs.length; i += 1) {
      const entry = safeCallMethod(attrs, 'item', i);
      const name = entry && (safeGet(entry, 'name') || safeGet(entry, 'nodeName'));
      if (name) map.set(String(name).toLowerCase(), String(safeGet(entry, 'value') ?? ''));
    }
  }
  return map.size > 0 ? map : null;
}

function inlineStyleFallbackOf(liveNode, liveAttrs) {
  const liveDecl = safeGet(liveNode, '_styleDecl');
  if (liveDecl && typeof liveDecl._entriesArray === 'function') return null;
  const style = safeGet(liveNode, 'style');
  if (typeof style === 'string') return style;
  if (style && typeof style === 'object') {
    if (typeof style.cssText === 'string' && style.cssText) return style.cssText;
    const parts = [];
    try {
      for (const key of Object.keys(style)) {
        if (key === 'cssText' || key === 'length') continue;
        const value = style[key];
        if (typeof value === 'function' || value === undefined || value === null || value === '') continue;
        const name = key.startsWith('--') || key.includes('-')
          ? key
          : key.replace(/[A-Z]/g, (ch) => `-${ch.toLowerCase()}`);
        parts.push(`${name}: ${String(value)}`);
      }
    } catch {
      // Hostile style proxy: fall through to attribute text.
    }
    if (parts.length > 0) return parts.join('; ');
  }
  if (liveAttrs instanceof Map && typeof liveAttrs.get('style') === 'string') return liveAttrs.get('style');
  const attrStyle = safeCallMethod(liveNode, 'getAttribute', 'style');
  return typeof attrStyle === 'string' ? attrStyle : null;
}

function isConnectedTo(node, root) {
  if (!node || !root) return false;
  let cur = node;
  const seen = new Set();
  let guard = 0;
  while (cur && typeof cur === 'object' && !seen.has(cur) && guard < 100000) {
    if (cur === root) return true;
    seen.add(cur);
    cur = safeGet(cur, 'parentNode') || null;
    guard += 1;
  }
  return false;
}

function hasElementSibling(node) {
  const parent = safeGet(node, 'parentNode');
  if (!parent) return false;
  const kids = childrenOf(parent);
  for (let i = 0; i < kids.length; i += 1) {
    const sibling = kids[i];
    if (sibling && sibling !== node && safeGet(sibling, 'nodeType') === 1) return true;
  }
  return false;
}

const STRUCTURAL_PSEUDOS = new Set([
  'first-child', 'last-child', 'only-child',
  'first-of-type', 'last-of-type', 'only-of-type',
  'nth-child', 'nth-last-child', 'nth-of-type', 'nth-last-of-type',
]);

function complexNeedsSiblingContext(complex, seen) {
  if (!complex || typeof complex !== 'object') return false;
  const visited = seen || new Set();
  if (visited.has(complex)) return false;
  visited.add(complex);
  if (Array.isArray(complex.combinators)) {
    for (let i = 0; i < complex.combinators.length; i += 1) {
      const comb = complex.combinators[i];
      if (comb === '+' || comb === '~') return true;
    }
  }
  if (Array.isArray(complex.parts)) {
    for (let i = 0; i < complex.parts.length; i += 1) {
      const part = complex.parts[i];
      if (!part || !Array.isArray(part.simples)) continue;
      for (let j = 0; j < part.simples.length; j += 1) {
        const simple = part.simples[j];
        if (!simple || simple.kind !== 'pseudo') continue;
        if (STRUCTURAL_PSEUDOS.has(simple.name)) return true;
        if ((simple.name === 'not' || simple.name === 'is' || simple.name === 'where') && Array.isArray(simple.selectors)) {
          for (const inner of simple.selectors) {
            if (complexNeedsSiblingContext(inner, visited)) return true;
          }
        }
        if (simple.of && Array.isArray(simple.of)) {
          for (const inner of simple.of) {
            if (complexNeedsSiblingContext(inner, visited)) return true;
          }
        }
      }
    }
  }
  return false;
}

function complexNeedsHasContext(complex, seen) {
  if (!complex || typeof complex !== 'object') return false;
  const visited = seen || new Set();
  if (visited.has(complex)) return false;
  visited.add(complex);
  if (Array.isArray(complex.parts)) {
    for (let i = 0; i < complex.parts.length; i += 1) {
      const part = complex.parts[i];
      if (!part || !Array.isArray(part.simples)) continue;
      for (let j = 0; j < part.simples.length; j += 1) {
        const simple = part.simples[j];
        if (!simple || simple.kind !== 'pseudo') continue;
        if (simple.name === 'has') return true;
        if ((simple.name === 'not' || simple.name === 'is' || simple.name === 'where') && Array.isArray(simple.selectors)) {
          for (const inner of simple.selectors) {
            if (complexNeedsHasContext(inner, visited)) return true;
          }
        }
      }
    }
  }
  return false;
}

function rulesFeature(resolver, complexPredicate) {
  if (!resolver || typeof resolver !== 'object') return true;
  const ruleLists = [safeGet(resolver, '_rules'), safeGet(resolver, '_pseudoRules')];
  let sawAnyList = false;
  for (const rules of ruleLists) {
    if (!Array.isArray(rules)) continue;
    sawAnyList = true;
    for (const rule of rules) {
      const ast = rule && safeGet(rule, 'ast');
      if (!ast) continue;
      const complexes = ast.kind === 'list' ? ast.selectors : (ast.kind === 'complex' ? [ast] : (ast.kind === 'compound' ? [{ kind: 'complex', parts: [ast], combinators: [] }] : []));
      for (const complex of complexes || []) {
        if (complexPredicate(complex)) return true;
      }
    }
  }
  if (!sawAnyList) return true;
  return false;
}

function rulesNeedSiblingContext(resolver) {
  return rulesFeature(resolver, (complex) => complexNeedsSiblingContext(complex));
}

function rulesNeedHasContext(resolver) {
  return rulesFeature(resolver, (complex) => complexNeedsHasContext(complex));
}

/**
 * Create the document synchronizer.
 * @param {{ liveDoc: object, assemblyDoc: object }} options
 */
export function createDocumentSync(options = {}) {
  const liveDoc = options.liveDoc || null;
  const assemblyDoc = options.assemblyDoc || null;
  if (!liveDoc || typeof liveDoc !== 'object' || !assemblyDoc || typeof assemblyDoc !== 'object') {
    throw new TypeError('createDocumentSync requires { liveDoc, assemblyDoc }');
  }

  let liveToAsm = new WeakMap();
  let asmToLive = new WeakMap();
  let paired = 0;
  const wrappedResolverMethods = [];
  let resolverRef = null;
  let styleEpoch = 0;
  const dirtyStyleGen = new Map();
  const refreshedStyleGen = new WeakMap();
  const siblingContextCache = new WeakMap();
  const hasContextCache = new WeakMap();
  const pendingAffected = new Set();
  const bufferedDirty = new Map();
  const inlineFallbackCache = new WeakMap();
  // Live nodes whose assembly mirror may lag behind because dirty records were
  // consumed while the node was detached from the live document. Reattach
  // reconciliation in mirrorChildren clears these via syncSubtree.
  const staleLiveNodes = new Set();
  const healingLiveSubtrees = new Set();
  const stats = {
    pairedNodes: 0,
    syncedRecords: 0,
    createdNodes: 0,
    syncBatches: 0,
    styleRecords: 0,
    styleRefreshes: 0,
    siblingInvalidations: 0,
    resolverWrapped: false,
  };

  function unpairNode(asmNode) {
    if (!asmNode || typeof asmNode !== 'object') return;
    const live = asmToLive.get(asmNode);
    if (live) {
      asmToLive.delete(asmNode);
      if (liveToAsm.get(live) === asmNode) liveToAsm.delete(live);
    }
  }

  function unpairSubtree(asmRoot) {
    if (!asmRoot || typeof asmRoot !== 'object') return;
    const seen = new Set();
    const stack = [asmRoot];
    while (stack.length > 0) {
      const cur = stack.pop();
      if (!cur || typeof cur !== 'object' || seen.has(cur)) continue;
      seen.add(cur);
      unpairNode(cur);
      const kids = childrenOf(cur);
      for (let i = 0; i < kids.length; i += 1) stack.push(kids[i]);
    }
  }

  function pairNodes(liveNode, asmNode) {
    if (!liveNode || !asmNode || typeof liveNode !== 'object' || typeof asmNode !== 'object') return false;
    const existing = liveToAsm.get(liveNode);
    if (existing === asmNode) return false;
    if (existing && existing !== asmNode) {
      const oldLive = asmToLive.get(existing);
      if (oldLive === liveNode) asmToLive.delete(existing);
    } else {
      paired += 1;
    }
    const previousLive = asmToLive.get(asmNode);
    if (previousLive && previousLive !== liveNode) liveToAsm.delete(previousLive);
    liveToAsm.set(liveNode, asmNode);
    asmToLive.set(asmNode, liveNode);
    return true;
  }

  function pairSubtree(liveParent, asmParent, seen) {
    const visited = seen || new Set();
    if (visited.has(liveParent) || visited.has(asmParent)) return;
    visited.add(liveParent);
    visited.add(asmParent);
    const liveKids = collectMirrorChildren(liveParent);
    const asmKids = childrenOf(asmParent).filter(shouldMirror);
    const asmSet = new Set(asmKids);
    const claimed = new Set();
    for (let i = 0; i < liveKids.length; i += 1) {
      const existing = liveToAsm.get(liveKids[i]);
      if (existing && asmSet.has(existing) && nodesCompatible(liveKids[i], existing)) claimed.add(existing);
    }
    for (let i = 0; i < liveKids.length; i += 1) {
      const liveChild = liveKids[i];
      let asmChild = liveToAsm.get(liveChild);
      if (asmChild && claimed.has(asmChild) && asmSet.has(asmChild) && nodesCompatible(liveChild, asmChild)) {
        pairNodes(liveChild, asmChild);
        if (safeGet(liveChild, 'nodeType') === 1) pairSubtree(liveChild, asmChild, visited);
        continue;
      }
      asmChild = null;
      for (let j = 0; j < asmKids.length; j += 1) {
        if (claimed.has(asmKids[j]) || !nodesCompatible(liveChild, asmKids[j])) continue;
        asmChild = asmKids[j];
        break;
      }
      if (!asmChild) continue;
      claimed.add(asmChild);
      pairNodes(liveChild, asmChild);
      if (safeGet(liveChild, 'nodeType') === 1) pairSubtree(liveChild, asmChild, visited);
    }
  }

  function pairAll() {
    if (liveToAsm.get(liveDoc) !== assemblyDoc) pairNodes(liveDoc, assemblyDoc);
    pairSubtree(liveDoc, assemblyDoc);
    stats.pairedNodes = paired;
    return paired;
  }

  function pairClonedSubtree(liveNode, asmNode, seen) {
    const visited = seen || new Set();
    if (visited.has(liveNode) || visited.has(asmNode)) return;
    visited.add(liveNode);
    visited.add(asmNode);
    pairNodes(liveNode, asmNode);
    const liveKids = collectMirrorChildren(liveNode);
    if (liveKids.length === 0 && safeGet(liveNode, 'nodeType') !== 1 && safeGet(liveNode, 'nodeType') !== 11) return;
    const asmKids = childrenOf(asmNode).filter(shouldMirror);
    let j = 0;
    for (let i = 0; i < liveKids.length; i += 1) {
      const liveChild = liveKids[i];
      while (j < asmKids.length && !nodesCompatible(liveChild, asmKids[j])) j += 1;
      if (j >= asmKids.length) continue;
      const asmChild = asmKids[j];
      j += 1;
      pairClonedSubtree(liveChild, asmChild, visited);
    }
  }

  function makeEmptyMirrorNode(liveNode) {
    const liveType = safeGet(liveNode, 'nodeType');
    if (liveType === 3 && typeof safeGet(assemblyDoc, 'createTextNode') === 'function') {
      const made = safeCallMethod(assemblyDoc, 'createTextNode', textDataOf(liveNode));
      if (made && typeof made === 'object') return made;
    }
    if (liveType === 8 && typeof safeGet(assemblyDoc, 'createComment') === 'function') {
      const made = safeCallMethod(assemblyDoc, 'createComment', textDataOf(liveNode));
      if (made && typeof made === 'object') return made;
    }
    if (liveType === 1 && typeof safeGet(assemblyDoc, 'createElement') === 'function') {
      const tag = safeGet(liveNode, '_tagLower') || safeGet(liveNode, 'tagName') || safeGet(liveNode, 'localName') || 'div';
      const made = safeCallMethod(assemblyDoc, 'createElement', String(tag));
      if (made && typeof made === 'object') return made;
    }
    if (liveType === 1) {
      return {
        nodeType: 1,
        tagName: String(safeGet(liveNode, 'tagName') || safeGet(liveNode, '_tagLower') || 'DIV').toUpperCase(),
        nodeName: String(safeGet(liveNode, 'nodeName') || safeGet(liveNode, 'tagName') || 'DIV').toUpperCase(),
        childNodes: [],
        parentNode: null,
        _attrs: new Map(),
        _cls: [],
        _pseudo: new Set(),
        style: { cssText: '' },
      };
    }
    if (liveType === 3 || liveType === 8) {
      return { nodeType: liveType, nodeName: liveType === 3 ? '#text' : '#comment', _data: textDataOf(liveNode), childNodes: [], parentNode: null };
    }
    return null;
  }

  function createMirrorSubtree(liveNode, seen) {
    const visited = seen || new Set();
    if (!liveNode || typeof liveNode !== 'object' || visited.has(liveNode) || !shouldMirror(liveNode)) return null;
    visited.add(liveNode);
    let node = cloneNodeDeep(liveNode);
    if (!node || typeof node !== 'object' || safeGet(node, 'nodeType') !== safeGet(liveNode, 'nodeType')) {
      node = makeEmptyMirrorNode(liveNode);
      if (!node) return null;
      pairNodes(liveNode, node);
      adoptDocument(node, assemblyDoc);
      syncNodeState(liveNode, node);
      const liveType = safeGet(liveNode, 'nodeType');
      if (liveType === 1 || liveType === 9 || liveType === 11) {
        const desired = [];
        const kids = collectMirrorChildren(liveNode);
        for (let i = 0; i < kids.length; i += 1) {
          const childMirror = createMirrorSubtree(kids[i], visited);
          if (!childMirror) continue;
          safeSet(childMirror, 'parentNode', node);
          desired.push(childMirror);
        }
        safeSet(node, 'childNodes', desired);
      }
      stats.createdNodes += 1;
      stats.pairedNodes = paired;
      return node;
    }
    removeStyleDescendants(node);
    adoptDocument(node, assemblyDoc);
    pairClonedSubtree(liveNode, node);
    syncNodeState(liveNode, node);
    stats.createdNodes += 1;
    stats.pairedNodes = paired;
    return node;
  }

  function styleDeclDiffers(liveNode, asmNode) {
    const liveEntries = styleEntriesOf(liveNode);
    const asmEntries = styleEntriesOf(asmNode);
    if (liveEntries !== null) return !styleEntriesEqual(liveEntries, asmEntries || []);
    const liveAttrs = attrsMapOf(liveNode);
    const fallback = inlineStyleFallbackOf(liveNode, liveAttrs);
    if (fallback === null) return false;
    const prevFallback = liveNode && typeof liveNode === 'object' ? inlineFallbackCache.get(liveNode) : undefined;
    return prevFallback !== fallback;
  }

  function applyFallbackInlineStyle(liveNode, asmNode, liveAttrs) {
    const fallback = inlineStyleFallbackOf(liveNode, liveAttrs);
    if (fallback === null) return false;
    const asmDecl = safeGet(asmNode, '_styleDecl');
    if (asmDecl && typeof asmDecl.cssText === 'string') {
      safeSet(asmDecl, 'cssText', fallback);
      if (liveNode && typeof liveNode === 'object') inlineFallbackCache.set(liveNode, fallback);
      const asmAttrs = safeGet(asmNode, '_attrs');
      if (asmAttrs instanceof Map) {
        const normalizedCss = safeGet(asmDecl, 'cssText');
        if (typeof normalizedCss === 'string') {
          if (normalizedCss) asmAttrs.set('style', normalizedCss);
          else asmAttrs.delete('style');
        }
      }
      return true;
    }
    const asmStyle = safeGet(asmNode, 'style');
    if (asmStyle && typeof asmStyle === 'object') {
      safeSet(asmStyle, 'cssText', fallback);
      if (liveNode && typeof liveNode === 'object') inlineFallbackCache.set(liveNode, fallback);
      return true;
    }
    return false;
  }

  /**
   * Mirror a live node's own state onto its assembly counterpart.
   * @returns {number} DIRTY bitmask of the state categories that changed
   */
  function syncNodeState(liveNode, asmNode) {
    if (!liveNode || !asmNode || typeof liveNode !== 'object' || typeof asmNode !== 'object') return 0;
    let changes = 0;
    const liveType = safeGet(liveNode, 'nodeType');
    const asmType = safeGet(asmNode, 'nodeType');
    if (liveType === 1 && asmType === 1) {
      const liveAttrs = attrsMapOf(liveNode);
      const asmAttrs = safeGet(asmNode, '_attrs');
      if (liveAttrs instanceof Map && asmAttrs instanceof Map) {
        if (!nonStyleAttrsEqual(liveAttrs, asmAttrs)) changes |= DIRTY.ATTR;
        if (!mapsEqual(liveAttrs, asmAttrs)) {
          try {
            asmAttrs.clear();
            for (const [key, value] of liveAttrs) asmAttrs.set(key, value);
          } catch {
            // Hostile map: leave the mirror as-is rather than throwing.
          }
        }
      }
      const liveCls = classTokensOf(liveNode, liveAttrs);
      const asmCls = safeGet(asmNode, '_cls');
      if (Array.isArray(liveCls) && !Array.isArray(asmCls)) {
        safeSet(asmNode, '_cls', liveCls.slice());
        changes |= DIRTY.CLASS;
      } else if (Array.isArray(liveCls) && Array.isArray(asmCls) && !arraysEqual(liveCls, asmCls)) {
        safeSet(asmNode, '_cls', liveCls.slice());
        changes |= DIRTY.CLASS;
      }
      if (styleDeclDiffers(liveNode, asmNode)) {
        const liveEntries = styleEntriesOf(liveNode);
        const asmDecl = safeGet(asmNode, '_styleDecl');
        if (Array.isArray(liveEntries) && asmDecl && typeof asmDecl._replaceEntries === 'function') {
          try {
            asmDecl._replaceEntries(liveEntries);
            const asmAttrsMap = safeGet(asmNode, '_attrs');
            if (asmAttrsMap instanceof Map) {
              const css = safeGet(asmDecl, 'cssText');
              if (typeof css === 'string') {
                if (css) asmAttrsMap.set('style', css);
                else asmAttrsMap.delete('style');
              }
            }
            changes |= DIRTY.STYLE;
          } catch {
            // Hostile style declaration: skip this node.
          }
        } else if (applyFallbackInlineStyle(liveNode, asmNode, liveAttrs)) {
          changes |= DIRTY.STYLE;
        }
      }
      const livePseudo = pseudoSetOf(liveNode);
      if (livePseudo) {
        const asmPseudo = pseudoSetOf(asmNode);
        if (!asmPseudo || !setsEqual(livePseudo, asmPseudo)) {
          safeSet(asmNode, '_pseudo', new Set(livePseudo));
          changes |= DIRTY.PSEUDO_CLASS;
        }
      }
      for (let i = 0; i < REFLECTED_FIELDS.length; i += 1) {
        const field = REFLECTED_FIELDS[i];
        let liveValue;
        let hasLive = false;
        try {
          hasLive = field in liveNode;
          liveValue = hasLive ? liveNode[field] : undefined;
        } catch {
          hasLive = false;
        }
        if (!hasLive) continue;
        if (safeGet(asmNode, field) !== liveValue) {
          safeSet(asmNode, field, liveValue);
          changes |= DIRTY.ATTR;
        }
      }
    } else if ((liveType === 3 || liveType === 8) && asmType === liveType) {
      const liveData = textDataOf(liveNode);
      if (safeGet(asmNode, '_data') !== liveData) {
        safeSet(asmNode, '_data', liveData);
        changes |= DIRTY.TEXT;
      }
      if (safeGet(asmNode, 'data') !== liveData) {
        safeSet(asmNode, 'data', liveData);
        changes |= DIRTY.TEXT;
      }
    }
    return changes;
  }

  function subtreeHasStaleLive(liveRoot) {
    if (!liveRoot || typeof liveRoot !== 'object') return false;
    if (staleLiveNodes.has(liveRoot)) return true;
    const seen = new Set();
    const stack = [liveRoot];
    while (stack.length > 0) {
      const cur = stack.pop();
      if (!cur || typeof cur !== 'object' || seen.has(cur)) continue;
      seen.add(cur);
      if (staleLiveNodes.has(cur)) return true;
      const kids = childrenOf(cur);
      for (let i = 0; i < kids.length; i += 1) stack.push(kids[i]);
    }
    return false;
  }

  function clearStaleSubtree(liveRoot) {
    if (!liveRoot || typeof liveRoot !== 'object') return;
    const seen = new Set();
    const stack = [liveRoot];
    while (stack.length > 0) {
      const cur = stack.pop();
      if (!cur || typeof cur !== 'object' || seen.has(cur)) continue;
      seen.add(cur);
      staleLiveNodes.delete(cur);
      const kids = childrenOf(cur);
      for (let i = 0; i < kids.length; i += 1) stack.push(kids[i]);
    }
  }

  function markStaleSubtree(liveRoot) {
    if (!liveRoot || typeof liveRoot !== 'object') return;
    const seen = new Set();
    const stack = [liveRoot];
    while (stack.length > 0) {
      const cur = stack.pop();
      if (!cur || typeof cur !== 'object' || seen.has(cur)) continue;
      seen.add(cur);
      staleLiveNodes.add(cur);
      const kids = childrenOf(cur);
      for (let i = 0; i < kids.length; i += 1) stack.push(kids[i]);
    }
  }

  function mirrorChildren(liveParent, asmParent, affectedParents, dirtyMap) {
    const liveKids = collectMirrorChildren(liveParent);
    const desired = [];
    let changed = false;
    for (let i = 0; i < liveKids.length; i += 1) {
      const liveChild = liveKids[i];
      let asmChild = liveToAsm.get(liveChild);
      if (!asmChild || !nodesCompatible(liveChild, asmChild)) {
        // M995: element textContent/innerHTML/replaceChildren swaps in a brand-new
        // live text node while the previous live text node's asm mirror has just
        // been orphaned by this same mirrorChildren pass (its live counterpart is
        // no longer among liveKids). Reuse that orphaned asm text node for the new
        // text child (syncing its data via syncNodeState below) so asm node
        // identity stays stable across per-frame HUD textContent writes: runtime
        // layout / render-plan caches are keyed by asm node identity, and churning
        // a fresh asm text node every frame left captured layout lookups
        // (getLayoutBox on the previously captured node) returning null and the
        // text run falling back to the parent rect origin. Only reuse mirrors
        // whose live counterpart is detached, currently unpaired from this parent,
        // and not claimed by another live child in this pass.
        if ((asmChild && !nodesCompatible(liveChild, asmChild)) || !asmChild) {
          const reused = reuseOrphanedTextMirror(liveChild, asmParent, desired);
          if (reused) {
            asmChild = reused;
            const reusedChanges = syncNodeState(liveChild, asmChild);
            if (reusedChanges !== 0 && dirtyMap) recordMirrorDirty(dirtyMap, asmChild, reusedChanges, safeGet(liveChild, 'nodeType'));
            changed = true;
            desired.push(asmChild);
            continue;
          }
        }
        asmChild = createMirrorSubtree(liveChild);
        if (!asmChild) continue;
        changed = true;
      } else {
        // Reattaching an already-paired child whose live subtree mutated while
        // detached (or whose mirror was parked off-tree) must reconcile now:
        // the receiving parent's CHILD_LIST record carries no SUBTREE bit.
        const prevParent = safeGet(asmChild, 'parentNode');
        const needsHeal = prevParent !== asmParent || subtreeHasStaleLive(liveChild);
        if (needsHeal && dirtyMap && !healingLiveSubtrees.has(liveChild)) {
          healingLiveSubtrees.add(liveChild);
          try {
            syncSubtree(liveChild, asmChild, undefined, dirtyMap);
          } catch {
            // Hostile subtree: keep the reused mirror as-is.
          } finally {
            healingLiveSubtrees.delete(liveChild);
          }
          clearStaleSubtree(liveChild);
        }
      }
      desired.push(asmChild);
    }
    const current = childrenOf(asmParent);
    let same = current.length === desired.length;
    if (same) {
      for (let i = 0; i < desired.length; i += 1) {
        if (current[i] !== desired[i]) {
          same = false;
          break;
        }
      }
    }
    if (!same) {
      const keep = new Set(desired);
      for (let i = 0; i < current.length; i += 1) {
        if (!keep.has(current[i])) {
          safeSet(current[i], 'parentNode', null);
          if (affectedParents) affectedParents.add(asmParent);
        }
      }
      for (let i = 0; i < desired.length; i += 1) {
        const asmChild = desired[i];
        const previousParent = safeGet(asmChild, 'parentNode');
        if (previousParent && previousParent !== asmParent) {
          const prevKids = safeGet(previousParent, 'childNodes');
          if (Array.isArray(prevKids)) {
            const idx = prevKids.indexOf(asmChild);
            if (idx >= 0) prevKids.splice(idx, 1);
          }
          if (affectedParents) affectedParents.add(previousParent);
        }
        safeSet(asmChild, 'parentNode', asmParent);
      }
      safeSet(asmParent, 'childNodes', desired);
      changed = true;
    }
    return changed;
  }

  function recordMirrorDirty(dirtyMap, asmNode, changes, liveType, options) {
    if (!dirtyMap || !asmNode || !changes) return;
    const includeStructural = !options || options.structural !== false;
    markDirty(dirtyMap, asmNode, changes);
    if ((changes & STYLE_RELEVANT_CHANGES) !== 0) {
      markStyleDirty(asmNode);
      notePendingAffected(asmNode);
    }
    if (includeStructural && (changes & (DIRTY.CLASS | DIRTY.ATTR | DIRTY.PSEUDO_CLASS)) !== 0 && liveType === 1) {
      forwardStructural(dirtyMap, asmNode, 'state');
    }
    if (includeStructural && (changes & (DIRTY.CHILD_LIST | DIRTY.REMOVE)) !== 0 && (liveType === 1 || liveType === 9 || liveType === 11)) {
      forwardStructural(dirtyMap, asmNode, 'childlist');
    }
    if ((changes & DIRTY.TEXT) !== 0 && (asmType_isText(asmNode) || liveType === 1)) {
      notePendingAffected(asmNode);
      const parent = asmType_isText(asmNode) ? parentElementOf(asmNode) : asmNode;
      if (parent) {
        // STYLE-only mask recomputes the parent's own entry (e.g. :empty) without
        // invalidating every sibling subtree; children only follow if inheritance changed.
        markDirty(dirtyMap, parent, DIRTY.STYLE);
        markStyleDirty(parent);
        notePendingAffected(parent);
      }
    }
  }

  function syncSubtree(liveNode, asmNode, seen, dirtyMap) {
    if (!liveNode || !asmNode) return 0;
    const visited = seen || new Set();
    if (visited.has(liveNode)) return 0;
    visited.add(liveNode);
    const ownChanges = syncNodeState(liveNode, asmNode);
    let changes = ownChanges;
    staleLiveNodes.delete(liveNode);
    const liveType = safeGet(liveNode, 'nodeType');
    if (liveType !== 1 && liveType !== 9 && liveType !== 11) {
      if (ownChanges && dirtyMap) recordMirrorDirty(dirtyMap, asmNode, ownChanges, liveType);
      return ownChanges;
    }
    const affectedParents = dirtyMap ? new Set() : null;
    const kidsChanged = mirrorChildren(liveNode, asmNode, affectedParents, dirtyMap);
    if (kidsChanged) changes |= DIRTY.CHILD_LIST;
    if (kidsChanged) {
      markDirty(dirtyMap, asmNode, DIRTY.CHILD_LIST);
      markStyleDirty(asmNode);
      notePendingAffected(asmNode);
    }
    if (affectedParents) {
      for (const parent of affectedParents) {
        if (parent === asmNode) continue;
        markDirty(dirtyMap, parent, DIRTY.CHILD_LIST | DIRTY.REMOVE);
        markStyleDirty(parent);
        notePendingAffected(parent);
        if (liveType === 1 || safeGet(parent, 'nodeType') === 1) forwardStructural(dirtyMap, parent, 'childlist');
      }
    }
    const liveKids = collectMirrorChildren(liveNode);
    for (let i = 0; i < liveKids.length; i += 1) {
      const liveChild = liveKids[i];
      const asmChild = liveToAsm.get(liveChild);
      if (asmChild && safeGet(asmChild, 'parentNode') === asmNode) {
        const childChanges = syncSubtree(liveChild, asmChild, visited, dirtyMap);
        if (childChanges && (childChanges & SIBLING_AFFECTING_CHANGES) !== 0) {
          changes |= childChanges & SIBLING_AFFECTING_CHANGES;
        } else if (childChanges && (childChanges & DIRTY.STYLE) !== 0) {
          changes |= DIRTY.STYLE;
        }
      }
    }
    if (ownChanges && dirtyMap) recordMirrorDirty(dirtyMap, asmNode, ownChanges, liveType);
    return changes;
  }

  function syncWholeTree() {
    const dirtyMap = new Map();
    pairAll();
    const changes = syncSubtree(liveDoc, assemblyDoc, undefined, dirtyMap);
    for (const [node, mask] of dirtyMap.entries()) mergeDirtyEntry(bufferedDirty, node, mask);
    // A whole-tree pass reconciles every connected stale subtree; detached
    // subtrees keep their stale flags so a later reattach still heals.
    for (const liveNode of Array.from(staleLiveNodes)) {
      if (liveNode === liveDoc || isConnectedTo(liveNode, liveDoc)) staleLiveNodes.delete(liveNode);
    }
    stats.pairedNodes = paired;
    return changes !== 0;
  }

  // M995: find an orphaned asm text mirror under `asmParent` whose live
  // counterpart is detached from the live tree (or already claimed by another
  // live child) and re-pair it with `liveChild`. Returns the reused asm node
  // (already re-paired) or null. The caller syncs text data + dirty marks.
  function reuseOrphanedTextMirror(liveChild, asmParent, alreadyDesired) {
    if (!liveChild || safeGet(liveChild, 'nodeType') !== 3) return null;
    if (!asmParent || typeof asmParent !== 'object') return null;
    const claimed = alreadyDesired ? new Set(alreadyDesired) : new Set();
    const current = childrenOf(asmParent);
    for (let i = 0; i < current.length; i += 1) {
      const candidate = current[i];
      if (!candidate || typeof candidate !== 'object' || claimed.has(candidate)) continue;
      if (safeGet(candidate, 'nodeType') !== 3) continue;
      const candidateLive = asmToLive.get(candidate);
      if (!candidateLive || candidateLive === liveChild) continue;
      if (safeGet(candidateLive, 'parentNode') && isConnectedTo(candidateLive, liveDoc)) continue;
      // The orphan's live counterpart must no longer be a live child of the
      // paired live parent; otherwise it is a live sibling still to be placed.
      const liveParent = safeGet(liveChild, 'parentNode');
      const candidateParent = safeGet(candidateLive, 'parentNode');
      if (liveParent && candidateParent === liveParent) continue;
      pairNodes(liveChild, candidate);
      staleLiveNodes.delete(liveChild);
      if (candidateLive && typeof candidateLive === 'object') staleLiveNodes.delete(candidateLive);
      return candidate;
    }
    return null;
  }

  function resolveAssemblyNode(liveNode) {
    if (!liveNode || typeof liveNode !== 'object') return null;
    const direct = liveToAsm.get(liveNode) || null;
    if (direct) return direct;
    // M995: between-frame mapping reads (layout feedback getRect / input
    // hit-testing) query live nodes that were created after the last flush —
    // e.g. a HUD pill built by replaceChildren in the game loop. Returning
    // null here makes the layout provider fall through to stale captured
    // boxes / root fallback and hit-testing miss the node entirely, even
    // though the node is connected. Pair the connected subtree on demand
    // (mirroring children is idempotent and allocation-bounded by the
    // unflushed delta) so the mapping is never null for a connected node.
    // Dirty records are NOT consumed here: mirrorChildren without a dirtyMap
    // only creates/reattaches asm mirrors; the pending live dirty batch still
    // flushes on the next frame and forwards style/layout dirty.
    if (liveNode === liveDoc || isConnectedTo(liveNode, liveDoc)) {
      try {
        const paired = ensurePaired(liveNode);
        if (paired) return paired;
      } catch {
        // Hostile subtree: fall through to the null mapping.
      }
    }
    return null;
  }

  function resolveLiveNode(asmNode) {
    if (!asmNode || typeof asmNode !== 'object') return null;
    return asmToLive.get(asmNode) || null;
  }

  function ensurePaired(liveNode) {
    const direct = liveToAsm.get(liveNode);
    if (direct) return direct;
    let ancestor = safeGet(liveNode, 'parentNode') || null;
    const seen = new Set();
    let guard = 0;
    while (ancestor && typeof ancestor === 'object' && !seen.has(ancestor) && !liveToAsm.has(ancestor) && guard < 100000) {
      seen.add(ancestor);
      ancestor = safeGet(ancestor, 'parentNode') || null;
      guard += 1;
    }
    if (!ancestor) return null;
    const asmAncestor = liveToAsm.get(ancestor);
    if (!asmAncestor) return null;
    mirrorChildren(ancestor, asmAncestor);
    return liveToAsm.get(liveNode) || null;
  }

  function mergeDirtyEntry(map, asmNode, mask) {
    let effective = mask;
    if (typeof effective !== 'number' || !Number.isFinite(effective)) effective = null;
    else effective = effective | 0;
    if (!map.has(asmNode)) {
      map.set(asmNode, effective);
      return;
    }
    const prev = map.get(asmNode);
    if (prev === null || effective === null) map.set(asmNode, null);
    else map.set(asmNode, prev | effective);
  }

  function markDirty(map, asmNode, mask) {
    if (!asmNode || typeof asmNode !== 'object') return;
    mergeDirtyEntry(map, asmNode, mask);
  }

  function markStyleDirty(asmNode) {
    if (!asmNode || typeof asmNode !== 'object') return;
    styleEpoch += 1;
    dirtyStyleGen.set(asmNode, styleEpoch);
  }

  function resolverNeedsSiblingContext() {
    if (!resolverRef || typeof resolverRef !== 'object') return true;
    let cached = siblingContextCache.get(resolverRef);
    if (cached === undefined) {
      cached = rulesNeedSiblingContext(resolverRef);
      siblingContextCache.set(resolverRef, cached);
    }
    return cached;
  }

  function resolverNeedsHasContext() {
    if (!resolverRef || typeof resolverRef !== 'object') return true;
    let cached = hasContextCache.get(resolverRef);
    if (cached === undefined) {
      cached = rulesNeedHasContext(resolverRef);
      hasContextCache.set(resolverRef, cached);
    }
    return cached;
  }

  function notePendingAffected(asmNode) {
    if (asmNode && typeof asmNode === 'object') pendingAffected.add(asmNode);
  }

  function ancestorElements(asmNode, includeSelf) {
    const out = [];
    let cur = includeSelf ? asmNode : safeGet(asmNode, 'parentNode');
    const seen = new Set();
    while (cur && typeof cur === 'object' && !seen.has(cur)) {
      seen.add(cur);
      if (safeGet(cur, 'nodeType') === 1) out.push(cur);
      cur = safeGet(cur, 'parentNode') || null;
    }
    return out;
  }

  function parentElementOf(asmNode) {
    let cur = safeGet(asmNode, 'parentNode');
    const seen = new Set();
    while (cur && typeof cur === 'object' && !seen.has(cur)) {
      seen.add(cur);
      if (safeGet(cur, 'nodeType') === 1) return cur;
      cur = safeGet(cur, 'parentNode') || null;
    }
    return null;
  }

  function forwardStructural(dirty, asmNode, kind) {
    const parent = parentElementOf(asmNode);
    if (!parent) return;
    if (kind === 'childlist') {
      if (resolverNeedsSiblingContext()) {
        markDirty(dirty, parent, DIRTY.CHILD_LIST);
        markStyleDirty(parent);
        notePendingAffected(parent);
        stats.siblingInvalidations += 1;
      }
      if (resolverNeedsHasContext()) {
        for (const anc of ancestorElements(asmNode, false)) {
          markDirty(dirty, anc, DIRTY.CLASS);
          markStyleDirty(anc);
          notePendingAffected(anc);
          stats.siblingInvalidations += 1;
        }
      }
      return;
    }
    if (hasElementSibling(asmNode) && resolverNeedsSiblingContext()) {
      markDirty(dirty, parent, DIRTY.CLASS);
      markStyleDirty(parent);
      notePendingAffected(parent);
      stats.siblingInvalidations += 1;
    }
    if (resolverNeedsHasContext()) {
      for (const anc of ancestorElements(asmNode, false)) {
        markDirty(dirty, anc, DIRTY.CLASS);
        markStyleDirty(anc);
        notePendingAffected(anc);
        stats.siblingInvalidations += 1;
      }
    }
  }

  function detachAssemblyNode(asmNode, dirty) {
    const asmParent = safeGet(asmNode, 'parentNode');
    if (!asmParent) return;
    const siblings = safeGet(asmParent, 'childNodes');
    let removed = false;
    if (Array.isArray(siblings)) {
      const idx = siblings.indexOf(asmNode);
      if (idx >= 0) {
        const next = siblings.slice(0, idx).concat(siblings.slice(idx + 1));
        safeSet(asmParent, 'childNodes', next);
        removed = true;
      }
    }
    safeSet(asmNode, 'parentNode', null);
    if (removed || asmParent) {
      markDirty(dirty, asmParent, DIRTY.CHILD_LIST | DIRTY.REMOVE);
      markStyleDirty(asmParent);
      notePendingAffected(asmParent);
      forwardStructural(dirty, asmParent, 'childlist');
    }
  }

  function syncBatch(batch) {
    const records = Array.isArray(batch) ? batch : (batch ? [batch] : []);
    const dirty = new Map();
    let synced = 0;
    const createdBefore = stats.createdNodes;
    for (let i = 0; i < records.length; i += 1) {
      const record = records[i];
      if (!record || typeof record !== 'object') continue;
      let liveNode;
      let mask;
      try {
        const nodeProp = record.node;
        const targetProp = nodeProp === undefined || nodeProp === null ? record.target : undefined;
        const rawMask = typeof record.mask === 'number' && Number.isFinite(record.mask) ? (record.mask | 0) : null;
        if (nodeProp !== undefined && nodeProp !== null) {
          liveNode = nodeProp;
          mask = rawMask !== null ? rawMask : mutationRecordMaskOf(record);
        } else if (targetProp !== undefined && targetProp !== null) {
          mask = rawMask !== null ? rawMask : mutationRecordMaskOf(record);
          if (mask === null) continue;
          liveNode = targetProp;
        } else {
          liveNode = record;
          mask = rawMask;
        }
      } catch {
        continue;
      }
      if (!liveNode || typeof liveNode !== 'object') continue;
      const liveType = safeGet(liveNode, 'nodeType');
      if (typeof liveType !== 'number' || !Number.isFinite(liveType)) continue;
      let asmNode = liveToAsm.get(liveNode) || null;
      if (asmNode && liveNode !== liveDoc && liveType !== 11 && !isConnectedTo(liveNode, liveDoc)) {
        // The live subtree is currently off-document. Park its assembly mirror
        // (detaching only this node; descendants keep their internal pairing so
        // reattach can reconcile incrementally), sync its own state into the
        // retained mirror, and remember the whole live subtree as stale: the
        // CHILD_LIST record on the receiving parent later carries no SUBTREE
        // bit, so mirrorChildren must heal it then instead of reusing stale
        // styles/text/children. Never consume these records silently.
        markStaleSubtree(liveNode);
        detachAssemblyNode(asmNode, dirty);
        try {
          const detachedChanges = syncNodeState(liveNode, asmNode);
          if (detachedChanges !== 0) {
            markStyleDirty(asmNode);
            notePendingAffected(asmNode);
          }
        } catch {
          // Hostile detached node: stale flag still guarantees reattach heal.
        }
        synced += 1;
        continue;
      }
      if (!asmNode) {
        if (!isConnectedTo(liveNode, liveDoc)) continue;
        asmNode = ensurePaired(liveNode);
        if (!asmNode) continue;
      }
      const createdForRecord = stats.createdNodes;
      let ownChanges = 0;
      try {
        ownChanges = syncNodeState(liveNode, asmNode);
      } catch {
        ownChanges = 0;
      }
      let changes = ownChanges;
      const isContainer = liveType === 1 || liveType === 9 || liveType === 11;
      if (isContainer) {
        const childrenMayChange = mask === null || (mask & (DIRTY.CHILD_LIST | DIRTY.REMOVE | DIRTY.SUBTREE | DIRTY.TEXT)) !== 0;
        const affectedParents = new Set();
        if (childrenMayChange) {
          try {
            if (mirrorChildren(liveNode, asmNode, affectedParents, dirty)) changes |= DIRTY.CHILD_LIST;
          } catch {
            // Hostile child list: skip mirroring for this record.
          }
        }
        for (const prevParent of affectedParents) {
          if (prevParent === asmNode) continue;
          markDirty(dirty, prevParent, DIRTY.CHILD_LIST | DIRTY.REMOVE);
          markStyleDirty(prevParent);
          notePendingAffected(prevParent);
          forwardStructural(dirty, prevParent, 'childlist');
        }
        if (mask !== null && (mask & DIRTY.SUBTREE) !== 0) {
          try {
            const subChanges = syncSubtree(liveNode, asmNode, undefined, dirty);
            if (subChanges !== 0) changes |= DIRTY.SUBTREE;
            clearStaleSubtree(liveNode);
            // M995: syncSubtree's mirrorChildren heals + reattaches parked
            // asm mirrors (needsHeal) but only rewrites the asm child list
            // when order/content differs; the desired list built there is
            // what must land. If the parked mirrors were healed yet the asm
            // parent's childNodes still omit them (desired == current was
            // computed against a stale snapshot in nested healing), force
            // the parent child list to the live mirror order now.
            const liveKidsNow = collectMirrorChildren(liveNode);
            const desiredNow = [];
            let desiredOk = liveKidsNow.length > 0;
            for (let i = 0; i < liveKidsNow.length; i += 1) {
              const mapped = liveToAsm.get(liveKidsNow[i]);
              if (!mapped || !nodesCompatible(liveKidsNow[i], mapped)) { desiredOk = false; break; }
              desiredNow.push(mapped);
            }
            if (desiredOk) {
              const currentNow = childrenOf(asmNode);
              let sameNow = currentNow.length === desiredNow.length;
              if (sameNow) {
                for (let i = 0; i < desiredNow.length; i += 1) {
                  if (currentNow[i] !== desiredNow[i]) { sameNow = false; break; }
                }
              }
              if (!sameNow) {
                for (let i = 0; i < desiredNow.length; i += 1) {
                  const mapped = desiredNow[i];
                  const prevParent = safeGet(mapped, 'parentNode');
                  if (prevParent && prevParent !== asmNode) {
                    const prevKids = safeGet(prevParent, 'childNodes');
                    if (Array.isArray(prevKids)) {
                      const idx = prevKids.indexOf(mapped);
                      if (idx >= 0) prevKids.splice(idx, 1);
                    }
                  }
                  safeSet(mapped, 'parentNode', asmNode);
                }
                safeSet(asmNode, 'childNodes', desiredNow);
                changes |= DIRTY.CHILD_LIST;
                markDirty(dirty, asmNode, DIRTY.CHILD_LIST);
                markStyleDirty(asmNode);
                notePendingAffected(asmNode);
              }
            }
          } catch {
            // Hostile subtree: keep own/parent mirroring.
          }
        }
      }
      if (stats.createdNodes > createdForRecord) changes |= DIRTY.CHILD_LIST;
      const effectiveMask = mask === null ? (changes !== 0 ? (changes | DIRTY.SUBTREE) : null) : (mask | changes);
      markDirty(dirty, asmNode, effectiveMask);
      if (changes !== 0) {
        if ((changes & STYLE_RELEVANT_CHANGES) !== 0) {
          markStyleDirty(asmNode);
          notePendingAffected(asmNode);
        }
        if ((changes & (DIRTY.CLASS | DIRTY.ATTR | DIRTY.PSEUDO_CLASS)) !== 0 && liveType === 1) {
          forwardStructural(dirty, asmNode, 'state');
        }
        if ((changes & (DIRTY.CHILD_LIST | DIRTY.REMOVE)) !== 0 && isContainer) {
          forwardStructural(dirty, asmNode, 'childlist');
        }
        if ((changes & DIRTY.TEXT) !== 0) {
          notePendingAffected(asmNode);
          const parent = asmType_isText(asmNode) ? parentElementOf(asmNode) : asmNode;
          if (parent) {
            markDirty(dirty, parent, DIRTY.STYLE);
            markStyleDirty(parent);
            notePendingAffected(parent);
          }
        }
      }
      synced += 1;
    }
    stats.syncBatches += 1;
    stats.syncedRecords += synced;
    stats.pairedNodes = paired;
    const out = [];
    for (const [node, m] of dirty.entries()) out.push({ node, mask: m });
    return { records: out, count: out.length, synced, created: stats.createdNodes - createdBefore };
  }

  function asmType_isText(asmNode) {
    const t = safeGet(asmNode, 'nodeType');
    return t === 3 || t === 8;
  }

  function liveHasPendingDirty() {
    try {
      if (typeof liveDoc.hasPendingDirty === 'function' && liveDoc.hasPendingDirty()) return true;
    } catch {
      // Fall through to field probes.
    }
    const count = safeGet(liveDoc, 'dirtyPendingCount');
    if (typeof count === 'number' && count > 0) return true;
    const recs = safeGet(liveDoc, '_dirtyRecords');
    return Array.isArray(recs) && recs.length > 0;
  }

  function flushLiveDirty() {
    let batch = [];
    if (typeof liveDoc.flushDirtyBatch === 'function') {
      try {
        batch = liveDoc.flushDirtyBatch({ notify: false });
      } catch {
        batch = [];
      }
    }
    const hasBuffered = bufferedDirty.size > 0;
    if ((!Array.isArray(batch) || batch.length === 0) && !hasBuffered) {
      // No live records pending, but subtrees mutated while detached and have
      // since been reinserted without an intervening flush (records already
      // consumed). Heal ALL of them now so the frame forwards fresh
      // style/layout dirty for every reattached subtree in this one flush;
      // healing only the first left later subtrees stale (parked asm mirrors,
      // pre-detach text) for an extra frame. syncBatch re-syncs each heal
      // root's whole subtree and clears its stale flags, and mirrorChildren
      // reattaches the parked mirrors, so one SUBTREE pass per connected
      // stale root is sufficient and idempotent.
      const healBatch = [];
      const healParents = new Set();
      for (const liveNode of Array.from(staleLiveNodes)) {
        if (!liveNode || typeof liveNode !== 'object' || liveNode === liveDoc) continue;
        if (!isConnectedTo(liveNode, liveDoc)) continue;
        // Queue the receiving parent of the highest parked ancestor: a
        // subtree detached then mutated parks its asm mirror off-tree
        // (parentNode null) at the detach point, while the stale flags sit
        // on the mutated descendants (e.g. spans inside the parked root).
        // Syncing a stale descendant or the parked root alone never
        // reattaches the mirror; only the parked root's live parent's
        // mirrorChildren does. Walk up to the highest ancestor whose asm
        // mirror is parked and queue its parent (deduped per parent); that
        // parent's SUBTREE pass reattaches + heals the whole subtree. The
        // reinsert CHILD_LIST record that normally triggers this was
        // already drained externally, which is exactly this heal path.
        let parkedRoot = null;
        let cursor = liveNode;
        const cursorSeen = new Set();
        while (cursor && typeof cursor === 'object' && cursor !== liveDoc && !cursorSeen.has(cursor)) {
          cursorSeen.add(cursor);
          const cursorAsm = liveToAsm.get(cursor);
          if (cursorAsm && safeGet(cursorAsm, 'parentNode') === null) parkedRoot = cursor;
          cursor = safeGet(cursor, 'parentNode');
        }
        const parent = parkedRoot
          ? safeGet(parkedRoot, 'parentNode')
          : safeGet(liveNode, 'parentNode');
        const healTarget = parent && typeof parent === 'object' ? parent : liveNode;
        const healKey = healTarget === liveNode ? liveNode : healTarget;
        if (healParents.has(healKey)) continue;
        healParents.add(healKey);
        healBatch.push({ node: healTarget, mask: DIRTY.SUBTREE | DIRTY.CHILD_LIST });
      }
      if (healBatch.length === 0) return { records: [], count: 0, synced: 0, created: 0 };
      return syncBatch(healBatch);
    }
    const result = syncBatch(Array.isArray(batch) ? batch : []);
    if (hasBuffered) {
      const merged = new Map();
      for (const r of result.records) mergeDirtyEntry(merged, r.node, r.mask);
      for (const [node, m] of bufferedDirty.entries()) mergeDirtyEntry(merged, node, m);
      bufferedDirty.clear();
      result.records = [];
      for (const [node, m] of merged.entries()) result.records.push({ node, mask: m });
      result.count = result.records.length;
    }
    return result;
  }

  function pseudoStatesOf(asmNode) {
    const liveNode = asmNode && typeof asmNode === 'object' ? asmToLive.get(asmNode) : null;
    if (liveNode && liveNode._pseudo instanceof Set) return liveNode._pseudo;
    return null;
  }

  function applyStyleResult(result) {
    if (!result || typeof result !== 'object') return 0;
    const styles = result.styles;
    if (!styles || typeof styles.forEach !== 'function') return 0;
    let count = 0;
    styles.forEach((record, asmNode) => {
      if (!record || !asmNode || typeof asmNode !== 'object' || asmNode.nodeType !== 1) return;
      const liveNode = asmToLive.get(asmNode);
      if (!liveNode || liveNode.nodeType !== 1) return;
      if (liveNode.styleRecord !== record) liveNode.styleRecord = record;
      count += 1;
    });
    stats.styleRecords += count;
    return count;
  }

  function applyResolvedChain(resolverInstance, node) {
    const styles = resolverInstance && resolverInstance._styles
      ? resolverInstance._styles
      : (resolverRef && resolverRef._styles ? resolverRef._styles : null);
    if (!styles || typeof styles.get !== 'function') return;
    let cur = node;
    let guard = 0;
    while (cur && typeof cur === 'object' && guard < 100000) {
      if (cur.nodeType === 1) {
        const liveNode = asmToLive.get(cur);
        const record = styles.get(cur);
        if (liveNode && liveNode.nodeType === 1 && record !== undefined && record !== null && liveNode.styleRecord !== record) {
          liveNode.styleRecord = record;
        }
      }
      cur = cur.parentNode;
      guard += 1;
    }
  }

  function wrapResolverMethod(resolver, entry) {
    const original = resolver[entry.name];
    if (typeof original !== 'function') return null;
    const wrapped = function syncAwareResolverCall(...args) {
      const nextArgs = args.slice();
      while (nextArgs.length <= entry.optionsIndex) nextArgs.push(undefined);
      const baseOptions = nextArgs[entry.optionsIndex] && typeof nextArgs[entry.optionsIndex] === 'object'
        ? nextArgs[entry.optionsIndex]
        : {};
      const nextOptions = { ...baseOptions };
      if (nextOptions.pseudoStates === undefined || nextOptions.pseudoStates === null) {
        nextOptions.pseudoStates = pseudoStatesOf;
      }
      nextArgs[entry.optionsIndex] = nextOptions;
      const result = original.apply(this, nextArgs);
      if (entry.kind === 'result') {
        applyStyleResult(result);
      } else if (entry.kind === 'chain') {
        applyResolvedChain(this, nextArgs[0]);
      }
      return result;
    };
    return wrapped;
  }

  function attachResolver(resolver) {
    if (!resolver || typeof resolver !== 'object') return false;
    restoreResolver();
    resolverRef = resolver;
    let wrappedCount = 0;
    for (const entry of RESOLVER_METHODS) {
      const wrapped = wrapResolverMethod(resolver, entry);
      if (!wrapped) continue;
      const original = resolver[entry.name];
      try {
        resolver[entry.name] = wrapped;
      } catch {
        continue;
      }
      wrappedResolverMethods.push({ resolver, methodName: entry.name, original, wrapped });
      wrappedCount += 1;
    }
    stats.resolverWrapped = wrappedCount > 0;
    return wrappedCount > 0;
  }

  function restoreResolver() {
    for (let i = wrappedResolverMethods.length - 1; i >= 0; i -= 1) {
      const entry = wrappedResolverMethods[i];
      try {
        if (entry.resolver[entry.methodName] === entry.wrapped) {
          entry.resolver[entry.methodName] = entry.original;
        }
      } catch {
        // Best-effort restore.
      }
    }
    wrappedResolverMethods.length = 0;
    resolverRef = null;
    stats.resolverWrapped = false;
  }

  function relatedToTarget(dirtyNode, target) {
    if (!dirtyNode || !target) return false;
    if (pendingAffected.has(dirtyNode)) {
      let cur = target;
      const seen = new Set();
      while (cur && typeof cur === 'object' && !seen.has(cur)) {
        if (cur === dirtyNode) return true;
        seen.add(cur);
        cur = safeGet(cur, 'parentNode') || null;
      }
      const targetParent = parentElementOf(target);
      if (targetParent && dirtyNode === targetParent) return true;
      return false;
    }
    let cur = target;
    const seen = new Set();
    let guard = 0;
    while (cur && typeof cur === 'object' && !seen.has(cur) && guard < 100000) {
      if (cur === dirtyNode) return true;
      seen.add(cur);
      const parent = safeGet(cur, 'parentNode');
      const dirtyParent = safeGet(dirtyNode, 'parentNode');
      if (parent && dirtyParent === parent) return true;
      cur = parent || null;
      guard += 1;
    }
    return false;
  }

  function collectRelatedDirty(asmNode) {
    const targets = [];
    let maxGen = 0;
    if (dirtyStyleGen.size === 0) return { maxGen, targets };
    for (const [dirtyNode, gen] of dirtyStyleGen) {
      if (!relatedToTarget(dirtyNode, asmNode)) continue;
      targets.push(dirtyNode);
      if (gen > maxGen) maxGen = gen;
    }
    return { maxGen, targets };
  }

  /**
   * Return a StyleRecord that reflects the live node's current state, recomputing on
   * demand when the node (or a relevant ancestor/sibling) changed after the last style
   * resolution and before the next assembly frame.
   * @param {object} liveNode
   * @param {object|null} resolver
   * @param {{viewport?: object}} [resolveOptions]
   */
  function refreshLiveStyle(liveNode, resolver, resolveOptions = {}) {
    if (!liveNode || typeof liveNode !== 'object') return null;
    let asmNode = null;
    try {
      asmNode = liveToAsm.get(liveNode) || null;
    } catch {
      return null;
    }
    if (!asmNode && isConnectedTo(liveNode, liveDoc)) {
      asmNode = ensurePaired(liveNode);
    }
    if (!asmNode) return null;
    if (safeGet(liveNode, 'nodeType') !== 1) {
      if (asmType_isText(asmNode)) {
        try { syncNodeState(liveNode, asmNode); } catch { /* best effort */ }
      }
      const rec = safeGet(liveNode, 'styleRecord');
      return rec !== undefined && rec !== null ? rec : null;
    }
    const activeResolver = resolver && typeof resolver === 'object' ? resolver : resolverRef;
    const existingRecord = safeGet(liveNode, 'styleRecord');
    const hasRecord = existingRecord !== undefined && existingRecord !== null;

    let flushedRecords = [];
    if (bufferedDirty.size > 0 || liveHasPendingDirty()) {
      try {
        const flushed = flushLiveDirty();
        flushedRecords = flushed && Array.isArray(flushed.records) ? flushed.records : [];
        // Re-buffer so the next external flushLiveDirty() still forwards these
        // records to boot/runtime.handleDirty (refreshLiveStyle must never swallow
        // dirty records needed for the next frame's style/layout pass).
        for (const r of flushedRecords) {
          if (r && r.node) mergeDirtyEntry(bufferedDirty, r.node, r.mask);
        }
      } catch {
        flushedRecords = [];
      }
    }

    const invalidateTargets = new Set();
    for (const r of flushedRecords) {
      if (r && r.node && typeof r.node === 'object') invalidateTargets.add(r.node);
    }

    // Sync the queried node and its ancestor chain directly so unflushed duck-node
    // mutations (which never enqueue into liveDoc) also reflect on demand. On the
    // clean path (nothing pending, self unchanged) this stays allocation-free.
    let chainChanged = false;
    let selfChange = 0;
    try { selfChange = syncNodeState(liveNode, asmNode); } catch { selfChange = 0; }
    if (selfChange !== 0) {
      chainChanged = true;
      invalidateTargets.add(asmNode);
      markStyleDirty(asmNode);
      notePendingAffected(asmNode);
    }
    const relatedEarly = dirtyStyleGen.size === 0 ? { maxGen: 0, targets: [] } : collectRelatedDirty(asmNode);
    if (chainChanged || flushedRecords.length > 0 || relatedEarly.maxGen > 0 || !hasRecord || !activeResolver) {
      const chain = [];
      let cur = asmNode;
      const seenChain = new Set();
      let liveCur = liveNode;
      while (cur && typeof cur === 'object' && !seenChain.has(cur) && chain.length < 100000) {
        seenChain.add(cur);
        chain.push([liveCur, cur]);
        if (liveCur !== liveDoc) liveCur = safeGet(liveCur, 'parentNode') || null;
        cur = safeGet(cur, 'parentNode') || null;
      }
      for (let i = chain.length - 1; i >= 0; i -= 1) {
        const [lNode, aNode] = chain[i];
        if (!lNode || aNode === asmNode) continue;
        let ch = 0;
        try { ch = syncNodeState(lNode, aNode); } catch { ch = 0; }
        if (ch !== 0) {
          chainChanged = true;
          invalidateTargets.add(aNode);
          const parent = parentElementOf(aNode);
          if ((ch & (DIRTY.CLASS | DIRTY.ATTR | DIRTY.PSEUDO_CLASS | DIRTY.CHILD_LIST | DIRTY.TEXT)) !== 0 && parent) {
            invalidateTargets.add(parent);
          }
          markStyleDirty(aNode);
          notePendingAffected(aNode);
        }
      }
    }

    const related = collectRelatedDirty(asmNode);
    let gen = related.maxGen;
    const lastGen = refreshedStyleGen.get(asmNode) || 0;
    const needsRefresh = chainChanged || flushedRecords.length > 0 || gen > lastGen || !hasRecord;

    if (needsRefresh) {
      invalidateTargets.add(asmNode);
      for (const t of related.targets) invalidateTargets.add(t);
      for (const t of Array.from(invalidateTargets)) {
        if (pendingAffected.has(t)) {
          const parent = parentElementOf(t);
          if (parent) invalidateTargets.add(parent);
          if (resolverNeedsHasContext()) {
            for (const anc of ancestorElements(t, false)) invalidateTargets.add(anc);
          }
        }
      }
      if (activeResolver && typeof safeGet(activeResolver, 'invalidate') === 'function') {
        for (const target of invalidateTargets) {
          try {
            activeResolver.invalidate(target);
          } catch {
            // Best-effort cache invalidation.
          }
        }
      }
    }

    if (!activeResolver || typeof safeGet(activeResolver, 'resolveNode') !== 'function') {
      if (hasRecord) return existingRecord;
      const style = safeGet(liveNode, 'style');
      return style && typeof style === 'object' ? style : null;
    }
    let record = null;
    if (needsRefresh || !hasRecord) {
      try {
        record = activeResolver.resolveNode(asmNode, resolveOptions && typeof resolveOptions === 'object' ? resolveOptions : {});
      } catch {
        record = null;
      }
    }
    if (record !== null && record !== undefined) {
      safeSet(liveNode, 'styleRecord', record);
      refreshedStyleGen.set(asmNode, gen);
      stats.styleRefreshes += 1;
      return record;
    }
    if (hasRecord) return existingRecord;
    const style = safeGet(liveNode, 'style');
    return style && typeof style === 'object' ? style : null;
  }

  /** Styles were resolved by a successful assembly frame: pending refresh markers clear. */
  function markStylesResolved() {
    dirtyStyleGen.clear();
    pendingAffected.clear();
  }

  function dispose() {
    restoreResolver();
    liveToAsm = new WeakMap();
    asmToLive = new WeakMap();
    paired = 0;
    dirtyStyleGen.clear();
    pendingAffected.clear();
    bufferedDirty.clear();
    staleLiveNodes.clear();
    healingLiveSubtrees.clear();
    styleEpoch = 0;
    stats.pairedNodes = 0;
  }

  return {
    pairAll,
    syncWholeTree,
    syncBatch,
    flushLiveDirty,
    resolveAssemblyNode,
    resolveLiveNode,
    pseudoStatesOf,
    applyStyleResult,
    attachResolver,
    restoreResolver,
    refreshLiveStyle,
    markStylesResolved,
    dispose,
    pairedCount: () => paired,
    getStats: () => ({ ...stats, pairedNodes: paired }),
  };
}
