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

function styleContentKey(style) {
  return JSON.stringify(normalizeStyle(style || {}));
}

export function textContentKey(bundle) {
  return JSON.stringify(bundle || {});
}

export function nodeExtraKey(node) {
  return JSON.stringify({
    tag: node.tag,
    intrinsic: node.intrinsic || null,
    firstLine: node.firstLine || null,
    tcb: Boolean(node.transformContainingBlock),
    colSpan: node.colSpan ?? 1,
    rowSpan: node.rowSpan ?? 1,
  });
}

function childrenOf(raw) {
  if (!raw || typeof raw !== 'object') return [];
  if (Array.isArray(raw.children)) return raw.children;
  if (Array.isArray(raw.childNodes)) return raw.childNodes;
  if (Array.isArray(raw._children)) return raw._children;
  return [];
}

function isTextLike(raw) {
  if (!raw || typeof raw !== 'object') return typeof raw === 'string' || typeof raw === 'number';
  if (raw.nodeType === 3 || raw.kind === 'text' || raw.type === 'text') return !raw.tag || raw.tag === '#text';
  const tag = raw.tag ?? raw.tagName;
  return tag === '#text';
}

function flatNodesToTree(nodes) {
  const copy = nodes.map((n) => ({ ...n, children: [] }));
  const roots = [];
  for (let i = 0; i < copy.length; i += 1) {
    const p = copy[i].parentLocalIndex ?? copy[i].parentIdx ?? copy[i].parentLocalIdx ?? copy[i].parent ?? null;
    const parentIdx = (p === null || p === undefined || p === U32_NONE || p === -1) ? null : Number(p);
    copy[i].__parentLocalIndex = parentIdx;
    if (parentIdx === null || !copy[parentIdx]) roots.push(copy[i]);
    else copy[parentIdx].children.push(copy[i]);
  }
  return roots;
}

function findRootList(input) {
  if (input == null) return [];
  if (Array.isArray(input)) return input;
  if (typeof input !== 'object') return [];
  if (input.nodes && Array.isArray(input.nodes) && input.nodes.length > 0) {
    const first = input.nodes[0];
    if (first && (first.parentLocalIndex !== undefined || first.parentIdx !== undefined || first.__parentLocalIndex !== undefined) && !first.children) {
      return flatNodesToTree(input.nodes);
    }
  }
  for (const key of ['skeleton', 'root', 'tree', 'dom', 'virtualTree', 'rootNode']) {
    const v = input[key];
    if (!v) continue;
    if (Array.isArray(v)) return v;
    if (isObject(v) && Array.isArray(v.nodes) && v.nodes.length > 0 && (v.nodes[0].parentLocalIndex !== undefined || v.nodes[0].parentIdx !== undefined)) {
      return flatNodesToTree(v.nodes);
    }
    if (isObject(v)) return [v];
  }
  if (Array.isArray(input.nodes)) return input.nodes;
  if (input.tag || input.tagName || input.children || input.childNodes) return [input];
  if (input.rootNode && isObject(input.rootNode)) return [input.rootNode];
  return [];
}

export function resolveTemplateFromRegistry(registry, ref) {
  if (ref == null) return null;
  if (Array.isArray(ref)) return { nodes: ref };
  if (isObject(ref) && (ref.nodes || ref.skeleton || ref.tree || ref.root || ref.tag || ref.tagName || ref.slots || ref.layout)) {
    return ref;
  }
  const id = isObject(ref) ? (ref.templateId ?? ref.id) : ref;
  if (!registry) return isObject(ref) ? ref : null;
  const tryGet = (fn, thisArg) => {
    try { return fn.call(thisArg, id) || null; } catch { return null; }
  };
  if (typeof registry.get === 'function') {
    const found = tryGet(registry.get, registry);
    if (found) return found;
  }
  if (typeof registry.getTemplate === 'function') {
    const found = tryGet(registry.getTemplate, registry);
    if (found) return found;
  }
  if (registry.templates && typeof registry.templates.get === 'function') {
    const found = tryGet(registry.templates.get, registry.templates);
    if (found) return found;
  }
  if (Array.isArray(registry.templates)) {
    const found = registry.templates.find((t) => t && (t.templateId === id || t.id === id));
    if (found) return found;
  }
  if (isPlainObject(registry) && registry[id]) return registry[id];
  return isObject(ref) ? ref : null;
}

function decodeStringsForContainer(container) {
  const poolSec = container.sectionByType(0x0002);
  const pool = poolSec ? readStringPoolFromContainer(container, poolSec.index) : null;
  return (idx) => (pool && idx !== U32_NONE ? getString(pool, idx) : '');
}

export function decodeAir1Templates(buffer, options = {}) {
  const container = openContainer(buffer, options.containerOptions || {});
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
      templateId: options.templateIdPrefix ? `${options.templateIdPrefix}${templateId}` : templateId,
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

export function buildTemplatePlan(templateInput, options = {}) {
  const template = (templateInput && typeof templateInput === 'object') ? templateInput : { nodes: [] };
  const rootList = findRootList(template);
  const localNodes = [];
  const templateSlots = Array.isArray(template.slots) ? template.slots : [];

  const normalizeSlot = (s, idx) => {
    if (!s || typeof s !== 'object') return null;
    const typeRaw = s.type ?? s.kind;
    let type = typeof typeRaw === 'string' ? typeRaw.toLowerCase() : 'style';
    if (typeRaw === 1 || type === 'textslot') type = 'text';
    else if (typeRaw === 5 || type === 'visibilityslot') type = 'visibility';
    else if (typeRaw === 4 || type === 'stateslot') type = 'state';
    else if (typeRaw === 2 || type === 'progress' || type === 'progressslot') type = 'progress';
    else if (type === 'styleslot' || type === 'css') type = 'style';
    return {
      ...s,
      __index: idx,
      name: s.name || s.slotName || `slot${idx}`,
      type,
      kind: s.kind ?? s.type,
    };
  };

  const visit = (raw, parentLocalIndex, childOrder, path) => {
    const obj = (raw && typeof raw === 'object') ? raw : { kind: 'text', text: String(raw ?? '') };
    const textLike = isTextLike(obj);
    const localIndex = localNodes.length;
    const tag = textLike ? '#text' : String(obj.tag ?? obj.tagName ?? 'div').toLowerCase();
    const rec = {
      localIndex,
      index: localIndex,
      parentLocalIndex,
      parentIndex: parentLocalIndex,
      order: childOrder,
      tag,
      kind: textLike ? 'text' : 'element',
      text: textLike ? String(obj.text ?? obj.nodeValue ?? obj.textContent ?? obj.value ?? '') : String(obj.text ?? obj.textContent ?? ''),
      path,
      inline: obj.inline || null,
      textMetrics: obj.textMetrics || null,
      fontMetrics: obj.fontMetrics || null,
      intrinsic: obj.intrinsic || null,
      firstLine: obj.firstLine || null,
      colSpan: obj.colSpan || 1,
      rowSpan: obj.rowSpan || 1,
      transformContainingBlock: Boolean(obj.transformContainingBlock || obj.transform_containing_block),
      baseStyle: obj.style || obj.computed || obj._computed || null,
      childLocalIndices: [],
    };
    localNodes.push(rec);
    if (parentLocalIndex !== null) localNodes[parentLocalIndex].childLocalIndices.push(localIndex);
    const kids = childrenOf(obj);
    for (let ci = 0; ci < kids.length; ci += 1) {
      visit(kids[ci], localIndex, ci, `${path}.${ci}`);
    }
    return localIndex;
  };

  const rootLocalIndices = [];
  for (let ri = 0; ri < rootList.length; ri += 1) {
    if (rootList[ri] == null) continue;
    rootLocalIndices.push(visit(rootList[ri], null, rootLocalIndices.length, `r${ri}`));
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
  const collectRawNodeSlots = (rawList) => {
    for (const raw of rawList) {
      if (!raw || typeof raw !== 'object') continue;
      if (Array.isArray(raw.slots)) {
        for (const s of raw.slots) {
          const ns = normalizeSlot(s, allSlots.length);
          if (ns) pushSlot(ns);
        }
      }
      collectRawNodeSlots(childrenOf(raw));
    }
  };
  collectRawNodeSlots(rootList);

  return {
    templateId: template.templateId ?? template.id,
    template,
    nodeCount: localNodes.length,
    nodes: localNodes,
    rootLocalIndices: rootLocalIndices.length > 0 ? rootLocalIndices : (localNodes.length ? [0] : []),
    slotList: allSlots,
  };
}

export function normalizeChangedSlots(changedSlots) {
  if (changedSlots == null) return [];
  if (typeof changedSlots === 'string' || typeof changedSlots === 'number') {
    return [{ name: String(changedSlots), hasExplicitValue: false }];
  }
  if (Array.isArray(changedSlots)) {
    if (changedSlots.length > 0 && typeof changedSlots[0] === 'string') {
      return changedSlots.map((name) => ({ name, hasExplicitValue: false }));
    }
    const out = [];
    for (const item of changedSlots) {
      if (item == null) continue;
      if (typeof item === 'string') out.push({ name: item, hasExplicitValue: false });
      else if (Array.isArray(item) && item.length >= 2) out.push({ name: item[0], value: item[1], hasExplicitValue: true });
      else if (typeof item === 'object') {
        const name = item.slotName ?? item.name ?? item.key;
        if (typeof name === 'string') {
          const hasValue = 'value' in item || 'newValue' in item;
          out.push({ ...item, name, hasExplicitValue: hasValue, value: 'value' in item ? item.value : item.newValue });
        } else {
          out.push(item);
        }
      }
    }
    return out;
  }
  if (isPlainObject(changedSlots)) {
    if (changedSlots.name || changedSlots.slotName) {
      const name = changedSlots.name || changedSlots.slotName;
      return [{ ...changedSlots, name, hasExplicitValue: 'value' in changedSlots || 'newValue' in changedSlots }];
    }
    if (Array.isArray(changedSlots.changedSlots) || Array.isArray(changedSlots.slots)) {
      return normalizeChangedSlots(changedSlots.changedSlots || changedSlots.slots);
    }
    const out = [];
    for (const key of Object.keys(changedSlots)) {
      const entry = changedSlots[key];
      if (isPlainObject(entry) && ('value' in entry || 'props' in entry || 'style' in entry || 'fields' in entry || 'name' in entry)) {
        out.push({ ...entry, name: entry.name || key, hasExplicitValue: 'value' in entry });
      } else if (/^\d+$/.test(key) && isPlainObject(entry)) {
        out.push({ name: key, nodeLocalIndex: Number(key), value: entry, hasExplicitValue: true });
      } else {
        out.push({ name: key, value: entry, hasExplicitValue: true });
      }
    }
    return out;
  }
  return [];
}

function slotTargets(slot, fallbackLocal) {
  if (Array.isArray(slot.targetLocalIndices)) return slot.targetLocalIndices.slice();
  if (slot.targetLocalIndex !== undefined) return [slot.targetLocalIndex];
  if (slot.localNodeIndex !== undefined) return [slot.localNodeIndex];
  if (slot.nodeLocalIndex !== undefined) return [slot.nodeLocalIndex];
  if (slot.nodeIndex !== undefined) return [slot.nodeIndex];
  if (slot.ownerNodeLocalIndex !== undefined) return [slot.ownerNodeLocalIndex];
  return [fallbackLocal];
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

function readInstanceField(instance, fieldName, fieldType, fieldIndex, byteOffset) {
  if (!instance) return undefined;
  let views = instance.views || null;
  let template = instance.template || null;
  if (!views && instance.store && typeof instance.store.getInstanceView === 'function') {
    try {
      views = instance.store.getInstanceView(instance);
      if (instance.store.getTemplate) template = instance.store.getTemplate(instance);
    } catch { /* detached handle */ }
  }
  let resolvedType = fieldType;
  let resolvedIndex = fieldIndex;
  let resolvedByteOffset = byteOffset;
  if (fieldName && template && template.fieldMap && typeof template.fieldMap.get === 'function') {
    const field = template.fieldMap.get(fieldName);
    if (field) {
      resolvedType = resolvedType || field.type;
      if (resolvedIndex === undefined) resolvedIndex = field.index;
      if (resolvedByteOffset === undefined) resolvedByteOffset = field.offset;
    }
  }
  if (views) {
    if (resolvedByteOffset !== undefined && !fieldName) {
      const view = views[resolvedType || 'f32'] || views.f32;
      if (view) return view[Math.floor(resolvedByteOffset / (view.BYTES_PER_ELEMENT || 4))];
    }
    if (resolvedType && views[resolvedType] && Number.isInteger(resolvedIndex)) return views[resolvedType][resolvedIndex];
  }
  if (fieldName) {
    if (instance.fields && fieldName in instance.fields) return instance.fields[fieldName];
    if (instance.computed && fieldName in instance.computed) return instance.computed[fieldName];
    if (instance.style && fieldName in instance.style) return instance.style[fieldName];
    if (fieldName in instance && typeof instance[fieldName] !== 'function') return instance[fieldName];
  }
  if (fieldName && isLayoutStyleProp(fieldName)) {
    const camel = normalizeCssPropName(fieldName);
    if (instance.computed && camel in instance.computed) return instance.computed[camel];
    if (instance.style && camel in instance.style) return instance.style[camel];
  }
  return undefined;
}

function templateStyleForNode(template, node, index) {
  if (!template || typeof template !== 'object') return null;
  if (node.baseStyle) return node.baseStyle;
  const sources = [template.layout?.styles, template.styles, template.computedStyles, template.nodeStyles, template.baseStyles];
  for (const src of sources) {
    if (!src) continue;
    if (Array.isArray(src) && src[index]) return src[index];
    if (isPlainObject(src)) {
      if (src[node.path] && isPlainObject(src[node.path])) return src[node.path];
      if (src[index] && isPlainObject(src[index])) return src[index];
      if (src[node.tag] && isPlainObject(src[node.tag])) return src[node.tag];
    }
  }
  return null;
}

export function createTemplateDescriptorContext(templatePlan, options = {}) {
  const plan = (templatePlan && Array.isArray(templatePlan.nodes) && templatePlan.nodes[0]?.localIndex !== undefined)
    ? templatePlan
    : buildTemplatePlan(templatePlan || {}, options);
  const slotDefs = plan.slotList || [];
  const slotByName = new Map(slotDefs.map((s) => [s.name, s]));

  function evalSlotValue(slot, value, rootPx, perNodeStyles, textOverrides, forceCollect, styleCollector) {
    const type = slot.type || 'style';
    const fallback = slot.ownerNodeLocalIndex !== undefined ? slot.ownerNodeLocalIndex : 0;
    const targets = slotTargets(slot, fallback);
    if (type === 'text') {
      const txt = value !== null && typeof value === 'object' && 'text' in value ? String(value.text ?? '') : String(value ?? '');
      for (const local of targets) {
        textOverrides.set(local, txt);
        if (forceCollect) styleCollector.push({ kind: 'text', local, text: txt });
      }
      return;
    }
    if (type === 'visibility') {
      const none = value === false || value === 0 || value === '0' || value === 'none';
      for (const local of targets) {
        const nextVal = none ? 'none' : (slot.visibleDisplay || 'block');
        if (perNodeStyles[local]) perNodeStyles[local].display = nextVal;
        styleCollector.push({ kind: 'prop', local, key: 'display', value: nextVal });
      }
      return;
    }
    if (type === 'state') {
      const patch = (slot.stateStyles && slot.stateStyles[value]) || {};
      for (const local of targets) {
        for (const [k, v] of Object.entries(patch)) {
          const key = normalizeCssPropName(k);
          if (!isLayoutStyleProp(key)) continue;
          const formatted = formatStyleValue(key, v, rootPx);
          if (perNodeStyles[local]) {
            if (formatted === undefined) delete perNodeStyles[local][key];
            else perNodeStyles[local][key] = formatted;
          }
          styleCollector.push({ kind: 'prop', local, key, value: v });
        }
      }
      return;
    }
    const hintProp = slot.prop || slot.cssProp || slot.property || slot.styleProp || slot.cssProperty
      || ((type === 'field' && isLayoutStyleProp(slot.name)) ? slot.name : undefined);
    const patch = stylePatchFromValue(value, hintProp);
    for (const local of targets) {
      for (const [k, v] of Object.entries(patch)) {
        const key = normalizeCssPropName(k);
        if (!isLayoutStyleProp(key)) continue;
        if (perNodeStyles[local]) {
          const formatted = formatStyleValue(key, v, rootPx);
          if (formatted === undefined) delete perNodeStyles[local][key];
          else perNodeStyles[local][key] = formatted;
        }
        styleCollector.push({ kind: 'prop', local, key, value: v });
      }
    }
  }

  function readSlotFromInstance(slot, context, instance) {
    const slotValues = context.slotValues || context.initialSlotValues || instance?.slotValues || null;
    if (slotValues && Object.prototype.hasOwnProperty.call(slotValues, slot.name)) {
      return { has: true, value: slotValues[slot.name] };
    }
    if (instance?.slotValues && Object.prototype.hasOwnProperty.call(instance.slotValues, slot.name)) {
      return { has: true, value: instance.slotValues[slot.name] };
    }
    const fname = slot.fieldName || slot.field;
    const fieldVal = readInstanceField(instance, fname, slot.fieldType, slot.fieldIndex, slot.byteOffset ?? slot.fieldByteOffset);
    if (fieldVal !== undefined) return { has: true, value: fieldVal };
    if (slot.value !== undefined) return { has: true, value: slot.value };
    if (slot.defaultValue !== undefined) return { has: true, value: slot.defaultValue };
    if (slot.default !== undefined) return { has: true, value: slot.default };
    return { has: false, value: undefined };
  }

  function buildInitialTree(context = {}) {
    const instance = context.instance || context.handle || null;
    const rootPx = context.rootPx !== undefined ? context.rootPx : (options.rootPx !== undefined ? options.rootPx : 16);
    const metricsRev = context.metricsRev !== undefined ? context.metricsRev : (options.metricsRev !== undefined ? options.metricsRev : 0);
    const viewport = context.viewport || options.viewport;

    const perNodeStyles = plan.nodes.map((node, i) => normalizeKernelStyle(templateStyleForNode(context.template || plan.template, node, i) || {}, { rootPx }));
    const textOverrides = new Map();
    const collector = [];

    for (const slot of slotDefs) {
      const { has, value } = readSlotFromInstance(slot, context, instance);
      if (has) evalSlotValue(slot, value, rootPx, perNodeStyles, textOverrides, false, collector);
    }

    const computedOverrides = context.computed || instance?.computed || null;
    if (computedOverrides) {
      for (let i = 0; i < plan.nodes.length; i += 1) {
        const ov = Array.isArray(computedOverrides) ? computedOverrides[i] : (computedOverrides[i] || computedOverrides[plan.nodes[i].path] || computedOverrides[plan.nodes[i].tag]);
        if (ov) perNodeStyles[i] = normalizeKernelStyle({ ...perNodeStyles[i], ...normalizeKernelStyle(ov, { rootPx }) }, { rootPx });
      }
    }
    const fieldsOverrides = context.fields || null;
    if (fieldsOverrides) {
      for (const [k, fobj] of Object.entries(fieldsOverrides)) {
        const local = Number(k);
        if (!plan.nodes[local] || !isPlainObject(fobj)) continue;
        perNodeStyles[local] = normalizeKernelStyle({ ...perNodeStyles[local], ...normalizeKernelStyle(fobj, { rootPx }) }, { rootPx });
      }
    }

    const stylesMap = new Map();
    const textsMap = new Map();
    const stylesArr = [];
    const textsArr = [];
    let nextStyleId = 1;
    let nextTextId = 1;

    const internStyle = (style) => {
      const key = styleContentKey(style);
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
    const styleIdsByNode = new Array(plan.nodes.length);
    const textRefsByNode = new Array(plan.nodes.length);
    const nodeTextBundles = new Array(plan.nodes.length).fill(null);
    const nodeRecords = [];
    const localNodeIndices = [];

    for (let i = 0; i < plan.nodes.length; i += 1) {
      const node = plan.nodes[i];
      const style = perNodeStyles[i] || {};
      let bundle = null;
      if (textOverrides.has(i)) {
        bundle = buildTextBundle({ text: textOverrides.get(i), style }, { fontMetricsProvider: options.fontMetricsProvider, metricsRev, rootPx, node });
      } else if (node.kind === 'text') {
        bundle = buildTextBundle({ text: node.text, inline: node.inline, textMetrics: node.textMetrics, fontMetrics: node.fontMetrics, style }, { fontMetricsProvider: options.fontMetricsProvider, metricsRev, rootPx, node });
      } else if (node.inline && node.inline.length > 0) {
        bundle = buildTextBundle({ text: node.text || '', inline: node.inline, textMetrics: node.textMetrics, fontMetrics: node.fontMetrics, style }, {
          fontMetricsProvider: options.fontMetricsProvider, metricsRev, rootPx, node,
          resolveNodeId: (path) => resolvePathToKernelId(plan, path),
        });
      } else if (node.text) {
        bundle = buildTextBundle({ text: node.text, style }, { fontMetricsProvider: options.fontMetricsProvider, metricsRev, rootPx, node });
      }
      nodeTextBundles[i] = bundle;
      const kernelId = (context.nodeIds && context.nodeIds[i] !== undefined)
        ? context.nodeIds[i]
        : (context.nodeBaseId !== undefined ? context.nodeBaseId + i : (node.kernelNodeIdOverride || (i + 1)));
      localNodeIndices[i] = i;
      styleIdsByNode[i] = internStyle(style);
      textRefsByNode[i] = bundle ? internText(bundle) : emptyTextRef;

      const parentLocal = node.parentLocalIndex;
      let parentKernelId = null;
      if (parentLocal !== null) {
        parentKernelId = (context.nodeIds && context.nodeIds[parentLocal] !== undefined)
          ? context.nodeIds[parentLocal]
          : (context.nodeBaseId !== undefined ? context.nodeBaseId + parentLocal : parentLocal + 1);
      }
      const rec = {
        id: kernelId,
        parentId: parentKernelId,
        order: node.order || 0,
        styleId: styleIdsByNode[i],
        textRef: textRefsByNode[i],
        tag: node.tag || 'div',
        colSpan: node.colSpan || 1,
        rowSpan: node.rowSpan || 1,
      };
      if (node.intrinsic) rec.intrinsic = node.intrinsic;
      if (node.firstLine) rec.firstLine = node.firstLine;
      if (node.transformContainingBlock) rec.transformContainingBlock = true;
      nodeRecords.push(rec);
    }

    const rootIds = plan.rootLocalIndices.map((li) => {
      if (context.nodeIds && context.nodeIds[li] !== undefined) return context.nodeIds[li];
      return context.nodeBaseId !== undefined ? context.nodeBaseId + li : li + 1;
    });
    const descriptor = {
      treeKey: context.treeKey || options.treeKey,
      viewport,
      flags: options.flags,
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

  function diffForChanges(current, changeInput, options2 = {}) {
    if (!current) return { needsFull: true, reason: 'no-baseline', ops: [] };
    const items = normalizeChangedSlots(changeInput);
    const rootPx = options2.rootPx !== undefined ? options2.rootPx : (options.rootPx !== undefined ? options.rootPx : 16);
    const metricsRev = options2.metricsRev !== undefined ? options2.metricsRev : (options.metricsRev !== undefined ? options.metricsRev : 0);
    const instance = options2.instance || null;

    let forceNeedsFullReason = options2.forceNeedsFull ? (options2.forceNeedsFullReason || 'force-needs-full') : null;
    for (const item of items) {
      if (item && (item.needsFull || item.forceFull || item.kind === 'structure' || item.kind === 'tag' || item.kind === 'intrinsic')) {
        forceNeedsFullReason = forceNeedsFullReason || item.reason || 'non-delta-field-changed';
      }
    }

    const propChanges = new Map();
    const textChanges = new Map();
    const explicitOps = [];
    const touchedLocals = new Set();
    const unknownSlots = [];
    const collectScratchStyles = current.nodeStyles.map((s) => ({ ...s }));
    const collector = [];

    for (const item of items) {
      if (!item) continue;
      if (Array.isArray(item.ops) && item.ops.length > 0 && item.ops[0] && item.ops[0].op !== undefined && (typeof item.ops[0].op === 'number' || isLk2OpcodeName(item.ops[0].op))) {
        for (const op of item.ops) explicitOps.push(op);
        continue;
      }
      const slotName = item.name || item.slotName;
      const slot = item.slot && isPlainObject(item.slot) ? item.slot : (slotName ? slotByName.get(slotName) : null);

      if (slot) {
        let value = item.hasExplicitValue ? item.value : undefined;
        if (!item.hasExplicitValue) {
          value = readSlotFromInstance(slot, options2, instance).value;
        }
        const perNodeScratch = collectScratchStyles;
        const tc = new Map();
        const sc = [];
        evalSlotValue(slot, value, rootPx, perNodeScratch, tc, true, sc);
        for (const c of sc) {
          propChanges.set(`${c.local}:${c.key}`, c);
          touchedLocals.add(c.local);
        }
        for (const [local, txt] of tc) {
          textChanges.set(local, txt);
          touchedLocals.add(local);
        }
        continue;
      }

      const kernelIdIn = item.kernelNodeId !== undefined ? item.kernelNodeId : (item.nodeId !== undefined && item.nodeLocalIndex === undefined && item.localNodeIndex === undefined ? item.nodeId : undefined);
      const localFromKernel = kernelIdIn !== undefined ? kernelFromLocalMap(current.localToKernel).get(kernelIdIn) : undefined;

      // Direct node-local-index / style patch entry. An explicit name the caller
      // also carries must resolve the same way as the unnamed path below:
      // known layout prop applies, structural name is Full-only, anything
      // else is an unknown slot (never silently dropped or committed).
      if (item.nodeLocalIndex !== undefined || item.localNodeIndex !== undefined || item.index !== undefined || localFromKernel !== undefined) {
        const local = item.nodeLocalIndex ?? item.localNodeIndex ?? item.index ?? localFromKernel;
        const named = slotName !== undefined && slotName !== null && String(slotName) !== '';
        const structuralName = named && (STRUCTURAL_CHANGE_NAMES.has(String(slotName)) || STRUCTURAL_CHANGE_NAMES.has(normalizeCssPropName(String(slotName))));
        const layoutNamed = named && !structuralName && isLayoutStyleProp(slotName);
        let applied = false;
        if (item.text !== undefined) {
          textChanges.set(local, String(item.text));
          touchedLocals.add(local);
          applied = true;
        }
        const stylePatch = item.style || item.styles || item.props || (isPlainObject(item.value) ? item.value : null);
        if (stylePatch) {
          for (const [k, v] of Object.entries(stylePatch)) {
            const key = normalizeCssPropName(k);
            if (!isLayoutStyleProp(key)) continue;
            propChanges.set(`${local}:${key}`, { kind: 'prop', local, key, value: v });
            touchedLocals.add(local);
            applied = true;
          }
        }
        if (!applied && layoutNamed && !stylePatch) {
          let value = item.value;
          if (!item.hasExplicitValue) value = readInstanceField(instance, slotName, item.fieldType, item.fieldIndex);
          const key = normalizeCssPropName(slotName);
          propChanges.set(`${local}:${key}`, { kind: 'prop', local, key, value });
          touchedLocals.add(local);
          applied = true;
        }
        if (named && !structuralName && !layoutNamed && !slot) {
          unknownSlots.push(String(slotName));
        } else if (!applied && stylePatch && !named) {
          for (const k of Object.keys(stylePatch)) {
            unknownSlots.push(normalizeCssPropName(String(k)));
          }
        }
        continue;
      }

      if (isLayoutStyleProp(slotName)) {
        let value = item.value;
        if (!item.hasExplicitValue) value = readInstanceField(instance, slotName, item.fieldType, item.fieldIndex);
        const local = options2.localNodeIndex !== undefined ? options2.localNodeIndex
          : (options2.nodeLocalIndex !== undefined ? options2.nodeLocalIndex
            : (options2.defaultLocalIndex !== undefined ? options2.defaultLocalIndex : 0));
        propChanges.set(`${local}:${normalizeCssPropName(slotName)}`, { kind: 'prop', local, key: normalizeCssPropName(slotName), value });
        touchedLocals.add(local);
      } else if (item.text !== undefined) {
        if (slotName && !STRUCTURAL_CHANGE_NAMES.has(String(slotName)) && !STRUCTURAL_CHANGE_NAMES.has(normalizeCssPropName(String(slotName)))) {
          unknownSlots.push(String(slotName));
        }
        const local = options2.defaultLocalIndex || 0;
        textChanges.set(local, String(item.text));
        touchedLocals.add(local);
      } else if (slotName && !STRUCTURAL_CHANGE_NAMES.has(String(slotName)) && !STRUCTURAL_CHANGE_NAMES.has(normalizeCssPropName(String(slotName)))) {
        unknownSlots.push(String(slotName));
      }
    }

    if (options2.computed) {
      for (let i = 0; i < plan.nodes.length; i += 1) {
        const ov = Array.isArray(options2.computed) ? options2.computed[i] : (options2.computed[i] || options2.computed[plan.nodes[i].path] || options2.computed[plan.nodes[i].tag]);
        if (!ov) continue;
        for (const [k, v] of Object.entries(normalizeKernelStyle(ov, { rootPx }))) {
          propChanges.set(`${i}:${k}`, { kind: 'prop', local: i, key: k, value: v });
          touchedLocals.add(i);
        }
      }
    }

    void collector;
    const rawOps = explicitOps.slice();
    const nextStyles = current.nodeStyles.map((s) => ({ ...s }));
    const nextTexts = current.nodeTextBundles.slice();
    const nextStyleIds = current.styleIdsByNode.slice();
    const nextTextRefs = current.textRefsByNode.slice();
    let nextStyleId = current.nextStyleId;
    let nextTextId = current.nextTextId;

    for (const [, change] of propChanges) {
      const { local, key, value } = change;
      const kernelId = current.localToKernel.get(local);
      if (!kernelId) continue;
      const nextStyle = { ...(nextStyles[local] || {}) };
      const formatted = formatStyleValue(key, value, rootPx);
      if (formatted === undefined) delete nextStyle[key];
      else nextStyle[key] = formatted;
      const prevStyle = current.nodeStyles[local] || {};
      if (styleContentKey(prevStyle) === styleContentKey(nextStyle)) {
        nextStyles[local] = nextStyle;
        continue;
      }
      if (forceNeedsFullReason) {
        nextStyles[local] = nextStyle;
        continue;
      }
      nextStyles[local] = nextStyle;
      const styleId = nextStyleId++;
      rawOps.push({ op: 'UpsertStyle', styleId, style: nextStyle });
      rawOps.push({ op: 'SetStyle', nodeId: kernelId, styleId });
      nextStyleIds[local] = styleId;
      touchedLocals.add(local);
    }

    for (const [local, txt] of textChanges) {
      const kernelId = current.nodeIdsByLocal ? current.nodeIdsByLocal.get(local) : current.localToKernel.get(local);
      if (!kernelId) continue;
      const style = nextStyles[local] || {};
      const bundle = buildTextBundle({ text: txt, style }, { fontMetricsProvider: options.fontMetricsProvider, metricsRev, rootPx, node: plan.nodes[local] });
      const prevBundle = current.nodeTextBundles && current.nodeTextBundles[local];
      nextTexts[local] = bundle;
      if (prevBundle && textContentKey(prevBundle) === textContentKey(bundle)) continue;
      if (forceNeedsFullReason) {
        textChanges.set(local, txt);
        continue;
      }
      const textId = nextTextId++;
      rawOps.push({ op: 'UpsertText', textId, bundle });
      rawOps.push({ op: 'SetText', nodeId: kernelId, textRef: textId });
      nextTextRefs[local] = textId;
      touchedLocals.add(local);
    }

    if (forceNeedsFullReason) {
      return {
        needsFull: true,
        reason: forceNeedsFullReason,
        ops: [],
        rawOps: [],
        unknownSlots,
        touchedLocals: Array.from(touchedLocals).sort((a, b) => a - b),
        next: {
          nodeStyles: nextStyles,
          nodeTextBundles: nextTexts,
          styleIdsByNode: current.styleIdsByNode.slice(),
          textRefsByNode: current.textRefsByNode.slice(),
          nextStyleId: current.nextStyleId,
          nextTextId: current.nextTextId,
        },
      };
    }

    const ops = normalizeDeltaOps(rawOps);
    return {
      needsFull: false,
      ops,
      rawOps,
      unknownSlots,
      touchedLocals: Array.from(touchedLocals).sort((a, b) => a - b),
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
  for (const [local, kernel] of localToKernel) map.set(kernel, local);
  return map;
}

function resolvePathToKernelId(plan, path) {
  if (typeof path !== 'string') return undefined;
  const m = /^r(\d+)((?:\.\d+)*)$/.exec(path);
  if (!m) return undefined;
  let local = plan.rootLocalIndices[Number(m[1])];
  if (local === undefined) return undefined;
  if (m[2]) {
    for (const part of m[2].slice(1).split('.')) {
      local = plan.nodes[local]?.childLocalIndices[Number(part)];
      if (local === undefined) return undefined;
    }
  }
  return local + 1;
}

function isLk2OpcodeName(op) {
  return typeof op === 'string' && Object.prototype.hasOwnProperty.call(LK2_OPCODES, op.replace(/[_-\s]/g, '').toUpperCase()) || LK2_OPCODES[op] !== undefined;
}

/**
 * Builds a complete LK2 Full descriptor from an explicit committed state snapshot
 * ({ nodeStyles, nodeTextBundles, slotValues }) rather than template initial defaults.
 * Also remaps { kind:'element', nodeId } inline references from prior kernel NodeIds to current nodeIds.
 */
export function buildFullDescriptorFromState(templateContext, stateSnapshot, context = {}, options = {}) {
  const plan = templateContext.plan || templateContext;
  const rootPx = context.rootPx !== undefined ? context.rootPx : (options.rootPx || 16);
  const metricsRev = context.metricsRev !== undefined ? context.metricsRev : 0;
  const oldKernelIds = context.oldNodeIds || context.previousNodeIds || null;
  const oldToNewId = new Map();
  if (oldKernelIds) {
    for (let i = 0; i < oldKernelIds.length; i += 1) {
      const ni = context.nodeIds ? context.nodeIds[i] : i + 1;
      oldToNewId.set(oldKernelIds[i], ni);
    }
  }

  const stylesMap = new Map();
  const textsMap = new Map();
  const stylesArr = [];
  const textsArr = [];
  let nextStyleId = 1;
  let nextTextId = 1;

  const internStyle = (style) => {
    const norm = normalizeKernelStyle(style || {}, { rootPx });
    const key = styleContentKey(norm);
    let id = stylesMap.get(key);
    if (!id) { id = nextStyleId++; stylesMap.set(key, id); stylesArr.push({ id, style: norm }); }
    return id;
  };

  const remapBundle = (bundle) => {
    if (!bundle) return null;
    if (!Array.isArray(bundle.inline) || bundle.inline.length === 0) return bundle;
    let changed = false;
    const inline = bundle.inline.map((e) => {
      if (e && e.kind === 'element' && oldToNewId.has(e.nodeId)) {
        changed = true;
        return { kind: 'element', nodeId: oldToNewId.get(e.nodeId) };
      }
      return e;
    });
    return changed ? { ...bundle, inline } : bundle;
  };

  const internText = (bundle) => {
    const b = remapBundle(bundle) || { text: '', inline: null, textMetrics: null, fontMetrics: null, metricsRev };
    const key = textContentKey(b);
    let id = textsMap.get(key);
    if (!id) { id = nextTextId++; textsMap.set(key, id); textsArr.push({ id, bundle: b }); }
    return { id, bundle: b };
  };

  const styleIdsByNode = new Array(plan.nodes.length);
  const textRefsByNode = new Array(plan.nodes.length);
  const nodeTextBundles = new Array(plan.nodes.length).fill(null);
  const nodeStyles = new Array(plan.nodes.length);
  const nodeRecords = [];

  for (let i = 0; i < plan.nodes.length; i += 1) {
    const node = plan.nodes[i];
    const style = normalizeKernelStyle(stateSnapshot.nodeStyles[i] || {}, { rootPx });
    nodeStyles[i] = style;
    const rawBundle = stateSnapshot.nodeTextBundles[i] || null;
    const kernelId = (context.nodeIds && context.nodeIds[i] !== undefined) ? context.nodeIds[i] : i + 1;
    styleIdsByNode[i] = internStyle(style);
    const it = internText(rawBundle);
    textRefsByNode[i] = it.id;
    nodeTextBundles[i] = rawBundle ? it.bundle : null;
    void kernelId;

    const parentLocal = node.parentLocalIndex;
    let parentKernelId = null;
    if (parentLocal !== null) {
      parentKernelId = (context.nodeIds && context.nodeIds[parentLocal] !== undefined) ? context.nodeIds[parentLocal] : parentLocal + 1;
    }
    const rec = {
      id: kernelId,
      parentId: parentKernelId,
      order: node.order || 0,
      styleId: styleIdsByNode[i],
      textRef: textRefsByNode[i],
      tag: node.tag || 'div',
      colSpan: node.colSpan || 1,
      rowSpan: node.rowSpan || 1,
    };
    if (node.intrinsic) rec.intrinsic = node.intrinsic;
    if (node.firstLine) rec.firstLine = node.firstLine;
    if (node.transformContainingBlock) rec.transformContainingBlock = true;
    nodeRecords.push(rec);
  }

  const rootIds = plan.rootLocalIndices.map((li) => {
    if (context.nodeIds && context.nodeIds[li] !== undefined) return context.nodeIds[li];
    return li + 1;
  });

  const descriptor = {
    viewport: context.viewport,
    roots: rootIds,
    styles: stylesArr,
    texts: textsArr,
    nodes: nodeRecords,
  };
  if (context.treeKey || options.treeKey) descriptor.treeKey = context.treeKey || options.treeKey;
  if (context.flags !== undefined) descriptor.flags = context.flags;
  if (options.flags !== undefined && descriptor.flags === undefined) descriptor.flags = options.flags;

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
  const copy = new Uint8Array(templateBytes);
  const descriptors = [];
  const list = Array.isArray(slots) ? slots : Array.from(slots || []);
  for (let i = 0; i < list.length; i += 1) {
    const raw = list[i];
    const localIndex = localIndices ? localIndices[i] : (raw.localIndex ?? i);
    const desc = { localIndex, nodeIdOffset: raw.nodeIdOffset };
    const lp = raw.localParentIndex;
    if (lp === null || lp === undefined || lp === -1 || lp === U32_NONE) {
      desc.localParentIndex = null;
    } else {
      desc.localParentIndex = lp;
    }
    if (raw.parentIdOffset !== undefined && raw.parentIdOffset !== null && raw.parentIdOffset !== -1) {
      desc.parentIdOffset = raw.parentIdOffset;
    }
    descriptors.push(desc);
  }
  patchNodeIds(copy, nodeBaseId, descriptors);
  return copy;
}

export { LK2_OPCODES };
