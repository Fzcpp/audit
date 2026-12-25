/**
 * Interface mapping notes (verified against source, read-only cross-checked; also documented in test/layout-l2).
 *
 * 1) src/layout-scheduler/scheduler.mjs (M28 LayoutScheduler)
 *    - createLayoutScheduler(deps) / new LayoutScheduler(deps):
 *        deps.session (or sessionAdapter) needs sendFull(descriptor, ctx) and sendDelta(ops, ctx).
 *        deps.sessionMode='m22' or isM22LikeSession (soa.boxRect + soa.boxIds + poolKeys/activeTreeKey) selects createM22SessionAdapter.
 *    - createM22SessionAdapter(lk2Session, { boxCoordSpace, preferSharedTreeKey, treeKey }):
 *        wraps Lk2Session into adapter { mode:'m22', sendDelta(ops, ctx), sendFull(desc, ctx), resolveTreeKey(record), releaseTreeKeyFor(record) }.
 *        sendDelta calls lk2Session.sendDelta({ ops, treeKey, viewport }); sendFull calls lk2Session.sendFull(payload).
 *    - markStyleChange(instanceId, { kind:'field'|'geom'|'layout'|'offset', ops, ...context }):
 *        kind='field' -> fieldQueue (0 kernel steps); kind='geom' -> geomQueue (0 kernel steps);
 *        kind='layout' with geometryUnchanged:true (or markOffsetChange) -> canUseG0 -> _commitG0 (0 kernel calls);
 *        kind='layout' -> layoutQueue -> buildDeltaFn(record, { ops, reason, context, viewport, invalidation, scheduler })
 *        returning array of LK2 ops, null (no-op kernel), or { needsFull:true } -> local _runLocalFull.
 *        If delta response has status !== 0 (and !response.healed) or needsFull, or throws recoverable error
 *        (PROTOCOL_ERROR / AWAITING_FULL / STATE_INVALID / RESYNC / NO_BASELINE / NODE_ID_HIGH_WATER ...),
 *        LayoutScheduler calls _runLocalFull -> sessionAdapter.sendFull -> Lk2Session.sendFull self-heal.
 *        isEncodeOrParamError (Lk2EncodeError) is rethrown (faults instance without swallowing).
 *    - flush() -> summary { kernelDeltaCalls, kernelSteps, metrics, fullFallbacks, ... }.
 *    - getRect(instanceId, localRectIndex) / clientRect -> record.absoluteRects[i] = relativeRects[i] + effectiveOrigin (own + ancestors' originX/Y, f32).
 *    - geometryStore contract: Map-like { get(id), set(id, record), delete(id) } plus optional onCommit(event, record).
 *      Scheduler calls geometryStore.set on registerInstance, delete on unregisterInstance, onCommit on commit.
 *
 * 2) src/lk2/session.mjs (M22 Lk2Session)
 *    - createLk2Session(apiOrModuleOrInstance, { treeKeys?, poolSize=8, poolPrefix='ir:l2:', treeKey?, capacity=256, idToSlot?, soa? })
 *      createLk2SessionFromWasm(wasmBytes, options) -> Promise<Lk2Session>.
 *    - Bounded pool: acquireTreeKey(preferred?) / selectTreeKey(key) / releaseTreeKey(key, { reset? }).
 *      Slot reuse for a new component: acquireTreeKey on an already-used key sets freshOwner=true so the next
 *      sendFull automatically sends 0x0B Reset first (clears Rust high_water and local slot.highWater) and then Full.
 *    - sendFull({ treeKey, viewport:{width,height,dpr}, flags:0x04 (FLAG_TYPED_STYLE; optional 0x02 disable_template),
 *                 styles:[{id, style}], texts:[{id, bundle}], nodes:[NodeRecord], roots:[id], soa? })
 *      returns LKO2 summary { status, frameId, flags, fullSnapshot:true, frameStamp, boxCount, removedCount, lineCount, stats, treeKey, kind:'full', healed:false, attempts:[...] }.
 *      NOTE: response has NO `boxesSoA` property and no `needsFull` on success. Boxes are written into `payload.soa` (if given) or `session.soa`.
 *      Non-zero status (2 protocol_error) THROWS Lk2SessionError{ code:'PROTOCOL_ERROR', status:2, attempts } after writing nothing to target SoA
 *      and setting slot.wasmState='awaiting_full' (next Delta throws AWAITING_FULL until a successful sendFull).
 *    - sendDelta({ treeKey?, viewport?, flags?, ops, soa? })
 *      returns { status:0, kind:'delta', fullSnapshot:false (or true if healed), healed:true|false, attempts:[...] }.
 *      Status=1 (resync) self-heals inside Lk2Session by sending Full and returning healed:true, fullSnapshot:true.
 *      Status=2 throws Lk2SessionError(PROTOCOL_ERROR) and sets awaiting_full; local bookkeeping validation throws Lk2SessionError
 *      codes STATE_INVALID / UPSERT_IMMUTABLE / NODE_ID_HIGH_WATER (before kernel_step, slot stays live).
 *    - Tree/style/text invariants:
 *      - style_id / text_id immutable under UpsertStyle / UpsertText (different content for same id -> UPSERT_IMMUTABLE error).
 *      - So ALWAYS allocate a fresh style_id / text_id for changed styles/texts in Delta (never reuse an id with new content).
 *      - NodeId monotonic highWater per tree_key: InsertNode and new Full NodeIds must be > highWater unless Reset ran.
 *      - Rust StyleRecord fields read STRING spans only for length/keyword fields: numeric TaggedValue (tag=2) is NOT in
 *        field spans (`field_span_from_value` returns None for Num), so widths/heights/margins/flexGrow/lineHeight must be sent as strings ('120px', '1', '20px').
 *
 * 3) src/lk2/frame.mjs & src/ir/lk2-patch.mjs
 *    - LK2_OPCODES: SET_VIEWPORT=0x01, INSERT_NODE=0x02, REMOVE_SUBTREE=0x03, MOVE_NODE=0x04, SET_STYLE=0x05,
 *      SET_TEXT=0x06, SET_CHILDREN_ORDER=0x07, INVALIDATE=0x08, UPSERT_STYLE=0x09, UPSERT_TEXT=0x0a, RESET=0x0b.
 *      Ops accept string names ('SetStyle', 'UpsertStyle', ...) or numeric opcodes; normalizeDeltaOps sorts into canonical order
 *      (SetViewport, UpsertStyle, UpsertText, RemoveSubtree, MoveNode, SetChildrenOrder, InsertNode, SetStyle, SetText, Invalidate).
 *    - NodeRecord { id (1..0xFFFFFFFE), parentId (null=root), order, styleId, textRef, tag, colSpan=1, rowSpan=1, intrinsic?, firstLine?, transformContainingBlock? }.
 *      tag / colSpan / rowSpan / intrinsic / firstLine / transformContainingBlock have NO delta op -> change requires local Full (nodeExtraKey).
 *    - patchNodeIds(templateBytes, nodeBaseId, slots) patches fixed 5-byte non-shortest LEB128 node_id / parent_id slots;
 *      patchFrameAndViewport(templateBytes, frameId, w, h, dpr) patches header @8/@12/@16/@20. Template buffer must be copied first.
 *
 * 4) LK2 result SoA & text format (src/lk2/result.mjs + typora-wt-audit layout-kernel/src/v2.rs & src/layout/rust-backend.js)
 *    - SoA: boxIds[slot], boxRect[slot*4 + 0..3] = [x,y,w,h] (border box, parent-flow coordinates from kernel root origin),
 *      boxContent[4], boxFlags[slot] (bit0 rect changed, bit1 content changed; 0x03 in fullSnapshot), boxDirtyStamp[slot] === soa.frameStamp for this frame's dirty slots,
 *      fullSnapshot=true for Full, removedIds[0..removedCount) for sparse removals.
 *      IMPORTANT: slots NOT in the delta are NOT zeroed; bridge uses a per-instance SoA with `idToSlot` (value = localNodeIndex+1)
 *      so slot index === localNodeIndex, and geometry sync merges sparse deltas into retained relativeRects (never clears untouched siblings).
 *    - Text in typora LK2: `#text` is NOT a kernel box node. Text lives on an element's TextBundle:
 *        { text, inline:[{kind:'text', width, ascent, descent, strutAscent, lineAscent, lineBoxHeight, text, textOffset, advances:[per-codepoint...], normalLineHeight, ...} | {kind:'element', nodeId}],
 *          textMetrics:{width,ascent,descent,normalLineHeight,xHeight,strutAscent,lineAscent,lineBoxHeight}, fontMetrics:{ascent,descent,strutAscent,...}, metricsRev }.
 *      Changing text = UpsertText(newTextId, bundle) + SetText(nodeId, newTextId); kernel marks dirty with ancestors.
 *    - layout_kernel.wasm exports: alloc(len) -> ptr (kernel_step TAKES OWNERSHIP of pointer memory!), kernel_step(ptr, len) -> outLen, result_ptr() -> ptr, memory.
 *
 * 5) typora-wt-audit/src/layout/ (read-only reference)
 *    - rust-backend.js buildRequest builds { viewport, nodes:[{path, parent, tag, style, text, inline, textMetrics, fontMetrics, intrinsic, firstLine, transformContainingBlock}] };
 *      wasm-kernel.js converts that JSON-ish request into LK2 via `createWasmKernel` (which uses its own `tree` shadow state on `request.tree` tree_key).
 *    - IR L2 must NEVER share a tree_key with `createWasmKernel` (docs/04 §4.9.4); bridge uses bounded `ir:l2:*` pool disjoint from `createWasmKernel` keys.
 */
import { FLAG_DISABLE_TEMPLATE, FLAG_TYPED_STYLE, LK2_OPCODES, compileDeltaFrame } from '../lk2/frame.mjs';
import { patchFrameAndViewport, patchNodeIds } from '../ir/lk2-patch.mjs';
import { createResultSoA } from '../lk2/result.mjs';
import { createLayoutScheduler } from '../layout-scheduler/scheduler.mjs';
import { resolveHandleRecord } from '../runtime/instances.mjs';
import { setOffset as setRuntimeOffset } from '../runtime/geometry.mjs';
import { isLayoutStyleProp } from './style-normalize.mjs';
import { buildGeometryStore, makeRect, syncGeometryTableFromSoA } from './geometry-sync.mjs';
import {
  buildFullDescriptorFromState,
  buildTemplatePlan,
  createTemplateDescriptorContext,
  decodeAir1Templates,
  decodeLk2TemplateBytes,
  resolveTemplateFromRegistry,
} from './descriptor.mjs';

export const DEFAULT_TREE_KEY_PREFIX = 'ir:l2:';
export const DEFAULT_TREE_KEY_POOL_SIZE = 8;
export const MAX_TREE_KEY_POOL_SIZE = 1024;
export const BASE_POOL_BYTES_DEFAULT = 65536;
export const DEFAULT_VIEWPORT = Object.freeze({ width: 800, height: 600, dpr: 1 });

const RECOVERABLE_CODES = new Set([
  'PROTOCOL_ERROR', 'AWAITING_FULL', 'STATE_INVALID', 'RESYNC_RETRY_FAILED', 'NO_BASELINE',
  'RESULT_DECODE_ERROR', 'INVALID_NODE', 'NODE_ID_HIGH_WATER', 'RESYNC', 'NONZERO_STATUS',
  'UPSERT_IMMUTABLE', 'TREE_KEY_IN_USE', 'TREE_KEY_NOT_OWNED', 'TREE_KEY_NOT_IN_POOL',
  'POOL_EXHAUSTED', 'TREE_KEY_OVERLAP', 'FRAME_ID_MISMATCH',
]);

const ENCODE_CODES = new Set([
  'INVALID_OP', 'MISSING_FIELD', 'INVALID_TYPE', 'INVALID_KIND', 'INVALID_ENUM', 'INVALID_FLAGS',
  'INVALID_ID', 'INVALID_NUMBER', 'OUT_OF_RANGE', 'INSERT_ORDER', 'DUPLICATE_ID', 'UNKNOWN_NODE',
  'UNKNOWN_PARENT', 'UNKNOWN_STYLE', 'UNKNOWN_TEXT', 'INVALID_STYLE_KEY', 'INVALID_STYLE_VALUE',
  'UNSUPPORTED_FLAGS', 'UNSUPPORTED_OP',
]);

function isObject(v) {
  return v !== null && typeof v === 'object';
}

function isPlainObject(v) {
  return isObject(v) && !Array.isArray(v) && !ArrayBuffer.isView(v) && !(v instanceof ArrayBuffer);
}

function normalizeViewport(value, fallback = DEFAULT_VIEWPORT) {
  const s = value || fallback;
  const width = Number(s.width !== undefined ? s.width : s.w);
  const height = Number(s.height !== undefined ? s.height : s.h);
  const dpr = Number(s.dpr !== undefined ? s.dpr : 1);
  return {
    width: Number.isFinite(width) && width >= 0 ? width : fallback.width,
    height: Number.isFinite(height) && height >= 0 ? height : fallback.height,
    dpr: Number.isFinite(dpr) && dpr > 0 ? dpr : 1,
  };
}

function normalizeFlags(value) {
  if (value === undefined || value === null) return FLAG_TYPED_STYLE | FLAG_DISABLE_TEMPLATE;
  return value | FLAG_TYPED_STYLE;
}

function createSoaForMapping(nodeIds, options = {}) {
  let maxId = 1;
  for (const id of nodeIds) if (id > maxId) maxId = id;
  const idToSlot = new Uint32Array(maxId + 1);
  for (let i = 0; i < nodeIds.length; i += 1) idToSlot[nodeIds[i]] = i + 1;
  const capacity = Math.max(nodeIds.length + 16, options.minCapacity || 0, 64);
  return createResultSoA({ capacity, lineCapacity: capacity * 4, idToSlot });
}

function isSessTreeKeyConflict(err) {
  if (!err || typeof err.code !== 'string') return false;
  return err.code === 'TREE_KEY_IN_USE' || err.code === 'TREE_KEY_NOT_OWNED' || err.code === 'TREE_KEY_NOT_IN_POOL'
    || err.code === 'POOL_EXHAUSTED' || err.code === 'TREE_KEY_OVERLAP';
}

function assertKernelResponse(response, method) {
  if (!isPlainObject(response) || typeof response.status !== 'number' || !Number.isFinite(response.status)) {
    const err = new Error(`bridge: ${method} returned an invalid LK2 response (expected a plain object with a finite numeric status)`);
    err.name = 'Lk2SessionError';
    err.code = 'RESULT_DECODE_ERROR';
    err.status = 2;
    err.response = response;
    throw err;
  }
  return response;
}

function assertLocalIndex(localIndex, count, caller) {
  if (!Number.isInteger(localIndex) || localIndex < 0 || localIndex >= count) {
    throw new RangeError(`${caller}: localIndex ${String(localIndex)} out of range (count=${count})`);
  }
}

function cloneSummaryNodeIds(summary) {
  if (!summary || typeof summary !== 'object') return summary;
  const copy = { ...summary };
  if (Array.isArray(summary.nodeIds)) copy.nodeIds = summary.nodeIds.slice();
  for (const key of ['rects', 'relativeRects', 'screenRects']) {
    if (ArrayBuffer.isView(summary[key]) || Array.isArray(summary[key])) copy[key] = summary[key].slice();
  }
  return copy;
}

export function createBoundedTreeKeyPool(input, options = {}) {
  if (input && typeof input === 'object' && typeof input.acquire === 'function' && typeof input.release === 'function') return input;
  let keys = null;
  if (Array.isArray(input)) keys = input.slice();
  else if (typeof input === 'string' && input.length > 0) {
    const size = options.size || DEFAULT_TREE_KEY_POOL_SIZE;
    keys = Array.from({ length: size }, (_, i) => `${input}${i}`);
  } else if (isPlainObject(input) && Array.isArray(input.keys)) keys = input.keys.slice();
  else {
    const prefix = (isPlainObject(input) && input.prefix) || options.prefix || DEFAULT_TREE_KEY_PREFIX;
    const size = (isPlainObject(input) && (input.size || input.length)) || options.size || DEFAULT_TREE_KEY_POOL_SIZE;
    if (!Number.isInteger(size) || size < 1 || size > MAX_TREE_KEY_POOL_SIZE) {
      throw new RangeError(`treeKeyPool size must be an integer in [1, ${MAX_TREE_KEY_POOL_SIZE}], got ${size}`);
    }
    keys = Array.from({ length: size }, (_, i) => `${prefix}${i}`);
  }
  if (keys.length === 0 || new Set(keys).size !== keys.length) throw new Error('treeKeyPool: keys must be non-empty and unique');
  const free = keys.slice();
  const owned = new Set();
  return {
    keys: Object.freeze(keys.slice()),
    get free() { return free.slice(); },
    get owned() { return new Set(owned); },
    acquire(preferredKey) {
      if (preferredKey !== undefined && preferredKey !== null) {
        const idx = free.indexOf(preferredKey);
        if (idx === -1) {
          const err = new Error(`treeKeyPool: '${preferredKey}' unavailable (owned=${owned.has(preferredKey)})`);
          err.code = owned.has(preferredKey) ? 'TREE_KEY_IN_USE' : 'TREE_KEY_NOT_IN_POOL';
          throw err;
        }
        free.splice(idx, 1);
        owned.add(preferredKey);
        return preferredKey;
      }
      if (free.length === 0) {
        const err = new Error('treeKeyPool: pool exhausted');
        err.code = 'POOL_EXHAUSTED';
        throw err;
      }
      const key = free.shift();
      owned.add(key);
      return key;
    },
    release(key) {
      if (!owned.has(key)) return false;
      owned.delete(key);
      free.push(key);
      return true;
    },
    owns(key) { return owned.has(key); },
    get available() { return free.length; },
    get inUse() { return owned.size; },
  };
}

export function createLk2LayoutBridge(options = {}) {
  const opts = isPlainObject(options) ? options : {};
  const lk2Session = opts.lk2Session || opts.session;
  if (!lk2Session || typeof lk2Session.sendFull !== 'function' || typeof lk2Session.sendDelta !== 'function') {
    throw new TypeError('createLk2LayoutBridge: lk2Session with sendFull and sendDelta is required');
  }

  const registry = opts.registry || null;
  const fontMetricsProvider = opts.fontMetricsProvider || null;
  const metricsRevSource = opts.metricsRev;
  const defaultRootPx = opts.rootPx !== undefined ? opts.rootPx : 16;
  const defaultFlags = normalizeFlags(opts.flags);
  const defaultViewport = normalizeViewport(opts.viewport || DEFAULT_VIEWPORT);
  const basePoolBytes = opts.basePoolBytes !== undefined ? opts.basePoolBytes : BASE_POOL_BYTES_DEFAULT;
  const maxFullRetries = Number.isInteger(opts.maxFullRetries) && opts.maxFullRetries > 0 ? opts.maxFullRetries : 1;
  const strictErrors = opts.strictErrors === true;
  const onFallback = typeof opts.onFallback === 'function' ? opts.onFallback : null;

  const poolOption = opts.treeKeyPool !== undefined
    ? opts.treeKeyPool
    : (Array.isArray(lk2Session.poolKeys) && lk2Session.poolKeys.length > 0
      ? { keys: lk2Session.poolKeys }
      : { prefix: opts.treeKeyPrefix || DEFAULT_TREE_KEY_PREFIX, size: opts.poolSize || DEFAULT_TREE_KEY_POOL_SIZE });
  const treeKeyPool = createBoundedTreeKeyPool(poolOption);

  const instances = new Map();
  const instanceById = instances;
  const templateContexts = new Map();
  const templateContextsByRef = new WeakMap();
  const air1TemplateCache = new Map();
  const air1TemplateList = Array.isArray(opts.templates) ? opts.templates : null;
  const dirtyMetadata = new Map();
  const keyHighWater = new Map();

  const metrics = {
    mountCalls: 0,
    attachFullCalls: 0,
    deltaRequests: 0,
    deltaKernelCalls: 0,
    deltaApplied: 0,
    fullFallbacks: 0,
    localFullCalls: 0,
    fullFailures: 0,
    treeKeyConflicts: 0,
    treeKeyRemaps: 0,
    keyRotationFallbacks: 0,
    g0Translations: 0,
    kernelDeltaCalls: 0,
    kernelFullCalls: 0,
    detachCalls: 0,
    encodeErrors: 0,
  };

  function getMetricsRev() {
    if (typeof metricsRevSource === 'function') return Number(metricsRevSource()) || 0;
    if (metricsRevSource !== undefined) return Number(metricsRevSource) || 0;
    return 0;
  }

  function getTemplateContext(templateInput) {
    if (templateInput && typeof templateInput === 'object' && templateInput.__bridgeContext) return templateInput.__bridgeContext;
    const raw = resolveTemplateFromRegistry(registry, templateInput) || (typeof templateInput === 'string' ? air1TemplateCache.get(templateInput) || (air1TemplateList ? air1TemplateList.find((t) => t.templateId === templateInput) : null) : null);
    const effective = raw || (typeof templateInput === 'string' ? { templateId: templateInput, nodes: [{ tag: 'div' }] } : templateInput);
    if (!effective) throw new Error(`createLk2LayoutBridge: cannot resolve template '${String(templateInput)}'`);
    const cacheableRef = isObject(effective) ? effective : null;
    if (cacheableRef && templateContextsByRef.has(cacheableRef) && templateContextsByRef.get(cacheableRef).templateRef === cacheableRef) {
      return templateContextsByRef.get(cacheableRef);
    }
    const plan = (effective.nodes && effective.nodes[0]?.localIndex !== undefined && Array.isArray(effective.slotList))
      ? effective
      : buildTemplatePlan(effective);
    const ctx = createTemplateDescriptorContext(plan, { fontMetricsProvider, rootPx: defaultRootPx });
    ctx.templateRef = effective;
    if (cacheableRef) templateContextsByRef.set(cacheableRef, ctx);
    return ctx;
  }

  function requireInstance(instanceId) {
    const key = isObject(instanceId) && instanceId.instanceId !== undefined ? instanceId.instanceId : instanceId;
    const entry = instances.get(key);
    if (!entry) throw new Error(`bridge: unknown or detached instanceId ${String(key)}`);
    return entry;
  }

  function allocateTreeKeyFor(entry, preferredKey) {
    const sessionSlots = lk2Session._slots instanceof Map;
    const candidates = [];
    if (preferredKey) candidates.push(preferredKey);
    for (const key of treeKeyPool.keys) if (!candidates.includes(key)) candidates.push(key);

    let lastErr = null;
    for (const key of candidates) {
      // Check whether a live bridge instance already owns this key (each mounted instance gets a dedicated key)
      let alreadyOwnedByOther = false;
      for (const other of instances.values()) {
        if (other !== entry && other.treeKey === key && !other.detached) { alreadyOwnedByOther = true; break; }
      }
      if (alreadyOwnedByOther) continue;

      if (!treeKeyPool.owns(key)) {
        try { treeKeyPool.acquire(key); } catch (err) { lastErr = err; continue; }
      }

      if (!sessionSlots) {
        if (typeof lk2Session.selectTreeKey === 'function') {
          try { lk2Session.selectTreeKey(key); } catch {}
        }
        entry.treeKey = key;
        entry.sessionOwnedKey = false;
        entry.sessionOwnedSlot = false;
        return key;
      }

      const slot = lk2Session._slots.get(key);
      try {
        if (slot && slot.inUse) {
          if (slot.wasmState === 'live') {
            // Owned outside bridge (or previously selected). Try release if owned by session with no other bridge user.
            try {
              lk2Session.releaseTreeKey(key, { reset: true });
            } catch (relErr) {
              lastErr = relErr;
              continue;
            }
          } else {
            try { lk2Session.releaseTreeKey(key); } catch (relErr) { lastErr = relErr; continue; }
          }
        }
        lk2Session.acquireTreeKey(key);
        entry.treeKey = key;
        entry.sessionOwnedKey = true;
        entry.sessionOwnedSlot = true;
        entry.freshKey = true;
        return key;
      } catch (err) {
        lastErr = err;
        if (treeKeyPool.owns(key)) treeKeyPool.release(key);
      }
    }
    const err = lastErr || new Error('bridge: no free tree_key in bounded pool');
    if (!err.code) err.code = 'POOL_EXHAUSTED';
    throw err;
  }

  function releaseTreeKeyFor(entry, resetKernel = false) {
    const key = entry.treeKey;
    if (!key) return;
    if (entry.sessionOwnedSlot && lk2Session._slots instanceof Map) {
      const slot = lk2Session._slots.get(key);
      if (slot && slot.inUse) {
        try { lk2Session.releaseTreeKey(key, { reset: resetKernel }); } catch {}
      }
    }
    if (treeKeyPool.owns(key)) {
      try { treeKeyPool.release(key); } catch {}
    }
    entry.sessionOwnedSlot = false;
    entry.sessionOwnedKey = false;
  }

  function syncFromSoa(entry, soa, kind) {
    if (!soa || !soa.boxRect) return;
    syncGeometryTableFromSoA(entry.geometryTable, soa, {
      kind,
      nodeIds: entry.nodeIds,
      originX: entry.originX,
      originY: entry.originY,
      scrollX: entry.scrollX,
      scrollY: entry.scrollY,
      transforms: entry.transforms,
    });
    if (entry.schedulerRecord) {
      const rel = new Float32Array(entry.geometryTable.relativeRects);
      entry.schedulerRecord.relativeRects = rel;
      entry.schedulerRecord.nodeIds = entry.nodeIds.slice();
      if (!entry.schedulerRecord.absoluteRects || entry.schedulerRecord.absoluteRects.length !== rel.length) {
        entry.schedulerRecord.absoluteRects = new Float32Array(rel.length);
      }
      writeSchedulerAbsolute(entry);
      entry.schedulerRecord.originX = entry.originX;
      entry.schedulerRecord.originY = entry.originY;
      entry.schedulerRecord.committedOriginX = entry.originX;
      entry.schedulerRecord.committedOriginY = entry.originY;
      entry.schedulerRecord.originDirty = false;
      entry.schedulerRecord.hasLayoutBaseline = true;
      entry.schedulerRecord.g0Valid = true;
    }
    if (bridge.geometryStore) {
      bridge.syncGeometryStore(entry);
      const binding = bridge.geometryStore.getBinding(entry.instanceId);
      if (binding && binding.table !== entry.geometryTable) binding.table = entry.geometryTable;
    }
  }

  function writeSchedulerAbsolute(entry) {
    const rec = entry.schedulerRecord;
    if (!rec || !rec.absoluteRects) return;
    // Keep bridge origin mirror in sync with scheduler's authoritative origin.
    entry.originX = rec.originX;
    entry.originY = rec.originY;
    const ox = Math.fround(entry.originX - entry.scrollX);
    const oy = Math.fround(entry.originY - entry.scrollY);
    const rel = entry.geometryTable.relativeRects;
    for (let i = 0; i < rel.length; i += 4) {
      rec.absoluteRects[i] = Math.fround(rel[i] + ox);
      rec.absoluteRects[i + 1] = Math.fround(rel[i + 1] + oy);
      rec.absoluteRects[i + 2] = rel[i + 2];
      rec.absoluteRects[i + 3] = rel[i + 3];
    }
  }

  function buildFullPayload(entry, viewport, nodeIds, options2 = {}) {
    let init;
    if (!options2.fromTemplateDefaults && entry.currentState && Array.isArray(entry.currentState.nodeStyles)) {
      const prevNodeIds = entry.nodeIds ? entry.nodeIds.slice() : null;
      const built = buildFullDescriptorFromState(entry.templateContext, entry.currentState, {
        nodeIds,
        oldNodeIds: prevNodeIds,
        viewport,
        treeKey: entry.treeKey,
        flags: defaultFlags,
        rootPx: entry.rootPx,
        metricsRev: getMetricsRev(),
      }, { rootPx: entry.rootPx, flags: defaultFlags });
      init = built.init;
    } else {
      init = entry.templateContext.buildInitialTree({
        template: entry.template,
        instance: entry.handle || entry.instance,
        slotValues: entry.slotValues,
        nodeIds,
        computed: entry.computed,
        fields: entry.fields,
        viewport,
        metricsRev: getMetricsRev(),
        rootPx: entry.rootPx,
      });
    }
    const payload = {
      ...init.descriptor,
      treeKey: entry.treeKey,
      viewport,
      flags: defaultFlags,
      soa: entry.soa,
      ...(entry.fullExtras || {}),
    };
    return { payload, init };
  }

  function cloneStylesArray(arr) {
    return (arr || []).map((s) => ({ ...(s || {}) }));
  }

  function commitBaseline(entry, init) {
    entry.baseline = {
      nodeStyles: cloneStylesArray(init.nodeStyles),
      nodeTextBundles: (init.nodeTextBundles || []).slice(),
      styleIdsByNode: (init.styleIdsByNode || []).slice(),
      textRefsByNode: (init.textRefsByNode || []).slice(),
      nextStyleId: init.nextStyleId,
      nextTextId: init.nextTextId,
      nodeRecords: (init.nodeRecords || []).map((r) => ({ ...r })),
      nodeIds: entry.nodeIds.slice(),
      localToKernel: new Map(entry.localToKernel),
    };
    entry.currentState = {
      nodeStyles: cloneStylesArray(init.nodeStyles),
      nodeTextBundles: (init.nodeTextBundles || []).slice(),
      slotValues: Object.assign({}, entry.slotValues || {}),
      styleIdsByNode: (init.styleIdsByNode || []).slice(),
      textRefsByNode: (init.textRefsByNode || []).slice(),
      nextStyleId: init.nextStyleId,
      nextTextId: init.nextTextId,
    };
    entry.committedState = cloneCurrentStateSnapshot(entry.currentState);
    entry.baselineVersion = (entry.baselineVersion || 0) + 1;
  }

  function snapshotCurrentForDelta(entry) {
    const cs = entry.currentState || entry.baseline;
    if (!cs) return null;
    const localToKernel = new Map(entry.nodeIds.map((id, i) => [i, id]));
    const base = entry.baseline || cs;
    return {
      nodeStyles: cloneStylesArray(cs.nodeStyles),
      nodeTextBundles: (cs.nodeTextBundles || []).slice(),
      styleIdsByNode: (cs.styleIdsByNode || base.styleIdsByNode || []).slice(),
      textRefsByNode: (cs.textRefsByNode || base.textRefsByNode || []).slice(),
      nextStyleId: Math.max(cs.nextStyleId || 1, base.nextStyleId || 1),
      nextTextId: Math.max(cs.nextTextId || 1, base.nextTextId || 1),
      nodeIds: entry.nodeIds.slice(),
      localToKernel,
      nodeIdsByLocal: localToKernel,
    };
  }

  function applyDiffNextToCurrentState(entry, nextState, commitSlotChanges) {
    if (nextState) {
      if (!entry.currentState) entry.currentState = { slotValues: {} };
      entry.currentState.nodeStyles = cloneStylesArray(nextState.nodeStyles);
      entry.currentState.nodeTextBundles = (nextState.nodeTextBundles || []).slice();
      if (nextState.styleIdsByNode) entry.currentState.styleIdsByNode = nextState.styleIdsByNode.slice();
      if (nextState.textRefsByNode) entry.currentState.textRefsByNode = nextState.textRefsByNode.slice();
      if (nextState.nextStyleId !== undefined) entry.currentState.nextStyleId = Math.max(entry.currentState.nextStyleId || 1, nextState.nextStyleId);
      if (nextState.nextTextId !== undefined) entry.currentState.nextTextId = Math.max(entry.currentState.nextTextId || 1, nextState.nextTextId);
    }
    if (commitSlotChanges && commitSlotChanges.length !== undefined) {
      commitSlotValuesFromChanges(entry, commitSlotChanges);
    }
  }

  function mergeChangedSlotsList(existing, incoming) {
    const incomingArr = Array.isArray(incoming) ? incoming : (incoming == null ? [] : [incoming]);
    const merged = [];
    const indexByKey = new Map();
    const pushItem = (item, isNew) => {
      if (item == null) return;
      let key = null;
      if (typeof item === 'string') key = `name:${item}`;
      else if (isPlainObject(item)) {
        if (item.name || item.slotName) key = `name:${item.name || item.slotName}`;
        else if (item.nodeLocalIndex !== undefined || item.localNodeIndex !== undefined) {
          const li = item.nodeLocalIndex ?? item.localNodeIndex;
          const props = isPlainObject(item.style || item.value) ? Object.keys(item.style || item.value).sort().join(',') : (item.text !== undefined ? '#text' : '');
          key = `local:${li}:${props}`;
        }
      }
      if (key !== null && indexByKey.has(key) && isPlainObject(item)) {
        const prevIdx = indexByKey.get(key);
        merged[prevIdx] = Object.assign({}, merged[prevIdx], item);
        if (isPlainObject(merged[prevIdx].style) && isPlainObject(item.style)) {
          merged[prevIdx].style = Object.assign({}, merged[prevIdx].style, item.style);
        }
      } else {
        if (key !== null) indexByKey.set(key, merged.length);
        merged.push(isNew ? item : item);
      }
    };
    if (Array.isArray(existing)) {
      for (const item of existing) pushItem(item, false);
    } else if (isPlainObject(existing)) {
      for (const [k, v] of Object.entries(existing)) pushItem({ name: k, value: v, hasExplicitValue: true }, false);
    }
    if (Array.isArray(incoming) || typeof incoming === 'string' || isPlainObject(incoming)) {
      if (isPlainObject(incoming) && !(incoming.name || incoming.slotName || incoming.nodeLocalIndex !== undefined)) {
        for (const [k, v] of Object.entries(incoming)) pushItem({ name: k, value: v, hasExplicitValue: true }, true);
      } else {
        for (const item of incomingArr) pushItem(item, true);
      }
    }
    return merged;
  }

  function sendFullToKernel(entry, viewport) {
    metrics.localFullCalls += 1;
    metrics.kernelFullCalls += 1;
    ensureSessionOwnsKey(entry);
    const nodeCount = entry.templateContext.plan.nodeCount;
    const ids = resolveNodeIds(entry, nodeCount);
    entry.nodeIds = ids;
    entry.localToKernel = new Map(ids.map((kid, idx) => [idx, kid]));
    entry.kernelToLocal = new Map(ids.map((kid, idx) => [kid, idx]));
    entry.nodeIdMapping = entry.localToKernel;
    entry.nodeBaseId = ids[0];

    const soa = createSoaForMapping(ids);
    entry.soa = soa;
    entry.geometryTable.nodeIds = ids.slice();
    entry.geometryTable.localIndicesByKernelId = new Map(ids.map((kid, idx) => [kid, idx]));
    entry.geometryTable._kernelRootX = undefined;
    entry.geometryTable._kernelRootY = undefined;

    const { payload, init } = buildFullPayload(entry, viewport, ids);
    const rawResponse = lk2Session.sendFull(payload);
    const response = assertKernelResponse(rawResponse, 'sendFull');
    const status = response.status;
    const needsFull = Boolean(response.needsFull === true || response.needFull === true);
    if (status !== 0 || needsFull) {
      const err = new Error(`bridge: sendFull returned status=${status}${needsFull ? ' needsFull=true' : ''} on treeKey ${entry.treeKey}`);
      err.status = status;
      err.code = status === 2 ? 'PROTOCOL_ERROR' : 'RESYNC';
      err.response = response;
      throw err;
    }
    keyHighWater.set(entry.treeKey, ids[ids.length - 1]);
    entry.lastViewport = viewport;
    syncFromSoa(entry, soa, 'full');
    commitBaseline(entry, init);
    return response;
  }

  function ensureSessionOwnsKey(entry) {
    if (!(lk2Session._slots instanceof Map)) {
      if (typeof lk2Session.selectTreeKey === 'function' && entry.treeKey) {
        try { lk2Session.selectTreeKey(entry.treeKey); } catch {}
      }
      return;
    }
    const slot = lk2Session._slots.get(entry.treeKey);
    if (!slot) {
      const err = new Error(`bridge: treeKey ${entry.treeKey} not in Lk2Session bounded pool`);
      err.code = 'TREE_KEY_NOT_IN_POOL';
      throw err;
    }
    if (!slot.inUse) {
      lk2Session.acquireTreeKey(entry.treeKey);
      entry.sessionOwnedSlot = true;
    } else if (typeof lk2Session.selectTreeKey === 'function') {
      lk2Session.selectTreeKey(entry.treeKey);
    }
  }

  function resolveNodeIds(entry, count) {
    const slot = lk2Session._slots instanceof Map ? lk2Session._slots.get(entry.treeKey) : null;
    const sessHw = slot && typeof slot.highWater === 'number' ? slot.highWater : 0;
    let hw = Math.max(keyHighWater.get(entry.treeKey) || 0, sessHw);
    // If the slot was freshly acquired or Reset, highWater is 0 and ids 1..count are valid.
    if (entry.freshKey) {
      entry.freshKey = false;
      if (hw === 0) return Array.from({ length: count }, (_, i) => i + 1);
    }
    if (hw === 0) return Array.from({ length: count }, (_, i) => i + 1);
    return Array.from({ length: count }, (_, i) => hw + 1 + i);
  }

  function cloneCurrentStateSnapshot(cs) {
    if (!cs) return null;
    return {
      nodeStyles: cloneStylesArray(cs.nodeStyles),
      nodeTextBundles: (cs.nodeTextBundles || []).slice(),
      slotValues: Object.assign({}, cs.slotValues || {}),
      styleIdsByNode: cs.styleIdsByNode ? cs.styleIdsByNode.slice() : undefined,
      textRefsByNode: cs.textRefsByNode ? cs.textRefsByNode.slice() : undefined,
      nextStyleId: cs.nextStyleId,
      nextTextId: cs.nextTextId,
    };
  }

  function runLocalFull(entry, cause, isFallback, viewport) {
    const maxAttempts = isFallback ? 1 + maxFullRetries : 2;
    let lastError = null;
    const preFullCurrentSnapshot = cloneCurrentStateSnapshot(entry.currentState);
    const preFullSlotValues = Object.assign({}, entry.slotValues || {});
    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      if (!entry.treeKey) allocateTreeKeyFor(entry, attempt === 0 ? entry.preferredTreeKey : undefined);
      try {
        const response = sendFullToKernel(entry, viewport);
        if (!isFallback) metrics.attachFullCalls += 1;
        entry.needsFullPending = false;
        entry.faulted = false;
        entry.lastFullCause = cause;
        entry.lastFallbackReason = isFallback ? cause : null;
        entry.lastFullError = null;
        return {
          ok: true,
          status: 0,
          kind: 'full',
          full: true,
          delta: false,
          fallback: Boolean(isFallback),
          cause,
          instanceId: entry.instanceId,
          treeKey: entry.treeKey,
          nodeIds: entry.nodeIds.slice(),
          nodeCount: entry.nodeIds.length,
          response,
          rects: new Float32Array(entry.geometryTable.relativeRects),
          relativeRects: new Float32Array(entry.geometryTable.relativeRects),
          screenRects: new Float32Array(entry.geometryTable.screenRects),
        };
      } catch (err) {
        lastError = err;
        metrics.fullFailures += 1;
        if (isSessTreeKeyConflict(err) || (isFallback && attempt + 1 < maxAttempts && (err.code === 'NODE_ID_HIGH_WATER' || err.code === 'TREE_KEY_OVERLAP'))) {
          metrics.treeKeyConflicts += 1;
          releaseTreeKeyFor(entry, false);
          entry.treeKey = null;
          entry.freshKey = true;
          if (attempt + 1 < maxAttempts) {
            try {
              allocateTreeKeyFor(entry);
              metrics.keyRotationFallbacks += 1;
            } catch (allocErr) {
              lastError = allocErr;
              break;
            }
          }
          continue;
        }
        // Try in-place session self-heal via Full on same key (Lk2Session Full works from awaiting_full);
        // if we already used all attempts, break and surface explicit failure.
        if (!isFallback && attempt + 1 < maxAttempts) continue;
        break;
      }
    }

    if (isFallback) {
      // Roll back to last kernel-committed snapshot so JS slotValues/currentState never diverge from kernel boxes.
      const restoreSource = entry.committedState || preFullCurrentSnapshot;
      if (restoreSource) entry.currentState = cloneCurrentStateSnapshot(restoreSource);
      entry.slotValues = Object.assign({}, (restoreSource && restoreSource.slotValues) || preFullSlotValues);
      entry.committedState = restoreSource ? cloneCurrentStateSnapshot(restoreSource) : entry.committedState;
      entry.g0Valid = false;
      if (entry.schedulerRecord) {
        entry.schedulerRecord.g0Valid = false;
        entry.schedulerRecord.hasLayoutBaseline = false;
      }
    }
    entry.needsFullPending = true;
    entry.lastFullError = lastError;
    entry.lastFallbackReason = cause;
    return {
      ok: false,
      status: (lastError && (lastError.status || (lastError.code === 'PROTOCOL_ERROR' ? 2 : 1))) || 1,
      kind: 'full',
      full: true,
      delta: false,
      fallback: Boolean(isFallback),
      failed: true,
      needsFull: true,
      cause,
      reason: cause,
      instanceId: entry.instanceId,
      treeKey: entry.treeKey,
      code: lastError && lastError.code,
      message: lastError && lastError.message ? lastError.message : String(lastError),
      error: lastError || undefined,
      rects: new Float32Array(entry.geometryTable.relativeRects),
      relativeRects: new Float32Array(entry.geometryTable.relativeRects),
      screenRects: new Float32Array(entry.geometryTable.screenRects),
    };
  }

  function sendDeltaToSession(entry, ops, viewport, allowEncodeThrow) {
    ensureSessionOwnsKey(entry);
    const payload = {
      treeKey: entry.treeKey,
      viewport,
      flags: defaultFlags,
      ops,
      soa: entry.soa,
    };
    metrics.deltaKernelCalls += 1;
    metrics.kernelDeltaCalls += 1;
    entry.deltaOpsSent = (entry.deltaOpsSent || 0) + 1;
    entry.lastDeltaOps = ops;

    let response = null;
    let error = null;
    try {
      response = lk2Session.sendDelta(payload);
    } catch (err) {
      error = err;
    }

    if (allowEncodeThrow) {
      if (error) throw error;
      const checked = assertKernelResponse(response, 'sendDelta');
      return { response: checked, status: checked.status, needsFull: Boolean(checked.needsFull === true || checked.needFull === true || checked.needs_full === true), error: null };
    }
    if (!error) {
      try {
        assertKernelResponse(response, 'sendDelta');
      } catch (shapeErr) {
        return { response: null, status: 2, needsFull: true, error: shapeErr };
      }
    }

    if (error && (error.name === 'Lk2EncodeError' || ENCODE_CODES.has(error.code))) {
      // Lk2Session throws Lk2EncodeError before kernel_step; session slot remains live.
      // Scheduler calls this through its own try/catch; direct bridge calls return a structured
      // non-ok result OR throw when strict/allowEncodeThrow requested.
      metrics.encodeErrors += 1;
      if (opts.throwOnEncodeError === true) throw error;
      return { response: null, status: 0, needsFull: true, error, encodeError: true };
    }

    const status = error ? (error.status !== undefined ? error.status : (error.code === 'PROTOCOL_ERROR' ? 2 : 1)) : (response && response.status !== undefined ? response.status : 0);
    const needsFull = Boolean(
      error
      || response && (response.needsFull === true || response.needFull === true || response.needs_full === true)
      || (status !== 0 && response && response.healed !== true),
    );
    const recoverableError = Boolean(error && (error.layoutRecoverable === true || RECOVERABLE_CODES.has(error.code) || error.code === undefined || status === 1 || status === 2));
    if (error && !recoverableError) {
      return { response: null, status: 1, needsFull: true, error };
    }
    return { response, status, needsFull, error: error || null };
  }

  const bridge = {
    kind: 'lk2-layout-bridge',
    lk2Session,
    session: lk2Session,
    registry,
    fontMetricsProvider,
    treeKeyPool,
    basePoolBytes,
    geometryStore: null,
    scheduler: opts.scheduler || null,
    instances,
    instanceById,
    metrics,
    LK2_OPCODES,
    compileDeltaFrame,
    decodeLk2TemplateBytes,
    patchFrameAndViewport,
    patchNodeIds,
    get kernelDeltaCalls() { return metrics.kernelDeltaCalls; },
    get kernelFullCalls() { return metrics.kernelFullCalls; },

    resolveTemplatePlan(templateRef) {
      return getTemplateContext(templateRef).plan;
    },

    mount(instanceIdOrSpec, templateRef, mountOptions = {}) {
      let spec = {};
      if (isPlainObject(instanceIdOrSpec)) {
        spec = { ...instanceIdOrSpec };
        if (templateRef !== undefined) {
          if (isPlainObject(templateRef)) spec.template = templateRef;
          else spec.templateId = templateRef;
        }
        if (isPlainObject(mountOptions)) spec = { ...spec, ...mountOptions };
      } else {
        spec = { ...(isPlainObject(mountOptions) ? mountOptions : {}), instanceId: instanceIdOrSpec };
        if (isPlainObject(templateRef) && !templateRef.tag && !templateRef.tagName && !templateRef.nodes && !templateRef.skeleton) {
          spec = { ...templateRef, ...spec };
        } else if (isPlainObject(templateRef)) {
          spec.template = templateRef;
        } else if (templateRef !== undefined) {
          spec.templateId = templateRef;
        }
      }

      const instanceId = spec.instanceId !== undefined ? spec.instanceId : spec.id;
      if (instanceId === undefined || instanceId === null) throw new TypeError('bridge.mount: instanceId is required');
      if (instances.has(instanceId)) {
        if (spec.remount === true || spec.allowReplace === true) bridge.detach(instanceId);
        else {
          const existing = instances.get(instanceId);
          return { ...cloneSummaryNodeIds(existing.lastMountSummary || { ok: true, status: 0, kind: 'full' }), reused: true, instanceId };
        }
      }

      const templateInput = spec.template || spec.templateDescriptor || spec.skeleton || spec.templateId || 'anonymous';
      const templateContext = getTemplateContext(templateInput);
      const nodeCount = templateContext.plan.nodeCount;
      if (nodeCount === 0) throw new Error(`bridge.mount: template for '${String(instanceId)}' has zero layout nodes`);

      metrics.mountCalls += 1;
      const originObj = isObject(spec.origin) ? spec.origin : {};
      const originX = Number(spec.originX !== undefined ? spec.originX : originObj.x ?? 0);
      const originY = Number(spec.originY !== undefined ? spec.originY : originObj.y ?? 0);
      const vp = normalizeViewport(spec.viewport || opts.viewport || defaultViewport, defaultViewport);

      const entry = {
        instanceId,
        templateId: spec.templateId !== undefined ? spec.templateId : (templateContext.plan.templateId ?? templateContext.templateRef?.templateId),
        template: spec.template || spec.templateDescriptor || templateContext.templateRef,
        templateContext,
        handle: spec.handle || (spec.instance && spec.instance.store ? spec.instance : null),
        instance: spec.instance || null,
        slotValues: spec.slotValues ? { ...spec.slotValues } : (spec.initialSlotValues ? { ...spec.initialSlotValues } : null),
        computed: spec.computed || null,
        fields: spec.fields || null,
        rootPx: spec.rootPx !== undefined ? Number(spec.rootPx) : defaultRootPx,
        preferredTreeKey: typeof spec.treeKey === 'string' ? spec.treeKey : undefined,
        treeKey: null,
        sessionOwnedSlot: false,
        freshKey: true,
        nodeBaseId: null,
        nodeIds: [],
        localToKernel: new Map(),
        kernelToLocal: new Map(),
        originX: Number.isFinite(originX) ? Math.fround(originX) : 0,
        originY: Number.isFinite(originY) ? Math.fround(originY) : 0,
        scrollX: Math.fround(Number(spec.scrollX ?? originObj.scrollX ?? 0)),
        scrollY: Math.fround(Number(spec.scrollY ?? originObj.scrollY ?? 0)),
        transforms: spec.transforms || null,
        soa: null,
        viewport: vp,
        cbW: spec.cbW !== undefined ? Number(spec.cbW) : vp.width,
        cbH: spec.cbH !== undefined ? Number(spec.cbH) : vp.height,
        fullExtras: spec.fullExtras || null,
        schedulerRecord: null,
        baseline: null,
        detached: false,
      };
      entry.nodeIdMapping = entry.localToKernel;
      entry.geometryTable = {
        nodeIds: [],
        localIndicesByKernelId: new Map(),
        localRects: new Float32Array(nodeCount * 4),
        relativeRects: new Float32Array(nodeCount * 4),
        screenRects: new Float32Array(nodeCount * 4),
        originX: entry.originX,
        originY: entry.originY,
        scrollX: entry.scrollX,
        scrollY: entry.scrollY,
        transformMode: 'none',
        nonAxisAlignedNodes: [],
        frameStamp: 0,
      };

      instances.set(instanceId, entry);
      try {
        allocateTreeKeyFor(entry, entry.preferredTreeKey);
      } catch (err) {
        instances.delete(instanceId);
        throw err;
      }

      const summary = runLocalFull(entry, spec.reason || 'mount-initial-full', false, entry.viewport);
      entry.lastMountSummary = cloneSummaryNodeIds(summary);
      if (!summary.ok && strictErrors) {
        bridge.detach(instanceId);
        const err = summary.error || new Error(`bridge.mount: initial Full failed for ${String(instanceId)}`);
        err.summary = summary;
        throw err;
      }

      if (bridge.scheduler && spec.registerInScheduler !== false) {
        ensureRegisteredInScheduler(entry, spec, bridge.scheduler, summary.ok);
      } else if (bridge.scheduler && bridge.scheduler.records.has(instanceId)) {
        entry.schedulerRecord = bridge.scheduler.records.get(instanceId);
        if (!summary.ok) {
          entry.schedulerRecord.hasLayoutBaseline = false;
          entry.schedulerRecord.g0Valid = false;
        }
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
      if (entry.schedulerRecord) writeSchedulerAbsolute(entry);
      bridge.syncGeometryStore(entry);
      return summary;
    },

    mountInstance(...args) {
      return bridge.mount(...args);
    },

    attach(instanceOrHandle, templateRef, options2 = {}) {
      if (isObject(instanceOrHandle) && instanceOrHandle.store && Number.isInteger(instanceOrHandle.slotId)) {
        const id = options2.instanceId !== undefined ? options2.instanceId : instanceOrHandle.slotId;
        return bridge.mount(id, templateRef, { ...options2, handle: instanceOrHandle, instance: instanceOrHandle });
      }
      return bridge.mount(instanceOrHandle, templateRef, options2);
    },

    buildDeltaOps(instanceId, changedSlots = null, options2 = {}) {
      const entry = requireInstance(instanceId);
      const current = snapshotCurrentForDelta(entry);
      if (!current) return { needsFull: true, ops: [], reason: 'no-baseline' };
      const diff = entry.templateContext.diffForChanges(current, changedSlots, {
        instance: entry.handle || entry.instance || entry,
        rootPx: entry.rootPx,
        metricsRev: getMetricsRev(),
        ...options2,
      });
      if (diff && diff.unknownSlots && diff.unknownSlots.length > 0) {
        const err = new Error(`bridge.buildDeltaOps: unknown slot(s) for instance ${String(entry.instanceId)}: ${diff.unknownSlots.join(', ')}`);
        err.code = 'UNKNOWN_SLOT';
        err.unknownSlots = diff.unknownSlots.slice();
        throw err;
      }
      return diff;
    },

    applyDelta(instanceId, changedSlots = null, options2 = {}) {
      const entry = requireInstance(instanceId);
      metrics.deltaRequests += 1;
      const viewport = normalizeViewport(options2.viewport || (bridge.scheduler && bridge.scheduler.viewport) || entry.viewport, entry.viewport);

      if (changedSlots === null && Array.isArray(options2.ops)) {
        return bridge.sendRawDelta(instanceId, options2.ops, { ...options2, viewport });
      }

      const diff = bridge.buildDeltaOps(instanceId, changedSlots, options2);
      if (diff.needsFull) {
        metrics.fullFallbacks += 1;
        if (diff.next) applyDiffNextToCurrentState(entry, diff.next, options2.commitSlotValues !== false ? changedSlots : null);
        else commitSlotValuesFromChanges(entry, changedSlots);
        const res = runLocalFull(entry, diff.reason || 'bridge-needs-full', true, viewport);
        res.triggeredBy = diff.reason || 'bridge-needs-full';
        notifyFallback(entry, res, diff.reason);
        return res;
      }

      if (!diff.ops || diff.ops.length === 0) {
        applyDiffNextToCurrentState(entry, diff.next, options2.commitSlotValues !== false ? changedSlots : null);
        return {
          ok: true, status: 0, kind: 'noop', delta: false, skippedKernel: true, ops: [],
          kernelSteps: 0, instanceId: entry.instanceId, treeKey: entry.treeKey,
          rects: new Float32Array(entry.geometryTable.relativeRects),
          relativeRects: new Float32Array(entry.geometryTable.relativeRects),
          screenRects: new Float32Array(entry.geometryTable.screenRects),
        };
      }

      const rawResult = bridge.sendRawDelta(instanceId, diff.ops, {
        viewport,
        reason: options2.reason || 'bridge-delta',
        _fromApplyDelta: true,
        _suppressFallback: true,
      });

      if (rawResult.ok && !rawResult.fallback) {
        applyDiffNextToCurrentState(entry, diff.next, options2.commitSlotValues !== false ? changedSlots : null);
        entry.committedState = cloneCurrentStateSnapshot(entry.currentState);
        return rawResult;
      }

      // Delta failed (or threw at kernel level): fold THIS change (and any already-committed prior deltas in currentState)
      // into currentState BEFORE running local Full so Full payload carries the merged latest styles/texts.
      if (diff.next) applyDiffNextToCurrentState(entry, diff.next, options2.commitSlotValues !== false ? changedSlots : null);
      metrics.fullFallbacks += 1;
      entry.fullFallbackCount = (entry.fullFallbackCount || 0) + 1;
      const cause = `delta-${options2.reason || 'bridge-delta'}-failed:${rawResult.code || rawResult.status || 'error'}`;
      const fullRes = runLocalFull(entry, cause, true, viewport);
      fullRes.triggeredBy = options2.reason || 'bridge-delta';
      fullRes.failedDeltaOps = diff.ops;
      fullRes.failedDeltaError = rawResult.error || (rawResult.failedDeltaError || null);
      fullRes.failedDeltaResponse = rawResult.response || rawResult.failedDeltaResponse || null;
      notifyFallback(entry, fullRes, cause);
      return fullRes;
    },

    updateSlots(instanceId, changedSlots, options2) {
      return bridge.applyDelta(instanceId, changedSlots, options2);
    },

    sendFull(payload, maybePayload) {
      if (typeof payload === 'string') return lk2Session.sendFull(payload, maybePayload);
      return lk2Session.sendFull(payload);
    },

    sendDelta(payload, maybePayload) {
      if (Array.isArray(payload) && typeof maybePayload === 'string') {
        return bridge.sendRawDelta(maybePayload, payload).response || { status: 0 };
      }
      if (isObject(payload) && payload.instanceId !== undefined && Array.isArray(payload.ops) && !payload.treeKey) {
        const res = bridge.applyDelta(payload.instanceId, null, { ops: payload.ops });
        return res.response || { status: res.status };
      }
      return lk2Session.sendDelta(payload);
    },

    sendRawDelta(instanceId, ops, options2 = {}) {
      const entry = requireInstance(instanceId);
      if (!Array.isArray(ops)) throw new TypeError('bridge.sendRawDelta: ops must be an array');
      const viewport = normalizeViewport(options2.viewport || entry.viewport, entry.viewport);
      const sent = sendDeltaToSession(entry, ops, viewport, options2.allowEncodeThrow === true);

      if (options2._suppressFallback) {
        if (!sent.error && !sent.needsFull && sent.status === 0) {
          metrics.deltaApplied += 1;
          syncFromSoa(entry, entry.soa || lk2Session.soa, 'delta');
        }
        return {
          ok: !sent.error && !sent.needsFull && sent.status === 0,
          status: sent.status || (sent.error ? 1 : 0),
          kind: 'delta',
          fallback: false,
          needsFull: Boolean(sent.needsFull || sent.error),
          ops,
          error: sent.error || undefined,
          code: sent.error && sent.error.code,
          response: sent.response || undefined,
        };
      }

      if (sent.encodeError) {
        // LK2 encode error before kernel_step: no session corruption; run local Full self-heal from currentState snapshot.
        const fullAfterEncode = runLocalFull(entry, `encode-error:${sent.error.code || 'Lk2EncodeError'}`, true, viewport);
        fullAfterEncode.encodeError = sent.error;
        fullAfterEncode.failedDeltaOps = ops;
        fullAfterEncode.triggeredBy = options2.reason || 'bridge-delta';
        return fullAfterEncode;
      }

      if (sent.needsFull || sent.status !== 0 || sent.error) {
        metrics.fullFallbacks += 1;
        entry.fullFallbackCount = (entry.fullFallbackCount || 0) + 1;
        entry.lastDeltaError = sent.error || { status: sent.status };
        entry.lastDeltaResponse = sent.response || null;
        const cause = `delta-${options2.reason || 'ops'}-failed:${sent.error?.code || sent.status}`;
        const fullResult = runLocalFull(entry, cause, true, viewport);
        fullResult.triggeredBy = options2.reason || 'bridge-delta';
        fullResult.failedDeltaOps = ops;
        fullResult.failedDeltaError = sent.error || null;
        fullResult.failedDeltaResponse = sent.response || null;
        notifyFallback(entry, fullResult, cause);
        return fullResult;
      }

      metrics.deltaApplied += 1;
      syncFromSoa(entry, entry.soa || lk2Session.soa, 'delta');
      return {
        ok: true,
        status: 0,
        kind: 'delta',
        delta: true,
        fallback: false,
        healed: Boolean(sent.response && sent.response.healed),
        ops,
        response: sent.response,
        frameStamp: (entry.soa || lk2Session.soa)?.frameStamp,
        boxCount: sent.response && sent.response.boxCount,
        treeKey: entry.treeKey,
        instanceId: entry.instanceId,
        rects: new Float32Array(entry.geometryTable.relativeRects),
        relativeRects: new Float32Array(entry.geometryTable.relativeRects),
        screenRects: new Float32Array(entry.geometryTable.screenRects),
        screenAbsoluteRects: new Float32Array(entry.geometryTable.screenRects),
      };
    },

    schedulerBuildDeltaFn(record, info = {}) {
      const entry = instances.get(record.instanceId);
      if (!entry) return info.ops || [];
      entry.schedulerRecord = record;
      const dirtyMeta = dirtyMetadata.get(record.instanceId);
      dirtyMetadata.delete(record.instanceId);
      const consumedOps = info.ops || [];

      // If caller provided changedSlots through bridge.markStyleChange, convert to fresh LK2 delta ops.
      // Commit into persistent currentState + slotValues so any later local Full rebuild keeps them.
      if (dirtyMeta && dirtyMeta.changedSlots !== undefined) {
        const diff = bridge.buildDeltaOps(record.instanceId, dirtyMeta.changedSlots, { instance: entry.handle || entry.instance || entry });
        const commitSv = dirtyMeta.commitSlotValues !== false;
        if (diff.needsFull) {
          if (diff.next) applyDiffNextToCurrentState(entry, diff.next, commitSv ? dirtyMeta.changedSlots : null);
          else commitSlotValuesFromChanges(entry, dirtyMeta.changedSlots);
          return { needsFull: true };
        }
        if (!diff.ops || diff.ops.length === 0) {
          applyDiffNextToCurrentState(entry, diff.next, commitSv ? dirtyMeta.changedSlots : null);
          return null;
        }
        record._bridgePendingDirtyMeta = { pendingNext: diff.next, pendingSlotChanges: commitSv ? dirtyMeta.changedSlots : null, changedSlots: dirtyMeta.changedSlots };
        return diff.ops;
      }

      if (consumedOps.length > 0) {
        // Ops passed straight into scheduler (bridge or LK2 format) → let sessionAdapter forward to bridge
        return consumedOps;
      }

      // Derive dirty field changes from runtime InstanceStore handle views when instance has handle
      if (entry.handle && entry.handle.store) {
        const layoutSlots = entry.templateContext.slotDefs
          .filter((s) => (s.type === 'style' || s.type === 'field' || s.type === 'text') && (s.prop || s.fieldName || s.byteOffset !== undefined || s.fieldByteOffset !== undefined || isLayoutStyleProp(s.name)))
          .map((s) => ({ name: s.name, hasExplicitValue: false }));
        if (layoutSlots.length > 0) {
          const diff = bridge.buildDeltaOps(record.instanceId, layoutSlots, { instance: entry.handle });
          if (diff.needsFull) {
            if (diff.next) applyDiffNextToCurrentState(entry, diff.next, null);
            return { needsFull: true };
          }
          if (diff.ops.length > 0) {
            record._bridgePendingHandleNext = diff.next || null;
            if (entry.handle.store.clearDirty) entry.handle.store.clearDirty(entry.handle);
            return diff.ops;
          }
          applyDiffNextToCurrentState(entry, diff.next, null);
          if (entry.handle.store.clearDirty) entry.handle.store.clearDirty(entry.handle);
          return null;
        }
      }

      if (consumedOps.length === 0 && info.invalidation) {
        return [{ op: 'Invalidate', kind: 0, nodeId: entry.nodeIds[0] }];
      }
      return [];
    },

    schedulerBuildFullFn(record) {
      const entry = instances.get(record.instanceId);
      if (!entry) return record.treeDescriptor || {};
      // Let bridge's sessionAdapter.sendFull perform the canonical per-instance Full rebuild
      // (so nodeIds, SoA, baseline and relativeRects stay coherent). Return {} to keep adapter in control.
      return {};
    },

    createScheduler(deps = {}) {
      const s = createLayoutScheduler(Object.assign({}, deps, {
        session: deps.session || bridge,
        sessionAdapter: deps.sessionAdapter || makeBridgeSessionAdapter(),
        geometryStore: deps.geometryStore || bridge.geometryStore,
        buildDeltaFn: deps.buildDeltaFn || ((rec, info) => bridge.schedulerBuildDeltaFn(rec, info)),
        buildFullFn: deps.buildFullFn || ((rec, info) => bridge.schedulerBuildFullFn(rec, info)),
      }));
      bridge.scheduler = s;
      return s;
    },

    registerInScheduler(instanceId, schedulerOrOptions = {}, maybeOptions = {}) {
      let scheduler = bridge.scheduler;
      let opts2 = maybeOptions || {};
      if (schedulerOrOptions && typeof schedulerOrOptions.registerInstance === 'function') {
        scheduler = schedulerOrOptions;
      } else if (isPlainObject(schedulerOrOptions)) {
        opts2 = schedulerOrOptions;
      }
      if (!scheduler) {
        scheduler = bridge.createScheduler(opts.schedulerDeps || {});
      }
      bridge.scheduler = scheduler;

      // Ensure external LayoutScheduler instances also route L2 delta/full through bridge's
      // per-instance SoA + local Full fallback adapter rather than the raw shared lk2Session.soa m22 adapter.
      if (!opts2.keepExternalSessionAdapter && scheduler.sessionAdapter !== undefined) {
        const existingAdapter = scheduler.sessionAdapter;
        if (!existingAdapter || existingAdapter.__isLk2LayoutBridgeAdapter !== true) {
          if (opts2.wrapExistingSessionAdapter !== false) {
            scheduler.sessionAdapter = makeBridgeSessionAdapter(existingAdapter);
          } else {
            scheduler.sessionAdapter = makeBridgeSessionAdapter();
          }
          scheduler.session = scheduler.sessionAdapter.session || bridge;
          scheduler.sessionMode = scheduler.sessionAdapter.mode;
        }
      }
      // Keep scheduler.geometryStore with standard scheduler record semantics (Map-like get/set/delete returning records).
      // Bridge geometry tables live in bridge.geometryStore bindings alongside scheduler records.
      const entry = requireInstance(instanceId);
      return ensureRegisteredInScheduler(entry, opts2, scheduler);
    },

    markStyleChange(instanceId, change = {}) {
      requireInstance(instanceId);
      const kind = change.kind || 'layout';
      if (kind !== 'layout' && kind !== 'field' && kind !== 'geom' && kind !== 'offset') {
        throw new TypeError(`bridge.markStyleChange: unsupported kind ${String(kind)}`);
      }
      const incomingSlots = change.changedSlots || change.slots || change.fields;
      if (kind === 'layout' && incomingSlots !== undefined && incomingSlots !== null) {
        const prev = dirtyMetadata.get(instanceId);
        const prevList = prev && prev.changedSlots !== undefined ? prev.changedSlots : null;
        dirtyMetadata.set(instanceId, {
          changedSlots: prevList !== null ? mergeChangedSlotsList(prevList, incomingSlots) : incomingSlots,
        });
      }
      if (bridge.scheduler && bridge.scheduler.records.has(instanceId)) {
        return bridge.scheduler.markStyleChange(instanceId, change);
      }
      if (kind === 'field') return 'field';
      if (kind === 'geom') return 'geom';
      if (incomingSlots) return bridge.applyDelta(instanceId, incomingSlots).status || 0;
      return bridge.sendRawDelta(instanceId, change.ops || []).status || 0;
    },

    flush(reason = 'bridge-flush') {
      if (bridge.scheduler) return bridge.scheduler.flush(reason);
      const results = [];
      for (const [id, meta] of dirtyMetadata) {
        if (instances.has(id)) results.push(bridge.applyDelta(id, meta.changedSlots));
      }
      dirtyMetadata.clear();
      return { reason, results, kernelDeltaCalls: metrics.kernelDeltaCalls };
    },

    setOrigin(instanceId, x, y, options2 = {}) {
      const entry = requireInstance(instanceId);
      const nextX = Math.fround(Number(x));
      const nextY = Math.fround(Number(y));
      if (!Number.isFinite(nextX) || !Number.isFinite(nextY)) throw new TypeError('bridge.setOrigin: x, y must be finite');
      entry.originX = nextX;
      entry.originY = nextY;
      if (options2.scrollX !== undefined) entry.scrollX = Math.fround(Number(options2.scrollX));
      if (options2.scrollY !== undefined) entry.scrollY = Math.fround(Number(options2.scrollY));
      metrics.g0Translations += 1;
      if (bridge.scheduler && bridge.scheduler.records.has(instanceId) && !options2.skipScheduler) {
        bridge.scheduler.setOrigin(instanceId, nextX, nextY);
        if (options2.flush !== false) bridge.scheduler.flush('origin-change');
        if (entry.schedulerRecord) {
          entry.schedulerRecord.originX = nextX;
          entry.schedulerRecord.originY = nextY;
          entry.schedulerRecord.originDirty = false;
        }
      }
      bridge.syncGeometryStore(entry);
      if (bridge.geometryStore) {
        bridge.geometryStore.updateOrigin(instanceId, nextX, nextY, entry.scrollX, entry.scrollY);
      }
      if (entry.schedulerRecord) writeSchedulerAbsolute(entry);
      return bridge.getRect(instanceId, 0);
    },

    setOrigin2(instanceId, x, y, scrollX, scrollY) {
      return bridge.setOrigin(instanceId, x, y, { scrollX, scrollY });
    },

    setScrollOffset(instanceId, scrollX, scrollY) {
      const entry = requireInstance(instanceId);
      entry.scrollX = Math.fround(Number(scrollX) || 0);
      entry.scrollY = Math.fround(Number(scrollY) || 0);
      bridge.syncGeometryStore(entry);
      if (bridge.geometryStore) bridge.geometryStore.updateOrigin(instanceId, entry.originX, entry.originY, entry.scrollX, entry.scrollY);
      if (entry.schedulerRecord) writeSchedulerAbsolute(entry);
      return bridge.getRect(instanceId, 0);
    },

    getRelativeRect(instanceId, localIndex = 0) {
      const entry = requireInstance(instanceId);
      bridge.syncGeometryStore(entry);
      const rel = entry.geometryTable.relativeRects;
      assertLocalIndex(localIndex, rel.length >>> 2, 'getRelativeRect');
      const b = localIndex * 4;
      return makeRect(rel[b], rel[b + 1], rel[b + 2], rel[b + 3]);
    },

    getRect(instanceId, localIndex = 0) {
      const entry = requireInstance(instanceId);
      assertLocalIndex(localIndex, entry.geometryTable.relativeRects.length >>> 2, 'getRect');
      if (bridge.scheduler && bridge.scheduler.records.has(instanceId)) {
        if (entry.schedulerRecord && (entry.scrollX !== 0 || entry.scrollY !== 0)) {
          bridge.syncGeometryStore(entry);
          writeSchedulerAbsolute(entry);
        }
        return bridge.scheduler.getRect(instanceId, localIndex);
      }
      bridge.syncGeometryStore(entry);
      return bridge.geometryStore.getAbsoluteRect(instanceId, localIndex);
    },

    getAbsoluteRect(instanceId, localIndex = 0) {
      return bridge.getRect(instanceId, localIndex);
    },

    clientRect(instanceId, localIndex) {
      return bridge.getRect(instanceId, localIndex || 0);
    },

    getClientRects(instanceId) {
      const entry = requireInstance(instanceId);
      bridge.syncGeometryStore(entry);
      const count = entry.geometryTable.relativeRects.length >>> 2;
      const out = [];
      for (let i = 0; i < count; i += 1) out.push(bridge.getRect(instanceId, i));
      return out;
    },

    getKernelNodeId(instanceId, localNodeIndex) {
      const entry = requireInstance(instanceId);
      assertLocalIndex(localNodeIndex, entry.nodeIds.length, 'getKernelNodeId');
      return entry.localToKernel.get(localNodeIndex);
    },

    getLocalNodeIndex(instanceId, kernelNodeId) {
      const entry = requireInstance(instanceId);
      return entry.kernelToLocal.get(kernelNodeId);
    },

    getInstanceState(instanceId) {
      return instances.get(instanceId) || null;
    },

    hasInstance(instanceId) {
      return instances.has(instanceId);
    },

    detach(instanceId) {
      const key = isObject(instanceId) && instanceId.instanceId !== undefined ? instanceId.instanceId : instanceId;
      const entry = instances.get(key);
      if (!entry) return false;
      entry.detached = true;
      entry.nodeIds = [];
      entry.localToKernel.clear();
      entry.kernelToLocal.clear();
      entry.baseline = null;
      entry.geometryTable.nodeIds = [];
      entry.geometryTable.localIndicesByKernelId.clear();
      entry.geometryTable.localRects.fill(0);
      entry.geometryTable.relativeRects.fill(0);
      entry.geometryTable.screenRects.fill(0);
      entry.soa = null;
      releaseTreeKeyFor(entry, true);
      if (bridge.scheduler && bridge.scheduler.records.has(key)) {
        try { bridge.scheduler.unregisterInstance(key); } catch {}
      }
      if (bridge.geometryStore) bridge.geometryStore.delete(key);
      instances.delete(key);
      dirtyMetadata.delete(key);
      metrics.detachCalls += 1;
      return true;
    },

    detachAll() {
      for (const id of Array.from(instances.keys())) bridge.detach(id);
    },

    loadAir1Templates(buffer, options2) {
      const list = decodeAir1Templates(buffer, options2);
      for (const tpl of list) air1TemplateCache.set(tpl.templateId, tpl);
      return list;
    },

    getAir1Template(templateId) {
      return air1TemplateCache.get(templateId) || null;
    },

    buildPatchedLk2TemplateFrame(templateBytes, nodeBaseId, slots, frameId, viewport) {
      const bytes = templateBytes instanceof ArrayBuffer
        ? new Uint8Array(templateBytes.slice(0))
        : new Uint8Array(templateBytes);
      if (frameId !== undefined && frameId !== null && viewport) {
        patchFrameAndViewport(bytes, frameId, viewport.width, viewport.height, viewport.dpr);
      }
      if (slots && Array.isArray(slots) || slots && typeof slots.length === 'number') {
        if (slots.length > 0) patchNodeIds(bytes, nodeBaseId, slots);
      }
      return bytes;
    },

    /**
     * Execute a prebaked LK2 template frame (SEC_LK2_TEMPLATES style: 5-byte varint node_id/parent_id slots)
     * by copying into a fresh Uint8Array, patching node_id / parent_id via patchNodeIds and
     * frame_id / viewport via patchFrameAndViewport, then submitting via Lk2Session.rawStep.
     */
    runPatchedLk2Frame(templateFrame, spec = {}) {
      if (typeof lk2Session.rawStep !== 'function') {
        throw new Error('bridge.runPatchedLk2Frame: lk2Session.rawStep is required to execute raw LK2 bytes');
      }
      const nodeBaseId = spec.nodeBaseId !== undefined ? spec.nodeBaseId : 1;
      const frameId = spec.frameId !== undefined ? spec.frameId : ((bridge._rawFrameSeq = (bridge._rawFrameSeq || 1000) + 1));
      const vp = normalizeViewport(spec.viewport || defaultViewport, defaultViewport);
      const bytes = bridge.buildPatchedLk2TemplateFrame(templateFrame.bytes || templateFrame, nodeBaseId, templateFrame.slots || spec.slots || [], frameId, vp);
      const targetSoa = spec.soa || createResultSoA({ capacity: Math.max(64, nodeBaseId + 64) });
      const result = lk2Session.rawStep(bytes, { soa: targetSoa });
      if (!result || typeof result !== 'object') {
        const err = new Error('bridge.runPatchedLk2Frame: lk2Session.rawStep returned an invalid result (expected an object with header and result)');
        err.name = 'Lk2SessionError';
        err.code = 'RESULT_DECODE_ERROR';
        err.status = 2;
        throw err;
      }
      const summary = result.result !== undefined ? result.result : result.summary;
      if (!isPlainObject(summary) || typeof summary.status !== 'number' || !Number.isFinite(summary.status)) {
        const err = new Error('bridge.runPatchedLk2Frame: lk2Session.rawStep returned an invalid LK2 summary (expected a plain object with a finite numeric status)');
        err.name = 'Lk2SessionError';
        err.code = 'RESULT_DECODE_ERROR';
        err.status = 2;
        err.response = result;
        throw err;
      }
      return { bytes, header: result.header, summary, soa: targetSoa };
    },

    /**
     * Mount a component whose initial tree comes from a prebaked LK2 full/delta-insert template frame,
     * then attach a bridge instance on that tree_key for subsequent L2 deltas and local Full fallback.
     */
    mountPatchedTemplate(instanceId, templateFrame, spec = {}) {
      const poolKeys = lk2Session._slots instanceof Map ? lk2Session.poolKeys.slice() : treeKeyPool.keys.slice();
      const patch = (bytes, nodeBaseId, slots, frameId, viewport) => bridge.buildPatchedLk2TemplateFrame(bytes, nodeBaseId, slots, frameId, viewport);
      void poolKeys;
      void patch;
      const tempInstanceId = instanceId;
      // Use a temporary bridge entry to reserve a tree_key, then run patched raw frame on it.
      const baseTemplate = spec.template || (spec.nodes ? { templateId: `${String(instanceId)}:patched`, nodes: spec.nodes, slots: spec.slots } : null);
      if (!baseTemplate) throw new TypeError('mountPatchedTemplate: spec.template or spec.nodes (skeleton for Full fallback) is required');
      const mountRes = bridge.mount(tempInstanceId, baseTemplate, { ...spec, treeKey: spec.treeKey });
      if (!mountRes || !mountRes.ok) {
        // The initial Full never committed a kernel baseline; the patched raw frame would
        // run against a key with no live tree. Detach the half-mounted entry (releasing its
        // tree key) and report the mount failure instead of leaking a zombie instance.
        bridge.detach(tempInstanceId);
        return { ok: false, status: mountRes?.status ?? 1, mount: mountRes, instanceId: tempInstanceId };
      }
      const entry = requireInstance(tempInstanceId);

      const nodeBaseId = spec.nodeBaseId !== undefined ? spec.nodeBaseId : entry.nodeIds[0];
      const frameId = (bridge._rawFrameSeq = (bridge._rawFrameSeq || 2000) + 1);
      const vp = normalizeViewport(spec.viewport || entry.viewport, entry.viewport);
      const targetSoa = createSoaForMapping(entry.nodeIds);
      let bytes;
      try {
        bytes = bridge.buildPatchedLk2TemplateFrame(templateFrame.bytes || templateFrame, nodeBaseId, templateFrame.slots || [], frameId, vp);
      } catch (err) {
        bridge.detach(tempInstanceId);
        throw err;
      }
      let raw;
      try {
        raw = lk2Session.rawStep(bytes, { soa: targetSoa });
      } catch (err) {
        bridge.detach(tempInstanceId);
        throw err;
      }
      const rawStatus = raw && raw.result && typeof raw.result.status === 'number' ? raw.result.status : NaN;
      const rawSummaryStatus = raw && raw.summary && typeof raw.summary.status === 'number' ? raw.summary.status : NaN;
      const effectiveStatus = Number.isFinite(rawStatus) ? rawStatus : rawSummaryStatus;
      if (!raw || typeof raw !== 'object' || !Number.isFinite(effectiveStatus)) {
        bridge.detach(tempInstanceId);
        const err = new Error('bridge.mountPatchedTemplate: lk2Session.rawStep returned an invalid LK2 result (expected an object with a finite numeric status)');
        err.name = 'Lk2SessionError';
        err.code = 'RESULT_DECODE_ERROR';
        err.status = 2;
        err.response = raw;
        throw err;
      }
      if (effectiveStatus !== 0) {
        bridge.detach(tempInstanceId);
        return { ok: false, status: effectiveStatus, mount: mountRes, raw, instanceId: entry.instanceId, treeKey: entry.treeKey };
      }
      const rawResult = raw.result && typeof raw.result === 'object' ? raw.result : raw.summary;
      entry.soa = targetSoa;
      // Map kernel output ids back into localNodeIndex by template slot order
      const slotsArr = templateFrame.slots || [];
      const mappedIds = slotsArr.length > 0 ? slotsArr.map((s, i) => nodeBaseId + (s.localIndex !== undefined ? s.localIndex : i)) : entry.nodeIds.slice();
      entry.nodeIds = mappedIds;
      entry.localToKernel = new Map(mappedIds.map((kid, idx) => [idx, kid]));
      entry.kernelToLocal = new Map(mappedIds.map((kid, idx) => [kid, idx]));
      entry.geometryTable.nodeIds = mappedIds.slice();
      entry.geometryTable.localIndicesByKernelId = new Map(mappedIds.map((kid, idx) => [kid, idx]));
      syncGeometryTableFromSoA(entry.geometryTable, targetSoa, { kind: rawResult.fullSnapshot ? 'full' : 'delta', fullSnapshot: true });
      if (entry.schedulerRecord) writeSchedulerAbsolute(entry);
      bridge.syncGeometryStore(entry);
      mountInstanceGuard(entry, raw);
      return {
        ok: true,
        status: 0,
        kind: 'full',
        patchedTemplate: true,
        instanceId: entry.instanceId,
        treeKey: entry.treeKey,
        nodeIds: entry.nodeIds.slice(),
        raw,
        rects: new Float32Array(entry.geometryTable.relativeRects),
      };
    },

    syncGeometryStore(entry) {
      const t = entry && entry.geometryTable;
      if (!t) return;
      if (entry.schedulerRecord) {
        entry.originX = entry.schedulerRecord.originX;
        entry.originY = entry.schedulerRecord.originY;
      }
      t.originX = entry.originX;
      t.originY = entry.originY;
      t.scrollX = entry.scrollX;
      t.scrollY = entry.scrollY;
      const ox = Math.fround(entry.originX - entry.scrollX);
      const oy = Math.fround(entry.originY - entry.scrollY);
      for (let i = 0; i < t.relativeRects.length; i += 4) {
        t.screenRects[i] = Math.fround(t.relativeRects[i] + ox);
        t.screenRects[i + 1] = Math.fround(t.relativeRects[i + 1] + oy);
        t.screenRects[i + 2] = t.relativeRects[i + 2];
        t.screenRects[i + 3] = t.relativeRects[i + 3];
      }
      if (entry.schedulerRecord) writeSchedulerAbsolute(entry);
    },

    writeInstanceHandleRect(instanceId, localIndex = 0) {
      const entry = requireInstance(instanceId);
      const handle = entry.handle;
      if (!handle || !handle.store) throw new Error(`bridge: instance ${String(instanceId)} has no runtime handle`);
      const rec = resolveHandleRecord(handle);
      const fm = rec.template && rec.template.fieldMap;
      if (!fm || !fm.get('rect.x0') || !fm.get('rect.y0') || !fm.get('rect.x1') || !fm.get('rect.y1')) return null;
      assertLocalIndex(localIndex, entry.geometryTable.relativeRects.length >>> 2, 'writeInstanceHandleRect');
      const b = localIndex * 4;
      const rel = entry.geometryTable.relativeRects;
      rec.views.f32[fm.get('rect.x0').index] = rel[b];
      rec.views.f32[fm.get('rect.y0').index] = rel[b + 1];
      rec.views.f32[fm.get('rect.x1').index] = Math.fround(rel[b] + rel[b + 2]);
      rec.views.f32[fm.get('rect.y1').index] = Math.fround(rel[b + 1] + rel[b + 3]);
      const gx = Math.fround(entry.originX - entry.scrollX);
      const gy = Math.fround(entry.originY - entry.scrollY);
      setRuntimeOffset(handle, gx, gy);
      return { relative: bridge.getRelativeRect(instanceId, localIndex) };
    },
  };

  bridge.geometryStore = opts.geometryStore || buildGeometryStore({
    originFor: (instanceId) => {
      const entry = instances.get(instanceId);
      return entry ? { x: entry.originX, y: entry.originY, scrollX: entry.scrollX, scrollY: entry.scrollY } : undefined;
    },
  });

  function ensureRegisteredInScheduler(entry, spec = {}, schedulerArg, baselineCommitted = entry.baseline !== null) {
    const scheduler = schedulerArg || bridge.scheduler;
    if (!scheduler) return null;
    if (scheduler.records.has(entry.instanceId)) {
      entry.schedulerRecord = scheduler.records.get(entry.instanceId);
      entry.schedulerRecord.nodeIds = entry.nodeIds.slice();
      if (!baselineCommitted) {
        entry.schedulerRecord.hasLayoutBaseline = false;
        entry.schedulerRecord.g0Valid = false;
      }
      writeSchedulerAbsolute(entry);
      if (bridge.geometryStore) {
        bridge.geometryStore.register(entry.instanceId, {
          nodeIds: entry.nodeIds,
          table: entry.geometryTable,
          transforms: entry.transforms,
          record: entry.schedulerRecord,
        });
      }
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
      hasLayoutBaseline: baselineCommitted,
      g0Valid: baselineCommitted,
      dependsOnViewport: spec.dependsOnViewport !== undefined ? Boolean(spec.dependsOnViewport) : false,
      dependsOnRootPx: spec.dependsOnRootPx !== undefined ? Boolean(spec.dependsOnRootPx) : false,
      dependsOnAdvances: false,
      dependsOnMetricsRev: false,
      buildDeltaFn: (rec, info) => bridge.schedulerBuildDeltaFn(rec, info),
      buildFullFn: (rec, info) => bridge.schedulerBuildFullFn(rec, info),
      ...(spec.schedulerSpec || {}),
    });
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

  function commitSlotValuesFromChanges(entry, changedSlots) {
    const arr = Array.isArray(changedSlots) ? changedSlots : (changedSlots == null ? [] : [changedSlots]);
    if (!entry.slotValues) entry.slotValues = {};
    if (!entry.currentState) entry.currentState = { nodeStyles: [], nodeTextBundles: [], slotValues: entry.slotValues };
    const sv = entry.currentState.slotValues || (entry.currentState.slotValues = {});
    for (const item of arr) {
      if (item == null) continue;
      if (typeof item === 'string') {
        const v = readInstanceField(entry.handle || entry.instance || entry, item);
        entry.slotValues[item] = v;
        sv[item] = v;
        continue;
      }
      const name = item.name || item.slotName;
      if (name !== undefined && name !== null) {
        if ('value' in item && item.value !== undefined) { entry.slotValues[name] = item.value; sv[name] = item.value; }
        else if ('newValue' in item) { entry.slotValues[name] = item.newValue; sv[name] = item.newValue; }
      }
    }
    entry.slotValues = Object.assign(entry.slotValues, sv);
  }

  function buildComponentRelativeSoaSnapshot(entry, fullSnapshot) {
    const t = entry.geometryTable;
    const n = Math.max(t.relativeRects.length >>> 2, entry.nodeIds.length);
    const boxIds = new Uint32Array(n);
    const boxFlags = new Uint8Array(n);
    const boxRect = new Float32Array(n * 4);
    const boxDirtyStamp = new Uint32Array(n);
    const stamp = (t.frameStamp || 1);
    for (let i = 0; i < n; i += 1) {
      boxIds[i] = entry.nodeIds[i] || 0;
      boxFlags[i] = 3;
      boxRect[i * 4] = t.relativeRects[i * 4] || 0;
      boxRect[i * 4 + 1] = t.relativeRects[i * 4 + 1] || 0;
      boxRect[i * 4 + 2] = t.relativeRects[i * 4 + 2] || 0;
      boxRect[i * 4 + 3] = t.relativeRects[i * 4 + 3] || 0;
      boxDirtyStamp[i] = stamp;
    }
    return { boxIds, boxFlags, boxRect, boxDirtyStamp, frameStamp: stamp, fullSnapshot: Boolean(fullSnapshot), flags: fullSnapshot ? 1 : 0, status: 0, boxCount: entry.nodeIds.length };
  }

  function makeBridgeSessionAdapter(previousAdapter = null) {
    const adapter = {
      __isLk2LayoutBridgeAdapter: true,
      mode: 'bridge-l2',
      session: bridge,
      boxCoordSpace: 'component-relative',
      resolveTreeKey: (record) => instances.get(record && record.instanceId)?.treeKey,
      viewportFor: (record, s) => {
        const vp = s.viewport;
        return vp && vp.initialized ? { width: vp.width, height: vp.height, dpr: vp.dpr } : undefined;
      },
      sendDelta: (ops, context) => {
        const entry = instances.get(context.record.instanceId);
        if (!entry) {
          return previousAdapter ? previousAdapter.sendDelta(ops, context) : { status: 1, needsFull: true };
        }
        const meta = context.record._bridgePendingDirtyMeta || null;
        context.record._bridgePendingDirtyMeta = null;
        const handleMeta = context.record._bridgePendingHandleNext || null;
        context.record._bridgePendingHandleNext = null;

        const list = Array.isArray(ops) ? ops : (isPlainObject(ops) && Array.isArray(ops.ops) ? ops.ops : []);
        const vp = normalizeViewport(context.viewport || entry.viewport, entry.viewport);
        const sent = sendDeltaToSession(entry, list, vp, false);

        if (!sent.error && !sent.needsFull && sent.status === 0 && sent.response) {
          if (meta && meta.pendingNext) {
            applyDiffNextToCurrentState(entry, meta.pendingNext, meta.pendingSlotChanges);
          } else if (handleMeta) {
            applyDiffNextToCurrentState(entry, handleMeta, null);
          }
          entry.committedState = cloneCurrentStateSnapshot(entry.currentState);
          syncFromSoa(entry, entry.soa, 'delta');
          writeSchedulerAbsolute(entry);
          return { ...sent.response, status: 0, boxesSoA: buildComponentRelativeSoaSnapshot(entry, false), soa: entry.soa };
        }

        // Delta failed: stage this delta's intended state into currentState BEFORE local Full,
        // so Full payload carries the merged latest change; rolled back if Full also fails.
        const preStageSnapshot = cloneCurrentStateSnapshot(entry.currentState);
        const preStageSlotValues = Object.assign({}, entry.slotValues || {});
        if (meta && meta.pendingNext) {
          applyDiffNextToCurrentState(entry, meta.pendingNext, meta.pendingSlotChanges);
        } else if (meta && meta.changedSlots !== undefined) {
          const fbDiff = entry.templateContext.diffForChanges(snapshotCurrentForDelta(entry), meta.changedSlots, {
            instance: entry.handle || entry.instance || entry,
            rootPx: entry.rootPx,
            metricsRev: getMetricsRev(),
          });
          if (fbDiff && (!fbDiff.unknownSlots || fbDiff.unknownSlots.length === 0) && fbDiff.next) applyDiffNextToCurrentState(entry, fbDiff.next, meta.changedSlots);
        } else if (handleMeta) {
          applyDiffNextToCurrentState(entry, handleMeta, null);
        }

        metrics.fullFallbacks += 1;
        entry.lastDeltaError = sent.error || null;
        entry.fullFallbackCount = (entry.fullFallbackCount || 0) + 1;
        if (sent.error && (sent.error.name === 'Lk2EncodeError' || ENCODE_CODES.has(sent.error.code))) {
          metrics.encodeErrors += 1;
        }
        const cause = sent.error ? `scheduler-delta-throw-${sent.error.code || 'err'}` : `scheduler-delta-status-${sent.status}`;
        const fr = runLocalFull(entry, cause, true, vp);
        if (onFallback) {
          try { onFallback(entry.instanceId, cause, fr, entry); } catch {}
        }
        if (fr.ok) {
          writeSchedulerAbsolute(entry);
          const attempts = (sent.response && Array.isArray(sent.response.attempts) ? sent.response.attempts : [])
            .concat(fr.response && Array.isArray(fr.response.attempts) ? fr.response.attempts : []);
          return {
            status: 0,
            healed: true,
            kind: 'full',
            fullSnapshot: true,
            attempts,
            boxesSoA: buildComponentRelativeSoaSnapshot(entry, true),
            soa: entry.soa,
            bridgeFallback: true,
          };
        }

        const restoreSrc = entry.committedState || preStageSnapshot;
        if (restoreSrc) entry.currentState = cloneCurrentStateSnapshot(restoreSrc);
        entry.slotValues = Object.assign({}, (restoreSrc && restoreSrc.slotValues) || preStageSlotValues);
        return { status: fr.status || 2, needsFull: true, bridgeFallbackFailed: true };
      },
      sendFull: (descriptor, context) => {
        const entry = instances.get(context.record.instanceId);
        if (!entry) {
          if (previousAdapter) return previousAdapter.sendFull(descriptor, context);
          return { status: 2 };
        }
        const vp = normalizeViewport(descriptor && descriptor.viewport || context.viewport || entry.viewport, entry.viewport);
        if (entry.currentState) {
          const fr = runLocalFull(entry, `scheduler-full:${context.cause || context.reason || 'scheduler'}`, true, vp);
          if (!fr.ok) return { status: fr.status || 2, needsFull: true };
          writeSchedulerAbsolute(entry);
          const attempts = fr.response && Array.isArray(fr.response.attempts) ? fr.response.attempts : [{ kind: 'full', status: 0 }];
          return { status: 0, fullSnapshot: true, kind: 'full', attempts, boxesSoA: buildComponentRelativeSoaSnapshot(entry, true), soa: entry.soa };
        }
        if (previousAdapter) return previousAdapter.sendFull(descriptor, context);
        return { status: 2 };
      },
      countSteps: (response) => {
        if (response && typeof response.kernelSteps === 'number') return response.kernelSteps;
        if (response && Array.isArray(response.attempts)) return response.attempts.length;
        return response ? 1 : 0;
      },
      releaseTreeKeyFor: (record) => {
        const entry = instances.get(record && record.instanceId);
        if (entry) releaseTreeKeyFor(entry, true);
      },
    };
    return adapter;
  }

  function notifyFallback(entry, res, reason) {
    if (onFallback) {
      try { onFallback(entry.instanceId, reason, res, entry); } catch {}
    }
  }

  function mountInstanceGuard(entry, raw) {
    if (lk2Session._slots instanceof Map && entry.treeKey && raw && raw.result && raw.result.status === 0) {
      const slot = lk2Session._slots.get(entry.treeKey);
      if (slot) {
        slot.wasmState = 'awaiting_full';
      }
    }
  }

  return bridge;
}

export default createLk2LayoutBridge;
