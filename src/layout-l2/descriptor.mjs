import { openContainer, readStringPoolFromContainer, getString } from '../ir/container.mjs';
import { patchNodeIds } from '../ir/lk2-patch.mjs';
import { LK2_OPCODES, normalizeDeltaOps, normalizeStyle } from '../lk2/frame.mjs';
import {
  buildTextBundle,
  formatStyleValue,
  isLayoutStyleProp,
  normalizeCssPropName,
  normalizeKernelStyle,
} from './style-normalize.mjs';

const U32_NONE = 0xffffffff;

function isObject(value) {
  return value !== null && typeof value === 'object';
}

function isPlainObject(value) {
  return isObject(value) && !Array.isArray(value) && !ArrayBuffer.isView(value) && !(value instanceof ArrayBuffer);
}

export const STRUCTURAL_CHANGE_NAMES = new Set([
  'tag', 'intrinsic', 'transformContainingBlock', 'transform_containing_block',
  'colSpan', 'colspan', 'columnSpan', 'rowSpan', 'rowspan', 'firstLine', 'first-line',
]);

function safeGet(obj, key) {
  try {
    if (obj == null) return undefined;
    return obj[key];
  } catch {
    return undefined;
  }
}

function safeHas(obj, key) {
  try {
    if (obj == null || (typeof obj !== 'object' && typeof obj !== 'function')) return false;
    return key in obj;
  } catch {
    return false;
  }
}

function safeString(value, fallback) {
  try {
    if (value == null) return fallback;
    return typeof value === 'string' ? value : String(value);
  } catch {
    return fallback;
  }
}

function safeStringify(value) {
  try {
    const text = JSON.stringify(value);
    return text === undefined ? 'null' : text;
  } catch {
    try {
      return JSON.stringify(String(value));
    } catch {
      return '"[unserializable]"';
    }
  }
}

function toSpan(value) {
  try {
    if (value == null) return 1;
    let n;
    if (typeof value === 'bigint') {
      if (value < 1n || value > 9007199254740991n) return 1;
      n = Number(value);
    } else if (typeof value === 'string') {
      if (!/^-?\d+(?:\.\d+)?$/.test(value.trim())) return 1;
      n = Number(value);
    } else if (typeof value === 'number') {
      n = value;
    } else {
      return 1;
    }
    if (!Number.isFinite(n)) return 1;
    const floored = Math.floor(n);
    return floored >= 1 ? floored : 1;
  } catch {
    return 1;
  }
}

function sanitizeLocalIndex(value) {
  try {
    if (typeof value === 'number') {
      return Number.isInteger(value) && value >= 0 ? value + 0 : null;
    }
    if (typeof value === 'bigint') {
      return value >= 0n && value <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(value) : null;
    }
    if (typeof value === 'string') {
      const trimmed = value.trim();
      if (!/^\d+$/.test(trimmed)) return null;
      const n = Number(trimmed);
      return Number.isSafeInteger(n) ? n : null;
    }
    return null;
  } catch {
    return null;
  }
}

function validKernelId(value) {
  try {
    if (typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= 0xfffffffe) return value;
    if (typeof value === 'bigint' && value >= 1n && value <= BigInt(0xfffffffe)) return Number(value);
    return undefined;
  } catch {
    return undefined;
  }
}

function sanitizeRootPx(value, fallback = 16) {
  try {
    let n;
    if (typeof value === 'number') n = value;
    else if (typeof value === 'bigint') n = Number(value);
    else if (typeof value === 'string') n = Number(value.trim());
    else return fallback;
    return Number.isFinite(n) && n > 0 ? n : fallback;
  } catch {
    return fallback;
  }
}

function sanitizeMetricsRev(value) {
  try {
    let n;
    if (typeof value === 'number') n = value;
    else if (typeof value === 'bigint') n = Number(value);
    else if (typeof value === 'string' && /^-?\d+$/.test(value.trim())) n = Number(value);
    else return 0;
    if (!Number.isFinite(n)) return 0;
    const floored = Math.floor(n);
    return floored >= 0 && floored <= 0xffffffff ? floored : 0;
  } catch {
    return 0;
  }
}

function resolveKernelIdForLocal(local, contextValues, node) {
  const nodeIds = contextValues ? safeGet(contextValues, 'nodeIds') : undefined;
  if (nodeIds && typeof nodeIds === 'object') {
    const valid = validKernelId(safeGet(nodeIds, local));
    if (valid !== undefined) return valid;
  }
  const base = validKernelId(contextValues ? safeGet(contextValues, 'nodeBaseId') : undefined);
  if (base !== undefined) {
    const computed = base + local;
    if (computed <= 0xfffffffe) return computed;
  }
  const override = node ? validKernelId(safeGet(node, 'kernelNodeIdOverride')) : undefined;
  if (override !== undefined) return override;
  return local + 1;
}

function isStructuralChangeName(name) {
  try {
    if (typeof name !== 'string') return false;
    if (STRUCTURAL_CHANGE_NAMES.has(name)) return true;
    return STRUCTURAL_CHANGE_NAMES.has(normalizeCssPropName(name));
  } catch {
    return false;
  }
}

function styleContentKey(style) {
  return JSON.stringify(normalizeStyle(style || {}));
}

function safeStyleContentKey(style) {
  try {
    return styleContentKey(style);
  } catch {
    return `invalid:${safeStringify(style)}`;
  }
}

export function textContentKey(bundle) {
  return safeStringify(bundle || {});
}

export function nodeExtraKey(node) {
  const source = node && typeof node === 'object' ? node : {};
  return safeStringify({
    tag: safeGet(source, 'tag'),
    intrinsic: safeGet(source, 'intrinsic') || null,
    firstLine: safeGet(source, 'firstLine') || null,
    tcb: Boolean(safeGet(source, 'transformContainingBlock')),
    colSpan: toSpan(safeGet(source, 'colSpan')),
    rowSpan: toSpan(safeGet(source, 'rowSpan')),
  });
}

function childrenOf(raw) {
  if (!raw || typeof raw !== 'object') return [];
  const children = safeGet(raw, 'children');
  if (Array.isArray(children)) return children;
  const childNodes = safeGet(raw, 'childNodes');
  if (Array.isArray(childNodes)) return childNodes;
  const fallback = safeGet(raw, '_children');
  if (Array.isArray(fallback)) return fallback;
  return [];
}

function isTextLike(raw) {
  try {
    if (!raw || typeof raw !== 'object') {
      return typeof raw === 'string' || typeof raw === 'number' || typeof raw === 'bigint';
    }
    const nodeType = safeGet(raw, 'nodeType');
    const kind = safeGet(raw, 'kind');
    const type = safeGet(raw, 'type');
    if (nodeType === 3 || kind === 'text' || type === 'text') {
      const tagValue = safeGet(raw, 'tag');
      return !tagValue || tagValue === '#text';
    }
    const tag = safeGet(raw, 'tag') ?? safeGet(raw, 'tagName');
    return tag === '#text';
  } catch {
    return false;
  }
}

function flatParentIndex(node) {
  const raw = safeGet(node, 'parentLocalIndex') ?? safeGet(node, 'parentIdx') ?? safeGet(node, 'parentLocalIdx') ?? safeGet(node, 'parent') ?? null;
  if (raw === null || raw === undefined || raw === U32_NONE || raw === -1) return null;
  const idx = sanitizeLocalIndex(raw);
  return idx;
}

function flatNodesToTree(nodes) {
  const list = Array.isArray(nodes) ? nodes : [];
  const copy = list.map((n) => {
    const base = n && typeof n === 'object' ? n : {};
    const spread = {};
    try {
      for (const key of Object.keys(base)) {
        try {
          spread[key] = base[key];
        } catch {
          // Skip throwing / accessor-throwing fields while copying a flat node.
        }
      }
    } catch {
      // Fall through with whatever fields were copied.
    }
    return { ...spread, children: [] };
  });
  const roots = [];
  for (let i = 0; i < copy.length; i += 1) {
    let parentIdx = flatParentIndex(copy[i]);
    if (parentIdx !== null && (parentIdx >= i || !copy[parentIdx])) parentIdx = null;
    copy[i].__parentLocalIndex = parentIdx;
    if (parentIdx === null) roots.push(copy[i]);
    else copy[parentIdx].children.push(copy[i]);
  }
  return roots;
}

function isFlatNodeList(nodes) {
  if (!Array.isArray(nodes) || nodes.length === 0) return false;
  const first = nodes[0];
  if (!first || typeof first !== 'object') return false;
  const hasParent = safeGet(first, 'parentLocalIndex') !== undefined
    || safeGet(first, 'parentIdx') !== undefined
    || safeGet(first, '__parentLocalIndex') !== undefined;
  return hasParent && !safeGet(first, 'children');
}

function findRootList(input) {
  try {
    if (input == null) return [];
    if (Array.isArray(input)) return input;
    if (typeof input !== 'object') return [];
    const nodes = safeGet(input, 'nodes');
    if (Array.isArray(nodes) && nodes.length > 0 && isFlatNodeList(nodes)) {
      return flatNodesToTree(nodes);
    }
    for (const key of ['skeleton', 'root', 'tree', 'dom', 'virtualTree', 'rootNode']) {
      const v = safeGet(input, key);
      if (!v) continue;
      if (Array.isArray(v)) return v;
      if (isObject(v)) {
        const nestedNodes = safeGet(v, 'nodes');
        if (Array.isArray(nestedNodes) && nestedNodes.length > 0) {
          const firstNested = nestedNodes[0];
          if (firstNested && (safeGet(firstNested, 'parentLocalIndex') !== undefined || safeGet(firstNested, 'parentIdx') !== undefined)) {
            return flatNodesToTree(nestedNodes);
          }
        }
        return [v];
      }
    }
    if (Array.isArray(nodes)) return nodes;
    if (safeGet(input, 'tag') || safeGet(input, 'tagName') || safeGet(input, 'children') || safeGet(input, 'childNodes')) return [input];
    const rootNode = safeGet(input, 'rootNode');
    if (rootNode && isObject(rootNode)) return [rootNode];
    return [];
  } catch {
    return [];
  }
}

const REGISTRY_PROTOTYPE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

export function resolveTemplateFromRegistry(registry, ref) {
  try {
    if (ref == null) return null;
    if (Array.isArray(ref)) return { nodes: ref };
    if (isObject(ref)) {
      const looksLikeTemplate = safeGet(ref, 'nodes') || safeGet(ref, 'skeleton') || safeGet(ref, 'tree')
        || safeGet(ref, 'root') || safeGet(ref, 'tag') || safeGet(ref, 'tagName')
        || safeGet(ref, 'slots') || safeGet(ref, 'layout');
      if (looksLikeTemplate) return ref;
    }
    const id = isObject(ref) ? (safeGet(ref, 'templateId') ?? safeGet(ref, 'id')) : ref;
    if (!registry || (typeof registry !== 'object' && typeof registry !== 'function')) {
      return isObject(ref) ? ref : null;
    }
    const tryGet = (fn, thisArg) => {
      try {
        if (typeof fn !== 'function') return null;
        return fn.call(thisArg, id) || null;
      } catch {
        return null;
      }
    };
    let getFn;
    try { getFn = registry.get; } catch { getFn = undefined; }
    if (typeof getFn === 'function') {
      const found = tryGet(getFn, registry);
      if (found) return found;
    }
    let getTemplateFn;
    try { getTemplateFn = registry.getTemplate; } catch { getTemplateFn = undefined; }
    if (typeof getTemplateFn === 'function') {
      const found = tryGet(getTemplateFn, registry);
      if (found) return found;
    }
    let templates;
    try { templates = registry.templates; } catch { templates = undefined; }
    if (templates && typeof templates === 'object') {
      let templatesGet;
      try { templatesGet = templates.get; } catch { templatesGet = undefined; }
      if (typeof templatesGet === 'function') {
        const found = tryGet(templatesGet, templates);
        if (found) return found;
      }
    }
    if (Array.isArray(templates)) {
      let found = null;
      try {
        found = templates.find((t) => {
          try {
            return Boolean(t) && (safeGet(t, 'templateId') === id || safeGet(t, 'id') === id);
          } catch {
            return false;
          }
        }) || null;
      } catch {
        found = null;
      }
      if (found) return found;
    }
    if (isPlainObject(registry) && (typeof id === 'string' || typeof id === 'number')) {
      const key = String(id);
      if (!REGISTRY_PROTOTYPE_KEYS.has(key) && Object.prototype.hasOwnProperty.call(registry, key)) {
        try {
          const value = registry[key];
          if (value) return value;
        } catch {
          // Throwing plain-registry entry resolves as a miss.
        }
      }
    }
    return isObject(ref) ? ref : null;
  } catch {
    return isObject(ref) ? ref : null;
  }
}

function decodeStringsForContainer(container) {
  const poolSec = container.sectionByType(0x0002);
  const pool = poolSec ? readStringPoolFromContainer(container, poolSec.index) : null;
  return (idx) => (pool && idx !== U32_NONE ? getString(pool, idx) : '');
}

export function decodeAir1Templates(buffer, options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const container = openContainer(buffer, safeGet(opts, 'containerOptions') || {});
  const strAt = decodeStringsForContainer(container);
  const tplSec = container.sectionByType(0x0003);
  const nodeSec = container.sectionByType(0x0004);
  const slotSec = container.sectionByType(0x0005);
  if (!tplSec) return [];
  const tplU32 = container.viewU32(tplSec.index);
  const nodeU32 = nodeSec ? container.viewU32(nodeSec.index) : null;
  const slotU32 = slotSec ? container.viewU32(slotSec.index) : null;

  let extU32 = null;
  const extSec = container.sectionByType(0x0020);
  if (extSec) extU32 = container.viewU32(extSec.index);

  const out = [];
  for (let t = 0; t < tplSec.elementCount; t += 1) {
    const tb = t * 8;
    const nodeCount = tplU32[tb + 3];
    const firstNode = tplU32[tb + 4];
    const slotCount = tplU32[tb + 5];
    const firstSlot = tplU32[tb + 6];
    const nodes = [];
    if (nodeU32) {
      for (let n = 0; n < nodeCount; n += 1) {
        const nb = (firstNode + n) * 8;
        const p = nodeU32[nb];
        nodes.push({
          parentLocalIndex: p === U32_NONE ? null : p,
          tag: strAt(nodeU32[nb + 1]) || 'div',
          staticClasses: strAt(nodeU32[nb + 2]) || '',
          childStartIndex: nodeU32[nb + 3],
          childCount: nodeU32[nb + 4],
          firstSlotLocalIdx: nodeU32[nb + 5],
          slotLocalCount: nodeU32[nb + 6],
          nodeFlags: nodeU32[nb + 7],
          style: {},
        });
      }
    }
    const slots = [];
    for (let s = 0; s < slotCount && slotU32; s += 1) {
      const sb = (firstSlot + s) * 8;
      const kind = slotU32[sb];
      slots.push({
        index: s,
        localIndex: s,
        slotLocalIndex: s,
        kind,
        type: kind === 1 ? 'text' : (kind === 5 ? 'visibility' : (kind === 4 ? 'state' : 'field')),
        ownerNodeLocalIndex: slotU32[sb + 1],
        byteOffset: slotU32[sb + 2],
        fieldByteOffset: slotU32[sb + 2],
        slotFlags: slotU32[sb + 4],
        flags: slotU32[sb + 4],
        param0: slotU32[sb + 5],
        param1: slotU32[sb + 6],
        param2: slotU32[sb + 7],
      });
    }
    let templateId = strAt(tplU32[tb]) || `air1:${t}`;
    if (extU32 && extU32[t * 12 + 1] !== undefined && extU32[t * 12 + 1] > 0xffff) templateId = extU32[t * 12 + 1];
    out.push({
      templateId: safeGet(opts, 'templateIdPrefix') ? `${safeGet(opts, 'templateIdPrefix')}${templateId}` : templateId,
      templateIndex: t,
      variantOfTemplateId: tplU32[tb + 2] === U32_NONE ? null : tplU32[tb + 2],
      flags: tplU32[tb + 7],
      nodeCount,
      nodes,
      slots,
    });
  }
  return out;
}

function shallowCopySafe(source) {
  const out = {};
  if (!source || typeof source !== 'object') return out;
  let keys = [];
  try {
    keys = Object.keys(source);
  } catch {
    return out;
  }
  for (const key of keys) {
    try {
      const value = source[key];
      if (key === '__proto__') {
        Object.defineProperty(out, key, { value, enumerable: true, writable: true, configurable: true });
      } else {
        out[key] = value;
      }
    } catch {
      // Drop fields whose accessor throws; the remaining shape stays usable.
    }
  }
  return out;
}

export function buildTemplatePlan(templateInput, options = {}) {
  void options;
  const template = (templateInput && typeof templateInput === 'object') ? templateInput : { nodes: [] };
  const rootList = findRootList(template);
  const localNodes = [];
  const rawSlots = safeGet(template, 'slots');
  const templateSlots = Array.isArray(rawSlots) ? rawSlots : [];

  const normalizeSlot = (s, idx) => {
    try {
      if (!s || typeof s !== 'object') return null;
      const typeRaw = safeGet(s, 'type') ?? safeGet(s, 'kind');
      let type = typeof typeRaw === 'string' ? typeRaw.toLowerCase() : 'style';
      const numericType = typeof typeRaw === 'bigint' ? Number(typeRaw) : typeRaw;
      if (numericType === 1 || type === 'textslot') type = 'text';
      else if (numericType === 5 || type === 'visibilityslot') type = 'visibility';
      else if (numericType === 4 || type === 'stateslot') type = 'state';
      else if (numericType === 2 || type === 'progress' || type === 'progressslot') type = 'progress';
      else if (type === 'styleslot' || type === 'css') type = 'style';
      const rawName = safeGet(s, 'name') ?? safeGet(s, 'slotName');
      const name = rawName != null && String(rawName) !== '' ? safeString(rawName, `slot${idx}`) : `slot${idx}`;
      return {
        ...shallowCopySafe(s),
        __index: idx,
        name,
        type,
        kind: safeGet(s, 'kind') ?? safeGet(s, 'type'),
      };
    } catch {
      return null;
    }
  };

  const MAX_PLAN_DEPTH = 512;
  const visit = (raw, parentLocalIndex, childOrder, path, depth, ancestors) => {
    const isObjectRaw = raw && typeof raw === 'object';
    const obj = isObjectRaw ? raw : { kind: 'text', text: safeString(raw ?? '', '') };
    const textLike = isTextLike(obj);
    const localIndex = localNodes.length;
    const rawTag = safeGet(obj, 'tag') ?? safeGet(obj, 'tagName') ?? 'div';
    const tag = textLike ? '#text' : safeString(rawTag, 'div').toLowerCase();
    const textSource = textLike
      ? (safeGet(obj, 'text') ?? safeGet(obj, 'nodeValue') ?? safeGet(obj, 'textContent') ?? safeGet(obj, 'value') ?? '')
      : (safeGet(obj, 'text') ?? safeGet(obj, 'textContent') ?? '');
    const rec = {
      localIndex,
      index: localIndex,
      parentLocalIndex,
      parentIndex: parentLocalIndex,
      order: childOrder,
      tag,
      kind: textLike ? 'text' : 'element',
      text: safeString(textSource, ''),
      path,
      inline: safeGet(obj, 'inline') || null,
      textMetrics: safeGet(obj, 'textMetrics') || null,
      fontMetrics: safeGet(obj, 'fontMetrics') || null,
      intrinsic: safeGet(obj, 'intrinsic') || null,
      firstLine: safeGet(obj, 'firstLine') || null,
      colSpan: toSpan(safeGet(obj, 'colSpan')),
      rowSpan: toSpan(safeGet(obj, 'rowSpan')),
      transformContainingBlock: Boolean(safeGet(obj, 'transformContainingBlock') || safeGet(obj, 'transform_containing_block')),
      baseStyle: safeGet(obj, 'style') || safeGet(obj, 'computed') || safeGet(obj, '_computed') || null,
      childLocalIndices: [],
    };
    localNodes.push(rec);
    if (parentLocalIndex !== null) localNodes[parentLocalIndex].childLocalIndices.push(localIndex);
    if (depth >= MAX_PLAN_DEPTH) return localIndex;
    const kids = childrenOf(obj);
    const nextAncestors = isObjectRaw ? [...ancestors, obj] : ancestors;
    for (let ci = 0; ci < kids.length; ci += 1) {
      const kid = kids[ci];
      if (kid && typeof kid === 'object' && nextAncestors.includes(kid)) continue;
      visit(kid, localIndex, ci, `${path}.${ci}`, depth + 1, nextAncestors);
    }
    return localIndex;
  };

  const rootLocalIndices = [];
  for (let ri = 0; ri < rootList.length; ri += 1) {
    if (rootList[ri] == null) continue;
    rootLocalIndices.push(visit(rootList[ri], null, rootLocalIndices.length, `r${ri}`, 0, []));
  }

  const allSlots = [];
  const seenSlotNames = new Set();
  const pushSlot = (slot) => {
    if (!slot) return;
    if (seenSlotNames.has(slot.name)) return;
    seenSlotNames.add(slot.name);
    slot.slotIndex = allSlots.length;
    allSlots.push(slot);
  };

  templateSlots.forEach((s, idx) => {
    const ns = normalizeSlot(s, idx);
    if (!ns) return;
    if (ns.targetLocalIndices === undefined && ns.targetLocalIndex === undefined && ns.localNodeIndex === undefined && ns.nodeLocalIndex === undefined) {
      ns.targetLocalIndex = ns.ownerNodeLocalIndex !== undefined ? ns.ownerNodeLocalIndex : 0;
      ns.implicitOwner = true;
    }
    pushSlot(ns);
  });

  for (const node of localNodes) {
    const own = Array.isArray(node.baseStyle) ? null : null;
    void own;
  }

  // Also expose per-node inline `slots` declared inside raw skeleton nodes
  const collectRawNodeSlots = (rawList, ancestors, depth) => {
    if (depth > MAX_PLAN_DEPTH) return;
    for (const raw of rawList) {
      if (!raw || typeof raw !== 'object') continue;
      if (ancestors.includes(raw)) continue;
      const rawNodeSlots = safeGet(raw, 'slots');
      if (Array.isArray(rawNodeSlots)) {
        for (const s of rawNodeSlots) {
          const ns = normalizeSlot(s, allSlots.length);
          if (ns) pushSlot(ns);
        }
      }
      collectRawNodeSlots(childrenOf(raw), [...ancestors, raw], depth + 1);
    }
  };
  collectRawNodeSlots(rootList, [], 0);

  return {
    templateId: safeGet(template, 'templateId') ?? safeGet(template, 'id'),
    template,
    nodeCount: localNodes.length,
    nodes: localNodes,
    rootLocalIndices: rootLocalIndices.length > 0 ? rootLocalIndices : (localNodes.length ? [0] : []),
    slotList: allSlots,
  };
}

function normalizeChangedSlotsInner(changedSlots, depth, seen) {
  if (changedSlots == null) return [];
  if (typeof changedSlots === 'string') {
    return [{ name: changedSlots, hasExplicitValue: false }];
  }
  if (typeof changedSlots === 'number') {
    if (!Number.isFinite(changedSlots)) return [];
    return [{ name: String(changedSlots), hasExplicitValue: false }];
  }
  if (typeof changedSlots === 'bigint') {
    return [{ name: String(changedSlots), hasExplicitValue: false }];
  }
  if (Array.isArray(changedSlots)) {
    if (depth > 32 || seen.has(changedSlots)) return [];
    seen.add(changedSlots);
    try {
      let first;
      try { first = changedSlots.length > 0 ? changedSlots[0] : undefined; } catch { first = undefined; }
      if (typeof first === 'string') {
        const out = [];
        for (let i = 0; i < changedSlots.length; i += 1) {
          let name;
          try { name = changedSlots[i]; } catch { continue; }
          if (typeof name === 'string') out.push({ name, hasExplicitValue: false });
          else if (name != null) out.push({ name: safeString(name, ''), hasExplicitValue: false });
        }
        return out;
      }
      const out = [];
      for (let i = 0; i < changedSlots.length; i += 1) {
        let item;
        try { item = changedSlots[i]; } catch { continue; }
        if (item == null) continue;
        if (typeof item === 'string') out.push({ name: item, hasExplicitValue: false });
        else if (typeof item === 'number') {
          if (Number.isFinite(item)) out.push({ name: String(item), hasExplicitValue: false });
        } else if (typeof item === 'bigint') out.push({ name: String(item), hasExplicitValue: false });
        else if (Array.isArray(item) && item.length >= 2) {
          let pairName;
          let pairValue;
          try { pairName = item[0]; pairValue = item[1]; } catch { continue; }
          out.push({ name: typeof pairName === 'string' ? pairName : safeString(pairName, ''), value: pairValue, hasExplicitValue: true });
        } else if (typeof item === 'object') {
          const nameRaw = safeGet(item, 'slotName') ?? safeGet(item, 'name') ?? safeGet(item, 'key');
          if (typeof nameRaw === 'string') {
            const hasValue = safeHas(item, 'value') || safeHas(item, 'newValue');
            const value = safeHas(item, 'value') ? safeGet(item, 'value') : safeGet(item, 'newValue');
            out.push({ ...shallowCopySafe(item), name: nameRaw, hasExplicitValue: hasValue, value });
          } else if (nameRaw != null) {
            const coerced = safeString(nameRaw, '');
            if (coerced !== '') {
              const hasValue = safeHas(item, 'value') || safeHas(item, 'newValue');
              const value = safeHas(item, 'value') ? safeGet(item, 'value') : safeGet(item, 'newValue');
              out.push({ ...shallowCopySafe(item), name: coerced, hasExplicitValue: hasValue, value });
            } else {
              out.push(shallowCopySafe(item));
            }
          } else {
            out.push(shallowCopySafe(item));
          }
        }
      }
      return out;
    } finally {
      seen.delete(changedSlots);
    }
  }
  if (isPlainObject(changedSlots)) {
    if (depth > 32 || seen.has(changedSlots)) return [];
    seen.add(changedSlots);
    try {
      const nameRaw = safeGet(changedSlots, 'name');
      const slotNameRaw = safeGet(changedSlots, 'slotName');
      if (nameRaw || slotNameRaw) {
        const chosen = nameRaw || slotNameRaw;
        const name = typeof chosen === 'string' ? chosen : safeString(chosen, '');
        return [{ ...shallowCopySafe(changedSlots), name, hasExplicitValue: safeHas(changedSlots, 'value') || safeHas(changedSlots, 'newValue') }];
      }
      const nestedChanged = safeGet(changedSlots, 'changedSlots');
      const nestedSlots = safeGet(changedSlots, 'slots');
      if (Array.isArray(nestedChanged) || Array.isArray(nestedSlots)) {
        return normalizeChangedSlotsInner(nestedChanged || nestedSlots, depth + 1, seen);
      }
      const out = [];
      let keys = [];
      try { keys = Object.keys(changedSlots); } catch { return out; }
      for (const key of keys) {
        let entry;
        try { entry = changedSlots[key]; } catch { continue; }
        if (isPlainObject(entry) && (safeHas(entry, 'value') || safeHas(entry, 'props') || safeHas(entry, 'style') || safeHas(entry, 'fields') || safeHas(entry, 'name'))) {
          const entryName = safeGet(entry, 'name');
          out.push({ ...shallowCopySafe(entry), name: typeof entryName === 'string' && entryName ? entryName : (entryName != null ? safeString(entryName, key) : key), hasExplicitValue: safeHas(entry, 'value') });
        } else if (/^\d+$/.test(key) && isPlainObject(entry)) {
          out.push({ name: key, nodeLocalIndex: Number(key), value: entry, hasExplicitValue: true });
        } else {
          out.push({ name: key, value: entry, hasExplicitValue: true });
        }
      }
      return out;
    } finally {
      seen.delete(changedSlots);
    }
  }
  return [];
}

export function normalizeChangedSlots(changedSlots) {
  try {
    return normalizeChangedSlotsInner(changedSlots, 0, new Set());
  } catch {
    return [];
  }
}

function slotTargets(slot, fallbackLocal) {
  const fallback = sanitizeLocalIndex(fallbackLocal) ?? 0;
  if (!slot || typeof slot !== 'object') return [fallback];
  try {
    const multi = safeGet(slot, 'targetLocalIndices');
    if (Array.isArray(multi)) {
      const out = [];
      for (const entry of multi) {
        const idx = sanitizeLocalIndex(entry);
        if (idx !== null) out.push(idx);
      }
      return out;
    }
    const keys = ['targetLocalIndex', 'localNodeIndex', 'nodeLocalIndex', 'nodeIndex', 'ownerNodeLocalIndex'];
    for (const key of keys) {
      const value = safeGet(slot, key);
      if (value !== undefined) {
        const idx = sanitizeLocalIndex(value);
        return idx !== null ? [idx] : [fallback];
      }
    }
  } catch {
    return [fallback];
  }
  return [fallback];
}

function stylePatchFromValue(value, hintProp) {
  try {
    if (value === undefined) return {};
    if (value === null) return hintProp ? { [hintProp]: null } : {};
    if (typeof value === 'bigint') return hintProp ? { [hintProp]: String(value) } : {};
    if (typeof value === 'symbol') return hintProp ? { [hintProp]: String(value) } : {};
    if (isPlainObject(value)) {
      const nestedStyle = safeGet(value, 'style');
      if (isPlainObject(nestedStyle)) return nestedStyle;
      const nestedProps = safeGet(value, 'props');
      if (isPlainObject(nestedProps)) return nestedProps;
      const nestedComputed = safeGet(value, 'computed');
      if (isPlainObject(nestedComputed)) return nestedComputed;
      const nestedFields = safeGet(value, 'fields');
      if (isPlainObject(nestedFields)) return nestedFields;
      const propKey = safeGet(value, 'prop') || safeGet(value, 'property') || safeGet(value, 'key');
      if (propKey) return { [safeString(propKey, String(hintProp || ''))]: safeGet(value, 'value') };
      return value;
    }
    if (typeof value === 'number' && !Number.isFinite(value)) return hintProp ? { [hintProp]: null } : {};
    return hintProp ? { [hintProp]: value } : {};
  } catch {
    return {};
  }
}

function readInstanceField(instance, fieldName, fieldType, fieldIndex, byteOffset) {
  try {
    if (!instance || (typeof instance !== 'object' && typeof instance !== 'function')) return undefined;
    if (typeof fieldName !== 'string' || fieldName === '') return undefined;
    let views = safeGet(instance, 'views') || null;
    let template = safeGet(instance, 'template') || null;
    const store = safeGet(instance, 'store');
    if (!views && store && typeof safeGet(store, 'getInstanceView') === 'function') {
      try {
        views = store.getInstanceView(instance);
      } catch { /* detached handle */ }
      try {
        const getTemplate = store.getTemplate;
        if (typeof getTemplate === 'function') template = getTemplate.call(store, instance);
      } catch { /* detached handle */ }
    }
    let resolvedType = fieldType;
    let resolvedIndex = fieldIndex;
    let resolvedByteOffset = byteOffset;
    const fieldMap = template ? safeGet(template, 'fieldMap') : null;
    if (fieldMap && typeof safeGet(fieldMap, 'get') === 'function') {
      let field;
      try { field = fieldMap.get(fieldName); } catch { field = undefined; }
      if (field) {
        resolvedType = resolvedType || safeGet(field, 'type');
        if (resolvedIndex === undefined) resolvedIndex = safeGet(field, 'index');
        if (resolvedByteOffset === undefined) resolvedByteOffset = safeGet(field, 'offset');
      }
    }
    if (views && typeof views === 'object') {
      if (resolvedByteOffset !== undefined && !fieldName) {
        const view = safeGet(views, resolvedType || 'f32') || safeGet(views, 'f32');
        if (view && typeof view === 'object' && typeof resolvedByteOffset === 'number' && Number.isFinite(resolvedByteOffset)) {
          return view[Math.floor(resolvedByteOffset / (view.BYTES_PER_ELEMENT || 4))];
        }
      }
      if (resolvedType && Number.isInteger(resolvedIndex) && resolvedIndex >= 0) {
        const typedView = safeGet(views, resolvedType);
        if (typedView && typeof typedView === 'object') return typedView[resolvedIndex];
      }
    }
    const fields = safeGet(instance, 'fields');
    if (fields && safeHas(fields, fieldName)) return safeGet(fields, fieldName);
    const computed = safeGet(instance, 'computed');
    if (computed && safeHas(computed, fieldName)) return safeGet(computed, fieldName);
    const style = safeGet(instance, 'style');
    if (style && safeHas(style, fieldName)) return safeGet(style, fieldName);
    if ((typeof fieldType === 'string' && fieldType !== '') || Number.isInteger(resolvedIndex)) {
      const view = safeGet(views, resolvedType || 'f32') || safeGet(views, 'f32');
      if (view && typeof view === 'object') {
        if (Number.isInteger(resolvedIndex) && resolvedIndex >= 0) return view[resolvedIndex];
        if (typeof resolvedByteOffset === 'number' && Number.isFinite(resolvedByteOffset)) {
          return view[Math.floor(resolvedByteOffset / (view.BYTES_PER_ELEMENT || 4))];
        }
      }
    }
    if (safeHas(instance, fieldName)) {
      const direct = safeGet(instance, fieldName);
      if (typeof direct !== 'function') return direct;
    }
    let layoutProp = false;
    try { layoutProp = isLayoutStyleProp(fieldName); } catch { layoutProp = false; }
    if (layoutProp) {
      const camel = safeString(normalizeCssPropName(fieldName), fieldName);
      if (computed && safeHas(computed, camel)) return safeGet(computed, camel);
      if (style && safeHas(style, camel)) return safeGet(style, camel);
    }
    return undefined;
  } catch {
    return undefined;
  }
}

function templateStyleForNode(template, node, index) {
  try {
    if (!template || typeof template !== 'object') return null;
    if (!node || typeof node !== 'object') return null;
    const baseStyle = safeGet(node, 'baseStyle');
    if (baseStyle) return baseStyle;
    const layout = safeGet(template, 'layout');
    const sources = [
      layout ? safeGet(layout, 'styles') : undefined,
      safeGet(template, 'styles'),
      safeGet(template, 'computedStyles'),
      safeGet(template, 'nodeStyles'),
      safeGet(template, 'baseStyles'),
    ];
    for (const src of sources) {
      if (!src) continue;
      if (Array.isArray(src) && src[index]) return src[index];
      if (isPlainObject(src)) {
        const byPath = safeGet(src, safeGet(node, 'path'));
        if (byPath && isPlainObject(byPath)) return byPath;
        const byIndex = safeGet(src, index);
        if (byIndex && isPlainObject(byIndex)) return byIndex;
        const byTag = safeGet(src, safeGet(node, 'tag'));
        if (byTag && isPlainObject(byTag)) return byTag;
      }
    }
    return null;
  } catch {
    return null;
  }
}

export function createTemplateDescriptorContext(templatePlan, options = {}) {
  const ctxOptions = options && typeof options === 'object' ? options : {};
  let plan;
  try {
    const candidateNodes = templatePlan && typeof templatePlan === 'object' ? safeGet(templatePlan, 'nodes') : undefined;
    const firstNode = Array.isArray(candidateNodes) && candidateNodes.length > 0 ? candidateNodes[0] : undefined;
    const looksLikePlan = Boolean(templatePlan && typeof templatePlan === 'object' && Array.isArray(candidateNodes)
      && firstNode && typeof firstNode === 'object' && safeGet(firstNode, 'localIndex') !== undefined);
    plan = looksLikePlan ? templatePlan : buildTemplatePlan(templatePlan && typeof templatePlan === 'object' ? templatePlan : {}, ctxOptions);
  } catch {
    plan = buildTemplatePlan({}, ctxOptions);
  }
  const planNodes = Array.isArray(safeGet(plan, 'nodes')) ? safeGet(plan, 'nodes') : [];
  const rawSlotDefs = safeGet(plan, 'slotList');
  const slotDefs = Array.isArray(rawSlotDefs) ? rawSlotDefs.filter((s) => s && typeof s === 'object') : [];
  const slotByName = new Map();
  for (const slotDef of slotDefs) {
    const slotName = safeGet(slotDef, 'name');
    if (typeof slotName === 'string' && slotName !== '' && !slotByName.has(slotName)) slotByName.set(slotName, slotDef);
    else if (slotName != null && !slotByName.has(slotName)) slotByName.set(slotName, slotDef);
  }
  const planTemplate = safeGet(plan, 'template');
  const planRootIndices = Array.isArray(safeGet(plan, 'rootLocalIndices')) ? safeGet(plan, 'rootLocalIndices') : [];

  function entriesSafe(obj) {
    try {
      if (!obj || typeof obj !== 'object') return [];
      return Object.entries(obj);
    } catch {
      return [];
    }
  }

  function evalSlotValue(slot, value, rootPx, perNodeStyles, textOverrides, forceCollect, styleCollector) {
    try {
      if (!slot || typeof slot !== 'object') return;
      const safeRootPx = sanitizeRootPx(rootPx, 16);
      const type = safeGet(slot, 'type') || 'style';
      const fallbackRaw = safeGet(slot, 'ownerNodeLocalIndex');
      const fallback = fallbackRaw !== undefined ? fallbackRaw : 0;
      const targets = slotTargets(slot, fallback);
      const stylesByLocal = Array.isArray(perNodeStyles) ? perNodeStyles : [];
      const pushCollect = (entry) => {
        try { styleCollector.push(entry); } catch { /* collector is internal */ }
      };
      if (type === 'text') {
        let txt;
        if (value !== null && typeof value === 'object' && safeHas(value, 'text')) txt = safeString(safeGet(value, 'text') ?? '', '');
        else txt = safeString(value ?? '', '');
        for (const local of targets) {
          textOverrides.set(local, txt);
          if (forceCollect) pushCollect({ kind: 'text', local, text: txt });
        }
        return;
      }
      if (type === 'visibility') {
        const none = value === false || value === 0 || value === '0' || value === 'none';
        for (const local of targets) {
          const nextVal = none ? 'none' : (safeGet(slot, 'visibleDisplay') || 'block');
          if (stylesByLocal[local] && typeof stylesByLocal[local] === 'object') stylesByLocal[local].display = nextVal;
          pushCollect({ kind: 'prop', local, key: 'display', value: nextVal });
        }
        return;
      }
      if (type === 'state') {
        const stateStyles = safeGet(slot, 'stateStyles');
        let patch = {};
        try {
          const lookupKey = typeof value === 'string' || typeof value === 'number' ? value : safeString(value, '');
          patch = (stateStyles && safeGet(stateStyles, lookupKey)) || {};
        } catch {
          patch = {};
        }
        if (!patch || typeof patch !== 'object') patch = {};
        for (const local of targets) {
          for (const [k, v] of entriesSafe(patch)) {
            const key = safeString(normalizeCssPropName(String(k)), String(k));
            let layoutProp = false;
            try { layoutProp = isLayoutStyleProp(key); } catch { layoutProp = false; }
            if (!layoutProp) continue;
            const formatted = formatStyleValue(key, v, safeRootPx);
            if (stylesByLocal[local] && typeof stylesByLocal[local] === 'object') {
              if (formatted === undefined) delete stylesByLocal[local][key];
              else stylesByLocal[local][key] = formatted;
            }
            pushCollect({ kind: 'prop', local, key, value: v });
          }
        }
        return;
      }
      const hintCandidates = [
        safeGet(slot, 'prop'), safeGet(slot, 'cssProp'), safeGet(slot, 'property'),
        safeGet(slot, 'styleProp'), safeGet(slot, 'cssProperty'),
      ];
      let hintProp = hintCandidates.find((candidate) => typeof candidate === 'string' && candidate !== '');
      if (!hintProp && type === 'field') {
        const slotName = safeGet(slot, 'name');
        let slotIsLayout = false;
        try { slotIsLayout = typeof slotName === 'string' && isLayoutStyleProp(slotName); } catch { slotIsLayout = false; }
        if (slotIsLayout) hintProp = slotName;
      }
      const patch = stylePatchFromValue(value, hintProp);
      if (!patch || typeof patch !== 'object') return;
      for (const local of targets) {
        for (const [k, v] of entriesSafe(patch)) {
          const key = safeString(normalizeCssPropName(String(k)), String(k));
          let layoutProp = false;
          try { layoutProp = isLayoutStyleProp(key); } catch { layoutProp = false; }
          if (!layoutProp) continue;
          if (stylesByLocal[local] && typeof stylesByLocal[local] === 'object') {
            const formatted = formatStyleValue(key, v, safeRootPx);
            if (formatted === undefined) delete stylesByLocal[local][key];
            else stylesByLocal[local][key] = formatted;
          }
          pushCollect({ kind: 'prop', local, key, value: v });
        }
      }
    } catch {
      // A hostile slot/value must not abort the surrounding plan/diff.
    }
  }

  function readSlotFromInstance(slot, context, instance) {
    const miss = { has: false, value: undefined };
    try {
      if (!slot || typeof slot !== 'object') return miss;
      const slotName = safeGet(slot, 'name');
      if (typeof slotName !== 'string' || slotName === '') return miss;
      const ctxSlotValues = [
        context ? safeGet(context, 'slotValues') : undefined,
        context ? safeGet(context, 'initialSlotValues') : undefined,
        instance ? safeGet(instance, 'slotValues') : undefined,
      ];
      for (const slotValues of ctxSlotValues) {
        if (slotValues && typeof slotValues === 'object' && Object.prototype.hasOwnProperty.call(slotValues, slotName)) {
          return { has: true, value: safeGet(slotValues, slotName) };
        }
      }
      const fname = safeGet(slot, 'fieldName') || safeGet(slot, 'field');
      const fieldVal = readInstanceField(instance, fname, safeGet(slot, 'fieldType'), safeGet(slot, 'fieldIndex'), safeGet(slot, 'byteOffset') ?? safeGet(slot, 'fieldByteOffset'));
      if (fieldVal !== undefined) return { has: true, value: fieldVal };
      const slotValue = safeGet(slot, 'value');
      if (slotValue !== undefined) return { has: true, value: slotValue };
      const defaultValue = safeGet(slot, 'defaultValue');
      if (defaultValue !== undefined) return { has: true, value: defaultValue };
      const fallbackDefault = safeGet(slot, 'default');
      if (fallbackDefault !== undefined) return { has: true, value: fallbackDefault };
      return miss;
    } catch {
      return miss;
    }
  }

  function buildInitialTree(context = {}) {
    const ctx = context && typeof context === 'object' ? context : {};
    const instance = safeGet(ctx, 'instance') || safeGet(ctx, 'handle') || null;
    const rootPx = sanitizeRootPx(safeGet(ctx, 'rootPx') !== undefined ? safeGet(ctx, 'rootPx') : safeGet(ctxOptions, 'rootPx'), 16);
    const metricsRev = sanitizeMetricsRev(safeGet(ctx, 'metricsRev') !== undefined ? safeGet(ctx, 'metricsRev') : safeGet(ctxOptions, 'metricsRev'));
    const viewport = safeGet(ctx, 'viewport') || safeGet(ctxOptions, 'viewport');
    const fontMetricsProvider = safeGet(ctxOptions, 'fontMetricsProvider');

    const perNodeStyles = planNodes.map((node, i) => {
      try {
        return normalizeKernelStyle(templateStyleForNode(safeGet(ctx, 'template') || planTemplate, node, i) || {}, { rootPx });
      } catch {
        return {};
      }
    });
    const textOverrides = new Map();
    const collector = [];

    for (const slot of slotDefs) {
      const { has, value } = readSlotFromInstance(slot, ctx, instance);
      if (has) evalSlotValue(slot, value, rootPx, perNodeStyles, textOverrides, false, collector);
    }

    let computedOverrides = safeGet(ctx, 'computed');
    if (!computedOverrides && instance) {
      try { computedOverrides = safeGet(instance, 'computed') || null; } catch { computedOverrides = null; }
    }
    if (computedOverrides && typeof computedOverrides === 'object') {
      for (let i = 0; i < planNodes.length; i += 1) {
        const node = planNodes[i];
        let ov;
        try {
          ov = Array.isArray(computedOverrides) ? computedOverrides[i] : (safeGet(computedOverrides, i) || safeGet(computedOverrides, safeGet(node, 'path')) || safeGet(computedOverrides, safeGet(node, 'tag')));
        } catch {
          ov = undefined;
        }
        if (ov && typeof ov === 'object') {
          try {
            perNodeStyles[i] = normalizeKernelStyle({ ...perNodeStyles[i], ...normalizeKernelStyle(ov, { rootPx }) }, { rootPx });
          } catch {
            // Keep the template style when an override cannot be normalized.
          }
        }
      }
    }
    const fieldsOverrides = safeGet(ctx, 'fields');
    if (fieldsOverrides && typeof fieldsOverrides === 'object') {
      for (const [k, fobj] of entriesSafe(fieldsOverrides)) {
        const local = sanitizeLocalIndex(k);
        if (local === null || !planNodes[local] || !isPlainObject(fobj)) continue;
        try {
          perNodeStyles[local] = normalizeKernelStyle({ ...perNodeStyles[local], ...normalizeKernelStyle(fobj, { rootPx }) }, { rootPx });
        } catch {
          // Keep the existing style when a field override cannot be normalized.
        }
      }
    }

    const stylesMap = new Map();
    const textsMap = new Map();
    const stylesArr = [];
    const textsArr = [];
    let nextStyleId = 1;
    let nextTextId = 1;

    const internStyle = (style) => {
      const key = safeStyleContentKey(style);
      let id = stylesMap.get(key);
      if (!id) { id = nextStyleId++; stylesMap.set(key, id); stylesArr.push({ id, style }); }
      return id;
    };
    const internText = (bundle) => {
      const key = textContentKey(bundle);
      let id = textsMap.get(key);
      if (!id) { id = nextTextId++; textsMap.set(key, id); textsArr.push({ id, bundle }); }
      return id;
    };

    const emptyBundle = buildTextBundle({ text: '' }, { metricsRev, rootPx });
    const emptyTextRef = internText(emptyBundle);
    const styleIdsByNode = new Array(planNodes.length);
    const textRefsByNode = new Array(planNodes.length);
    const nodeTextBundles = new Array(planNodes.length).fill(null);
    const nodeRecords = [];
    const localNodeIndices = [];

    for (let i = 0; i < planNodes.length; i += 1) {
      const node = planNodes[i] && typeof planNodes[i] === 'object' ? planNodes[i] : {};
      const style = perNodeStyles[i] || {};
      let bundle = null;
      try {
        if (textOverrides.has(i)) {
          bundle = buildTextBundle({ text: textOverrides.get(i), style }, { fontMetricsProvider, metricsRev, rootPx, node });
        } else if (safeGet(node, 'kind') === 'text') {
          bundle = buildTextBundle({ text: safeGet(node, 'text'), inline: safeGet(node, 'inline'), textMetrics: safeGet(node, 'textMetrics'), fontMetrics: safeGet(node, 'fontMetrics'), style }, { fontMetricsProvider, metricsRev, rootPx, node });
        } else if (Array.isArray(safeGet(node, 'inline')) && safeGet(node, 'inline').length > 0) {
          bundle = buildTextBundle({ text: safeGet(node, 'text') || '', inline: safeGet(node, 'inline'), textMetrics: safeGet(node, 'textMetrics'), fontMetrics: safeGet(node, 'fontMetrics'), style }, {
            fontMetricsProvider, metricsRev, rootPx, node,
            resolveNodeId: (path) => resolvePathToKernelId(plan, path),
          });
        } else if (safeGet(node, 'text')) {
          bundle = buildTextBundle({ text: safeGet(node, 'text'), style }, { fontMetricsProvider, metricsRev, rootPx, node });
        }
      } catch {
        bundle = null;
      }
      nodeTextBundles[i] = bundle;
      const kernelId = resolveKernelIdForLocal(i, ctx, node);
      localNodeIndices[i] = i;
      styleIdsByNode[i] = internStyle(style);
      textRefsByNode[i] = bundle ? internText(bundle) : emptyTextRef;

      const parentRaw = safeGet(node, 'parentLocalIndex');
      const parentLocal = parentRaw === null || parentRaw === undefined ? null : sanitizeLocalIndex(parentRaw);
      let parentKernelId = null;
      if (parentLocal !== null && parentLocal >= 0 && parentLocal < planNodes.length) {
        const parentNode = planNodes[parentLocal] && typeof planNodes[parentLocal] === 'object' ? planNodes[parentLocal] : {};
        parentKernelId = resolveKernelIdForLocal(parentLocal, ctx, parentNode);
      }
      const orderRaw = safeGet(node, 'order');
      const rec = {
        id: kernelId,
        parentId: parentKernelId,
        order: typeof orderRaw === 'number' && Number.isFinite(orderRaw) ? Math.floor(orderRaw) : 0,
        styleId: styleIdsByNode[i],
        textRef: textRefsByNode[i],
        tag: safeString(safeGet(node, 'tag'), 'div') || 'div',
        colSpan: toSpan(safeGet(node, 'colSpan')),
        rowSpan: toSpan(safeGet(node, 'rowSpan')),
      };
      const intrinsic = safeGet(node, 'intrinsic');
      if (intrinsic) rec.intrinsic = intrinsic;
      const firstLine = safeGet(node, 'firstLine');
      if (firstLine) rec.firstLine = firstLine;
      if (safeGet(node, 'transformContainingBlock')) rec.transformContainingBlock = true;
      nodeRecords.push(rec);
    }

    const rootIds = [];
    for (const li of planRootIndices) {
      const rootLocal = sanitizeLocalIndex(li);
      if (rootLocal === null || rootLocal >= planNodes.length) continue;
      const rootNode = planNodes[rootLocal] && typeof planNodes[rootLocal] === 'object' ? planNodes[rootLocal] : {};
      rootIds.push(resolveKernelIdForLocal(rootLocal, ctx, rootNode));
    }
    const descriptor = {
      treeKey: safeGet(ctx, 'treeKey') || safeGet(ctxOptions, 'treeKey'),
      viewport,
      flags: safeGet(ctxOptions, 'flags'),
      roots: rootIds,
      styles: stylesArr,
      texts: textsArr,
      nodes: nodeRecords,
    };
    if (descriptor.flags === undefined) delete descriptor.flags;
    if (descriptor.treeKey === undefined) delete descriptor.treeKey;
    if (descriptor.viewport === undefined) delete descriptor.viewport;

    return {
      descriptor,
      plan,
      nodeRecords,
      nodeStyles: perNodeStyles,
      nodeTextBundles,
      styleIdsByNode,
      textRefsByNode,
      stylesInterner: stylesMap,
      textsInterner: textsMap,
      nextStyleId,
      nextTextId,
      localNodeIndices,
    };
  }

  function coerceCurrent(current) {
    if (!current || typeof current !== 'object') return null;
    const nodesLength = planNodes.length;
    const readArray = (value) => (Array.isArray(value) ? value.slice() : null);
    let nodeStyles = readArray(safeGet(current, 'nodeStyles'));
    if (!nodeStyles) {
      nodeStyles = Array.from({ length: nodesLength }, () => ({}));
    } else {
      nodeStyles = nodeStyles.map((style) => (style && typeof style === 'object' ? { ...shallowCopySafe(style) } : {}));
      while (nodeStyles.length < nodesLength) nodeStyles.push({});
    }
    let nodeTextBundles = readArray(safeGet(current, 'nodeTextBundles')) || new Array(nodesLength).fill(null);
    while (nodeTextBundles.length < nodesLength) nodeTextBundles.push(null);
    let styleIdsByNode = readArray(safeGet(current, 'styleIdsByNode'));
    if (!styleIdsByNode) styleIdsByNode = Array.from({ length: nodesLength }, (_, i) => i + 1);
    else while (styleIdsByNode.length < nodesLength) styleIdsByNode.push(styleIdsByNode.length + 1);
    let textRefsByNode = readArray(safeGet(current, 'textRefsByNode'));
    if (!textRefsByNode) textRefsByNode = Array.from({ length: nodesLength }, () => 1);
    else while (textRefsByNode.length < nodesLength) textRefsByNode.push(1);
    let localToKernel = new Map();
    const suppliedMap = safeGet(current, 'localToKernel') || safeGet(current, 'nodeIdsByLocal');
    if (suppliedMap instanceof Map) {
      try {
        for (const [localKey, kernelValue] of suppliedMap) {
          const local = sanitizeLocalIndex(localKey);
          const kernel = validKernelId(kernelValue);
          if (local !== null && kernel !== undefined) localToKernel.set(local, kernel);
        }
      } catch {
        // A hostile map iterator keeps whatever valid entries were read so far.
      }
    }
    for (let i = 0; i < nodesLength; i += 1) {
      if (!localToKernel.has(i)) localToKernel.set(i, i + 1);
    }
    const nodeIdsByLocal = localToKernel;
    let nextStyleId = safeGet(current, 'nextStyleId');
    if (!Number.isInteger(nextStyleId) || nextStyleId < 1) nextStyleId = Math.max(...styleIdsByNode.filter((id) => Number.isInteger(id)), 0) + 1;
    let nextTextId = safeGet(current, 'nextTextId');
    if (!Number.isInteger(nextTextId) || nextTextId < 1) nextTextId = Math.max(...textRefsByNode.filter((id) => Number.isInteger(id)), 0) + 1;
    return {
      nodeStyles,
      nodeTextBundles,
      styleIdsByNode,
      textRefsByNode,
      nextStyleId,
      nextTextId,
      localToKernel,
      nodeIdsByLocal,
    };
  }

  function diffForChanges(current, changeInput, options2 = {}) {
    if (!current || typeof current !== 'object') return { needsFull: true, reason: 'no-baseline', ops: [] };
    const coerced = coerceCurrent(current);
    if (!coerced) return { needsFull: true, reason: 'no-baseline', ops: [] };
    const opts = options2 && typeof options2 === 'object' ? options2 : {};
    const items = normalizeChangedSlots(changeInput);
    const rootPx = sanitizeRootPx(safeGet(opts, 'rootPx') !== undefined ? safeGet(opts, 'rootPx') : safeGet(ctxOptions, 'rootPx'), 16);
    const metricsRev = sanitizeMetricsRev(safeGet(opts, 'metricsRev') !== undefined ? safeGet(opts, 'metricsRev') : safeGet(ctxOptions, 'metricsRev'));
    const instance = safeGet(opts, 'instance') || null;

    let forceNeedsFullReason = safeGet(opts, 'forceNeedsFull') ? (safeString(safeGet(opts, 'forceNeedsFullReason'), '') || 'force-needs-full') : null;
    for (const item of items) {
      if (!item || typeof item !== 'object') continue;
      if (safeGet(item, 'needsFull') || safeGet(item, 'forceFull') || safeGet(item, 'kind') === 'structure' || safeGet(item, 'kind') === 'tag' || safeGet(item, 'kind') === 'intrinsic') {
        forceNeedsFullReason = forceNeedsFullReason || safeString(safeGet(item, 'reason'), '') || 'non-delta-field-changed';
      }
    }

    const propChanges = new Map();
    const textChanges = new Map();
    const explicitOps = [];
    const touchedLocals = new Set();
    const unknownSlots = [];
    const collectScratchStyles = coerced.nodeStyles.map((style) => ({ ...shallowCopySafe(style) }));
    const collector = [];

    for (const item of items) {
      if (!item || typeof item !== 'object') continue;
      const itemOps = safeGet(item, 'ops');
      if (Array.isArray(itemOps) && itemOps.length > 0) {
        let firstOp;
        try { firstOp = itemOps[0]; } catch { firstOp = undefined; }
        const firstOpCode = firstOp && typeof firstOp === 'object' ? safeGet(firstOp, 'op') : undefined;
        if (firstOpCode !== undefined && (typeof firstOpCode === 'number' || isLk2OpcodeName(firstOpCode))) {
          for (const op of itemOps) explicitOps.push(op);
          continue;
        }
      }
      const slotNameRaw = safeGet(item, 'name') ?? safeGet(item, 'slotName');
      const slotName = typeof slotNameRaw === 'string' ? slotNameRaw : (slotNameRaw != null ? safeString(slotNameRaw, '') : undefined);
      let slot = null;
      const inlineSlot = safeGet(item, 'slot');
      if (inlineSlot && isPlainObject(inlineSlot)) {
        slot = inlineSlot;
      } else if (slotName) {
        try { slot = slotByName.get(slotName) || null; } catch { slot = null; }
      }

      if (slot) {
        let value = safeGet(item, 'hasExplicitValue') ? safeGet(item, 'value') : undefined;
        if (!safeGet(item, 'hasExplicitValue')) {
          value = readSlotFromInstance(slot, opts, instance).value;
        }
        const perNodeScratch = collectScratchStyles;
        const tc = new Map();
        const sc = [];
        evalSlotValue(slot, value, rootPx, perNodeScratch, tc, true, sc);
        for (const change of sc) {
          const local = sanitizeLocalIndex(change && safeGet(change, 'local'));
          if (local === null || local >= planNodes.length) continue;
          const normalizedChange = { ...change, local };
          propChanges.set(`${local}:${safeGet(normalizedChange, 'key')}`, normalizedChange);
          touchedLocals.add(local);
        }
        for (const [localKey, txt] of tc) {
          const local = sanitizeLocalIndex(localKey);
          if (local === null || local >= planNodes.length) continue;
          textChanges.set(local, safeString(txt, ''));
          touchedLocals.add(local);
        }
        continue;
      }

      const hasKernelNodeId = safeGet(item, 'kernelNodeId') !== undefined;
      const hasNodeId = safeGet(item, 'nodeId') !== undefined;
      const hasExplicitLocal = safeGet(item, 'nodeLocalIndex') !== undefined || safeGet(item, 'localNodeIndex') !== undefined || safeGet(item, 'nodeLocalIndex') !== undefined;
      const kernelIdIn = hasKernelNodeId ? safeGet(item, 'kernelNodeId') : (hasNodeId && safeGet(item, 'nodeLocalIndex') === undefined && safeGet(item, 'localNodeIndex') === undefined ? safeGet(item, 'nodeId') : undefined);
      let localFromKernel;
      if (kernelIdIn !== undefined) {
        const validKernel = validKernelId(kernelIdIn);
        if (validKernel !== undefined) localFromKernel = kernelFromLocalMap(coerced.localToKernel).get(validKernel);
      }

      const rawLocalCandidate = safeGet(item, 'nodeLocalIndex') ?? safeGet(item, 'localNodeIndex') ?? safeGet(item, 'index') ?? localFromKernel;
      const hasLocalCandidate = rawLocalCandidate !== undefined;
      if (hasLocalCandidate) {
        const local = sanitizeLocalIndex(rawLocalCandidate);
        if (local === null || local >= planNodes.length) {
          if (slotName) unknownSlots.push(slotName);
          continue;
        }
        const named = slotName !== undefined && slotName !== null && slotName !== '';
        const structuralName = named && isStructuralChangeName(slotName);
        let layoutNamed = false;
        if (named && !structuralName) {
          try { layoutNamed = isLayoutStyleProp(slotName); } catch { layoutNamed = false; }
        }
        let applied = false;
        if (safeGet(item, 'text') !== undefined) {
          textChanges.set(local, safeString(safeGet(item, 'text'), ''));
          touchedLocals.add(local);
          applied = true;
        }
        const styleCandidate = safeGet(item, 'style') || safeGet(item, 'styles') || safeGet(item, 'props') || (isPlainObject(safeGet(item, 'value')) ? safeGet(item, 'value') : null);
        const stylePatch = styleCandidate && typeof styleCandidate === 'object' ? styleCandidate : null;
        if (stylePatch) {
          for (const [k, v] of entriesSafe(stylePatch)) {
            const key = safeString(normalizeCssPropName(String(k)), String(k));
            let layoutProp = false;
            try { layoutProp = isLayoutStyleProp(key); } catch { layoutProp = false; }
            if (!layoutProp) continue;
            propChanges.set(`${local}:${key}`, { kind: 'prop', local, key, value: v });
            touchedLocals.add(local);
            applied = true;
          }
        }
        if (!applied && layoutNamed && !stylePatch) {
          let value = safeGet(item, 'value');
          if (!safeGet(item, 'hasExplicitValue')) value = readInstanceField(instance, slotName, safeGet(item, 'fieldType'), safeGet(item, 'fieldIndex'));
          if (typeof value === 'bigint' || typeof value === 'symbol') value = String(value);
          const key = safeString(normalizeCssPropName(slotName), slotName);
          propChanges.set(`${local}:${key}`, { kind: 'prop', local, key, value });
          touchedLocals.add(local);
          applied = true;
        }
        if (named && !structuralName && !layoutNamed && !slot) {
          unknownSlots.push(slotName);
        } else if (!applied && stylePatch && !named) {
          for (const k of Object.keys(stylePatch)) {
            try { unknownSlots.push(safeString(normalizeCssPropName(String(k)), String(k))); } catch { /* internal */ }
          }
        }
        continue;
      }

      let unnamedLayout = false;
      if (slotName) {
        try { unnamedLayout = isLayoutStyleProp(slotName); } catch { unnamedLayout = false; }
      }
      if (unnamedLayout) {
        let value = safeGet(item, 'value');
        if (!safeGet(item, 'hasExplicitValue')) value = readInstanceField(instance, slotName, safeGet(item, 'fieldType'), safeGet(item, 'fieldIndex'));
        const fallbackLocal = sanitizeLocalIndex(safeGet(opts, 'localNodeIndex') ?? safeGet(opts, 'nodeLocalIndex') ?? safeGet(opts, 'defaultLocalIndex') ?? 0);
        const local = fallbackLocal !== null && fallbackLocal < planNodes.length ? fallbackLocal : 0;
        const key = safeString(normalizeCssPropName(slotName), slotName);
        propChanges.set(`${local}:${key}`, { kind: 'prop', local, key, value: typeof value === 'bigint' || typeof value === 'symbol' ? String(value) : value });
        touchedLocals.add(local);
      } else if (safeGet(item, 'text') !== undefined) {
        if (slotName && !isStructuralChangeName(slotName)) {
          unknownSlots.push(slotName);
        }
        const fallbackLocal = sanitizeLocalIndex(safeGet(opts, 'defaultLocalIndex') ?? 0);
        const local = fallbackLocal !== null && fallbackLocal < planNodes.length ? fallbackLocal : 0;
        textChanges.set(local, safeString(safeGet(item, 'text'), ''));
        touchedLocals.add(local);
      } else if (slotName && !isStructuralChangeName(slotName)) {
        unknownSlots.push(slotName);
      }
    }

    const computedOpt = safeGet(opts, 'computed');
    if (computedOpt && typeof computedOpt === 'object') {
      for (let i = 0; i < planNodes.length; i += 1) {
        const node = planNodes[i] && typeof planNodes[i] === 'object' ? planNodes[i] : {};
        let ov;
        try {
          ov = Array.isArray(computedOpt) ? computedOpt[i] : (safeGet(computedOpt, i) || safeGet(computedOpt, safeGet(node, 'path')) || safeGet(computedOpt, safeGet(node, 'tag')));
        } catch {
          ov = undefined;
        }
        if (!ov || typeof ov !== 'object') continue;
        let normalizedOv;
        try { normalizedOv = normalizeKernelStyle(ov, { rootPx }); } catch { continue; }
        for (const [k, v] of entriesSafe(normalizedOv)) {
          propChanges.set(`${i}:${k}`, { kind: 'prop', local: i, key: k, value: v });
          touchedLocals.add(i);
        }
      }
    }

    void collector;
    const rawOps = explicitOps.slice();
    const nextStyles = coerced.nodeStyles.map((style) => ({ ...shallowCopySafe(style) }));
    const nextTexts = coerced.nodeTextBundles.slice();
    const nextStyleIds = coerced.styleIdsByNode.slice();
    const nextTextRefs = coerced.textRefsByNode.slice();
    let nextStyleId = coerced.nextStyleId;
    let nextTextId = coerced.nextTextId;

    for (const [, change] of propChanges) {
      const local = sanitizeLocalIndex(safeGet(change, 'local'));
      if (local === null || local >= planNodes.length) continue;
      const key = safeString(safeGet(change, 'key'), '');
      if (!key) continue;
      let kernelId;
      try { kernelId = coerced.localToKernel.get(local); } catch { kernelId = undefined; }
      if (!kernelId) continue;
      const nextStyle = { ...shallowCopySafe(nextStyles[local] || {}) };
      const rawValue = safeGet(change, 'value');
      const formatted = formatStyleValue(key, typeof rawValue === 'bigint' || typeof rawValue === 'symbol' ? String(rawValue) : rawValue, rootPx);
      if (formatted === undefined) delete nextStyle[key];
      else nextStyle[key] = formatted;
      const prevStyle = coerced.nodeStyles[local] || {};
      if (safeStyleContentKey(prevStyle) === safeStyleContentKey(nextStyle) && !forceNeedsFullReason) {
        nextStyles[local] = nextStyle;
        continue;
      }
      nextStyles[local] = nextStyle;
      if (forceNeedsFullReason) continue;
      const styleId = nextStyleId++;
      rawOps.push({ op: 'UpsertStyle', styleId, style: nextStyle });
      rawOps.push({ op: 'SetStyle', nodeId: kernelId, styleId });
      nextStyleIds[local] = styleId;
      touchedLocals.add(local);
    }

    for (const [localKey, txt] of textChanges) {
      const local = sanitizeLocalIndex(localKey);
      if (local === null || local >= planNodes.length) continue;
      let kernelId;
      try {
        kernelId = validKernelId(coerced.localToKernel instanceof Map ? coerced.localToKernel.get(local) : undefined);
      } catch {
        kernelId = undefined;
      }
      if (kernelId === undefined) continue;
      const style = nextStyles[local] || {};
      let bundle;
      try {
        bundle = buildTextBundle({ text: safeString(txt, ''), style }, { fontMetricsProvider: safeGet(ctxOptions, 'fontMetricsProvider'), metricsRev, rootPx, node: planNodes[local] });
      } catch {
        continue;
      }
      const prevBundle = coerced.nodeTextBundles && coerced.nodeTextBundles[local];
      nextTexts[local] = bundle;
      if (prevBundle && textContentKey(prevBundle) === textContentKey(bundle)) continue;
      if (forceNeedsFullReason) continue;
      const textId = nextTextId++;
      rawOps.push({ op: 'UpsertText', textId, bundle });
      rawOps.push({ op: 'SetText', nodeId: kernelId, textRef: textId });
      nextTextRefs[local] = textId;
      touchedLocals.add(local);
    }

    const touchedSorted = Array.from(touchedLocals)
      .map((entry) => sanitizeLocalIndex(entry))
      .filter((entry) => entry !== null)
      .sort((a, b) => a - b);

    if (forceNeedsFullReason) {
      return {
        needsFull: true,
        reason: forceNeedsFullReason,
        ops: [],
        rawOps: [],
        unknownSlots,
        touchedLocals: touchedSorted,
        next: {
          nodeStyles: nextStyles,
          nodeTextBundles: nextTexts,
          styleIdsByNode: coerced.styleIdsByNode.slice(),
          textRefsByNode: coerced.textRefsByNode.slice(),
          nextStyleId: coerced.nextStyleId,
          nextTextId: coerced.nextTextId,
        },
      };
    }

    const ops = normalizeDeltaOps(rawOps);
    return {
      needsFull: false,
      ops,
      rawOps,
      unknownSlots,
      touchedLocals: touchedSorted,
      next: {
        nodeStyles: nextStyles,
        nodeTextBundles: nextTexts,
        styleIdsByNode: nextStyleIds,
        textRefsByNode: nextTextRefs,
        nextStyleId,
        nextTextId,
      },
    };
  }

  return { plan, slotDefs, slotByName, buildInitialTree, diffForChanges };
}

function kernelFromLocalMap(localToKernel) {
  const map = new Map();
  try {
    if (!localToKernel || typeof localToKernel !== 'object' || typeof localToKernel[Symbol.iterator] !== 'function') return map;
    for (const [local, kernel] of localToKernel) map.set(kernel, local);
  } catch {
    return map;
  }
  return map;
}

function resolvePathToKernelId(plan, path) {
  try {
    if (typeof path !== 'string') return undefined;
    const m = /^r(\d+)((?:\.\d+)*)$/.exec(path);
    if (!m) return undefined;
    const roots = plan && Array.isArray(safeGet(plan, 'rootLocalIndices')) ? safeGet(plan, 'rootLocalIndices') : [];
    const nodes = plan && Array.isArray(safeGet(plan, 'nodes')) ? safeGet(plan, 'nodes') : [];
    let local = sanitizeLocalIndex(roots[Number(m[1])]);
    if (local === null) return undefined;
    if (m[2]) {
      for (const part of m[2].slice(1).split('.')) {
        const node = nodes[local];
        const kids = node && Array.isArray(safeGet(node, 'childLocalIndices')) ? safeGet(node, 'childLocalIndices') : [];
        local = sanitizeLocalIndex(kids[Number(part)]);
        if (local === null) return undefined;
      }
    }
    return local + 1;
  } catch {
    return undefined;
  }
}

function isLk2OpcodeName(op) {
  try {
    if (typeof op !== 'string') return false;
    const normalized = op.replace(/[_-\s]/g, '').toUpperCase();
    const codes = LK2_OPCODES && typeof LK2_OPCODES === 'object' ? LK2_OPCODES : {};
    return Object.prototype.hasOwnProperty.call(codes, normalized);
  } catch {
    return false;
  }
}

/**
 * Builds a complete LK2 Full descriptor from an explicit committed state snapshot
 * ({ nodeStyles, nodeTextBundles, slotValues }) rather than template initial defaults.
 * Also remaps { kind:'element', nodeId } inline references from prior kernel NodeIds to current nodeIds.
 */
export function buildFullDescriptorFromState(templateContext, stateSnapshot, context = {}, options = {}) {
  const ctx = context && typeof context === 'object' ? context : {};
  const opts = options && typeof options === 'object' ? options : {};
  const snapshot = stateSnapshot && typeof stateSnapshot === 'object' ? stateSnapshot : {};
  let plan = null;
  try {
    if (templateContext && typeof templateContext === 'object') {
      plan = safeGet(templateContext, 'plan') || templateContext;
    }
  } catch {
    plan = null;
  }
  if (!plan || typeof plan !== 'object' || !Array.isArray(safeGet(plan, 'nodes'))) {
    plan = buildTemplatePlan({}, {});
  }
  const planNodes = Array.isArray(safeGet(plan, 'nodes')) ? safeGet(plan, 'nodes') : [];
  const rootPx = sanitizeRootPx(safeGet(ctx, 'rootPx') !== undefined ? safeGet(ctx, 'rootPx') : safeGet(opts, 'rootPx'), 16);
  const metricsRev = sanitizeMetricsRev(safeGet(ctx, 'metricsRev'));
  const oldKernelIds = safeGet(ctx, 'oldNodeIds') || safeGet(ctx, 'previousNodeIds') || null;
  const oldToNewId = new Map();
  if (oldKernelIds && typeof oldKernelIds === 'object') {
    for (let i = 0; i < oldKernelIds.length; i += 1) {
      const oldId = validKernelId(safeGet(oldKernelIds, i));
      if (oldId === undefined) continue;
      const newId = resolveKernelIdForLocal(i, ctx, planNodes[i] && typeof planNodes[i] === 'object' ? planNodes[i] : {});
      oldToNewId.set(oldId, newId);
    }
  }

  const stylesMap = new Map();
  const textsMap = new Map();
  const stylesArr = [];
  const textsArr = [];
  let nextStyleId = 1;
  let nextTextId = 1;

  const internStyle = (style) => {
    let norm;
    try {
      norm = normalizeKernelStyle(style || {}, { rootPx });
    } catch {
      norm = {};
    }
    const key = safeStyleContentKey(norm);
    let id = stylesMap.get(key);
    if (!id) { id = nextStyleId++; stylesMap.set(key, id); stylesArr.push({ id, style: norm }); }
    return id;
  };

  const remapBundle = (bundle) => {
    try {
      if (!bundle || typeof bundle !== 'object') return null;
      const inlineRaw = safeGet(bundle, 'inline');
      if (!Array.isArray(inlineRaw) || inlineRaw.length === 0) return bundle;
      let changed = false;
      const inline = inlineRaw.map((entry) => {
        if (entry && typeof entry === 'object' && safeGet(entry, 'kind') === 'element') {
          const entryNodeId = safeGet(entry, 'nodeId');
          if (oldToNewId.has(entryNodeId)) {
            changed = true;
            return { kind: 'element', nodeId: oldToNewId.get(entryNodeId) };
          }
        }
        return entry;
      });
      return changed ? { ...shallowCopySafe(bundle), inline } : bundle;
    } catch {
      return bundle && typeof bundle === 'object' ? bundle : null;
    }
  };

  const internText = (bundle) => {
    const b = remapBundle(bundle) || { text: '', inline: null, textMetrics: null, fontMetrics: null, metricsRev };
    const key = textContentKey(b);
    let id = textsMap.get(key);
    if (!id) { id = nextTextId++; textsMap.set(key, id); textsArr.push({ id, bundle: b }); }
    return { id, bundle: b };
  };

  const snapshotStyles = safeGet(snapshot, 'nodeStyles');
  const snapshotBundles = safeGet(snapshot, 'nodeTextBundles');
  const styleIdsByNode = new Array(planNodes.length);
  const textRefsByNode = new Array(planNodes.length);
  const nodeTextBundles = new Array(planNodes.length).fill(null);
  const nodeStyles = new Array(planNodes.length);
  const nodeRecords = [];

  for (let i = 0; i < planNodes.length; i += 1) {
    const node = planNodes[i] && typeof planNodes[i] === 'object' ? planNodes[i] : {};
    let style = {};
    try {
      const rawStyle = snapshotStyles && typeof snapshotStyles === 'object' ? safeGet(snapshotStyles, i) : undefined;
      style = normalizeKernelStyle(rawStyle || {}, { rootPx });
    } catch {
      style = {};
    }
    nodeStyles[i] = style;
    let rawBundle = null;
    try {
      rawBundle = snapshotBundles && typeof snapshotBundles === 'object' ? (safeGet(snapshotBundles, i) || null) : null;
    } catch {
      rawBundle = null;
    }
    const kernelId = resolveKernelIdForLocal(i, ctx, node);
    styleIdsByNode[i] = internStyle(style);
    const it = internText(rawBundle);
    textRefsByNode[i] = it.id;
    nodeTextBundles[i] = rawBundle ? it.bundle : null;

    const parentRaw = safeGet(node, 'parentLocalIndex');
    const parentLocal = parentRaw === null || parentRaw === undefined ? null : sanitizeLocalIndex(parentRaw);
    let parentKernelId = null;
    if (parentLocal !== null && parentLocal >= 0 && parentLocal < planNodes.length) {
      const parentNode = planNodes[parentLocal] && typeof planNodes[parentLocal] === 'object' ? planNodes[parentLocal] : {};
      parentKernelId = resolveKernelIdForLocal(parentLocal, ctx, parentNode);
    }
    const orderRaw = safeGet(node, 'order');
    const rec = {
      id: kernelId,
      parentId: parentKernelId,
      order: typeof orderRaw === 'number' && Number.isFinite(orderRaw) ? Math.floor(orderRaw) : 0,
      styleId: styleIdsByNode[i],
      textRef: textRefsByNode[i],
      tag: safeString(safeGet(node, 'tag'), 'div') || 'div',
      colSpan: toSpan(safeGet(node, 'colSpan')),
      rowSpan: toSpan(safeGet(node, 'rowSpan')),
    };
    const intrinsic = safeGet(node, 'intrinsic');
    if (intrinsic) rec.intrinsic = intrinsic;
    const firstLine = safeGet(node, 'firstLine');
    if (firstLine) rec.firstLine = firstLine;
    if (safeGet(node, 'transformContainingBlock')) rec.transformContainingBlock = true;
    nodeRecords.push(rec);
  }

  const planRoots = Array.isArray(safeGet(plan, 'rootLocalIndices')) ? safeGet(plan, 'rootLocalIndices') : [];
  const rootIds = [];
  for (const li of planRoots) {
    const rootLocal = sanitizeLocalIndex(li);
    if (rootLocal === null || rootLocal >= planNodes.length) continue;
    const rootNode = planNodes[rootLocal] && typeof planNodes[rootLocal] === 'object' ? planNodes[rootLocal] : {};
    rootIds.push(resolveKernelIdForLocal(rootLocal, ctx, rootNode));
  }

  const descriptor = {
    viewport: safeGet(ctx, 'viewport'),
    roots: rootIds,
    styles: stylesArr,
    texts: textsArr,
    nodes: nodeRecords,
  };
  const treeKey = safeGet(ctx, 'treeKey') || safeGet(opts, 'treeKey');
  if (treeKey) descriptor.treeKey = treeKey;
  const ctxFlags = safeGet(ctx, 'flags');
  if (ctxFlags !== undefined) descriptor.flags = ctxFlags;
  const optFlags = safeGet(opts, 'flags');
  if (optFlags !== undefined && descriptor.flags === undefined) descriptor.flags = optFlags;

  return {
    descriptor,
    init: {
      descriptor,
      plan,
      nodeRecords,
      nodeStyles,
      nodeTextBundles,
      styleIdsByNode,
      textRefsByNode,
      nextStyleId,
      nextTextId,
    },
  };
}

export function decodeLk2TemplateBytes(templateBytes, slots, nodeBaseId, localIndices) {
  let copy;
  if (templateBytes instanceof Uint8Array) {
    copy = new Uint8Array(templateBytes);
  } else if (templateBytes instanceof ArrayBuffer) {
    copy = new Uint8Array(new Uint8Array(templateBytes));
  } else if (ArrayBuffer.isView(templateBytes)) {
    copy = new Uint8Array(new Uint8Array(templateBytes.buffer, templateBytes.byteOffset, templateBytes.byteLength));
  } else {
    throw new TypeError('decodeLk2TemplateBytes: templateBytes must be a Uint8Array, ArrayBuffer, or typed-array view');
  }
  if (!Number.isInteger(nodeBaseId) || nodeBaseId < 1 || nodeBaseId >= 0xffffffff) {
    throw new RangeError(`decodeLk2TemplateBytes: nodeBaseId must be an integer in [1, 4294967294], got ${typeof nodeBaseId === 'bigint' ? `${nodeBaseId}n` : String(nodeBaseId)}`);
  }
  let list;
  if (slots == null) {
    list = [];
  } else if (Array.isArray(slots)) {
    list = slots;
  } else if (typeof slots === 'string' || typeof slots === 'number' || typeof slots === 'boolean' || typeof slots === 'bigint' || typeof slots === 'symbol' || typeof slots === 'function') {
    throw new TypeError('decodeLk2TemplateBytes: slots must be an array, iterable, or descriptor map');
  } else if (typeof slots[Symbol.iterator] === 'function') {
    list = Array.from(slots);
  } else if (typeof slots === 'object') {
    list = Object.values(slots);
  } else {
    throw new TypeError('decodeLk2TemplateBytes: slots must be an array, iterable, or descriptor map');
  }
  if (localIndices != null && !Array.isArray(localIndices) && typeof localIndices !== 'object') {
    throw new TypeError('decodeLk2TemplateBytes: localIndices must be an array-like object when provided');
  }
  const descriptors = [];
  for (let i = 0; i < list.length; i += 1) {
    const raw = list[i];
    if (!raw || typeof raw !== 'object') {
      throw new TypeError(`decodeLk2TemplateBytes: slots[${i}] must be a slot descriptor object`);
    }
    let localIndex;
    if (localIndices != null) {
      let provided;
      try { provided = localIndices[i]; } catch { provided = undefined; }
      if (provided !== undefined) localIndex = provided;
      else {
        const ownLocal = safeGet(raw, 'localIndex');
        localIndex = ownLocal !== undefined ? ownLocal : i;
      }
    } else {
      const ownLocal = safeGet(raw, 'localIndex');
      localIndex = ownLocal !== undefined ? ownLocal : i;
    }
    const desc = { localIndex, nodeIdOffset: safeGet(raw, 'nodeIdOffset') };
    const lp = safeGet(raw, 'localParentIndex');
    if (lp === null || lp === undefined || lp === -1 || lp === U32_NONE) {
      desc.localParentIndex = null;
    } else {
      desc.localParentIndex = lp;
    }
    const parentIdOffset = safeGet(raw, 'parentIdOffset');
    if (parentIdOffset !== undefined && parentIdOffset !== null && parentIdOffset !== -1) {
      desc.parentIdOffset = parentIdOffset;
    }
    descriptors.push(desc);
  }
  patchNodeIds(copy, nodeBaseId, descriptors);
  return copy;
}

export { LK2_OPCODES };
