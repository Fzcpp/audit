import { LK2_OPCODES, normalizeDeltaOps } from '../lk2/frame.mjs';
import { buildTextBundle } from '../layout-l2/style-normalize.mjs';
import {
  expandStyleShorthands,
  mergeOwnKernelStyle,
  normalizeCssPropName,
  normalizeOwnKernelStyle,
  textBundleContentKeyOf,
  isLayoutStyleProp,
  isPaintOnlyStyleProp,
} from './style.mjs';

export const DEFAULT_VIEWPORT = Object.freeze({ width: 800, height: 600, dpr: 1 });
const ROOT_SENTINEL = 0xffffffff;

const RAW_PATCH_NAMED_OPS = new Set([
  'setstyle', 'style', 'settext', 'text', 'insertnode', 'insert',
  'removesubtree', 'removenode', 'remove', 'movenode', 'move',
  'invalidate', 'dirty', 'setchildrenorder', 'setviewport',
  'upsertstyle', 'upserttext', 'upsertext', 'reset', 'full',
]);

export function createUnsupportedPatchInputError(message, code = 'UNSUPPORTED_PATCH_OP', detail = undefined) {
  const err = new Error(message);
  err.code = code;
  if (detail !== undefined) err.detail = detail;
  return err;
}

export function isSlotStyleOpName(name) {
  return name === 'style' || name === 'setstyle' || name === 'settext' || name === 'text';
}

export function isRawPatchNamedOpName(name) {
  if (typeof name !== 'string') return false;
  return RAW_PATCH_NAMED_OPS.has(name);
}

export function normalizePatchOpName(op) {
  if (!isPlainObject(op)) return '';
  const raw = firstDefined(op, ['op', 'type', 'kind']);
  if (typeof raw !== 'string') return '';
  return raw.toLowerCase().replace(/[_\-\s]/g, '');
}

export function classifyPatchOpItem(item) {
  if (!isPlainObject(item)) return 'invalid';
  if (isLk2SingleOp(item)) return 'lk2';
  if (isInvalidateOpEntry(item)) return 'raw';
  if (item.prop || item.property) {
    if (item.op === undefined && item.type === undefined && item.kind === undefined) return 'field-prop';
  }
  const hasNodeRefField = ['key', 'nodeKey', 'nodeId', 'id', 'parentKey', 'parentId'].some((k) => item[k] !== undefined);
  const name = normalizePatchOpName(item);
  if (name) {
    if (RAW_PATCH_NAMED_OPS.has(name)) {
      if (isSlotStyleOpName(name) && !hasNodeRefField && (item.name !== undefined || item.slotName !== undefined || item.nodeLocalIndex !== undefined || item.localNodeIndex !== undefined || item.targetLocalIndex !== undefined || item.value !== undefined || item.newValue !== undefined)) {
        return 'slot';
      }
      return 'raw';
    }
    if (item.key !== undefined && !item.prop && !item.property && !item.name && !item.slotName) return 'raw';
    return 'unknown';
  }
  if (item.op !== undefined && typeof item.op === 'string') return 'unknown';
  if (item.key !== undefined && (item.style !== undefined || item.parentKey !== undefined || item.text !== undefined || item.remove === true)) return 'raw';
  const namedProp = typeof item.name === 'string' ? item.name : (typeof item.slotName === 'string' ? item.slotName : '');
  const isKnownStylePropName = Boolean(namedProp && (isLayoutStyleProp(namedProp) || isPaintOnlyStyleProp(namedProp) || namedProp === 'text' || namedProp === '#text'));
  if (item.style !== undefined || item.styles !== undefined || item.props !== undefined || item.text !== undefined || isKnownStylePropName
    || item.needsFull || item.forceFull || item.kind === 'structure' || item.kind === 'tag' || item.kind === 'intrinsic') {
    return 'slot';
  }
  if ((item.name !== undefined || item.slotName !== undefined) && item.prop === undefined && item.property === undefined) return 'slot-ref';
  if (item.value !== undefined || item.newValue !== undefined || item.prop !== undefined || item.property !== undefined
    || item.nodeLocalIndex !== undefined || item.localNodeIndex !== undefined || item.targetLocalIndex !== undefined) {
    return 'slot';
  }
  if (item.op !== undefined && typeof item.op !== 'number') return 'unknown';
  return 'invalid';
}

export function isRawPatchOpsList(ops) {
  if (!Array.isArray(ops) || ops.length === 0) return false;
  for (const item of ops) {
    const cls = classifyPatchOpItem(item);
    if (cls === 'lk2') continue;
    if (cls !== 'raw' && cls !== 'field-prop') return false;
  }
  return true;
}

export function isSlotChangeItem(item) {
  if (item == null || typeof item === 'string') return true;
  if (Array.isArray(item)) return item.length >= 2 && (typeof item[0] === 'string' || typeof item[0] === 'number');
  const cls = classifyPatchOpItem(item);
  return cls === 'slot' || cls === 'slot-ref';
}

export function isSlotChangeList(value) {
  if (!Array.isArray(value) || value.length === 0) return false;
  if (isLk2OpsList(value) || isRawPatchOpsList(value)) return false;
  return value.every(isSlotChangeItem);
}

export function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    && !ArrayBuffer.isView(value) && !(value instanceof ArrayBuffer);
}

export function isInvalidateOpEntry(op) {
  if (!isPlainObject(op)) return false;
  if (op.__ownBridgeInvalidate === true || op.__ownBridgeStaged === true) return false;
  const raw = firstDefined(op, ['op', 'opcode', 'type', 'kind']);
  if (raw === LK2_OPCODES.INVALIDATE) return true;
  if (typeof raw === 'string') {
    const name = raw.replace(/[_\-\s]/g, '').toLowerCase();
    if (name === 'invalidate' || name === 'dirty') return true;
  }
  return false;
}

export function containsExplicitInvalidate(ops, metaInvalidate = false) {
  if (metaInvalidate === true) return true;
  if (!Array.isArray(ops)) return false;
  return ops.some((op) => isInvalidateOpEntry(op));
}

export function normalizeViewportInput(value, fallback = DEFAULT_VIEWPORT) {
  const fb = isPlainObject(fallback) ? fallback : DEFAULT_VIEWPORT;
  const fbWidth = Number.isFinite(Number(fb.width)) && Number(fb.width) > 0 ? Number(fb.width) : DEFAULT_VIEWPORT.width;
  const fbHeight = Number.isFinite(Number(fb.height)) && Number(fb.height) > 0 ? Number(fb.height) : DEFAULT_VIEWPORT.height;
  const fbDpr = Number.isFinite(Number(fb.dpr)) && Number(fb.dpr) > 0 ? Number(fb.dpr) : 1;
  const src = isPlainObject(value) ? value : {};
  const width = Number(src.width !== undefined ? src.width : (src.w !== undefined ? src.w : fbWidth));
  const height = Number(src.height !== undefined ? src.height : (src.h !== undefined ? src.h : fbHeight));
  const dpr = Number(src.dpr !== undefined ? src.dpr : fbDpr);
  return {
    width: Number.isFinite(width) && width > 0 ? width : fbWidth,
    height: Number.isFinite(height) && height > 0 ? height : fbHeight,
    dpr: Number.isFinite(dpr) && dpr > 0 ? dpr : fbDpr,
  };
}

function firstDefined(obj, keys) {
  if (!obj || typeof obj !== 'object') return undefined;
  for (const k of keys) {
    if (obj[k] !== undefined) return obj[k];
  }
  return undefined;
}

function isTextLikeRaw(raw) {
  if (!raw || typeof raw !== 'object') return typeof raw === 'string' || typeof raw === 'number';
  if (raw.nodeType === 3 || raw.kind === 'text' || raw.type === 'text') {
    const t = raw.tag ?? raw.tagName;
    return !t || t === '#text';
  }
  return (raw.tag ?? raw.tagName) === '#text';
}

function childrenOfRaw(raw) {
  if (!raw || typeof raw !== 'object') return null;
  if (Array.isArray(raw.children)) return raw.children;
  if (Array.isArray(raw.childNodes)) return raw.childNodes;
  return null;
}

export function extractNodeKey(raw, fallbackKey) {
  if (raw !== null && typeof raw === 'object') {
    const key = firstDefined(raw, ['key', 'nodeKey', 'node_key', 'externalKey']);
    if (key !== undefined && key !== null) return key;
    if (raw.id !== undefined && raw.id !== null) return raw.id;
    if (raw.nodeId !== undefined && raw.nodeId !== null) return raw.nodeId;
    if (fallbackKey !== undefined) return fallbackKey;
  } else if (raw !== undefined && raw !== null) {
    return fallbackKey !== undefined ? fallbackKey : raw;
  }
  if (fallbackKey !== undefined && fallbackKey !== null) return fallbackKey;
  throw new TypeError('layout node requires key, id, or nodeId');
}

function extractParentRef(raw) {
  return firstDefined(raw, ['parentKey', 'parent_key', 'parentId', 'parent_id', 'parent', 'newParentId']);
}

function looksLikeLk2Full(input) {
  if (!isPlainObject(input)) return false;
  if (input.treeDescriptor || input.fullDescriptor || input.fullPayload) return true;
  if (!Array.isArray(input.nodes) || input.nodes.length === 0) return Array.isArray(input.styles) || Array.isArray(input.texts);
  if (input.skeleton || input.root || input.tree) return false;
  const first = input.nodes[0];
  if (!isPlainObject(first)) return false;
  if (first.style !== undefined || first.computedStyle !== undefined || first.text !== undefined || first.textBundle !== undefined || first.key !== undefined || first.nodeKey !== undefined || first.children !== undefined) {
    return false;
  }
  return first.styleId !== undefined || first.textRef !== undefined || input.styles !== undefined;
}

function normalizeRawNodeStyle(raw, rootPx, fontMetricsProvider, metricsRev) {
  const rawStyle = raw.style !== undefined ? raw.style
    : (raw.computedStyle !== undefined ? raw.computedStyle : (raw.computed !== undefined ? raw.computed : {}));
  const style = normalizeOwnKernelStyle(rawStyle || {}, { rootPx });
  const entry = {
    tag: String(raw.tag !== undefined ? raw.tag : (raw.tagName !== undefined ? raw.tagName : (isTextLikeRaw(raw) ? '#text' : 'div'))) || 'div',
    style,
  };
  if (raw.intrinsic != null) entry.intrinsic = [Number(raw.intrinsic[0]) || 0, Number(raw.intrinsic[1]) || 0];
  if (raw.firstLine != null) {
    entry.firstLine = {
      style: normalizeOwnKernelStyle(raw.firstLine.style || raw.firstLine, { rootPx }),
      fontMetrics: raw.firstLine.fontMetrics || raw.firstLine.font_metrics || null,
    };
  }
  if (raw.colSpan !== undefined || raw.col_span !== undefined) entry.colSpan = Number(raw.colSpan ?? raw.col_span) || 1;
  if (raw.rowSpan !== undefined || raw.row_span !== undefined) entry.rowSpan = Number(raw.rowSpan ?? raw.row_span) || 1;
  if (raw.transformContainingBlock !== undefined || raw.transform_containing_block !== undefined) {
    entry.transformContainingBlock = Boolean(raw.transformContainingBlock ?? raw.transform_containing_block);
  }
  applyTextFields(entry, raw, rootPx, fontMetricsProvider, metricsRev);
  return entry;
}

function applyTextFields(target, raw, rootPx, fontMetricsProvider, metricsRev) {
  const explicitBundle = firstDefined(raw, ['textBundle', 'text_bundle', 'bundle']);
  if (explicitBundle !== undefined && explicitBundle !== null) {
    target.textBundle = explicitBundle && typeof explicitBundle === 'object' ? cloneTextBundleValue(explicitBundle) : explicitBundle;
    target.hasTextPayload = true;
    delete target.text;
    return;
  }
  if (raw.text !== undefined && raw.text !== null) {
    target.text = String(raw.text);
    target.hasTextPayload = true;
    delete target.textBundle;
    if (raw.advances === undefined) {
      target.textBundle = buildTextBundle(
        {
          text: String(raw.text),
          style: target.style || {},
          ...(raw.inline !== undefined && raw.inline !== null ? { inline: raw.inline } : {}),
          ...(raw.fontMetrics || raw.font_metrics ? { fontMetrics: raw.fontMetrics || raw.font_metrics } : {}),
          ...(raw.textMetrics || raw.text_metrics ? { textMetrics: raw.textMetrics || raw.text_metrics } : {}),
        },
        { fontMetricsProvider: fontMetricsProvider || null, metricsRev: metricsRev || 0, rootPx },
      );
    }
  }
  if (raw.inline !== undefined && raw.inline !== null) {
    target.inline = raw.inline;
    target.hasTextPayload = true;
  }
  if (raw.advances !== undefined) {
    target.advances = raw.advances;
    target.hasTextPayload = true;
  }
  if (raw.fontMetrics !== undefined || raw.font_metrics !== undefined) {
    target.fontMetrics = raw.fontMetrics || raw.font_metrics;
    target.hasTextPayload = true;
  }
  if (raw.textMetrics !== undefined || raw.text_metrics !== undefined) {
    target.textMetrics = raw.textMetrics || raw.text_metrics;
    target.hasTextPayload = true;
  }
  if (raw.metricsRev !== undefined || metricsRev !== undefined) {
    target.metricsRev = raw.metricsRev !== undefined ? raw.metricsRev : metricsRev;
  }
  void rootPx;
  void fontMetricsProvider;
}

export function createEmptyModel(viewport = DEFAULT_VIEWPORT, options = {}) {
  return {
    viewport: normalizeViewportInput(viewport),
    nodes: new Map(),
    order: [],
    keyById: new Map(),
    idByKey: new Map(),
    nextNodeId: options.nextNodeId !== undefined ? options.nextNodeId : 1,
    nextSeq: 1,
    rootKeys: [],
    rootPx: options.rootPx !== undefined ? options.rootPx : 16,
    metricsRev: options.metricsRev !== undefined ? options.metricsRev : 0,
  };
}

export function ensureModelNodeId(model, key, preferredId) {
  if (model.idByKey.has(key)) return model.idByKey.get(key);
  let id = preferredId !== undefined && Number.isInteger(Number(preferredId)) && Number(preferredId) > 0
    ? Number(preferredId)
    : 0;
  while (id === 0 || model.keyById.has(id)) {
    id = model.nextNodeId++;
    while (model.keyById.has(id)) id = model.nextNodeId++;
  }
  model.nextNodeId = Math.max(model.nextNodeId, id + 1);
  model.idByKey.set(key, id);
  model.keyById.set(id, key);
  return id;
}

function siblingTieId(model, key) {
  // LK2 tie-break rule: ties on order are broken by ascending numeric nodeId (src/lk2/session.mjs compareRootNodes).
  // Use the node's stable numeric model ID (which equals LK2 nodeId for LK2 InsertNode / LK2 Full nodes).
  const id = model.idByKey.get(key);
  return id !== undefined ? id : 0;
}

function lk2OrderOf(node) {
  return node && node.lk2Order !== undefined && node.lk2Order !== null ? Number(node.lk2Order) : Number(node.order || 0);
}

function compareSiblingNodes(model, a, b) {
  const na = model.nodes.get(a);
  const nb = model.nodes.get(b);
  const useLk2Order = Boolean(model._lk2Mode);
  const oa = useLk2Order ? lk2OrderOf(na) : Number(na.order || 0);
  const ob = useLk2Order ? lk2OrderOf(nb) : Number(nb.order || 0);
  if (oa !== ob) return oa - ob;
  return siblingTieId(model, a) - siblingTieId(model, b);
}

function finalizeModelLinks(model, explicitRoots) {
  // Normalize parentKey references to existing model keys (never re-index idByKey/keyById).
  for (const key of Array.from(model.nodes.keys())) {
    const node = model.nodes.get(key);
    if (node.parentKey !== null && node.parentKey !== undefined && !model.nodes.has(node.parentKey)) {
      const pkId = Number(node.parentKey);
      if (model.keyById.has(pkId)) node.parentKey = model.keyById.get(pkId);
      else if (model.keyById.has(Number(key))) node.parentKey = node.parentKey;
    }
  }

  model.rootKeys = [];
  const childMap = new Map();
  for (const key of model.order) {
    const node = model.nodes.get(key);
    if (!node) continue;
    if (node.parentKey === undefined || node.parentKey === key || !model.nodes.has(node.parentKey)) {
      node.parentKey = null;
    }
    if (node.parentKey === null) {
      model.rootKeys.push(key);
    } else {
      if (!childMap.has(node.parentKey)) childMap.set(node.parentKey, []);
      childMap.get(node.parentKey).push(key);
    }
  }

  // Root nodes are all nodes with parentKey === null; sort every sibling group by (lk2Order, tieId)
  // and assign unique contiguous order 0..n-1 so own kernel never hits an order tie (kernel tie-breaks by kernelNodeId).
  void explicitRoots;

  const sortList = (list) => {
    list.sort((a, b) => compareSiblingNodes(model, a, b));
    for (let pos = 0; pos < list.length; pos += 1) {
      model.nodes.get(list[pos]).order = pos;
    }
  };

  sortList(model.rootKeys);
  for (const list of childMap.values()) sortList(list);

  const ordered = [];
  const seen = new Set();
  const stack = model.rootKeys.slice().reverse();
  while (stack.length > 0) {
    const key = stack.pop();
    if (seen.has(key)) throw new Error(`own-l2 model: cycle detected at node ${String(key)}`);
    seen.add(key);
    ordered.push(key);
    const kids = childMap.get(key);
    if (kids) {
      for (let i = kids.length - 1; i >= 0; i -= 1) stack.push(kids[i]);
    }
  }
  if (ordered.length !== model.nodes.size) {
    for (const key of model.order) {
      if (!seen.has(key) && model.nodes.has(key)) {
        const n = model.nodes.get(key);
        n.parentKey = null;
        n.order = model.rootKeys.length;
        n.lk2Order = n.lk2Order !== undefined ? n.lk2Order : n.order;
        model.rootKeys.push(key);
        ordered.push(key);
        seen.add(key);
      }
    }
    model.rootKeys.sort((a, b) => compareSiblingNodes(model, a, b));
    for (let pos = 0; pos < model.rootKeys.length; pos += 1) model.nodes.get(model.rootKeys[pos]).order = pos;
  }
  model.orderedKeys = ordered;
  return model;
}

function mergeEntriesIntoMap(target, src) {
  if (!src) return;
  if (src instanceof Map) {
    for (const [k, v] of src) target.set(Number(k), v);
  } else if (Array.isArray(src)) {
    for (const item of src) {
      if (item && typeof item === 'object') {
        const id = Number(item.id !== undefined ? item.id : (item.styleId !== undefined ? item.styleId : item.textId));
        const val = item.style !== undefined ? item.style : (item.bundle !== undefined ? item.bundle : item.value);
        if (Number.isInteger(id)) target.set(id, val);
      }
    }
  } else if (typeof src === 'object') {
    for (const [k, v] of Object.entries(src)) {
      const id = Number(k);
      if (Number.isInteger(id)) target.set(id, v);
    }
  }
}

export function buildLk2TablesForModel(prevModel, options = {}) {
  const styles = new Map();
  mergeEntriesIntoMap(styles, prevModel && prevModel._initialLk2Styles);
  mergeEntriesIntoMap(styles, prevModel && prevModel._lk2Styles);
  mergeEntriesIntoMap(styles, options.stylesMap);
  mergeEntriesIntoMap(styles, options.lk2Styles);
  const texts = new Map();
  mergeEntriesIntoMap(texts, prevModel && prevModel._initialLk2Texts);
  mergeEntriesIntoMap(texts, prevModel && prevModel._lk2Texts);
  mergeEntriesIntoMap(texts, options.textsMap);
  mergeEntriesIntoMap(texts, options.lk2Texts);
  return { styles, texts };
}

function mapRefInModel(model, ref, aliases) {
  if (ref === undefined || ref === null || ref === -1 || ref === ROOT_SENTINEL) return null;
  const rawKey = (ref && typeof ref === 'object')
    ? firstDefined(ref, ['key', 'nodeKey', 'id', 'nodeId'])
    : ref;
  if (model.nodes.has(rawKey)) return rawKey;
  if (aliases && aliases.has(rawKey)) return aliases.get(rawKey);
  if (typeof rawKey === 'number' && model.keyById.has(rawKey)) return model.keyById.get(rawKey);
  return rawKey;
}

function isPlanLike(template) {
  return template && Array.isArray(template.nodes) && template.nodes.length > 0
    && template.nodes[0] && typeof template.nodes[0].localIndex === 'number'
    && template.nodes[0].parentLocalIndex !== undefined && Array.isArray(template.slotList);
}

function isTemplateSpecLike(template) {
  if (!isPlainObject(template)) return false;
  if (Array.isArray(template.skeleton) || isPlainObject(template.skeleton)) return true;
  if (Array.isArray(template.root) || isPlainObject(template.root)) return true;
  if (Array.isArray(template.tree) || isPlainObject(template.tree)) return true;
  if (Array.isArray(template.nodes) && template.nodes.length > 0) {
    const f = template.nodes[0];
    return isPlainObject(f) && (f.children !== undefined || (f.localIndex === undefined && (f.tag !== undefined || f.tagName !== undefined || f.parentKey !== undefined || f.parentId !== undefined || f.parent !== undefined || f.key !== undefined || f.style !== undefined || f.text !== undefined)));
  }
  if (template.tag || template.tagName || template.children) return true;
  return false;
}

export function buildModelFromInput(input, options = {}) {
  const rootPx = options.rootPx !== undefined ? options.rootPx : 16;
  const fontMetricsProvider = options.fontMetricsProvider || null;
  const metricsRev = options.metricsRev !== undefined ? options.metricsRev : 0;
  const defaultViewport = normalizeViewportInput(options.viewport || DEFAULT_VIEWPORT);

  if (looksLikeLk2Full(input)) {
    return buildModelFromLk2Full(input, { ...options, rootPx, fontMetricsProvider, metricsRev, defaultViewport });
  }

  const isFlatModelDescriptor = isPlainObject(input) && Array.isArray(input.nodes) && input.nodes.length > 0
    && input.nodes.some((n) => isPlainObject(n) && (extractParentRef(n) !== undefined || n.key !== undefined || n.nodeKey !== undefined));

  if (Array.isArray(input) || (isPlainObject(input) && (input.viewport || input.nodes || input.key !== undefined || input.tag || input.tagName || input.children || isFlatModelDescriptor))) {
    const model = createEmptyModel(
      input.viewport || (input.width !== undefined ? { width: input.width, height: input.height, dpr: input.dpr } : defaultViewport),
      { rootPx, metricsRev },
    );
    const aliases = new Map();

    const registerAliases = (raw, key) => {
      if (!raw || typeof raw !== 'object') return;
      for (const prop of ['id', 'nodeId', 'node_id', 'nodeKey', 'key']) {
        if (raw[prop] !== undefined && raw[prop] !== null && !aliases.has(raw[prop])) aliases.set(raw[prop], key);
      }
    };

    const visitTree = (raw, parentKey, orderHint) => {
      if (!isPlainObject(raw)) {
        const key = `text:${model.order.length}`;
        const obj = { tag: '#text', text: String(raw ?? '') };
        const entry = normalizeRawNodeStyle(obj, rootPx, fontMetricsProvider, metricsRev);
        Object.assign(entry, { key, parentKey, order: orderHint, lk2Order: orderHint, seq: model.nextSeq++ });
        model.nodes.set(key, entry);
        model.order.push(key);
        ensureModelNodeId(model, key);
        return key;
      }
      const key = extractNodeKey(raw, `local:${model.order.length}`);
      if (model.nodes.has(key)) return key;
      registerAliases(raw, key);
      const explicitParent = extractParentRef(raw);
      const pk = explicitParent !== undefined ? mapRefInModel(model, explicitParent, aliases) : parentKey;
      const entry = normalizeRawNodeStyle(raw, rootPx, fontMetricsProvider, metricsRev);
      const rawOrder = raw.order !== undefined ? Number(raw.order) : orderHint;
      Object.assign(entry, {
        key,
        parentKey: pk === undefined ? null : pk,
        order: rawOrder,
        lk2Order: raw.lk2Order !== undefined ? Number(raw.lk2Order) : rawOrder,
        seq: model.nextSeq++,
      });
      model.nodes.set(key, entry);
      model.order.push(key);
      const prefId = raw.modelId !== undefined ? raw.modelId : (raw.stableId !== undefined ? raw.stableId : (typeof raw.id === 'number' && raw.key !== undefined && raw.key !== raw.id ? undefined : undefined));
      ensureModelNodeId(model, key, prefId);
      const kids = childrenOfRaw(raw);
      if (kids) {
        kids.forEach((child, ci) => visitTree(child, key, ci));
      }
      return key;
    };

    const rootsHint = input && Array.isArray(input.roots) ? input.roots.map((r) => extractNodeKey(r)) : null;

    if (Array.isArray(input)) {
      input.forEach((raw, idx) => visitTree(raw, null, idx));
    } else if (input.skeleton || input.root || input.tree) {
      const rootsSrc = input.skeleton || input.root || input.tree;
      const list = Array.isArray(rootsSrc) ? rootsSrc : [rootsSrc];
      list.forEach((raw, idx) => visitTree(raw, null, idx));
      for (const extra of input.nodes || []) {
        if (isPlainObject(extra) && extractParentRef(extra) !== undefined) visitTree(extra, null, model.order.length);
      }
    } else if (isFlatModelDescriptor && input.nodes.some((n) => n.parentLocalIndex !== undefined || n.parentIdx !== undefined)) {
      input.nodes.forEach((raw, idx) => {
        const key = raw.key !== undefined ? raw.key : (raw.id !== undefined ? raw.id : idx + 1);
        const pl = raw.parentLocalIndex ?? raw.parentIdx ?? null;
        const parentKey = pl === null || pl === undefined || pl === ROOT_SENTINEL ? null : (input.nodes[pl] ? (input.nodes[pl].key ?? input.nodes[pl].id ?? pl + 1) : null);
        const entry = normalizeRawNodeStyle(raw, rootPx, fontMetricsProvider, metricsRev);
        Object.assign(entry, { key, parentKey, order: raw.order !== undefined ? raw.order : idx, lk2Order: raw.order !== undefined ? raw.order : idx, seq: model.nextSeq++ });
        model.nodes.set(key, entry);
        model.order.push(key);
        ensureModelNodeId(model, key, raw.modelId);
      });
    } else if (Array.isArray(input.nodes)) {
      input.nodes.forEach((raw, idx) => {
        const p = extractParentRef(raw);
        visitTree(raw, p === undefined ? null : mapRefInModel(model, p, aliases), idx);
      });
    } else if (input.key !== undefined || input.tag || input.tagName || input.children) {
      visitTree(input, null, 0);
    }

    if (rootsHint) {
      for (const item of input.nodes || []) {
        const k = extractNodeKey(item);
        if (!model.nodes.has(k)) {
          const entry = normalizeRawNodeStyle(item, rootPx, fontMetricsProvider, metricsRev);
          Object.assign(entry, { key: k, parentKey: null, order: model.order.length, lk2Order: model.order.length, seq: model.nextSeq++ });
          model.nodes.set(k, entry);
          model.order.push(k);
          ensureModelNodeId(model, k, item.modelId);
        }
      }
    }
    if (input.__ownModelSnapshot) {
      model._lk2Mode = Boolean(input.lk2Mode);
      model.nextNodeId = input.nextNodeId || model.nextNodeId;
      model.nextSeq = input.nextSeq || model.nextSeq;
      if (input.idByKey) {
        const entries = Array.isArray(input.idByKey) ? input.idByKey : Object.entries(input.idByKey);
        model.idByKey = new Map(entries.map(([k, v]) => [isNaN(Number(k)) || typeof k !== 'string' || !/^\d+$/.test(k) ? k : Number(k), Number(v)]));
      }
      if (input.keyById) {
        const entries = Array.isArray(input.keyById) ? input.keyById : Object.entries(input.keyById);
        model.keyById = new Map(entries.map(([k, v]) => [Number(k), isNaN(Number(v)) || typeof v !== 'string' || !/^\d+$/.test(v) ? v : Number(v)]));
      }
      model._initialLk2Styles = new Map();
      model._lk2Styles = new Map();
      mergeEntriesIntoMap(model._initialLk2Styles, input.lk2StylesTable);
      mergeEntriesIntoMap(model._lk2Styles, input.lk2StylesTable);
      model._initialLk2Texts = new Map();
      model._lk2Texts = new Map();
      mergeEntriesIntoMap(model._initialLk2Texts, input.lk2TextsTable);
      mergeEntriesIntoMap(model._lk2Texts, input.lk2TextsTable);
      // Preserve model.orderedKeys and exact node.order/lk2Order from snapshot (already canonicalized by source model).
      model.orderedKeys = Array.isArray(input.orderedKeys) ? input.orderedKeys.filter((k) => model.nodes.has(k)) : model.orderedKeys;
      model.rootKeys = [];
      for (const key of model.orderedKeys) {
        const n = model.nodes.get(key);
        if (n && (n.parentKey === null || !model.nodes.has(n.parentKey))) model.rootKeys.push(key);
      }
      if (input.rootKeys && Array.isArray(input.rootKeys)) model.rootKeys = input.rootKeys.filter((k) => model.nodes.has(k));
      return model;
    }
    return finalizeModelLinks(model, rootsHint || input.roots);
  }

  if (isPlainObject(input)) {
    throw new TypeError('own-l2 bridge: unrecognized descriptor/template input; expected nodes[], tree, skeleton, root, or LK2 full payload');
  }
  throw new TypeError('own-l2 bridge: descriptor/template must be an object or node array');
}

function buildModelFromLk2Full(payloadInput, options) {
  let payload = payloadInput;
  if (payloadInput.treeDescriptor || payloadInput.fullDescriptor || payloadInput.fullPayload) {
    const inner = payloadInput.treeDescriptor || payloadInput.fullDescriptor || payloadInput.fullPayload;
    payload = isPlainObject(inner) ? { ...inner, viewport: payloadInput.viewport || inner.viewport } : inner;
  }
  const rootPx = options.rootPx || 16;
  const model = createEmptyModel(payload.viewport || options.defaultViewport, { rootPx, metricsRev: options.metricsRev || 0 });
  model._lk2Mode = true;
  const stylesById = new Map();
  const textsById = new Map();
  const stylesIn = Array.isArray(payload.styles) ? payload.styles
    : (payload.styles instanceof Map ? Array.from(payload.styles, ([id, style]) => ({ id, style })) : []);
  const textsIn = Array.isArray(payload.texts) ? payload.texts
    : (payload.texts instanceof Map ? Array.from(payload.texts, ([id, bundle]) => ({ id, bundle })) : []);
  for (const s of stylesIn) stylesById.set(Number(s.id !== undefined ? s.id : s.styleId), s.style || {});
  for (const t of textsIn) textsById.set(Number(t.id !== undefined ? t.id : t.textId), t.bundle || t.textBundle);
  model._initialLk2Styles = new Map(stylesById);
  model._initialLk2Texts = new Map(textsById);
  model._lk2Styles = new Map(stylesById);
  model._lk2Texts = new Map(textsById);

  const nodesIn = Array.isArray(payload.nodes) ? payload.nodes
    : (payload.nodes instanceof Map ? Array.from(payload.nodes.values()) : []);
  for (let i = 0; i < nodesIn.length; i += 1) {
    const raw = nodesIn[i] || {};
    const id = Number(raw.id !== undefined ? raw.id : raw.nodeId);
    if (!Number.isInteger(id) || id < 1) throw new TypeError(`LK2 full node[${i}] has invalid id`);
    const key = raw.key !== undefined ? raw.key : id;
    const styleObj = stylesById.get(Number(raw.styleId !== undefined ? raw.styleId : raw.style_id)) || {};
    const textRef = raw.textRef !== undefined ? raw.textRef : raw.textId;
    const bundle = textsById.get(Number(textRef));
    const parentRaw = firstDefined(raw, ['parentId', 'parent_id', 'parent']);
    const parentNum = parentRaw === undefined || parentRaw === null || parentRaw === ROOT_SENTINEL ? null : Number(parentRaw);
    // Resolve parentKey via keyById when parent appears earlier in list; store numeric id marker resolved after all nodes added.
    const parentKey = parentNum === null ? null : (model.keyById.has(parentNum) ? model.keyById.get(parentNum) : `__lk2id:${parentNum}`);

    const nodeInput = { tag: raw.tag || 'div', style: styleObj };
    const node = normalizeRawNodeStyle(nodeInput, rootPx, options.fontMetricsProvider, options.metricsRev || 0);
    const lk2Ord = raw.order !== undefined ? Number(raw.order) : i;
    Object.assign(node, {
      key,
      parentKey,
      order: lk2Ord,
      lk2Order: lk2Ord,
      seq: model.nextSeq++,
      lk2StyleId: raw.styleId !== undefined ? Number(raw.styleId) : undefined,
      lk2TextRef: textRef !== undefined ? Number(textRef) : undefined,
    });
    if (bundle) {
      node.textBundle = bundle;
      node.hasTextPayload = true;
    }
    if (raw.intrinsic) node.intrinsic = Array.from(raw.intrinsic, Number);
    if (raw.colSpan !== undefined) node.colSpan = raw.colSpan;
    if (raw.rowSpan !== undefined) node.rowSpan = raw.rowSpan;
    if (raw.firstLine) {
      node.firstLine = {
        style: stylesById.get(Number(raw.firstLine.styleId)) || {},
        fontMetrics: raw.firstLine.fontMetrics || null,
      };
    }
    if (raw.transformContainingBlock) node.transformContainingBlock = true;
    model.nodes.set(key, node);
    model.order.push(key);
    model.idByKey.set(key, id);
    model.keyById.set(id, key);
    model.nextNodeId = Math.max(model.nextNodeId, id + 1);
  }

  for (const node of model.nodes.values()) {
    if (typeof node.parentKey === 'string' && node.parentKey.startsWith('__lk2id:')) {
      const pid = Number(node.parentKey.slice('__lk2id:'.length));
      node.parentKey = model.keyById.get(pid) !== undefined ? model.keyById.get(pid) : null;
    }
  }

  return finalizeModelLinks(model, null);
}

export function cloneModel(model) {
  const next = createEmptyModel(model.viewport, { rootPx: model.rootPx, metricsRev: model.metricsRev });
  next.idByKey = new Map(model.idByKey);
  next.keyById = new Map(model.keyById);
  next.nextNodeId = model.nextNodeId;
  next.order = model.order.slice();
  next.rootKeys = model.rootKeys.slice();
  next.orderedKeys = (model.orderedKeys || model.order).slice();
  if (model._lk2Styles instanceof Map) next._lk2Styles = new Map(model._lk2Styles);
  if (model._lk2Texts instanceof Map) next._lk2Texts = new Map(model._lk2Texts);
  next.nextSeq = model.nextSeq || (model.order.length + 1);
  next._lk2Mode = Boolean(model._lk2Mode);
  if (model._initialLk2Styles instanceof Map) next._initialLk2Styles = new Map(model._initialLk2Styles);
  if (model._initialLk2Texts instanceof Map) next._initialLk2Texts = new Map(model._initialLk2Texts);
  for (const [key, node] of model.nodes) {
    next.nodes.set(key, cloneNodeEntry(node));
  }
  return next;
}

function cloneNodeEntry(node) {
  const copy = { ...node, style: { ...(node.style || {}) } };
  if (node.intrinsic) copy.intrinsic = Array.from(node.intrinsic);
  if (node.firstLine) copy.firstLine = { ...node.firstLine, style: { ...(node.firstLine.style || {}) } };
  if (node.textBundle && typeof node.textBundle === 'object') {
    copy.textBundle = cloneTextBundleValue(node.textBundle);
  }
  if (Array.isArray(node.inline)) {
    copy.inline = node.inline.map((e) => (e && typeof e === 'object' ? { ...e } : e));
  }
  if (Array.isArray(node.advances)) copy.advances = node.advances.slice();
  return copy;
}

function cloneTextBundleValue(bundle) {
  const copy = { ...bundle };
  if (Array.isArray(bundle.inline)) {
    copy.inline = bundle.inline.map((e) => (e && typeof e === 'object' ? { ...e } : e));
  }
  if (bundle.textMetrics && typeof bundle.textMetrics === 'object') copy.textMetrics = { ...bundle.textMetrics };
  if (bundle.fontMetrics && typeof bundle.fontMetrics === 'object') copy.fontMetrics = { ...bundle.fontMetrics };
  if (Array.isArray(bundle.advances)) copy.advances = bundle.advances.slice();
  return copy;
}

export function applyRawPatchToModel(prevModel, patchInput, options = {}) {
  const next = cloneModel(prevModel);
  const rootPx = options.rootPx !== undefined ? options.rootPx : (next.rootPx || 16);
  const fontMetricsProvider = options.fontMetricsProvider || null;
  const metricsRev = options.metricsRev !== undefined ? options.metricsRev : (next.metricsRev || 0);
  const patch = Array.isArray(patchInput) ? { ops: patchInput } : (isPlainObject(patchInput) ? patchInput : {});

  if (patch.ops !== undefined && !Array.isArray(patch.ops)) {
    throw createUnsupportedPatchInputError('applyRawPatchToModel: patch.ops must be an array when provided', 'INVALID_PATCH_OPS');
  }
  if (patch.remove !== undefined && !Array.isArray(patch.remove) && !(patch.remove instanceof Set)) {
    throw createUnsupportedPatchInputError('applyRawPatchToModel: patch.remove must be an array when provided', 'INVALID_PATCH_REMOVE');
  }

  if (patch.forceFull || patch.needsFull || patch.full) {
    const source = patch.full || patch.descriptor || patch.model || patch;
    const fresh = buildModelFromInput(source, { ...options, viewport: patch.viewport || next.viewport, rootPx, fontMetricsProvider, metricsRev });
    return { model: fresh, forceFull: true, changedKeys: Array.from(fresh.nodes.keys()), removedKeys: [], ops: [], kernelPatch: null, nonLayoutOnly: false };
  }

  const compactSiblingOrderBases = (targetModel) => {
    const siblingGroups = new Map();
    const keysInOrder = targetModel.orderedKeys || targetModel.order || Array.from(targetModel.nodes.keys());
    for (const k of keysInOrder) {
      const n = targetModel.nodes.get(k);
      if (!n) continue;
      const pk = n.parentKey === undefined || n.parentKey === null || !targetModel.nodes.has(n.parentKey) ? null : n.parentKey;
      if (!siblingGroups.has(pk)) siblingGroups.set(pk, []);
      siblingGroups.get(pk).push(k);
    }
    for (const list of siblingGroups.values()) {
      for (let idx = 0; idx < list.length; idx += 1) {
        const node = targetModel.nodes.get(list[idx]);
        node.order = idx;
        node.lk2Order = idx;
      }
    }
  };

  let forceFull = false;
  const nonLayoutStyleOnly = { touched: false, nonLayout: false };
  const removedKeys = [];
  const changedKeys = new Set();
  const dirtyKeys = new Set();
  let explicitInvalidate = Boolean(patch.invalidate === true);

  if (patch.viewport || patch.width !== undefined || patch.height !== undefined || patch.dpr !== undefined) {
    next.viewport = normalizeViewportInput(patch.viewport || {
      width: patch.width !== undefined ? patch.width : next.viewport.width,
      height: patch.height !== undefined ? patch.height : next.viewport.height,
      dpr: patch.dpr !== undefined ? patch.dpr : next.viewport.dpr,
    }, next.viewport);
  }

  const removeSubtree = (ref) => {
    const key = resolveExistingModelKey(next, ref);
    if (key === undefined || key === null || !next.nodes.has(key)) {
      throw createUnsupportedPatchInputError(`applyRawPatchToModel: remove references missing node ${String(ref)} (node does not exist)`, 'MISSING_NODE_REF', { ref, key: key !== undefined && key !== null ? key : null });
    }
    const toDelete = new Set([key]);
    let grew = true;
    while (grew) {
      grew = false;
      for (const [k, n] of next.nodes) {
        if (!toDelete.has(k) && n.parentKey !== null && toDelete.has(n.parentKey)) {
          toDelete.add(k);
          grew = true;
        }
      }
    }
    for (const k of toDelete) {
      if (next.nodes.has(k)) {
        next.nodes.delete(k);
        removedKeys.push(k);
      }
      const idx = next.order.indexOf(k);
      if (idx >= 0) next.order.splice(idx, 1);
      const idOfDeleted = next.idByKey.get(k);
      next.idByKey.delete(k);
      if (idOfDeleted !== undefined) next.keyById.delete(idOfDeleted);
      for (const [idKey, mk] of next.keyById) if (mk === k) next.keyById.delete(idKey);
    }
  };

  const placeNodeAtSiblingIndex = (nodeKey, parentKeyValue, desiredOrder) => {
    const parentKey = parentKeyValue === undefined || parentKeyValue === null || !next.nodes.has(parentKeyValue) ? null : parentKeyValue;
    const movedNode = next.nodes.get(nodeKey);
    if (!movedNode) return;
    movedNode.parentKey = parentKey;

    const rest = [];
    for (const [k, n] of next.nodes) {
      if (k === nodeKey || !n) continue;
      const pk = n.parentKey === undefined || n.parentKey === null || !next.nodes.has(n.parentKey) ? null : n.parentKey;
      if (pk === parentKey) rest.push(k);
    }
    const posInNextOrder = new Map();
    const orderKeys = next.order || [];
    for (let i = 0; i < orderKeys.length; i += 1) posInNextOrder.set(orderKeys[i], i);
    rest.sort((a, b) => {
      const na = next.nodes.get(a), nb = next.nodes.get(b);
      return (Number(na.order) - Number(nb.order)) || ((posInNextOrder.get(a) ?? 0) - (posInNextOrder.get(b) ?? 0));
    });

    const maxIdx = rest.length;
    const targetIdx = desiredOrder === undefined || desiredOrder === null || Number.isNaN(Number(desiredOrder))
      ? maxIdx
      : Math.max(0, Math.min(maxIdx, Math.trunc(Number(desiredOrder))));

    for (let idx = 0; idx < rest.length; idx += 1) {
      const finalOrder = idx < targetIdx ? idx : idx + 1;
      const sn = next.nodes.get(rest[idx]);
      if (sn.order !== finalOrder) {
        sn.order = finalOrder;
        sn.lk2Order = finalOrder;
        changedKeys.add(rest[idx]);
      }
    }
    movedNode.order = targetIdx;
    movedNode.lk2Order = targetIdx;
  };

  const upsertNode = (raw, defaultOrder, opts = {}) => {
    if (!isPlainObject(raw)) return;
    if (raw.remove === true) {
      removeSubtree(extractNodeKey(raw));
      return;
    }
    let key;
    if (raw.nodeLocalIndex !== undefined || raw.localNodeIndex !== undefined) {
      key = modelKeyAtLocal(next, Number(raw.nodeLocalIndex ?? raw.localNodeIndex));
    } else {
      key = resolveModelKey(next, raw);
    }
    if (key === undefined || key === null) key = extractNodeKey(raw, undefined);
    if (key !== undefined && key !== null && !next.nodes.has(key) && !opts.allowCreate) {
      assertExplicitNodeCreation(next, raw, key);
    }
    const prev = next.nodes.get(key);
    const isNew = !prev;
    const hasStyleField = raw.style !== undefined || raw.computedStyle !== undefined;
    const rawStyle = raw.style !== undefined ? raw.style : raw.computedStyle;

    let entry;
    if (isNew) {
      entry = normalizeRawNodeStyle(raw, rootPx, fontMetricsProvider, metricsRev);
      entry.key = key;
      const parentRef = extractParentRef(raw);
      entry.parentKey = parentRef === undefined ? null : resolveModelKey(next, parentRef);
      const newOrd = raw.order !== undefined ? Number(raw.order) : (defaultOrder !== undefined ? defaultOrder : next.order.length);
      entry.order = newOrd;
      entry.lk2Order = newOrd;
      entry.seq = next.nextSeq++;
      next.nodes.set(key, entry);
      next.order.push(key);
      if (raw.order !== undefined || defaultOrder !== undefined) {
        placeNodeAtSiblingIndex(key, entry.parentKey, newOrd);
      }
      ensureModelNodeId(next, key, raw.modelId !== undefined ? raw.modelId : (next._lk2Mode && typeof key === 'number' ? key : undefined));
      changedKeys.add(key);
    } else {
      entry = next.nodes.get(key);
      if (raw.style !== undefined || raw.computedStyle !== undefined) {
        const patchKeys = Object.keys(rawStyle || {}).map((k) => normalizeCssPropName(k));
        if (patchKeys.length > 0 && patchKeys.every((k) => !isLayoutStyleProp(k))) {
          nonLayoutStyleOnly.touched = true;
          nonLayoutStyleOnly.nonLayout = true;
        } else if (patchKeys.some((k) => isLayoutStyleProp(k))) {
          nonLayoutStyleOnly.nonLayout = false;
        }
        entry.style = mergeOwnKernelStyle(entry.style || {}, rawStyle, { rootPx });
      }
      if (raw.tag !== undefined || raw.tagName !== undefined) entry.tag = String(raw.tag ?? raw.tagName);
      if (raw.parentKey !== undefined || raw.parentId !== undefined || raw.parent !== undefined || raw.newParentId !== undefined) {
        const parentRef = extractParentRef(raw);
        if (parentRef !== undefined && parentRef !== null && parentRef !== -1 && parentRef !== ROOT_SENTINEL) {
          const resolvedParent = resolveExistingModelKey(next, parentRef);
          if (resolvedParent === undefined || (resolvedParent !== null && !next.nodes.has(resolvedParent))) {
            throw createUnsupportedPatchInputError(`applyRawPatchToModel: patch.nodes upsert for node ${String(key)} references missing parent node ${String(parentRef)} (node does not exist)`, 'MISSING_NODE_REF', { key, ref: parentRef });
          }
        }
        entry.parentKey = resolveModelKey(next, parentRef);
      }
      if (raw.order !== undefined) { entry.order = Number(raw.order); entry.lk2Order = Number(raw.order); }
      if (raw.intrinsic !== undefined) entry.intrinsic = raw.intrinsic ? Array.from(raw.intrinsic) : null;
      if (raw.colSpan !== undefined) entry.colSpan = raw.colSpan;
      if (raw.rowSpan !== undefined) entry.rowSpan = raw.rowSpan;
      if (raw.transformContainingBlock !== undefined) entry.transformContainingBlock = Boolean(raw.transformContainingBlock);
      if (raw.firstLine !== undefined || raw.first_line !== undefined) {
        const fl = raw.firstLine !== undefined ? raw.firstLine : raw.first_line;
        entry.firstLine = fl ? { style: normalizeOwnKernelStyle(fl.style || fl, { rootPx }), fontMetrics: fl.fontMetrics || null } : null;
      }
      if (raw.text !== undefined || raw.textBundle !== undefined || raw.text_bundle !== undefined || raw.bundle !== undefined || raw.inline !== undefined || raw.advances !== undefined || raw.textMetrics !== undefined || raw.fontMetrics !== undefined) {
        const textChangedRaw = raw.text !== undefined || raw.textBundle !== undefined || raw.text_bundle !== undefined || raw.bundle !== undefined;
        if (textChangedRaw && raw.advances === undefined) delete entry.advances;
        if (textChangedRaw && raw.textMetrics === undefined && raw.text_metrics === undefined) delete entry.textMetrics;
        const tmp = {};
        applyTextFields(tmp, raw, rootPx, fontMetricsProvider, metricsRev);
        if (tmp.text !== undefined) { entry.text = tmp.text; delete entry.textBundle; }
        if (tmp.textBundle !== undefined) {
          entry.textBundle = tmp.textBundle;
          delete entry.text;
        } else if (tmp.text !== undefined) {
          delete entry.textBundle;
        }
        for (const k of ['inline', 'advances', 'fontMetrics', 'textMetrics', 'metricsRev']) {
          if (tmp[k] !== undefined) entry[k] = tmp[k];
        }
        entry.hasTextPayload = true;
      }
      changedKeys.add(key);
    }

    if (Array.isArray(raw.children)) {
      forceFull = true;
      raw.children.forEach((child, ci) => {
        const childObj = isPlainObject(child) ? { ...child, parentKey: key } : { key: extractNodeKey(child), parentKey: key, text: typeof child === 'string' ? child : undefined };
        upsertNode({ ...childObj, order: childObj.order !== undefined ? childObj.order : ci, ...(childObj.lk2Order !== undefined ? { lk2Order: childObj.lk2Order } : {}) }, ci);
      });
    }
    void hasStyleField;
  };

  if (!(Array.isArray(patch.ops) && patch.ops.length > 0 && isLk2OpsList(patch.ops))) {
    compactSiblingOrderBases(next);
  }

  const removeList = patch.remove !== undefined ? patch.remove : patch.removeKeys;
  for (const ref of removeList ? Array.from(removeList) : []) removeSubtree(ref);
  const rawNodes = Array.isArray(patch.nodes) ? patch.nodes
    : (patch.nodes instanceof Map ? Array.from(patch.nodes.values())
      : (isPlainObject(patch.nodes) ? Object.values(patch.nodes) : (patch.node ? [patch.node] : [])));
  for (const raw of rawNodes) upsertNode(raw);

  const baseTables = buildLk2TablesForModel(next, options);
  const lk2StylesMap = baseTables.styles;
  const lk2TextsMap = baseTables.texts;
  if (patch.styles !== undefined) mergeEntriesIntoMap(lk2StylesMap, patch.styles);
  if (patch.texts !== undefined) mergeEntriesIntoMap(lk2TextsMap, patch.texts);
  next._lk2Styles = lk2StylesMap;
  next._lk2Texts = lk2TextsMap;
  if (Array.isArray(patch.ops) && patch.ops.length > 0) {
    if (isLk2OpsList(patch.ops)) {
      const invExplicit = containsExplicitInvalidate(patch.ops, patch.invalidate === true);
      const r = applyLk2OpsToModel(next, patch.ops, { ...options, rootPx, fontMetricsProvider, metricsRev, stylesMap: lk2StylesMap, textsMap: lk2TextsMap });
      const outModel = r.model;
      outModel._lk2Styles = r.lk2Styles;
      outModel._lk2Texts = r.lk2Texts;
      if (patch.viewport) outModel.viewport = normalizeViewportInput(patch.viewport, outModel.viewport);
      const mergedChanged = Array.from(new Set([...(r.changedKeys || []), ...(removedKeys.length ? [] : []), ...Array.from(changedKeys)]));
      // merge any patch.nodes/remove applied before ops by re-applying them onto r.model if present
      let finalModel = outModel;
      let finalRemoved = r.removedKeys || [];
      if (rawNodes.length > 0 || removedKeys.length > 0 || patch.remove || patch.removeKeys) {
        const reApplied = applyRawPatchToModelWithoutOps(outModel, { nodes: rawNodes, remove: patch.remove || patch.removeKeys }, { ...options, rootPx, fontMetricsProvider, metricsRev });
        finalModel = reApplied.model;
        finalRemoved = Array.from(new Set([...finalRemoved, ...reApplied.removedKeys]));
      }
      return {
        ...r,
        model: finalModel,
        changedKeys: mergedChanged.length > 0 ? mergedChanged : r.changedKeys,
        removedKeys: finalRemoved,
        explicitInvalidate: invExplicit || r.explicitInvalidate,
        lk2Styles: r.lk2Styles,
        lk2Texts: r.lk2Texts,
      };
    }
    let pendingLk2Segment = [];
    const flushLk2Segment = () => {
      if (pendingLk2Segment.length === 0) return;
      const r = applyLk2OpsToModel(next, pendingLk2Segment, { ...options, rootPx, fontMetricsProvider, metricsRev, stylesMap: lk2StylesMap, textsMap: lk2TextsMap });
      next.nodes = r.model.nodes;
      next.order = r.model.order;
      next.idByKey = r.model.idByKey;
      next.keyById = r.model.keyById;
      next.nextNodeId = r.model.nextNodeId;
      mergeEntriesIntoMap(lk2StylesMap, r.lk2Styles);
      mergeEntriesIntoMap(lk2TextsMap, r.lk2Texts);
      next._lk2Styles = lk2StylesMap;
      next._lk2Texts = lk2TextsMap;
      if (r.explicitInvalidate) explicitInvalidate = true;
      for (const dk of r.dirtyKeys || []) dirtyKeys.add(dk);
      for (const k of r.changedKeys || []) changedKeys.add(k);
      for (const k of r.removedKeys || []) removedKeys.push(k);
      if (r.forceFull) forceFull = true;
      pendingLk2Segment = [];
    };
    for (let opIndex = 0; opIndex < patch.ops.length; opIndex += 1) {
      const op = patch.ops[opIndex];
      if (!isPlainObject(op)) {
        throw createUnsupportedPatchInputError(`applyRawPatchToModel: ops[${opIndex}] must be an object, got ${op === null ? 'null' : typeof op}`, 'INVALID_PATCH_OP', { index: opIndex, item: op });
      }
      if (isLk2SingleOp(op)) {
        if (isInvalidateOpEntry(op)) explicitInvalidate = true;
        pendingLk2Segment.push(op);
        continue;
      }
      if (isInvalidateOpEntry(op)) explicitInvalidate = true;
      flushLk2Segment();
      if (!op.op && (op.prop || op.property)) {
        const explicitTargetRef = firstDefined(op, ['key', 'nodeKey', 'nodeId', 'id', 'kernelNodeId']);
        const hasNamedLocalIndex = op.nodeLocalIndex !== undefined || op.localNodeIndex !== undefined || op.targetLocalIndex !== undefined;
        const hasIndexRef = op.index !== undefined && op.index !== null;
        const explicitLocalRaw = hasNamedLocalIndex
          ? (op.nodeLocalIndex ?? op.localNodeIndex ?? op.targetLocalIndex)
          : (hasIndexRef ? op.index : undefined);
        if (hasNamedLocalIndex || hasIndexRef) {
          const localKey = modelKeyAtLocal(next, Number(explicitLocalRaw));
          if (localKey === undefined || localKey === null || !next.nodes.has(localKey)) {
            throw createUnsupportedPatchInputError(`applyRawPatchToModel: prop op at ops[${opIndex}] references missing local node index ${String(explicitLocalRaw)} (node does not exist)`, 'MISSING_NODE_REF', { index: opIndex, ref: explicitLocalRaw });
          }
        } else if (explicitTargetRef !== undefined && explicitTargetRef !== null) {
          const existingKey = op.kernelNodeId !== undefined && op.kernelNodeId !== null && explicitTargetRef === op.kernelNodeId
            ? resolveExistingModelKey(next, { kernelNodeId: op.kernelNodeId })
            : resolveExistingModelKey(next, explicitTargetRef);
          if (existingKey === undefined || existingKey === null || !next.nodes.has(existingKey)) {
            throw createUnsupportedPatchInputError(`applyRawPatchToModel: prop op at ops[${opIndex}] references missing node ${String(explicitTargetRef)} (node does not exist)`, 'MISSING_NODE_REF', { index: opIndex, ref: explicitTargetRef });
          }
        }
        let tKey;
        if (hasNamedLocalIndex || hasIndexRef) {
          tKey = modelKeyAtLocal(next, Number(explicitLocalRaw));
        } else if (op.kernelNodeId !== undefined && op.kernelNodeId !== null
          && explicitTargetRef !== undefined && explicitTargetRef !== null && explicitTargetRef === op.kernelNodeId) {
          tKey = resolveExistingModelKey(next, { kernelNodeId: op.kernelNodeId });
        } else {
          tKey = resolveModelKey(next, op);
        }
        upsertNode({ key: tKey, style: { [op.prop || op.property]: op.value !== undefined ? op.value : op.newValue } });
        continue;
      }
      if (op.op !== undefined && typeof op.op !== 'string') {
        throw createUnsupportedPatchInputError(`applyRawPatchToModel: unsupported numeric op ${String(op.op)} at ops[${opIndex}]`, 'UNSUPPORTED_PATCH_OP', { index: opIndex, op: op.op });
      }
      const name = normalizePatchOpName(op);
      const targetRefRaw = firstDefined(op, ['key', 'nodeKey', 'nodeId', 'id']);
      const key = resolveModelKey(next, targetRefRaw);
      if (name === 'setchildrenorder') {
        if ((targetRefRaw === undefined || targetRefRaw === null) && op.parentKey === undefined) {
          throw createUnsupportedPatchInputError(`applyRawPatchToModel: setchildrenorder op at ops[${opIndex}] is missing parent key`, 'MISSING_NODE_REF', { index: opIndex });
        }
      } else if (['setstyle', 'style', 'settext', 'text', 'insertnode', 'insert', 'removesubtree', 'removenode', 'remove', 'movenode', 'move'].includes(name)) {
        if (name === 'insertnode' || name === 'insert') {
          const recRaw = op.record || op.node || op;
          const candidateKey = recRaw.key !== undefined ? recRaw.key : (recRaw.id !== undefined ? recRaw.id : recRaw.nodeId);
          if (candidateKey === undefined || candidateKey === null) {
            throw createUnsupportedPatchInputError(`applyRawPatchToModel: ${name} op at ops[${opIndex}] is missing key/id`, 'MISSING_NODE_REF', { index: opIndex });
          }
        } else if (targetRefRaw === undefined || targetRefRaw === null || key === undefined || key === null) {
          throw createUnsupportedPatchInputError(`applyRawPatchToModel: ${name} op at ops[${opIndex}] is missing target key/nodeId`, 'MISSING_NODE_REF', { index: opIndex });
        }
      }
      if (name === 'setstyle' || name === 'style' || name === 'settext' || name === 'text') {
        const existingKey = resolveExistingModelKey(next, targetRefRaw);
        if (existingKey === undefined || existingKey === null || !next.nodes.has(existingKey)) {
          throw createUnsupportedPatchInputError(`applyRawPatchToModel: ${name} op at ops[${opIndex}] references missing node ${String(targetRefRaw)} (node does not exist)`, 'MISSING_NODE_REF', { index: opIndex, ref: targetRefRaw, key: existingKey !== undefined && existingKey !== null ? existingKey : null });
        }
      } else if (name === 'movenode' || name === 'move') {
        const existingKey = resolveExistingModelKey(next, targetRefRaw);
        if (existingKey === undefined || existingKey === null || !next.nodes.has(existingKey)) {
          throw createUnsupportedPatchInputError(`applyRawPatchToModel: ${name} op at ops[${opIndex}] references missing node ${String(targetRefRaw)} (node does not exist)`, 'MISSING_NODE_REF', { index: opIndex, ref: targetRefRaw, key: existingKey !== undefined && existingKey !== null ? existingKey : null });
        }
        const newParentRaw = firstDefined(op, ['parentKey', 'parentId', 'newParentId']);
        if (newParentRaw !== undefined && newParentRaw !== null && newParentRaw !== -1 && newParentRaw !== ROOT_SENTINEL) {
          const resolvedParentCheck = resolveExistingModelKey(next, newParentRaw);
          if (resolvedParentCheck === undefined || (resolvedParentCheck !== null && !next.nodes.has(resolvedParentCheck))) {
            throw createUnsupportedPatchInputError(`applyRawPatchToModel: ${name} op at ops[${opIndex}] references missing parent node ${String(newParentRaw)} (parent node does not exist)`, 'MISSING_NODE_REF', { index: opIndex, ref: newParentRaw, parentRef: newParentRaw });
          }
        }
      }
      if (name === 'setstyle' || name === 'style') {
        upsertNode({ key, style: op.style || op.props || op.value || {} });
      } else if (name === 'settext' || name === 'text') {
        upsertNode({ key, text: op.text !== undefined ? String(op.text) : (op.value !== undefined ? String(op.value) : ''), ...(op.textBundle || op.bundle ? { textBundle: op.textBundle || op.bundle } : {}) });
      } else if (name === 'insertnode' || name === 'insert') {
        const recRaw = op.record || op.node || op;
        const insertParentRef = extractParentRef(recRaw);
        if (insertParentRef !== undefined && insertParentRef !== null && insertParentRef !== -1 && insertParentRef !== ROOT_SENTINEL) {
          const resolvedInsertParent = resolveExistingModelKey(next, insertParentRef);
          if (resolvedInsertParent === undefined || (resolvedInsertParent !== null && !next.nodes.has(resolvedInsertParent))) {
            throw createUnsupportedPatchInputError(`applyRawPatchToModel: ${name} op at ops[${opIndex}] references missing parent node ${String(insertParentRef)} (parent node does not exist)`, 'MISSING_NODE_REF', { index: opIndex, ref: insertParentRef, parentRef: insertParentRef });
          }
        }
        upsertNode(op.record || op.node || op, undefined, { allowCreate: true });
      } else if (name === 'removesubtree' || name === 'removenode' || name === 'remove') {
        removeSubtree(key !== undefined && key !== null ? key : firstDefined(op, ['key', 'nodeKey', 'nodeId', 'id']));
      } else if (name === 'movenode' || name === 'move') {
        const newParentRaw = firstDefined(op, ['parentKey', 'parentId', 'newParentId']);
        const resolvedParent = newParentRaw === undefined || newParentRaw === null || newParentRaw === -1 || newParentRaw === ROOT_SENTINEL ? null : resolveModelKey(next, newParentRaw);
        const moved = next.nodes.get(key);
        const moveTargetKey = resolveExistingModelKey(next, targetRefRaw);
        if (moved && (resolvedParent === null || next.nodes.has(resolvedParent)) && resolvedParent !== key && resolvedParent !== moveTargetKey) {
          placeNodeAtSiblingIndex(key, resolvedParent, op.order !== undefined ? Number(op.order) : null);
          changedKeys.add(key);
        } else {
          throw createUnsupportedPatchInputError(`applyRawPatchToModel: ${name} op at ops[${opIndex}] could not move node ${String(targetRefRaw)} (missing node or parent)`, 'MISSING_NODE_REF', { index: opIndex, ref: targetRefRaw, key });
        }
      } else if (name === 'invalidate' || name === 'dirty') {
        explicitInvalidate = true;
        if (key !== undefined && key !== null && next.nodes.has(key)) {
          changedKeys.add(key);
          dirtyKeys.add(key);
        } else forceFull = true;
      } else if (name === 'setchildrenorder') {
        const ids = op.childKeys || op.childIds || op.children || [];
        const parentKeyForOrder = key !== undefined && key !== null && next.nodes.has(key)
          ? key
          : resolveExistingModelKey(next, op.parentKey);
        if (op.parentKey !== undefined && op.parentKey !== null && parentKeyForOrder !== null && (parentKeyForOrder === undefined || !next.nodes.has(parentKeyForOrder))) {
          throw createUnsupportedPatchInputError(`applyRawPatchToModel: setchildrenorder op at ops[${opIndex}] references missing parent node ${String(op.parentKey)} (parent node does not exist)`, 'MISSING_NODE_REF', { index: opIndex, ref: op.parentKey });
        }
        ids.forEach((ck, idx) => {
          const rk = resolveExistingModelKey(next, ck);
          if (rk === undefined || rk === null || !next.nodes.has(rk)) {
            throw createUnsupportedPatchInputError(`applyRawPatchToModel: setchildrenorder op at ops[${opIndex}] references missing child node ${String(ck)} (node does not exist)`, 'MISSING_NODE_REF', { index: opIndex, ref: ck });
          }
          next.nodes.get(rk).order = idx;
          next.nodes.get(rk).lk2Order = idx;
          next.nodes.get(rk).parentKey = parentKeyForOrder ?? null;
          changedKeys.add(rk);
        });
      } else if (name === 'setviewport') {
        next.viewport = normalizeViewportInput(op.viewport || op, next.viewport);
      } else if (name === 'upsertstyle' || name === 'upserttext' || name === 'upsertext') {
        forceFull = true;
      } else if (name === 'reset' || name === 'full') {
        forceFull = true;
      } else {
        throw createUnsupportedPatchInputError(`applyRawPatchToModel: unknown raw patch op '${String(firstDefined(op, ['op', 'type', 'kind']) || '')}' at ops[${opIndex}]`, 'UNKNOWN_PATCH_OP', { index: opIndex, op: firstDefined(op, ['op', 'type', 'kind']) });
      }
    }
    flushLk2Segment();
  }

  if (patch.changedSlots || patch.slots || patch.fields || patch.stylePatches) {
    const cs = patch.changedSlots || patch.slots || patch.fields || patch.stylePatches;
    for (const item of normalizeSlotItems(cs)) {
      if (item.style || item.props || item.text !== undefined) {
        const local = resolveTargetLocal(next, item, options);
        const k = modelKeyAtLocal(next, local);
        if (k === undefined || k === null || !next.nodes.has(k)) {
          throw createUnsupportedPatchInputError(`applyRawPatchToModel: slot change references missing local node index ${String(local)} (node does not exist)`, 'MISSING_NODE_REF', { ref: local });
        }
        if (item.style || item.props) {
          upsertNode({ key: k, style: item.style || item.props });
        }
      }
    }
  }

  const linked = finalizeModelLinks(next, null);
  linked._lk2Styles = lk2StylesMap;
  linked._lk2Texts = lk2TextsMap;
  if (next._initialLk2Styles) linked._initialLk2Styles = new Map(next._initialLk2Styles);
  if (next._initialLk2Texts) linked._initialLk2Texts = new Map(next._initialLk2Texts);
  const mergedDirty = new Set([...changedKeys, ...dirtyKeys]);
  return {
    model: linked,
    forceFull,
    changedKeys: Array.from(mergedDirty),
    dirtyKeys: Array.from(dirtyKeys),
    explicitInvalidate,
    removedKeys,
    nonLayoutOnly: nonLayoutStyleOnly.touched && nonLayoutStyleOnly.nonLayout,
    lk2Styles: lk2StylesMap,
    lk2Texts: lk2TextsMap,
  };
}

export function resolveExistingModelKey(model, ref) {
  if (ref === undefined || ref === null || ref === -1 || ref === ROOT_SENTINEL) return null;
  if (ref && typeof ref === 'object') {
    const localIdx = ref.nodeLocalIndex ?? ref.localNodeIndex ?? ref.targetLocalIndex;
    if (localIdx !== undefined && localIdx !== null) {
      const k = modelKeyAtLocal(model, Number(localIdx));
      return k === undefined ? undefined : k;
    }
    if (ref.kernelNodeId !== undefined && ref.kernelNodeId !== null) return resolveExistingModelKey(model, ref.kernelNodeId);
    if (ref.key !== undefined && ref.key !== null) return resolveExistingModelKey(model, ref.key);
    if (ref.nodeKey !== undefined && ref.nodeKey !== null) return resolveExistingModelKey(model, ref.nodeKey);
    if (ref.nodeId !== undefined && ref.nodeId !== null) return resolveExistingModelKey(model, ref.nodeId);
    if (ref.id !== undefined && ref.id !== null) return resolveExistingModelKey(model, ref.id);
    return undefined;
  }
  if (model.nodes.has(ref)) return ref;
  if (model.keyById.has(ref)) return model.keyById.get(ref);
  if (typeof ref === 'string' && /^\d+$/.test(ref) && model.keyById.has(Number(ref))) return model.keyById.get(Number(ref));
  return undefined;
}

function assertExplicitNodeCreation(model, raw, key) {
  const parentRef = extractParentRef(raw);
  const hasExplicitParent = parentRef !== undefined;
  if (hasExplicitParent && parentRef !== null && parentRef !== -1 && parentRef !== ROOT_SENTINEL) {
    const resolvedParent = resolveExistingModelKey(model, parentRef);
    if (resolvedParent === undefined) {
      throw createUnsupportedPatchInputError(`applyRawPatchToModel: patch.nodes upsert for node ${String(key)} references missing parent node ${String(parentRef)} (node does not exist)`, 'MISSING_NODE_REF', { key: key !== undefined && key !== null ? key : null, ref: parentRef });
    }
  }
  if (hasExplicitParent) return;
  if (raw.__isNewNode === true || raw.isNew === true || raw.__explicitCreate === true || raw.create === true) return;
  if (raw.order !== undefined || raw.lk2Order !== undefined) return;
  if (raw.tag !== undefined || raw.tagName !== undefined) return;
  if (Array.isArray(raw.children)) return;
  if (raw.intrinsic !== undefined || raw.colSpan !== undefined || raw.rowSpan !== undefined) return;
  const refForMessage = key !== undefined && key !== null ? key : extractNodeKey(raw, undefined);
  throw createUnsupportedPatchInputError(`applyRawPatchToModel: patch.nodes upsert references missing node ${String(refForMessage)} (node does not exist); a style/text-only patch to a nonexistent or deleted node is not an implicit create — use an explicit insert record with parentKey/order to create a node`, 'MISSING_NODE_REF', { key: refForMessage, ref: refForMessage });
}

export function resolveModelKey(model, ref) {
  if (ref === undefined || ref === null || ref === -1 || ref === ROOT_SENTINEL) return null;
  if (ref && typeof ref === 'object') {
    const localIdx = ref.nodeLocalIndex ?? ref.localNodeIndex ?? ref.targetLocalIndex;
    if (localIdx !== undefined && localIdx !== null) return modelKeyAtLocal(model, Number(localIdx));
    if (ref.kernelNodeId !== undefined && ref.kernelNodeId !== null) return resolveModelKey(model, ref.kernelNodeId);
    if (ref.key !== undefined && ref.key !== null) return resolveModelKey(model, ref.key);
    if (ref.nodeKey !== undefined && ref.nodeKey !== null) return resolveModelKey(model, ref.nodeKey);
    if (ref.nodeId !== undefined && ref.nodeId !== null) return resolveModelKey(model, ref.nodeId);
    if (ref.id !== undefined && ref.id !== null) return resolveModelKey(model, ref.id);
    return null;
  }
  if (model.nodes.has(ref)) return ref;
  if (model.keyById.has(ref)) return model.keyById.get(ref);
  if (typeof ref === 'string' && /^\d+$/.test(ref) && model.keyById.has(Number(ref))) return model.keyById.get(Number(ref));
  return ref;
}

function modelKeyAtLocal(model, localIndex) {
  if (!Number.isInteger(localIndex) || localIndex < 0) return undefined;
  const ordered = model.orderedKeys || model.order;
  return ordered[localIndex] !== undefined ? ordered[localIndex] : undefined;
}

function resolveTargetLocal(model, item, options = {}) {
  if (item.localNodeIndex !== undefined) return Number(item.localNodeIndex);
  if (item.nodeLocalIndex !== undefined) return Number(item.nodeLocalIndex);
  if (item.targetLocalIndex !== undefined) return Number(item.targetLocalIndex);
  if (item.index !== undefined && item.index !== null) return Number(item.index);
  if (item.kernelNodeId !== undefined && item.kernelNodeId !== null) {
    // kernelNodeId lives in the kernel-id namespace only: resolve strictly through
    // keyById (kernel id -> model key). Never fall back to a same-valued model key,
    // which would misjudge a missing kernel id as an existing node.
    const numericId = Number(item.kernelNodeId);
    let k;
    if (Number.isInteger(numericId)) k = model.keyById.get(numericId);
    if (k === undefined && typeof item.kernelNodeId === 'string' && /^\d+$/.test(item.kernelNodeId)) k = model.keyById.get(Number(item.kernelNodeId));
    const idx = k === undefined ? -1 : (model.orderedKeys || model.order).indexOf(k);
    if (idx >= 0) return idx;
    if (options.defaultLocalIndex === undefined) {
      throw createUnsupportedPatchInputError(`slot change references missing node ${String(item.kernelNodeId)} (node does not exist)`, 'MISSING_NODE_REF', { ref: item.kernelNodeId, key: 'kernelNodeId' });
    }
  } else if (item.key !== undefined && item.key !== null) {
    const rk = resolveExistingModelKey(model, item.key);
    const idx = (model.orderedKeys || model.order).indexOf(rk);
    if (idx >= 0) return idx;
    if (options.defaultLocalIndex === undefined) {
      throw createUnsupportedPatchInputError(`slot change references missing node ${String(item.key)} (node does not exist)`, 'MISSING_NODE_REF', { ref: item.key, key: 'key' });
    }
  } else if (item.nodeKey !== undefined && item.nodeKey !== null) {
    const rk = resolveExistingModelKey(model, item.nodeKey);
    const idx = (model.orderedKeys || model.order).indexOf(rk);
    if (idx >= 0) return idx;
    if (options.defaultLocalIndex === undefined) {
      throw createUnsupportedPatchInputError(`slot change references missing node ${String(item.nodeKey)} (node does not exist)`, 'MISSING_NODE_REF', { ref: item.nodeKey, key: 'nodeKey' });
    }
  } else if (item.nodeId !== undefined && item.nodeId !== null) {
    const rk = resolveExistingModelKey(model, item.nodeId);
    const idx = (model.orderedKeys || model.order).indexOf(rk);
    if (idx >= 0) return idx;
    if (options.defaultLocalIndex === undefined) {
      throw createUnsupportedPatchInputError(`slot change references missing node ${String(item.nodeId)} (node does not exist)`, 'MISSING_NODE_REF', { ref: item.nodeId, key: 'nodeId' });
    }
  } else if (item.id !== undefined && item.id !== null) {
    const rk = resolveExistingModelKey(model, item.id);
    const idx = (model.orderedKeys || model.order).indexOf(rk);
    if (idx >= 0) return idx;
    if (options.defaultLocalIndex === undefined) {
      throw createUnsupportedPatchInputError(`slot change references missing node ${String(item.id)} (node does not exist)`, 'MISSING_NODE_REF', { ref: item.id, key: 'id' });
    }
  }
  return options.defaultLocalIndex !== undefined ? options.defaultLocalIndex : 0;
}

export function normalizeSlotItems(changedSlots) {
  if (changedSlots == null) return [];
  if (typeof changedSlots === 'string' || typeof changedSlots === 'number') {
    return [{ name: String(changedSlots), hasExplicitValue: false }];
  }
  if (Array.isArray(changedSlots)) {
    const out = [];
    for (const item of changedSlots) {
      if (item == null) continue;
      if (typeof item === 'string') out.push({ name: item, hasExplicitValue: false });
      else if (Array.isArray(item) && item.length >= 2) out.push({ name: item[0], value: item[1], hasExplicitValue: true });
      else if (typeof item === 'object') {
        const hasValue = 'value' in item || 'newValue' in item;
        out.push({ ...item, name: item.name ?? item.slotName ?? item.prop ?? item.property ?? item.key, hasExplicitValue: hasValue, value: 'value' in item ? item.value : item.newValue });
      }
    }
    return out;
  }
  if (isPlainObject(changedSlots)) {
    if (Array.isArray(changedSlots.changedSlots) || Array.isArray(changedSlots.slots)) {
      return normalizeSlotItems(changedSlots.changedSlots || changedSlots.slots);
    }
    if (changedSlots.name || changedSlots.slotName || changedSlots.prop) {
      return normalizeSlotItems([changedSlots]);
    }
    const out = [];
    for (const [key, val] of Object.entries(changedSlots)) {
      if (isPlainObject(val) && ('value' in val || 'style' in val || 'props' in val || 'text' in val || 'nodeLocalIndex' in val || 'localNodeIndex' in val)) {
        out.push({ ...val, name: val.name || key, hasExplicitValue: 'value' in val });
      } else {
        out.push({ name: key, value: val, hasExplicitValue: true });
      }
    }
    return out;
  }
  return [];
}

export function isLk2OpsList(ops) {
  if (!Array.isArray(ops) || ops.length === 0) return false;
  return ops.every((op) => isLk2SingleOp(op));
}

export function isLk2SingleOp(op) {
  if (!isPlainObject(op)) return false;
  if (op.prop || op.property) return false;
  const rawOp = op.op !== undefined ? op.op : (op.opcode !== undefined ? op.opcode : undefined);
  if (typeof rawOp === 'number') return true;
  if (typeof rawOp !== 'string') return false;
  const name = rawOp.replace(/[_\-\s]/g, '').toLowerCase();
  if (name === 'upsertstyle') return op.styleId !== undefined && op.style !== undefined;
  if (name === 'upserttext' || name === 'upsertext') return (op.textId !== undefined || op.textRef !== undefined) && (op.bundle !== undefined || op.textBundle !== undefined);
  if (name === 'reset') return true;
  if (name === 'insertnode') {
    const rec = op.record || op.node || null;
    if (rec && rec.id !== undefined && rec.styleId !== undefined) return true;
    return op.id !== undefined && op.styleId !== undefined && op.key === undefined;
  }
  if (name === 'removesubtree') return (op.nodeId !== undefined || (op.id !== undefined && op.key === undefined)) && op.key === undefined;
  if (name === 'insert') return Boolean(op.record && op.record.id !== undefined && op.record.styleId !== undefined);
  if (name === 'setstyle') return op.styleId !== undefined;
  if (name === 'settext') return (op.textRef !== undefined || op.textId !== undefined) && op.text === undefined;
  if (name === 'remove') return op.nodeId !== undefined && op.key === undefined;
  if (name === 'movenode' || name === 'move') return op.parentId !== undefined && op.parentKey === undefined;
  if (name === 'setchildrenorder') return Array.isArray(op.childIds);
  if (name === 'setviewport') return op.op !== undefined || op.opcode !== undefined;
  if (name === 'invalidate' || name === 'dirty') return true;
  return false;
}

export function isStructuralOpEntry(op) {
  if (!isPlainObject(op)) return false;
  const raw = firstDefined(op, ['op', 'opcode', 'type']);
  const numCode = typeof raw === 'number'
    ? raw
    : (typeof raw === 'string' ? ({
      insertnode: LK2_OPCODES.INSERT_NODE,
      insert: LK2_OPCODES.INSERT_NODE,
      addnode: LK2_OPCODES.INSERT_NODE,
      removesubtree: LK2_OPCODES.REMOVE_SUBTREE,
      removenode: LK2_OPCODES.REMOVE_SUBTREE,
      remove: LK2_OPCODES.REMOVE_SUBTREE,
      movenode: LK2_OPCODES.MOVE_NODE,
      move: LK2_OPCODES.MOVE_NODE,
      setchildrenorder: LK2_OPCODES.SET_CHILDREN_ORDER,
      replacechildren: LK2_OPCODES.SET_CHILDREN_ORDER,
      reset: LK2_OPCODES.RESET,
    }[raw.replace(/[_\-\s]/g, '').toLowerCase()] || 0) : 0);
  return numCode === LK2_OPCODES.INSERT_NODE
    || numCode === LK2_OPCODES.REMOVE_SUBTREE
    || numCode === LK2_OPCODES.MOVE_NODE
    || numCode === LK2_OPCODES.SET_CHILDREN_ORDER
    || numCode === LK2_OPCODES.RESET;
}

export function isStructuralInput(input, options = {}) {
  if (options.forceLayout === true) {
    // even forceLayout shouldn't bypass node count changes on M28, handled by diff shape check too
  }
  if (Array.isArray(input)) return input.some((op) => isStructuralOpEntry(op));
  if (!isPlainObject(input)) return false;
  if (input.remove !== undefined || input.removeKeys !== undefined || input.insert !== undefined || input.append !== undefined) return true;
  if (Array.isArray(input.nodes) && input.nodes.some((n) => n && n.__isNewNode !== true && n.key === undefined && n.id !== undefined && n.styleId !== undefined)) return true;
  if (Array.isArray(input.ops) && input.ops.some((op) => isStructuralOpEntry(op))) return true;
  if (input.changedSlots !== undefined || input.slots !== undefined) {
    const items = Array.isArray(input.changedSlots || input.slots) ? (input.changedSlots || input.slots) : [input.changedSlots || input.slots];
    return items.some((it) => it && typeof it === 'object' && (it.kind === 'structure' || it.structural === true || isStructuralOpEntry(it)));
  }
  return false;
}

function nextModelKeyFromId(model, id) {
  if (model.keyById.has(id)) return model.keyById.get(id);
  if (model.nodes.has(id)) return id;
  return id;
}

function applyRawPatchToModelWithoutOps(prevModel, patch, options) {
  const next = cloneModel(prevModel);
  const rootPx = options.rootPx || 16;
  const removedKeys = [];
  const changedKeys = [];
  const removeRefs = (patch && (patch.remove || patch.removeKeys)) || [];
  const removedSet = new Set();
  for (const ref of removeRefs) {
    const key = resolveExistingModelKey(next, ref);
    if (key === undefined || key === null || !next.nodes.has(key)) {
      throw createUnsupportedPatchInputError(`applyRawPatchToModelWithoutOps: remove references missing node ${String(ref)} (node does not exist)`, 'MISSING_NODE_REF', { ref, key: key !== undefined && key !== null ? key : null });
    }
    const stack = [key];
    while (stack.length) {
      const cur = stack.pop();
      if (removedSet.has(cur)) continue;
      removedSet.add(cur);
      for (const [k, n] of next.nodes) if (n.parentKey === cur) stack.push(k);
    }
  }
  for (const k of removedSet) {
    if (next.nodes.has(k)) { removedKeys.push(k); next.nodes.delete(k); }
    const idx = next.order.indexOf(k);
    if (idx >= 0) next.order.splice(idx, 1);
  }
  for (const raw of patch.nodes || []) {
    const resolvedKey = resolveExistingModelKey(next, raw);
    if (resolvedKey === undefined || resolvedKey === null) {
      const refForMessage = raw.key !== undefined ? raw.key : raw.nodeId;
      throw createUnsupportedPatchInputError(`applyRawPatchToModelWithoutOps: patch.nodes upsert references missing node ${String(refForMessage)} (node does not exist)`, 'MISSING_NODE_REF', { ref: refForMessage, key: null });
    }
    const key = resolvedKey;
    const node = next.nodes.get(key);
    if (!node) {
      throw createUnsupportedPatchInputError(`applyRawPatchToModelWithoutOps: patch.nodes upsert references missing node ${String(key)} (node does not exist)`, 'MISSING_NODE_REF', { ref: key, key });
    }
    if (raw.style) node.style = mergeOwnKernelStyle(node.style || {}, raw.style, { rootPx });
    if (raw.text !== undefined) { node.text = String(raw.text); delete node.textBundle; delete node.advances; node.textBundle = buildTextBundle({ text: node.text, style: node.style }, { fontMetricsProvider: options.fontMetricsProvider || null, metricsRev: options.metricsRev || 0, rootPx }); }
    changedKeys.push(key);
  }
  return { model: finalizeModelLinks(next, null), removedKeys, changedKeys };
}

function seedLk2Tables(prevModel, options) {
  const styles = new Map();
  mergeEntriesIntoMap(styles, prevModel._initialLk2Styles);
  mergeEntriesIntoMap(styles, prevModel._lk2Styles);
  mergeEntriesIntoMap(styles, options.stylesMap);
  const texts = new Map();
  mergeEntriesIntoMap(texts, prevModel._initialLk2Texts);
  mergeEntriesIntoMap(texts, prevModel._lk2Texts);
  mergeEntriesIntoMap(texts, options.textsMap);
  // M48/LK2 convention: textRef 1 is the empty-text sentinel seeded by every Full
  // (buildLk2FullForOracle interns it first). A plain-descriptor mount never seeded
  // the table, so restore the sentinel here; a genuinely missing id still throws.
  if (!texts.has(1)) texts.set(1, normalizeEmptyBundle());
  return { styles, texts };
}

function tableEntryStyle(st, rootPx) {
  return mergeOwnKernelStyle({}, st || {}, { rootPx });
}

export function applyLk2OpsToModel(prevModel, rawOps, options = {}) {
  const next = cloneModel(prevModel);
  const rootPx = options.rootPx !== undefined ? options.rootPx : (next.rootPx || 16);
  const metricsRev = options.metricsRev !== undefined ? options.metricsRev : (next.metricsRev || 0);
  const ops = normalizeDeltaOps((Array.isArray(rawOps) ? rawOps : []).map((raw) => {
    if (isPlainObject(raw) && typeof raw.op === 'string' && raw.op.toLowerCase() === 'invalidate' && raw.kind === undefined) {
      return { ...raw, kind: 0 };
    }
    return raw;
  }));

  const { styles, texts } = seedLk2Tables(prevModel, options);
  const lk2ModeBefore = Boolean(prevModel._lk2Mode);
  next._lk2Mode = true;

  // Normalize incoming ops so non-LK2 {key, style}/{op:'invalidate', key} can also flow cleanly if passed:
  const keyFromLk2Id = (id) => {
    const num = Number(id);
    if (next.keyById.has(num)) return next.keyById.get(num);
    if (next.nodes.has(num)) return num;
    return num;
  };
  const requireExistingNodeForLk2Op = (opName, nodeId) => {
    const key = keyFromLk2Id(nodeId);
    if (!next.nodes.has(key)) {
      throw createUnsupportedPatchInputError(`${opName} node ${String(nodeId)} does not exist`, 'MISSING_NODE_REF', { ref: nodeId, key: null });
    }
    return key;
  };
  const requireExistingParentForLk2Op = (opName, parentId) => {
    if (parentId === null || parentId === undefined || parentId === ROOT_SENTINEL) return null;
    const parentKey = keyFromLk2Id(parentId);
    if (!next.nodes.has(parentKey)) {
      throw createUnsupportedPatchInputError(`${opName} new parent ${String(parentId)} does not exist`, 'MISSING_NODE_REF', { ref: parentId, key: null });
    }
    return parentKey;
  };

  const changedKeys = new Set();
  const dirtyKeys = [];
  const removedKeys = [];
  let forceFull = false;
  let resetPerformed = false;
  let explicitInvalidate = false;
  let nonLayoutOnly = true;
  let touchedLayout = false;
  let directViewport = null;

  // Parents affected by structural changes: canonicalize their sibling groups' lk2Order once per batch end
  // via finalizeModelLinks, and compute a clean diff via buildAuditDeltaPatch so model and kernel stay identical.
  for (const op of ops) {
    switch (op.op) {
      case LK2_OPCODES.RESET: {
        next.nodes.clear();
        next.order = [];
        next.rootKeys = [];
        next.idByKey.clear();
        next.keyById.clear();
        next.nextNodeId = 1;
        next.nextSeq = 1;
        styles.clear();
        texts.clear();
        resetPerformed = true;
        touchedLayout = true;
        nonLayoutOnly = false;
        break;
      }
      case LK2_OPCODES.SET_VIEWPORT: {
        next.viewport = normalizeViewportInput(op.viewport, next.viewport);
        directViewport = next.viewport;
        touchedLayout = true;
        nonLayoutOnly = false;
        break;
      }
      case LK2_OPCODES.UPSERT_STYLE: {
        styles.set(op.styleId, op.style || {});
        break;
      }
      case LK2_OPCODES.UPSERT_TEXT: {
        texts.set(op.textId, op.bundle);
        break;
      }
      case LK2_OPCODES.INSERT_NODE: {
        const rec = op.record;
        const key = next.keyById.get(rec.id) !== undefined && next.nodes.has(next.keyById.get(rec.id))
          ? next.keyById.get(rec.id)
          : rec.id;
        const parentKey = requireExistingParentForLk2Op('InsertNode', rec.parentId);
        if (!styles.has(rec.styleId)) {
          throw createUnsupportedPatchInputError(`InsertNode node ${String(rec.id)} references missing style ${String(rec.styleId)} (style does not exist)`, 'MISSING_STYLE_REF', { ref: rec.styleId, key: key !== undefined && key !== null ? key : null });
        }
        if (!texts.has(rec.textRef) && rec.textRef !== 1) {
          throw createUnsupportedPatchInputError(`InsertNode node ${String(rec.id)} references missing text ${String(rec.textRef)} (text does not exist)`, 'MISSING_TEXT_REF', { ref: rec.textRef, key: key !== undefined && key !== null ? key : null });
        }
        if (rec.firstLine && !styles.has(rec.firstLine.styleId)) {
          throw createUnsupportedPatchInputError(`InsertNode node ${String(rec.id)} firstLine references missing style ${String(rec.firstLine.styleId)} (style does not exist)`, 'MISSING_STYLE_REF', { ref: rec.firstLine.styleId, key: key !== undefined && key !== null ? key : null });
        }
        const styleObj = tableEntryStyle(styles.get(rec.styleId) || {}, rootPx);
        const entry = {
          key,
          parentKey,
          order: rec.order,
          lk2Order: rec.order,
          seq: next.nextSeq++,
          tag: rec.tag || 'div',
          style: styleObj,
          lk2StyleId: rec.styleId,
          lk2TextRef: rec.textRef,
          colSpan: rec.colSpan,
          rowSpan: rec.rowSpan,
        };
        if (texts.has(rec.textRef)) {
          entry.textBundle = texts.get(rec.textRef);
          entry.hasTextPayload = true;
        } else if (rec.textRef === 1) {
          entry.textBundle = normalizeEmptyBundle();
        }
        if (rec.intrinsic) entry.intrinsic = Array.from(rec.intrinsic);
        if (rec.transformContainingBlock) entry.transformContainingBlock = true;
        if (rec.firstLine) entry.firstLine = { style: tableEntryStyle(styles.get(rec.firstLine.styleId) || {}, rootPx), fontMetrics: rec.firstLine.fontMetrics || null };
        // Never reuse a dead node's key identity if different id exists:
        next.nodes.set(key, entry);
        next.order.push(key);
        next.idByKey.set(key, rec.id);
        next.keyById.set(rec.id, key);
        next.nextNodeId = Math.max(next.nextNodeId, rec.id + 1);
        changedKeys.add(key);
        touchedLayout = true;
        nonLayoutOnly = false;
        break;
      }
      case LK2_OPCODES.REMOVE_SUBTREE: {
        const key = requireExistingNodeForLk2Op('RemoveSubtree', op.nodeId);
        const toRemove = new Set([key]);
        let grew = true;
        while (grew) {
          grew = false;
          for (const [k, n] of next.nodes) {
            if (!toRemove.has(k) && n.parentKey !== null && toRemove.has(n.parentKey)) {
              toRemove.add(k);
              grew = true;
            }
          }
        }
        for (const k of toRemove) {
          if (next.nodes.has(k)) {
            removedKeys.push(k);
            next.nodes.delete(k);
            next.idByKey.delete(k); // remove bijection entry so keyById never holds ghost IDs
            // Note: next.keyById entry also removed below so id -> key lookup never points to a removed node
          }
        }
        // Clean keyById for removed IDs:
        for (const k of toRemove) {
          for (const [id, mappedKey] of next.keyById) {
            if (mappedKey === k && !next.nodes.has(k)) next.keyById.delete(id);
          }
        }
        for (const k of removedKeys) {
          const idx = next.order.indexOf(k);
          if (idx >= 0) next.order.splice(idx, 1);
        }
        // Survivors keep their lk2Order (LK2 RemoveSubtree preserves raw order values)
        touchedLayout = true;
        nonLayoutOnly = false;
        break;
      }
      case LK2_OPCODES.MOVE_NODE: {
        const key = requireExistingNodeForLk2Op('MoveNode', op.nodeId);
        const node = next.nodes.get(key);
        const newParentKey = requireExistingParentForLk2Op('MoveNode', op.parentId);
        if (newParentKey === key || isAncestorInModel(next, key, newParentKey)) {
          forceFull = true;
        } else {
          node.parentKey = newParentKey;
          node.lk2Order = op.order;
          node.order = op.order;
          changedKeys.add(key);
          touchedLayout = true;
          nonLayoutOnly = false;
        }
        break;
      }
      case LK2_OPCODES.SET_CHILDREN_ORDER: {
        const pk = requireExistingParentForLk2Op('SetChildrenOrder', op.parentId);
        op.childIds.forEach((cid, idx) => {
          const ck = requireExistingNodeForLk2Op('SetChildrenOrder', cid);
          const child = next.nodes.get(ck);
          child.lk2Order = idx;
          child.order = idx;
          child.parentKey = pk;
          changedKeys.add(ck);
        });
        touchedLayout = true;
        nonLayoutOnly = false;
        break;
      }
      case LK2_OPCODES.SET_STYLE: {
        // LK2 SET_STYLE (0x05) = full style record replacement.
        const key = requireExistingNodeForLk2Op('SetStyle', op.nodeId);
        const node = next.nodes.get(key);
        const st = styles.get(op.styleId);
        if (!styles.has(op.styleId)) {
          throw createUnsupportedPatchInputError(`SetStyle node ${String(op.nodeId)} references missing style ${String(op.styleId)} (style does not exist)`, 'MISSING_STYLE_REF', { ref: op.styleId, key });
        }
        {
          const nextStyle = tableEntryStyle(st, rootPx);
          node.style = nextStyle;
          node.lk2StyleId = op.styleId;
          changedKeys.add(key);
          if (JSON.stringify(node.style) !== JSON.stringify(nextStyle) || true) {
            touchedLayout = true;
            nonLayoutOnly = false;
          }
        }
        break;
      }
      case LK2_OPCODES.SET_TEXT: {
        const key = requireExistingNodeForLk2Op('SetText', op.nodeId);
        const node = next.nodes.get(key);
        const bundle = texts.get(op.textRef);
        if (!texts.has(op.textRef) && op.textRef !== 1) {
          throw createUnsupportedPatchInputError(`SetText node ${String(op.nodeId)} references missing text ${String(op.textRef)} (text does not exist)`, 'MISSING_TEXT_REF', { ref: op.textRef, key });
        }
        {
          node.textBundle = bundle || normalizeEmptyBundle();
          node.lk2TextRef = op.textRef;
          node.hasTextPayload = true;
          delete node.text;
          changedKeys.add(key);
          touchedLayout = true;
          nonLayoutOnly = false;
        }
        break;
      }
      case LK2_OPCODES.INVALIDATE: {
        explicitInvalidate = true;
        const targetKeys = [];
        if (op.key !== undefined && op.key !== null) {
          const key = resolveModelKey(next, op.key);
          if (next.nodes.has(key)) targetKeys.push(key);
        } else if (op.nodeId !== null && op.nodeId !== undefined) {
          const key = keyFromLk2Id(op.nodeId);
          if (next.nodes.has(key)) targetKeys.push(key);
          else forceFull = true;
        } else {
          for (const k of next.nodes.keys()) targetKeys.push(k);
        }
        for (const k of targetKeys) {
          changedKeys.add(k);
          dirtyKeys.push(k);
        }
        touchedLayout = true;
        nonLayoutOnly = false;
        break;
      }
      default:
        break;
    }
  }

  // finalizeModelLinks assigns unique sibling order 0..n-1 sorted by (lk2Order, lk2 nodeId).
  // Root order is also compacted 0..n-1, matching kernel/session.mjs's committed root order.
  const linked = finalizeModelLinks(next, null);
  linked._lk2Styles = styles;
  linked._lk2Texts = texts;
  linked._initialLk2Styles = prevModel._initialLk2Styles ? new Map(prevModel._initialLk2Styles) : new Map(styles);
  linked._initialLk2Texts = prevModel._initialLk2Texts ? new Map(prevModel._initialLk2Texts) : new Map(texts);
  linked._lk2Mode = true;
  void lk2ModeBefore;

  return {
    model: linked,
    changedKeys: Array.from(changedKeys),
    dirtyKeys: Array.from(new Set(dirtyKeys)),
    explicitInvalidate,
    removedKeys,
    forceFull: forceFull || resetPerformed,
    nonLayoutOnly: nonLayoutOnly && !touchedLayout,
    lk2Styles: styles,
    lk2Texts: texts,
    kernelPatch: null,
    hadExplicitOps: ops.length > 0,
  };
}

function isAncestorInModel(model, ancestorKey, maybeDescendantKey) {
  if (maybeDescendantKey === null || maybeDescendantKey === undefined) return false;
  let cursor = maybeDescendantKey;
  let guard = 0;
  while (cursor !== null && cursor !== undefined && guard < model.nodes.size + 2) {
    if (cursor === ancestorKey) return true;
    const n = model.nodes.get(cursor);
    cursor = n ? n.parentKey : null;
    guard += 1;
  }
  return false;
}

export function applySlotChangesToModel(prevModel, changedSlots, options = {}) {
  const next = cloneModel(prevModel);
  const rootPx = options.rootPx !== undefined ? options.rootPx : (next.rootPx || 16);
  const fontMetricsProvider = options.fontMetricsProvider || null;
  const metricsRev = options.metricsRev !== undefined ? options.metricsRev : (next.metricsRev || 0);
  const slotDefs = options.slotDefs || options.slots || [];
  const slotByName = new Map(slotDefs.map((s) => [s.name, s]));

  const items = normalizeSlotItems(changedSlots);
  const stylePatches = new Map();
  const textPatches = new Map();
  const changedKeys = new Set();
  let needsFull = false;
  let forceFullReason = null;
  let nonLayoutOnly = true;
  let sawAnyItem = false;
  const consumedIndices = [];

  const patchOrigins = new Map();
  let currentItemIndex = -1;
  const notePatchOrigin = (local) => {
    if (!patchOrigins.has(local)) patchOrigins.set(local, currentItemIndex);
  };
  const setTextPatch = (local, txt) => {
    textPatches.set(local, txt);
    notePatchOrigin(local);
  };
  const mergeStyleAt = (local, patchObj) => {
    if (!patchObj || typeof patchObj !== 'object') return;
    const prevRaw = stylePatches.get(local) || {};
    const expanded = expandStyleShorthands(patchObj, rootPx);
    const mergedRaw = { ...prevRaw };
    for (const [k, v] of Object.entries(expanded)) mergedRaw[k] = v;
    stylePatches.set(local, mergedRaw);
    notePatchOrigin(local);
    const mk = modelKeyAtLocal(next, local);
    if (mk !== undefined && mk !== null) changedKeys.add(mk);
  };

  for (let itemIndex = 0; itemIndex < items.length; itemIndex += 1) {
    currentItemIndex = itemIndex;
    const item = items[itemIndex];
    if (!item) continue;
    sawAnyItem = true;
    if (item.needsFull || item.forceFull || item.kind === 'structure' || item.kind === 'tag' || item.kind === 'intrinsic') {
      needsFull = true;
      forceFullReason = item.reason || 'non-delta-field-changed';
    }
    if (Array.isArray(item.ops) && item.ops.length > 0) {
      needsFull = true;
      forceFullReason = forceFullReason || 'explicit-lk2-ops-in-slot-change';
      consumedIndices.push(itemIndex);
      continue;
    }

    const slotName = item.name || item.slotName;
    const slot = item.slot && isPlainObject(item.slot) ? item.slot : (slotName ? slotByName.get(slotName) : null);

    if (slot) {
      consumedIndices.push(itemIndex);
      const type = String(slot.type || (slot.kind === 1 ? 'text' : 'style')).toLowerCase();
      const fallbackLocal = slot.ownerNodeLocalIndex !== undefined ? slot.ownerNodeLocalIndex : (slot.targetLocalIndex !== undefined ? slot.targetLocalIndex : 0);
      const targets = Array.isArray(slot.targetLocalIndices) ? slot.targetLocalIndices
        : [slot.targetLocalIndex ?? slot.localNodeIndex ?? slot.nodeLocalIndex ?? fallbackLocal];
      let value = item.hasExplicitValue ? item.value : undefined;
      if (!item.hasExplicitValue) {
        value = readSlotValue(slot, options.instance || options.handle || null, options.slotValues, slot.value !== undefined ? slot.value : slot.defaultValue);
      }

      if (type === 'text' || slot.kind === 1) {
        const txt = value !== null && typeof value === 'object' && 'text' in value ? String(value.text ?? '') : String(value ?? '');
        for (const local of targets) {
          setTextPatch(Number(local), txt);
          changedKeys.add(modelKeyAtLocal(next, Number(local)));
        }
        nonLayoutOnly = false;
        continue;
      }
      if (type === 'visibility' || slot.kind === 5) {
        const hidden = value === false || value === 0 || value === '0' || value === 'none';
        const disp = hidden ? 'none' : (slot.visibleDisplay || 'block');
        for (const local of targets) mergeStyleAt(Number(local), { display: disp });
        nonLayoutOnly = false;
        continue;
      }
      if (type === 'state' || slot.kind === 4) {
        const stPatch = (slot.stateStyles && slot.stateStyles[value]) || {};
        for (const local of targets) mergeStyleAt(Number(local), stPatch);
        nonLayoutOnly = false;
        continue;
      }
      const hintProp = slot.prop || slot.cssProp || slot.property || slot.styleProp || slot.cssProperty
        || ((type === 'field' && slotName && isLayoutStyleProp(slotName)) ? slotName : undefined);
      const patchObj = stylePatchFromValue(value, hintProp);
      for (const local of targets) mergeStyleAt(Number(local), patchObj);
      continue;
    }

    const explicitLocal = item.nodeLocalIndex ?? item.localNodeIndex ?? item.targetLocalIndex;
    if (item.style || item.styles || item.props || (item.value && isPlainObject(item.value) && !item.prop && !slotName)) {
      const local = explicitLocal !== undefined ? Number(explicitLocal) : resolveTargetLocal(next, item, options);
      mergeStyleAt(local, item.style || item.styles || item.props || item.value);
      consumedIndices.push(itemIndex);
      continue;
    }
    if (item.text !== undefined && (!slotName || slotName === 'text' || slotName === 'label')) {
      const local = explicitLocal !== undefined ? Number(explicitLocal) : resolveTargetLocal(next, item, options);
      setTextPatch(local, String(item.text));
      changedKeys.add(modelKeyAtLocal(next, local));
      nonLayoutOnly = false;
      consumedIndices.push(itemIndex);
      continue;
    }

    const propName = item.prop || item.property || slotName;
    if (propName && (isLayoutStyleProp(propName) || isPaintOnlyStyleProp(propName) || normalizeCssPropName(propName) === 'opacity')) {
      const local = explicitLocal !== undefined ? Number(explicitLocal) : resolveTargetLocal(next, item, options);
      const value = item.hasExplicitValue ? item.value : readSlotValue(item, options.instance || options.handle || null, options.slotValues, undefined);
      mergeStyleAt(local, { [propName]: value });
      if (isLayoutStyleProp(propName)) nonLayoutOnly = false;
      consumedIndices.push(itemIndex);
      continue;
    }
    if (propName === 'text' || propName === '#text') {
      const local = explicitLocal !== undefined ? Number(explicitLocal) : resolveTargetLocal(next, item, options);
      setTextPatch(local, String(item.value ?? ''));
      nonLayoutOnly = false;
      consumedIndices.push(itemIndex);
      continue;
    }
  }

  const requireSlotNode = (kindName, local) => {
    const k = modelKeyAtLocal(next, local);
    if (k === undefined || k === null || !next.nodes.has(k)) {
      throw createUnsupportedPatchInputError(`applySlotChangesToModel: ${kindName} patch at changedSlots[${String(patchOrigins.get(local))}] references missing local node index ${String(local)} (node does not exist)`, 'MISSING_NODE_REF', { ref: local, index: patchOrigins.get(local) });
    }
    return k;
  };

  for (const [local, style] of stylePatches) {
    const k = requireSlotNode('style', local);
    next.nodes.get(k).style = mergeOwnKernelStyle(next.nodes.get(k).style || {}, style, { rootPx });
    changedKeys.add(k);
    if (!isOnlyNonLayout(style)) nonLayoutOnly = false;
  }

  for (const [local, txt] of textPatches) {
    const k = requireSlotNode('text', local);
    const n = next.nodes.get(k);
    n.text = txt;
    delete n.textBundle;
    delete n.inline;
    n.hasTextPayload = true;
    n.metricsRev = metricsRev;
    changedKeys.add(k);
  }

  void fontMetricsProvider;
  const linked = finalizeModelLinks(next, null);
  const touchedKeys = Array.from(changedKeys).filter((k) => k !== undefined && k !== null);
  return {
    model: linked,
    needsFull,
    reason: forceFullReason,
    changedKeys: touchedKeys,
    ops: [],
    nonLayoutOnly: sawAnyItem && nonLayoutOnly,
    consumedIndices,
  };
}

function isOnlyNonLayout(styleObj) {
  const keys = Object.keys(styleObj || {});
  return keys.length > 0 && keys.every((k) => !isLayoutStyleProp(k));
}

function stylePatchFromValue(value, hintProp) {
  if (value === undefined) return {};
  if (value === null) return hintProp ? { [hintProp]: null } : {};
  if (isPlainObject(value)) {
    if (isPlainObject(value.style)) return value.style;
    if (isPlainObject(value.props)) return value.props;
    if (isPlainObject(value.computed)) return value.computed;
    if (isPlainObject(value.fields)) return value.fields;
    if (value.prop || value.property || value.key) return { [value.prop || value.property || value.key]: value.value };
    return value;
  }
  return hintProp ? { [hintProp]: value } : {};
}

function readSlotValue(slot, instance, slotValues, fallback) {
  if (slotValues && Object.prototype.hasOwnProperty.call(slotValues, slot.name)) return slotValues[slot.name];
  if (instance && instance.slotValues && Object.prototype.hasOwnProperty.call(instance.slotValues, slot.name)) return instance.slotValues[slot.name];
  const fieldName = slot.fieldName || slot.field;
  if (instance && fieldName && instance.fields && fieldName in instance.fields) return instance.fields[fieldName];
  if (instance && fieldName && instance.computed && fieldName in instance.computed) return instance.computed[fieldName];
  if (instance && slot.name && instance.computed && slot.name in instance.computed) return instance.computed[slot.name];
  return fallback;
}

function normalizeExplicitBundleForNode(node, model, options = {}) {
  const rootPx = options.rootPx !== undefined ? options.rootPx : (model.rootPx || 16);
  const metricsRev = options.metricsRev !== undefined ? options.metricsRev : (node.metricsRev !== undefined ? node.metricsRev : (model.metricsRev || 0));
  if (node.textBundle !== undefined && node.textBundle !== null) {
    return { textBundle: remapInlineNodeIds(node.textBundle, model) };
  }
  if (node.text !== undefined && node.text !== null && node.advances === undefined) {
    const bundle = buildTextBundle(
      {
        text: String(node.text),
        style: node.style || {},
        ...(node.inline !== undefined && node.inline !== null ? { inline: node.inline } : {}),
        ...(node.fontMetrics ? { fontMetrics: node.fontMetrics } : {}),
        ...(node.textMetrics ? { textMetrics: node.textMetrics } : {}),
      },
      { fontMetricsProvider: options.fontMetricsProvider || null, metricsRev, rootPx },
    );
    return { textBundle: remapInlineNodeIds(bundle, model) };
  }
  if (node.text !== undefined) {
    const out = { text: String(node.text) };
    if (node.advances !== undefined) out.advances = node.advances;
    if (node.textMetrics !== undefined) out.textMetrics = node.textMetrics;
    if (node.fontMetrics !== undefined) out.fontMetrics = node.fontMetrics;
    out.metricsRev = metricsRev;
    return out;
  }
  if (node.inline !== undefined && node.inline !== null) {
    const inline = remapInlineList(node.inline, model);
    return {
      inline,
      text: node.text !== undefined ? String(node.text) : '',
      ...(node.fontMetrics ? { fontMetrics: node.fontMetrics } : {}),
      ...(node.textMetrics ? { textMetrics: node.textMetrics } : {}),
      ...(node.metricsRev !== undefined ? { metricsRev: node.metricsRev } : {}),
    };
  }
  if (node.fontMetrics) {
    return { fontMetrics: node.fontMetrics, text: '' };
  }
  return null;
}

function remapInlineList(inline, model) {
  return inline.map((e) => {
    if (!e || typeof e !== 'object') return e;
    if (e.kind === 'element' || e.kind === 1 || e.type === 'element') {
      const ref = e.nodeId !== undefined ? e.nodeId : (e.nodeKey !== undefined ? e.nodeKey : e.key);
      return { kind: 'element', nodeId: resolveInlineNodeId(ref, model) };
    }
    return e;
  });
}

function remapInlineNodeIds(bundle, model) {
  if (!bundle || !Array.isArray(bundle.inline) || bundle.inline.length === 0) return bundle;
  return { ...bundle, inline: remapInlineList(bundle.inline, model) };
}

function resolveInlineNodeId(ref, model) {
  const key = resolveModelKey(model, ref);
  return model.idByKey.get(key) || (typeof ref === 'number' ? ref : 1);
}

export function serializeModelToDescriptor(model, options = {}) {
  const ordered = model.orderedKeys || model.order;
  const nodes = [];
  const roots = [];
  for (const key of ordered) {
    const n = model.nodes.get(key);
    if (!n) continue;
    const parentKey = n.parentKey !== null && n.parentKey !== undefined && n.parentKey !== key && model.nodes.has(n.parentKey) ? n.parentKey : null;
    if (parentKey === null) roots.push(key);
    const rec = {
      key: n.key,
      parentKey,
      order: n.order,
      lk2Order: n.lk2Order !== undefined ? n.lk2Order : n.order,
      modelId: model.idByKey.get(key),
      tag: n.tag || 'div',
      style: { ...(n.style || {}) },
    };
    const textFields = normalizeExplicitBundleForNode(n, model, options);
    if (textFields) Object.assign(rec, textFields);
    if (n.intrinsic) rec.intrinsic = Array.from(n.intrinsic);
    if (n.colSpan !== undefined) rec.colSpan = n.colSpan;
    if (n.rowSpan !== undefined) rec.rowSpan = n.rowSpan;
    if (n.firstLine) {
      rec.firstLine = { style: { ...(n.firstLine.style || {}) } };
      if (n.firstLine.fontMetrics) rec.firstLine.fontMetrics = n.firstLine.fontMetrics;
    }
    if (n.transformContainingBlock) rec.transformContainingBlock = true;
    nodes.push(rec);
  }
  const out = {
    viewport: normalizeViewportInput(options.viewport || model.viewport),
    nodes,
    roots,
  };
  if (options.includeSnapshotMeta !== false) {
    out.__ownModelSnapshot = true;
    out.lk2Mode = Boolean(model._lk2Mode);
    out.orderedKeys = ordered.slice();
    out.rootKeys = (model.rootKeys || []).slice();
    out.nextNodeId = model.nextNodeId;
    out.nextSeq = model.nextSeq || (ordered.length + 1);
    out.idByKey = Array.from(model.idByKey.entries());
    out.keyById = Array.from(model.keyById.entries());
    if (model._lk2Styles instanceof Map) {
      out.lk2StylesTable = Array.from(model._lk2Styles.entries()).map(([id, style]) => ({ id, style }));
    }
    if (model._lk2Texts instanceof Map) {
      out.lk2TextsTable = Array.from(model._lk2Texts.entries()).map(([id, bundle]) => ({ id, bundle }));
    }
  }
  return out;
}

export function buildAuditDeltaPatch(prevModel, nextModel, changedKeys = null, removedKeys = null, options = {}) {
  const explicitChanged = changedKeys ? new Set(changedKeys) : null;
  const nodes = [];
  const ordered = nextModel.orderedKeys || nextModel.order;

  // Nodes whose ancestor chain in prevModel intersects a removed subtree were still deleted by the
  // kernel's cascading removeRef() even if they moved out in nextModel; emit their full records too.
  const hasRemovedPrevAncestor = (key) => {
    let cursor = prevModel.nodes.get(key) ? prevModel.nodes.get(key).parentKey : null;
    let guard = 0;
    while (cursor !== null && cursor !== undefined && guard < prevModel.nodes.size + 2) {
      if (!nextModel.nodes.has(cursor)) return true;
      const pn = prevModel.nodes.get(cursor);
      cursor = pn ? pn.parentKey : null;
      guard += 1;
    }
    return false;
  };

  const resolveNextRef = (ref) => {
    if (ref === undefined || ref === null) return null;
    if (nextModel.nodes.has(ref)) return ref;
    return nextModel.keyById.get(Number(ref)) !== undefined ? nextModel.keyById.get(Number(ref)) : ref;
  };

  for (let i = 0; i < ordered.length; i += 1) {
    const key = ordered[i];
    const nextNode = nextModel.nodes.get(key);
    if (!nextNode) continue;
    const prevNode = prevModel.nodes.get(key);
    // Never filter by changedKeys when structural/order changes could affect siblings:
    // diff whole model so sibling order numbers are always consistent with committedModel.

    const item = { key };
    const nextParent = nextNode.parentKey !== null && nextNode.parentKey !== undefined && nextModel.nodes.has(nextNode.parentKey) && nextNode.parentKey !== key
      ? nextNode.parentKey
      : null;
    const needsFullRecord = !prevNode || hasRemovedPrevAncestor(key);
    if (needsFullRecord) {
      item.parentKey = nextParent;
      item.order = Number(nextNode.order || 0);
      item.tag = nextNode.tag || 'div';
      item.style = { ...(nextNode.style || {}) };
      const tf = normalizeExplicitBundleForNode(nextNode, nextModel, options);
      if (tf) Object.assign(item, tf);
      if (nextNode.intrinsic) item.intrinsic = Array.from(nextNode.intrinsic);
      if (nextNode.colSpan !== undefined) item.colSpan = nextNode.colSpan;
      if (nextNode.rowSpan !== undefined) item.rowSpan = nextNode.rowSpan;
      if (nextNode.firstLine) item.firstLine = nextNode.firstLine;
      if (nextNode.transformContainingBlock) item.transformContainingBlock = true;
      nodes.push(item);
      continue;
    }

    void explicitChanged;
    let touched = false;
    const prevParent = prevNode.parentKey !== null && prevNode.parentKey !== undefined ? prevNode.parentKey : null;
    if (nextParent !== prevParent || Number(nextNode.order) !== Number(prevNode.order)) {
      item.parentKey = nextParent;
      item.order = Number(nextNode.order || 0);
      touched = true;
    }
    if (JSON.stringify(prevNode.style || {}) !== JSON.stringify(nextNode.style || {})) {
      item.style = { ...(nextNode.style || {}) };
      touched = true;
    }
    const textChanged = hasTextPayloadChanged(prevNode, nextNode);
    if (textChanged) {
      const tf = normalizeExplicitBundleForNode(nextNode, nextModel, options);
      if (tf) {
        Object.assign(item, tf);
      } else {
        item.text = '';
      }
      touched = true;
    }
    if (nextNode.tag !== prevNode.tag) {
      item.tag = nextNode.tag || 'div';
      touched = true;
    }
    if (JSON.stringify(nextNode.intrinsic || null) !== JSON.stringify(prevNode.intrinsic || null)) {
      item.intrinsic = nextNode.intrinsic || null;
      touched = true;
    }
    if ((nextNode.colSpan || 1) !== (prevNode.colSpan || 1) || (nextNode.rowSpan || 1) !== (prevNode.rowSpan || 1)) {
      item.colSpan = nextNode.colSpan || 1;
      item.rowSpan = nextNode.rowSpan || 1;
      touched = true;
    }
    if (nextNode.firstLine !== prevNode.firstLine && JSON.stringify(nextNode.firstLine || null) !== JSON.stringify(prevNode.firstLine || null)) {
      item.firstLine = nextNode.firstLine || null;
      touched = true;
    }
    if (Boolean(nextNode.transformContainingBlock) !== Boolean(prevNode.transformContainingBlock)) {
      item.transformContainingBlock = Boolean(nextNode.transformContainingBlock);
      touched = true;
    }
    if (touched) nodes.push(item);
  }

  // Keep patch.nodes in topological (parent-before-child) DFS order so same-batch forward parent refs
  // resolve via parentLocal regardless of input patch order.
  if (nodes.length > 1) {
    const orderPosByKey = new Map();
    for (let i = 0; i < ordered.length; i += 1) orderPosByKey.set(ordered[i], i);
    const posByKey = new Map();
    for (let i = 0; i < nodes.length; i += 1) posByKey.set(nodes[i].key, i);
    nodes.sort((a, b) => {
      const ia = orderPosByKey.get(a.key);
      const ib = orderPosByKey.get(b.key);
      return (ia !== undefined ? ia : posByKey.get(a.key)) - (ib !== undefined ? ib : posByKey.get(b.key));
    });
  }

  void removedKeys;
  // Only emit TOP-LEVEL removed subtree roots: kernel/session.mjs removeRef() already removes the entire
  // subtree, and iterating descendant keys afterwards causes mapExternalFromRef to fall back to
  // keyByNodeId.get(descendantKey) (treating numeric keys as internal kernelNodeIds -> deleting surviving nodes).
  const isTopRemovedRoot = (key) => {
    if (nextModel.nodes.has(key)) return false;
    let cursor = prevModel.nodes.get(key) ? prevModel.nodes.get(key).parentKey : null;
    let guard = 0;
    while (cursor !== null && cursor !== undefined && guard < prevModel.nodes.size + 2) {
      if (!nextModel.nodes.has(cursor)) return false; // an ancestor was also removed -> ancestor root covers it
      const pn = prevModel.nodes.get(cursor);
      cursor = pn ? pn.parentKey : null;
      guard += 1;
    }
    return true;
  };
  const remove = [];
  for (const key of prevModel.nodes.keys()) {
    if (isTopRemovedRoot(key)) remove.push(key);
  }

  const prevVp = normalizeViewportInput(prevModel.viewport);
  const nextVp = normalizeViewportInput(options.viewport || nextModel.viewport);
  const viewportChanged = prevVp.width !== nextVp.width || prevVp.height !== nextVp.height || prevVp.dpr !== nextVp.dpr;

  const patch = {};
  if (nodes.length > 0) patch.nodes = nodes;
  if (remove.length > 0) patch.remove = remove;
  if (viewportChanged) patch.viewport = nextVp;
  void resolveNextRef;
  if (options.forceTouchKeys === true && explicitChanged) {
    for (const key of explicitChanged) {
      const nextNode = nextModel.nodes.get(key);
      if (!nextNode || nodes.some((it) => it.key === key)) continue;
      nodes.push({ key, style: { ...(nextNode.style || {}) } });
    }
    if (nodes.length > 0) patch.nodes = nodes;
  }
  return { patch, hasOps: Boolean(patch.nodes || patch.remove || patch.viewport || patch.ops) };
}

function siblingOrderInModel(model, key) {
  const node = model.nodes.get(key);
  if (!node) return -1;
  const siblings = [];
  const ordered = model.orderedKeys || model.order;
  for (const k of ordered) {
    const n = model.nodes.get(k);
    if (n && (n.parentKey || null) === (node.parentKey || null)) siblings.push(k);
  }
  siblings.sort((a, b) => (model.nodes.get(a).order - model.nodes.get(b).order) || (model.order.indexOf(a) - model.order.indexOf(b)));
  return siblings.indexOf(key);
}

function hasTextPayloadChanged(prevNode, nextNode) {
  const pick = (n) => {
    if (n.textBundle !== undefined && n.textBundle !== null) return `bundle:${textBundleContentKeyOf(n.textBundle)}`;
    if (n.text !== undefined) return `text:${n.text}|${JSON.stringify(n.advances || null)}|${JSON.stringify(n.fontMetrics || null)}|${JSON.stringify(n.textMetrics || null)}`;
    if (n.inline) return `inline:${JSON.stringify(n.inline)}`;
    return 'none';
  };
  return pick(prevNode) !== pick(nextNode);
}

export function buildLk2FullForOracle(model, templateNodeIds = null, options = {}) {
  const ordered = model.orderedKeys || model.order;
  const rootPx = options.rootPx !== undefined ? options.rootPx : (model.rootPx || 16);
  const fontMetricsProvider = options.fontMetricsProvider || null;
  const metricsRev = options.metricsRev !== undefined ? options.metricsRev : (model.metricsRev || 0);
  const ids = ordered.map((k, i) => {
    if (templateNodeIds && templateNodeIds[i] !== undefined) return templateNodeIds[i];
    return model.idByKey.get(k) || i + 1;
  });
  const idOfKey = new Map(ordered.map((k, i) => [k, ids[i]]));
  const styleIntern = new Map();
  const textIntern = new Map();
  const styles = [];
  const texts = [];
  let nextSid = 1;
  let nextTid = 1;
  const emptyBundle = normalizeEmptyBundle();

  const internStyle = (st) => {
    const norm = normalizeOwnKernelStyle(st || {}, { rootPx });
    const k = JSON.stringify(norm);
    if (styleIntern.has(k)) return styleIntern.get(k);
    const id = nextSid++;
    styleIntern.set(k, id);
    styles.push({ id, style: norm });
    return id;
  };
  const internText = (b) => {
    const key = textBundleContentKeyOf(b);
    if (textIntern.has(key)) return textIntern.get(key);
    const id = nextTid++;
    textIntern.set(key, id);
    texts.push({ id, bundle: b });
    return id;
  };

  const lk2Nodes = [];
  const roots = [];
  for (let i = 0; i < ordered.length; i += 1) {
    const key = ordered[i];
    const n = model.nodes.get(key);
    if (!n) continue;
    const parentKey = n.parentKey !== null && n.parentKey !== undefined && n.parentKey !== key && model.nodes.has(n.parentKey) ? n.parentKey : null;
    if (parentKey === null) roots.push(ids[i]);
    const styleId = internStyle(n.style);
    let bundle = null;
    if (n.textBundle) bundle = n.textBundle;
    else if (n.text !== undefined || n.inline) {
      const packed = normalizeExplicitBundleForNode(n, model, { rootPx, fontMetricsProvider, metricsRev });
      bundle = packed.textBundle || null;
    }
    const textRef = bundle ? internText(bundle) : internText(emptyBundle);
    const rec = {
      id: ids[i],
      parentId: parentKey !== null ? idOfKey.get(parentKey) : null,
      order: siblingOrderInModel(model, key) >= 0 ? siblingOrderInModel(model, key) : n.order,
      styleId,
      textRef,
      tag: n.tag || 'div',
      colSpan: n.colSpan || 1,
      rowSpan: n.rowSpan || 1,
    };
    if (n.intrinsic) rec.intrinsic = Array.from(n.intrinsic);
    if (n.firstLine) {
      const fls = internStyle(n.firstLine.style || {});
      rec.firstLine = { styleId: fls, fontMetrics: n.firstLine.fontMetrics || null };
    }
    if (n.transformContainingBlock) rec.transformContainingBlock = true;
    lk2Nodes.push(rec);
  }
  return {
    viewport: normalizeViewportInput(options.viewport || model.viewport),
    flags: 0x06,
    roots,
    styles,
    texts,
    nodes: lk2Nodes,
  };
}

function normalizeEmptyBundle() {
  return { text: '', inline: null, textMetrics: null, fontMetrics: null, metricsRev: 0 };
}

function buildSyntheticBundleLikeSession(node, rootPx, fontMetricsProvider, metricsRev) {
  const text = node.text !== undefined ? String(node.text) : '';
  const inline = node.inline || null;
  const fontSize = parseFloat(String(node.style?.fontSize || '16')) || 16;
  const fontMetrics = node.fontMetrics || {
    ascent: Math.fround(fontSize * 0.8),
    descent: Math.fround(fontSize * 0.2),
    strutAscent: Math.fround(fontSize * 0.8),
    normalLineHeight: fontSize * 1.2,
    lineAscent: Math.fround(fontSize * 0.8),
    lineBoxHeight: fontSize * 1.2,
    primaryNormalLineHeight: fontSize * 1.2,
    primaryLineAscent: Math.fround(fontSize * 0.8),
  };
  if (inline) {
    return {
      text,
      inline: inline.map((e) => e && e.kind === 'element' ? { kind: 'element', nodeId: e.nodeId } : e),
      textMetrics: node.textMetrics || null,
      fontMetrics,
      metricsRev,
    };
  }
  if (!text) return { text: '', inline: null, textMetrics: node.textMetrics || null, fontMetrics, metricsRev };
  const advances = node.advances
    ? Array.from(node.advances, Number)
    : Array.from(text, (ch) => (ch.codePointAt(0) > 0x2e80 ? fontSize : fontSize * 0.5));
  const width = advances.reduce((a, b) => a + b, 0);
  const ta = fontMetrics.ascent || 14;
  const td = fontMetrics.descent || 4;
  const lh = fontMetrics.lineBoxHeight || 20;
  const entry = {
    kind: 'text',
    width,
    ascent: ta,
    descent: td,
    normalLineHeight: lh,
    trimWidth: width,
    strutAscent: ta,
    text,
    textOffset: 0,
    advances,
    lineAscent: ta,
    lineBoxHeight: lh,
    advanceOnly: false,
    naturalLineHeight: lh,
  };
  return {
    text,
    inline: [entry],
    textMetrics: node.textMetrics || {
      width, ascent: ta, descent: td, normalLineHeight: lh, xHeight: ta * 0.5,
      strutAscent: ta, lineAscent: ta, lineBoxHeight: lh,
    },
    fontMetrics,
    metricsRev,
  };
}

export function extractDirectNodeChange(input, options = {}) {
  if (!isPlainObject(input)) return null;
  if (input.nodes !== undefined || input.ops !== undefined || input.remove !== undefined || input.removeKeys !== undefined) return null;
  if (input.changedSlots !== undefined || input.slots !== undefined) return null;
  const hasNodeRef = input.nodeLocalIndex !== undefined || input.localNodeIndex !== undefined || input.targetLocalIndex !== undefined
    || input.nodeId !== undefined || input.key !== undefined || input.nodeKey !== undefined || input.id !== undefined || input.kernelNodeId !== undefined;
  const localRef = input.nodeLocalIndex !== undefined ? input.nodeLocalIndex
    : (input.localNodeIndex !== undefined ? input.localNodeIndex
      : (input.targetLocalIndex !== undefined ? input.targetLocalIndex : undefined));
  let targetRef;
  if (localRef !== undefined) targetRef = { nodeLocalIndex: Number(localRef) };
  else if (input.nodeId !== undefined || input.kernelNodeId !== undefined || input.key !== undefined || input.nodeKey !== undefined || input.id !== undefined) {
    const refVal = input.key !== undefined ? input.key : (input.nodeKey !== undefined ? input.nodeKey : (input.nodeId !== undefined ? input.nodeId : (input.kernelNodeId !== undefined ? input.kernelNodeId : input.id)));
    targetRef = typeof refVal === 'object' ? refVal : (options.model && options.model.nodes.has(refVal) ? { key: refVal } : refVal);
  } else {
    targetRef = { nodeLocalIndex: options.defaultLocalIndex !== undefined ? options.defaultLocalIndex : 0 };
  }

  const stylePatch = isPlainObject(input.style) ? input.style
    : (isPlainObject(input.props) ? input.props
      : (isPlainObject(input.styles) ? input.styles : null));
  if (stylePatch) {
    return { targetRef, style: stylePatch };
  }
  const prop = input.prop || input.property || input.cssProp || (typeof input.name === 'string' && (isLayoutStyleProp(input.name) || isPaintOnlyStyleProp(input.name) || normalizeCssPropName(input.name) === 'opacity') ? input.name : undefined);
  if (prop && ('value' in input || 'newValue' in input)) {
    return { targetRef, style: { [prop]: 'value' in input ? input.value : input.newValue } };
  }
  const styleFromTop = {};
  let hasStyle = false;
  const skipKeys = new Set(['text', 'advances', 'fontMetrics', 'textMetrics', 'nodeLocalIndex', 'localNodeIndex', 'targetLocalIndex', 'nodeId', 'key', 'nodeKey', 'id', 'kernelNodeId', 'reason', 'prop', 'property', 'cssProp', 'name', 'value', 'newValue']);
  for (const [k, v] of Object.entries(input)) {
    if (skipKeys.has(k)) continue;
    const nk = normalizeCssPropName(k);
    if (isLayoutStyleProp(nk) || nk === 'opacity') {
      styleFromTop[nk] = v;
      hasStyle = true;
    }
  }
  if (hasStyle) {
    const out = { targetRef, style: styleFromTop };
    if (input.text !== undefined) out.text = String(input.text);
    if (input.advances !== undefined) out.advances = input.advances;
    return out;
  }
  if (input.text !== undefined && !hasNodeRef ? false : input.text !== undefined) {
    const out = { targetRef, text: String(input.text) };
    if (input.advances !== undefined) out.advances = input.advances;
    if (input.textMetrics !== undefined) out.textMetrics = input.textMetrics;
    if (input.fontMetrics !== undefined) out.fontMetrics = input.fontMetrics;
    return out;
  }
  return null;
}

export { textBundleContentKeyOf };
