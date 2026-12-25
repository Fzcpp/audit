// Offline AOT conditional fragment-slot templates (M89).
// Pure data bundleEntry extension + pure string instantiation (zero HTML parsing at runtime).
// Wrap field contract: emptyHtml / beforeHtml / afterHtml / separator in the model ALWAYS hold
// plain decoded text. Instantiation emits them via escapeHtmlText(...), and matching compares
// them against entity-decoded parsed text, closing the instantiate -> parse -> match loop safely.

import {
  parseHtmlTemplate,
  escapeHtmlText,
  escapeHtmlAttr,
  VOID_TAGS,
} from './html-template-parser.mjs';
import { sha256Hex } from '../../src/reconcile/skeleton.mjs';

export const CONDITIONAL_BUNDLE_SCHEMA_VERSION = 'aot-conditional-bundle-1';

const RAW_TEXT_TAGS = new Set(['script', 'style']);
const MAX_INSTANCE_RENDER_DEPTH = 64;

function codeUnitCompare(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

function hasOwn(obj, key) {
  return obj !== null && obj !== undefined && Object.prototype.hasOwnProperty.call(obj, key);
}

function isObjectLike(value) {
  return value !== null && (typeof value === 'object' || typeof value === 'function');
}

function isSpaceCode(code) {
  return code === 32 || code === 9 || code === 10 || code === 13 || code === 12;
}

function lookupSlotValue(slotValues, descriptor) {
  if (slotValues === null || slotValues === undefined || !isObjectLike(slotValues)) return undefined;
  const idx = descriptor.slotIndex;
  if (Array.isArray(slotValues)) return idx < slotValues.length ? slotValues[idx] : undefined;
  if (slotValues instanceof Map) {
    if (slotValues.has(idx)) return slotValues.get(idx);
    if (descriptor.m0Index !== undefined && descriptor.m0Index !== null && slotValues.has(descriptor.m0Index)) {
      return slotValues.get(descriptor.m0Index);
    }
    if (descriptor.expr && slotValues.has(descriptor.expr)) return slotValues.get(descriptor.expr);
    return undefined;
  }
  if (hasOwn(slotValues, idx)) return slotValues[idx];
  if (descriptor.m0Index !== undefined && descriptor.m0Index !== null && hasOwn(slotValues, descriptor.m0Index)) {
    return slotValues[descriptor.m0Index];
  }
  if (descriptor.expr && hasOwn(slotValues, descriptor.expr)) return slotValues[descriptor.expr];
  return undefined;
}

function staticClassesOfParts(parts) {
  const set = new Set();
  let token = '';
  let tokenHasSlot = false;
  const flush = () => {
    if (!tokenHasSlot && token) set.add(token);
    token = '';
    tokenHasSlot = false;
  };
  for (const part of parts || []) {
    if (typeof part === 'string') {
      for (let i = 0; i < part.length; i += 1) {
        if (isSpaceCode(part.charCodeAt(i))) flush();
        else token += part[i];
      }
    } else {
      tokenHasSlot = true;
    }
  }
  flush();
  return Array.from(set).sort(codeUnitCompare);
}

function attrPartsOf(node, name) {
  for (const [attrName, parts] of node.attrs || []) {
    if (attrName === name) return parts;
  }
  return null;
}

function partsHaveSlot(parts) {
  for (const part of parts || []) {
    if (part && typeof part === 'object') return true;
  }
  return false;
}

function partsToPlainText(parts, slotDescriptors) {
  let out = '';
  for (const part of parts || []) {
    if (typeof part === 'string') out += part;
    else if (slotDescriptors && part.slotIndex !== undefined && slotDescriptors[part.slotIndex]) {
      const desc = slotDescriptors[part.slotIndex];
      if (desc.m0Index !== undefined && desc.m0Index !== null) out += `__M0_EXPR_${desc.m0Index}__`;
      else out += '${' + (desc.expr || '') + '}';
    } else if (part && part.slotIndex !== undefined) {
      out += `__SLOT_${part.slotIndex}__`;
    }
  }
  return out;
}

function staticTextOfTextNodes(nodes, childList, startChildIdx, endChildIdx) {
  let out = "";
  for (let i = startChildIdx; i < endChildIdx; i += 1) {
    const n = nodes[childList[i]];
    if (!n || n.tag !== "#text") continue;
    for (const part of n.textParts || []) {
      if (typeof part === "string") out += part;
    }
  }
  return out;
}

function computeShapeFromAst(nodes, rootIndices) {
  const serializeTag = (index) => {
    const node = nodes[index];
    if (node.tag === '#text') return '';
    const kids = (node.childIndices || []).filter((ci) => nodes[ci].tag !== '#text').map(serializeTag);
    return `${node.tag}(${kids.join(',')})`;
  };
  const serializeComp = (index) => {
    const node = nodes[index];
    if (node.tag === '#text') return '';
    const classes = staticClassesOfParts(attrPartsOf(node, 'class') || []);
    const tagPart = classes.length ? `${node.tag}.${classes.join('.')}` : node.tag;
    const kids = (node.childIndices || []).filter((ci) => nodes[ci].tag !== '#text').map(serializeComp);
    return `${tagPart}(${kids.join(',')})`;
  };
  const elemRoots = (rootIndices || []).filter((i) => nodes[i].tag !== '#text');
  const tagShapeKey = `root(${elemRoots.map(serializeTag).join(',')})`;
  const componentShapeSignature = `root(${elemRoots.map(serializeComp).join(',')})`;
  return {
    tagShapeKey,
    componentShapeKey: `cs_${sha256Hex(componentShapeSignature).slice(0, 16)}`,
    componentShapeSignature,
  };
}

function normalizeTemplateInput(input, options = {}) {
  if (typeof input === 'string') {
    const html = input.replace(/\r\n?/g, '\n');
    const parsed = parseHtmlTemplate(html, { exprs: Array.isArray(options.exprs) ? options.exprs : undefined });
    return {
      nodes: parsed.nodes,
      rootIndices: parsed.rootIndices,
      slots: parsed.slotDescriptors,
      tagShapeKey: parsed.tagShapeKey,
      componentShapeKey: parsed.componentShapeKey,
      componentShapeSignature: parsed.componentShapeSignature,
      sourceHtml: html,
      meta: {
        templateSourceId: options.templateSourceId || null,
        tagShapeKey: parsed.tagShapeKey,
        componentShapeKey: parsed.componentShapeKey,
        componentShapeSignature: parsed.componentShapeSignature,
      },
    };
  }
  if (!input || typeof input !== 'object') {
    throw new TypeError('template must be an HTML string, bundleEntry or parseHtmlTemplate result');
  }
  if (Array.isArray(input.nodes)) {
    const rootIndices = Array.isArray(input.roots) ? input.roots : input.rootIndices;
    const slots = Array.isArray(input.slots) ? input.slots : input.slotDescriptors;
    if (!Array.isArray(rootIndices) || !Array.isArray(slots)) {
      throw new TypeError('template entry must contain roots/rootIndices and slots/slotDescriptors arrays');
    }
    const metaIn = input.meta || {};
    let tagShapeKey = input.tagShapeKey || metaIn.tagShapeKey;
    let componentShapeKey = input.componentShapeKey || metaIn.componentShapeKey;
    let componentShapeSignature = input.componentShapeSignature || metaIn.componentShapeSignature;
    if (!tagShapeKey || !componentShapeKey) {
      const shape = computeShapeFromAst(input.nodes, rootIndices);
      tagShapeKey = tagShapeKey || shape.tagShapeKey;
      componentShapeKey = componentShapeKey || shape.componentShapeKey;
      componentShapeSignature = componentShapeSignature || shape.componentShapeSignature;
    }
    return {
      nodes: input.nodes.map(cloneAstNode),
      rootIndices: rootIndices.slice(),
      slots: slots.map((s) => ({ ...s })),
      tagShapeKey,
      componentShapeKey,
      componentShapeSignature,
      sourceHtml: typeof input.sourceHtml === 'string' ? input.sourceHtml : (input.meta && input.meta.sourceHtml) || null,
      meta: { ...metaIn },
    };
  }
  throw new TypeError('unsupported template input');
}

function cloneAstNode(node) {
  return {
    tag: node.tag,
    attrs: (node.attrs || []).map(([name, parts]) => [name, parts.map((p) => (typeof p === 'string' ? p : { type: 'slot', slotIndex: p.slotIndex }))]),
    parentIndex: node.parentIndex,
    childIndices: (node.childIndices || []).slice(),
    textParts: node.textParts ? node.textParts.map((p) => (typeof p === 'string' ? p : { type: 'slot', slotIndex: p.slotIndex })) : null,
    isTextOnly: Boolean(node.isTextOnly),
  };
}

function findTextSlotPartIndex(node, slotIndex) {
  const parts = node.textParts || [];
  for (let i = 0; i < parts.length; i += 1) {
    const p = parts[i];
    if (p && typeof p === 'object' && p.slotIndex === slotIndex) return i;
  }
  return -1;
}

function parentChildListOf(base, parentIndex) {
  if (parentIndex === -1 || parentIndex === null || parentIndex === undefined) return base.rootIndices;
  return base.nodes[parentIndex].childIndices || [];
}

function validateExplicitPlacement(placement, base, fragIndex, slotName) {
  const fail = (msg) => { throw new Error(`conditional slot "${slotName}" (${fragIndex}): ${msg}`); };
  if (placement.type === 'slot') {
    const { slotIndex, nodeIndex, partIndex } = placement;
    if (!Number.isInteger(slotIndex) || slotIndex < 0 || slotIndex >= base.slots.length) {
      fail(`explicit placement invalid slotIndex ${slotIndex} (template has ${base.slots.length} local slots)`);
    }
    const desc = base.slots[slotIndex];
    const node = base.nodes[nodeIndex];
    if (!Number.isInteger(nodeIndex) || !node || desc.nodeIndex !== nodeIndex || desc.attrName) {
      fail(`explicit placement slotIndex ${slotIndex} does not match node ${nodeIndex} text position`);
    }
    if (!Number.isInteger(partIndex) || partIndex < 0) {
      fail(`explicit placement invalid partIndex ${partIndex} for slot ${slotIndex}`);
    }
    const expectedPart = findTextSlotPartIndex(node, slotIndex);
    if (expectedPart === -1) fail(`slot ${slotIndex} not found in node ${nodeIndex} textParts`);
    if (partIndex !== expectedPart) fail(`invalid partIndex ${partIndex} for slot ${slotIndex} at node ${nodeIndex} (expected ${expectedPart})`);
    return { type: 'slot', slotIndex, nodeIndex, partIndex };
  }
  if (placement.type === 'childSpan') {
    const { parentIndex, startChildIdx, endChildIdx } = placement;
    if (!Number.isInteger(parentIndex) || (parentIndex !== -1 && (!base.nodes[parentIndex] || base.nodes[parentIndex].tag === '#text'))) {
      fail(`explicit placement invalid parentNodeIndex ${parentIndex}`);
    }
    const childList = parentChildListOf(base, parentIndex);
    if (!Number.isInteger(startChildIdx) || !Number.isInteger(endChildIdx)
      || startChildIdx < 0 || endChildIdx < startChildIdx || endChildIdx > childList.length) {
      fail(`explicit placement invalid childSpan ${startChildIdx}..${endChildIdx} (parent ${parentIndex} has ${childList.length} children)`);
    }
    return { type: 'childSpan', parentIndex, startChildIdx, endChildIdx };
  }
  if (placement.type === 'childIndex') {
    const { parentIndex, childIndex } = placement;
    if (!Number.isInteger(parentIndex) || (parentIndex !== -1 && (!base.nodes[parentIndex] || base.nodes[parentIndex].tag === '#text'))) {
      fail(`explicit placement invalid parentNodeIndex ${parentIndex}`);
    }
    const childList = parentChildListOf(base, parentIndex);
    if (!Number.isInteger(childIndex) || childIndex < 0 || childIndex > childList.length) {
      fail(`explicit placement childIndex ${childIndex} out of range 0..${childList.length}`);
    }
    return { type: 'childIndex', parentIndex, childIndex };
  }
  fail(`unknown placement type "${placement.type}"`);
  return placement;
}

function gapSpanForElementIndex(childList, nodes, elementIndex) {
  const elemPositions = [];
  for (let i = 0; i < childList.length; i += 1) {
    if (nodes[childList[i]].tag !== '#text') elemPositions.push(i);
  }
  const m = elemPositions.length;
  if (!Number.isInteger(elementIndex) || elementIndex < 0 || elementIndex > m) {
    throw new RangeError(`elementIndex ${elementIndex} out of range 0..${m} for conditional position`);
  }
  const startChildIdx = elementIndex === 0 ? 0 : elemPositions[elementIndex - 1] + 1;
  const endChildIdx = elementIndex === m ? childList.length : elemPositions[elementIndex];
  return { startChildIdx, endChildIdx };
}

function defaultParentNodeIndexForPosition(base, spec, position, fragIndex) {
  const explicit = spec.parentNodeIndex !== undefined ? spec.parentNodeIndex
    : position && position.parentNodeIndex !== undefined ? position.parentNodeIndex
      : spec.parent !== undefined && spec.parent !== null ? spec.parent
        : position && position.parent !== undefined && position.parent !== null ? position.parent
          : undefined;
  if (explicit !== undefined) {
    return explicit === 'root' ? -1 : Number(explicit);
  }
  const elemRoots = base.rootIndices.filter((ri) => base.nodes[ri].tag !== '#text');
  if (elemRoots.length !== 1) {
    throw new Error(`ambiguous parentNodeIndex for conditional slot ${fragIndex}: base template has ${elemRoots.length} root elements (expected 1); pass explicit position.parentNodeIndex (use -1 or "root" for document root)`);
  }
  return elemRoots[0];
}

function isTextOnlyLeafContainer(node) {
  return Boolean(node && node.tag !== '#text' && (node.childIndices || []).length === 0 && node.isTextOnly && Array.isArray(node.textParts));
}

function leafTextPartsNonEmpty(node) {
  if (!node || !Array.isArray(node.textParts)) return false;
  return partsToPlainText(node.textParts, null).length > 0 || partsHaveSlot(node.textParts);
}

function normalizePlacementForSlot(spec, base, fragIndex) {
  const position = spec.position && typeof spec.position === 'object' ? spec.position : null;
  const m0IndexCandidate = spec.m0Index !== undefined ? spec.m0Index
    : position && position.m0Index !== undefined ? position.m0Index : undefined;
  if (m0IndexCandidate !== undefined && m0IndexCandidate !== null) {
    const found = base.slots.find((d) => d.m0Index !== undefined && d.m0Index !== null && Number(d.m0Index) === Number(m0IndexCandidate));
    if (!found) throw new RangeError(`conditional slot ${fragIndex}: no template slot with m0Index ${m0IndexCandidate}`);
    const slotIndex = found.slotIndex;
    const node = base.nodes[found.nodeIndex];
    if (!node || found.attrName) throw new Error(`conditional slot ${fragIndex}: m0Index ${m0IndexCandidate} is an attribute slot`);
    const partIndex = findTextSlotPartIndex(node, slotIndex);
    return { type: 'slot', slotIndex, nodeIndex: found.nodeIndex, partIndex };
  }
  const slotIndexCandidate = spec.slotIndex !== undefined ? spec.slotIndex
    : spec.anchorSlotIndex !== undefined ? spec.anchorSlotIndex
      : position && position.slotIndex !== undefined ? position.slotIndex : undefined;

  if (slotIndexCandidate !== undefined && slotIndexCandidate !== null) {
    if (!Number.isInteger(slotIndexCandidate) || slotIndexCandidate < 0 || slotIndexCandidate >= base.slots.length) {
      throw new RangeError(`conditional slot ${fragIndex}: invalid slotIndex ${slotIndexCandidate} (template has ${base.slots.length} local slots; use m0Index option to address __M0_EXPR_n__ index)`);
    }
    const desc = base.slots[slotIndexCandidate];
    const nodeIndex = desc.nodeIndex;
    const node = base.nodes[nodeIndex];
    if (!node || desc.attrName) {
      throw new Error(`conditional slot ${fragIndex}: slotIndex ${slotIndexCandidate} is an attribute slot; conditional fragments require text/child position`);
    }
    const partIndex = findTextSlotPartIndex(node, slotIndexCandidate);
    if (partIndex === -1) {
      throw new Error(`conditional slot ${fragIndex}: slot ${slotIndexCandidate} not found in node ${nodeIndex} textParts`);
    }
    return { type: 'slot', slotIndex: slotIndexCandidate, nodeIndex, partIndex };
  }

  const parentIndex = defaultParentNodeIndexForPosition(base, spec, position, fragIndex);
  const parentNode = parentIndex === -1 ? null : base.nodes[parentIndex];
  if (parentIndex !== -1 && (!Number.isInteger(parentIndex) || !parentNode || parentNode.tag === '#text')) {
    throw new RangeError(`conditional slot ${fragIndex}: invalid parentNodeIndex ${parentIndex}`);
  }

  const beforeRaw = spec.beforeNodeIndex !== undefined ? spec.beforeNodeIndex
    : spec.beforeAnchor !== undefined ? spec.beforeAnchor
      : spec.anchor !== undefined && typeof spec.anchor !== 'string' ? spec.anchor
        : position && position.beforeNodeIndex !== undefined ? position.beforeNodeIndex
          : position && position.beforeAnchor !== undefined ? position.beforeAnchor
            : position && position.anchor !== undefined && typeof position.anchor !== 'string' ? position.anchor
              : undefined;
  if (beforeRaw !== undefined && beforeRaw !== null) {
    const beforeNodeIndex = typeof beforeRaw === 'object' && beforeRaw.nodeIndex !== undefined ? Number(beforeRaw.nodeIndex) : Number(beforeRaw);
    const target = base.nodes[beforeNodeIndex];
    if (!Number.isInteger(beforeNodeIndex) || !target) {
      throw new RangeError(`conditional slot ${fragIndex}: invalid beforeNodeIndex/beforeAnchor ${beforeRaw}`);
    }
    const pIdx = target.parentIndex === undefined || target.parentIndex === null ? -1 : target.parentIndex;
    const childList = parentChildListOf(base, pIdx);
    const childPos = childList.indexOf(beforeNodeIndex);
    if (childPos === -1) throw new Error(`beforeNodeIndex ${beforeNodeIndex} is not in parent childIndices`);
    if (target.tag === '#text') {
      return { type: 'childIndex', parentIndex: pIdx, childIndex: childPos };
    }
    let elemOrd = 0;
    for (let i = 0; i < childPos; i += 1) if (base.nodes[childList[i]].tag !== '#text') elemOrd += 1;
    const span = gapSpanForElementIndex(childList, base.nodes, elemOrd);
    return { type: 'childSpan', parentIndex: pIdx, startChildIdx: span.startChildIdx, endChildIdx: span.endChildIdx };
  }

  if ((position && position.childIndex !== undefined) || spec.childIndex !== undefined) {
    const childIndexRaw = position && position.childIndex !== undefined ? position.childIndex : spec.childIndex;
    const childIndex = Number(childIndexRaw);
    const childList = parentChildListOf(base, parentIndex);
    if (!Number.isInteger(childIndex) || childIndex < 0 || childIndex > childList.length) {
      throw new RangeError(`conditional slot ${fragIndex}: childIndex ${childIndexRaw} out of range 0..${childList.length}`);
    }
    return { type: 'childIndex', parentIndex, childIndex };
  }

  const elemIndexRaw = spec.elementIndex !== undefined ? spec.elementIndex
    : position && position.elementIndex !== undefined ? position.elementIndex
      : position && position.gap !== undefined ? position.gap
        : spec.gap !== undefined ? spec.gap
          : (typeof spec.position === 'number' ? spec.position : undefined);
  if (elemIndexRaw !== undefined) {
    const elementIndex = Number(elemIndexRaw);
    const childList = parentChildListOf(base, parentIndex);
    if (isTextOnlyLeafContainer(parentNode) && leafTextPartsNonEmpty(parentNode)) {
      throw new Error(`conditional slot ${fragIndex}: target parentNodeIndex ${parentIndex} (<${parentNode.tag}>) is a text-only leaf container with textParts/slots; use slotIndex or m0Index anchor instead of elementIndex so existing textParts are preserved`);
    }
    if (childList.length === 0) {
      if (elementIndex !== 0) throw new RangeError(`elementIndex ${elementIndex} out of range on leaf parent ${parentIndex}`);
      return { type: 'childSpan', parentIndex, startChildIdx: 0, endChildIdx: 0 };
    }
    const span = gapSpanForElementIndex(childList, base.nodes, elementIndex);
    return { type: 'childSpan', parentIndex, startChildIdx: span.startChildIdx, endChildIdx: span.endChildIdx };
  }

  throw new Error(`conditional slot ${fragIndex} ("${spec.name || ''}"): missing position (provide slotIndex, m0Index, position, beforeNodeIndex/beforeAnchor, or parentNodeIndex+childIndex)`);
}

function pushToken(tokens, token) {
  if (typeof token === 'string') {
    if (!token) return;
    if (tokens.length > 0 && typeof tokens[tokens.length - 1] === 'string') tokens[tokens.length - 1] += token;
    else tokens.push(token);
  } else {
    tokens.push(token);
  }
}

function makeTextPlanItem(parts, modeCode) {
  const segs = [];
  const cleanParts = [];
  for (const part of parts) {
    if (typeof part === 'string') {
      if (!part) continue;
      cleanParts.push(part);
      segs.push({ v: part, e: modeCode === 1 ? part : escapeHtmlText(part) });
    } else {
      const sp = { type: 'slot', slotIndex: part.slotIndex };
      cleanParts.push(sp);
      segs.push({ s: part.slotIndex, k: modeCode === 1 ? 'r' : 't' });
    }
  }
  if (cleanParts.length === 0) return null;
  return { t: 'text', m: modeCode, segs, parts: cleanParts };
}

function pushPlanItem(out, item) {
  if (!item) return;
  if (item.t === 'text') {
    if (out.length > 0 && out[out.length - 1].t === 'text' && out[out.length - 1].m === item.m) {
      const prev = out[out.length - 1];
      for (const part of item.parts) {
        if (typeof part === 'string' && prev.parts.length > 0 && typeof prev.parts[prev.parts.length - 1] === 'string') {
          prev.parts[prev.parts.length - 1] += part;
        } else {
          prev.parts.push(typeof part === 'string' ? part : { type: 'slot', slotIndex: part.slotIndex });
        }
      }
      for (const seg of item.segs) {
        if (seg.v !== undefined && prev.segs.length > 0 && prev.segs[prev.segs.length - 1].v !== undefined) {
          prev.segs[prev.segs.length - 1].v += seg.v;
          prev.segs[prev.segs.length - 1].e += seg.e;
        } else {
          prev.segs.push({ ...seg });
        }
      }
      return;
    }
    out.push({ t: 'text', m: item.m, segs: item.segs.map((s) => ({ ...s })), parts: item.parts.map((p) => (typeof p === 'string' ? p : { type: 'slot', slotIndex: p.slotIndex })) });
    return;
  }
  out.push(item);
}

function compileElementShells(nodes) {
  const openTokens = new Array(nodes.length).fill(null);
  const closeTags = new Array(nodes.length).fill('');
  for (let i = 0; i < nodes.length; i += 1) {
    const node = nodes[i];
    if (node.tag === '#text') continue;
    const tokens = [];
    pushToken(tokens, `<${node.tag}`);
    for (const [name, parts] of node.attrs || []) {
      pushToken(tokens, ` ${name}="`);
      for (const part of parts) {
        if (typeof part === 'string') pushToken(tokens, escapeHtmlAttr(part));
        else tokens.push(['a', part.slotIndex]);
      }
      pushToken(tokens, '"');
    }
    pushToken(tokens, '>');
    openTokens[i] = tokens;
    closeTags[i] = VOID_TAGS.has(node.tag) ? '' : `</${node.tag}>`;
  }
  return { openTokens, closeTags };
}

function buildPlansForAst(base, placements) {
  const { nodes, rootIndices } = base;
  const { openTokens, closeTags } = compileElementShells(nodes);
  const childPlans = new Array(nodes.length).fill(null);
  const slotAnchorsByNode = new Map();
  const spansByParent = new Map();
  const childIndexByParent = new Map();

  for (let f = 0; f < placements.length; f += 1) {
    const p = placements[f];
    if (p.type === 'slot') {
      let map = slotAnchorsByNode.get(p.nodeIndex);
      if (!map) {
        map = new Map();
        slotAnchorsByNode.set(p.nodeIndex, map);
      }
      if (map.has(p.partIndex)) {
        throw new Error(`multiple conditional fragment slots bound to same text slot at node ${p.nodeIndex} part ${p.partIndex}; declare one fragment slot with multiple variantTemplates instead`);
      }
      map.set(p.partIndex, f);
    } else if (p.type === 'childSpan') {
      const childList = parentChildListOf(base, p.parentIndex);
      for (let k = p.startChildIdx; k < p.endChildIdx; k += 1) {
        const n = nodes[childList[k]];
        if (n && n.tag !== '#text') {
          throw new Error(`childSpan placement for fragment ${f} overlaps fixed element child ${childList[k]}`);
        }
        if (n && partsHaveSlot(n.textParts || [])) {
          throw new Error(`childSpan placement for fragment ${f} would replace dynamic text slot in gap; use slotIndex or m0Index anchor instead`);
        }
      }
      let list = spansByParent.get(p.parentIndex);
      if (!list) {
        list = [];
        spansByParent.set(p.parentIndex, list);
      }
      for (const existing of list) {
        if (p.startChildIdx < existing.endChildIdx && existing.startChildIdx < p.endChildIdx
          || (p.startChildIdx === p.endChildIdx && p.startChildIdx >= existing.startChildIdx && p.startChildIdx < existing.endChildIdx)) {
          throw new Error('overlapping childSpan conditional positions on same parent');
        }
      }
      list.push({ startChildIdx: p.startChildIdx, endChildIdx: p.endChildIdx, fragIndex: f });
      list.sort((a, b) => a.startChildIdx - b.startChildIdx || a.fragIndex - b.fragIndex);
    } else if (p.type === 'childIndex') {
      let list = childIndexByParent.get(p.parentIndex);
      if (!list) {
        list = [];
        childIndexByParent.set(p.parentIndex, list);
      }
      list.push({ childIndex: p.childIndex, fragIndex: f });
    }
  }

  const emitTextPartsInto = (parts, modeCode, out, nodeIndex) => {
    const anchors = nodeIndex !== undefined ? slotAnchorsByNode.get(nodeIndex) : null;
    let run = [];
    const flush = () => {
      if (run.length === 0) return;
      const item = makeTextPlanItem(run, modeCode);
      run = [];
      pushPlanItem(out, item);
    };
    for (let i = 0; i < parts.length; i += 1) {
      if (anchors && anchors.has(i)) {
        flush();
        pushPlanItem(out, { t: 'frag', f: anchors.get(i) });
      } else {
        run.push(parts[i]);
      }
    }
    flush();
  };

  const pushChildListRange = (childList, fromIdx, toIdx, parentRaw, out) => {
    for (let k = fromIdx; k < toIdx; k += 1) {
      const ci = childList[k];
      if (nodes[ci].tag === '#text') emitTextPartsInto(nodes[ci].textParts || [''], parentRaw ? 1 : 0, out, ci);
      else pushPlanItem(out, { t: 'el', n: ci });
    }
  };

  const buildChildItemsForList = (parentIndex, childList, parentRaw) => {
    const spans = spansByParent.get(parentIndex) || [];
    const inserts = childIndexByParent.get(parentIndex) || [];
    const insertsByPos = new Map();
    for (const ins of inserts.slice().sort((a, b) => a.fragIndex - b.fragIndex)) {
      if (!insertsByPos.has(ins.childIndex)) insertsByPos.set(ins.childIndex, []);
      insertsByPos.get(ins.childIndex).push(ins.fragIndex);
      for (const sp of spans) {
        if (ins.childIndex > sp.startChildIdx && ins.childIndex < sp.endChildIdx) {
          throw new Error('childIndex insertion cannot point inside a childSpan replaced by another conditional fragment');
        }
      }
    }

    const out = [];
    const spanByStart = new Map();
    for (const sp of spans) {
      if (sp.startChildIdx === sp.endChildIdx) {
        // Empty span is a point insertion at childList index startChildIdx (do NOT consume childList[k]).
        if (!insertsByPos.has(sp.startChildIdx)) insertsByPos.set(sp.startChildIdx, []);
        insertsByPos.get(sp.startChildIdx).push(sp.fragIndex);
      } else {
        spanByStart.set(sp.startChildIdx, sp);
      }
    }

    let k = 0;
    while (k <= childList.length) {
      const nonEmptySpan = spanByStart.get(k);
      const pointInserts = insertsByPos.has(k) ? insertsByPos.get(k).slice().sort((a, b) => a - b) : [];
      for (const fi of pointInserts) pushPlanItem(out, { t: 'frag', f: fi });
      if (k === childList.length) break;
      if (nonEmptySpan) {
        pushPlanItem(out, { t: 'frag', f: nonEmptySpan.fragIndex });
        k = nonEmptySpan.endChildIdx;
        continue;
      }
      pushChildListRange(childList, k, k + 1, parentRaw, out);
      k += 1;
    }
    return out;
  };

  const visitElement = (index) => {
    const node = nodes[index];
    const parentRaw = RAW_TEXT_TAGS.has(node.tag);
    const childList = node.childIndices || [];
    let items = [];
    if (childList.length === 0) {
      // Leaf textParts container: always preserve textParts (with any inline slot anchors),
      // never drop base text or slot parts. childSpan on non-empty textParts was already rejected.
      emitTextPartsInto(node.textParts || [''], parentRaw ? 1 : 0, items, index);
      const emptySpans = (spansByParent.get(index) || []).slice().sort((a, b) => a.fragIndex - b.fragIndex);
      for (const sp of emptySpans) pushPlanItem(items, { t: 'frag', f: sp.fragIndex });
      const inserts = (childIndexByParent.get(index) || []).slice().sort((a, b) => a.fragIndex - b.fragIndex);
      for (const ins of inserts) pushPlanItem(items, { t: 'frag', f: ins.fragIndex });
    } else {
      items = buildChildItemsForList(index, childList, parentRaw);
    }
    childPlans[index] = items;
    for (const item of items) {
      if (item.t === 'el') visitElement(item.n);
    }
  };

  const rootPlan = buildChildItemsForList(-1, rootIndices, false);
  for (const item of rootPlan) {
    if (item.t === 'el') visitElement(item.n);
  }
  for (let i = 0; i < nodes.length; i += 1) {
    if (nodes[i].tag !== '#text' && childPlans[i] === null) visitElement(i);
  }

  return { rootPlan, childPlans, openTokens, closeTags };
}

function defaultVariantKeyFromAst(ast, index) {
  const elemRoots = ast.rootIndices.filter((ri) => ast.nodes[ri].tag !== '#text');
  if (elemRoots.length === 1) {
    const node = ast.nodes[elemRoots[0]];
    const classes = staticClassesOfParts(attrPartsOf(node, 'class') || []);
    return classes.length ? `${node.tag}.${classes.join('.')}` : node.tag;
  }
  if (elemRoots.length > 1) return elemRoots.map((ri) => ast.nodes[ri].tag).join('+');
  return `variant-${index}`;
}

function normalizeVariantInput(raw, index) {
  if (typeof raw === 'string') {
    return { key: null, input: raw, exprs: null, label: null };
  }
  if (!raw || typeof raw !== 'object') {
    throw new TypeError(`variantTemplates[${index}] must be a template string or template object`);
  }
  const isTemplateObject = typeof raw.key === 'string'
    && (raw.template !== undefined || raw.html !== undefined || raw.entry !== undefined || raw.bundleEntry !== undefined || Array.isArray(raw.nodes) || raw.source !== undefined);
  if (isTemplateObject || (raw.key !== undefined && (raw.template !== undefined || raw.html !== undefined || raw.entry !== undefined || raw.bundleEntry !== undefined))) {
    const tplInput = raw.template !== undefined ? raw.template
      : raw.html !== undefined ? raw.html
        : raw.entry !== undefined ? raw.entry
          : raw.bundleEntry !== undefined ? raw.bundleEntry
            : raw.source;
    return { key: raw.key !== undefined && raw.key !== null ? String(raw.key) : null, input: tplInput, exprs: raw.exprs || null, label: raw.label || null };
  }
  return { key: null, input: raw, exprs: null, label: null };
}

function compileVariantTemplate(raw, index, usedKeys) {
  const norm = normalizeVariantInput(raw, index);
  const ast = normalizeTemplateInput(norm.input, { exprs: norm.exprs || undefined });
  let key = norm.key || defaultVariantKeyFromAst(ast, index);
  if (usedKeys.has(key)) {
    if (norm.key) throw new Error(`duplicate variant key "${key}" in conditional slot variantTemplates`);
    let n = 2;
    while (usedKeys.has(`${key}~${n}`)) n += 1;
    key = `${key}~${n}`;
  }
  usedKeys.add(key);
  const plans = buildPlansForAst(ast, []);
  return {
    key,
    label: norm.label,
    tagShapeKey: ast.tagShapeKey,
    componentShapeKey: ast.componentShapeKey,
    sourceHtml: ast.sourceHtml || renderAstTemplateSource(ast.nodes, ast.rootIndices),
    nodes: ast.nodes,
    roots: ast.rootIndices,
    rootIndices: ast.rootIndices,
    slots: ast.slots,
    rootPlan: plans.rootPlan,
    childPlans: plans.childPlans,
    openTokens: plans.openTokens,
    closeTags: plans.closeTags,
  };
}

function renderAstTemplateSource(nodes, rootIndices) {
  const renderNode = (index) => {
    const node = nodes[index];
    if (node.tag === '#text') {
      return (node.textParts || []).map((p) => (typeof p === 'string' ? escapeHtmlText(p) : `__M0_EXPR_${p.slotIndex}__`)).join('');
    }
    const attrs = (node.attrs || []).map(([name, parts]) => ` ${name}="${parts.map((p) => (typeof p === 'string' ? escapeHtmlAttr(p) : `__M0_EXPR_${p.slotIndex}__`)).join('')}"`).join('');
    if (VOID_TAGS.has(node.tag)) return `<${node.tag}${attrs}>`;
    const inner = node.childIndices && node.childIndices.length > 0
      ? node.childIndices.map(renderNode).join('')
      : (node.textParts || []).map((p) => (typeof p === 'string' ? (RAW_TEXT_TAGS.has(node.tag) ? p : escapeHtmlText(p)) : `__M0_EXPR_${p.slotIndex}__`)).join('');
    return `<${node.tag}${attrs}>${inner}</${node.tag}>`;
  };
  return rootIndices.map(renderNode).join('');
}


function getBundleMeta(baseAst) {
  const m = baseAst.meta || {};
  return {
    templateSourceId: m.templateSourceId !== undefined ? m.templateSourceId : null,
    file: m.file !== undefined ? m.file : null,
    line: m.line !== undefined ? m.line : null,
    col: m.col !== undefined ? m.col : null,
    fragmentKind: m.fragmentKind !== undefined ? m.fragmentKind : null,
    skeletonElementCount: baseAst.nodes.filter((n) => n.tag !== '#text').length,
    slotTotal: baseAst.slots.length,
    slotCounts: {
      TextSlot: baseAst.slots.filter((s) => s.m0aSlotType === 'TextSlot').length,
      AttrSlot: baseAst.slots.filter((s) => s.m0aSlotType === 'AttrSlot').length,
      ClassSlot: baseAst.slots.filter((s) => s.m0aSlotType === 'ClassSlot').length,
      StyleSlot: baseAst.slots.filter((s) => s.m0aSlotType === 'StyleSlot').length,
      FragmentSlot: baseAst.slots.filter((s) => s.m0aSlotType === 'FragmentSlot').length,
    },
    tagShapeKey: baseAst.tagShapeKey,
    componentShapeKey: baseAst.componentShapeKey,
    componentShapeSignature: baseAst.componentShapeSignature || null,
    parentTemplateSourceId: m.parentTemplateSourceId !== undefined ? m.parentTemplateSourceId : null,
  };
}

function buildConditionalModel(baseInput, slotSpecs, options = {}) {
  if (!Array.isArray(slotSpecs)) throw new TypeError('conditionalSlots must be an array');
  const baseAst = normalizeTemplateInput(baseInput, { exprs: options.exprs, templateSourceId: options.templateSourceId });
  const placements = [];
  const conditionalSlots = [];
  const usedSlotNames = new Set();

  for (let i = 0; i < slotSpecs.length; i += 1) {
    const rawSpec = slotSpecs[i] || {};
    if (!rawSpec || typeof rawSpec !== 'object') throw new TypeError(`conditionalSlots[${i}] must be an object`);
    const name = rawSpec.name !== undefined && rawSpec.name !== null ? String(rawSpec.name) : `frag${i}`;
    if (usedSlotNames.has(name)) throw new Error(`duplicate conditional slot name "${name}"`);
    if (/^\d+$/.test(name)) throw new Error(`conditional slot name "${name}" must not be purely numeric (numeric keys address base slotIndex)`);
    usedSlotNames.add(name);

    let placement = rawSpec.placement && rawSpec.placement.type
      ? validateExplicitPlacement(rawSpec.placement, baseAst, i, name)
      : normalizePlacementForSlot(rawSpec, baseAst, i);
    // Wrap fields (emptyHtml / beforeHtml / afterHtml / separator) ALWAYS store plain decoded text.
    // On emit they are escaped with escapeHtmlText(...); callers wanting HTML child markup must use variantTemplates.
    const defaultWrap = { beforeHtml: '', afterHtml: '', emptyHtml: '' };
    if (placement.type === 'childSpan') {
      const childList = parentChildListOf(baseAst, placement.parentIndex);
      const gapText = staticTextOfTextNodes(baseAst.nodes, childList, placement.startChildIdx, placement.endChildIdx);
      defaultWrap.beforeHtml = gapText;
      defaultWrap.afterHtml = '';
      defaultWrap.emptyHtml = gapText;
    }
    placements.push(placement);

    const variantInputs = Array.isArray(rawSpec.variantTemplates)
      ? rawSpec.variantTemplates
      : Array.isArray(rawSpec.variants) ? rawSpec.variants : [];
    if (variantInputs.length === 0) {
      throw new Error(`conditional slot "${name}" must declare at least one entry in variantTemplates`);
    }
    const usedKeys = new Set();
    const variants = variantInputs.map((v, vi) => compileVariantTemplate(v, vi, usedKeys));

    const maxCount = rawSpec.maxCount !== undefined
      ? Number(rawSpec.maxCount)
      : rawSpec.repeat === true ? 8 : 1;
    if (!Number.isInteger(maxCount) || maxCount < 1 || maxCount > 10000) {
      throw new RangeError(`conditional slot "${name}" maxCount must be an integer between 1 and 10000 (got ${maxCount})`);
    }

    const minCount = rawSpec.minCount !== undefined ? Number(rawSpec.minCount) : 0;
    if (typeof rawSpec.minCount === 'boolean' || !Number.isInteger(minCount) || minCount < 0 || minCount > maxCount) {
      throw new RangeError(`conditional slot "${name}" minCount must be an integer between 0 and maxCount (${maxCount}) (got ${minCount})`);
    }
    conditionalSlots.push({
      index: i,
      name,
      maxCount,
      minCount,
      position: placement.type === 'slot' ? { slotIndex: placement.slotIndex } : placement.type === 'childSpan'
        ? { parentNodeIndex: placement.parentIndex, startChildIdx: placement.startChildIdx, endChildIdx: placement.endChildIdx }
        : { parentNodeIndex: placement.parentIndex, childIndex: placement.childIndex },
      placement,
      emptyHtml: typeof rawSpec.emptyHtml === 'string' ? rawSpec.emptyHtml : defaultWrap.emptyHtml,
      beforeHtml: typeof rawSpec.beforeHtml === 'string' ? rawSpec.beforeHtml : defaultWrap.beforeHtml,
      afterHtml: typeof rawSpec.afterHtml === 'string' ? rawSpec.afterHtml : defaultWrap.afterHtml,
      separator: typeof rawSpec.separator === 'string' ? rawSpec.separator : '',
      variants,
    });
  }

  const plans = buildPlansForAst(baseAst, placements);
  const baseSlotsMeta = baseAst.slots.map((s) => ({ ...s }));
  const baseSlotIndices = baseSlotsMeta.map((s) => s.slotIndex);

  const schemaDescriptor = {
    baseTagShapeKey: baseAst.tagShapeKey,
    baseComponentShapeKey: baseAst.componentShapeKey,
    slots: conditionalSlots.map((s) => ({
      name: s.name,
      maxCount: s.maxCount,
      placement: s.placement,
      variants: s.variants.map((v) => ({ key: v.key, componentShapeKey: v.componentShapeKey, tagShapeKey: v.tagShapeKey })),
    })),
  };
  const conditionalShapeSignature = JSON.stringify(schemaDescriptor);
  const conditionalShapeKey = `cond_${sha256Hex(conditionalShapeSignature).slice(0, 16)}`;

  const meta = {
    ...getBundleMeta(baseAst),
    ...(options.meta || {}),
    tagShapeKey: baseAst.tagShapeKey,
    componentShapeKey: baseAst.componentShapeKey,
    conditionalShapeKey,
  };

  const model = {
    schemaVersion: CONDITIONAL_BUNDLE_SCHEMA_VERSION,
    bundleSchemaVersion: 'aot-template-bundle-1',
    kind: 'aot-conditional-template-entry',
    nodes: baseAst.nodes,
    roots: baseAst.rootIndices,
    rootIndices: baseAst.rootIndices,
    slots: baseSlotsMeta,
    slotDescriptors: baseSlotsMeta,
    baseSlotIndices,
    meta,
    conditionalShapeKey,
    baseShapeKey: baseAst.componentShapeKey,
    baseComponentShapeKey: baseAst.componentShapeKey,
    baseTagShapeKey: baseAst.tagShapeKey,
    conditional: {
      schemaVersion: CONDITIONAL_BUNDLE_SCHEMA_VERSION,
      wrapEncoding: 'plain-text-escaped-on-emit',
      conditionalShapeKey,
      conditionalShapeSignature,
      baseTagShapeKey: baseAst.tagShapeKey,
      baseComponentShapeKey: baseAst.componentShapeKey,
      rootPlan: plans.rootPlan,
      childPlans: plans.childPlans,
      openTokens: plans.openTokens,
      closeTags: plans.closeTags,
      slots: conditionalSlots,
    },
  };
  if (baseAst.sourceHtml) model.sourceHtml = baseAst.sourceHtml;
  return model;
}

function findVariantIndex(slotModel, selector) {
  if (selector === null || selector === undefined || selector === false) return -1;
  if (selector === true) return 0;
  if (typeof selector === 'number' && Number.isInteger(selector)) {
    if (slotModel.maxCount > 1) return -2;
    if (selector >= 0 && selector < slotModel.variants.length) return selector;
    throw new RangeError(`variant index ${selector} out of range for conditional slot "${slotModel.name}" (${slotModel.variants.length} variants)`);
  }
  const str = String(selector);
  for (let i = 0; i < slotModel.variants.length; i += 1) {
    if (slotModel.variants[i].key === str) return i;
  }
  if (/^\d+$/.test(str)) {
    const idx = Number(str);
    if (idx >= 0 && idx < slotModel.variants.length) return idx;
  }
  throw new Error(`unknown variant "${str}" for conditional slot "${slotModel.name}" (known: ${slotModel.variants.map((v) => v.key).join(', ')})`);
}

function selectSubValuesForInstance(rawInstanceValues, instanceIndex, isMultiInstance) {
  if (rawInstanceValues === undefined || rawInstanceValues === null) return undefined;
  if (!isMultiInstance) return rawInstanceValues;
  if (Array.isArray(rawInstanceValues)) {
    const item = rawInstanceValues[instanceIndex];
    if (item === undefined) return undefined;
    if (item !== null && typeof item === 'object') return item;
    return [item];
  }
  if (rawInstanceValues instanceof Map && rawInstanceValues.has(instanceIndex)) {
    return rawInstanceValues.get(instanceIndex);
  }
  return rawInstanceValues;
}

function setOwnValue(obj, key, value) {
  Object.defineProperty(obj, key, { value, enumerable: true, writable: true, configurable: true });
}

function normalizeSlotSelections(model, slotValues, variantSelection) {
  const cond = model && model.conditional;
  if (!cond || !Array.isArray(cond.slots)) {
    throw new TypeError('model is not a conditional template model (missing model.conditional.slots)');
  }
  const perSlotInstances = new Array(cond.slots.length);
  const isMapSel = variantSelection instanceof Map;
  const isArrSel = Array.isArray(variantSelection);
  if (variantSelection !== undefined && variantSelection !== null && !isMapSel && !isArrSel && typeof variantSelection !== 'object') {
    throw new TypeError('variantSelection must be an object map ({ [slotName]: null | variantKey }), Map or array');
  }
  if (isArrSel && variantSelection.length > cond.slots.length) {
    throw new RangeError(`variantSelection array length ${variantSelection.length} exceeds conditional slot count ${cond.slots.length}`);
  }
  if (isMapSel) {
    const known = new Set(cond.slots.map((s) => s.name));
    for (const key of variantSelection.keys()) {
      if (!known.has(key)) throw new Error(`unknown conditional slot "${String(key)}" in variantSelection (known: ${cond.slots.map((s) => s.name).join(', ')})`);
    }
  } else if (!isArrSel && variantSelection !== undefined && variantSelection !== null) {
    const known = new Set(cond.slots.map((s) => s.name));
    for (const key of Object.keys(variantSelection)) {
      if (!known.has(key)) throw new Error(`unknown conditional slot "${key}" in variantSelection (known: ${cond.slots.map((s) => s.name).join(', ')})`);
    }
  }

  for (let fi = 0; fi < cond.slots.length; fi += 1) {
    const slotModel = cond.slots[fi];
    let rawSel;
    if (isArrSel) rawSel = variantSelection[fi];
    else if (isMapSel) rawSel = variantSelection.get(slotModel.name);
    else if (variantSelection !== undefined && variantSelection !== null) rawSel = hasOwn(variantSelection, slotModel.name) ? variantSelection[slotModel.name] : undefined;

    if (rawSel !== undefined && rawSel !== null && typeof rawSel === 'object' && !Array.isArray(rawSel) && !isMapSel && hasOwn(rawSel, 'variant')) {
      rawSel = rawSel.variant;
    } else if (rawSel !== undefined && rawSel !== null && typeof rawSel === 'object' && !Array.isArray(rawSel) && hasOwn(rawSel, 'count') && slotModel.maxCount > 1) {
      rawSel = rawSel.count;
    }

    const selectors = [];
    if (rawSel === undefined || rawSel === null || rawSel === false) {
      // zero instances
    } else if (Array.isArray(rawSel)) {
      for (const item of rawSel) {
        if (item === null || item === undefined || item === false) continue;
        selectors.push(item);
      }
    } else if (typeof rawSel === 'number') {
      if (!Number.isInteger(rawSel) || rawSel < 0) {
        throw new RangeError(`numeric variantSelection for "${slotModel.name}" must be a non-negative integer`);
      }
      if (slotModel.maxCount > 1) {
        for (let k = 0; k < rawSel; k += 1) selectors.push(slotModel.variants[0].key);
      } else {
        selectors.push(rawSel);
      }
    } else {
      selectors.push(rawSel);
    }

    if (selectors.length > slotModel.maxCount) {
      throw new RangeError(`variantSelection for "${slotModel.name}" selects ${selectors.length} instances, exceeding maxCount ${slotModel.maxCount}`);
    }
    if (selectors.length < slotModel.minCount) {
      throw new RangeError(`variantSelection for "${slotModel.name}" selects ${selectors.length} instances, below minCount ${slotModel.minCount}`);
    }

    const rawFragValues = slotValues === undefined || slotValues === null || !isObjectLike(slotValues)
      ? undefined
      : slotValues instanceof Map ? slotValues.get(slotModel.name) : hasOwn(slotValues, slotModel.name) ? slotValues[slotModel.name] : undefined;
    const instances = [];
    const isMulti = selectors.length > 1;
    for (let j = 0; j < selectors.length; j += 1) {
      const vIdx = findVariantIndex(slotModel, selectors[j]);
      const resolvedVIdx = vIdx === -2 ? 0 : vIdx;
      let subVals = selectSubValuesForInstance(rawFragValues, j, isMulti);
      if (subVals !== undefined && subVals !== null && typeof subVals !== 'object' && slotModel.variants[resolvedVIdx].slots.length === 1) {
        subVals = [subVals];
      }
      instances.push({ variantIndex: resolvedVIdx, subValues: subVals });
    }
    perSlotInstances[fi] = instances;
  }
  return perSlotInstances;
}

// ---------------------------------------------------------------------------
// Shared logical token model used by BOTH instantiateConditionalTemplate (render)
// and matchConditionalHtml (pattern matching). Zero HTML parsing at instantiation.
//
// Logical runtime tokens (created per call, never stored in model JSON):
//   { t: 'text', segs: [ { v, e } | { s, k, sc } ] }  -- contiguous text run (adjacent texts merged)
//   { t: 'el', tag, attrs, openTokens, closeTag, childItems } -- element node with child token list
//   { t: 'frag', f }                                  -- unexpanded conditional slot (match mode only)
//
// Wrap strings (emptyHtml / beforeHtml / afterHtml / separator) are stored as plain
// decoded text in the model and emitted through escapeHtmlText. When matching, they
// are compared against parsed (entity-decoded) text content, so round-trip is exact.

function appendTextSegs(out, segs, scopeIdx, isRaw) {
  if (!segs || segs.length === 0) return;
  const mapped = [];
  for (const seg of segs) {
    if (seg.v !== undefined) mapped.push({ v: seg.v, e: seg.e });
    else mapped.push({ s: seg.s, k: seg.k, sc: scopeIdx });
  }
  mergeTextToken(out, mapped);
}

function appendPlainWrapText(out, plainText) {
  const text = String(plainText == null ? '' : plainText);
  if (!text) return;
  mergeTextToken(out, [{ v: text, e: escapeHtmlText(text) }]);
}

function mergeTextToken(out, newSegs) {
  if (newSegs.length === 0) return;
  let prev = out.length > 0 && out[out.length - 1].t === 'text' ? out[out.length - 1] : null;
  if (!prev) {
    prev = { t: 'text', segs: [] };
    out.push(prev);
  }
  for (const seg of newSegs) {
    if (seg.v !== undefined && prev.segs.length > 0 && prev.segs[prev.segs.length - 1].v !== undefined) {
      const last = prev.segs[prev.segs.length - 1];
      last.v += seg.v;
      last.e += seg.e;
    } else {
      prev.segs.push({ ...seg });
    }
  }
  // Drop text tokens whose parts are entirely empty static strings (no slots).
  if (prev.segs.length === 0 || prev.segs.every((s) => s.v !== undefined && s.v === '')) {
    out.pop();
  }
}

function cloneAttrPartsForScope(attrs, scopeIdx) {
  return (attrs || []).map(([name, parts]) => [
    name,
    parts.map((p) => (typeof p === 'string' ? p : { s: p.slotIndex, sc: scopeIdx })),
  ]);
}

function appendChildTokens(out, planItems, scopeMeta, scopeIdx, ctx, depth, mode) {
  if (!planItems || planItems.length === 0) return;
  for (let i = 0; i < planItems.length; i += 1) {
    const item = planItems[i];
    if (item.t === 'text') {
      appendTextSegs(out, item.segs || [], scopeIdx, item.m === 1);
    } else if (item.t === 'el') {
      const idx = item.n;
      out.push({
        t: 'el',
        n: idx,
        tag: scopeMeta.nodes[idx].tag,
        attrs: cloneAttrPartsForScope(scopeMeta.nodes[idx].attrs, scopeIdx),
        openTokens: scopeMeta.openTokens[idx],
        closeTag: scopeMeta.closeTags[idx],
        scopeMeta,
        scopeIdx,
      });
    } else if (item.t === 'frag') {
      if (mode === 'render') {
        appendFragTokens(out, item.f, ctx.perSlotInstances[item.f] || [], ctx, depth + 1, 'render');
      } else {
        out.push({ t: 'frag', f: item.f });
      }
    }
  }
}

function appendFragTokens(out, fragIndex, instances, ctx, depth, mode) {
  if (depth > MAX_INSTANCE_RENDER_DEPTH) throw new Error('conditional fragment recursion depth exceeded');
  const slotModel = ctx.model.conditional.slots[fragIndex];
  if (!instances || instances.length === 0) {
    appendPlainWrapText(out, slotModel.emptyHtml || '');
    return;
  }
  appendPlainWrapText(out, slotModel.beforeHtml || '');
  for (let j = 0; j < instances.length; j += 1) {
    if (j > 0) appendPlainWrapText(out, slotModel.separator || '');
    const inst = instances[j];
    const variant = slotModel.variants[inst.variantIndex];
    const vScopeMeta = {
      nodes: variant.nodes,
      slots: variant.slots,
      childPlans: variant.childPlans,
      openTokens: variant.openTokens,
      closeTags: variant.closeTags,
    };
    appendChildTokens(out, variant.rootPlan, vScopeMeta, inst.scopeIdx, ctx, depth, mode);
  }
  appendPlainWrapText(out, slotModel.afterHtml || '');
}

function materializeChildTokens(tok, ctx, mode) {
  if (tok.childItems) return tok.childItems;
  const out = [];
  appendChildTokens(out, tok.scopeMeta.childPlans[tok.n] || [], tok.scopeMeta, tok.scopeIdx, ctx, 1, mode);
  tok.childItems = out;
  return out;
}

function renderScopeSlotValue(seg, ctx) {
  const scopeInfo = ctx.scopes[seg.sc];
  const desc = scopeInfo.slots[seg.s] || { slotIndex: seg.s };
  let v = lookupSlotValue(scopeInfo.slotValues, desc);
  if (v === undefined && scopeInfo.fallbackSource) {
    const fb = scopeInfo.fallbackSource;
    if (desc.expr && hasOwn(fb, desc.expr)) v = fb[desc.expr];
    else if (seg.sc === 0 && (Array.isArray(fb) || fb instanceof Map || hasOwn(fb, seg.s))) v = lookupSlotValue(fb, desc);
  }
  if (seg.k === 'r') return v === null || v === undefined ? '' : String(v);
  return escapeHtmlText(v === undefined ? '' : v);
}

function renderTokenArray(tokens, slotDescriptors, valueSource, fallbackSource) {
  let out = '';
  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i];
    if (typeof tok === 'string') {
      out += tok;
    } else {
      const kind = tok[0];
      const slotIndex = tok[1];
      const desc = slotDescriptors[slotIndex] || { slotIndex };
      let v = lookupSlotValue(valueSource, desc);
      if (v === undefined && fallbackSource !== null && fallbackSource !== undefined) {
        if (desc.expr && hasOwn(fallbackSource, desc.expr)) v = fallbackSource[desc.expr];
      }
      if (kind === 'a') out += escapeHtmlAttr(v === undefined ? '' : v);
      else if (kind === 'r') out += v === null || v === undefined ? '' : String(v);
      else out += escapeHtmlText(v === undefined ? '' : v);
    }
  }
  return out;
}

function renderLogicalTokensToHtml(tokens, ctx) {
  const chunks = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i];
    if (tok.t === 'text') {
      for (const seg of tok.segs) {
        chunks.push(seg.v !== undefined ? seg.e : renderScopeSlotValue(seg, ctx));
      }
    } else if (tok.t === 'el') {
      chunks.push(renderTokenArray(tok.openTokens, ctx.scopes[tok.scopeIdx].slots, ctx.scopes[tok.scopeIdx].slotValues, ctx.scopes[0].fallbackSource));
      const kids = materializeChildTokens(tok, ctx, 'render');
      chunks.push(renderLogicalTokensToHtml(kids, ctx));
      chunks.push(tok.closeTag);
    } else {
      throw new Error('unexpanded fragment token during render');
    }
  }
  return chunks.join('');
}

/**
 * Instantiate a compiled conditional template model by pure string concatenation.
 * Zero HTML parsing at runtime: uses precompiled childPlans/openTokens and shared
 * logical token expansion. Wrap strings are plain text and escaped via escapeHtmlText.
 */
export function instantiateConditionalTemplate(model, slotValues, variantSelection) {
  const perSlotInstances = normalizeSlotSelections(model, slotValues, variantSelection);
  const cond = model.conditional;
  const ctx = {
    model,
    perSlotInstances,
    scopes: [{ slots: model.slots, slotValues: slotValues || null, fallbackSource: slotValues || null, scopeTag: 'B' }],
  };
  for (let fi = 0; fi < perSlotInstances.length; fi += 1) {
    for (const inst of perSlotInstances[fi]) {
      inst.scopeIdx = ctx.scopes.length;
      ctx.scopes.push({
        slots: cond.slots[fi].variants[inst.variantIndex].slots,
        slotValues: inst.subValues || null,
        fallbackSource: slotValues || null,
        scopeTag: `F${fi}V${inst.variantIndex}`,
      });
    }
  }
  const tokens = [];
  appendChildTokens(tokens, cond.rootPlan, {
    nodes: model.nodes,
    slots: model.slots,
    childPlans: cond.childPlans,
    openTokens: cond.openTokens,
    closeTags: cond.closeTags,
  }, 0, ctx, 0, 'render');
  return renderLogicalTokensToHtml(tokens, ctx);
}

/**
 * Render expanded HTML for a conditional model. Alias wrapper around instantiateConditionalTemplate.
 */
export function renderConditionalHtml(model, values, variant) {
  return instantiateConditionalTemplate(model, values, variant);
}

function computeExpandedShapeKeysFromInstances(model, perSlotInstances, depth = 0) {
  if (depth > MAX_INSTANCE_RENDER_DEPTH) throw new Error('conditional fragment recursion depth exceeded');
  const cond = model.conditional;

  const itemElementShapes = (items, scope) => {
    const tagShapes = [];
    const compShapes = [];
    for (const item of items || []) {
      if (item.t === 'el') {
        const idx = item.n;
        const node = scope.nodes[idx];
        const kids = itemElementShapes(scope.childPlans[idx] || [], scope);
        tagShapes.push(`${node.tag}(${kids.tagShapes.join(',')})`);
        const classes = staticClassesOfParts(attrPartsOf(node, 'class') || []);
        const tagPart = classes.length ? `${node.tag}.${classes.join('.')}` : node.tag;
        compShapes.push(`${tagPart}(${kids.compShapes.join(',')})`);
      } else if (item.t === 'frag') {
        const instances = perSlotInstances[item.f] || [];
        for (const inst of instances) {
          const v = cond.slots[item.f].variants[inst.variantIndex];
          const subScope = { nodes: v.nodes, childPlans: v.childPlans };
          const vs = itemElementShapes(v.rootPlan, subScope);
          tagShapes.push(...vs.tagShapes);
          compShapes.push(...vs.compShapes);
        }
      }
    }
    return { tagShapes, compShapes };
  };

  const baseScope = { nodes: model.nodes, childPlans: cond.childPlans };
  const top = itemElementShapes(cond.rootPlan, baseScope);
  const tagShapeKey = `root(${top.tagShapes.join(',')})`;
  const componentShapeSignature = `root(${top.compShapes.join(',')})`;
  return {
    tagShapeKey,
    componentShapeKey: `cs_${sha256Hex(componentShapeSignature).slice(0, 16)}`,
    componentShapeSignature,
  };
}

function presenceHexOfInstances(perSlotInstances) {
  const bits = perSlotInstances.map((arr) => (arr.length > 0 ? 1 : 0));
  let hex = '';
  for (let i = 0; i < bits.length; i += 4) {
    const nibble = (bits[i] || 0) | ((bits[i + 1] || 0) << 1) | ((bits[i + 2] || 0) << 2) | ((bits[i + 3] || 0) << 3);
    hex = nibble.toString(16) + hex;
  }
  return `0x${hex || '0'}`;
}

/**
 * Deterministic variant combination key and shape fingerprints for cache indexing.
 */
export function resolveConditionalVariant(model, variantSelection) {
  const perSlotInstances = normalizeSlotSelections(model, null, variantSelection || {});
  const parts = perSlotInstances.map((inst) => (inst.length === 0 ? '~' : inst.map((x) => x.variantIndex).join('.')));
  const comboBody = parts.join(';');
  const shapes = computeExpandedShapeKeysFromInstances(model, perSlotInstances);
  let variantMask = 0;
  for (let i = 0; i < perSlotInstances.length; i += 1) {
    if (perSlotInstances[i].length > 0) variantMask += 2 ** i;
  }
  return {
    conditionalShapeKey: model.conditionalShapeKey,
    variantKey: `${model.conditionalShapeKey}/v:${comboBody}`,
    comboKey: comboBody,
    bitmap: presenceHexOfInstances(perSlotInstances),
    variantMask,
    tagShapeKey: shapes.tagShapeKey,
    componentShapeKey: shapes.componentShapeKey,
    componentShapeSignature: shapes.componentShapeSignature,
    shapeKey: shapes.componentShapeKey,
  };
}

export function conditionalVariantKey(model, variantSelection) {
  return resolveConditionalVariant(model, variantSelection).variantKey;
}

function matchPartsFrom(parts, s, startOff) {
  let states = [{ pos: startOff, captured: [] }];
  for (let i = 0; i < parts.length; i += 1) {
    const part = parts[i];
    const next = [];
    if (typeof part === 'string') {
      if (part.length === 0) {
        for (const st of states) next.push(st);
      } else {
        for (const st of states) {
          if (s.startsWith(part, st.pos)) next.push({ pos: st.pos + part.length, captured: st.captured });
        }
      }
    } else {
      let nextStatic = '';
      for (let j = i + 1; j < parts.length; j += 1) {
        if (typeof parts[j] === 'string' && parts[j].length > 0) {
          nextStatic = parts[j];
          break;
        }
      }
      for (const st of states) {
        if (!nextStatic) {
          for (let end = st.pos; end <= s.length; end += 1) {
            next.push({ pos: end, captured: st.captured.concat([[part.slotIndex, s.slice(st.pos, end)]]) });
          }
        } else {
          let idx = s.indexOf(nextStatic, st.pos);
          while (idx !== -1) {
            next.push({ pos: idx, captured: st.captured.concat([[part.slotIndex, s.slice(st.pos, idx)]]) });
            idx = s.indexOf(nextStatic, idx + 1);
          }
        }
      }
    }
    const dedup = new Map();
    for (const st of next) {
      if (!dedup.has(st.pos)) dedup.set(st.pos, st);
    }
    states = Array.from(dedup.values()).sort((a, b) => a.pos - b.pos);
    if (states.length === 0) return [];
  }
  return states;
}

function matchPartsExact(parts, concreteText) {
  const results = matchPartsFrom(parts || [], concreteText, 0);
  for (const r of results) {
    if (r.pos === concreteText.length) return r.captured;
  }
  return null;
}

function buildConcreteItemsForIndices(rawIndices, cNodes, cDescs) {
  const items = [];
  for (const k of rawIndices || []) {
    const node = cNodes[k];
    if (!node) continue;
    if (node.tag === '#text') {
      const text = partsToPlainText(node.textParts || [''], cDescs);
      if (!text) continue;
      if (items.length > 0 && items[items.length - 1].type === 'text') {
        items[items.length - 1].text += text;
      } else {
        items.push({ type: 'text', text });
      }
    } else {
      items.push({ type: 'el', n: k });
    }
  }
  return items;
}

function getConcreteItemsForContainer(concNodeIndex, ctx) {
  if (ctx.cItemsCache.has(concNodeIndex)) return ctx.cItemsCache.get(concNodeIndex);
  let items;
  if (concNodeIndex === -1) {
    items = buildConcreteItemsForIndices(ctx.cRoots, ctx.cNodes, ctx.cDescs);
  } else {
    const node = ctx.cNodes[concNodeIndex];
    if (!node || node.tag === '#text') {
      items = [];
    } else if ((node.childIndices || []).length === 0) {
      const text = partsToPlainText(node.textParts || [''], ctx.cDescs);
      items = text ? [{ type: 'text', text }] : [];
    } else {
      items = buildConcreteItemsForIndices(node.childIndices, ctx.cNodes, ctx.cDescs);
    }
  }
  ctx.cItemsCache.set(concNodeIndex, items);
  return items;
}

// Persistent log node for immutable slot captures across backtracking.
function prependLog(log, mapId, slotIndex, value) {
  return { mapId, slotIndex, value, prev: log };
}

// Logical state keys for failure memoization.
// A logical tail key is a pure function of the REMAINING token sequence's logical content
// (independent of object identity and independent of scopeIdxs/variantKeys which only affect
// output value bookkeeping on successful paths). Therefore two different linked-list nodes
// with identical remaining logical sequences share the exact same tail key -> exact memo hits
// with zero false negatives. failCache ONLY records proven failures (never successes).
const MAX_FAIL_CACHE_ENTRIES = 250000;

function scopeTagOf(ctx, scopeIdx) {
  const sc = ctx.scopes[scopeIdx];
  if (sc && sc.scopeTag) return sc.scopeTag;
  return `S${scopeIdx}`;
}

function segLogicKey(seg, ctx) {
  if (seg.v !== undefined) return 's' + JSON.stringify(seg.v);
  // Text match success depends ONLY on static strings and slot positions (seg.s), never on scope identity.
  return 'p' + seg.s + ':' + (seg.k || 't');
}

function tokenLogicKey(tok, ctx) {
  if (tok.t === 'text') {
    let out = 't[';
    for (const seg of tok.segs) out += segLogicKey(seg, ctx) + ',';
    return out + ']';
  }
  if (tok.t === 'el') {
    return `e${JSON.stringify(scopeTagOf(ctx, tok.scopeIdx))}:${tok.n}:${tok.tag}`;
  }
  if (tok.t === 'frag') {
    return `f${tok.f}`;
  }
  if (tok.t === 'cont') {
    // Continuation reachability depends only on remaining instance count rem = totalCount - nextInstanceIndex
    // (before step has nextInstanceIndex === 0 so totalCount === rem; isLast checks rem <= 1; scopeIdxs/variantKeys
    // only affect output bookkeeping after a match succeeds, never branch reachability).
    const rem = Math.max(0, (tok.totalCount || 0) - (tok.nextInstanceIndex || 0));
    return `c${tok.fragIndex}:${tok.step}:${rem}`;
  }
  return `x${tok.t}`;
}

function remainingElementCount(cItems, fromIdx) {
  let count = 0;
  for (let i = fromIdx; i < cItems.length; i += 1) {
    if (cItems[i].type === 'el') count += 1;
  }
  return count;
}

function variantMinRootElements(variant) {
  let elems = 0;
  for (const item of variant.rootPlan || []) {
    if (item.t === 'el') elems += 1;
    else if (item.t === 'frag') return 1; // conservative non-zero lower bound for typical items
  }
  return elems;
}

function fragmentMinRootElementsPerInstance(slotModel) {
  let minE = Infinity;
  for (const v of slotModel.variants) minE = Math.min(minE, variantMinRootElements(v));
  return Number.isFinite(minE) ? minE : 0;
}

// Conservative suffix lower-bound of element nodes required immediately after the fragment tokens.
// Only counts deterministic consecutive static `el` tokens (stops at non-empty text, frag, or cont)
// so it NEVER over-prunes a legal match.
function countFixedLeadingElementsAfterChain(node, model) {
  let count = 0;
  let cur = node;
  while (cur) {
    const t = cur.tok;
    if (t.t === 'cont') {
      // Continuations belonging to the current fragment are handled inside the fragment expansion;
      // do not count them as fixed suffix siblings here (caller already excludes them or conservative).
      return count;
    }
    if (t.t === 'el') {
      count += 1;
      cur = cur.next;
      continue;
    }
    if (t.t === 'frag') {
      // Another conditional fragment after this one: if minCount forces elements, reserve them.
      const sm = model.conditional.slots[t.f];
      const mc = sm ? sm.minCount || 0 : 0;
      const perInst = sm ? fragmentMinRootElementsPerInstance(sm) : 0;
      count += mc * perInst;
      return count;
    }
    // text token: if purely empty skip, otherwise stop counting further fixed elements.
    const hasText = t.segs.some((seg) => seg.v !== undefined && seg.v.length > 0);
    if (!hasText) {
      cur = cur.next;
      continue;
    }
    return count;
  }
  return count;
}

function maxInstanceCountAllowed(slotModel, tailNode, ctx, inputStartCi) {
  if (ctx.disablePruning) return slotModel.maxCount;
  const minPerInst = fragmentMinRootElementsPerInstance(slotModel);
  const remEls = remainingElementCount(ctx.cItems, inputStartCi);
  const reqSuffix = countFixedLeadingElementsAfterChain(tailNode, ctx.model);
  const budget = remEls - reqSuffix;
  if (minPerInst >= 1) {
    return Math.max(0, Math.min(slotModel.maxCount, Math.floor(budget / minPerInst)));
  }
  // Pure-text variants merge with separators into a single text item in parsed HTML, so
  // input item count is NOT a bound on instance count. Do not cap instance count here.
  return slotModel.maxCount;
}

function canFitRemainingInstances(remInst, slotModel, tailNode, ctx, inputCi) {
  if (ctx.disablePruning || remInst <= 0) return true;
  const minPerInst = fragmentMinRootElementsPerInstance(slotModel);
  if (minPerInst < 1) return true;
  const remEls = remainingElementCount(ctx.cItems, inputCi);
  const reqSuffix = countFixedLeadingElementsAfterChain(tailNode, ctx.model);
  return remInst * minPerInst <= remEls - reqSuffix;
}

// Persistent linked-list token stream for matching:
// node = { tok, next } | null. Replacing a conditional fragment expands into fresh
// nodes pointing at node.next — never revisiting or re-wrapping already matched prefixes.
function makeTokenList(tokens, tail, ctx) {
  let cur = tail || null;
  for (let i = tokens.length - 1; i >= 0; i -= 1) {
    const lk = computeTokenCacheKeyPart(tokens[i], ctx) + (cur ? cur._lk : '');
    cur = { tok: tokens[i], next: cur, _lk: lk };
  }
  return cur;
}

function computeTokenCacheKeyPart(tok, ctx) {
  const k = tokenLogicKey(tok, ctx);
  return `${k.length}:${k}`;
}

function wrapPlainTextSegs(text) {
  return text ? [{ v: text, e: escapeHtmlText(text) }] : [];
}

function mergeLeadingTextChain(node, extraSegs, ctx) {
  const segs = [];
  for (const s of extraSegs) segs.push({ ...s });
  let cur = node;
  while (cur && cur.tok.t === 'text') {
    for (const s of cur.tok.segs) {
      if (s.v !== undefined && segs.length > 0 && segs[segs.length - 1].v !== undefined) {
        segs[segs.length - 1].v += s.v;
        segs[segs.length - 1].e += s.e;
      } else {
        segs.push({ ...s });
      }
    }
    cur = cur.next;
  }
  const nonEmpty = segs.some((s) => s.v === undefined || s.v !== '');
  if (!nonEmpty) return cur;
  const mergedTok = { t: 'text', segs };
  const lk = computeTokenCacheKeyPart(mergedTok, ctx) + (cur && cur._lk ? cur._lk : '');
  return { tok: mergedTok, next: cur, _lk: lk };
}

function textTokenToMatchParts(tok) {
  const parts = [];
  const slotIndices = [];
  const scopes = [];
  for (const seg of tok.segs) {
    if (seg.v !== undefined) parts.push(seg.v);
    else {
      parts.push({ type: 'slot', slotIndex: seg.s });
      slotIndices.push(seg.s);
      scopes.push(seg.sc);
    }
  }
  return { parts, slotIndices, scopes };
}

function containerCacheId(cItems, ctx) {
  let id = ctx.cItemsIds.get(cItems);
  if (!id) {
    id = ctx.cItemsIdCounter.next++;
    ctx.cItemsIds.set(cItems, id);
  }
  return id;
}

function memoKeyOf(node, ci, off, bound, containerId) {
  return `${containerId}:${ci}:${off}:${bound ? 1 : 0}:${node._lk || ''}`;
}

function matchList(node, ci, off, draft, ctx, bound) {
  if (!node) {
    if (bound) return ci === ctx.cItems.length && off === 0 ? { ci, off, draft } : null;
    return { ci, off, draft };
  }

  // Merge adjacent text tokens in the logical stream before matching.
  if (node.tok.t === 'text') {
    let look = node.next;
    let adjacent = false;
    while (look && look.tok.t === 'text') {
      adjacent = true;
      look = look.next;
    }
    if (adjacent) {
      return matchList(mergeLeadingTextChain(node, [], ctx), ci, off, draft, ctx, bound);
    }
  }

  const useCache = ctx.failCache !== null;
  const containerId = useCache ? containerCacheId(ctx.cItems, ctx) : 0;
  const fKey = useCache ? memoKeyOf(node, ci, off, bound, containerId) : '';
  if (useCache && ctx.failCache.has(fKey)) return null;

  const tok = node.tok;
  let result = null;

  if (tok.t === 'text') {
    const mp = textTokenToMatchParts(tok);
    if (ci < ctx.cItems.length && ctx.cItems[ci].type === 'text') {
      const s = ctx.cItems[ci].text;
      const candidates = matchPartsFrom(mp.parts, s, off);
      for (const cand of candidates) {
        let log = draft.log;
        let slotCursor = 0;
        for (let pi = 0; pi < mp.parts.length; pi += 1) {
          if (typeof mp.parts[pi] !== 'string') {
            log = prependLog(log, mp.scopes[slotCursor], mp.slotIndices[slotCursor], cand.captured[slotCursor][1]);
            slotCursor += 1;
          }
        }
        const nextCi = cand.pos === s.length ? ci + 1 : ci;
        const nextOff = cand.pos === s.length ? 0 : cand.pos;
        result = matchList(node.next, nextCi, nextOff, { log, fragChoices: draft.fragChoices }, ctx, bound);
        if (result) return result;
      }
    } else {
      const hasNonEmptyStatic = mp.parts.some((p) => typeof p === 'string' && p.length > 0);
      if (!hasNonEmptyStatic && off === 0) {
        let log = draft.log;
        for (let k = 0; k < mp.slotIndices.length; k += 1) {
          log = prependLog(log, mp.scopes[k], mp.slotIndices[k], '');
        }
        result = matchList(node.next, ci, 0, { log, fragChoices: draft.fragChoices }, ctx, bound);
        if (result) return result;
      }
    }
  } else if (tok.t === 'el') {
    if (off === 0 && ci < ctx.cItems.length && ctx.cItems[ci].type === 'el') {
      const concIdx = ctx.cItems[ci].n;
      const cNode = ctx.cNodes[concIdx];
      if (cNode && cNode.tag === tok.tag) {
        const cAttrs = cNode.attrs || [];
        if (cAttrs.length === tok.attrs.length) {
          let attrsOk = true;
          let log = draft.log;
          for (const [name, tParts] of tok.attrs) {
            const cEntry = cAttrs.find(([n]) => n === name);
            if (!cEntry) { attrsOk = false; break; }
            const cText = partsToPlainText(cEntry[1], ctx.cDescs);
            const captured = matchPartsExact(tParts, cText);
            if (!captured) { attrsOk = false; break; }
            let capIdx = 0;
            for (const p of tParts) {
              if (typeof p !== 'string') {
                log = prependLog(log, p.sc, p.s, captured[capIdx][1]);
                capIdx += 1;
              }
            }
          }
          if (attrsOk) {
            const childTokens = materializeChildTokens(tok, ctx, 'match');
            const cKids = getConcreteItemsForContainer(concIdx, ctx);
            const subCtx = { ...ctx, cItems: cKids };
            const subRes = matchList(makeTokenList(childTokens, null, ctx), 0, 0, { log, fragChoices: draft.fragChoices }, subCtx, true);
            if (subRes) {
              result = matchList(node.next, ci + 1, 0, subRes.draft, ctx, bound);
              if (result) return result;
            }
          }
        }
      }
    }
  } else if (tok.t === 'frag') {
    result = matchFragToken(tok.f, node, ci, off, draft, ctx, bound);
    if (result) return result;
  } else if (tok.t === 'cont') {
    result = runFragContinuation(tok, node, ci, off, draft, ctx, bound);
    if (result) return result;
  }

  if (useCache && result === null && ctx.failCache.size < MAX_FAIL_CACHE_ENTRIES) {
    ctx.failCache.set(fKey, true);
  }
  return null;
}

function buildVariantTokensForMatch(variant, scopeIdx, ctx) {
  const vScopeMeta = {
    nodes: variant.nodes,
    slots: variant.slots,
    childPlans: variant.childPlans,
    openTokens: variant.openTokens,
    closeTags: variant.closeTags,
  };
  const instTokens = [];
  appendChildTokens(instTokens, variant.rootPlan, vScopeMeta, scopeIdx, { model: ctx.model, perSlotInstances: null, scopes: ctx.scopes }, 0, 'match');
  return instTokens;
}

function makeContChain(contTok, tail, ctx) {
  const afterCont = { tok: contTok, next: tail };
  afterCont._lk = computeTokenCacheKeyPart(contTok, ctx) + (tail && tail._lk ? tail._lk : '');
  return afterCont;
}

function fragmentInstanceOrder(minK, maxK, slotModel, ctx, ci) {
  // Complete [minK..maxK] range is always searched (never drops candidates). Only the
  // TRY ORDER is hinted by separator occurrences when pure-text variants are present
  // (multiple text instances merge into one text item, so trying smallest k first would
  // let instance 0's text slot swallow separators belonging to later instances).
  // Identical order is used when pruning is disabled -> results remain 100% equivalent.
  const ordered = [];
  const minPerInst = fragmentMinRootElementsPerInstance(slotModel);
  const sep = slotModel.separator || '';
  let hintK = -1;
  if (minPerInst < 1 && sep !== '') {
    let sepCount = 0;
    for (let i = ci; i < ctx.cItems.length; i += 1) {
      const item = ctx.cItems[i];
      if (item.type === 'text' && item.text) {
        let pos = item.text.indexOf(sep, 0);
        while (pos !== -1) {
          sepCount += 1;
          pos = item.text.indexOf(sep, pos + sep.length);
        }
      }
    }
    const cand = sepCount + 1;
    if (cand >= minK && cand <= maxK) hintK = cand;
  }
  if (hintK >= 0) ordered.push(hintK);
  for (let k = minK; k <= maxK; k += 1) {
    if (k !== hintK) ordered.push(k);
  }
  return ordered;
}

function matchFragToken(fragIndex, node, ci, off, draft, ctx, bound) {
  const slotModel = ctx.model.conditional.slots[fragIndex];
  const minK = slotModel.minCount || 0;
  const maxK = maxInstanceCountAllowed(slotModel, node.next, ctx, ci);
  const order = fragmentInstanceOrder(minK, maxK, slotModel, ctx, ci);
  for (const k of order) {
    const contTok = k === 0
      ? { t: 'cont', step: 'empty', fragIndex, totalCount: 0, nextInstanceIndex: 0 }
      : { t: 'cont', step: 'before', fragIndex, totalCount: k, nextInstanceIndex: 0, scopeIdxs: [], variantKeys: [] };
    const replaced = makeContChain(contTok, node.next, ctx);
    const r = matchList(replaced, ci, off, draft, ctx, bound);
    if (r) return r;
  }
  return null;
}

function runFragContinuation(tok, node, ci, off, draft, ctx, bound) {
  const slotModel = ctx.model.conditional.slots[tok.fragIndex];
  const step = tok.step;

  if (step === 'empty') {
    const nextDraft = {
      log: draft.log,
      fragChoices: { ...draft.fragChoices, [slotModel.name]: { variantKeys: [], scopeIdxs: [] } },
    };
    const wrapSegs = wrapPlainTextSegs(slotModel.emptyHtml || '');
    const head = wrapSegs.length ? mergeLeadingTextChain(node.next, wrapSegs, ctx) : node.next;
    return matchList(head, ci, off, nextDraft, ctx, bound);
  }

  if (step === 'before') {
    if (!canFitRemainingInstances(tok.totalCount || 0, slotModel, node.next, ctx, ci)) return null;
    const contNext = { ...tok, step: 'instance' };
    const wrapSegs = wrapPlainTextSegs(slotModel.beforeHtml || '');
    const head = makeContChain(contNext, node.next, ctx);
    const withWrap = wrapSegs.length ? mergeLeadingTextChain(head, wrapSegs, ctx) : head;
    return matchList(withWrap, ci, off, draft, ctx, bound);
  }

  if (step === 'instance') {
    const j = tok.nextInstanceIndex;
    const prevScopeIdxs = tok.scopeIdxs || [];
    const prevKeys = tok.variantKeys || [];
    const remainingInstances = (tok.totalCount || 0) - j;
    for (let vIdx = 0; vIdx < slotModel.variants.length; vIdx += 1) {
      const v = slotModel.variants[vIdx];
      if (!ctx.disablePruning) {
        const vMinEls = variantMinRootElements(v);
        const remEls = remainingElementCount(ctx.cItems, ci);
        const otherMin = Math.max(0, remainingInstances - 1) * fragmentMinRootElementsPerInstance(slotModel);
        if (vMinEls + otherMin > remEls) continue;
      }
      const scopeIdx = ctx.scopes.length;
      ctx.scopes.push({ slots: v.slots, slotValues: null, fallbackSource: null, scopeTag: `F${tok.fragIndex}V${vIdx}` });
      const instTokens = buildVariantTokensForMatch(v, scopeIdx, ctx);
      const nextScopeIdxs = prevScopeIdxs.concat([scopeIdx]);
      const nextKeys = prevKeys.concat([v.key]);
      const isLast = j + 1 >= tok.totalCount;
      const contNext = isLast
        ? { t: 'cont', step: 'after', fragIndex: tok.fragIndex, totalCount: tok.totalCount, nextInstanceIndex: j + 1, scopeIdxs: nextScopeIdxs, variantKeys: nextKeys }
        : { t: 'cont', step: 'separator', fragIndex: tok.fragIndex, nextInstanceIndex: j + 1, totalCount: tok.totalCount, scopeIdxs: nextScopeIdxs, variantKeys: nextKeys };

      const tailWithCont = makeContChain(contNext, node.next, ctx);
      const chain = makeTokenList(instTokens, tailWithCont, ctx);
      const r = matchList(chain, ci, off, draft, ctx, bound);
      if (r) return r;
    }
    return null;
  }

  if (step === 'separator') {
    const contNext = { ...tok, step: 'instance' };
    const sepSegs = wrapPlainTextSegs(slotModel.separator || '');
    const head = makeContChain(contNext, node.next, ctx);
    const withSep = sepSegs.length ? mergeLeadingTextChain(head, sepSegs, ctx) : head;
    return matchList(withSep, ci, off, draft, ctx, bound);
  }

  if (step === 'after') {
    const nextDraft = {
      log: draft.log,
      fragChoices: { ...draft.fragChoices, [slotModel.name]: { variantKeys: tok.variantKeys || [], scopeIdxs: tok.scopeIdxs || [] } },
    };
    const wrapSegs = wrapPlainTextSegs(slotModel.afterHtml || '');
    const head = wrapSegs.length ? mergeLeadingTextChain(node.next, wrapSegs, ctx) : node.next;
    return matchList(head, ci, off, nextDraft, ctx, bound);
  }

  return null;
}

function collectAssignmentsFromLog(log, out) {
  let cur = log;
  while (cur) {
    const arr = out[cur.mapId] || (out[cur.mapId] = {});
    if (!hasOwn(arr, cur.slotIndex)) arr[cur.slotIndex] = cur.value;
    cur = cur.prev;
  }
}

function matchParsedConditional(model, parsed, options = {}) {
  const rootScope = {
    nodes: model.nodes,
    slots: model.slots,
    childPlans: model.conditional.childPlans,
    openTokens: model.conditional.openTokens,
    closeTags: model.conditional.closeTags,
  };
  const ctx = {
    model,
    cNodes: parsed.nodes,
    cDescs: parsed.slotDescriptors,
    cRoots: parsed.rootIndices,
    cItemsCache: new Map(),
    failCache: options.disableFailCache === true ? null : new Map(),
    disablePruning: options.disablePruning === true,
    cItemsIds: new WeakMap(),
    cItemsIdCounter: { next: 1 },
    scopes: [{ slots: model.slots, slotValues: null, fallbackSource: null, scopeTag: 'B' }],
  };

  ctx.cItems = getConcreteItemsForContainer(-1, ctx);
  const rootTokens = [];
  appendChildTokens(rootTokens, model.conditional.rootPlan, rootScope, 0, { model, perSlotInstances: null, scopes: ctx.scopes }, 0, 'match');
  const initDraft = { log: null, fragChoices: {} };
  const res = matchList(makeTokenList(rootTokens, null, ctx), 0, 0, initDraft, ctx, true);
  if (!res || res.ci !== ctx.cItems.length || res.off !== 0) return null;
  return buildMatchSuccess(model, res.draft, ctx);
}

function buildMatchSuccess(model, draft, ctx) {
  const variantSelection = {};
  for (const slotModel of model.conditional.slots) {
    setOwnValue(variantSelection, slotModel.name, null);
  }
  const scopeMaps = [];
  collectAssignmentsFromLog(draft.log, scopeMaps);
  const slotValues = scopeMaps[0] ? { ...scopeMaps[0] } : {};

  for (const slotModel of model.conditional.slots) {
    const choice = hasOwn(draft.fragChoices, slotModel.name) ? draft.fragChoices[slotModel.name] : undefined;
    if (!choice || choice.variantKeys.length === 0) {
      setOwnValue(variantSelection, slotModel.name, null);
      continue;
    }
    if (choice.variantKeys.length === 1) {
      setOwnValue(variantSelection, slotModel.name, choice.variantKeys[0]);
      const m = scopeMaps[choice.scopeIdxs[0]] || {};
      setOwnValue(slotValues, slotModel.name, { ...m });
    } else {
      setOwnValue(variantSelection, slotModel.name, choice.variantKeys.slice());
      setOwnValue(slotValues, slotModel.name, choice.scopeIdxs.map((scIdx) => ({ ...(scopeMaps[scIdx] || {}) })));
    }
  }

  const variantInfo = resolveConditionalVariant(model, variantSelection);
  return {
    matched: true,
    variantSelection,
    slotValues,
    conditionalShapeKey: model.conditionalShapeKey,
    variantKey: variantInfo.variantKey,
    comboKey: variantInfo.comboKey,
    bitmap: variantInfo.bitmap,
    shapeKey: variantInfo.componentShapeKey,
    componentShapeKey: variantInfo.componentShapeKey,
    tagShapeKey: variantInfo.tagShapeKey,
  };
}

function matchConditionalHtmlImpl(model, htmlString, options) {
  const fail = (reason) => ({ matched: false, variantSelection: null, slotValues: null, reason: String(reason || 'mismatch') });
  if (!model || !model.conditional || !Array.isArray(model.conditional.slots)) {
    throw new TypeError('matchConditionalHtml: model must be a compiled conditional template model');
  }
  if (typeof htmlString !== 'string') return fail('htmlString must be a string');

  let parsed;
  try {
    parsed = parseHtmlTemplate(htmlString.replace(/\r\n?/g, '\n'));
  } catch (err) {
    return fail('parse-error: ' + (err && err.message ? err.message : String(err)));
  }
  const matched = matchParsedConditional(model, parsed, options || {});
  return matched || fail('html does not match base skeleton + declared conditional fragment variants');
}

export function matchConditionalHtml(model, htmlString) {
  return matchConditionalHtmlImpl(model, htmlString, null);
}

// Test/audit hook to verify memoization and pruning never cause false negatives:
// options.disableFailCache = true and/or options.disablePruning = true run brute-force search.
export function __matchConditionalHtmlWithOptions(model, htmlString, options = {}) {
  return matchConditionalHtmlImpl(model, htmlString, options);
}

export const matchConditionalTemplate = matchConditionalHtml;

// ---------------------------------------------------------------------------
// Auto-induction from concrete sample HTML fragments

function concreteClassString(node, cDescs) {
  const parts = attrPartsOf(node, 'class');
  return parts ? partsToPlainText(parts, cDescs) : null;
}

function elementSignatureOfNode(nodeIndex, cNodes, cDescs) {
  const node = cNodes[nodeIndex];
  if (!node || node.tag === '#text') return '#text';
  const cls = concreteClassString(node, cDescs);
  const attrNames = (node.attrs || []).map(([n]) => n).filter((n) => n !== 'class').sort(codeUnitCompare);
  const elemKids = (node.childIndices || []).filter((ci) => cNodes[ci].tag !== '#text');
  const kidSigs = elemKids.map((ci) => elementSignatureOfNode(ci, cNodes, cDescs));
  return `${node.tag}[${cls !== null ? `class=${cls}` : ''}${attrNames.length ? `;attrs=${attrNames.join(',')}` : ''}](${kidSigs.join(',')})`;
}

function areFixedCompatible(tNode, cNode, tDescs, cDescs) {
  if (!tNode || !cNode || tNode.tag !== cNode.tag || tNode.tag === '#text') return false;
  const tClassParts = attrPartsOf(tNode, 'class');
  const tStaticClasses = staticClassesOfParts(tClassParts || []);
  const cClassParts = attrPartsOf(cNode, 'class') || [];
  const cClassesText = partsToPlainText(cClassParts, cDescs);
  const cClassTokens = cClassesText.split(/[\t\n\f\r ]+/).filter(Boolean);
  const cClassSet = new Set(cClassTokens);
  if (!tClassParts || !partsHaveSlot(tClassParts)) {
    if (tStaticClasses.length !== cClassTokens.length) return false;
    for (const cls of tStaticClasses) if (!cClassSet.has(cls)) return false;
  } else {
    for (const cls of tStaticClasses) if (!cClassSet.has(cls)) return false;
  }

  const tAttrNames = (tNode.attrs || []).map(([n]) => n).sort(codeUnitCompare);
  const cAttrNames = (cNode.attrs || []).map(([n]) => n).sort(codeUnitCompare);
  if (tAttrNames.length !== cAttrNames.length) return false;
  for (let i = 0; i < tAttrNames.length; i += 1) if (tAttrNames[i] !== cAttrNames[i]) return false;

  for (const [name, tParts] of tNode.attrs || []) {
    if (name === 'class') continue;
    const cParts = attrPartsOf(cNode, name);
    if (cParts === null) return false;
    if (!partsHaveSlot(tParts)) {
      const tText = partsToPlainText(tParts, tDescs);
      const cText = partsToPlainText(cParts, cDescs);
      if (tText !== cText) return false;
    }
  }
  return true;
}

function computeLcsPairs(tChildIndices, tNodes, cElemIndices, cNodes, cDescs) {
  const tElems = [];
  for (const ci of tChildIndices) if (tNodes[ci].tag !== '#text') tElems.push(ci);
  const n = tElems.length;
  const m = cElemIndices.length;
  const dp = Array.from({ length: n + 1 }, () => new Array(m + 1).fill(0));
  const compatible = Array.from({ length: n }, () => new Array(m).fill(false));
  for (let i = 0; i < n; i += 1) {
    for (let j = 0; j < m; j += 1) {
      compatible[i][j] = areFixedCompatible(
        tNodes[tElems[i]],
        cNodes[cElemIndices[j]],
        null,
        cDescs,
      ) && tagShapeCompatible(tNodes, tElems[i], cNodes, cElemIndices[j]);
    }
  }
  for (let i = n - 1; i >= 0; i -= 1) {
    for (let j = m - 1; j >= 0; j -= 1) {
      if (compatible[i][j]) dp[i][j] = dp[i + 1][j + 1] + 1;
      else dp[i][j] = Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }
  const pairs = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (compatible[i][j] && dp[i][j] === dp[i + 1][j + 1] + 1) {
      pairs.push([tElems[i], cElemIndices[j]]);
      i += 1;
      j += 1;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      i += 1;
    } else {
      j += 1;
    }
  }
  return { tElems, cElemIndices, pairs };
}

function tagShapeCompatible(tNodes, tIndex, cNodes, cIndex) {
  const tKids = (tNodes[tIndex].childIndices || []).map((ci) => tNodes[ci]).filter((n) => n && n.tag !== '#text');
  const cKids = (cNodes[cIndex].childIndices || []).map((ci) => cNodes[ci]).filter((n) => n && n.tag !== '#text');
  if (tKids.length === 0) return cKids.length === 0;
  if (cKids.length < tKids.length) return false;
  let ti = 0;
  for (let ci = 0; ci < cKids.length && ti < tKids.length; ci += 1) {
    if (cKids[ci].tag === tKids[ti].tag) ti += 1;
  }
  return ti === tKids.length;
}

function collectGapTextValues(cNodeIndex, cNodes, cDescs, gapIndex) {
  const node = cNodes[cNodeIndex];
  const childList = node.childIndices || [];
  if (childList.length === 0) {
    return gapIndex === 0 ? partsToPlainText(node.textParts || [''], cDescs) : '';
  }
  let elemSeen = 0;
  let text = '';
  for (let i = 0; i < childList.length; i += 1) {
    const cn = cNodes[childList[i]];
    if (cn.tag !== '#text') {
      if (elemSeen === gapIndex) break;
      elemSeen += 1;
    } else {
      if (elemSeen === gapIndex) text += partsToPlainText(cn.textParts || [''], cDescs);
    }
  }
  return text;
}

function nthElementChildRef(ref, elemOrd) {
  const kids = (ref.cNodes[ref.cNodeIndex].childIndices || []).filter((ci) => ref.cNodes[ci].tag !== '#text');
  return { cNodes: ref.cNodes, cNodeIndex: kids[elemOrd], cDescs: ref.cDescs };
}

function partsFromObservedStrings(values, kind, slotWhenSingleton) {
  const vals = values.map((v) => (v === null || v === undefined ? '' : String(v)));
  const allSame = vals.every((v) => v === vals[0]);
  if (allSame && !(slotWhenSingleton && vals.length === 1 && vals[0] !== '')) {
    return vals[0] ? [vals[0]] : [];
  }
  // Varying values become a whole-part slot so any future text/attr value is accepted on match.
  const m0aSlotType = kind === 'class' ? 'ClassSlot' : kind === 'style' ? 'StyleSlot' : kind === 'attr' ? 'AttrSlot' : 'TextSlot';
  return [{ type: 'slot', kind, m0aSlotType }];
}

function assignSlotIndicesInOrder(nodes, rootIndices) {
  const slotDescriptors = [];
  const visitParts = (parts, nodeIndex, attrName, kind, isText) => {
    for (let i = 0; i < parts.length; i += 1) {
      const p = parts[i];
      if (p && typeof p === 'object' && p.type === 'slot') {
        const slotIndex = slotDescriptors.length;
        parts[i] = { type: 'slot', slotIndex };
        const desc = {
          slotIndex,
          kind: isText ? 'text' : kind,
          nodeIndex,
          partIndex: i,
          m0aSlotType: isText ? 'TextSlot' : kind === 'class' ? 'ClassSlot' : kind === 'style' ? 'StyleSlot' : 'AttrSlot',
        };
        if (!isText) desc.attrName = kind === 'class' ? 'class' : kind === 'style' ? 'style' : attrName;
        slotDescriptors.push(desc);
      }
    }
  };
  const visitNode = (index) => {
    const node = nodes[index];
    for (const [name, parts] of node.attrs || []) {
      visitParts(parts, index, name, name === 'class' ? 'class' : name === 'style' ? 'style' : 'attr', false);
    }
    if (node.textParts) visitParts(node.textParts, index, null, 'text', true);
    for (const ci of node.childIndices || []) visitNode(ci);
  };
  for (const ri of rootIndices) visitNode(ri);
  return slotDescriptors;
}

function buildInducedVariantAst(refs, slotSingletonValues = true) {
  const nodes = [];
  const makeNode = (refList, parentIndex) => {
    const first = refList[0];
    const firstNode = first.cNodes[first.cNodeIndex];
    const tag = firstNode.tag;
    const attrs = [];
    for (const [name] of firstNode.attrs || []) {
      if (name === 'class') {
        attrs.push(['class', [concreteClassString(firstNode, first.cDescs) || '']]);
      } else {
        const vals = refList.map((r) => {
          const p = attrPartsOf(r.cNodes[r.cNodeIndex], name);
          return p ? partsToPlainText(p, r.cDescs) : '';
        });
        const kind = name === 'style' ? 'style' : 'attr';
        const parts = partsFromObservedStrings(vals, kind, slotSingletonValues);
        attrs.push([name, parts.length ? parts : ['']]);
      }
    }

    const elemOrdCount = (firstNode.childIndices || []).filter((ci) => first.cNodes[ci].tag !== '#text').length;
    const index = nodes.length;
    if (elemOrdCount === 0) {
      const textVals = refList.map((r) => partsToPlainText(r.cNodes[r.cNodeIndex].textParts || [''], r.cDescs));
      const parts = RAW_TEXT_TAGS.has(tag) && textVals.every((v) => v === textVals[0])
        ? [textVals[0] || '']
        : partsFromObservedStrings(textVals, 'text', slotSingletonValues);
      nodes.push({
        tag,
        attrs,
        parentIndex,
        childIndices: [],
        textParts: parts.length ? parts : [''],
        isTextOnly: true,
      });
      return index;
    }

    const rec = { tag, attrs, parentIndex, childIndices: [], textParts: null, isTextOnly: false };
    nodes.push(rec);
    for (let gap = 0; gap <= elemOrdCount; gap += 1) {
      const gapVals = refList.map((r) => collectGapTextValues(r.cNodeIndex, r.cNodes, r.cDescs, gap));
      if (gapVals.some((v) => v !== '')) {
        const gParts = partsFromObservedStrings(gapVals, 'text', slotSingletonValues && gapVals.some((v) => v.trim() !== ''));
        const textIdx = nodes.length;
        nodes.push({ tag: '#text', attrs: [], parentIndex: index, childIndices: [], textParts: gParts, isTextOnly: true });
        rec.childIndices.push(textIdx);
      }
      if (gap < elemOrdCount) {
        const childRefs = refList.map((r) => nthElementChildRef(r, gap));
        const ci = makeNode(childRefs, index);
        rec.childIndices.push(ci);
      }
    }
    return index;
  };

  const rootRefs = refs;
  const rootIndices = [];
  // Variant templates are single-root element fragments (validated by signature).
  rootIndices.push(makeNode(rootRefs, -1));
  const slots = assignSlotIndicesInOrder(nodes, rootIndices);
  const shape = computeShapeFromAst(nodes, rootIndices);
  return { nodes, rootIndices, slots, ...shape };
}

function modeOfCounts(countMap) {
  let best = '';
  let bestCount = -1;
  const keys = Array.from(countMap.keys()).sort(codeUnitCompare);
  for (const k of keys) {
    const c = countMap.get(k);
    if (c > bestCount) {
      bestCount = c;
      best = k;
    }
  }
  return best;
}

function bumpCount(map, key) {
  map.set(key, (map.get(key) || 0) + 1);
}

function parseSampleToAst(sampleHtml) {
  const text = typeof sampleHtml === 'string'
    ? sampleHtml
    : sampleHtml && typeof sampleHtml.html === 'string' ? sampleHtml.html
      : sampleHtml && typeof sampleHtml.text === 'string' ? sampleHtml.text : null;
  if (text === null) return null;
  try {
    return parseHtmlTemplate(text.replace(/\r\n?/g, '\n'));
  } catch {
    return null;
  }
}

/**
 * Automatically infer optional sibling fragment slots from concrete sample HTML strings.
 *
 * @param {string|object} baseTemplate base skeleton HTML string (with optional __M0_EXPR_n__ / ${...} placeholders),
 *                                     bundleEntry, or parseHtmlTemplate result.
 * @param {string[]} samples concrete HTML sample strings (or { html } / { text } objects).
 * @param {object} [options] { maxRepeat, maxCountBySlotName, slotNames, knownTemplates }
 * @returns compiled conditional bundleEntry model (pure JSON-serializable, directly usable by
 *          instantiateConditionalTemplate / renderConditionalHtml / matchConditionalHtml).
 */
export function extractConditionalFragmentModel(baseTemplate, samples, options = {}) {
  let baseArg = baseTemplate;
  let sampleList = samples;
  let opts = options || {};
  if (baseTemplate && typeof baseTemplate === 'object' && !Array.isArray(baseTemplate)
    && (baseTemplate.baseTemplate !== undefined || baseTemplate.base !== undefined || baseTemplate.samples !== undefined)
    && !Array.isArray(baseTemplate.nodes)) {
    baseArg = baseTemplate.baseTemplate !== undefined ? baseTemplate.baseTemplate
      : baseTemplate.base !== undefined ? baseTemplate.base : baseTemplate.bundleEntry;
    sampleList = baseTemplate.samples || [];
    opts = { ...baseTemplate, ...opts };
  }
  if (!Array.isArray(sampleList)) throw new TypeError('extractConditionalFragmentModel: samples must be an array of HTML strings');
  const baseAst = normalizeTemplateInput(baseArg, { exprs: opts.exprs, templateSourceId: opts.templateSourceId });
  const tDescs = baseAst.slots;
  const sampleAsts = [];
  for (const s of sampleList) {
    const p = parseSampleToAst(s);
    if (p) sampleAsts.push(p);
  }
  if (sampleAsts.length === 0) {
    throw new Error('extractConditionalFragmentModel: no parseable samples provided');
  }

  const maxRepeatOpt = Number.isInteger(opts.maxRepeat) && opts.maxRepeat >= 1 ? opts.maxRepeat : null;
  const slotNameOverrides = opts.slotNames && typeof opts.slotNames === 'object' ? opts.slotNames : {};

  // Collect gap buckets keyed by `${parentIndex}|${startChildIdx}|${endChildIdx}`.
  const gapMap = new Map();

  const ensureGapBucket = (parentIndex, startChildIdx, endChildIdx) => {
    const key = `${parentIndex}|${startChildIdx}|${endChildIdx}`;
    let bucket = gapMap.get(key);
    if (!bucket) {
      bucket = {
        key,
        parentIndex,
        startChildIdx,
        endChildIdx,
        placeholderSlotIndices: [],
        // per sample index -> { insertedRefs: Array<{cNodes,cNodeIndex,cDescs}>, leadText, tailText, seps: [], gapText }
        perSample: new Map(),
      };
      gapMap.set(key, bucket);
    }
    return bucket;
  };

  // Record FragmentSlot placeholders' gap spans in base AST.
  for (const desc of baseAst.slots) {
    if (desc.m0aSlotType !== 'FragmentSlot' || desc.attrName) continue;
    const nodeIndex = desc.nodeIndex;
    const node = baseAst.nodes[nodeIndex];
    if (!node) continue;
    const parentIndex = node.tag === '#text' ? node.parentIndex : nodeIndex;
    const childList = parentChildListOf(baseAst, parentIndex);
    if (node.tag !== '#text') {
      // Fragment placeholder inside a leaf element's textParts.
      const b = ensureGapBucket(parentIndex, 0, 0);
      if (!b.placeholderSlotIndices.includes(desc.slotIndex)) b.placeholderSlotIndices.push(desc.slotIndex);
      continue;
    }
    const posInChildList = childList.indexOf(nodeIndex);
    if (posInChildList === -1) continue;
    // Span of consecutive #text nodes around this placeholder up to adjacent elements.
    let s = posInChildList;
    while (s > 0 && baseAst.nodes[childList[s - 1]].tag === '#text') s -= 1;
    let e = posInChildList + 1;
    while (e < childList.length && baseAst.nodes[childList[e]].tag === '#text') e += 1;
    const b = ensureGapBucket(parentIndex, s, e);
    if (!b.placeholderSlotIndices.includes(desc.slotIndex)) b.placeholderSlotIndices.push(desc.slotIndex);
  }

  // Walk base AST alongside each sample AST via LCS alignment of fixed element children.
  for (let si = 0; si < sampleAsts.length; si += 1) {
    const cAst = sampleAsts[si];
    const tNodes = baseAst.nodes;
    const cNodes = cAst.nodes;
    const cDescs = cAst.slotDescriptors;

    const alignContainer = (tParentIndex, cParentIndex) => {
      const tChildList = parentChildListOf(baseAst, tParentIndex);
      let cChildList;
      if (cParentIndex === -1) cChildList = cAst.rootIndices;
      else cChildList = cNodes[cParentIndex].childIndices || [];
      if (cParentIndex !== -1 && cChildList.length === 0 && cNodes[cParentIndex].isTextOnly && cNodes[cParentIndex].textParts) {
        // leaf concrete element has no child node entries; no inserted element children
        cChildList = [];
      }
      const cElemIndices = cChildList.filter((ci) => cNodes[ci].tag !== '#text');
      const { tElems, pairs } = computeLcsPairs(tChildList, tNodes, cElemIndices, cNodes, cDescs);

      // Determine sample-side element spans per base gap (elementIndex 0..tElems.length).
      const matchedTToC = new Map(pairs);
      const tElemOrdToConcOrd = new Map();
      for (const [tIdx, cIdx] of pairs) {
        tElemOrdToConcOrd.set(tElemOrdPosition(tElems, tIdx), cElemIndices.indexOf(cIdx));
      }

      // Collect concrete child items in order (elements + text between elements) to split per gap.
      const sampleSegs = computeSampleGapSegments(cChildList, cElemIndices, tElemOrdToConcOrd, tElems.length, cNodes, cDescs);

      // Ensure gap buckets exist for every base gap so absent texts are recorded.
      for (let g = 0; g <= tElems.length; g += 1) {
        const spanInfo = gapSpanForElementIndex(tChildList, tNodes, g);
        const startPos = spanInfo.startChildIdx;
        const endPos = spanInfo.endChildIdx;
        // Only attach sample gap segment to an existing bucket (placeholder) or create one if insertions exist.
        const seg = sampleSegs.get(g) || { inserted: [], leadText: '', tailText: '', seps: [], gapText: '' };
        if (seg.inserted.length === 0) {
          // Only record absent text if bucket already known (e.g. from placeholder); create lazily otherwise.
          for (const b of gapMap.values()) {
            if (b.parentIndex === tParentIndex && b.startChildIdx === startPos && b.endChildIdx === endPos) {
              b.perSample.set(si, { inserted: [], leadText: seg.leadText, tailText: seg.tailText, seps: seg.seps, gapText: seg.gapText, sample: si });
            }
          }
          continue;
        }
        const b = ensureGapBucket(tParentIndex, startPos, endPos);
        b.perSample.set(si, { inserted: seg.inserted, leadText: seg.leadText, tailText: seg.tailText, seps: seg.seps, gapText: seg.gapText, sample: si });
      }

      // Recurse into matched fixed element pairs.
      for (const [tIdx, cIdx] of matchedTToC.entries()) {
        alignContainer(tIdx, cIdx);
      }
    };

    alignContainer(-1, -1);
  }

  // Build conditional slot specs for each gap bucket with insertions or FragmentSlot placeholders.
  const buckets = Array.from(gapMap.values()).sort((a, b) => {
    if (a.parentIndex !== b.parentIndex) return a.parentIndex - b.parentIndex;
    return a.startChildIdx - b.startChildIdx;
  });

  const slotSpecs = [];
  const perKeyStats = {};

  for (const bucket of buckets) {
    let hasAnyInsertion = false;
    for (const rec of bucket.perSample.values()) if (rec.inserted.length > 0) hasAnyInsertion = true;
    if (!hasAnyInsertion && bucket.placeholderSlotIndices.length === 0) continue;

    const childList = parentChildListOf(baseAst, bucket.parentIndex);
    const maxObservedInGap = Math.max(
      1,
      ...Array.from(bucket.perSample.values()).map((r) => r.inserted.length),
    );

    const groupsBySig = new Map();
    for (const rec of bucket.perSample.values()) {
      for (const ref of rec.inserted) {
        const sig = elementSignatureOfNode(ref.cNodeIndex, ref.cNodes, ref.cDescs);
        if (!groupsBySig.has(sig)) groupsBySig.set(sig, []);
        groupsBySig.get(sig).push(ref);
      }
    }
    const sigs = Array.from(groupsBySig.keys()).sort(codeUnitCompare);
    if (sigs.length === 0) continue;

    const slotSingletonValues = opts.keepStaticOnSingleton !== true;
    const variantAsts = sigs.map((sig) => buildInducedVariantAst(groupsBySig.get(sig), slotSingletonValues));
    const usedVKeys = new Set();
    const variantEntries = variantAsts.map((ast, vi) => {
      let k = defaultVariantKeyFromAst(ast, vi);
      if (usedVKeys.has(k)) {
        let n = 2;
        while (usedVKeys.has(`${k}~${n}`)) n += 1;
        k = `${k}~${n}`;
      }
      usedVKeys.add(k);
      return {
        key: k,
        template: {
          nodes: ast.nodes,
          roots: ast.rootIndices,
          slots: ast.slots,
          tagShapeKey: ast.tagShapeKey,
          componentShapeKey: ast.componentShapeKey,
          componentShapeSignature: ast.componentShapeSignature,
        },
      };
    });

    // Single bucket = one conditional fragment slot position (all variants at this position share it).
    const autoName = makeSlotNameFromVariants(variantEntries, slotIndexSafe(bucket), slotSpecs, slotNameOverrides);
    const isSingleSlotPlaceholder = bucket.placeholderSlotIndices.length === 1;
    const maxCount = slotModelMaxCount(bucket, maxObservedInGap, maxRepeatOpt, opts.maxCountBySlotName, autoName);

    if (isSingleSlotPlaceholder) {
      const slotIndex = bucket.placeholderSlotIndices[0];
      const spec = {
        name: autoName,
        slotIndex,
        maxCount,
        separator: modeSeparatorOfBucket(bucket),
        variantTemplates: variantEntries,
      };
      slotSpecs.push(spec);
      perKeyStats[spec.name] = {
        variantCount: variantEntries.length,
        maxCount: spec.maxCount,
        placement: 'slotIndex',
        anchorSlotIndex: slotIndex,
        fallbackSpec: makeBucketChildSpanSpec(bucket, childList, baseAst, maxCount, variantEntries, autoName),
      };
      continue;
    }

    const spanSpec = makeBucketChildSpanSpec(bucket, childList, baseAst, maxCount, variantEntries, autoName);
    slotSpecs.push(spanSpec);
    perKeyStats[spanSpec.name] = { variantCount: variantEntries.length, maxCount: spanSpec.maxCount, placement: 'childSpan' };
  }

  const buildOpts = { exprs: opts.exprs, templateSourceId: opts.templateSourceId, meta: opts.meta };
  let model = buildConditionalModel(baseAst, slotSpecs, buildOpts);
  const countMatched = (m) => sampleAsts.reduce((acc, sAst) => acc + (matchParsedConditional(m, sAst) ? 1 : 0), 0);
  let matchedSampleCount = countMatched(model);
  if (matchedSampleCount < sampleAsts.length) {
    const fallbackSpecs = slotSpecs.map((sp) => {
      const st = perKeyStats[sp.name];
      if (st && st.placement === 'slotIndex' && st.fallbackSpec) return st.fallbackSpec;
      return sp;
    });
    try {
      const fallbackModel = buildConditionalModel(baseAst, fallbackSpecs, buildOpts);
      const fallbackMatched = countMatched(fallbackModel);
      if (fallbackMatched > matchedSampleCount) {
        model = fallbackModel;
        matchedSampleCount = fallbackMatched;
        slotSpecs.forEach((sp) => {
          const st = perKeyStats[sp.name];
          if (st && st.placement === 'slotIndex' && st.fallbackSpec) {
            st.placement = 'childSpan';
            st.maxCount = st.fallbackSpec.maxCount;
          }
        });
      }
    } catch { /* keep best model */ }
  }

  for (const st of Object.values(perKeyStats)) delete st.fallbackSpec;
  model.meta.conditionalInduction = {
    sampleCount: sampleList.length,
    parsedSampleCount: sampleAsts.length,
    matchedSampleCount,
    inferredSlotCount: model.conditional.slots.length,
    slots: perKeyStats,
  };
  return model;
}

function slotIndexSafe(bucket) {
  return bucket.placeholderSlotIndices.length === 1 ? bucket.placeholderSlotIndices[0] : null;
}

// Note: auto-induced wrap values use modeOfCounts (most frequent wrap across samples);
// when samples mix different wraps, only the majority-wrap samples are covered by that position.
function makeBucketChildSpanSpec(bucket, childList, baseAst, maxCount, variantEntries, name) {
  const baseGapText = staticTextOfTextNodes(baseAst.nodes, childList, bucket.startChildIdx, bucket.endChildIdx);
  const absentCounts = new Map();
  const leadCounts = new Map();
  const tailCounts = new Map();
  for (const rec of bucket.perSample.values()) {
    if (rec.inserted.length === 0) {
      bumpCount(absentCounts, rec.gapText !== undefined ? rec.gapText : baseGapText);
    } else {
      bumpCount(leadCounts, rec.leadText || '');
      bumpCount(tailCounts, rec.tailText || '');
    }
  }
  return {
    name,
    placement: { type: 'childSpan', parentIndex: bucket.parentIndex, startChildIdx: bucket.startChildIdx, endChildIdx: bucket.endChildIdx },
    maxCount,
    emptyHtml: absentCounts.size > 0 ? modeOfCounts(absentCounts) : baseGapText,
    beforeHtml: leadCounts.size > 0 ? modeOfCounts(leadCounts) : baseGapText,
    afterHtml: tailCounts.size > 0 ? modeOfCounts(tailCounts) : '',
    separator: modeSeparatorOfBucket(bucket),
    variantTemplates: variantEntries,
  };
}

function makeSlotNameFromVariants(variantEntries, slotIndex, existingSpecs, overrides) {
  if (slotIndex !== null && overrides && overrides[slotIndex]) return String(overrides[slotIndex]);
  const keys = variantEntries.map((v) => v.key).slice(0, 3);
  let base = keys.map((k) => {
    const dot = k.indexOf('.');
    const token = dot !== -1 ? k.slice(dot + 1).split('.')[0] : k;
    return token.replace(/[^A-Za-z0-9_$-]/g, '') || 'frag';
  }).join('_');
  if (!base || /^\d/.test(base)) base = 'frag_' + base;
  if (existingSpecs.some((s) => s.name === base)) {
    let n = 2;
    while (existingSpecs.some((s) => s.name === `${base}_${n}`)) n += 1;
    base = `${base}_${n}`;
  }
  return base;
}

function slotModelMaxCount(bucket, maxObservedInGap, maxRepeatOpt, maxCountBySlotName, explicitName) {
  if (maxCountBySlotName && explicitName && maxCountBySlotName[explicitName]) return maxCountBySlotName[explicitName];
  if (maxObservedInGap > 1 || bucket.placeholderSlotIndices.length > 0 && maxObservedInGap > 1) {
    return maxRepeatOpt || Math.max(maxObservedInGap, 16);
  }
  return maxRepeatOpt || 1;
}

function modeSeparatorOfBucket(bucket) {
  const sepCounts = new Map();
  for (const rec of bucket.perSample.values()) {
    if (rec.seps && rec.seps.length) {
      for (const s of rec.seps) bumpCount(sepCounts, s);
    }
  }
  return sepCounts.size > 0 ? modeOfCounts(sepCounts) : '';
}

function tElemOrdPosition(tElems, tIdx) {
  return tElems.indexOf(tIdx);
}

function computeSampleGapSegments(cChildList, cElemIndices, tElemOrdToConcOrd, baseElemCount, cNodes, cDescs) {
  // Map concrete element ordinal position -> concrete index in cChildList.
  const result = new Map();
  const matchedConcOrds = new Set(tElemOrdToConcOrd.values());

  // For each base gap g, sample elements strictly between matched fixed element for base g-1 and base g.
  for (let g = 0; g <= baseElemCount; g += 1) {
    const prevConcOrd = g === 0 ? -1 : tElemOrdToConcOrd.has(g - 1) ? tElemOrdToConcOrd.get(g - 1) : prevMatchedConcOrdBefore(g);
    const nextConcOrd = g === baseElemCount ? cElemIndices.length : (() => {
      for (let bg = g; bg < baseElemCount; bg += 1) {
        if (tElemOrdToConcOrd.has(bg)) return tElemOrdToConcOrd.get(bg);
      }
      return cElemIndices.length;
    })();
    const startConcOrd = prevConcOrd === undefined ? -1 : prevConcOrd;

    const elements = [];
    for (let co = startConcOrd + 1; co < nextConcOrd; co += 1) {
      if (!matchedConcOrds.has(co)) {
        elements.push({ cNodes, cNodeIndex: cElemIndices[co], cDescs });
      }
    }

    // Compute leadText, tailText, seps and gapText from cChildList positions.
    const childPosOfConcElemOrd = (ord) => {
      if (ord < 0 || ord >= cElemIndices.length) return ord < 0 ? -1 : cChildList.length;
      return cChildList.indexOf(cElemIndices[ord]);
    };
    let leadText = '';
    let tailText = '';
    let gapText = '';
    const seps = [];
    const textBetweenChildPositions = (fromPosExcl, toPosExcl) => {
      let s = '';
      for (let p = fromPosExcl + 1; p < toPosExcl; p += 1) {
        const n = cNodes[cChildList[p]];
        if (n && n.tag === '#text') s += partsToPlainText(n.textParts || [''], cDescs);
      }
      return s;
    };

    const prevBoundPos = childPosOfConcElemOrd(startConcOrd);
    const nextBoundPos = childPosOfConcElemOrd(nextConcOrd);
    gapText = textBetweenChildPositions(prevBoundPos, nextBoundPos);

    if (elements.length > 0) {
      const firstElPos = cChildList.indexOf(elements[0].cNodeIndex);
      const lastElPos = cChildList.indexOf(elements[elements.length - 1].cNodeIndex);
      leadText = textBetweenChildPositions(prevBoundPos, firstElPos);
      tailText = textBetweenChildPositions(lastElPos, nextBoundPos);
      for (let k = 0; k + 1 < elements.length; k += 1) {
        const p1 = cChildList.indexOf(elements[k].cNodeIndex);
        const p2 = cChildList.indexOf(elements[k + 1].cNodeIndex);
        seps.push(textBetweenChildPositions(p1, p2));
      }
    }
    const insertedLead = elements.map((el, k) => k === 0 ? leadText : (seps[k - 1] || ''));
    result.set(g, { inserted: elements, leadText, tailText, seps, gapText, insertedLead });
  }
  return result;

  function prevMatchedConcOrdBefore(g) {
    for (let bg = g - 1; bg >= 0; bg -= 1) {
      if (tElemOrdToConcOrd.has(bg)) return tElemOrdToConcOrd.get(bg);
    }
    return -1;
  }
}

// ---------------------------------------------------------------------------
// Public compile / bundle-entry helpers

/**
 * Compile a conditional template model into a bundleEntry-compatible object with
 * precompiled segment plans, conditional slots and conditionalShapeKey.
 * Pure data output (JSON-serializable, no functions, no circular references).
 *
 * Accepted call forms:
 *   compileConditionalTemplateBundle(baseTemplateOrBundleEntry, { conditionalSlots: [...] })
 *   compileConditionalTemplateBundle(baseTemplateOrBundleEntry, { samples: [...], ... }) // auto induction
 *   compileConditionalTemplateBundle({ baseTemplate | base, conditionalSlots | samples, ... })
 */
export function compileConditionalTemplateBundle(baseInput, options = {}) {
  let base = baseInput;
  let opts = options || {};
  if (baseInput && typeof baseInput === 'object' && !Array.isArray(baseInput) && !Array.isArray(baseInput.nodes)
    && (baseInput.baseTemplate !== undefined || baseInput.base !== undefined || baseInput.baseBundleEntry !== undefined)
    && (baseInput.conditionalSlots !== undefined || baseInput.samples !== undefined)) {
    base = baseInput.baseTemplate !== undefined ? baseInput.baseTemplate
      : baseInput.base !== undefined ? baseInput.base : baseInput.baseBundleEntry;
    opts = { ...baseInput, ...opts };
  }
  if (base && typeof base === 'object' && base.kind === 'aot-conditional-template-entry' && base.conditional
    && (!opts || (!opts.conditionalSlots && !opts.samples))) {
    return JSON.parse(JSON.stringify(base));
  }
  if (opts && Array.isArray(opts.conditionalSlots)) {
    return buildConditionalModel(base, opts.conditionalSlots, opts);
  }
  if (opts && Array.isArray(opts.samples)) {
    return extractConditionalFragmentModel(base, opts.samples, opts);
  }
  return buildConditionalModel(base, [], opts);
}

/**
 * Opt-in helper: return a new aotTemplates map where selected entries carry conditional fields.
 * Never mutates bundleResult and never writes generated/ or snapshot files on disk.
 */
export function withConditionalTemplates(bundleResult, specsByGame) {
  if (!bundleResult || !bundleResult.aotTemplates) {
    throw new TypeError('withConditionalTemplates: expected result of buildAotBundle (with aotTemplates)');
  }
  const out = JSON.parse(JSON.stringify(bundleResult.aotTemplates));
  for (const [gameId, byId] of Object.entries(specsByGame || {})) {
    if (!out[gameId]) out[gameId] = {};
    for (const [templateSourceId, spec] of Object.entries(byId || {})) {
      const existing = out[gameId][templateSourceId] || null;
      const baseInput = spec.baseTemplate !== undefined ? spec.baseTemplate
        : spec.base !== undefined ? spec.base : existing;
      const entry = compileConditionalTemplateBundle(baseInput, spec);
      entry.meta = {
        ...(entry.meta || {}),
        templateSourceId,
        ...(existing && existing.meta ? {
          file: existing.meta.file,
          line: existing.meta.line,
          col: existing.meta.col,
          fragmentKind: existing.meta.fragmentKind,
          parentTemplateSourceId: existing.meta.parentTemplateSourceId,
        } : {}),
      };
      out[gameId][templateSourceId] = entry;
    }
  }
  return out;
}

function isSingleElementTemplateAst(ast) {
  const elems = ast.rootIndices.filter((ri) => ast.nodes[ri].tag !== '#text');
  return elems.length === 1;
}

/**
 * Real-data analysis over an M0a report game entry + skeleton snapshot map + known child templates:
 * counts templates able to express inserting 1 optional child sub-template (maxCount: 1 fragment slot
 * verified by 0-instance and 1-instance render + match round-trip). Pure function (no file IO).
 */
export function analyzeOptionalChildTemplateCoverage(gameReport, skeletonsById, options = {}) {
  const topTemplates = gameReport && Array.isArray(gameReport.topTemplates) ? gameReport.topTemplates : [];
  const candidates = [];
  const addCandidate = (key, html, exprs, origin, priority, parentTemplateSourceId) => {
    if (typeof html !== 'string' || !html.trim()) return;
    try {
      const ast = normalizeTemplateInput(html, { exprs });
      if (!isSingleElementTemplateAst(ast)) return;
      candidates.push({ key, html, exprs: exprs || null, origin, priority, parentTemplateSourceId: parentTemplateSourceId || null, ast });
    } catch { /* skip unparseable candidate */ }
  };

  for (const t of topTemplates) {
    const rec = skeletonsById ? skeletonsById[t.templateSourceId] : null;
    if (rec && typeof rec.rawSkeletonText === 'string') {
      const isChild = Boolean(t.isChildTemplate || t.parentTemplateSourceId);
      addCandidate(
        t.templateSourceId,
        rec.rawSkeletonText,
        rec.exprs,
        isChild ? 'm0aChildTemplate' : 'topTemplate',
        t.parentTemplateSourceId ? 0 : isChild ? 2 : 4,
        t.parentTemplateSourceId || null,
      );
    }
    for (const ev of Array.isArray(t.variationEvidence) ? t.variationEvidence : []) {
      for (const lit of Array.isArray(ev.branchOrInlineLiterals) ? ev.branchOrInlineLiterals : []) {
        addCandidate(`${t.templateSourceId}::literal`, lit, null, 'ternaryBranchLiteral', 1, t.templateSourceId);
      }
    }
  }
  for (const extra of Array.isArray(options.knownChildTemplates) ? options.knownChildTemplates : []) {
    addCandidate(extra.templateSourceId || extra.key || 'known', extra.html || extra.rawSkeletonText, extra.exprs, 'knownChildTemplate', 3, extra.parentTemplateSourceId || null);
  }

  const uniqueCandidates = [];
  const seenCand = new Set();
  for (const c of candidates) {
    const sig = `${c.ast.componentShapeSignature}#${c.ast.slots.length}#${c.parentTemplateSourceId || ''}`;
    if (seenCand.has(sig)) {
      const prev = uniqueCandidates.find((u) => `${u.ast.componentShapeSignature}#${u.ast.slots.length}#${u.parentTemplateSourceId || ''}` === sig);
      if (prev && c.priority < prev.priority) {
        uniqueCandidates.splice(uniqueCandidates.indexOf(prev), 1, c);
      }
      continue;
    }
    seenCand.add(sig);
    uniqueCandidates.push(c);
  }

  const results = [];
  let expressibleCount = 0;
  let withPlaceholderCount = 0;

  for (const t of topTemplates) {
    const rec = skeletonsById ? skeletonsById[t.templateSourceId] : null;
    if (!rec || typeof rec.rawSkeletonText !== 'string') continue;
    let baseAst;
    try {
      baseAst = normalizeTemplateInput(rec.rawSkeletonText, { exprs: rec.exprs });
    } catch {
      continue;
    }
    const fragSlotIndices = baseAst.slots
      .filter((s) => s.m0aSlotType === 'FragmentSlot' && !s.attrName)
      .map((s) => s.slotIndex);
    if (fragSlotIndices.length > 0) withPlaceholderCount += 1;

    // Candidate order: own declared child templates (parentTemplateSourceId === t.templateSourceId),
    // then ternary inline branch literals belonging to t, then other M0a child templates.
    const ownDirect = uniqueCandidates.filter((c) => c.parentTemplateSourceId === t.templateSourceId && c.origin === 'm0aChildTemplate');
    const ownInline = uniqueCandidates.filter((c) => c.parentTemplateSourceId === t.templateSourceId && c.origin === 'ternaryBranchLiteral');
    const otherChildren = uniqueCandidates
      .filter((c) => c.parentTemplateSourceId !== t.templateSourceId)
      .sort((a, b) => a.priority - b.priority || codeUnitCompare(a.key, b.key));
    const orderedCandidates = [...ownDirect, ...ownInline, ...otherChildren];

    let supported = false;
    let supportedSlots = 0;
    const examples = [];

    for (const slotIndex of fragSlotIndices) {
      let slotSupported = false;
      for (const cand of orderedCandidates) {
        if (cand.key === t.templateSourceId) continue;
        try {
          const model = buildConditionalModel(baseAst, [{
            name: 'probeFrag',
            slotIndex,
            maxCount: 1,
            variantTemplates: [{ key: cand.key, template: cand.html, exprs: cand.exprs }],
          }]);
          const variantKey = model.conditional.slots[0].variants[0].key;
          const baseVals = makeSyntheticSlotValuesForEntry(baseAst.slots);
          const subVals = makeSyntheticSlotValuesForEntry(cand.ast.slots);
          const h0 = instantiateConditionalTemplate(model, baseVals, { probeFrag: null });
          const h1 = instantiateConditionalTemplate(model, { ...baseVals, probeFrag: subVals }, { probeFrag: variantKey });
          const m1 = matchConditionalHtml(model, h1);
          const m0 = matchConditionalHtml(model, h0);
          if (m1.matched && m0.matched && m1.variantSelection.probeFrag === variantKey && m0.variantSelection.probeFrag === null) {
            slotSupported = true;
            if (!slotSupported.donePair) {
              examples.push({ anchorSlotIndex: slotIndex, childTemplateKey: cand.key, childOrigin: cand.origin });
              if (examples.length >= 3) break;
            }
          }
        } catch { /* candidate not compatible with this slot */ }
      }
      if (slotSupported) {
        supported = true;
        supportedSlots += 1;
      }
    }

    if (supported) expressibleCount += 1;
    results.push({
      templateSourceId: t.templateSourceId,
      expressible: supported,
      isChildTemplate: Boolean(t.isChildTemplate),
      parentTemplateSourceId: t.parentTemplateSourceId || null,
      fragmentSlotCount: fragSlotIndices.length,
      verifiedMaxCountOneFragmentSlots: supportedSlots,
      examples,
    });
  }

  const loopChildTemplates = Array.isArray(gameReport.childTemplates) ? gameReport.childTemplates : [];
  return {
    totalTopTemplates: topTemplates.length,
    analyzedTemplates: results.length,
    childTemplatesInReport: loopChildTemplates.length,
    childTemplatesExpressibleCount: results.filter((r) => {
      if (!r.expressible) return false;
      return loopChildTemplates.some((ct) => ct && ct.templateSourceId === r.templateSourceId);
    }).length,
    templatesWithFragmentSlotPlaceholder: withPlaceholderCount,
    candidateChildSubTemplates: uniqueCandidates.length,
    expressibleSingleOptionalChildCount: expressibleCount,
    expressibleTemplateSourceIds: results.filter((r) => r.expressible).map((r) => r.templateSourceId),
    details: results,
  };
}

function makeSyntheticSlotValuesForEntry(slots) {
  const out = {};
  for (const s of slots || []) {
    if (s.m0aSlotType === 'FragmentSlot') continue;
    if (s.kind === 'attr') out[s.slotIndex] = 'assets/test-icon.png';
    else if (s.kind === 'class') out[s.slotIndex] = 'common';
    else if (s.kind === 'style') out[s.slotIndex] = '#7fa8c9';
    else out[s.slotIndex] = `V${s.slotIndex}`;
  }
  return out;
}
