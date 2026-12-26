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
 * - consumes live document dirty batches (`{ node, mask }`) and mirrors attribute /
 *   class / inline-style / pseudo-state / text / child-list changes onto the paired
 *   assembly nodes, creating (cloned) assembly mirrors for nodes added after init;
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
 *   on-demand fresh `StyleRecord` for a live node between frames (inline `display:none`
 *   / `pointer-events:none` mutations are honored immediately).
 *
 * Pure JS: zero Node imports, zero bare host globals.
 */

import { DIRTY } from '../air-contracts/vnode-contract.mjs';
import { adoptInto } from '../air-vnode/nodes.mjs';

const REFLECTED_FIELDS = Object.freeze([
  '_value', '_checked', '_hidden', '_disabled', '_scrollLeft', '_scrollTop',
  '_imgComplete', '_naturalWidth', '_naturalHeight',
]);

const STYLE_RELEVANT_CHANGES = DIRTY.STYLE | DIRTY.CLASS | DIRTY.ATTR | DIRTY.PSEUDO_CLASS
  | DIRTY.CHILD_LIST | DIRTY.REMOVE | DIRTY.SUBTREE;
const SIBLING_AFFECTING_CHANGES = DIRTY.CLASS | DIRTY.ATTR | DIRTY.PSEUDO_CLASS;

const RESOLVER_METHODS = Object.freeze([
  { name: 'resolveTree', optionsIndex: 1, kind: 'result' },
  { name: 'resolveDirty', optionsIndex: 1, kind: 'result' },
  { name: 'resolveNode', optionsIndex: 1, kind: 'chain' },
  { name: 'resolvePseudo', optionsIndex: 2, kind: 'plain' },
  { name: 'getRootFontSize', optionsIndex: 1, kind: 'plain' },
]);

function tagLowerOf(node) {
  if (!node || typeof node !== 'object') return '';
  if (typeof node._tagLower === 'string' && node._tagLower) return node._tagLower.toLowerCase();
  return String(node.tagName || node.nodeName || '').toLowerCase();
}

function shouldMirror(node) {
  if (!node || typeof node !== 'object') return false;
  if (node.nodeType === 1) return tagLowerOf(node) !== 'style';
  return node.nodeType === 3 || node.nodeType === 8;
}

function nodesCompatible(liveNode, asmNode) {
  if (!liveNode || !asmNode || typeof liveNode !== 'object' || typeof asmNode !== 'object') return false;
  if (liveNode.nodeType !== asmNode.nodeType) return false;
  if (liveNode.nodeType === 1) return tagLowerOf(liveNode) === tagLowerOf(asmNode);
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
  if (!liveNode || typeof liveNode.cloneNode !== 'function') return null;
  return liveNode.cloneNode(true);
}

function removeStyleDescendants(node) {
  if (!node || !Array.isArray(node.childNodes)) return;
  let changed = false;
  const kept = [];
  for (let i = 0; i < node.childNodes.length; i += 1) {
    const child = node.childNodes[i];
    if (!shouldMirror(child)) {
      changed = true;
      continue;
    }
    removeStyleDescendants(child);
    kept.push(child);
  }
  if (changed || kept.length !== node.childNodes.length) {
    node.childNodes = kept;
    for (let i = 0; i < kept.length; i += 1) kept[i].parentNode = node;
  }
}

function adoptDocument(node, doc) {
  adoptInto(node, doc);
}

function isConnectedTo(node, root) {
  if (!node || !root) return false;
  let cur = node;
  let guard = 0;
  while (cur && guard < 100000) {
    if (cur === root) return true;
    cur = cur.parentNode;
    guard += 1;
  }
  return false;
}

function hasElementSibling(node) {
  const parent = node ? node.parentNode : null;
  if (!parent || !Array.isArray(parent.childNodes)) return false;
  for (let i = 0; i < parent.childNodes.length; i += 1) {
    const sibling = parent.childNodes[i];
    if (sibling && sibling !== node && sibling.nodeType === 1) return true;
  }
  return false;
}

function complexNeedsSiblingContext(complex) {
  if (!complex || typeof complex !== 'object') return false;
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
        if (simple.name === 'first-child' || simple.name === 'last-child' || simple.name === 'nth-child') return true;
        if (simple.name === 'not' && Array.isArray(simple.selectors)) {
          for (const inner of simple.selectors) {
            if (complexNeedsSiblingContext(inner)) return true;
          }
        }
      }
    }
  }
  return false;
}

function rulesNeedSiblingContext(resolver) {
  if (!resolver || typeof resolver !== 'object') return true;
  const ruleLists = [resolver._rules, resolver._pseudoRules];
  let sawAnyList = false;
  for (const rules of ruleLists) {
    if (!Array.isArray(rules)) continue;
    sawAnyList = true;
    for (const rule of rules) {
      const ast = rule && rule.ast;
      if (!ast) continue;
      const complexes = ast.kind === 'list' ? ast.selectors : (ast.kind === 'complex' ? [ast] : []);
      for (const complex of complexes || []) {
        if (complexNeedsSiblingContext(complex)) return true;
      }
    }
  }
  if (!sawAnyList) return true;
  return false;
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

  function pairSubtree(liveParent, asmParent) {
    const liveKids = Array.isArray(liveParent.childNodes) ? liveParent.childNodes : [];
    const asmKids = Array.isArray(asmParent.childNodes) ? asmParent.childNodes : [];
    let ai = 0;
    for (let i = 0; i < liveKids.length; i += 1) {
      const liveChild = liveKids[i];
      if (!shouldMirror(liveChild)) continue;
      let matchIndex = -1;
      for (let j = ai; j < asmKids.length; j += 1) {
        if (nodesCompatible(liveChild, asmKids[j])) {
          matchIndex = j;
          break;
        }
      }
      if (matchIndex < 0) continue;
      const asmChild = asmKids[matchIndex];
      ai = matchIndex + 1;
      pairNodes(liveChild, asmChild);
      if (liveChild.nodeType === 1) pairSubtree(liveChild, asmChild);
    }
  }

  function pairAll() {
    pairNodes(liveDoc, assemblyDoc);
    pairSubtree(liveDoc, assemblyDoc);
    stats.pairedNodes = paired;
    return paired;
  }

  function pairClonedSubtree(liveNode, asmNode) {
    pairNodes(liveNode, asmNode);
    if (liveNode.nodeType !== 1) return;
    const liveKids = (Array.isArray(liveNode.childNodes) ? liveNode.childNodes : []).filter(shouldMirror);
    const asmKids = Array.isArray(asmNode.childNodes) ? asmNode.childNodes : [];
    let j = 0;
    for (let i = 0; i < liveKids.length; i += 1) {
      const liveChild = liveKids[i];
      while (j < asmKids.length && !nodesCompatible(liveChild, asmKids[j])) j += 1;
      if (j >= asmKids.length) continue;
      const asmChild = asmKids[j];
      j += 1;
      pairClonedSubtree(liveChild, asmChild);
    }
  }

  function createMirrorSubtree(liveNode) {
    const clone = cloneNodeDeep(liveNode);
    if (!clone || typeof clone !== 'object') return null;
    removeStyleDescendants(clone);
    adoptDocument(clone, assemblyDoc);
    pairClonedSubtree(liveNode, clone);
    stats.createdNodes += 1;
    stats.pairedNodes = paired;
    return clone;
  }

  function styleDeclDiffers(liveNode, asmNode) {
    const liveEntries = styleEntriesOf(liveNode);
    if (liveEntries === null) return false;
    const asmEntries = styleEntriesOf(asmNode);
    return !styleEntriesEqual(liveEntries, asmEntries);
  }

  /**
   * Mirror a live node's own state onto its assembly counterpart.
   * @returns {number} DIRTY bitmask of the state categories that changed
   */
  function syncNodeState(liveNode, asmNode) {
    if (!liveNode || !asmNode || typeof liveNode !== 'object' || typeof asmNode !== 'object') return 0;
    let changes = 0;
    if (liveNode.nodeType === 1 && asmNode.nodeType === 1) {
      if (liveNode._attrs instanceof Map && asmNode._attrs instanceof Map) {
        if (!nonStyleAttrsEqual(liveNode._attrs, asmNode._attrs)) changes |= DIRTY.ATTR;
        if (!mapsEqual(liveNode._attrs, asmNode._attrs)) {
          asmNode._attrs.clear();
          for (const [key, value] of liveNode._attrs) asmNode._attrs.set(key, value);
        }
      }
      if (Array.isArray(liveNode._cls) && Array.isArray(asmNode._cls) && !arraysEqual(liveNode._cls, asmNode._cls)) {
        asmNode._cls = liveNode._cls.slice();
        changes |= DIRTY.CLASS;
      }
      if (styleDeclDiffers(liveNode, asmNode)) {
        const liveEntries = styleEntriesOf(liveNode);
        if (Array.isArray(liveEntries) && asmNode._styleDecl && typeof asmNode._styleDecl._replaceEntries === 'function') {
          asmNode._styleDecl._replaceEntries(liveEntries);
          changes |= DIRTY.STYLE;
        }
      }
      const livePseudo = pseudoSetOf(liveNode);
      if (livePseudo) {
        const asmPseudo = pseudoSetOf(asmNode);
        if (!asmPseudo || !setsEqual(livePseudo, asmPseudo)) {
          asmNode._pseudo = new Set(livePseudo);
          changes |= DIRTY.PSEUDO_CLASS;
        }
      }
      for (let i = 0; i < REFLECTED_FIELDS.length; i += 1) {
        const field = REFLECTED_FIELDS[i];
        if ((field in liveNode) && asmNode[field] !== liveNode[field]) {
          asmNode[field] = liveNode[field];
          changes |= DIRTY.ATTR;
        }
      }
    } else if ((liveNode.nodeType === 3 || liveNode.nodeType === 8)
      && asmNode.nodeType === liveNode.nodeType
      && asmNode._data !== liveNode._data) {
      asmNode._data = liveNode._data;
      changes |= DIRTY.TEXT;
    }
    return changes;
  }

  function mirrorChildren(liveParent, asmParent) {
    const liveKids = Array.isArray(liveParent.childNodes) ? liveParent.childNodes : [];
    const desired = [];
    let changed = false;
    for (let i = 0; i < liveKids.length; i += 1) {
      const liveChild = liveKids[i];
      if (!shouldMirror(liveChild)) continue;
      let asmChild = liveToAsm.get(liveChild);
      if (!asmChild || asmChild.nodeType !== liveChild.nodeType) {
        asmChild = createMirrorSubtree(liveChild);
        if (!asmChild) continue;
        changed = true;
      }
      desired.push(asmChild);
    }
    const current = Array.isArray(asmParent.childNodes) ? asmParent.childNodes : [];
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
      for (let i = 0; i < desired.length; i += 1) {
        const asmChild = desired[i];
        const previousParent = asmChild.parentNode;
        if (previousParent && previousParent !== asmParent && Array.isArray(previousParent.childNodes)) {
          const idx = previousParent.childNodes.indexOf(asmChild);
          if (idx >= 0) previousParent.childNodes.splice(idx, 1);
        }
        asmChild.parentNode = asmParent;
      }
      const keep = new Set(desired);
      for (let i = 0; i < current.length; i += 1) {
        if (!keep.has(current[i])) current[i].parentNode = null;
      }
      asmParent.childNodes = desired;
      changed = true;
    }
    return changed;
  }

  function syncSubtree(liveNode, asmNode) {
    if (!liveNode || !asmNode) return 0;
    let changes = syncNodeState(liveNode, asmNode);
    if (liveNode.nodeType !== 1 && liveNode.nodeType !== 9 && liveNode.nodeType !== 11) return changes;
    if (mirrorChildren(liveNode, asmNode)) changes |= DIRTY.CHILD_LIST;
    const liveKids = Array.isArray(liveNode.childNodes) ? liveNode.childNodes : [];
    for (let i = 0; i < liveKids.length; i += 1) {
      const liveChild = liveKids[i];
      if (!shouldMirror(liveChild)) continue;
      const asmChild = liveToAsm.get(liveChild);
      if (asmChild && asmChild.parentNode === asmNode) {
        const childChanges = syncSubtree(liveChild, asmChild);
        if (childChanges && (childChanges & SIBLING_AFFECTING_CHANGES) !== 0) {
          // Propagate sibling-affecting state changes of descendants through the record
          // node so a subtree sync still invalidates their sibling context.
          changes |= childChanges & SIBLING_AFFECTING_CHANGES;
        } else if (childChanges && (childChanges & DIRTY.STYLE) !== 0) {
          changes |= DIRTY.STYLE;
        }
      }
    }
    return changes;
  }

  function syncWholeTree() {
    pairAll();
    const changes = syncSubtree(liveDoc, assemblyDoc);
    stats.pairedNodes = paired;
    return changes !== 0;
  }

  function resolveAssemblyNode(liveNode) {
    if (!liveNode || typeof liveNode !== 'object') return null;
    return liveToAsm.get(liveNode) || null;
  }

  function resolveLiveNode(asmNode) {
    if (!asmNode || typeof asmNode !== 'object') return null;
    return asmToLive.get(asmNode) || null;
  }

  function ensurePaired(liveNode) {
    const direct = liveToAsm.get(liveNode);
    if (direct) return direct;
    let ancestor = liveNode.parentNode || null;
    let guard = 0;
    while (ancestor && !liveToAsm.has(ancestor) && guard < 100000) {
      ancestor = ancestor.parentNode || null;
      guard += 1;
    }
    if (!ancestor) return null;
    const asmAncestor = liveToAsm.get(ancestor);
    if (!asmAncestor) return null;
    mirrorChildren(ancestor, asmAncestor);
    return liveToAsm.get(liveNode) || null;
  }

  function markDirty(map, asmNode, mask) {
    if (!asmNode || typeof asmNode !== 'object') return;
    let effective = mask;
    if (typeof effective !== 'number' || !Number.isFinite(effective)) effective = null;
    if (map.has(asmNode)) {
      const prev = map.get(asmNode);
      if (prev === null || effective === null) map.set(asmNode, null);
      else map.set(asmNode, prev | effective);
    } else {
      map.set(asmNode, effective);
    }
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

  function syncBatch(batch) {
    const records = Array.isArray(batch) ? batch : (batch ? [batch] : []);
    const dirty = new Map();
    let synced = 0;
    const createdBefore = stats.createdNodes;
    for (let i = 0; i < records.length; i += 1) {
      const record = records[i];
      if (!record || typeof record !== 'object') continue;
      const liveNode = record.node !== undefined && record.node !== null ? record.node : record;
      if (!liveNode || typeof liveNode !== 'object' || typeof liveNode.nodeType !== 'number') continue;
      const mask = typeof record.mask === 'number' && Number.isFinite(record.mask) ? (record.mask | 0) : null;
      let asmNode = liveToAsm.get(liveNode) || null;
      if (!asmNode) {
        if (!isConnectedTo(liveNode, liveDoc)) continue;
        asmNode = ensurePaired(liveNode);
        if (!asmNode) continue;
      }
      const createdForRecord = stats.createdNodes;
      let changes = syncNodeState(liveNode, asmNode);
      if (liveNode.nodeType === 1 || liveNode.nodeType === 9 || liveNode.nodeType === 11) {
        const childrenMayChange = mask === null || (mask & (DIRTY.CHILD_LIST | DIRTY.REMOVE | DIRTY.SUBTREE | DIRTY.TEXT)) !== 0;
        if (childrenMayChange && mirrorChildren(liveNode, asmNode)) changes |= DIRTY.CHILD_LIST;
        if (mask !== null && (mask & DIRTY.SUBTREE) !== 0) {
          const subChanges = syncSubtree(liveNode, asmNode);
          // Descendant state changes inside a SUBTREE record are already covered by
          // resolveDirty invalidating this node's whole subtree; only mark the record as
          // changed when the node's own state/mirroring did not already classify it.
          if (subChanges !== 0 && changes === 0) changes |= DIRTY.SUBTREE;
        }
      }
      if (stats.createdNodes > createdForRecord) changes |= DIRTY.CHILD_LIST;
      markDirty(dirty, asmNode, mask);
      if (changes !== 0) {
        if ((changes & STYLE_RELEVANT_CHANGES) !== 0) markStyleDirty(asmNode);
        const siblingBits = changes & SIBLING_AFFECTING_CHANGES;
        if (siblingBits !== 0 && liveNode.nodeType === 1) {
          const parent = asmNode.parentNode;
          if (parent && parent.nodeType === 1 && hasElementSibling(asmNode) && resolverNeedsSiblingContext()) {
            // Sibling combinators / structural pseudo-classes depend on the state of
            // sibling elements; forward the parent so resolveDirty recomputes the whole
            // sibling context (including the changed node's own subtree).
            markDirty(dirty, parent, DIRTY.CLASS);
            stats.siblingInvalidations += 1;
          }
        }
      }
      synced += 1;
    }
    stats.syncBatches += 1;
    stats.syncedRecords += synced;
    stats.pairedNodes = paired;
    const out = [];
    for (const [node, mask] of dirty.entries()) out.push({ node, mask });
    return { records: out, count: out.length, synced, created: stats.createdNodes - createdBefore };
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
    if (!Array.isArray(batch) || batch.length === 0) {
      return { records: [], count: 0, synced: 0, created: 0 };
    }
    return syncBatch(batch);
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
    let cur = target;
    let guard = 0;
    while (cur && typeof cur === 'object' && guard < 100000) {
      if (cur === dirtyNode) return true;
      const parent = cur.parentNode;
      if (parent && dirtyNode.parentNode === parent) return true;
      cur = parent;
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
    const asmNode = liveToAsm.get(liveNode) || null;
    if (!asmNode) return null;
    if (liveNode.nodeType !== 1) {
      return liveNode.styleRecord !== undefined && liveNode.styleRecord !== null ? liveNode.styleRecord : null;
    }
    const activeResolver = resolver && typeof resolver === 'object' ? resolver : resolverRef;
    const hasRecord = liveNode.styleRecord !== undefined && liveNode.styleRecord !== null;
    let related = collectRelatedDirty(asmNode);
    let gen = related.maxGen;
    const lastGen = refreshedStyleGen.get(asmNode) || 0;
    if (gen <= lastGen && hasRecord) return liveNode.styleRecord;
    if (gen <= lastGen && !activeResolver) {
      if (hasRecord) return liveNode.styleRecord;
      return liveNode.style && typeof liveNode.style === 'object' ? liveNode.style : null;
    }
    let stateChange = 0;
    try {
      stateChange = syncNodeState(liveNode, asmNode);
    } catch {
      stateChange = 0;
    }
    if (stateChange !== 0) {
      markStyleDirty(asmNode);
      const refreshedRelated = collectRelatedDirty(asmNode);
      if (refreshedRelated.maxGen > gen) {
        gen = refreshedRelated.maxGen;
        for (const target of refreshedRelated.targets) {
          if (!related.targets.includes(target)) related.targets.push(target);
        }
      }
    }
    if (activeResolver && typeof activeResolver.invalidate === 'function') {
      for (let i = 0; i < related.targets.length; i += 1) {
        try {
          activeResolver.invalidate(related.targets[i]);
        } catch {
          // Best-effort cache invalidation.
        }
      }
      try {
        activeResolver.invalidate(asmNode);
      } catch {
        // Best-effort cache invalidation.
      }
    }
    let record = null;
    if (activeResolver && typeof activeResolver.resolveNode === 'function') {
      try {
        record = activeResolver.resolveNode(asmNode, resolveOptions && typeof resolveOptions === 'object' ? resolveOptions : {});
      } catch {
        record = null;
      }
    }
    if (record !== null && record !== undefined) {
      if (liveNode.styleRecord !== record) liveNode.styleRecord = record;
      refreshedStyleGen.set(asmNode, gen);
      stats.styleRefreshes += 1;
      return record;
    }
    refreshedStyleGen.set(asmNode, gen);
    if (hasRecord) return liveNode.styleRecord;
    return liveNode.style && typeof liveNode.style === 'object' ? liveNode.style : null;
  }

  /** Styles were resolved by a successful assembly frame: pending refresh markers clear. */
  function markStylesResolved() {
    dirtyStyleGen.clear();
  }

  function dispose() {
    restoreResolver();
    liveToAsm = new WeakMap();
    asmToLive = new WeakMap();
    paired = 0;
    dirtyStyleGen.clear();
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
