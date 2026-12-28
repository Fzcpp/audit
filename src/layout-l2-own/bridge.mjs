import {
  AUDIT_STATUS_OK,
  AUDIT_STATUS_RESYNC,
  AUDIT_STATUS_PROTOCOL_ERROR,
} from '../../kernel/session.mjs';
import { LK2_OPCODES } from '../lk2/frame.mjs';
import { createLayoutScheduler } from '../layout-scheduler/scheduler.mjs';
import { buildTemplatePlan } from '../layout-l2/descriptor.mjs';
import { buildGeometryStore, makeRect, syncGeometryTableFromSoA } from '../layout-l2/geometry-sync.mjs';
import {
  applyLk2OpsToModel,
  applyRawPatchToModel,
  applySlotChangesToModel,
  buildAuditDeltaPatch,
  buildModelFromInput,
  classifyPatchOpItem,
  containsExplicitInvalidate,
  createUnsupportedPatchInputError,
  extractDirectNodeChange,
  isStructuralInput,
  cloneModel,
  isLk2OpsList,
  isPlainObject,
  isRawPatchOpsList,
  isSlotChangeItem,
  isSlotChangeList,
  normalizeSlotItems,
  normalizeViewportInput,
  serializeModelToDescriptor,
} from './descriptor.mjs';
import {
  isLayoutStyleProp,
  isPaintOnlyStyleProp,
  normalizeCssPropName,
} from './style.mjs';
export { buildLk2FullForOracle } from './descriptor.mjs';

export { AUDIT_STATUS_OK, AUDIT_STATUS_RESYNC, AUDIT_STATUS_PROTOCOL_ERROR };

export const DEFAULT_OWN_TREE_KEY_PREFIX = 'own:l2:';
export const DEFAULT_VIEWPORT = Object.freeze({ width: 800, height: 600, dpr: 1 });

function safeCoordNumber(value) {
  try {
    return typeof value === 'bigint' ? NaN : Number(value);
  } catch {
    return NaN;
  }
}

function safeCoordFinite(value, fallback) {
  const raw = safeCoordNumber(value);
  if (!Number.isFinite(raw)) return fallback;
  const rounded = Math.fround(raw === 0 ? 0 : raw);
  return Number.isFinite(rounded) ? rounded : fallback;
}

function isRuntimeHandle(value) {
  return Boolean(value && typeof value === 'object' && value.store && Number.isInteger(value.slotId));
}

function isAuditPatchShape(value) {
  if (Array.isArray(value)) {
    if (isLk2OpsList(value)) return true;
    if (isRawPatchOpsList(value)) return true;
    return value.some((item) => classifyPatchOpItem(item) === 'raw' || classifyPatchOpItem(item) === 'unknown');
  }
  if (!isPlainObject(value)) return false;
  if (value.nodes !== undefined || value.remove !== undefined || value.removeKeys !== undefined || value.node !== undefined) return true;
  if (value.ops !== undefined && !isFieldPropOps(value.ops)) return true;
  if (value.forceFull === true || value.needsFull === true || value.full !== undefined || value.descriptor !== undefined) return true;
  if (value.viewport !== undefined && value.changedSlots === undefined && value.slots === undefined) return true;
  return false;
}

function looksLikeSlotChangeList(value) {
  return isSlotChangeList(value);
}

function normalizeSlotInputForEntry(entry, input) {
  let raw = input;
  if (isPlainObject(raw)) {
    if (raw.changedSlots !== undefined) raw = raw.changedSlots;
    else if (raw.slots !== undefined) raw = raw.slots;
    else if (raw.stylePatches !== undefined) raw = raw.stylePatches;
    else if (raw.fields !== undefined) raw = raw.fields;
  }
  if (raw === null || raw === undefined) return [];
  if (typeof raw === 'string' || typeof raw === 'number' || Array.isArray(raw) || isPlainObject(raw)) {
    const rawList = Array.isArray(raw) ? raw : null;
    if (rawList) {
      for (let i = 0; i < rawList.length; i += 1) {
        const src = rawList[i];
        if (src == null || typeof src === 'string' || typeof src === 'number') continue;
        if (Array.isArray(src)) {
          if (src.length >= 2 && (typeof src[0] === 'string' || typeof src[0] === 'number')) continue;
          throw createUnsupportedPatchInputError(`unrecognized tuple slot item at index ${i}`, 'UNRECOGNIZED_SLOT_CHANGE', { index: i, item: src });
        }
        if (!isPlainObject(src)) {
          throw createUnsupportedPatchInputError(`unrecognized slot change item at index ${i}`, 'UNRECOGNIZED_SLOT_CHANGE', { index: i, item: src });
        }
        const cls = classifyPatchOpItem(src);
        if (cls === 'lk2' || cls === 'raw' || cls === 'field-prop' || cls === 'unknown' || cls === 'invalid') {
          throw createUnsupportedPatchInputError(`slot change item at index ${i} is not a slot change (classification=${cls})`, cls === 'unknown' ? 'UNKNOWN_PATCH_OP' : 'UNRECOGNIZED_SLOT_CHANGE', { index: i, item: src });
        }
        if (src.op !== undefined && typeof src.op === 'string' && src.op !== 'style' && src.op !== 'setStyle' && src.op !== 'setText' && src.op !== 'text') {
          throw createUnsupportedPatchInputError(`unsupported slot item op '${src.op}' at index ${i}`, 'UNKNOWN_PATCH_OP', { index: i, item: src });
        }
      }
    }
  } else {
    throw createUnsupportedPatchInputError(`unsupported changedSlots container of type ${typeof raw}`, 'UNRECOGNIZED_SLOT_CHANGE', { input: raw });
  }

  const items = normalizeSlotItems(raw);
  const slotDefs = (entry && entry.slotDefs) || [];
  const slotByName = new Map(slotDefs.map((s) => [s.name, s]));
  for (let i = 0; i < items.length; i += 1) {
    const it = items[i];
    if (!isPlainObject(it)) {
      throw createUnsupportedPatchInputError(`unrecognized normalized slot item at index ${i}`, 'UNRECOGNIZED_SLOT_CHANGE', { index: i, item: it });
    }
    if (isLk2OpsList([it]) || !isSlotChangeItem(it)) {
      throw createUnsupportedPatchInputError(`item at index ${i} is not a recognized slot change (classification=${classifyPatchOpItem(it)})`, 'UNRECOGNIZED_SLOT_CHANGE', { index: i, item: it });
    }
    const slotName = it.name || it.slotName;
    const matchedSlot = slotName ? slotByName.get(slotName) : null;
    const propName = it.prop || (it.property && !slotName ? it.property : undefined) || slotName;
    const hasExplicitStyle = Boolean(it.style || it.styles || it.props || (it.value && isPlainObject(it.value) && !it.prop && !slotName) || it.text !== undefined);
    const isTextSlotName = slotName === 'text' || slotName === '#text';
    const isPropSlotName = Boolean(propName && (isLayoutStyleProp(propName) || isPaintOnlyStyleProp(propName) || normalizeCssPropName(propName) === 'opacity' || isTextSlotName));
    const isStructuralSlotFlag = Boolean(it.needsFull || it.forceFull || it.kind === 'structure' || it.kind === 'tag' || it.kind === 'intrinsic' || (Array.isArray(it.ops) && it.ops.length > 0));
    if (!matchedSlot && !hasExplicitStyle && !isPropSlotName && !isStructuralSlotFlag) {
      throw createUnsupportedPatchInputError(`slot change item at index ${i} does not match any known slot or style prop (slot='${String(slotName ?? '')}')`, 'UNKNOWN_SLOT', { index: i, item: it });
    }
    if (!matchedSlot && (it.value !== undefined || it.newValue !== undefined) && !isPropSlotName && !isTextSlotName && !(it.value && isPlainObject(it.value)) && !it.needsFull && !it.forceFull) {
      throw createUnsupportedPatchInputError(`slot change item at index ${i} supplies value without a matching slot or CSS property`, 'UNKNOWN_SLOT', { index: i, item: it });
    }
  }
  return items;
}

function hasStructuralModelDiff(prevModel, nextModel) {
  if (!prevModel || !nextModel) return false;
  if (prevModel.nodes.size !== nextModel.nodes.size) return true;
  for (const [key, nextNode] of nextModel.nodes) {
    const prevNode = prevModel.nodes.get(key);
    if (!prevNode) return true;
    const pa = prevNode.parentKey === undefined ? null : prevNode.parentKey;
    const pb = nextNode.parentKey === undefined ? null : nextNode.parentKey;
    if (pa !== pb) return true;
  }
  const prevOrder = prevModel.orderedKeys || prevModel.order || [];
  const nextOrder = nextModel.orderedKeys || nextModel.order || [];
  return prevOrder.join('\u001f') !== nextOrder.join('\u001f');
}

function looksLikeSlotChangeObject(value) {
  if (!isPlainObject(value)) return false;
  if (value.changedSlots !== undefined || value.slots !== undefined || value.stylePatches !== undefined) return true;
  if (isAuditPatchShape(value) || value.ops !== undefined) return false;
  return true;
}

function isFieldPropOps(ops) {
  if (!Array.isArray(ops) || ops.length === 0) return false;
  return ops.every((op) => isPlainObject(op) && (typeof op.prop === 'string' || typeof op.property === 'string') && !op.op);
}

function fieldPropOpsToSlotItems(ops) {
  return ops.map((op) => {
    const hasLocalIndex = op.nodeLocalIndex !== undefined || op.localNodeIndex !== undefined || op.targetLocalIndex !== undefined;
    return {
      name: op.prop || op.property,
      value: op.value !== undefined ? op.value : op.newValue,
      hasExplicitValue: true,
      ...(op.nodeLocalIndex !== undefined ? { nodeLocalIndex: op.nodeLocalIndex } : {}),
      ...(op.localNodeIndex !== undefined ? { localNodeIndex: op.localNodeIndex } : {}),
      ...(op.targetLocalIndex !== undefined ? { targetLocalIndex: op.targetLocalIndex } : {}),
      ...(op.index !== undefined && !hasLocalIndex ? { index: op.index } : {}),
      ...(op.nodeId !== undefined && op.nodeLocalIndex === undefined && op.localNodeIndex === undefined ? { nodeId: op.nodeId } : {}),
      ...(op.kernelNodeId !== undefined && !hasLocalIndex ? { kernelNodeId: op.kernelNodeId } : {}),
      ...(op.key !== undefined && !hasLocalIndex ? { key: op.key } : {}),
      ...(op.nodeKey !== undefined && !hasLocalIndex ? { nodeKey: op.nodeKey } : {}),
      ...(op.id !== undefined && !hasLocalIndex ? { id: op.id } : {}),
    };
  });
}

function onlyPaintPropOps(ops) {
  if (!Array.isArray(ops) || ops.length === 0) return false;
  return ops.every((op) => isPlainObject(op) && typeof (op.prop || op.property) === 'string' && isPaintOnlyStyleProp(op.prop || op.property));
}

function assertPaintPropOpsTargetExisting(entry, ops) {
  const ordered = (entry.model && (entry.model.orderedKeys || entry.model.order)) || [];
  const model = entry.model || null;
  // Per-field namespaces: kernelNodeId resolves only through the kernel-id map
  // (keyById / idByKey); every other addressing field resolves through the model-key
  // space (nodes / keyById / numeric-string id). A same-valued key in the wrong
  // namespace must not count as existing.
  const resolveKernelRef = (ref) => {
    if (!model) return undefined;
    if (model.keyById && model.keyById.has(ref)) return model.keyById.get(ref);
    if (typeof ref === 'string' && /^\d+$/.test(ref) && model.keyById && model.keyById.has(Number(ref))) return model.keyById.get(Number(ref));
    if (model.idByKey) {
      for (const [k, id] of model.idByKey) if (id === ref || Number(id) === Number(ref)) return k;
    }
    return undefined;
  };
  const resolveModelRef = (ref) => {
    if (!model) return undefined;
    if (model.nodes && model.nodes.has(ref)) return ref;
    if (model.keyById && model.keyById.has(ref)) return model.keyById.get(ref);
    if (typeof ref === 'string' && /^\d+$/.test(ref) && model.keyById && model.keyById.has(Number(ref))) return model.keyById.get(Number(ref));
    return undefined;
  };
  ops.forEach((op, index) => {
    const localRaw = op.nodeLocalIndex ?? op.localNodeIndex ?? op.targetLocalIndex ?? (op.index !== undefined && op.index !== null ? op.index : undefined);
    if (localRaw !== undefined && localRaw !== null && localRaw !== '') {
      const local = Number(localRaw);
      if (!Number.isInteger(local) || local < 0 || local >= ordered.length) {
        throw createUnsupportedPatchInputError(`paint-only prop op at ops[${index}] references missing local node index ${String(localRaw)} (node does not exist)`, 'MISSING_NODE_REF', { index, ref: localRaw });
      }
      return;
    }
    let addressRef;
    let addressField = '';
    if (op.kernelNodeId !== undefined && op.kernelNodeId !== null) { addressRef = op.kernelNodeId; addressField = 'kernelNodeId'; }
    else if (op.key !== undefined && op.key !== null) { addressRef = op.key; addressField = 'key'; }
    else if (op.nodeKey !== undefined && op.nodeKey !== null) { addressRef = op.nodeKey; addressField = 'nodeKey'; }
    else if (op.nodeId !== undefined && op.nodeId !== null) { addressRef = op.nodeId; addressField = 'nodeId'; }
    else if (op.id !== undefined && op.id !== null) { addressRef = op.id; addressField = 'id'; }
    if (addressField !== '') {
      let exists = false;
      if (model) {
        const resolvedKey = addressField === 'kernelNodeId' ? resolveKernelRef(addressRef) : resolveModelRef(addressRef);
        exists = resolvedKey !== undefined && resolvedKey !== null && ordered.includes(resolvedKey);
      }
      if (!exists) {
        throw createUnsupportedPatchInputError(`paint-only prop op at ops[${index}] references missing node ${String(addressRef)} (node does not exist)`, 'MISSING_NODE_REF', { index, ref: addressRef, key: addressField });
      }
    }
  });
}

function createBridgeSoa(capacity = 64) {
  const cap = Math.max(16, capacity | 0);
  return {
    capacity: cap,
    boxCount: 0,
    stride: 4,
    boxIds: new Uint32Array(cap),
    boxRect: new Float32Array(cap * 4),
    boxFlags: new Uint8Array(cap),
    boxDirtyStamp: new Uint32Array(cap),
    boxContent: new Float32Array(cap * 4),
    removedIds: new Uint32Array(cap),
    removedCount: 0,
    frameStamp: 0,
    fullSnapshot: true,
    flags: 1,
    status: 0,
    nodeIds: new Uint32Array(cap),
    nodeKeys: [],
    x: new Float32Array(cap),
    y: new Float32Array(cap),
    w: new Float32Array(cap),
    h: new Float32Array(cap),
    contentX: new Float32Array(cap),
    contentY: new Float32Array(cap),
    contentW: new Float32Array(cap),
    contentH: new Float32Array(cap),
    baselineY: new Float32Array(cap),
    lineCount: new Uint32Array(cap),
    flagsPerBox: new Uint32Array(cap),
    raw: new Float32Array(cap * 12),
  };
}

function ensureBridgeSoaCapacity(soa, needed) {
  if (needed <= soa.capacity) return;
  let nextCap = soa.capacity;
  while (nextCap < needed) nextCap *= 2;
  const grow = (arr, scale = 1) => {
    const next = new arr.constructor(nextCap * scale);
    next.set(arr);
    return next;
  };
  soa.boxIds = grow(soa.boxIds);
  soa.boxRect = grow(soa.boxRect, 4);
  soa.boxFlags = grow(soa.boxFlags);
  soa.boxDirtyStamp = grow(soa.boxDirtyStamp);
  soa.boxContent = grow(soa.boxContent, 4);
  soa.removedIds = grow(soa.removedIds);
  soa.nodeIds = grow(soa.nodeIds);
  soa.x = grow(soa.x);
  soa.y = grow(soa.y);
  soa.w = grow(soa.w);
  soa.h = grow(soa.h);
  soa.contentX = grow(soa.contentX);
  soa.contentY = grow(soa.contentY);
  soa.contentW = grow(soa.contentW);
  soa.contentH = grow(soa.contentH);
  soa.baselineY = grow(soa.baselineY);
  soa.lineCount = grow(soa.lineCount);
  soa.flagsPerBox = grow(soa.flagsPerBox);
  soa.raw = grow(soa.raw, 12);
  soa.capacity = nextCap;
}

function getSessionStatsSafe(session) {
  try {
    if (session && session.stats && typeof session.stats === 'object') return session.stats;
  } catch {}
  return null;
}

function sessionInfoSafe(session, treeKey) {
  try {
    if (session && typeof session.sessionInfo === 'function') return session.sessionInfo(treeKey);
  } catch {}
  return null;
}

function sessionHasTreeSafe(session, treeKey) {
  try {
    if (session && typeof session.hasTree === 'function') return Boolean(session.hasTree(treeKey));
  } catch {}
  return true;
}

function countInputNodes(input) {
  if (!input) return 1;
  if (Array.isArray(input)) return Math.max(1, input.length);
  if (input.nodes && Array.isArray(input.nodes) && input.nodes.length > 0) return input.nodes.length;
  for (const key of ['skeleton', 'root', 'tree']) {
    if (input[key]) return countTreeNodes(Array.isArray(input[key]) ? input[key] : [input[key]]);
  }
  if (input.tag || input.tagName || input.children) return countTreeNodes([input]);
  return 1;
}

function countTreeNodes(list) {
  let n = 0;
  for (const item of list || []) {
    n += 1;
    const kids = item && (item.children || item.childNodes);
    if (Array.isArray(kids)) n += countTreeNodes(kids);
  }
  return n;
}

export function createOwnKernelLayoutBridge(options = {}) {
  const opts = isPlainObject(options) ? options : {};
  const session = opts.session || opts.kernelSession || opts.auditSession;
  if (!session || typeof session.mountTree !== 'function' || typeof session.updateDelta !== 'function') {
    throw new TypeError('createOwnKernelLayoutBridge: options.session (AuditKernelSession with mountTree and updateDelta) is required');
  }

  const defaultViewport = normalizeViewportInput(opts.viewport || DEFAULT_VIEWPORT);
  const defaultRootPx = opts.rootPx !== undefined ? Number(opts.rootPx) : 16;
  const metricsRevSource = opts.metricsRev;
  const fontMetricsProvider = opts.fontMetricsProvider || null;
  const onFallback = typeof opts.onFallback === 'function' ? opts.onFallback : null;
  const strictErrors = opts.strictErrors === true;
  const treeKeyPrefix = typeof opts.treeKeyPrefix === 'string' && opts.treeKeyPrefix.length > 0
    ? opts.treeKeyPrefix
    : DEFAULT_OWN_TREE_KEY_PREFIX;
  const ownsSession = opts.ownsSession === true;
  let logicalClock = 0;
  const nowFn = typeof opts.now === 'function' ? opts.now : () => { logicalClock += 1; return logicalClock; };

  const instances = new Map();
  const treeKeyToInstanceId = new Map();
  const templatePlanCache = new Map();
  const dirtyMetadata = new Map();
  let treeSeq = 0;

  const metrics = {
    mountCalls: 0,
    attachFullCalls: 0,
    deltaRequests: 0,
    deltaApplied: 0,
    deltaKernelCalls: 0,
    kernelDeltaCalls: 0,
    kernelFullCalls: 0,
    fullFallbacks: 0,
    localFullCalls: 0,
    fullFailures: 0,
    resyncCount: 0,
    resyncRecoveredCount: 0,
    skippedKernelCount: 0,
    g0Translations: 0,
    detachCalls: 0,
  };

  function getMetricsRev() {
    if (typeof metricsRevSource === 'function') return Number(metricsRevSource()) || 0;
    if (metricsRevSource !== undefined) return Number(metricsRevSource) || 0;
    return 0;
  }

  function getSlotDefsFor(templateInput, explicitSlots) {
    if (Array.isArray(explicitSlots) && explicitSlots.length > 0) return explicitSlots;
    if (!templateInput || typeof templateInput !== 'object') return [];
    try {
      if (templatePlanCache.has(templateInput)) return templatePlanCache.get(templateInput).slotList || [];
      const plan = buildTemplatePlan(templateInput);
      templatePlanCache.set(templateInput, plan);
      return plan.slotList || [];
    } catch {
      return Array.isArray(explicitSlots) ? explicitSlots : [];
    }
  }

  function resolveTemplateInput(ref) {
    if (ref === undefined || ref === null) return null;
    if (typeof ref === 'string') {
      if (opts.registry) {
        const reg = opts.registry;
        if (typeof reg.get === 'function') { const r = reg.get(ref); if (r) return r; }
        if (typeof reg.getTemplate === 'function') { const r = reg.getTemplate(ref); if (r) return r; }
      }
      if (Array.isArray(opts.templates)) {
        const found = opts.templates.find((t) => t && (t.templateId === ref || t.id === ref));
        if (found) return found;
      }
      return null;
    }
    return ref;
  }

  function templateToBuildInput(templateInput) {
    if (templateInput == null || typeof templateInput === 'string') return { nodes: [{ tag: 'div' }] };
    return templateInput;
  }

  function isTreeKeyUsedByOther(entry, key) {
    for (const other of instances.values()) {
      if (other !== entry && !other.detached && other.treeKey === key) return true;
    }
    return false;
  }

  function allocateTreeKey(entry, preferredKey) {
    if (opts.treeKeyPool && typeof opts.treeKeyPool.acquire === 'function') {
      const key = opts.treeKeyPool.acquire(preferredKey);
      entry.treeKey = key;
      entry.poolOwned = true;
      return key;
    }
    if (preferredKey !== undefined && preferredKey !== null && preferredKey !== '') {
      if (isTreeKeyUsedByOther(entry, preferredKey)) {
        const err = new Error(`own-l2 bridge: treeKey '${String(preferredKey)}' already owned by another live bridge instance`);
        err.code = 'TREE_KEY_IN_USE';
        throw err;
      }
      entry.treeKey = preferredKey;
      entry.poolOwned = false;
      return entry.treeKey;
    }
    const idPart = String(entry.instanceId).replace(/[^\w.-]/g, '_');
    let candidate = `${treeKeyPrefix}${idPart}`;
    while (isTreeKeyUsedByOther(entry, candidate) || sessionHasTreeSafe(session, candidate)) {
      treeSeq += 1;
      candidate = `${treeKeyPrefix}${idPart}:${treeSeq}`;
    }
    entry.treeKey = candidate;
    entry.poolOwned = false;
    return candidate;
  }

  function releaseTreeKey(entry) {
    if (opts.treeKeyPool && entry.poolOwned && typeof opts.treeKeyPool.release === 'function') {
      try { opts.treeKeyPool.release(entry.treeKey); } catch {}
    }
    entry.poolOwned = false;
    if (entry.treeKey !== null && entry.treeKey !== undefined && treeKeyToInstanceId.get(entry.treeKey) === entry.instanceId) {
      treeKeyToInstanceId.delete(entry.treeKey);
    }
  }

  function resolveEntry(ref) {
    if (ref === undefined || ref === null) return null;
    let key = ref;
    if (typeof ref === 'object') {
      try {
        if (ref.instanceId !== undefined) key = ref.instanceId;
        else if (ref.treeKey !== undefined) key = ref.treeKey;
        else if (ref.id !== undefined) key = ref.id;
      } catch {
        return null;
      }
    }
    if (instances.has(key) && !instances.get(key).detached) return instances.get(key);
    if (treeKeyToInstanceId.has(key)) {
      const id = treeKeyToInstanceId.get(key);
      if (instances.has(id) && !instances.get(id).detached) return instances.get(id);
    }
    for (const entry of instances.values()) {
      if (!entry.detached && entry.treeKey === key) return entry;
    }
    return null;
  }

  function requireEntry(ref) {
    const entry = resolveEntry(ref);
    if (!entry || entry.detached) {
      let id = ref;
      if (ref && typeof ref === 'object') {
        try { id = ref.instanceId ?? ref.treeKey ?? ref.id; } catch { id = '[unreadable ref]'; }
      }
      let label;
      try { label = String(id); } catch { label = '[unprintable id]'; }
      throw new Error(`own-l2 bridge: unknown or detached instanceId/treeKey ${label}`);
    }
    return entry;
  }

  function firstLiveEntry() {
    for (const entry of instances.values()) if (!entry.detached) return entry;
    return null;
  }

  function writeSchedulerAbsolute(entry) {
    // Geometry fields on schedulerRecord are owned by LayoutScheduler._applyKernelBoxes.
    // Only read originX/Y back so bridge geometry stays consistent with M28 origin commits.
    const rec = entry.schedulerRecord;
    if (!rec) return;
    if (Number.isFinite(rec.originX)) entry.originX = rec.originX;
    if (Number.isFinite(rec.originY)) entry.originY = rec.originY;
  }

  function buildBridgeSoaFromKernel(entry, res, isFullKind, removalMeta = null) {
    const kSoa = res && res.boxesSoA;
    const count = kSoa && typeof kSoa.boxCount === 'number' ? kSoa.boxCount : (res && res.boxCount) || 0;
    const needed = Math.max(64, count + 16);
    if (!entry.soa) entry.soa = createBridgeSoa(needed);
    const soa = entry.soa;
    ensureBridgeSoaCapacity(soa, needed);

    const prevLiveIds = removalMeta && Array.isArray(removalMeta.prevLiveIds) ? removalMeta.prevLiveIds : (isFullKind ? [] : entry.nodeIds.slice());
    const prevLiveKeys = removalMeta && Array.isArray(removalMeta.prevLiveKeys) ? removalMeta.prevLiveKeys : null;

    soa.frameStamp += 1;
    soa.fullSnapshot = Boolean(isFullKind);
    soa.flags = isFullKind ? 1 : 0;
    soa.status = res && res.status !== undefined ? res.status : 0;
    soa.boxCount = count;

    // Compute exact removed bridge nodeIds from previous live list vs current surviving list.
    const currentLiveIdSet = new Set(entry.nodeIds.slice(0, entry.nodeCount !== undefined ? entry.nodeCount : entry.orderedKeys.length));
    const removedIds = [];
    const removedSet = new Set();
    if (prevLiveIds.length > 0) {
      for (let i = 0; i < prevLiveIds.length; i += 1) {
        const id = prevLiveIds[i];
        if (!currentLiveIdSet.has(id) && !removedSet.has(id)) {
          removedSet.add(id);
          removedIds.push(id);
        }
      }
    } else if (removalMeta && Array.isArray(removalMeta.removedLocalIds)) {
      for (const id of removalMeta.removedLocalIds) {
        if (!currentLiveIdSet.has(id) && !removedSet.has(id)) {
          removedSet.add(id);
          removedIds.push(id);
        }
      }
    }
    soa.removedCount = removedIds.length;
    soa.removedIds.fill(0);
    for (let i = 0; i < removedIds.length; i += 1) soa.removedIds[i] = removedIds[i] >>> 0;
    void prevLiveKeys;

    const ordered = entry.orderedKeys || [];
    const localCount = Math.min(entry.nodeIds.length, ordered.length);
    const rootX = kSoa && count > 0 ? (Number(kSoa.x[0]) || 0) : 0;
    const rootY = kSoa && count > 0 ? (Number(kSoa.y[0]) || 0) : 0;
    soa._kernelRootX = rootX;
    soa._kernelRootY = rootY;

    soa.boxIds.fill(0);
    soa.nodeIds.fill(0);
    soa.boxDirtyStamp.fill(0);
    soa.boxFlags.fill(0);

    // Map kernel-returned rows by node key so slot i always corresponds to entry.orderedKeys[i] / entry.nodeIds[i].
    const rowByKey = new Map();
    for (let b = 0; b < count; b += 1) {
      const key = kSoa && kSoa.nodeKeys ? kSoa.nodeKeys[b] : undefined;
      rowByKey.set(key, b);
    }

    const usedRows = new Set();
    let slot = 0;
    const placedKeys = new Array(count);
    const placeRow = (b, keyForSlot, idForSlot) => {
      if (b < 0 || b >= count || usedRows.has(b) || slot >= count) return;
      usedRows.add(b);
      const s = slot;
      slot += 1;
      const realKey = kSoa && kSoa.nodeKeys ? kSoa.nodeKeys[b] : keyForSlot;
      placedKeys[s] = realKey;
      const mappedId = entry.model && entry.model.idByKey && entry.model.idByKey.has(realKey)
        ? entry.model.idByKey.get(realKey)
        : idForSlot;
      const id = Number(mappedId) >>> 0;
      const x = kSoa ? Number(kSoa.x[b]) || 0 : 0;
      const y = kSoa ? Number(kSoa.y[b]) || 0 : 0;
      const w = kSoa ? Number(kSoa.w[b]) || 0 : 0;
      const h = kSoa ? Number(kSoa.h[b]) || 0 : 0;
      const rx = Math.fround(x - rootX);
      const ry = Math.fround(y - rootY);
      const cx = kSoa ? Math.fround((Number(kSoa.contentX[b]) || 0) - rootX) : rx;
      const cy = kSoa ? Math.fround((Number(kSoa.contentY[b]) || 0) - rootY) : ry;
      const cw = kSoa ? Number(kSoa.contentW[b]) || 0 : w;
      const ch = kSoa ? Number(kSoa.contentH[b]) || 0 : h;

      soa.boxIds[s] = id;
      soa.nodeIds[s] = id;
      soa.boxRect[s * 4] = rx;
      soa.boxRect[s * 4 + 1] = ry;
      soa.boxRect[s * 4 + 2] = w;
      soa.boxRect[s * 4 + 3] = h;
      soa.boxContent[s * 4] = cx;
      soa.boxContent[s * 4 + 1] = cy;
      soa.boxContent[s * 4 + 2] = cw;
      soa.boxContent[s * 4 + 3] = ch;
      soa.boxFlags[s] = isFullKind ? 3 : 1;
      soa.boxDirtyStamp[s] = soa.frameStamp;
      soa.x[s] = x;
      soa.y[s] = y;
      soa.w[s] = w;
      soa.h[s] = h;
      soa.contentX[s] = kSoa ? Number(kSoa.contentX[b]) || 0 : 0;
      soa.contentY[s] = kSoa ? Number(kSoa.contentY[b]) || 0 : 0;
      soa.contentW[s] = cw;
      soa.contentH[s] = ch;
      soa.baselineY[s] = kSoa ? Number(kSoa.baselineY[b]) || 0 : 0;
      soa.lineCount[s] = kSoa ? Number(kSoa.lineCount[b]) || 0 : 0;
      soa.flagsPerBox[s] = kSoa && kSoa.flags ? Number(kSoa.flags[b]) || 0 : 0;
      const rawBase = s * 12;
      soa.raw[rawBase] = id;
      soa.raw[rawBase + 1] = x;
      soa.raw[rawBase + 2] = y;
      soa.raw[rawBase + 3] = w;
      soa.raw[rawBase + 4] = h;
      soa.raw[rawBase + 5] = cx;
      soa.raw[rawBase + 6] = cy;
      soa.raw[rawBase + 7] = cw;
      soa.raw[rawBase + 8] = ch;
      soa.raw[rawBase + 9] = soa.baselineY[s];
      soa.raw[rawBase + 10] = soa.flagsPerBox[s];
      soa.raw[rawBase + 11] = soa.lineCount[s];
      void keyForSlot;
    };

    for (let i = 0; i < localCount && slot < count; i += 1) {
      const key = ordered[i];
      const b = rowByKey.get(key);
      if (b !== undefined && !usedRows.has(b)) placeRow(b, key, entry.nodeIds[i]);
    }
    for (let b = 0; b < count && slot < count; b += 1) {
      if (!usedRows.has(b)) {
        const key = kSoa && kSoa.nodeKeys ? kSoa.nodeKeys[b] : b;
        const nextId = slot < entry.nodeIds.length ? entry.nodeIds[slot] : (b + 1);
        placeRow(b, key, nextId);
      }
    }

    // Strict invariant: slots [0, boxCount) have unique non-zero live IDs; nodeKeys[s] is the exact kernel row key
    // whose coordinates were written into slot s (so nodeKeys[s] and x/y/w/h/s describe the same node).
    soa.nodeKeys = placedKeys;

    return soa;
  }

  function rebuildEntryIndexMaps(entry, model, preferredNodeIds = null) {
    if (preferredNodeIds && preferredNodeIds.length === (model.orderedKeys || model.order).length) {
      // Seed explicit preferred IDs into model.idByKey once if keys lack model IDs (e.g. external nodeIds spec).
      for (let i = 0; i < (model.orderedKeys || model.order).length; i += 1) {
        const k = (model.orderedKeys || model.order)[i];
        const pid = preferredNodeIds[i];
        if (pid !== undefined && Number.isInteger(Number(pid))) {
          model.idByKey.set(k, Number(pid));
          model.keyById.set(Number(pid), k);
        }
      }
      model.nextNodeId = Math.max(model.nextNodeId || 1, ...preferredNodeIds.map(Number).filter((n) => Number.isFinite(n)).map((n) => n + 1), 1);
    }
    refreshEntryNodeListFromModel(entry, model);
  }

  function refreshEntryNodeListFromModel(entry, model) {
    // Single source of truth: entry.orderedKeys and entry.nodeIds are derived from model.idByKey bijection.
    // Surviving nodes NEVER get renumbered; their stable ID in model.idByKey never changes.
    const ordered = (model.orderedKeys || model.order).slice();
    const nextNodeIds = [];
    const nextKeyToId = new Map();
    for (const key of ordered) {
      let id = model.idByKey ? model.idByKey.get(key) : undefined;
      if (id === undefined) {
        let candidate = entry.nextLocalNodeId || 1;
        while (model.keyById && model.keyById.has(candidate)) candidate += 1;
        id = candidate;
        entry.nextLocalNodeId = candidate + 1;
        if (!model.idByKey) model.idByKey = new Map();
        if (!model.keyById) model.keyById = new Map();
        model.idByKey.set(key, id);
        model.keyById.set(id, key);
      }
      nextKeyToId.set(key, id);
      nextNodeIds.push(id);
    }
    entry.nextLocalNodeId = Math.max(entry.nextLocalNodeId || 1, model.nextNodeId || 1);
    entry.orderedKeys = ordered;
    entry.keyToNodeId = nextKeyToId;
    entry.nodeIds = nextNodeIds;
    entry.nodeCount = nextNodeIds.length;
    entry.geometryTable.nodeIds = nextNodeIds.slice();
    entry.geometryTable.localIndicesByKernelId = new Map(nextNodeIds.map((id, i) => [id, i]));
    entry.kernelToLocal = new Map(nextNodeIds.map((id, i) => [id, i]));
    entry.localToKernel = new Map(nextNodeIds.map((id, i) => [i, id]));
    entry.nodeIdMapping = entry.localToKernel;
    entry.nodeBaseId = nextNodeIds.length > 0 ? nextNodeIds[0] : null;
  }

  function syncEntryGeometry(entry, soa, isFullKind) {
    const count = soa.boxCount || 0;
    const n4 = count * 4;
    if (entry.schedulerRecord) {
      entry.originX = entry.schedulerRecord.originX;
      entry.originY = entry.schedulerRecord.originY;
    }
    const t = entry.geometryTable;
    t.localRects = new Float32Array(n4);
    t.relativeRects = new Float32Array(n4);
    t.screenRects = new Float32Array(n4);
    t.nodeIds = Array.from(soa.boxIds.subarray(0, count));
    t.localIndicesByKernelId = new Map(t.nodeIds.map((id, idx) => [id, idx]));
    t.originX = entry.originX;
    t.originY = entry.originY;
    t.scrollX = entry.scrollX;
    t.scrollY = entry.scrollY;

    if (n4 > 0) {
      syncGeometryTableFromSoA(t, soa, {
        kind: isFullKind ? 'full' : 'delta',
        fullSnapshot: true,
        nodeIds: t.nodeIds,
        originX: entry.originX,
        originY: entry.originY,
        scrollX: entry.scrollX,
        scrollY: entry.scrollY,
        transforms: entry.transforms,
      });
    }
    // Defensive exact-length truncation so external geometry-sync never leaves stale tail rects.
    if (t.relativeRects.length !== n4) t.relativeRects = t.relativeRects.slice(0, n4);
    if (t.localRects.length !== n4) t.localRects = t.localRects.slice(0, n4);
    if (t.screenRects.length !== n4) t.screenRects = t.screenRects.slice(0, n4);

    entry.relativeRects = new Float32Array(t.relativeRects);
    entry.screenRects = new Float32Array(t.screenRects);
    entry.absoluteRects = new Float32Array(t.screenRects);

    bridge.syncGeometryStore(entry);
    if (bridge.geometryStore) {
      bridge.geometryStore.register(entry.instanceId, {
        nodeIds: t.nodeIds.slice(),
        table: t,
        transforms: entry.transforms,
      });
    }
  }

  function baseResultFields(entry, deltaSteps = 0, fullSteps = 0) {
    const info = sessionInfoSafe(session, entry.treeKey);
    return {
      treeKey: entry.treeKey,
      instanceId: entry.instanceId,
      sessionId: info && info.sessionId !== undefined ? info.sessionId : entry.sessionId,
      kernelDeltaCalls: metrics.kernelDeltaCalls,
      kernelFullCalls: metrics.kernelFullCalls,
      fullFallbacks: metrics.fullFallbacks,
      deltaCallsThisOp: deltaSteps,
      fullCallsThisOp: fullSteps,
    };
  }

  function geometryArrays(entry) {
    return {
      rects: new Float32Array(entry.geometryTable.relativeRects),
      relativeRects: new Float32Array(entry.geometryTable.relativeRects),
      screenRects: new Float32Array(entry.geometryTable.screenRects),
    };
  }

  function runKernelFull(entry, model, viewport, cause, isFallback, options2 = {}) {
    metrics.localFullCalls += 1;
    if (isFallback) metrics.fullFallbacks += 1;
    const vp = normalizeViewportInput(viewport || model.viewport || entry.viewport, entry.viewport);
    model.viewport = vp;
    const descriptor = serializeModelToDescriptor(model, { viewport: vp });

    const stats0 = getSessionStatsSafe(session);
    const full0 = stats0 ? stats0.fullCount : 0;
    const delta0 = stats0 ? stats0.deltaCount : 0;

    let res = null;
    let error = null;
    try {
      res = session.mountTree(entry.treeKey, descriptor);
    } catch (err) {
      error = err;
    }

    const stats1 = getSessionStatsSafe(session);
    const fullMade = stats1 ? Math.max(0, stats1.fullCount - full0) : (error ? 0 : 1);
    const deltaMade = stats1 ? Math.max(0, stats1.deltaCount - delta0) : 0;
    metrics.kernelFullCalls += fullMade;
    metrics.kernelDeltaCalls += deltaMade;
    metrics.deltaKernelCalls = metrics.kernelDeltaCalls;

    const status = error
      ? (error.status !== undefined ? error.status : (error.code === 'PROTOCOL_ERROR' ? 2 : 1))
      : (res && res.status !== undefined ? res.status : 0);
    const info = sessionInfoSafe(session, entry.treeKey);
    const live = info && typeof info.live === 'boolean' ? info.live : status === AUDIT_STATUS_OK;
    const ok = !error && status === AUDIT_STATUS_OK && live;

    if (ok) {
      if (info && info.sessionId !== undefined) entry.sessionId = info.sessionId;
      const prevModel = entry.model;
      entry.committedModel = cloneModel(model);
      entry.model = cloneModel(model);
      if (model._lk2Styles instanceof Map) entry.lk2Styles = new Map(model._lk2Styles);
      if (model._lk2Texts instanceof Map) entry.lk2Texts = new Map(model._lk2Texts);
      entry.pendingModel = null;
      entry._stagedNextModel = null;
      entry.committedViewport = vp;
      entry.viewport = vp;
      entry.needsFullPending = false;
      entry.faulted = false;
      entry.lastFullError = null;
      entry.lastFullCause = cause;
      entry.lastResult = null;

      refreshEntryNodeListFromModel(entry, model);
      if (entry.schedulerRecord && Array.isArray(entry.schedulerRecord.nodeIds)) {
        // Only align nodeIds on Full (node set may have changed structurally); do not touch rect arrays.
        entry.schedulerRecord.nodeIds = entry.nodeIds.slice();
      }
      if (!isFallback) metrics.attachFullCalls += 1;

      const soa = buildBridgeSoaFromKernel(entry, res, true);
      entry.lastKernelSoA = res ? res.boxesSoA : null;
      syncEntryGeometry(entry, soa, true);
      const base = baseResultFields(entry, deltaMade, fullMade);
      return {
        ...base,
        ok: true,
        status: 0,
        kind: 'full',
        full: true,
        delta: false,
        fullSnapshot: true,
        fallback: Boolean(isFallback),
        healed: Boolean(isFallback),
        resyncRecovered: Boolean(isFallback),
        needsFull: false,
        cause,
        reason: cause,
        kernelSteps: fullMade + deltaMade || 1,
        boxCount: soa.boxCount,
        nodeCount: entry.nodeIds.length,
        nodeIds: entry.nodeIds.slice(),
        soa,
        boxesSoA: soa,
        kernelSoA: res ? res.boxesSoA : undefined,
        lastKernelSoA: res ? res.boxesSoA : undefined,
        response: res || undefined,
        previousModel: prevModel || null,
        ...geometryArrays(entry),
      };
    }

    metrics.fullFailures += 1;
    entry.needsFullPending = true;
    entry.g0Valid = false;
    entry.model = cloneModel(model);
    entry.pendingModel = cloneModel(model);
    if (entry.schedulerRecord) entry.schedulerRecord.g0Valid = false;

    const lastErr = error || new Error(`own-l2 bridge: mountTree full failed with status=${status} on treeKey ${String(entry.treeKey)}`);
    if (!lastErr.code) lastErr.code = status === AUDIT_STATUS_PROTOCOL_ERROR ? 'PROTOCOL_ERROR' : 'RESYNC';
    lastErr.status = status;
    entry.lastFullError = lastErr;
    entry.lastFallbackReason = cause;

    const soa = entry.soa || createBridgeSoa(64);
    const failResult = {
      ...baseResultFields(entry, deltaMade, fullMade),
      ok: false,
      status: status || 1,
      kind: 'full',
      full: true,
      delta: false,
      fullSnapshot: false,
      fallback: true,
      failed: true,
      healed: false,
      needsFull: true,
      fallbackFailed: true,
      code: lastErr.code,
      message: lastErr.message || String(lastErr),
      error: lastErr,
      cause,
      reason: cause,
      kernelSteps: fullMade + deltaMade,
      boxCount: soa.boxCount || 0,
      soa,
      boxesSoA: null,
      response: res || undefined,
      ...geometryArrays(entry),
    };
    if (onFallback) {
      try { onFallback(entry.instanceId, cause, failResult, entry); } catch {}
    }
    if (strictErrors && !options2.suppressThrow) throw lastErr;
    return failResult;
  }

  function isSessionAwaitingFull(entry) {
    if (!sessionHasTreeSafe(session, entry.treeKey)) return true;
    const info = sessionInfoSafe(session, entry.treeKey);
    if (info && info.live === false) return true;
    return false;
  }

  function notifyFallback(entry, reason, res) {
    if (!onFallback) return;
    try { onFallback(entry.instanceId, reason, res, entry); } catch {}
  }

  function runDeltaWithSelfHeal(entry, kernelPatch, nextModel, viewport, meta = {}) {
    const vp = normalizeViewportInput(viewport || nextModel.viewport || entry.viewport, entry.viewport);
    nextModel.viewport = vp;
    const prevLiveIds = entry.nodeIds.slice();
    const prevLiveKeys = (entry.orderedKeys || []).slice();
    const prevLiveNodeCount = prevLiveIds.length;

    if (meta.forceFull || isSessionAwaitingFull(entry)) {
      const cause = meta.cause || (isSessionAwaitingFull(entry) ? 'session-awaiting-full' : (meta.reason || 'force-full'));
      entry.pendingModel = cloneModel(nextModel);
      const fullRes = runKernelFull(entry, nextModel, vp, cause, true);
      if (fullRes.ok) notifyFallback(entry, cause, fullRes);
      return fullRes;
    }

    const stats0 = getSessionStatsSafe(session);
    const delta0 = stats0 ? stats0.deltaCount : 0;
    const full0 = stats0 ? stats0.fullCount : 0;

    let res = null;
    let error = null;
    try {
      res = session.updateDelta(entry.treeKey, kernelPatch, { autoResync: false });
    } catch (err) {
      error = err;
    }

    const stats1 = getSessionStatsSafe(session);
    const deltaMade = stats1 ? Math.max(0, stats1.deltaCount - delta0) : (res || error ? 1 : 0);
    const fullMade1 = stats1 ? Math.max(0, stats1.fullCount - full0) : (res && res.kind === 'full' ? 1 : 0);
    metrics.kernelDeltaCalls += deltaMade;
    metrics.kernelFullCalls += fullMade1;
    metrics.deltaKernelCalls = metrics.kernelDeltaCalls;

    const status1 = error
      ? (error.status !== undefined ? error.status : (error.code === 'PROTOCOL_ERROR' ? 2 : (error.code === 'RESYNC' ? 1 : 1)))
      : (res && res.status !== undefined ? res.status : 0);
    const needsFull1 = Boolean(res && (res.needsFull === true || res.needFull === true || res.needs_full === true));
    const infoAfter = sessionInfoSafe(session, entry.treeKey);
    const liveAfter = !infoAfter || infoAfter.live !== false;
    const expectedNodeCount = (nextModel.orderedKeys || nextModel.order || []).length;
    const kernelNodeCount = infoAfter && typeof infoAfter.nodeCount === 'number'
      ? infoAfter.nodeCount
      : (res && typeof res.boxCount === 'number' ? res.boxCount : expectedNodeCount);
    const nodeCountMismatch = kernelNodeCount !== expectedNodeCount;

    const deltaOk = !error && status1 === AUDIT_STATUS_OK && !needsFull1 && liveAfter;

    if (deltaOk && (nodeCountMismatch || (res && res.kind === 'full'))) {
      // session.updateDelta escalated internally to Full on its own intermediate model (which may have
      // lost moved-out descendants during cascading remove) or node counts diverged. Never commit
      // nextModel on top of that state; re-send an authoritative clean Full from nextModel.
      entry.model = cloneModel(nextModel);
      entry.pendingModel = cloneModel(nextModel);
      entry.needsFullPending = true;
      const cause = meta.cause || (nodeCountMismatch
        ? `delta-node-count-mismatch:${kernelNodeCount}!=${expectedNodeCount}`
        : 'session-delta-escalated-full');
      const fullRes = runKernelFull(entry, nextModel, vp, cause, true);
      fullRes.healed = true;
      fullRes.fallback = false;
      fullRes.resyncRecovered = false;
      fullRes.sessionEscalatedFull = Boolean(res && res.kind === 'full');
      fullRes.nodeCountMismatch = nodeCountMismatch;
      fullRes.failedDeltaResponse = res || undefined;
      fullRes.kernelSteps = (fullRes.kernelSteps || 1) + deltaMade + fullMade1;
      fullRes.kernelDeltaCalls = metrics.kernelDeltaCalls;
      fullRes.kernelFullCalls = metrics.kernelFullCalls;
      fullRes.fullFallbacks = metrics.fullFallbacks;
      fullRes.fullCallsThisOp = fullMade1 + (fullRes.fullCallsThisOp || 0);
      fullRes.deltaCallsThisOp = deltaMade + (fullRes.deltaCallsThisOp || 0);
      fullRes.attempts = [
        { kind: res && res.kind === 'full' ? 'full' : 'delta', status: status1 },
        { kind: 'full', status: fullRes.status },
      ];
      if (fullRes.ok) {
        notifyFallback(entry, cause, fullRes);
      }
      return fullRes;
    }

    if (deltaOk) {
      refreshEntryNodeListFromModel(entry, nextModel);
      entry.committedModel = cloneModel(nextModel);
      entry.model = cloneModel(nextModel);
      if (nextModel._lk2Styles instanceof Map) entry.lk2Styles = new Map(nextModel._lk2Styles);
      if (nextModel._lk2Texts instanceof Map) entry.lk2Texts = new Map(nextModel._lk2Texts);
      entry.pendingModel = null;
      entry._stagedNextModel = null;
      entry.committedViewport = vp;
      entry.viewport = vp;
      entry.needsFullPending = false;
      metrics.deltaApplied += 1;
      const kind = res && res.kind === 'full' ? 'full' : 'delta';
      const soa = buildBridgeSoaFromKernel(entry, res, kind === 'full', { prevLiveIds, prevLiveKeys });
      entry.lastKernelSoA = res ? res.boxesSoA : null;
      syncEntryGeometry(entry, soa, kind === 'full');
      const structureChanged = prevLiveNodeCount !== entry.nodeIds.length || !sameArray(prevLiveIds, entry.nodeIds);
      return {
        ...baseResultFields(entry, deltaMade, fullMade1),
        ok: true,
        status: 0,
        kind,
        delta: kind === 'delta',
        full: kind === 'full',
        fullSnapshot: kind === 'full',
        fallback: false,
        healed: Boolean(res && res.resyncRecovered) || kind === 'full',
        resyncRecovered: Boolean(res && res.resyncRecovered),
        needsFull: false,
        kernelSteps: deltaMade + fullMade1 || 1,
        boxCount: soa.boxCount,
        nodeCount: entry.nodeIds.length,
        nodeIds: entry.nodeIds.slice(),
        soa,
        boxesSoA: soa,
        kernelSoA: res ? res.boxesSoA : undefined,
        lastKernelSoA: res ? res.boxesSoA : undefined,
        response: res || undefined,
        structureChanged,
        ...(structureChanged ? {} : geometryArrays(entry)),
      };
    }

    if (status1 === AUDIT_STATUS_RESYNC || status1 === AUDIT_STATUS_PROTOCOL_ERROR || needsFull1) metrics.resyncCount += 1;
    entry.model = cloneModel(nextModel);
    entry.pendingModel = cloneModel(nextModel);
    entry.needsFullPending = true;

    const cause = meta.cause || `delta-${meta.reason || 'bridge-delta'}-failed:${error ? (error.code || status1) : (needsFull1 ? 'needsFull' : status1)}`;
    const fullRes = runKernelFull(entry, nextModel, vp, cause, true);
    if (fullRes.ok) {
      metrics.resyncRecoveredCount += 1;
      fullRes.resyncRecovered = Boolean(status1 === AUDIT_STATUS_RESYNC || needsFull1 || meta.reason === 'session-awaiting-full' || isSessionAwaitingFull(entry));
      fullRes.healed = true;
      fullRes.fallback = true;
      fullRes.fullSnapshot = true;
      fullRes.failedDeltaStatus = status1;
      fullRes.failedDeltaError = error || undefined;
      fullRes.failedDeltaResponse = res || undefined;
      fullRes.kernelSteps = (fullRes.kernelSteps || 1) + deltaMade + fullMade1;
      fullRes.kernelDeltaCalls = metrics.kernelDeltaCalls;
      fullRes.kernelFullCalls = metrics.kernelFullCalls;
      fullRes.fullFallbacks = metrics.fullFallbacks;
      fullRes.attempts = [{ kind: 'delta', status: status1 }, { kind: 'full', status: 0 }];
      notifyFallback(entry, cause, fullRes);
      return fullRes;
    }

    fullRes.deltaAttempts = 1;
    fullRes.failedDeltaStatus = status1;
    fullRes.failedDeltaError = error || undefined;
    fullRes.failedDeltaResponse = res || undefined;
    fullRes.kernelSteps = (fullRes.kernelSteps || 0) + deltaMade + fullMade1;
    return fullRes;
  }

  function runBridgeUpdate(entry, input, options2 = {}) {
    metrics.deltaRequests += 1;
    const prevModel = entry.model || entry.computedModel || entry.committedModel;
    if (!prevModel) {
      return {
        ...baseResultFields(entry, 0, 0),
        ok: false, status: 1, kind: 'full', needsFull: true, fallback: true, failed: true, code: 'NO_BASELINE',
        kernelSteps: 0, soa: entry.soa || createBridgeSoa(64), boxesSoA: null, ...geometryArrays(entry),
      };
    }

    const vp = normalizeViewportInput(options2.viewport || prevModel.viewport || entry.viewport, prevModel.viewport);
    const sharedOpts = {
      rootPx: entry.rootPx,
      metricsRev: getMetricsRev(),
      fontMetricsProvider,
      viewport: vp,
      slotDefs: entry.slotDefs || [],
      instance: options2.instance || entry.handle || entry.instance || null,
      slotValues: options2.slotValues || entry.slotValues || undefined,
      stylesMap: entry.lk2Styles || (prevModel && prevModel._lk2Styles),
      textsMap: entry.lk2Texts || (prevModel && prevModel._lk2Texts),
    };

    let nextModel;
    let forceFull = Boolean(options2.forceFull);
    let nonLayoutOnly = false;
    let explicitChangedKeys = null;
    let removedKeys = null;
    let needsFullReason = options2.needsFullReason || null;
    let explicitInvalidate = Boolean(options2.invalidate);
    let directKernelPatch = options2._precomputed ? options2._precomputed.kernelPatch : null;
    const explicitViewportInput = options2.viewport || (isPlainObject(input) && input.viewport) || null;
    let dirtyKeys = null;
    const prevKernelVp = normalizeViewportInput(entry.committedViewport || (entry.committedModel && entry.committedModel.viewport) || prevModel.viewport, prevModel.viewport);

    if (options2._precomputed) {
      nextModel = options2._precomputed.nextModel;
      explicitChangedKeys = options2._precomputed.changedKeys || null;
      removedKeys = options2._precomputed.removedKeys || null;
      nonLayoutOnly = Boolean(options2._precomputed.nonLayoutOnly);
      forceFull = forceFull || Boolean(options2._precomputed.forceFull);
      if (options2._precomputed.needsFullReason) needsFullReason = options2._precomputed.needsFullReason;
      if (options2._precomputed.kernelPatch || options2._precomputed.explicitInvalidate) {
        nextModel.viewport = vp;
        const committedBase = entry.committedModel || prevModel;
        const baseDiff = buildAuditDeltaPatch(committedBase, nextModel, null, null, { viewport: vp, fontMetricsProvider, metricsRev: getMetricsRev() });
        const kPatch = Object.assign({}, baseDiff.patch);
        if (nextModel._lk2Styles) entry.lk2Styles = new Map(nextModel._lk2Styles);
        if (nextModel._lk2Texts) entry.lk2Texts = new Map(nextModel._lk2Texts);
        if (options2._precomputed.explicitInvalidate || options2.invalidate) {
          const rootKey = (nextModel.orderedKeys || nextModel.order || [])[0];
          kPatch.ops = (kPatch.ops || []).concat([{ op: 'invalidate', ...(rootKey !== undefined ? { key: rootKey } : {}) }]);
        }
        if (vpChanged(prevKernelVp, vp) && !kPatch.viewport) kPatch.viewport = vp;
        const res = runDeltaWithSelfHeal(entry, kPatch, nextModel, vp, { reason: options2.reason || 'bridge-delta', cause: options2.cause });
        if (options2.fromScheduler) res._forScheduler = true;
        return res;
      }
    }

    const directChange = isPlainObject(input) ? extractDirectNodeChange(input, { model: prevModel, defaultLocalIndex: options2.defaultLocalIndex !== undefined ? options2.defaultLocalIndex : 0 }) : null;
    if (directChange) {
      input = { nodes: [Object.assign({}, directChange.targetRef, directChange.style ? { style: directChange.style } : {}, directChange.text !== undefined ? { text: directChange.text } : {}, directChange.advances !== undefined ? { advances: directChange.advances } : {})] };
    }

    const inputIsLk2Ops = (Array.isArray(input) && isLk2OpsList(input))
      || (isPlainObject(input) && Array.isArray(input.ops) && isLk2OpsList(input.ops));

    if (options2.ops !== undefined && options2._inputConsumed !== true && input === null) {
      input = { ops: options2.ops, ...(options2.viewport ? { viewport: options2.viewport } : {}) };
    }

    if (Array.isArray(input) && input.length > 0 && !isLk2OpsList(input) && !isFieldPropOps(input)) {
      const hasRawOpItem = input.some((it) => {
        const cls = classifyPatchOpItem(it);
        return cls === 'raw' || cls === 'field-prop';
      });
      const hasSlotOnlyItem = input.some((it) => {
        const cls = classifyPatchOpItem(it);
        return cls === 'slot' || cls === 'slot-ref';
      });
      if (hasRawOpItem && hasSlotOnlyItem) {
        throw createUnsupportedPatchInputError('mixed bare array of raw patch ops and slot change items is ambiguous; pass { ops } for raw patch ops or { changedSlots } for slot changes', 'AMBIGUOUS_PATCH_ARRAY');
      }
      if (hasRawOpItem) {
        input = { ops: input };
      } else if (!isSlotChangeList(input)) {
        throw createUnsupportedPatchInputError('unrecognized items in bare patch/slot array; refusing to silently drop update', 'UNRECOGNIZED_PATCH_INPUT', { input });
      }
    }

    if (input === null || input === undefined) {
      if (explicitViewportInput) {
        input = { viewport: explicitViewportInput };
      } else if (explicitInvalidate) {
        input = { ops: [{ op: 'invalidate' }] };
      } else {
        entry.model = cloneModel(prevModel);
        entry.committedModel = cloneModel(prevModel);
        return makeReusedResult(entry, 'noop');
      }
    }

    if (inputIsLk2Ops) {
      const opsList = Array.isArray(input) ? input : input.ops;
      const r = applyLk2OpsToModel(prevModel, opsList, sharedOpts);
      nextModel = r.model;
      if (!Array.isArray(input) && input.viewport) nextModel.viewport = normalizeViewportInput(input.viewport, nextModel.viewport);
      forceFull = forceFull || r.forceFull;
      nonLayoutOnly = r.nonLayoutOnly;
      if (opsList.some((o) => (typeof o.op === 'number' ? o.op : null) === LK2_OPCODES.SET_VIEWPORT)) nonLayoutOnly = false;
      explicitChangedKeys = r.changedKeys;
      dirtyKeys = r.dirtyKeys || null;
      removedKeys = r.removedKeys;
      if (r.explicitInvalidate) explicitInvalidate = true;
      entry.lk2Styles = new Map(r.lk2Styles || prevModel._lk2Styles || []);
      entry.lk2Texts = new Map(r.lk2Texts || prevModel._lk2Texts || []);
      directKernelPatch = null;
      if (opsList.some((o) => (typeof o.op === 'number' ? o.op : (String(o.op || '').toLowerCase() === 'invalidate' ? LK2_OPCODES.INVALIDATE : 0))) === LK2_OPCODES.INVALIDATE) {
        explicitInvalidate = true;
      }
    } else if (isAuditPatchShape(input)) {
      if (input.descriptor && (input.forceFull || input.full || input.needsFull)) {
        nextModel = buildModelFromInput(input.descriptor, { ...sharedOpts, viewport: input.viewport || prevModel.viewport });
        forceFull = true;
        needsFullReason = needsFullReason || input.reason || 'descriptor-full';
      } else if (input.full && isPlainObject(input.full)) {
        nextModel = buildModelFromInput(input.full, { ...sharedOpts, viewport: input.viewport || prevModel.viewport });
        forceFull = true;
        needsFullReason = needsFullReason || input.reason || 'full-snapshot';
      } else if (input.forceFull && !input.nodes && !input.ops && !input.remove) {
        nextModel = cloneModel(prevModel);
        nextModel.viewport = vp;
        forceFull = true;
        needsFullReason = needsFullReason || input.reason || options2.reason || 'force-full';
      } else {
        const r = applyRawPatchToModel(prevModel, input, sharedOpts);
        nextModel = r.model;
        forceFull = forceFull || r.forceFull;
        nonLayoutOnly = r.nonLayoutOnly;
        if (r.lk2Styles) entry.lk2Styles = r.lk2Styles;
        if (r.lk2Texts) entry.lk2Texts = r.lk2Texts;
        explicitChangedKeys = r.changedKeys;
        dirtyKeys = r.dirtyKeys || null;
        removedKeys = r.removedKeys;
        if (r.explicitInvalidate || containsExplicitInvalidate(input.ops, input.invalidate === true)) explicitInvalidate = true;
        if (input.needsFull) {
          forceFull = true;
          needsFullReason = needsFullReason || input.reason || 'patch-needs-full';
        }
        if (!input.nodes && !input.remove && input.style && !isOnlyLayoutKeys(input.style)) {
          nonLayoutOnly = true;
        }
      }
      if (input.invalidate || containsExplicitInvalidate(input.ops)) explicitInvalidate = true;
    } else {
      const slotsInput = options2.changedSlots !== undefined ? options2.changedSlots
        : (isPlainObject(input) && input.changedSlots !== undefined ? input.changedSlots
          : (isPlainObject(input) && input.slots !== undefined ? input.slots
            : (isPlainObject(input) && input.stylePatches !== undefined ? input.stylePatches : input)));

      if (isPlainObject(slotsInput) && slotsInput.ops !== undefined && slotsInput.changedSlots === undefined && slotsInput.slots === undefined) {
        throw createUnsupportedPatchInputError('ops payload reached slot-change handler; refusing to treat patch ops as slot names', 'UNRECOGNIZED_PATCH_INPUT', { ops: slotsInput.ops });
      }
      const normalizedSlotItems = normalizeSlotInputForEntry(entry, slotsInput);
      const r = applySlotChangesToModel(prevModel, normalizedSlotItems, {
        ...sharedOpts,
        instance: sharedOpts.instance,
        slotValues: sharedOpts.slotValues,
      });
      const consumedSet = new Set(r.consumedIndices || []);
      for (let i = 0; i < normalizedSlotItems.length; i += 1) {
        if (!consumedSet.has(i)) {
          throw createUnsupportedPatchInputError(`slot change item at index ${i} was not applied (unknown slot/prop or target); refusing to silently report ok`, 'UNHANDLED_SLOT_CHANGE', { index: i, item: normalizedSlotItems[i] });
        }
      }
      nextModel = r.model;
      if (r.needsFull) {
        forceFull = true;
        needsFullReason = r.reason || 'slot-change-needs-full';
      }
      nonLayoutOnly = r.nonLayoutOnly && !options2.forceLayout;
      explicitChangedKeys = r.changedKeys;
      dirtyKeys = r.changedKeys || null;
      commitSlotValues(entry, normalizedSlotItems);
    }

    nextModel.viewport = normalizeViewportInput(explicitViewportInput || nextModel.viewport || vp, vp);
    nextModel.viewport = normalizeViewportInput(vp, nextModel.viewport);
    if (explicitViewportInput) nextModel.viewport = normalizeViewportInput(explicitViewportInput, vp);
    entry.pendingModel = cloneModel(nextModel);

    const kernelBaseModel = entry.committedModel || prevModel;
    const effectiveChangedKeys = kernelBaseModel === prevModel ? explicitChangedKeys : null;
    void directKernelPatch;
    void effectiveChangedKeys;
    const diff = buildAuditDeltaPatch(kernelBaseModel, nextModel, null, removedKeys, { viewport: nextModel.viewport, fontMetricsProvider, metricsRev: getMetricsRev() });

    const kernelViewportChanged = vpChanged(prevKernelVp, nextModel.viewport) || vpChanged(kernelBaseModel.viewport, nextModel.viewport);
    if (kernelViewportChanged) diff.patch.viewport = normalizeViewportInput(nextModel.viewport);

    const fromScheduler = Boolean(options2.fromScheduler || options2.forceLayout);
    if (nonLayoutOnly && !forceFull && !fromScheduler && !options2.forceLayout && !kernelViewportChanged && !explicitInvalidate && !hasStructuralModelDiff(kernelBaseModel, nextModel) && !diff.patch.remove) {
      // Pure paint-only property changes: update retained model locally without kernel steps.
      entry.model = cloneModel(nextModel);
      entry.committedModel = cloneModel(nextModel);
      entry.pendingModel = null;
      metrics.skippedKernelCount += 1;
      return makeReusedResult(entry, 'paint-only-non-layout');
    }

    const structuralChange = Boolean(
      (removedKeys && removedKeys.length > 0)
      || (explicitChangedKeys && explicitChangedKeys.some((k) => !kernelBaseModel.nodes.has(k)))
      || diff.patch.remove !== undefined
      || hasNewNodesInPatch(diff.patch, kernelBaseModel)
      || isStructuralInput(input)
      || prevModel.order.join(',') !== nextModel.order.join(','),
    );

    if (forceFull || (fromScheduler && structuralChange && !options2.allowDeltaStructure)) {
      const cause = needsFullReason || options2.reason || (kernelViewportChanged && !structuralChange ? 'viewport-or-invalidate' : 'bridge-needs-full');
      const fullRes = runKernelFull(entry, nextModel, nextModel.viewport, cause, true);
      if (forceFull && !needsFullReason && fullRes.ok) notifyFallback(entry, cause, fullRes);
      return fullRes;
    }

    if (!diff.hasOps && !explicitInvalidate && !kernelViewportChanged && !fromScheduler) {
      entry.model = cloneModel(nextModel);
      if (entry.committedModel) entry.committedModel = cloneModel(nextModel);
      entry.pendingModel = null;
      metrics.skippedKernelCount += 1;
      return makeReusedResult(entry, 'no-effective-delta');
    }

    const kernelPatch = Object.assign({}, diff.patch);
    if (explicitInvalidate || (fromScheduler && !diff.hasOps && !kernelViewportChanged)) {
      const ordered = nextModel.orderedKeys || nextModel.order;
      const targetKeys = dirtyKeys && dirtyKeys.length > 0
        ? dirtyKeys
        : (explicitChangedKeys && explicitChangedKeys.length > 0 ? explicitChangedKeys : (ordered.length > 0 ? [ordered[0]] : []));
      const existingOps = Array.isArray(kernelPatch.ops) ? kernelPatch.ops.filter((o) => !isInvalidateOpLike(o)) : [];
      const invOps = targetKeys.length > 0
        ? targetKeys.map((k) => ({ op: 'invalidate', key: k }))
        : [{ op: 'invalidate' }];
      kernelPatch.ops = existingOps.concat(invOps);
      kernelPatch.reasonTag = 'viewport-or-invalidate';
    }

    const deltaRes = runDeltaWithSelfHeal(entry, kernelPatch, nextModel, nextModel.viewport, {
      reason: options2.reason || (kernelViewportChanged || explicitInvalidate ? 'viewport-or-invalidate' : 'bridge-delta'),
      cause: options2.cause || (kernelViewportChanged ? 'viewport-change' : undefined),
    });
    return deltaRes;
  }

  function makeReusedResult(entry, reason) {
    const soa = entry.soa || createBridgeSoa(64);
    return {
      ...baseResultFields(entry, 0, 0),
      ok: true,
      status: 0,
      kind: 'reused',
      delta: false,
      full: false,
      fullSnapshot: false,
      reused: true,
      skippedKernel: true,
      fallback: false,
      needsFull: false,
      reason,
      kernelSteps: 0,
      boxCount: soa.boxCount || 0,
      nodeCount: entry.nodeIds.length,
      nodeIds: entry.nodeIds.slice(),
      soa,
      boxesSoA: soa,
      ...geometryArrays(entry),
    };
  }

  function commitSlotValues(entry, changedSlots) {
    if (!entry.slotValues) entry.slotValues = {};
    for (const item of changedSlots) {
      if (!item || typeof item !== 'object') continue;
      const name = item.name || item.slotName;
      if (!name) continue;
      if ('value' in item && item.value !== undefined) entry.slotValues[name] = item.value;
      else if ('newValue' in item) entry.slotValues[name] = item.newValue;
    }
  }

  function ensureRegisteredInScheduler(entry, spec = {}, schedulerArg = null) {
    const scheduler = schedulerArg || bridge.scheduler;
    if (!scheduler) return null;
    bridge.scheduler = scheduler;
    if (scheduler.records && scheduler.records.has(entry.instanceId)) {
      entry.schedulerRecord = scheduler.records.get(entry.instanceId);
      entry.schedulerRecord.treeKey = entry.treeKey;
      entry.schedulerRecord.nodeIds = entry.nodeIds.slice();
      writeSchedulerAbsolute(entry);
      return entry.schedulerRecord;
    }
    const record = scheduler.registerInstance({
      instanceId: entry.instanceId,
      templateId: entry.templateId,
      relativeRects: new Float32Array(entry.geometryTable.relativeRects),
      nodeIds: entry.nodeIds.slice(),
      originX: entry.originX,
      originY: entry.originY,
      cbW: spec.cbW !== undefined ? Number(spec.cbW) : entry.cbW,
      cbH: spec.cbH !== undefined ? Number(spec.cbH) : entry.cbH,
      metricsRev: getMetricsRev(),
      rootPx: entry.rootPx,
      treeKey: entry.treeKey,
      boxCoordSpace: 'component-relative',
      hasLayoutBaseline: true,
      g0Valid: true,
      dependsOnViewport: spec.dependsOnViewport !== undefined ? Boolean(spec.dependsOnViewport) : false,
      dependsOnRootPx: spec.dependsOnRootPx !== undefined ? Boolean(spec.dependsOnRootPx) : false,
      dependsOnAdvances: spec.dependsOnAdvances !== undefined ? Boolean(spec.dependsOnAdvances) : false,
      dependsOnMetricsRev: spec.dependsOnMetricsRev !== undefined ? Boolean(spec.dependsOnMetricsRev) : false,
      supportsLocalLayout: spec.supportsLocalLayout !== undefined ? Boolean(spec.supportsLocalLayout) : true,
      buildDeltaFn: (rec, info) => bridge.schedulerBuildDeltaFn(rec, info),
      buildFullFn: (rec, info) => bridge.schedulerBuildFullFn(rec, info),
      ...(spec.schedulerSpec || {}),
    });
    record.treeKey = entry.treeKey;
    record.nodeIds = entry.nodeIds.slice();
    entry.schedulerRecord = record;
    writeSchedulerAbsolute(entry);
    if (bridge.geometryStore) {
      bridge.geometryStore.register(entry.instanceId, {
        nodeIds: entry.nodeIds,
        table: entry.geometryTable,
        transforms: entry.transforms,
        record,
      });
    }
    return record;
  }

  const bridge = {
    kind: 'own-kernel-layout-bridge',
    session,
    auditSession: session,
    registry: opts.registry || null,
    fontMetricsProvider,
    instances,
    instanceById: instances,
    geometryStore: null,
    scheduler: opts.scheduler || null,
    now: nowFn,
    metrics,
    LK2_OPCODES,
    AUDIT_STATUS_OK,
    AUDIT_STATUS_RESYNC,
    AUDIT_STATUS_PROTOCOL_ERROR,
    get kernelDeltaCalls() { return metrics.kernelDeltaCalls; },
    get kernelFullCalls() { return metrics.kernelFullCalls; },

    resolveInstanceKey(ref) {
      const entry = resolveEntry(ref);
      return entry ? entry.instanceId : undefined;
    },

    getTreeKey(instanceId) {
      const entry = resolveEntry(instanceId);
      return entry ? entry.treeKey : undefined;
    },

    resolveTemplatePlan(templateRef) {
      return buildTemplatePlan(templateToBuildInput(resolveTemplateInput(templateRef)));
    },

    mount(instanceIdOrSpec, templateRef, mountOptions = {}) {
      let spec = {};
      if (isPlainObject(instanceIdOrSpec)) {
        spec = { ...instanceIdOrSpec };
        if (templateRef !== undefined && templateRef !== null) {
          if (isPlainObject(templateRef) || Array.isArray(templateRef)) spec.template = templateRef;
          else if (typeof templateRef === 'string' && spec.templateId === undefined) spec.templateId = templateRef;
        }
        if (isPlainObject(mountOptions)) spec = { ...spec, ...mountOptions };
      } else {
        spec = { ...(isPlainObject(mountOptions) ? mountOptions : {}), instanceId: instanceIdOrSpec };
        if (templateRef !== undefined && templateRef !== null) {
          if (isPlainObject(templateRef) || Array.isArray(templateRef)) {
            if (isPlainObject(templateRef) && !templateRef.tag && !templateRef.tagName && !templateRef.nodes && !templateRef.skeleton && !templateRef.root && !templateRef.tree && !templateRef.children && (templateRef.treeKey || templateRef.originX !== undefined || templateRef.viewport)) {
              spec = { ...templateRef, ...spec };
            } else {
              spec.template = templateRef;
            }
          } else {
            spec.templateId = templateRef;
          }
        }
      }

      const instanceId = spec.instanceId !== undefined ? spec.instanceId : (spec.id !== undefined ? spec.id : spec.key);
      if (instanceId === undefined || instanceId === null) throw new TypeError('own-l2 bridge.mount: instanceId is required');
      if (instances.has(instanceId) && !instances.get(instanceId).detached) {
        if (spec.remount === true || spec.allowReplace === true) bridge.detach(instanceId);
        else {
          const existing = instances.get(instanceId);
          // The reused result must describe the live instance. Spreading a
          // possibly-detached `lastMountSummary` snapshot first (before the
          // live-field overrides below) can leak stale nodeCount/boxCount/
          // soa/rects from the original mount when the model has since
          // changed shape via deltas. Rebuild the live fields explicitly so
          // `kind: 'reused'` results stay coherent with current geometry.
          const isExplicitDifferentTreeKey = spec.treeKey !== undefined && spec.treeKey !== null && spec.treeKey !== ''
            && spec.treeKey !== existing.treeKey;
          const reusedResult = {
            ...existing.lastMountSummary,
            reused: true,
            kind: 'reused',
            ok: true,
            instanceId,
            treeKey: existing.treeKey,
            sessionId: existing.sessionId,
            nodeCount: existing.nodeIds.length,
            nodeIds: existing.nodeIds.slice(),
            soa: existing.soa || null,
            boxesSoA: existing.soa || null,
            boxCount: existing.soa ? existing.soa.boxCount || 0 : 0,
            ...geometryArrays(existing),
          };
          if (isExplicitDifferentTreeKey) {
            reusedResult.conflictingTreeKey = true;
            reusedResult.desiredTreeKey = spec.treeKey;
          }
          return reusedResult;
        }
      }

      metrics.mountCalls += 1;
      const templateInput = resolveTemplateInput(
        spec.descriptor || spec.model || spec.template || spec.templateDescriptor || spec.skeleton || spec.templateId || null,
      );
      const buildInput = templateToBuildInput(templateInput);
      const rootPx = spec.rootPx !== undefined ? Number(spec.rootPx) : defaultRootPx;
      const vp = normalizeViewportInput(spec.viewport || opts.viewport || defaultViewport, defaultViewport);
      const originObj = isPlainObject(spec.origin) ? spec.origin : {};
      const originX = Number(spec.originX !== undefined ? spec.originX : (originObj.x ?? 0));
      const originY = Number(spec.originY !== undefined ? spec.originY : (originObj.y ?? 0));
      const initialCount = Math.max(1, countInputNodes(buildInput));
      const slotDefs = getSlotDefsFor(templateInput && typeof templateInput === 'object' ? templateInput : null, spec.slots);

      const entry = {
        instanceId,
        templateId: spec.templateId !== undefined ? spec.templateId : (buildInput && buildInput.templateId) || (buildInput && buildInput.id),
        template: spec.template || spec.templateDescriptor || (templateInput && typeof templateInput === 'object' ? templateInput : null),
        templateInput: buildInput,
        lk2Styles: null,
        lk2Texts: null,
        slotDefs,
        slotValues: Object.assign({}, spec.slotValues || spec.initialSlotValues || {}),
        handle: spec.handle || (spec.instance && spec.instance.store ? spec.instance : null),
        instance: spec.instance || null,
        rootPx: Number.isFinite(rootPx) && rootPx > 0 ? rootPx : 16,
        treeKey: null,
        preferredTreeKey: spec.treeKey !== undefined ? spec.treeKey : spec.preferredTreeKey,
        sessionId: null,
        model: null,
        committedModel: null,
        pendingModel: null,
        _stagedNextModel: null,
        _stagedKernelPatch: null,
        orderedKeys: [],
        nodeIds: spec.nodeIds ? Array.from(spec.nodeIds) : [],
        keyToNodeId: new Map(),
        nextLocalNodeId: 1,
        localToKernel: new Map(),
        kernelToLocal: new Map(),
        nodeIdMapping: new Map(),
        nodeBaseId: null,
        soa: null,
        viewport: vp,
        committedViewport: vp,
        originX: Number.isFinite(originX) ? Math.fround(originX) : 0,
        originY: Number.isFinite(originY) ? Math.fround(originY) : 0,
        scrollX: safeCoordFinite(spec.scrollX ?? originObj.scrollX ?? 0, 0),
        scrollY: safeCoordFinite(spec.scrollY ?? originObj.scrollY ?? 0, 0),
        cbW: spec.cbW !== undefined ? Number(spec.cbW) : vp.width,
        cbH: spec.cbH !== undefined ? Number(spec.cbH) : vp.height,
        transforms: spec.transforms || null,
        schedulerRecord: null,
        detached: false,
        needsFullPending: false,
        geometryTable: {
          nodeIds: [],
          localIndicesByKernelId: new Map(),
          localRects: new Float32Array(initialCount * 4),
          relativeRects: new Float32Array(initialCount * 4),
          screenRects: new Float32Array(initialCount * 4),
          originX: Number.isFinite(originX) ? Math.fround(originX) : 0,
          originY: Number.isFinite(originY) ? Math.fround(originY) : 0,
          scrollX: safeCoordFinite(spec.scrollX ?? originObj.scrollX ?? 0, 0),
          scrollY: safeCoordFinite(spec.scrollY ?? originObj.scrollY ?? 0, 0),
          transformMode: 'none',
          nonAxisAlignedNodes: [],
          frameStamp: 0,
        },
      };
      entry.nextLocalNodeId = entry.nodeIds.length > 0
        ? (entry.nodeIds.reduce((m, v) => Math.max(m, Number(v) || 0), 0) + 1)
        : 1;
      if (spec.nodeIds && spec.nodeIds.length > 0) entry.preferredInitialNodeIds = Array.from(spec.nodeIds);

      instances.set(instanceId, entry);
      const weakToken = typeof entry.treeKey === 'object' && entry.treeKey !== null ? entry.treeKey : {};
      treeKeyTokenByInstance.set(instanceId, weakToken);
      try {
        allocateTreeKey(entry, entry.preferredTreeKey);
        treeBindingWeakMap.set(weakToken, entry);
        treeKeyToInstanceId.set(entry.treeKey, instanceId);

        const sharedOpts = { rootPx: entry.rootPx, metricsRev: getMetricsRev(), fontMetricsProvider, viewport: vp };
        let model = buildModelFromInput(buildInput, sharedOpts);
        if (!model || !Array.isArray(model.order)) {
          throw new Error(`own-l2 bridge.mount: invalid model for '${String(instanceId)}'`);
        }
        const sv = entry.slotValues || {};
        if (Object.keys(sv).length > 0 && slotDefs.length > 0) {
          const explicitItems = Object.entries(sv).map(([name, value]) => ({ name, value, hasExplicitValue: true }));
          const sr = applySlotChangesToModel(model, explicitItems, { ...sharedOpts, slotDefs, slotValues: sv });
          model = sr.model;
        }
        if (isPlainObject(spec.computed)) {
          for (const [k, style] of Object.entries(spec.computed)) {
            if (model.nodes.has(k)) model.nodes.get(k).style = Object.assign({}, model.nodes.get(k).style, style);
          }
        }

        if (model._lk2Styles instanceof Map) entry.lk2Styles = new Map(model._lk2Styles);
        if (model._lk2Texts instanceof Map) entry.lk2Texts = new Map(model._lk2Texts);
        entry.model = cloneModel(model);
        entry.committedModel = cloneModel(model);
        const initIds = entry.preferredInitialNodeIds || (spec.nodeIds && spec.nodeIds.length === model.nodes.size ? spec.nodeIds : null);
        rebuildEntryIndexMaps(entry, model, initIds);
        entry.soa = createBridgeSoa(Math.max(64, model.nodes.size + 16));

        const summary = runKernelFull(entry, model, vp, spec.reason || 'mount-initial-full', false, { preserveNodeIds: true });
        summary.fallback = false;
        summary.healed = false;
        summary.resyncRecovered = false;
        entry.lastMountSummary = summary;
        if (!summary.ok && strictErrors) {
          bridge.detach(instanceId);
          throw summary.error || new Error(`own-l2 bridge.mount: initial Full failed for ${String(instanceId)}`);
        }

        if (bridge.scheduler && spec.registerInScheduler !== false) {
          ensureRegisteredInScheduler(entry, spec);
        } else if (bridge.scheduler && bridge.scheduler.records && bridge.scheduler.records.has(instanceId)) {
          entry.schedulerRecord = bridge.scheduler.records.get(instanceId);
          entry.schedulerRecord.nodeIds = entry.nodeIds.slice();
          writeSchedulerAbsolute(entry);
        }

        if (bridge.geometryStore) {
          bridge.geometryStore.register(instanceId, {
            nodeIds: entry.nodeIds,
            table: entry.geometryTable,
            transforms: entry.transforms,
            record: entry.schedulerRecord || undefined,
          });
        }
        bridge.syncGeometryStore(entry);
        return summary;
      } catch (err) {
        bridge.detach(instanceId);
        throw err;
      }
    },

    mountInstance(...args) {
      return bridge.mount(...args);
    },

    attach(instanceOrHandle, templateRef, options2 = {}) {
      if (isRuntimeHandle(instanceOrHandle)) {
        const id = options2.instanceId !== undefined ? options2.instanceId : (instanceOrHandle.instanceId !== undefined ? instanceOrHandle.instanceId : instanceOrHandle.slotId);
        return bridge.mount(id, templateRef, { ...options2, handle: instanceOrHandle, instance: instanceOrHandle });
      }
      return bridge.mount(instanceOrHandle, templateRef, options2);
    },

    attachTemplate(templateOrInstance, instanceOrTemplate, maybeOptions = {}) {
      if (isPlainObject(templateOrInstance) || Array.isArray(templateOrInstance)) {
        return bridge.mount(instanceOrTemplate, templateOrInstance, maybeOptions);
      }
      return bridge.mount(templateOrInstance, instanceOrTemplate, maybeOptions);
    },

    buildDeltaPatch(instanceId, changedSlotsOrPatch = null, options2 = {}) {
      const entry = requireEntry(instanceId);
      const sharedOpts = { rootPx: entry.rootPx, slotDefs: entry.slotDefs || [], metricsRev: getMetricsRev(), instance: entry.handle || entry.instance, slotValues: entry.slotValues };
      const useRawPatch = (Array.isArray(changedSlotsOrPatch) && (isLk2OpsList(changedSlotsOrPatch) || isRawPatchOpsList(changedSlotsOrPatch)))
        || isAuditPatchShape(changedSlotsOrPatch);
      const r = useRawPatch
        ? applyRawPatchToModel(entry.model, changedSlotsOrPatch, sharedOpts)
        : applySlotChangesToModel(entry.model, normalizeSlotInputForEntry(entry, changedSlotsOrPatch), sharedOpts);
      const diff = buildAuditDeltaPatch(entry.model, r.model, r.changedKeys, r.removedKeys);
      return { needsFull: Boolean(r.needsFull || r.forceFull), reason: r.reason || options2.reason, patch: diff.patch, model: r.model, ops: diff.patch };
    },

    applyDelta(instanceId, changedSlots = null, options2 = {}) {
      const entry = requireEntry(instanceId);
      if (options2._precomputed) return runBridgeUpdate(entry, null, options2);
      if (changedSlots === null && options2.ops !== undefined) {
        return runBridgeUpdate(entry, { ops: options2.ops, ...(options2.viewport ? { viewport: options2.viewport } : {}) }, { ...options2, _inputConsumed: true });
      }
      if (options2.changedSlots !== undefined && changedSlots === null) {
        return runBridgeUpdate(entry, { changedSlots: options2.changedSlots }, options2);
      }
      if (isPlainObject(changedSlots) && (changedSlots.changedSlots !== undefined || changedSlots.slots !== undefined) && !isAuditPatchShape(changedSlots)) {
        return runBridgeUpdate(entry, { changedSlots: changedSlots.changedSlots !== undefined ? changedSlots.changedSlots : changedSlots.slots, ...(changedSlots.viewport ? { viewport: changedSlots.viewport } : {}) }, options2);
      }
      if (isFieldPropOps(changedSlots)) {
        if (onlyPaintPropOps(changedSlots) && options2.forceLayout !== true) {
          assertPaintPropOpsTargetExisting(entry, changedSlots);
          return makeReusedResult(entry, 'paint-only-non-layout');
        }
        return runBridgeUpdate(entry, fieldPropOpsToSlotItems(changedSlots), options2);
      }
      return runBridgeUpdate(entry, changedSlots, options2);
    },

    updateInstance(instanceId, patchOrChangedSlots = null, options2 = {}) {
      return bridge.applyDelta(instanceId, patchOrChangedSlots, options2);
    },

    update(instanceIdOrTreeKey, patchOrChangedSlots = null, options2 = {}) {
      return bridge.applyDelta(instanceIdOrTreeKey, patchOrChangedSlots, options2);
    },

    updateSlots(instanceId, changedSlots, options2) {
      return bridge.applyDelta(instanceId, changedSlots, options2);
    },

    sendRawDelta(instanceId, opsOrPatch, options2 = {}) {
      return bridge.applyDelta(instanceId, opsOrPatch, options2);
    },

    sendFull(payload, maybePayload) {
      if (typeof payload === 'string' || typeof payload === 'number') {
        const entry = resolveEntry(payload);
        const override = isPlainObject(maybePayload) ? maybePayload : {};
        if (entry) {
          let model;
          const descSrc = override.descriptor || (override.nodes || override.skeleton || override.root || override.tree ? override : null);
          if (descSrc) model = buildModelFromInput(descSrc, { rootPx: entry.rootPx, viewport: override.viewport || entry.viewport, metricsRev: getMetricsRev(), fontMetricsProvider });
          else model = entry.pendingModel || entry._stagedNextModel || entry.model;
          if (override.viewport) model = Object.assign(cloneModel(model), { viewport: normalizeViewportInput(override.viewport, model.viewport) });
          entry.pendingModel = cloneModel(model);
          const res = runKernelFull(entry, model, model.viewport, override.reason || override.cause || 'bridge-sendFull', Boolean(override.fallback || override.isFallback));
          bridge.syncGeometryStore(entry);
          return res;
        }

        const treeKey = payload;
        if (sessionHasTreeSafe(session, treeKey) && !override.nodes && !override.descriptor && !override.skeleton) {
          const info = sessionInfoSafe(session, treeKey);
          const boxCount = session.exports && typeof session.exports.audit_box_count === 'function' ? session.exports.audit_box_count() : 0;
          return {
            ok: true, status: 0, kind: 'reused', reused: true, treeKey, sessionId: info ? info.sessionId : undefined,
            boxCount, soa: null, boxesSoA: null, kernelDeltaCalls: metrics.kernelDeltaCalls, fullFallbacks: metrics.fullFallbacks,
          };
        }
        const model = buildModelFromInput(override.descriptor || override, { viewport: override.viewport || defaultViewport, rootPx: defaultRootPx });
        const tempEntry = makeDirectTreeEntry(treeKey, model);
        if (model._initialLk2Styles) model._lk2Styles = model._initialLk2Styles;
        if (model._initialLk2Texts) model._lk2Texts = model._initialLk2Texts;
        const res = runKernelFull(tempEntry, model, model.viewport, override.reason || 'direct-sendFull', Boolean(override.fallback));
        if (model._initialLk2Styles) tempEntry.model._lk2Styles = model._initialLk2Styles;
        if (model._initialLk2Texts) tempEntry.model._lk2Texts = model._initialLk2Texts;
        tempEntry.soa = res.soa;
        directTreeEntries.set(treeKey, tempEntry);
        return res;
      }

      if (isPlainObject(payload)) {
        const ctx = isPlainObject(maybePayload) ? maybePayload : {};
        const record = ctx.record || (payload.record && payload.relativeRects ? payload : null);
        const entry = (record && record.instanceId !== undefined ? resolveEntry(record.instanceId) : null)
          || (payload.instanceId !== undefined ? resolveEntry(payload.instanceId) : null)
          || (payload.treeKey !== undefined ? resolveEntry(payload.treeKey) : null)
          || (ctx.treeKey !== undefined ? resolveEntry(ctx.treeKey) : null)
          || (ctx.instanceId !== undefined ? resolveEntry(ctx.instanceId) : null);

        if (entry) {
          const vp = normalizeViewportInput(payload.viewport || ctx.viewport || entry.viewport, entry.viewport);
          const descSrc = payload.descriptor
            ? payload.descriptor
            : (payload.nodes || payload.skeleton || payload.root || payload.tree ? payload : null);
          let model = descSrc
            ? buildModelFromInput(descSrc, { rootPx: entry.rootPx, viewport: vp, metricsRev: getMetricsRev(), fontMetricsProvider })
            : cloneModel(entry._stagedNextModel || entry.pendingModel || entry.model);
          model.viewport = vp;
          // Keep model.idByKey stable IDs intact; do NOT overwrite with record.nodeIds (which M28 may store in a different order).
          entry.pendingModel = cloneModel(model);
          const hasExplicitCause = Boolean(ctx.cause || payload.cause || payload.fallback || ctx.fallback);
          const cause = ctx.cause || payload.cause || ctx.reason || payload.reason || 'sendFull';
          const res = runKernelFull(entry, model, vp, cause, hasExplicitCause || Boolean(payload.isFallback));
          entry.lastMountSummary = entry.lastMountSummary || res;
          bridge.syncGeometryStore(entry);
          return res;
        }

        const treeKey = payload.treeKey !== undefined ? payload.treeKey : `${treeKeyPrefix}direct:${++treeSeq}`;
        const model = buildModelFromInput(payload, { viewport: payload.viewport || defaultViewport, rootPx: defaultRootPx });
        const tempEntry = makeDirectTreeEntry(treeKey, model);
        if (model._initialLk2Styles) {
          model._lk2Styles = model._initialLk2Styles;
          tempEntry.model._lk2Styles = model._initialLk2Styles;
        }
        if (model._initialLk2Texts) {
          model._lk2Texts = model._initialLk2Texts;
          tempEntry.model._lk2Texts = model._initialLk2Texts;
        }
        const res = runKernelFull(tempEntry, model, model.viewport, payload.reason || 'direct-sendFull', false);
        directTreeEntries.set(treeKey, tempEntry);
        return res;
      }

      throw new TypeError('bridge.sendFull: expected treeKey string or descriptor object');
    },

    sendDelta(payload, maybePayload, maybeOptions) {
      const directTrees = directTreeEntries;
      if (Array.isArray(payload)) {
        const ctx = isPlainObject(maybePayload) ? maybePayload : {};
        const entry = (ctx.record && resolveEntry(ctx.record.instanceId))
          || (ctx.instanceId !== undefined && resolveEntry(ctx.instanceId))
          || (ctx.treeKey !== undefined && resolveEntry(ctx.treeKey))
          || (opts.defaultInstanceId !== undefined && resolveEntry(opts.defaultInstanceId))
          || (instances.size === 1 ? firstLiveEntry() : null);
        if (!entry) {
          const liveCount = Array.from(instances.values()).filter((it) => !it.detached).length;
          const ambErr = new Error(liveCount > 1
            ? 'ambiguous multi-instance sendDelta without context/treeKey: pass { treeKey } or sessionAdapter: adapters.sessionAdapter or adapters.session.forInstance(instanceId)'
            : 'bridge.sendDelta: no mounted entry to route delta ops to');
          if (liveCount > 1) ambErr.code = 'AMBIGUOUS_INSTANCE_ROUTING';
          throw ambErr;
        }
        return bridge.applyDelta(entry.instanceId, payload, { ...ctx, viewport: ctx.viewport || entry.viewport });
      }

      if (isPlainObject(payload)) {
        const ctx = isPlainObject(maybePayload) ? maybePayload : (isPlainObject(maybeOptions) ? maybeOptions : {});
        const record = ctx.record || null;
        const entry = (record && record.instanceId !== undefined && resolveEntry(record.instanceId))
          || (payload.instanceId !== undefined && resolveEntry(payload.instanceId))
          || (payload.treeKey !== undefined && resolveEntry(payload.treeKey))
          || (ctx.treeKey !== undefined && resolveEntry(ctx.treeKey))
          || (ctx.instanceId !== undefined && resolveEntry(ctx.instanceId))
          || (opts.defaultInstanceId !== undefined && resolveEntry(opts.defaultInstanceId))
          || (instances.size === 1 ? firstLiveEntry() : null);

        if (entry) {
          if (payload.changedSlots !== undefined || payload.slots !== undefined) {
            return runBridgeUpdate(entry, { changedSlots: payload.changedSlots !== undefined ? payload.changedSlots : payload.slots, ...(payload.viewport ? { viewport: payload.viewport } : {}) }, { ...ctx, viewport: payload.viewport || ctx.viewport });
          }
          if (payload.patch !== undefined) {
            return bridge.applyDelta(entry.instanceId, payload.patch, { ...ctx, viewport: payload.viewport || ctx.viewport });
          }
          if (payload.ops !== undefined) {
            const ops = payload.ops;
            if (!Array.isArray(ops)) {
              throw createUnsupportedPatchInputError('bridge.sendDelta: payload.ops must be an array', 'INVALID_PATCH_OPS', { ops });
            }
            if (ops.length === 0) {
              if (payload.viewport) return runBridgeUpdate(entry, { viewport: payload.viewport }, { ...ctx, viewport: payload.viewport || ctx.viewport });
              return bridge.applyDelta(entry.instanceId, null, { ...ctx, viewport: payload.viewport || ctx.viewport });
            }
            if (isFieldPropOps(ops)) {
              if (onlyPaintPropOps(ops) && !payload.forceLayout) {
                assertPaintPropOpsTargetExisting(entry, ops);
                return makeReusedResult(entry, 'paint-only-non-layout');
              }
              return runBridgeUpdate(entry, fieldPropOpsToSlotItems(ops), { ...ctx, viewport: payload.viewport || ctx.viewport });
            }
            return runBridgeUpdate(entry, { ...payload, ops }, { ...ctx, viewport: payload.viewport || ctx.viewport });
          }
          if (payload.nodes !== undefined || payload.remove !== undefined || payload.removeKeys !== undefined || payload.forceFull || payload.needsFull || payload.descriptor || payload.full || payload.style !== undefined || payload.text !== undefined || payload.prop !== undefined || payload.name !== undefined || payload.slotName !== undefined || payload.nodeLocalIndex !== undefined) {
            return runBridgeUpdate(entry, payload, { ...ctx, viewport: payload.viewport || ctx.viewport });
          }
          if (isPlainObject(payload) && Object.keys(payload).some((k) => !['instanceId', 'treeKey', 'viewport', 'reason', 'cause', 'forceLayout', 'invalidate'].includes(k))) {
            return runBridgeUpdate(entry, payload, { ...ctx, viewport: payload.viewport || ctx.viewport });
          }
          return bridge.applyDelta(entry.instanceId, null, { ...ctx, viewport: payload.viewport || ctx.viewport });
        }

        const rawTreeKey = payload.treeKey !== undefined ? payload.treeKey : (ctx.treeKey !== undefined ? ctx.treeKey : null);
        if (rawTreeKey !== null && directTrees.has(rawTreeKey)) {
          const tempEntry = directTrees.get(rawTreeKey);
          if (payload.nodes || payload.ops || payload.remove || payload.removeKeys) {
            const prevModel = tempEntry.model;
            const r = applyRawPatchToModel(prevModel, payload, {
              viewport: payload.viewport || tempEntry.viewport,
              stylesMap: tempEntry.model._lk2Styles,
              textsMap: tempEntry.model._lk2Texts,
            });
            const model = r.model || prevModel;
            if (model && prevModel._lk2Styles) model._lk2Styles = model._lk2Styles || prevModel._lk2Styles;
            if (model && prevModel._lk2Texts) model._lk2Texts = model._lk2Texts || prevModel._lk2Texts;
            const diff = r.kernelPatch
              ? { patch: r.kernelPatch, hasOps: true }
              : buildAuditDeltaPatch(prevModel, model, r.changedKeys, r.removedKeys);
            const vp = normalizeViewportInput(payload.viewport || model.viewport, tempEntry.viewport);
            const res = runDeltaWithSelfHeal(tempEntry, diff.patch, model, vp, { reason: 'direct-sendDelta', forceFull: Boolean(r.forceFull) });
            directTrees.set(rawTreeKey, tempEntry);
            return res;
          }
        }

        if (rawTreeKey !== null && sessionHasTreeSafe(session, rawTreeKey)) {
          const infoBefore = sessionInfoSafe(session, rawTreeKey);
          let tempEntry = directTrees.get(rawTreeKey);
          if (!tempEntry) {
            const model = reconstructModelFromSessionTree(session, rawTreeKey, payload.viewport || defaultViewport, defaultRootPx);
            tempEntry = model ? makeDirectTreeEntry(rawTreeKey, model) : makeDirectTreeEntry(rawTreeKey, { viewport: payload.viewport || defaultViewport, orderedKeys: [], order: [], nodes: new Map(), idByKey: new Map(), keyById: new Map() });
            tempEntry.treeKey = rawTreeKey;
            directTrees.set(rawTreeKey, tempEntry);
          }
          tempEntry.sessionId = infoBefore ? infoBefore.sessionId : tempEntry.sessionId;
          if (!isSessionAwaitingFull(tempEntry) && infoBefore && infoBefore.live !== false) {
            // Deliver through runDeltaWithSelfHeal using raw audit patch so RESYNC/PROTOCOL_ERROR self-heals via mountTree.
            const auditPatch = toDirectAuditPatch(payload);
            const res = runSessionDeltaWithSelfHealForEntry(tempEntry, auditPatch, payload.viewport || tempEntry.viewport, payload);
            directTrees.set(rawTreeKey, tempEntry);
            return res;
          }
          // Non-live session: controlled Full rebuild using current model snapshot (or supplied descriptor) and onFallback notification.
          const fullModel = payload.nodes || payload.descriptor
            ? buildModelFromInput(payload.descriptor || payload, { viewport: payload.viewport || tempEntry.viewport, rootPx: defaultRootPx })
            : (tempEntry.model || reconstructModelFromSessionTree(session, rawTreeKey, payload.viewport || tempEntry.viewport, defaultRootPx));
          if (fullModel) {
            tempEntry.model = cloneModelSafe(fullModel);
            refreshDirectEntryList(tempEntry, fullModel);
            const fullRes = runKernelFull(tempEntry, fullModel, payload.viewport || tempEntry.viewport, 'direct-sendDelta-session-not-live', true);
            directTrees.set(rawTreeKey, tempEntry);
            return fullRes;
          }
          const res = session.updateDelta(rawTreeKey, toDirectAuditPatch(payload), { autoResync: false });
          const soa = buildDirectSoaFromKernel(res);
          return {
            ok: res.status === AUDIT_STATUS_OK,
            status: res.status,
            kind: res.kind || 'delta',
            soa,
            boxesSoA: soa,
            treeKey: rawTreeKey,
            sessionId: sessionInfoSafe(session, rawTreeKey)?.sessionId,
            boxCount: res.boxCount || 0,
            kernelDeltaCalls: metrics.kernelDeltaCalls,
            fullFallbacks: metrics.fullFallbacks,
            kernelSteps: 1,
            needsFull: Boolean(res.needsFull),
            response: res,
          };
        }

        if (rawTreeKey !== null && (payload.nodes || payload.descriptor || (directTrees.get(rawTreeKey) && directTrees.get(rawTreeKey).model))) {
          const tempEntry = directTrees.get(rawTreeKey) || makeDirectTreeEntry(rawTreeKey, buildModelFromInput(payload.descriptor || payload, { viewport: payload.viewport || defaultViewport, rootPx: defaultRootPx }));
          const fullModel = payload.nodes || payload.descriptor
            ? buildModelFromInput(payload.descriptor || payload, { viewport: payload.viewport || defaultViewport, rootPx: defaultRootPx })
            : tempEntry.model;
          tempEntry.model = cloneModelSafe(fullModel);
          refreshDirectEntryList(tempEntry, fullModel);
          const fullRes = runKernelFull(tempEntry, fullModel, payload.viewport || fullModel.viewport, 'direct-sendDelta-tree-missing', true);
          directTrees.set(rawTreeKey, tempEntry);
          return fullRes;
        }

        const unresolvedErr = new Error('bridge.sendDelta: unable to resolve target instance/tree');
        notifyFallback({ instanceId: rawTreeKey || 'unknown', treeKey: rawTreeKey }, 'sendDelta-unresolved-tree', { ok: false, needsFull: true });
        return { ok: false, status: 1, needsFull: true, kind: 'delta', soa: null, boxesSoA: null, kernelSteps: 0, kernelDeltaCalls: metrics.kernelDeltaCalls, fullFallbacks: metrics.fullFallbacks, error: unresolvedErr };
      }

      throw new TypeError('bridge.sendDelta: expected ops array or payload object');
    },

    markStyleChange(instanceId, change = {}) {
      const entry = requireEntry(instanceId);
      const kind = change.kind || 'layout';
      const incomingSlots = change.changedSlots !== undefined ? change.changedSlots : (change.slots !== undefined ? change.slots : change.fields);

      if (kind === 'layout' && incomingSlots !== undefined && incomingSlots !== null) {
        const prev = dirtyMetadata.get(entry.instanceId);
        const prevList = prev && Array.isArray(prev.items) ? prev.items : [];
        dirtyMetadata.set(entry.instanceId, { items: prevList.concat(normalizeItemsList(incomingSlots)) });
      }

      if (bridge.scheduler && bridge.scheduler.records.has(entry.instanceId)) {
        return bridge.scheduler.markStyleChange(entry.instanceId, change);
      }
      if (kind === 'field' || kind === 'geom' || kind === 'offset' || kind === 'paint' || kind === 'paint-only') return kind;
      if (incomingSlots !== undefined && incomingSlots !== null) {
        dirtyMetadata.delete(entry.instanceId);
        return bridge.applyDelta(entry.instanceId, incomingSlots).status || 0;
      }
      return bridge.sendDelta({ instanceId: entry.instanceId, ops: change.ops || [] }).status || 0;
    },

    markLayout(instanceId, ops = null, extra = {}) {
      if (bridge.scheduler && bridge.scheduler.records.has(instanceId)) {
        return bridge.scheduler.markLayout(instanceId, ops, extra);
      }
      const entry = requireEntry(instanceId);
      if (ops != null) return bridge.applyDelta(entry.instanceId, ops, extra);
      const dirty = dirtyMetadata.get(entry.instanceId);
      dirtyMetadata.delete(entry.instanceId);
      return bridge.applyDelta(entry.instanceId, dirty ? dirty.items : (extra.changedSlots || null), extra);
    },

    schedulerBuildDeltaFn(record, info = {}) {
      const entry = record ? instances.get(record.instanceId) : null;
      if (!entry) return info.ops || [];
      entry.schedulerRecord = record;
      const dirtyMeta = dirtyMetadata.get(record.instanceId);
      dirtyMetadata.delete(record.instanceId);
      const rawInfoOps = info.ops;
      let consumedOps = Array.isArray(rawInfoOps)
        ? rawInfoOps.slice()
        : (isPlainObject(rawInfoOps) ? [rawInfoOps] : []);

      entry._stagedNextModel = null;
      entry._stagedKernelPatch = null;
      entry._stagedInvalidate = false;
      entry._stagedSlotCommit = null;

      // Normalize non-array patch objects passed through markLayout(id, { nodes: [...] }):
      // M28 wraps non-array non-{ops} objects into [obj] inside pendingDeltaOps.
      const patchObjects = [];
      const restOps = [];
      for (const item of consumedOps) {
        if (isPlainObject(item) && !item.op && !item.prop && !item.property
          && (item.nodes !== undefined || item.remove !== undefined || item.removeKeys !== undefined || item.changedSlots !== undefined || item.slots !== undefined || item.style !== undefined || item.patch !== undefined || item.forceFull)) {
          patchObjects.push(item);
        } else {
          restOps.push(item);
        }
      }
      consumedOps = restOps;

      const prevModel = entry.model || entry.committedModel;
      const kernelBaseModel = entry.committedModel || prevModel;
      const infoVpUsable = info.viewport && (info.viewport.initialized === true || (Number(info.viewport.width) > 0 && Number(info.viewport.height) > 0));
      const baseVpForModel = prevModel.viewport || entry.viewport;
      const vp = infoVpUsable
        ? normalizeViewportInput(info.viewport, baseVpForModel)
        : normalizeViewportInput(baseVpForModel, baseVpForModel);

      // Unwrap envelope ops if present
      let effectiveConsumed = consumedOps;
      if (consumedOps.length === 1 && isPlainObject(consumedOps[0]) && consumedOps[0].__ownBridgeEnvelope === true) {
        effectiveConsumed = Array.isArray(consumedOps[0].ops) ? consumedOps[0].ops : [];
        entry._stagedInvalidate = Boolean(consumedOps[0].invalidate);
      }

      const wantsInvalidate = Boolean(
        info.invalidation !== undefined && info.invalidation !== null
        || info.invalidate === true
        || (info.context && info.context.invalidate === true)
        || entry._stagedInvalidate
        || containsExplicitInvalidate(effectiveConsumed)
        || containsExplicitInvalidate(rawInfoOps),
      );

      const buildStagedDeltaReturn = (nextModel, kernelPatch, extraMeta = {}) => {
        const vpChangedFlag = vpChanged(kernelBaseModel.viewport, nextModel.viewport);
        if (vpChangedFlag) nextModel.viewport = vpChangedFlag ? vp : nextModel.viewport;
        if (vpChangedFlag) kernelPatch.viewport = nextModel.viewport;

        const hasNodesDiff = Boolean(kernelPatch.nodes && kernelPatch.nodes.some((n) => !kernelBaseModel.nodes.has(n.key)))
          || Boolean(kernelPatch.remove && kernelPatch.remove.length > 0);
        const structuralFlag = Boolean(extraMeta.structural) || hasNodesDiff;

        if (structuralFlag) {
          // Structural changes go through M28 native _runLocalFull so record geometry buffers resize cleanly.
          entry._stagedNextModel = nextModel;
          entry._stagedKernelPatch = null;
          return { needsFull: true };
        }

        const hasRealOps = Object.keys(kernelPatch).some((k) => k !== 'reasonTag' && k !== 'ops');
        const opsCount = Array.isArray(kernelPatch.ops) ? kernelPatch.ops.length : 0;
        if (!hasRealOps && opsCount === 0 && !wantsInvalidate) {
          entry.model = cloneModel(nextModel);
          if (entry.committedModel) entry.committedModel = cloneModel(nextModel);
          return null;
        }

        entry._stagedNextModel = nextModel;
        entry._stagedKernelPatch = kernelPatch;
        entry._stagedInvalidate = Boolean(wantsInvalidate);

        const marker = [{ op: LK2_OPCODES.INVALIDATE, kind: 0, nodeId: entry.nodeIds[0] || 1, __ownBridgeStaged: true }];
        Object.defineProperty(marker, '__ownTreeKey', { value: entry.treeKey, enumerable: false, configurable: true });
        Object.defineProperty(marker, '__ownInstanceId', { value: entry.instanceId, enumerable: false, configurable: true });
        return marker;
      };

      if (dirtyMeta && Array.isArray(dirtyMeta.items) && dirtyMeta.items.length > 0) {
        const itemsAllSlots = dirtyMeta.items.every((it) => it == null || typeof it === 'string' || (isPlainObject(it) && !it.op));
        if (effectiveConsumed.length > 0 && !itemsAllSlots) {
          dirtyMetadata.set(record.instanceId, { items: dirtyMeta.items });
          // fall through to handle effectiveConsumed, then merge items afterwards via patchObjects
        } else {
          const applied = applySlotChangesToModel(prevModel, dirtyMeta.items, {
            rootPx: entry.rootPx,
            slotDefs: entry.slotDefs || [],
            instance: entry.handle || entry.instance || null,
            slotValues: entry.slotValues,
            metricsRev: getMetricsRev(),
          });
          const commitList = dirtyMeta.items.filter((it) => it && typeof it === 'object' && (it.name || it.slotName));
          if (applied.needsFull) {
            entry._stagedNextModel = applied.model;
            return { needsFull: true };
          }
          const diff = buildAuditDeltaPatch(kernelBaseModel, applied.model, kernelBaseModel === prevModel ? applied.changedKeys : null, null, { viewport: vp });
          const res = buildStagedDeltaReturn(applied.model, diff.patch, {});
          entry._stagedSlotCommit = commitList;
          return res;
        }
      }

      if (patchObjects.length > 0 || effectiveConsumed.length > 0) {
        if (effectiveConsumed.length > 0 && onlyPaintPropOps(effectiveConsumed) && patchObjects.length === 0) {
          assertPaintPropOpsTargetExisting(entry, effectiveConsumed);
          if (!wantsInvalidate) return null;
        }
        const pureSlotItems = patchObjects.length === 0
          && effectiveConsumed.length > 0
          && !isLk2OpsList(effectiveConsumed)
          && isSlotChangeList(effectiveConsumed);
        if (pureSlotItems) {
          const applied = applySlotChangesToModel(prevModel, normalizeSlotInputForEntry(entry, effectiveConsumed), {
            rootPx: entry.rootPx,
            slotDefs: entry.slotDefs || [],
            instance: entry.handle || entry.instance || null,
            slotValues: entry.slotValues,
            metricsRev: getMetricsRev(),
          });
          const commitList = effectiveConsumed.filter((it) => it && typeof it === 'object' && (it.name || it.slotName));
          if (applied.needsFull) {
            entry._stagedNextModel = applied.model;
            return { needsFull: true };
          }
          const diff = buildAuditDeltaPatch(kernelBaseModel, applied.model, kernelBaseModel === prevModel ? applied.changedKeys : null, null, { viewport: vp });
          const res = buildStagedDeltaReturn(applied.model, diff.patch, {});
          if (res && commitList.length > 0) entry._stagedSlotCommit = commitList;
          return res;
        }
        const patchIn = patchObjects.length > 0 ? patchObjects[0] : effectiveConsumed;
        const r = applyRawPatchToModel(prevModel, patchObjects.length > 0 && effectiveConsumed.length > 0
          ? { ...patchIn, ops: (patchIn.ops || []).concat(effectiveConsumed) }
          : (patchObjects.length > 0 ? patchIn : effectiveConsumed),
        { rootPx: entry.rootPx, slotDefs: entry.slotDefs, metricsRev: getMetricsRev(), fontMetricsProvider, stylesMap: entry.lk2Styles, textsMap: entry.lk2Texts });
        if (r.lk2Styles) entry.lk2Styles = r.lk2Styles;
        if (r.lk2Texts) entry.lk2Texts = r.lk2Texts;
        if (r.model) r.model.viewport = vp;

        if (r.nonLayoutOnly && !wantsInvalidate && !patchObjects.length && !r.forceFull) {
          // Pure paint-only ops (e.g. {prop:'opacity'}) -> M28 native no-kernel skip.
          entry.model = cloneModel(r.model);
          if (entry.committedModel) entry.committedModel = cloneModel(r.model);
          return null;
        }

        if (r.forceFull) {
          entry._stagedNextModel = r.model;
          return { needsFull: true };
        }
        const diff = buildAuditDeltaPatch(kernelBaseModel, r.model, kernelBaseModel === prevModel ? r.changedKeys : null, r.removedKeys, { viewport: vp });
        if (r.kernelPatch && Object.keys(r.kernelPatch).length > 0 && (!isStructuralInput(effectiveConsumed))) {
          for (const [k, v] of Object.entries(r.kernelPatch)) if (diff.patch[k] === undefined) diff.patch[k] = v;
        }
        return buildStagedDeltaReturn(r.model, diff.patch, {
          structural: r.removedKeys && r.removedKeys.length > 0,
        });
      }

      if (wantsInvalidate) {
        const nextModel = cloneModel(prevModel);
        nextModel.viewport = vp;
        const ordered = nextModel.orderedKeys || nextModel.order;
        const patch = { ops: [{ op: 'invalidate', ...(ordered.length > 0 ? { key: ordered[0] } : {}) }] };
        if (vpChanged(prevKernelViewportOf(entry, kernelBaseModel), vp)) patch.viewport = vp;
        entry._stagedNextModel = nextModel;
        entry._stagedKernelPatch = patch;
        entry._stagedInvalidate = true;
        const marker = [{ op: LK2_OPCODES.INVALIDATE, kind: 0, nodeId: entry.nodeIds[0] || 1, __ownBridgeInvalidate: true, invalidation: info.invalidation || 'm28' }];
        Object.defineProperty(marker, '__ownTreeKey', { value: entry.treeKey, enumerable: false, configurable: true });
        Object.defineProperty(marker, '__ownInstanceId', { value: entry.instanceId, enumerable: false, configurable: true });
        return marker;
      }

      if (entry.handle && entry.handle.store && entry.slotDefs && entry.slotDefs.length > 0) {
        const applied = applySlotChangesToModel(prevModel, entry.slotDefs.map((s) => ({ name: s.name })), {
          rootPx: entry.rootPx,
          slotDefs: entry.slotDefs,
          instance: entry.handle,
          metricsRev: getMetricsRev(),
        });
        const diff = buildAuditDeltaPatch(kernelBaseModel, applied.model, applied.changedKeys, null);
        if (applied.needsFull) {
          entry._stagedNextModel = applied.model;
          return { needsFull: true };
        }
        if (!diff.hasOps) return null;
        return buildStagedDeltaReturn(applied.model, diff.patch, {});
      }

      // Default: if viewport changed on scheduler, deliver viewport delta via kernel rather than silent drop.
      if (vpChanged(kernelBaseModel.viewport, vp)) {
        const nextModel = cloneModel(prevModel);
        nextModel.viewport = vp;
        return buildStagedDeltaReturn(nextModel, { viewport: vp }, {});
      }

      return null;
    },

    schedulerBuildFullFn(record, info = {}) {
      const entry = record ? instances.get(record.instanceId) : null;
      if (!entry) return record ? (record.fullDescriptor || record.treeDescriptor || {}) : {};
      const staged = entry._stagedNextModel || entry.pendingModel || entry.model;
      const svp = info && info.scheduler && info.scheduler.viewport && info.scheduler.viewport.initialized
        ? { width: info.scheduler.viewport.width, height: info.scheduler.viewport.height, dpr: info.scheduler.viewport.dpr || 1 }
        : (info && info.viewport && info.viewport.width > 0 ? info.viewport : staged.viewport);
      if (staged) {
        const out = serializeModelToDescriptor(staged, { viewport: normalizeViewportInput(svp, staged.viewport) });
        out.__fromSchedulerBuildFull = true;
        // Preserve exact model.idByKey in entry before kernel mount:
        return out;
      }
      return {};
    },

    createScheduler(deps = {}) {
      const adapters = createSchedulerOwnKernelAdapters(bridge, deps.adapterOptions || {});
      const s = createLayoutScheduler(Object.assign({ clock: nowFn }, deps, {
        session: deps.session || bridge,
        sessionAdapter: deps.sessionAdapter || adapters.sessionAdapter,
        geometryStore: deps.geometryStore || bridge.geometryStore,
        buildDeltaFn: deps.buildDeltaFn || ((rec, info) => bridge.schedulerBuildDeltaFn(rec, info)),
        buildFullFn: deps.buildFullFn || ((rec, info) => bridge.schedulerBuildFullFn(rec, info)),
      }));
      bridge.scheduler = s;
      return s;
    },

    createSchedulerAdapters(options2 = {}) {
      return createSchedulerOwnKernelAdapters(bridge, options2);
    },

    registerInScheduler(instanceId, schedulerOrOptions = {}, maybeOptions = {}) {
      let scheduler = bridge.scheduler;
      let opts2 = maybeOptions || {};
      if (schedulerOrOptions && typeof schedulerOrOptions.registerInstance === 'function') {
        scheduler = schedulerOrOptions;
      } else if (isPlainObject(schedulerOrOptions)) {
        opts2 = schedulerOrOptions;
      }
      if (!scheduler) scheduler = bridge.createScheduler(opts.schedulerDeps || {});
      bridge.scheduler = scheduler;
      if (!opts2.keepExternalSessionAdapter && scheduler.sessionAdapter !== undefined) {
        const existing = scheduler.sessionAdapter;
        if (!existing || existing.__isOwnKernelLayoutBridgeAdapter !== true) {
          scheduler.sessionAdapter = bridge.createSchedulerAdapters().sessionAdapter;
          scheduler.session = bridge;
          scheduler.sessionMode = scheduler.sessionAdapter.mode;
        }
      }
      const entry = requireEntry(instanceId);
      return ensureRegisteredInScheduler(entry, opts2, scheduler);
    },

    flush(reason = 'bridge-flush') {
      if (bridge.scheduler) return bridge.scheduler.flush(reason);
      const results = [];
      for (const [id, meta] of dirtyMetadata) {
        if (instances.has(id)) results.push(bridge.applyDelta(id, meta.items, { reason }));
      }
      dirtyMetadata.clear();
      return { reason, results, kernelDeltaCalls: metrics.kernelDeltaCalls, fullFallbacks: metrics.fullFallbacks };
    },

    setOrigin(instanceId, x, y, options2 = {}) {
      const entry = requireEntry(instanceId);
      const opts2 = isPlainObject(options2) ? options2 : {};
      const rawNextX = safeCoordNumber(x);
      const rawNextY = safeCoordNumber(y);
      if (!Number.isFinite(rawNextX) || !Number.isFinite(rawNextY)) throw new TypeError('bridge.setOrigin: x, y must be finite');
      const nextX = Math.fround(rawNextX === 0 ? 0 : rawNextX);
      const nextY = Math.fround(rawNextY === 0 ? 0 : rawNextY);
      if (!Number.isFinite(nextX) || !Number.isFinite(nextY)) throw new TypeError('bridge.setOrigin: x, y must be finite');
      entry.originX = nextX;
      entry.originY = nextY;
      if (opts2.scrollX !== undefined) entry.scrollX = safeCoordFinite(opts2.scrollX, entry.scrollX);
      if (opts2.scrollY !== undefined) entry.scrollY = safeCoordFinite(opts2.scrollY, entry.scrollY);
      metrics.g0Translations += 1;
      if (bridge.scheduler && bridge.scheduler.records && bridge.scheduler.records.has(entry.instanceId) && !opts2.skipScheduler) {
        bridge.scheduler.setOrigin(entry.instanceId, nextX, nextY);
        if (opts2.flush !== false) bridge.scheduler.flush('origin-change');
      }
      bridge.syncGeometryStore(entry);
      if (bridge.geometryStore) bridge.geometryStore.updateOrigin(entry.instanceId, nextX, nextY, entry.scrollX, entry.scrollY);
      if (entry.schedulerRecord) writeSchedulerAbsolute(entry);
      return bridge.getRect(entry.instanceId, 0);
    },

    setOrigin2(instanceId, x, y, scrollX, scrollY) {
      return bridge.setOrigin(instanceId, x, y, { scrollX, scrollY });
    },

    setScrollOffset(instanceId, scrollX, scrollY) {
      const entry = requireEntry(instanceId);
      const nextScrollX = safeCoordNumber(scrollX);
      const nextScrollY = safeCoordNumber(scrollY);
      entry.scrollX = Number.isFinite(nextScrollX) ? Math.fround(nextScrollX === 0 ? 0 : nextScrollX) : 0;
      entry.scrollY = Number.isFinite(nextScrollY) ? Math.fround(nextScrollY === 0 ? 0 : nextScrollY) : 0;
      bridge.syncGeometryStore(entry);
      if (bridge.geometryStore) bridge.geometryStore.updateOrigin(entry.instanceId, entry.originX, entry.originY, entry.scrollX, entry.scrollY);
      if (entry.schedulerRecord) writeSchedulerAbsolute(entry);
      return bridge.getRect(entry.instanceId, 0);
    },

    getRelativeRect(instanceId, localIndex = 0) {
      const entry = requireEntry(instanceId);
      if (!Number.isInteger(localIndex) || localIndex < 0) {
        throw new RangeError(`getRelativeRect: localIndex must be a non-negative integer, got ${String(localIndex)}`);
      }
      bridge.syncGeometryStore(entry);
      const rel = entry.geometryTable.relativeRects;
      const b = localIndex * 4;
      if (b + 3 >= rel.length) throw new RangeError(`getRelativeRect: localIndex ${localIndex} out of range`);
      return makeRect(rel[b], rel[b + 1], rel[b + 2], rel[b + 3]);
    },

    getRect(instanceId, localIndex = 0) {
      const entry = requireEntry(instanceId);
      if (!Number.isInteger(localIndex) || localIndex < 0) {
        throw new RangeError(`getRect: localIndex must be a non-negative integer, got ${String(localIndex)}`);
      }
      if (bridge.scheduler && bridge.scheduler.records && typeof bridge.scheduler.records.has === 'function' && bridge.scheduler.records.has(entry.instanceId)) {
        if (entry.schedulerRecord && (entry.scrollX !== 0 || entry.scrollY !== 0)) {
          bridge.syncGeometryStore(entry);
          writeSchedulerAbsolute(entry);
        }
        return bridge.scheduler.getRect(entry.instanceId, localIndex);
      }
      bridge.syncGeometryStore(entry);
      return bridge.geometryStore.getAbsoluteRect(entry.instanceId, localIndex);
    },

    getAbsoluteRect(instanceId, localIndex = 0) {
      return bridge.getRect(instanceId, localIndex);
    },

    clientRect(instanceId, localIndex) {
      return bridge.getRect(instanceId, localIndex || 0);
    },

    getClientRects(instanceId) {
      const entry = requireEntry(instanceId);
      bridge.syncGeometryStore(entry);
      const count = entry.soa && typeof entry.soa.boxCount === 'number'
        ? entry.soa.boxCount
        : (entry.geometryTable.relativeRects.length >>> 2);
      const out = [];
      const rel = entry.geometryTable.relativeRects;
      const ox = Math.fround(entry.originX - entry.scrollX);
      const oy = Math.fround(entry.originY - entry.scrollY);
      for (let i = 0; i < count; i += 1) {
        const b = i * 4;
        if (b + 3 >= rel.length) break;
        out.push(makeRect(rel[b] + ox, rel[b + 1] + oy, rel[b + 2], rel[b + 3]));
      }
      return out;
    },

    getKernelNodeId(instanceId, localNodeIndex) {
      const entry = requireEntry(instanceId);
      return entry.localToKernel.get(localNodeIndex);
    },

    getLocalNodeIndex(instanceId, kernelNodeId) {
      const entry = requireEntry(instanceId);
      return entry.kernelToLocal.get(kernelNodeId);
    },

    getInstanceState(instanceId) {
      return instances.get(instanceId) || null;
    },

    hasInstance(instanceId) {
      return instances.has(instanceId) && !instances.get(instanceId).detached;
    },

    hasTree(treeKey) {
      try {
        return Boolean(resolveEntry(treeKey)) || directTreeEntries.has(treeKey) || sessionHasTreeSafe(session, treeKey);
      } catch {
        return false;
      }
    },

    sessionInfo(ref) {
      const entry = resolveEntry(ref);
      return sessionInfoSafe(session, entry ? entry.treeKey : ref);
    },

    syncGeometryStore(entryOrId) {
      const entry = entryOrId && entryOrId.geometryTable ? entryOrId : instances.get(entryOrId);
      if (!entry || !entry.geometryTable) return;
      if (entry.schedulerRecord) {
        entry.originX = entry.schedulerRecord.originX;
        entry.originY = entry.schedulerRecord.originY;
      }
      const t = entry.geometryTable;
      t.originX = entry.originX;
      t.originY = entry.originY;
      t.scrollX = entry.scrollX;
      t.scrollY = entry.scrollY;
      const ox = Math.fround(entry.originX - entry.scrollX);
      const oy = Math.fround(entry.originY - entry.scrollY);
      for (let i = 0; i + 3 < t.relativeRects.length; i += 4) {
        t.screenRects[i] = Math.fround(t.relativeRects[i] + ox);
        t.screenRects[i + 1] = Math.fround(t.relativeRects[i + 1] + oy);
        t.screenRects[i + 2] = t.relativeRects[i + 2];
        t.screenRects[i + 3] = t.relativeRects[i + 3];
      }
    },

    detach(instanceId) {
      const entry = resolveEntry(instanceId);
      if (entry) {
        entry.detached = true;
        if (entry.treeKey && sessionHasTreeSafe(session, entry.treeKey) && typeof session.dispose === 'function') {
          try { session.dispose(entry.treeKey); } catch {}
        }
        releaseTreeKey(entry);
        dirtyMetadata.delete(entry.instanceId);
        if (bridge.scheduler && bridge.scheduler.records && bridge.scheduler.records.has(entry.instanceId)) {
          try { bridge.scheduler.unregisterInstance(entry.instanceId); } catch {}
        }
        if (bridge.geometryStore) bridge.geometryStore.delete(entry.instanceId);
        entry.nodeIds = [];
        entry.orderedKeys = [];
        if (entry.keyToNodeId) entry.keyToNodeId.clear();
        entry.localToKernel.clear();
        entry.kernelToLocal.clear();
        entry._stagedNextModel = null;
        entry._stagedKernelPatch = null;
        if (entry.model) entry.model.nodes.clear();
        if (entry.committedModel) entry.committedModel.nodes.clear();
        entry.model = null;
        entry.committedModel = null;
        entry.pendingModel = null;
        entry.soa = null;
        entry.geometryTable.nodeIds = [];
        entry.geometryTable.localIndicesByKernelId.clear();
        entry.geometryTable.localRects.fill(0);
        entry.geometryTable.relativeRects.fill(0);
        entry.geometryTable.screenRects.fill(0);
        instances.delete(entry.instanceId);
        metrics.detachCalls += 1;
        return true;
      }
      if (typeof instanceId === 'string' || typeof instanceId === 'number') {
        if (directTreeEntries.has(instanceId)) {
          directTreeEntries.delete(instanceId);
          if (sessionHasTreeSafe(session, instanceId) && typeof session.dispose === 'function') {
            try { session.dispose(instanceId); } catch {}
          }
          metrics.detachCalls += 1;
          return true;
        }
        if (sessionHasTreeSafe(session, instanceId) && typeof session.dispose === 'function') {
          try {
            const ok = session.dispose(instanceId);
            if (ok) { metrics.detachCalls += 1; return true; }
          } catch {}
        }
      }
      return false;
    },

    dispose(ref) {
      if (ref === undefined) { bridge.disposeAll(); return true; }
      return bridge.detach(ref);
    },

    detachAll() {
      for (const id of Array.from(instances.keys())) bridge.detach(id);
      for (const key of Array.from(directTreeEntries.keys())) bridge.detach(key);
    },

    disposeAll(options2 = {}) {
      bridge.detachAll();
      if (ownsSession || options2.disposeSession === true) {
        if (typeof session.disposeAll === 'function') session.disposeAll();
        else if (typeof session.dispose === 'function') session.dispose();
      }
    },
  };

  const directTreeEntries = new Map();
  const treeBindingWeakMap = new WeakMap();
  const treeKeyTokenByInstance = new Map();
  bridge.treeKeyTokens = treeKeyTokenByInstance;
  bridge.getTreeKeyWeakToken = (ref) => {
    const entry = resolveEntry(ref) || instances.get(ref);
    return entry ? (treeKeyTokenByInstance.get(entry.instanceId) || null) : null;
  };
  bridge.isTreeKeyWeaklyBound = (token) => Boolean(token && treeBindingWeakMap.has(token));
  bridge.getLiveWeakBindingCount = () => treeKeyTokenByInstance.size;

  const origDetachImpl = bridge.detach;
  bridge.detach = (instanceId) => {
    const entryBefore = resolveEntry(instanceId);
    const token = entryBefore ? treeKeyTokenByInstance.get(entryBefore.instanceId) : null;
    const ok = origDetachImpl(instanceId);
    if (entryBefore) {
      if (token) treeBindingWeakMap.delete(token);
      treeKeyTokenByInstance.delete(entryBefore.instanceId);
    }
    return ok;
  };

  const origDisposeAll = bridge.disposeAll;
  bridge.disposeAll = (options2 = {}) => {
    for (const entry of instances.values()) {
      const token = treeKeyTokenByInstance.get(entry.instanceId);
      if (token) treeBindingWeakMap.delete(token);
    }
    treeKeyTokenByInstance.clear();
    origDisposeAll(options2);
  };

  bridge.geometryStore = opts.geometryStore || buildGeometryStore({
    originFor: (instanceId) => {
      const entry = instances.get(instanceId);
      return entry ? { x: entry.originX, y: entry.originY, scrollX: entry.scrollX, scrollY: entry.scrollY } : undefined;
    },
  });

  function runSessionDeltaWithSelfHealForEntry(tempEntry, auditPatch, viewport, originalPayload) {
    const prevIds = tempEntry.nodeIds.slice();
    let res = null;
    let err = null;
    const st0 = getSessionStatsSafe(session);
    const d0 = st0 ? st0.deltaCount : 0;
    const f0 = st0 ? st0.fullCount : 0;
    try {
      res = session.updateDelta(tempEntry.treeKey, auditPatch, { autoResync: false });
    } catch (e) { err = e; }
    const st1 = getSessionStatsSafe(session);
    const dMade = st1 ? Math.max(0, st1.deltaCount - d0) : 1;
    const fMade = st1 ? Math.max(0, st1.fullCount - f0) : 0;
    metrics.kernelDeltaCalls += dMade;
    metrics.kernelFullCalls += fMade;
    const status = err ? (err.status || 1) : (res && res.status !== undefined ? res.status : 0);
    const infoAfter = sessionInfoSafe(session, tempEntry.treeKey);
    const liveAfter = !infoAfter || infoAfter.live !== false;
    if (!err && status === AUDIT_STATUS_OK && !res.needsFull && liveAfter) {
      if (originalPayload && originalPayload.viewport) tempEntry.viewport = normalizeViewportInput(originalPayload.viewport, tempEntry.viewport);
      refreshDirectEntryListFromKernel(tempEntry, res);
      const soa = buildBridgeSoaFromKernel(tempEntry, res, false, { prevLiveIds: prevIds });
      syncEntryGeometry(tempEntry, soa, false);
      return {
        ...baseResultFields(tempEntry, dMade, fMade),
        ok: true, status: 0, kind: 'delta', fallback: false, healed: false, needsFull: false,
        kernelSteps: dMade || 1, boxCount: soa.boxCount, soa, boxesSoA: soa,
        nodeIds: tempEntry.nodeIds.slice(), response: res,
        ...geometryArrays(tempEntry),
      };
    }
    // Self-heal via Full from current model snapshot
    if (originalPayload) {
      const merged = applyRawPatchToModel(tempEntry.model || createEmptyDirectModel(viewport), originalPayload, { viewport });
      if (merged && merged.model) tempEntry.model = merged.model;
    }
    const modelToSend = tempEntry.model || reconstructModelFromSessionTree(session, tempEntry.treeKey, viewport, defaultRootPx);
    if (!modelToSend) {
      const failRes = {
        ...baseResultFields(tempEntry, dMade, fMade),
        ok: false, status: status || 1, needsFull: true, fallback: true, kind: 'full', kernelSteps: dMade,
        soa: tempEntry.soa || null, boxesSoA: null, error: err || new Error('own-l2 bridge: cannot rebuild model for Full self-heal'),
      };
      notifyFallback(tempEntry, 'direct-sendDelta-self-heal-failed', failRes);
      return failRes;
    }
    const fullRes = runKernelFull(tempEntry, modelToSend, viewport || modelToSend.viewport, 'direct-sendDelta-status-' + status, true);
    directTrees.set(tempEntry.treeKey, tempEntry);
    return fullRes;
  }

  function reconstructModelFromSessionTree(sess, treeKey, viewport, rootPx) {
    try {
      const rec = sess._trees instanceof Map ? sess._trees.get(treeKey) : null;
      if (rec && rec.nodes instanceof Map && rec.orderedNodes) {
        const nodes = rec.orderedNodes.map((n) => ({
          key: n.key,
          parentKey: n.parentKey === undefined ? null : n.parentKey,
          order: n.order || 0,
          tag: n.tag || 'div',
          style: sess._stylesById && sess._stylesById.get(n.styleId) ? { ...sess._stylesById.get(n.styleId) } : {},
          ...(n.bundle && n.bundle.text ? { textBundle: n.bundle } : {}),
        }));
        return buildModelFromInput({ viewport: rec.viewport || viewport, nodes, roots: rec.roots }, { viewport: rec.viewport || viewport, rootPx });
      }
    } catch {}
    return null;
  }

  function refreshDirectEntryListFromKernel(tempEntry, res) {
    const k = res && res.boxesSoA;
    if (!k || !Array.isArray(k.nodeKeys)) return;
    tempEntry.orderedKeys = k.nodeKeys.slice();
    tempEntry.nodeIds = tempEntry.orderedKeys.map((key, i) => {
      const model = tempEntry.model;
      if (model && model.idByKey && model.idByKey.has(key)) return model.idByKey.get(key);
      if (typeof key === 'number' && key > 0) return key;
      return i + 1;
    });
    tempEntry.keyToNodeId = new Map(tempEntry.orderedKeys.map((k, i) => [k, tempEntry.nodeIds[i]]));
    tempEntry.geometryTable.nodeIds = tempEntry.nodeIds.slice();
  }

  function refreshDirectEntryList(tempEntry, model) {
    tempEntry.orderedKeys = (model.orderedKeys || model.order || []).slice();
    tempEntry.nodeIds = tempEntry.orderedKeys.map((k, i) => (model.idByKey && model.idByKey.get(k)) || (i + 1));
    tempEntry.keyToNodeId = new Map(tempEntry.orderedKeys.map((k, i) => [k, tempEntry.nodeIds[i]]));
    tempEntry.geometryTable.nodeIds = tempEntry.nodeIds.slice();
  }

  function makeDirectTreeEntry(treeKey, model) {
    const keys = (model.orderedKeys || model.order || []).slice();
    const ids = keys.map((k, i) => (model.idByKey && model.idByKey.get(k)) || (i + 1));
    const geometryTable = {
      nodeIds: ids,
      localIndicesByKernelId: new Map(ids.map((id, i) => [id, i])),
      localRects: new Float32Array(Math.max(1, ids.length) * 4),
      relativeRects: new Float32Array(Math.max(1, ids.length) * 4),
      screenRects: new Float32Array(Math.max(1, ids.length) * 4),
      originX: 0,
      originY: 0,
      scrollX: 0,
      scrollY: 0,
      transformMode: 'none',
      nonAxisAlignedNodes: [],
      frameStamp: 0,
    };
    return {
      instanceId: treeKey,
      treeKey,
      sessionId: null,
      model: cloneModelSafe(model),
      committedModel: cloneModelSafe(model),
      pendingModel: null,
      orderedKeys: keys,
      nodeIds: ids,
      keyToNodeId: new Map(keys.map((k, i) => [k, ids[i]])),
      nextLocalNodeId: Math.max(ids.length, ids.reduce((m, v) => Math.max(m, v), 0)) + 1,
      originX: 0,
      originY: 0,
      scrollX: 0,
      scrollY: 0,
      viewport: normalizeViewportInput(model.viewport),
      soa: null,
      geometryTable,
      schedulerRecord: null,
      detached: false,
    };
  }

  return bridge;
}

function vpChanged(a, b) {
  if (!a || !b) return false;
  return a.width !== b.width || a.height !== b.height || (a.dpr || 1) !== (b.dpr || 1);
}

function prevKernelViewportOf(entry, model) {
  return (entry && entry.committedViewport) || (model && model.viewport) || DEFAULT_VIEWPORT;
}

function sameArray(a, b) {
  if (!a || !b || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) if (a[i] !== b[i]) return false;
  return true;
}

function isInvalidateOpLike(o) {
  if (!o || typeof o !== 'object') return false;
  const name = String(o.op ?? o.type ?? '').replace(/[_\-\s]/g, '').toLowerCase();
  return name === 'invalidate' || o.op === LK2_OPCODES.INVALIDATE;
}

function hasNewNodesInPatch(patch, baseModel) {
  if (!patch || !Array.isArray(patch.nodes)) return false;
  for (const n of patch.nodes) {
    if (n && n.key !== undefined && baseModel && baseModel.nodes && !baseModel.nodes.has(n.key)) return true;
  }
  return false;
}

function createEmptyDirectModel(viewport) {
  return {
    viewport: normalizeViewportInput(viewport),
    nodes: new Map(),
    order: [],
    orderedKeys: [],
    rootKeys: [],
    idByKey: new Map(),
    keyById: new Map(),
    nextNodeId: 1,
    rootPx: 16,
    metricsRev: 0,
  };
}

function isOnlyLayoutKeys(styleObj) {
  if (!styleObj || typeof styleObj !== 'object') return true;
  return Object.keys(styleObj).every((k) => isLayoutStyleProp(k));
}

function cloneModelSafe(model) {
  try {
    const c = cloneModel(model);
    if (model._lk2Styles) c._lk2Styles = new Map(model._lk2Styles);
    else if (model._initialLk2Styles) c._lk2Styles = new Map(model._initialLk2Styles);
    if (model._lk2Texts) c._lk2Texts = new Map(model._lk2Texts);
    else if (model._initialLk2Texts) c._lk2Texts = new Map(model._initialLk2Texts);
    return c;
  } catch { return model; }
}

function normalizeItemsList(incoming) {
  if (Array.isArray(incoming)) return incoming.slice();
  return [incoming];
}

function toDirectAuditPatch(payload) {
  if (Array.isArray(payload.ops)) return payload;
  if (Array.isArray(payload.nodes)) {
    return {
      nodes: payload.nodes.map((n) => ({
        key: n.key !== undefined ? n.key : n.id,
        ...(n.style ? { style: n.style } : {}),
        ...(n.text !== undefined ? { text: n.text } : {}),
      })),
      ...(payload.remove ? { remove: payload.remove } : {}),
      ...(payload.viewport ? { viewport: payload.viewport } : {}),
    };
  }
  return payload;
}

function buildDirectSoaFromKernel(res) {
  const k = res && res.boxesSoA;
  const count = k ? k.boxCount : 0;
  const boxIds = new Uint32Array(count);
  const boxRect = new Float32Array(count * 4);
  for (let i = 0; i < count; i += 1) {
    boxIds[i] = k.nodeIds[i] || 0;
    boxRect[i * 4] = k.x[i];
    boxRect[i * 4 + 1] = k.y[i];
    boxRect[i * 4 + 2] = k.w[i];
    boxRect[i * 4 + 3] = k.h[i];
  }
  return {
    boxCount: count,
    boxIds,
    boxRect,
    fullSnapshot: true,
    nodeIds: k ? k.nodeIds : new Uint32Array(0),
    x: k ? k.x : new Float32Array(0),
    y: k ? k.y : new Float32Array(0),
    w: k ? k.w : new Float32Array(0),
    h: k ? k.h : new Float32Array(0),
    nodeKeys: k ? k.nodeKeys : [],
  };
}

export function createSchedulerOwnKernelAdapters(bridge, options = {}) {
  if (!bridge || typeof bridge.sendFull !== 'function' || typeof bridge.sendDelta !== 'function') {
    throw new TypeError('createSchedulerOwnKernelAdapters: bridge must provide sendFull and sendDelta');
  }
  const opts = isPlainObject(options) ? options : {};
  const boxCoordSpace = opts.boxCoordSpace || 'component-relative';
  const ownsBridgeInstances = opts.ownsBridgeInstances === true;
  let logicalClock = 0;
  const nowFn = typeof opts.now === 'function' ? opts.now : (typeof bridge.now === 'function' ? bridge.now : () => { logicalClock += 1; return logicalClock; });

  function findEntry(context, payload) {
    const ctx = isPlainObject(context) ? context : {};
    const rec = ctx.record || (isPlainObject(payload) && payload.instanceId !== undefined && payload.relativeRects ? payload : null);
    const candidates = [];
    if (rec && rec.instanceId !== undefined) candidates.push(rec.instanceId);
    if (ctx.instanceId !== undefined) candidates.push(ctx.instanceId);
    if (isPlainObject(payload) && payload.instanceId !== undefined) candidates.push(payload.instanceId);
    if (isPlainObject(payload) && payload.treeKey !== undefined) candidates.push(payload.treeKey);
    if (ctx.treeKey !== undefined) candidates.push(ctx.treeKey);
    if (opts.instanceId !== undefined) candidates.push(opts.instanceId);
    if (opts.treeKey !== undefined) candidates.push(opts.treeKey);

    // Hidden non-enumerable routing tags from M28 simple adapter envelope propagation
    const hiddenTreeKey = (Array.isArray(payload) && payload.__ownTreeKey !== undefined)
      ? payload.__ownTreeKey
      : (isPlainObject(payload) && payload.__ownTreeKey !== undefined ? payload.__ownTreeKey : undefined);
    const hiddenInstanceId = (Array.isArray(payload) && payload.__ownInstanceId !== undefined)
      ? payload.__ownInstanceId
      : (isPlainObject(payload) && payload.__ownInstanceId !== undefined ? payload.__ownInstanceId : undefined);
    if (hiddenInstanceId !== undefined) candidates.push(hiddenInstanceId);
    if (hiddenTreeKey !== undefined) candidates.push(hiddenTreeKey);

    for (const c of candidates) {
      if (bridge.instances.has(c)) return bridge.instances.get(c);
      for (const entry of bridge.instances.values()) {
        if (entry.treeKey === c) return entry;
      }
    }

    const liveEntries = [];
    for (const entry of bridge.instances.values()) if (!entry.detached) liveEntries.push(entry);

    if (liveEntries.length === 1) return liveEntries[0];

    if (liveEntries.length > 1) {
      const opList = Array.isArray(payload) ? payload : (isPlainObject(payload) && Array.isArray(payload.ops) ? payload.ops : null);
      if (opList && opList.length > 0) {
        const idSet = new Set();
        for (const op of opList) {
          if (!op || typeof op !== 'object') continue;
          if (typeof op.nodeId === 'number') idSet.add(op.nodeId);
          if (op.record && typeof op.record.id === 'number') idSet.add(op.record.id);
          if (Array.isArray(op.childIds)) for (const id of op.childIds) if (typeof id === 'number') idSet.add(id);
        }
        if (idSet.size > 0) {
          const matches = liveEntries.filter((entry) => entry.nodeIds && entry.nodeIds.some((id) => idSet.has(id)));
          if (matches.length === 1) return matches[0];
        }
      }
      // Ambiguous multi-instance without context/treeKey: refuse to guess and never corrupt another tree.
      const err = new Error('ambiguous multi-instance sendDelta/sendFull without context: pass sessionAdapter: adapters.sessionAdapter, buildDeltaFn, or adapters.session.forInstance(instanceId)');
      err.code = 'AMBIGUOUS_INSTANCE_ROUTING';
      throw err;
    }

    return null;
  }

  function viewportFor(record, scheduler, context) {
    if (context && context.viewport) {
      const cv = context.viewport;
      if (cv.initialized || (cv.width !== undefined && cv.width > 0)) {
        return normalizeViewportInput(cv, { width: 800, height: 600, dpr: 1 });
      }
    }
    if (opts.viewport) return normalizeViewportInput(typeof opts.viewport === 'function' ? opts.viewport(record) : opts.viewport);
    const svp = scheduler && scheduler.viewport;
    const entry = record ? findEntry({ record }, null) : null;
    const fallback = entry ? entry.viewport : { width: 800, height: 600, dpr: 1 };
    const w = svp && svp.initialized && svp.width > 0 ? svp.width : (record && record.cbW > 0 ? record.cbW : fallback.width);
    const h = svp && svp.initialized && svp.height > 0 ? svp.height : (record && record.cbH > 0 ? record.cbH : fallback.height);
    const dpr = svp && svp.dpr > 0 ? svp.dpr : (fallback.dpr || 1);
    return { width: w, height: h, dpr };
  }

  function cloneSoaExact(soa, fullSnapshot) {
    if (!soa) return null;
    const count = soa.boxCount || 0;
    return {
      boxCount: count,
      stride: 4,
      boxIds: soa.boxIds ? soa.boxIds.slice(0, count) : new Uint32Array(count),
      boxRect: soa.boxRect ? soa.boxRect.slice(0, count * 4) : new Float32Array(count * 4),
      boxFlags: soa.boxFlags ? soa.boxFlags.slice(0, count) : new Uint8Array(count).fill(3),
      boxDirtyStamp: soa.boxDirtyStamp ? soa.boxDirtyStamp.slice(0, count).map(() => soa.frameStamp) : new Uint32Array(count).fill(1),
      removedCount: fullSnapshot ? 0 : (soa.removedCount || 0),
      removedIds: soa.removedIds ? soa.removedIds.slice(0, fullSnapshot ? 0 : (soa.removedCount || 0)) : new Uint32Array(0),
      frameStamp: soa.frameStamp || 1,
      fullSnapshot: Boolean(fullSnapshot),
      flags: fullSnapshot ? 1 : 0,
      status: 0,
      nodeIds: soa.nodeIds ? soa.nodeIds.slice(0, count) : new Uint32Array(count),
      x: soa.x ? soa.x.slice(0, count) : new Float32Array(count),
      y: soa.y ? soa.y.slice(0, count) : new Float32Array(count),
      w: soa.w ? soa.w.slice(0, count) : new Float32Array(count),
      h: soa.h ? soa.h.slice(0, count) : new Float32Array(count),
      nodeKeys: Array.isArray(soa.nodeKeys) ? soa.nodeKeys.slice(0, count) : [],
    };
  }

  function ensureM28RecordBuffersFit(record, entry, nodeIds, count) {
    if (!record) return;
    const ids = Array.isArray(nodeIds) && nodeIds.length === count
      ? nodeIds.slice()
      : (entry && entry.nodeIds ? entry.nodeIds.slice(0, count) : Array.from({ length: count }, (_, i) => i + 1));
    if (!Array.isArray(record.nodeIds) || record.nodeIds.length !== ids.length || record.nodeIds.some((v, i) => v !== ids[i])) {
      record.nodeIds = ids;
    }
    const n4 = ids.length * 4;
    if (!record.relativeRects || record.relativeRects.length !== n4) record.relativeRects = new Float32Array(n4);
    if (!record.absoluteRects || record.absoluteRects.length !== n4) record.absoluteRects = new Float32Array(n4);
    // M28 allocates lastCommittedAbsRects once at registerInstance; resize if node count changed so .set never throws.
    if (record.lastCommittedAbsRects && record.lastCommittedAbsRects.length !== n4) {
      record.lastCommittedAbsRects = new Float32Array(n4);
    }
  }

  function toM28Response(res, responseKind, ctx = {}, fromFull = false) {
    if (!res || typeof res !== 'object') {
      return { status: 2, needsFull: true, healed: false, kind: responseKind || 'full', kernelSteps: 0 };
    }
    const entry = res.instanceId !== undefined ? bridge.instances.get(res.instanceId) : findEntry(ctx, res);
    const kernelSteps = typeof res.kernelSteps === 'number' ? res.kernelSteps : 1;

    // Never report ok when kernel did not apply or failed.
    if (!res.ok) {
      return {
        status: res.status !== undefined ? res.status : 2,
        ok: false,
        kind: fromFull ? 'full' : (responseKind || res.kind || 'delta'),
        healed: false,
        fullSnapshot: false,
        needsFull: Boolean(res.needsFull !== undefined ? res.needsFull : true),
        kernelSteps,
        treeKey: res.treeKey,
        instanceId: res.instanceId,
        error: res.error,
        code: res.code,
      };
    }

    // Pure local paint-only / no-op reuse inside scheduler -> skip via status 0 with zero boxes only if not layout-required.
    const isFullKind = Boolean(fromFull || res.kind === 'full' || res.fullSnapshot === true);
    const isFallbackFull = Boolean(res.fallback && res.kind === 'full');
    const isFullSnapshot = Boolean(isFullKind || res.healed || isFallbackFull);

    const entryIds = entry ? entry.nodeIds.slice() : (Array.isArray(res.nodeIds) ? res.nodeIds.slice() : []);
    const record = ctx && ctx.record ? ctx.record : (entry ? entry.schedulerRecord : null);
    const prevRecordNodeIds = record && Array.isArray(record.nodeIds) ? record.nodeIds.slice() : [];
    const sameNodesAsRecord = prevRecordNodeIds.length === entryIds.length && prevRecordNodeIds.every((v, i) => v === entryIds[i]);

    // If delta changed node set/order, commit via fullSnapshot so M28 rebuilds relativeRects from full snapshot.
    const forceFullSnapshotCommit = Boolean(res.structureChanged) || (!fromFull && !sameNodesAsRecord && res.kind !== 'reused');
    if (record && sameNodesAsRecord === false && !forceFullSnapshotCommit) {
      record.nodeIds = entryIds.slice();
    } else if (record) {
      // Keep record.nodeIds pointing to the same stable IDs in the exact current order.
      record.nodeIds = entryIds.slice();
    }

    if (isFullSnapshot || forceFullSnapshotCommit) {
      const finalFull = isFullSnapshot || forceFullSnapshotCommit;
      ensureM28RecordBuffersFit(record, entry, entryIds, entryIds.length);
      const soa = cloneSoaExact(res.boxesSoA || res.soa, true);
      if (soa) {
        // Ensure boxIds match record.nodeIds order so M28 maps ids cleanly
        if (entryIds.length === soa.boxIds.length && entryIds.length > 0) {
          soa.boxIds.set(entryIds);
          soa.nodeIds.set(entryIds);
        }
        if (soa.boxDirtyStamp) soa.boxDirtyStamp.fill(soa.frameStamp);
      }
      const rel = entry ? entry.geometryTable.relativeRects : (res.relativeRects || new Float32Array(entryIds.length * 4));
      if (record) {
        record.nodeIds = entryIds.slice();
        if (!record.lastCommittedAbsRects || record.lastCommittedAbsRects.length !== entryIds.length * 4) {
          record.lastCommittedAbsRects = new Float32Array(entryIds.length * 4);
        }
        // Pre-populate relativeRects snapshot in model order so even record.nodeIds mismatches cannot throw.
        record.relativeRects = new Float32Array(rel.slice(0, entryIds.length * 4));
        record.absoluteRects = new Float32Array(rel.length);
      }
      return {
        status: 0,
        ok: true,
        kind: 'full',
        bridgeKind: res.kind,
        healed: Boolean(res.healed || forceFullSnapshotCommit || (fromFull && isFallbackFull)),
        fallback: Boolean(res.fallback),
        fullSnapshot: true,
        needsFull: false,
        kernelSteps: kernelSteps || 1,
        attempts: Array.isArray(res.attempts) && res.attempts.length > 0 ? res.attempts : [{ kind: 'full', status: 0 }],
        treeKey: res.treeKey,
        sessionId: res.sessionId,
        instanceId: res.instanceId,
        kernelDeltaCalls: res.kernelDeltaCalls,
        fullFallbacks: res.fullFallbacks,
        boxCount: soa ? soa.boxCount : entryIds.length,
        frameStamp: soa ? soa.frameStamp : undefined,
        boxCoordSpace: 'component-relative',
        boxesSoA: soa,
        soa,
      };
    }

    // Pure delta with unchanged node set & order: return boxesSoA snapshot and matching relativeRects.
    const soa = cloneSoaExact(res.boxesSoA || res.soa, true);
    if (record && !record.lastCommittedAbsRects) {
      record.lastCommittedAbsRects = new Float32Array(record.absoluteRects ? record.absoluteRects.length : entryIds.length * 4);
    }
    const rel = res.relativeRects ? new Float32Array(res.relativeRects) : (entry ? new Float32Array(entry.geometryTable.relativeRects) : undefined);
    const out = {
      status: 0,
      ok: true,
      kind: 'delta',
      bridgeKind: res.kind,
      healed: false,
      fallback: false,
      fullSnapshot: false,
      needsFull: false,
      kernelSteps: kernelSteps || 1,
      attempts: [{ kind: 'delta', status: 0 }],
      treeKey: res.treeKey,
      sessionId: res.sessionId,
      instanceId: res.instanceId,
      kernelDeltaCalls: res.kernelDeltaCalls,
      fullFallbacks: res.fullFallbacks,
      boxCount: entryIds.length,
      frameStamp: soa ? soa.frameStamp : undefined,
      boxCoordSpace: 'component-relative',
    };
    if (rel && rel.length === entryIds.length * 4) {
      out.relativeRects = rel;
    } else if (soa) {
      // Let extractResponseEntries extract from boxesSoA with fullSnapshot:true
      soa.fullSnapshot = true;
      soa.flags = 1;
      out.fullSnapshot = true;
      out.boxesSoA = soa;
      out.soa = soa;
    }
    if (soa && !out.boxesSoA) { out.boxesSoA = soa; out.soa = soa; }
    return out;
  }

  function executeSchedulerDelta(entry, ops, ctx, viewport) {
    const res = bridge.applyDelta(entry.instanceId, ops, {
      viewport,
      reason: ctx.reason || 'm28-delta',
      cause: ctx.cause,
      fromScheduler: true,
    });
    if (res.kind === 'reused' && res.skippedKernel) {
      // Only honor pure non-layout skip if it was a paint-only update; viewport/invalidate must have executed kernel.
      return toM28Response(res, 'delta', ctx, false);
    }
    return toM28Response(res, res.kind === 'full' ? 'full' : 'delta', ctx, res.kind === 'full');
  }

  function sendDelta(ops, context) {
    const ctx = isPlainObject(context) ? context : {};
    const entry = findEntry(ctx, ops);
    const viewport = viewportFor(entry, ctx.scheduler, ctx);

    if (!entry) {
      // Unmounted M28 instance (e.g. registerInstance({ fullDescriptor }) without prior bridge.mount) has treeKey/instanceId on ctx.record.
      if (ctx.record) {
        if (ctx.record.instanceId !== undefined) {
          const byId = bridge.instances.get(ctx.record.instanceId);
          if (byId) return executeSchedulerDelta(byId, ops, ctx, viewport);
        }
        const fullSource = (ctx.record.fullDescriptor && typeof ctx.record.fullDescriptor === 'object' ? ctx.record.fullDescriptor : null)
          || (ctx.record.treeDescriptor && typeof ctx.record.treeDescriptor === 'object' ? ctx.record.treeDescriptor : null);
        if (fullSource && ctx.record.treeKey !== undefined) {
          try {
            bridge.mount(ctx.record.instanceId, fullSource, { treeKey: ctx.record.treeKey, viewport, originX: ctx.record.originX || 0, originY: ctx.record.originY || 0, registerInScheduler: false });
            const mounted = bridge.instances.get(ctx.record.instanceId);
            if (mounted) mounted.schedulerRecord = ctx.record;
            // Apply the current ops on top of the freshly mounted model:
            return executeSchedulerDelta(mounted, ops, ctx, viewport);
          } catch (mErr) {
            return { status: 2, ok: false, needsFull: true, kind: 'delta', error: mErr };
          }
        }
      }
      try {
        return bridge.sendDelta(ops, { ...ctx, viewport });
      } catch (err) {
        if (err && err.code === 'AMBIGUOUS_INSTANCE_ROUTING') {
          // Explicit needsFull signal to M28 rather than mutating an arbitrary tree.
          return { status: 1, ok: false, needsFull: true, kind: 'delta', healed: false, fullSnapshot: false, kernelSteps: 0, error: err, code: err.code };
        }
        throw err;
      }
    }

    if (entry._stagedKernelPatch && entry._stagedNextModel) {
      const nextModel = entry._stagedNextModel;
      const kernelPatch = entry._stagedKernelPatch;
      const commitList = entry._stagedSlotCommit;
      const wantsInv = Boolean(entry._stagedInvalidate);
      entry._stagedKernelPatch = null;
      entry._stagedNextModel = null;
      entry._stagedSlotCommit = null;
      entry._stagedInvalidate = false;
      if (commitList) {
        if (!entry.slotValues) entry.slotValues = {};
        for (const item of commitList) {
          const name = item.name || item.slotName;
          if (!name) continue;
          if ('value' in item && item.value !== undefined) entry.slotValues[name] = item.value;
        }
      }
      const res = bridge.applyDelta(entry.instanceId, null, {
        _precomputed: { nextModel, kernelPatch, explicitInvalidate: wantsInv },
        viewport,
        reason: ctx.reason || 'm28-delta',
        fromScheduler: true,
      });
      return toM28Response(res, res.kind === 'full' ? 'full' : 'delta', ctx, res.kind === 'full');
    }

    if (isPlainObject(ops) && ops.__ownBridgeInvalidate) {
      const res = bridge.applyDelta(entry.instanceId, { ops: [{ op: 'invalidate', key: entry.orderedKeys[0] }], ...(ops.invalidation === 'viewport' || (ops.invalidation && typeof ops.invalidation === 'object') ? { viewport: ops.viewport || viewport } : {}) }, { viewport, reason: ctx.reason || 'm28-invalidate', fromScheduler: true, invalidate: true });
      return toM28Response(res, res.kind === 'full' ? 'full' : 'delta', ctx, res.kind === 'full');
    }

    if (Array.isArray(ops)) {
      const onlyMarker = ops.length > 0 && ops.every((o) => o && o.__ownBridgeStaged);
      const onlyInvalidateMarker = ops.length > 0 && ops.every((o) => o && o.__ownBridgeInvalidate);
      if (onlyMarker || onlyInvalidateMarker) {
        const res = bridge.applyDelta(entry.instanceId, onlyInvalidateMarker ? { ops: [{ op: 'invalidate', key: entry.orderedKeys[0] }] } : null, { viewport, reason: ctx.reason || 'm28-delta', fromScheduler: true, forceLayout: true, invalidate: onlyInvalidateMarker });
        return toM28Response(res, res.kind === 'full' ? 'full' : 'delta', ctx, res.kind === 'full');
      }
    }

    if (isFieldPropOps(ops)) {
      const res = bridge.applyDelta(entry.instanceId, ops, { viewport, reason: ctx.reason || 'm28-delta', fromScheduler: true });
      return toM28Response(res, res.kind === 'full' ? 'full' : 'delta', ctx, res.kind === 'full');
    }

    return executeSchedulerDelta(entry, ops, ctx, viewport);
  }

  function sendFull(descriptor, context) {
    let desc = descriptor;
    let ctx = context;
    if (ctx === undefined && isPlainObject(descriptor) && descriptor.relativeRects !== undefined && descriptor.record === undefined) {
      ctx = { record: descriptor, viewport: descriptor.viewport, cause: descriptor.cause, reason: descriptor.reason };
      desc = descriptor.treeDescriptor || descriptor.fullDescriptor || {};
    }
    ctx = isPlainObject(ctx) ? ctx : {};
    // Simple mode passes fullDescriptor on record via _buildFullDescriptor when no buildFullFn overrides, or
    // record.fullDescriptor is passed in desc. Ensure fresh instance without bridge.mount can mount from descriptor.
    const entry = findEntry(ctx, desc);
    const vpInput = (desc && desc.viewport) || ctx.viewport;
    const viewport = viewportFor(entry, ctx.scheduler, vpInput ? { viewport: vpInput } : null);

    if (entry) {
      entry._stagedKernelPatch = null;
      entry._stagedSlotCommit = null;
      entry._stagedInvalidate = false;
      const descModel = entry._stagedNextModel || entry.pendingModel || entry.model;
      entry._stagedNextModel = null;

      // Prefer the live staged model snapshot (contains latest applied patches and exact model.idByKey).
      // External explicit callers who pass a brand-new template (not from scheduler _buildFullDescriptor) use their desc.
      const isSchedulerDescriptor = desc && desc.__ownModelSnapshot === true;
      const callerExplicitNewTree = Boolean(desc && !isSchedulerDescriptor && (desc.skeleton || desc.root || desc.tree || (desc.templateId && !desc.__fromM28Descriptor)) && !ctx.fromSchedulerBuildFull);
      void callerExplicitNewTree;
      const modelDesc = descModel ? serializeModelToDescriptor(descModel, { viewport }) : null;
      const bodyToSend = modelDesc
        ? { ...modelDesc, viewport, instanceId: entry.instanceId }
        : { ...(desc.descriptor || desc || {}), viewport, instanceId: entry.instanceId };
      // Reset entry.needsFullPending before M28 fallback Full so runKernelFull attempts fresh mountTree once.
      if (ctx.cause && (String(ctx.cause).startsWith("delta-") || String(ctx.cause).startsWith("build-delta"))) {
        entry.needsFullPending = false;
      }
      const res = bridge.sendFull(bodyToSend, { ...ctx, viewport, record: ctx.record || { instanceId: entry.instanceId, nodeIds: entry.nodeIds } });
      return toM28Response(res, 'full', ctx, true);
    }

    // Fresh instance never mounted via bridge.mount (e.g. scheduler.registerInstance({ fullDescriptor }) directly)
    if (ctx.record) {
      const fullSource = (hasUsableDescPayload(desc) ? desc : null)
        || (ctx.record.fullDescriptor && typeof ctx.record.fullDescriptor === 'object' ? ctx.record.fullDescriptor : null)
        || (ctx.record.treeDescriptor && typeof ctx.record.treeDescriptor === 'object' && ctx.record.treeDescriptor.nodes ? ctx.record.treeDescriptor : null)
        || (ctx.record.fullPayload && typeof ctx.record.fullPayload === 'object' ? ctx.record.fullPayload : null)
        || (typeof desc === 'function' ? desc(ctx.record) : null);
      if (fullSource) {
        const sourceObj = fullSource.descriptor && !fullSource.nodes ? fullSource.descriptor : fullSource;
        const treeKey = ctx.record.treeKey || (desc && desc.treeKey) || `own:l2:${String(ctx.record.instanceId)}`;
        // Mount via bridge.mount into this treeKey (or reuse existing session treeKey), without auto-registering again.
        bridge.mount(ctx.record.instanceId, sourceObj, { treeKey, viewport, originX: ctx.record.originX || 0, originY: ctx.record.originY || 0, registerInScheduler: false, nodeIds: ctx.record.nodeIds || undefined });
        const mountedEntry = bridge.instances.get(ctx.record.instanceId);
        if (mountedEntry) mountedEntry.schedulerRecord = ctx.record;
        const modelDesc = mountedEntry ? serializeModelToDescriptor(mountedEntry.model, { viewport }) : { nodes: sourceObj.nodes, viewport };
        const res = bridge.sendFull({ ...modelDesc, viewport, instanceId: ctx.record.instanceId, treeKey }, { ...ctx, viewport, record: ctx.record });
        return toM28Response(res, 'full', ctx, true);
      }
    }

    const res = bridge.sendFull(desc || {}, { ...ctx, viewport });
    return toM28Response(res, 'full', ctx, true);
  }

  function hasUsableDescPayload(desc) {
    if (!desc || typeof desc !== 'object') return false;
    if (desc.skeleton || desc.root || desc.tree || desc.treeDescriptor) return true;
    if (Array.isArray(desc.nodes) && desc.nodes.length > 0) {
      const f = desc.nodes[0];
      return f && (f.style !== undefined || f.styleId !== undefined || f.key !== undefined || f.tag !== undefined);
    }
    return false;
  }

  function makeUnmountedSchedulerEntry(instanceId, treeKey, model, viewport) {
    const keys = (model.orderedKeys || model.order).slice();
    const nodeIds = keys.map((k, i) => (model.idByKey && model.idByKey.get(k)) || (i + 1));
    const geom = {
      nodeIds: nodeIds.slice(),
      localIndicesByKernelId: new Map(nodeIds.map((id, i) => [id, i])),
      localRects: new Float32Array(keys.length * 4),
      relativeRects: new Float32Array(keys.length * 4),
      screenRects: new Float32Array(keys.length * 4),
      originX: 0,
      originY: 0,
      scrollX: 0,
      scrollY: 0,
      transformMode: 'none',
      nonAxisAlignedNodes: [],
      frameStamp: 0,
    };
    return {
      instanceId,
      templateId: model.templateId,
      slotDefs: [],
      slotValues: {},
      rootPx: model.rootPx || 16,
      treeKey,
      sessionId: null,
      model: cloneModelSafe(model),
      committedModel: null,
      pendingModel: cloneModelSafe(model),
      orderedKeys: keys,
      nodeIds,
      keyToNodeId: new Map(keys.map((k, i) => [k, nodeIds[i]])),
      nextLocalNodeId: Math.max(nodeIds.length, ...nodeIds, 0) + 1,
      originX: 0,
      originY: 0,
      scrollX: 0,
      scrollY: 0,
      cbW: viewport.width,
      cbH: viewport.height,
      viewport: normalizeViewportInput(viewport),
      committedViewport: normalizeViewportInput(viewport),
      soa: null,
      geometryTable: geom,
      schedulerRecord: null,
      detached: false,
      keyToNodeIdClean: true,
    };
  }

  const sessionAdapter = {
    __isOwnKernelLayoutBridgeAdapter: true,
    __isOwnKernelBridgeAdapter: true,
    mode: opts.mode || 'own-kernel-l2',
    session: bridge,
    boxCoordSpace,
    resolveTreeKey(record) {
      const entry = record ? findEntry({ record }, null) : null;
      return entry ? entry.treeKey : (record ? record.treeKey : opts.treeKey);
    },
    viewportFor(record, scheduler) {
      return viewportFor(record, scheduler, null);
    },
    sendDelta,
    sendFull,
    countSteps(response, error) {
      if (error) {
        if (Array.isArray(error.attempts)) return error.attempts.length;
        return 0;
      }
      if (response && typeof response.kernelSteps === 'number') return response.kernelSteps;
      if (response && Array.isArray(response.attempts)) return response.attempts.length;
      return response ? 1 : 0;
    },
    releaseTreeKeyFor(record) {
      if (ownsBridgeInstances && record && record.instanceId !== undefined && typeof bridge.detach === 'function') {
        try { bridge.detach(record.instanceId); } catch {}
      }
    },
  };

  // Simple-mode session proxy: M28 simple adapter calls session.sendDelta(ops) / session.sendFull(desc)
  // WITHOUT passing context (and _buildFullDescriptor wraps base with instanceId). To route precisely in simple mode,
  // buildDeltaFn/buildFullFn below also tag envelopes with treeKey/instanceId (non-enumerable so LK2 op checks ignore them).
  const simpleSessionProxy = {
    __isOwnKernelSimpleSession: true,
    sendFull(descriptor, context) {
      // Propagate ambiguous-routing errors (never return a fake status:0 that would trigger M28 _runLocalFull
      // committing stale model geometry). Without status/recoverable codes M28 records the instance as failed/faulted
      // and rethrows on flush() with dirtyMask preserved.
      return sendFull(descriptor, context);
    },
    sendDelta(ops, context) {
      return sendDelta(ops, context);
    },
    // Bind a simple-mode session to one specific instance/treeKey for M28 single-tree routing.
    forInstance(instanceIdOrTreeKey) {
      const target = bridge.instances.get(instanceIdOrTreeKey)
        || Array.from(bridge.instances.values()).find((e) => e.treeKey === instanceIdOrTreeKey);
      if (!target) throw new Error(`adapters.session.forInstance: unknown instanceId/treeKey ${String(instanceIdOrTreeKey)}`);
      const treeKey = target.treeKey;
      return {
        sendFull(descriptor) {
          const desc = isPlainObject(descriptor) ? { ...descriptor, treeKey, instanceId: target.instanceId } : { treeKey, descriptor };
          return sendFull(desc, { instanceId: target.instanceId, treeKey });
        },
        sendDelta(ops) {
          return sendDelta(ops, { instanceId: target.instanceId, treeKey });
        },
      };
    },
    bindSession(instanceIdOrTreeKey) { return this.forInstance(instanceIdOrTreeKey); },
  };

  function simpleAwareBuildDeltaFn(record, info = {}) {
    const entry = record ? bridge.instances.get(record.instanceId) : null;
    if (record && entry && record.treeKey === undefined) record.treeKey = entry.treeKey;
    const out = bridge.schedulerBuildDeltaFn(record, info);
    if (Array.isArray(out)) {
      Object.defineProperty(out, '__ownTreeKey', { value: record.treeKey, enumerable: false, configurable: true });
      Object.defineProperty(out, '__ownInstanceId', { value: record.instanceId, enumerable: false, configurable: true });
      return out;
    }
    if (isPlainObject(out) && Array.isArray(out.ops)) {
      Object.defineProperty(out, '__ownTreeKey', { value: record.treeKey, enumerable: false, configurable: true });
      Object.defineProperty(out, '__ownInstanceId', { value: record.instanceId, enumerable: false, configurable: true });
    }
    return out;
  }

  function simpleAwareBuildFullFn(record, info = {}) {
    const base = bridge.schedulerBuildFullFn(record, info);
    const entry = bridge.instances.get(record && record.instanceId);
    const out = isPlainObject(base) ? { ...base } : { descriptor: base };
    if (!out.nodes && record && record.fullDescriptor) {
      const rd = typeof record.fullDescriptor === 'function' ? record.fullDescriptor(record) : record.fullDescriptor;
      if (rd && rd.nodes) Object.assign(out, rd);
    }
    out.instanceId = record.instanceId;
    if (record.treeKey !== undefined) out.treeKey = record.treeKey;
    if (entry && entry.viewport) out.viewport = out.viewport || entry.viewport;
    if (info && info.scheduler && info.scheduler.viewport && info.scheduler.viewport.initialized) {
      out.viewport = { width: info.scheduler.viewport.width, height: info.scheduler.viewport.height, dpr: info.scheduler.viewport.dpr || 1 };
    }
    return out;
  }

  return {
    sendFull,
    sendDelta,
    session: simpleSessionProxy,
    sessionAdapter,
    adapters: sessionAdapter,
    bridge,
    mode: sessionAdapter.mode,
    now: nowFn,
    boxCoordSpace,
    buildDeltaFn: simpleAwareBuildDeltaFn,
    buildFullFn: simpleAwareBuildFullFn,
    resolveTreeKey: sessionAdapter.resolveTreeKey,
    countSteps: sessionAdapter.countSteps,
  };
}

export { isLayoutStyleProp, isPaintOnlyStyleProp, normalizeCssPropName };
export default createOwnKernelLayoutBridge;
