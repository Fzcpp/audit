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
  try {
    return v !== null && typeof v === 'object' && !Array.isArray(v) && !ArrayBuffer.isView(v) && !(v instanceof ArrayBuffer);
  } catch {
    return false;
  }
}

function safeGet(obj, key) {
  try {
    return obj === null || obj === undefined ? undefined : obj[key];
  } catch {
    return undefined;
  }
}

function safeLabel(value) {
  try {
    return typeof value === 'string' ? value : String(value);
  } catch {
    return '<unreadable>';
  }
}

function safeNumber(value) {
  try {
    return typeof value === 'bigint' ? NaN : Number(value);
  } catch {
    return NaN;
  }
}

function safeFiniteNumber(value, fallback) {
  const n = safeNumber(value);
  return Number.isFinite(n) ? (n === 0 ? 0 : n) : fallback;
}

function safeSpread(obj) {
  try {
    return obj !== null && typeof obj === 'object' ? { ...obj } : {};
  } catch {
    return {};
  }
}

function setOwnValue(obj, key, value) {
  Object.defineProperty(obj, key, { value, writable: true, enumerable: true, configurable: true });
}

function unwrapInstanceKey(instanceId) {
  if (isObject(instanceId)) {
    const unwrapped = safeGet(instanceId, 'instanceId');
    if (unwrapped !== undefined) return unwrapped;
  }
  return instanceId;
}

function normalizeRootPx(value, fallback = 16) {
  if (value === undefined) return fallback;
  const n = safeNumber(value);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

function resolveTreeKeyPoolSize(candidates) {
  let size;
  for (const candidate of candidates) {
    if (candidate !== undefined && candidate !== null) { size = candidate; break; }
  }
  if (size === undefined) size = DEFAULT_TREE_KEY_POOL_SIZE;
  if (!Number.isInteger(size) || size < 1 || size > MAX_TREE_KEY_POOL_SIZE) {
    throw new RangeError(`treeKeyPool size must be an integer in [1, ${MAX_TREE_KEY_POOL_SIZE}], got ${safeLabel(size)}`);
  }
  return size;
}

function normalizeViewport(value, fallback = DEFAULT_VIEWPORT) {
  const s = value || fallback;
  const fallbackWidth = safeFiniteNumber(safeGet(fallback, 'width'), DEFAULT_VIEWPORT.width);
  const fallbackHeight = safeFiniteNumber(safeGet(fallback, 'height'), DEFAULT_VIEWPORT.height);
  const widthRaw = safeGet(s, 'width');
  const heightRaw = safeGet(s, 'height');
  const width = safeNumber(widthRaw !== undefined ? widthRaw : safeGet(s, 'w'));
  const height = safeNumber(heightRaw !== undefined ? heightRaw : safeGet(s, 'h'));
  const dpr = safeNumber(safeGet(s, 'dpr'));
  return {
    width: Number.isFinite(width) && width >= 0 ? (width === 0 ? 0 : width) : fallbackWidth,
    height: Number.isFinite(height) && height >= 0 ? (height === 0 ? 0 : height) : fallbackHeight,
    dpr: Number.isFinite(dpr) && dpr > 0 ? dpr : 1,
  };
}

function normalizeFlags(value) {
  if (value === undefined || value === null) return FLAG_TYPED_STYLE | FLAG_DISABLE_TEMPLATE;
  const n = safeNumber(value);
  if (!Number.isFinite(n)) return FLAG_TYPED_STYLE | FLAG_DISABLE_TEMPLATE;
  return n | FLAG_TYPED_STYLE;
}

function createSoaForMapping(nodeIds, options = {}) {
  const ids = Array.isArray(nodeIds) ? nodeIds : [];
  let maxId = 1;
  for (const id of ids) {
    const n = safeNumber(id);
    if (Number.isInteger(n) && n > maxId) maxId = n;
  }
  const idToSlot = new Uint32Array(maxId + 1);
  for (let i = 0; i < ids.length; i += 1) {
    const n = safeNumber(ids[i]);
    if (Number.isInteger(n) && n >= 0 && n < idToSlot.length) idToSlot[n] = i + 1;
  }
  const minCapacity = safeNumber(safeGet(options, 'minCapacity'));
  const capacity = Math.max(ids.length + 16, Number.isFinite(minCapacity) && minCapacity > 0 ? Math.floor(minCapacity) : 0, 64);
  return createResultSoA({ capacity, lineCapacity: capacity * 4, idToSlot });
}

function isSessTreeKeyConflict(err) {
  const code = safeGet(err, 'code');
  if (!err || typeof code !== 'string' || code === '') return false;
  return code === 'TREE_KEY_IN_USE' || code === 'TREE_KEY_NOT_OWNED' || code === 'TREE_KEY_NOT_IN_POOL'
    || code === 'POOL_EXHAUSTED' || code === 'TREE_KEY_OVERLAP';
}

function assertKernelResponse(response, method) {
  const status = safeGet(response, 'status');
  if (!isPlainObject(response) || typeof status !== 'number' || !Number.isFinite(status)) {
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
  if (!Number.isInteger(localIndex) || Object.is(localIndex, -0) || localIndex < 0 || localIndex >= count) {
    throw new RangeError(`${caller}: localIndex ${safeLabel(localIndex)} out of range (count=${count})`);
  }
}

function cloneSummaryNodeIds(summary) {
  if (!summary || typeof summary !== 'object') return summary;
  const copy = safeSpread(summary);
  const nodeIds = safeGet(summary, 'nodeIds');
  if (Array.isArray(nodeIds)) copy.nodeIds = nodeIds.slice();
  for (const key of ['rects', 'relativeRects', 'screenRects']) {
    const value = safeGet(summary, key);
    if (value && (ArrayBuffer.isView(value) || Array.isArray(value))) copy[key] = value.slice();
  }
  return copy;
}

export function createBoundedTreeKeyPool(input, options = {}) {
  const opts = isPlainObject(options) ? options : {};
  let acquireFn;
  let releaseFn;
  try {
    acquireFn = input && typeof input === 'object' ? safeGet(input, 'acquire') : undefined;
    releaseFn = input && typeof input === 'object' ? safeGet(input, 'release') : undefined;
  } catch {
    acquireFn = undefined;
    releaseFn = undefined;
  }
  if (typeof acquireFn === 'function' && typeof releaseFn === 'function') return input;
  let keys = null;
  if (Array.isArray(input)) keys = input.slice();
  else if (typeof input === 'string' && input.length > 0) {
    const size = resolveTreeKeyPoolSize([safeGet(opts, 'size')]);
    let prefix = input;
    keys = Array.from({ length: size }, (_, i) => `${prefix}${i}`);
  } else if (isPlainObject(input) && Array.isArray(safeGet(input, 'keys'))) keys = safeGet(input, 'keys').slice();
  else {
    const prefixRaw = isPlainObject(input) ? safeGet(input, 'prefix') : undefined;
    const prefixCandidate = prefixRaw || safeGet(opts, 'prefix') || DEFAULT_TREE_KEY_PREFIX;
    const prefix = typeof prefixCandidate === 'string' && prefixCandidate.length > 0 ? prefixCandidate : DEFAULT_TREE_KEY_PREFIX;
    const size = resolveTreeKeyPoolSize([
      isPlainObject(input) ? safeGet(input, 'size') : undefined,
      isPlainObject(input) ? safeGet(input, 'length') : undefined,
      safeGet(opts, 'size'),
    ]);
    keys = Array.from({ length: size }, (_, i) => `${prefix}${i}`);
  }
  if (!keys.every((key) => typeof key === 'string' && key.length > 0) || keys.length === 0 || new Set(keys).size !== keys.length) {
    throw new Error('treeKeyPool: keys must be non-empty strings and unique');
  }
  const free = keys.slice();
  const owned = new Set();
  return {
    keys: Object.freeze(keys.slice()),
    get free() { return free.slice(); },
    get owned() { return new Set(owned); },
    acquire(preferredKey) {
      if (preferredKey !== undefined && preferredKey !== null && preferredKey !== '') {
        const idx = typeof preferredKey === 'string' ? free.indexOf(preferredKey) : -1;
        if (idx === -1) {
          const label = safeLabel(preferredKey);
          const err = new Error(`treeKeyPool: '${label}' unavailable (owned=${owned.has(preferredKey)})`);
          err.code = owned.has(preferredKey) ? 'TREE_KEY_IN_USE' : 'TREE_KEY_NOT_IN_POOL';
          err.key = preferredKey;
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
  const lk2Session = safeGet(opts, 'lk2Session') || safeGet(opts, 'session');
  const sendFullFn = safeGet(lk2Session, 'sendFull');
  const sendDeltaFn = safeGet(lk2Session, 'sendDelta');
  if (!lk2Session || typeof sendFullFn !== 'function' || typeof sendDeltaFn !== 'function') {
    throw new TypeError('createLk2LayoutBridge: lk2Session with sendFull and sendDelta is required');
  }

  const registry = safeGet(opts, 'registry') || null;
  const fontMetricsProvider = safeGet(opts, 'fontMetricsProvider') || null;
  const metricsRevSource = safeGet(opts, 'metricsRev');
  const defaultRootPx = normalizeRootPx(safeGet(opts, 'rootPx'), 16);
  const defaultFlags = normalizeFlags(safeGet(opts, 'flags'));
  const defaultViewport = normalizeViewport(safeGet(opts, 'viewport') || DEFAULT_VIEWPORT);
  const basePoolBytesRaw = safeGet(opts, 'basePoolBytes');
  const basePoolBytes = Number.isInteger(basePoolBytesRaw) && basePoolBytesRaw >= 0 ? basePoolBytesRaw : BASE_POOL_BYTES_DEFAULT;
  const maxFullRetriesRaw = safeGet(opts, 'maxFullRetries');
  const maxFullRetries = Number.isInteger(maxFullRetriesRaw) && maxFullRetriesRaw > 0 ? maxFullRetriesRaw : 1;
  const strictErrors = safeGet(opts, 'strictErrors') === true;
  const onFallback = typeof safeGet(opts, 'onFallback') === 'function' ? safeGet(opts, 'onFallback') : null;

  const sessionPoolKeys = safeGet(lk2Session, 'poolKeys');
  const poolOption = safeGet(opts, 'treeKeyPool') !== undefined
    ? safeGet(opts, 'treeKeyPool')
    : (Array.isArray(sessionPoolKeys) && sessionPoolKeys.length > 0
      ? { keys: sessionPoolKeys }
      : { prefix: safeGet(opts, 'treeKeyPrefix') || DEFAULT_TREE_KEY_PREFIX, size: resolveTreeKeyPoolSize([safeGet(opts, 'poolSize')]) });
  const treeKeyPool = createBoundedTreeKeyPool(poolOption);

  const instances = new Map();
  const instanceById = instances;
  const templateContexts = new Map();
  const templateContextsByRef = new WeakMap();
  const air1TemplateCache = new Map();
  const air1TemplateList = Array.isArray(safeGet(opts, 'templates')) ? safeGet(opts, 'templates') : null;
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
    if (typeof metricsRevSource === 'function') {
      let called;
      try { called = metricsRevSource(); } catch { return 0; }
      const value = safeNumber(called);
      return Number.isFinite(value) ? value : 0;
    }
    if (metricsRevSource !== undefined) {
      const value = safeNumber(metricsRevSource);
      return Number.isFinite(value) ? value : 0;
    }
    return 0;
  }

  function getTemplateContext(templateInput) {
    if (templateInput && isObject(templateInput)) {
      const preset = safeGet(templateInput, '__bridgeContext');
      if (preset) return preset;
    }
    let raw = null;
    try {
      raw = resolveTemplateFromRegistry(registry, templateInput);
    } catch {
      raw = null;
    }
    if (!raw && typeof templateInput === 'string') {
      raw = air1TemplateCache.get(templateInput)
        || (air1TemplateList ? air1TemplateList.find((t) => safeGet(t, 'templateId') === templateInput) : null)
        || null;
    }
    const effective = raw || (typeof templateInput === 'string' ? { templateId: templateInput, nodes: [{ tag: 'div' }] } : templateInput);
    if (!effective) throw new Error(`createLk2LayoutBridge: cannot resolve template '${safeLabel(templateInput)}'`);
    const cacheableRef = isObject(effective) ? effective : null;
    if (cacheableRef && templateContextsByRef.has(cacheableRef) && safeGet(templateContextsByRef.get(cacheableRef), 'templateRef') === cacheableRef) {
      return templateContextsByRef.get(cacheableRef);
    }
    const nodes = safeGet(effective, 'nodes');
    const plan = (nodes && safeGet(nodes, 0) && safeGet(safeGet(nodes, 0), 'localIndex') !== undefined && Array.isArray(safeGet(effective, 'slotList')))
      ? effective
      : buildTemplatePlan(effective);
    const ctx = createTemplateDescriptorContext(plan, { fontMetricsProvider, rootPx: defaultRootPx });
    try {
      ctx.templateRef = effective;
    } catch {}
    if (cacheableRef) {
      try { templateContextsByRef.set(cacheableRef, ctx); } catch {}
    }
    return ctx;
  }

  function requireInstance(instanceId) {
    const key = unwrapInstanceKey(instanceId);
    const entry = instances.get(key);
    if (!entry) throw new Error(`bridge: unknown or detached instanceId ${safeLabel(key)}`);
    return entry;
  }

  function getSessionSlots() {
    const slots = safeGet(lk2Session, '_slots');
    return slots instanceof Map ? slots : null;
  }

  function allocateTreeKeyFor(entry, preferredKey) {
    const sessionSlots = getSessionSlots();
    const candidates = [];
    if (typeof preferredKey === 'string' && preferredKey.length > 0) candidates.push(preferredKey);
    else if (preferredKey !== undefined && preferredKey !== null && preferredKey !== '') candidates.push(preferredKey);
    for (const key of treeKeyPool.keys) if (!candidates.includes(key)) candidates.push(key);

    let lastErr = null;
    for (const key of candidates) {
      if (typeof key !== 'string' || key.length === 0) {
        const err = new Error('bridge: preferred tree_key must be a non-empty string');
        err.code = 'TREE_KEY_NOT_IN_POOL';
        err.key = key;
        lastErr = err;
        continue;
      }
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
        const selectFn = safeGet(lk2Session, 'selectTreeKey');
        if (typeof selectFn === 'function') {
          try { selectFn.call(lk2Session, key); } catch {}
        }
        try { entry.treeKey = key; } catch {}
        try { entry.sessionOwnedKey = false; } catch {}
        try { entry.sessionOwnedSlot = false; } catch {}
        return key;
      }

      const slot = sessionSlots.get(key);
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
    let err = lastErr || new Error('bridge: no free tree_key in bounded pool');
    if (!err || typeof err !== 'object') err = new Error(safeLabel(err));
    try {
      if (!safeGet(err, 'code')) err.code = 'POOL_EXHAUSTED';
    } catch {}
    throw err;
  }

  function releaseTreeKeyFor(entry, resetKernel = false) {
    const key = safeGet(entry, 'treeKey');
    if (!key) return;
    const sessionSlots = getSessionSlots();
    if (entry.sessionOwnedSlot && sessionSlots) {
      const slot = sessionSlots.get(key);
      if (slot && safeGet(slot, 'inUse')) {
        try { lk2Session.releaseTreeKey(key, { reset: resetKernel }); } catch {}
      }
    }
    try {
      if (treeKeyPool.owns(key)) treeKeyPool.release(key);
    } catch {}
    try { entry.sessionOwnedSlot = false; } catch {}
    try { entry.sessionOwnedKey = false; } catch {}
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
    const payloadOptions = isPlainObject(options2) ? options2 : {};
    if (!safeGet(payloadOptions, 'fromTemplateDefaults') && entry.currentState && Array.isArray(safeGet(entry.currentState, 'nodeStyles'))) {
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
      ...safeSpread(safeGet(init, 'descriptor')),
      treeKey: entry.treeKey,
      viewport,
      flags: defaultFlags,
      soa: entry.soa,
      ...safeSpread(entry.fullExtras),
    };
    return { payload, init };
  }

  function cloneStylesArray(arr) {
    if (!Array.isArray(arr)) return [];
    return arr.map((s) => safeSpread(s));
  }

  function commitBaseline(entry, init) {
    const safeInit = init && typeof init === 'object' ? init : {};
    const nodeTextBundles = safeGet(safeInit, 'nodeTextBundles');
    const styleIdsByNode = safeGet(safeInit, 'styleIdsByNode');
    const textRefsByNode = safeGet(safeInit, 'textRefsByNode');
    const nodeRecords = safeGet(safeInit, 'nodeRecords');
    entry.baseline = {
      nodeStyles: cloneStylesArray(safeGet(safeInit, 'nodeStyles')),
      nodeTextBundles: Array.isArray(nodeTextBundles) ? nodeTextBundles.slice() : [],
      styleIdsByNode: Array.isArray(styleIdsByNode) ? styleIdsByNode.slice() : [],
      textRefsByNode: Array.isArray(textRefsByNode) ? textRefsByNode.slice() : [],
      nextStyleId: safeGet(safeInit, 'nextStyleId'),
      nextTextId: safeGet(safeInit, 'nextTextId'),
      nodeRecords: Array.isArray(nodeRecords) ? nodeRecords.map((r) => safeSpread(r)) : [],
      nodeIds: entry.nodeIds.slice(),
      localToKernel: new Map(entry.localToKernel),
    };
    entry.currentState = {
      nodeStyles: cloneStylesArray(safeGet(safeInit, 'nodeStyles')),
      nodeTextBundles: Array.isArray(nodeTextBundles) ? nodeTextBundles.slice() : [],
      slotValues: safeSpread(entry.slotValues),
      styleIdsByNode: Array.isArray(styleIdsByNode) ? styleIdsByNode.slice() : [],
      textRefsByNode: Array.isArray(textRefsByNode) ? textRefsByNode.slice() : [],
      nextStyleId: safeGet(safeInit, 'nextStyleId'),
      nextTextId: safeGet(safeInit, 'nextTextId'),
    };
    entry.committedState = cloneCurrentStateSnapshot(entry.currentState);
    entry.baselineVersion = (entry.baselineVersion || 0) + 1;
  }

  function snapshotCurrentForDelta(entry) {
    const cs = entry.currentState || entry.baseline;
    if (!cs) return null;
    const nodeIds = Array.isArray(entry.nodeIds) ? entry.nodeIds.slice() : [];
    const localToKernel = new Map(nodeIds.map((id, i) => [i, id]));
    const base = entry.baseline || cs;
    const csBundles = safeGet(cs, 'nodeTextBundles');
    const baseBundles = safeGet(base, 'nodeTextBundles');
    const csStyleIds = safeGet(cs, 'styleIdsByNode');
    const baseStyleIds = safeGet(base, 'styleIdsByNode');
    const csTextRefs = safeGet(cs, 'textRefsByNode');
    const baseTextRefs = safeGet(base, 'textRefsByNode');
    const csNextStyle = safeNumber(safeGet(cs, 'nextStyleId'));
    const baseNextStyle = safeNumber(safeGet(base, 'nextStyleId'));
    const csNextText = safeNumber(safeGet(cs, 'nextTextId'));
    const baseNextText = safeNumber(safeGet(base, 'nextTextId'));
    return {
      nodeStyles: cloneStylesArray(safeGet(cs, 'nodeStyles')),
      nodeTextBundles: Array.isArray(csBundles) ? csBundles.slice() : (Array.isArray(baseBundles) ? baseBundles.slice() : []),
      styleIdsByNode: Array.isArray(csStyleIds) ? csStyleIds.slice() : (Array.isArray(baseStyleIds) ? baseStyleIds.slice() : []),
      textRefsByNode: Array.isArray(csTextRefs) ? csTextRefs.slice() : (Array.isArray(baseTextRefs) ? baseTextRefs.slice() : []),
      nextStyleId: Math.max(Number.isFinite(csNextStyle) && csNextStyle > 0 ? csNextStyle : 1, Number.isFinite(baseNextStyle) && baseNextStyle > 0 ? baseNextStyle : 1),
      nextTextId: Math.max(Number.isFinite(csNextText) && csNextText > 0 ? csNextText : 1, Number.isFinite(baseNextText) && baseNextText > 0 ? baseNextText : 1),
      nodeIds,
      localToKernel,
      nodeIdsByLocal: localToKernel,
    };
  }

  function applyDiffNextToCurrentState(entry, nextState, commitSlotChanges) {
    if (nextState) {
      if (!entry.currentState) entry.currentState = { slotValues: {} };
      entry.currentState.nodeStyles = cloneStylesArray(safeGet(nextState, 'nodeStyles'));
      const bundles = safeGet(nextState, 'nodeTextBundles');
      entry.currentState.nodeTextBundles = Array.isArray(bundles) ? bundles.slice() : [];
      const styleIds = safeGet(nextState, 'styleIdsByNode');
      const textRefs = safeGet(nextState, 'textRefsByNode');
      if (Array.isArray(styleIds)) entry.currentState.styleIdsByNode = styleIds.slice();
      if (Array.isArray(textRefs)) entry.currentState.textRefsByNode = textRefs.slice();
      const nextStyleId = safeGet(nextState, 'nextStyleId');
      const nextTextId = safeGet(nextState, 'nextTextId');
      if (nextStyleId !== undefined) {
        const n = safeNumber(nextStyleId);
        const cur = safeNumber(entry.currentState.nextStyleId);
        entry.currentState.nextStyleId = Math.max(Number.isFinite(cur) && cur > 0 ? cur : 1, Number.isFinite(n) && n > 0 ? n : 1);
      }
      if (nextTextId !== undefined) {
        const n = safeNumber(nextTextId);
        const cur = safeNumber(entry.currentState.nextTextId);
        entry.currentState.nextTextId = Math.max(Number.isFinite(cur) && cur > 0 ? cur : 1, Number.isFinite(n) && n > 0 ? n : 1);
      }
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
        const nameValue = safeGet(item, 'name') || safeGet(item, 'slotName');
        const nodeLocalIndex = safeGet(item, 'nodeLocalIndex');
        const localNodeIndex = safeGet(item, 'localNodeIndex');
        if (nameValue) key = `name:${safeLabel(nameValue)}`;
        else if (nodeLocalIndex !== undefined || localNodeIndex !== undefined) {
          const li = nodeLocalIndex ?? localNodeIndex;
          const styleOrValue = safeGet(item, 'style') || safeGet(item, 'value');
          const propsSource = isPlainObject(styleOrValue) ? styleOrValue : null;
          let props = '';
          if (propsSource) {
            try { props = Object.keys(propsSource).sort().join(','); } catch { props = ''; }
          } else if (safeGet(item, 'text') !== undefined) props = '#text';
          key = `local:${safeLabel(li)}:${props}`;
        }
      }
      if (key !== null && indexByKey.has(key) && isPlainObject(item)) {
        const prevIdx = indexByKey.get(key);
        merged[prevIdx] = { ...safeSpread(merged[prevIdx]), ...safeSpread(item) };
        const prevStyle = safeGet(merged[prevIdx], 'style');
        const itemStyle = safeGet(item, 'style');
        if (isPlainObject(prevStyle) && isPlainObject(itemStyle)) {
          merged[prevIdx].style = { ...safeSpread(prevStyle), ...safeSpread(itemStyle) };
        }
      } else {
        if (key !== null) indexByKey.set(key, merged.length);
        merged.push(item);
      }
    };
    if (Array.isArray(existing)) {
      for (const item of existing) pushItem(item, false);
    } else if (isPlainObject(existing)) {
      let entries = [];
      try { entries = Object.entries(existing); } catch { entries = []; }
      for (const [k, v] of entries) pushItem({ name: k, value: v, hasExplicitValue: true }, false);
    }
    if (Array.isArray(incoming) || typeof incoming === 'string' || isPlainObject(incoming)) {
      if (isPlainObject(incoming) && !(safeGet(incoming, 'name') || safeGet(incoming, 'slotName') || safeGet(incoming, 'nodeLocalIndex') !== undefined)) {
        let entries = [];
        try { entries = Object.entries(incoming); } catch { entries = []; }
        for (const [k, v] of entries) pushItem({ name: k, value: v, hasExplicitValue: true }, true);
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
    const nodeCountRaw = safeGet(safeGet(entry.templateContext, 'plan'), 'nodeCount');
    const nodeCount = Number.isInteger(nodeCountRaw) && nodeCountRaw >= 0 ? nodeCountRaw : 0;
    const ids = resolveNodeIds(entry, nodeCount);
    entry.nodeIds = ids;
    entry.localToKernel = new Map(ids.map((kid, idx) => [idx, kid]));
    entry.kernelToLocal = new Map(ids.map((kid, idx) => [kid, idx]));
    entry.nodeIdMapping = entry.localToKernel;
    entry.nodeBaseId = ids.length > 0 ? ids[0] : null;

    const soa = createSoaForMapping(ids);
    entry.soa = soa;
    entry.geometryTable.nodeIds = ids.slice();
    entry.geometryTable.localIndicesByKernelId = new Map(ids.map((kid, idx) => [kid, idx]));
    entry.geometryTable._kernelRootX = undefined;
    entry.geometryTable._kernelRootY = undefined;

    const { payload, init } = buildFullPayload(entry, viewport, ids);
    const rawResponse = lk2Session.sendFull(payload);
    const response = assertKernelResponse(rawResponse, 'sendFull');
    const status = safeGet(response, 'status');
    const needsFull = Boolean(safeGet(response, 'needsFull') === true || safeGet(response, 'needFull') === true);
    if (status !== 0 || needsFull) {
      const err = new Error(`bridge: sendFull returned status=${safeLabel(status)}${needsFull ? ' needsFull=true' : ''} on treeKey ${safeLabel(entry.treeKey)}`);
      err.status = status;
      err.code = status === 2 ? 'PROTOCOL_ERROR' : 'RESYNC';
      err.response = response;
      throw err;
    }
    if (ids.length > 0) keyHighWater.set(entry.treeKey, ids[ids.length - 1]);
    entry.lastViewport = viewport;
    syncFromSoa(entry, soa, 'full');
    commitBaseline(entry, init);
    return response;
  }

  function ensureSessionOwnsKey(entry) {
    const sessionSlots = getSessionSlots();
    const treeKey = safeGet(entry, 'treeKey');
    if (!sessionSlots) {
      const selectFn = safeGet(lk2Session, 'selectTreeKey');
      if (typeof selectFn === 'function' && treeKey) {
        try { selectFn.call(lk2Session, treeKey); } catch {}
      }
      return;
    }
    const slot = sessionSlots.get(treeKey);
    if (!slot) {
      const err = new Error(`bridge: treeKey ${safeLabel(treeKey)} not in Lk2Session bounded pool`);
      err.code = 'TREE_KEY_NOT_IN_POOL';
      err.key = treeKey;
      throw err;
    }
    if (!safeGet(slot, 'inUse')) {
      lk2Session.acquireTreeKey(treeKey);
      try { entry.sessionOwnedSlot = true; } catch {}
    } else {
      const selectFn = safeGet(lk2Session, 'selectTreeKey');
      if (typeof selectFn === 'function') selectFn.call(lk2Session, treeKey);
    }
  }

  function resolveNodeIds(entry, count) {
    const safeCount = Number.isInteger(count) && count >= 0 ? count : 0;
    const sessionSlots = getSessionSlots();
    const treeKey = safeGet(entry, 'treeKey');
    const slot = sessionSlots ? sessionSlots.get(treeKey) : null;
    const sessHwRaw = safeNumber(safeGet(slot, 'highWater'));
    const sessHw = Number.isInteger(sessHwRaw) && sessHwRaw > 0 ? sessHwRaw : 0;
    const localHwRaw = safeNumber(keyHighWater.get(treeKey));
    const localHw = Number.isInteger(localHwRaw) && localHwRaw > 0 ? localHwRaw : 0;
    const hw = Math.max(localHw, sessHw);
    if (safeGet(entry, 'freshKey')) {
      try { entry.freshKey = false; } catch {}
      if (hw === 0) return Array.from({ length: safeCount }, (_, i) => i + 1);
    }
    if (hw === 0) return Array.from({ length: safeCount }, (_, i) => i + 1);
    return Array.from({ length: safeCount }, (_, i) => hw + 1 + i);
  }

  function cloneCurrentStateSnapshot(cs) {
    if (!cs) return null;
    const bundles = safeGet(cs, 'nodeTextBundles');
    const styleIds = safeGet(cs, 'styleIdsByNode');
    const textRefs = safeGet(cs, 'textRefsByNode');
    return {
      nodeStyles: cloneStylesArray(safeGet(cs, 'nodeStyles')),
      nodeTextBundles: Array.isArray(bundles) ? bundles.slice() : [],
      slotValues: safeSpread(safeGet(cs, 'slotValues')),
      styleIdsByNode: Array.isArray(styleIds) ? styleIds.slice() : undefined,
      textRefsByNode: Array.isArray(textRefs) ? textRefs.slice() : undefined,
      nextStyleId: safeGet(cs, 'nextStyleId'),
      nextTextId: safeGet(cs, 'nextTextId'),
    };
  }

  function runLocalFull(entry, cause, isFallback, viewport) {
    const maxAttempts = isFallback ? 1 + maxFullRetries : 2;
    let lastError = null;
    const preFullCurrentSnapshot = cloneCurrentStateSnapshot(entry.currentState);
    const preFullSlotValues = safeSpread(entry.slotValues);
    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      if (!safeGet(entry, 'treeKey')) allocateTreeKeyFor(entry, attempt === 0 ? safeGet(entry, 'preferredTreeKey') : undefined);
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
        const errCode = safeGet(err, 'code');
        if (isSessTreeKeyConflict(err) || (isFallback && attempt + 1 < maxAttempts && (errCode === 'NODE_ID_HIGH_WATER' || errCode === 'TREE_KEY_OVERLAP'))) {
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
      const restoreSource = safeGet(entry, 'committedState') || preFullCurrentSnapshot;
      if (restoreSource) entry.currentState = cloneCurrentStateSnapshot(restoreSource);
      entry.slotValues = safeSpread((restoreSource && safeGet(restoreSource, 'slotValues')) || preFullSlotValues);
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
    const lastErrorStatus = safeNumber(safeGet(lastError, 'status'));
    const lastErrorCode = safeGet(lastError, 'code');
    const failureStatus = Number.isFinite(lastErrorStatus) && lastErrorStatus !== 0 ? lastErrorStatus : (lastErrorCode === 'PROTOCOL_ERROR' ? 2 : 1);
    const lastErrorMessage = safeGet(lastError, 'message');
    return {
      ok: false,
      status: failureStatus,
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
      code: typeof lastErrorCode === 'string' && lastErrorCode.length > 0 ? lastErrorCode : undefined,
      message: typeof lastErrorMessage === 'string' && lastErrorMessage ? lastErrorMessage : safeLabel(lastError),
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
      return { response: checked, status: safeGet(checked, 'status'), needsFull: Boolean(safeGet(checked, 'needsFull') === true || safeGet(checked, 'needFull') === true || safeGet(checked, 'needs_full') === true), error: null };
    }
    if (!error) {
      try {
        assertKernelResponse(response, 'sendDelta');
      } catch (shapeErr) {
        return { response: null, status: 2, needsFull: true, error: shapeErr };
      }
    }

    const errorName = safeGet(error, 'name');
    const errorCode = safeGet(error, 'code');
    if (error && (errorName === 'Lk2EncodeError' || ENCODE_CODES.has(errorCode))) {
      metrics.encodeErrors += 1;
      if (safeGet(opts, 'throwOnEncodeError') === true) throw error;
      return { response: null, status: 0, needsFull: true, error, encodeError: true };
    }

    let status;
    if (error) {
      const errorStatus = safeGet(error, 'status');
      status = errorStatus !== undefined && Number.isFinite(safeNumber(errorStatus)) ? safeNumber(errorStatus) : (errorCode === 'PROTOCOL_ERROR' ? 2 : 1);
    } else {
      const responseStatus = safeGet(response, 'status');
      status = responseStatus !== undefined ? responseStatus : 0;
    }
    const needsFull = Boolean(
      error
      || (response && (safeGet(response, 'needsFull') === true || safeGet(response, 'needFull') === true || safeGet(response, 'needs_full') === true))
      || (status !== 0 && response && safeGet(response, 'healed') !== true),
    );
    const recoverableError = Boolean(error && (safeGet(error, 'layoutRecoverable') === true || RECOVERABLE_CODES.has(errorCode) || errorCode === undefined || status === 1 || status === 2));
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
    scheduler: safeGet(opts, 'scheduler') || null,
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
      const safeMountOptions = isPlainObject(mountOptions) ? mountOptions : {};
      if (isPlainObject(instanceIdOrSpec)) {
        spec = safeSpread(instanceIdOrSpec);
        if (templateRef !== undefined) {
          if (isPlainObject(templateRef)) spec.template = templateRef;
          else spec.templateId = templateRef;
        }
        if (isPlainObject(mountOptions)) spec = { ...spec, ...safeSpread(mountOptions) };
      } else {
        spec = { ...safeSpread(safeMountOptions), instanceId: instanceIdOrSpec };
        if (isPlainObject(templateRef)) {
          const templateHint = safeGet(templateRef, 'tag') || safeGet(templateRef, 'tagName') || safeGet(templateRef, 'nodes') || safeGet(templateRef, 'skeleton');
          if (!templateHint) {
            spec = { ...safeSpread(templateRef), ...spec };
          } else {
            spec.template = templateRef;
          }
        } else if (templateRef !== undefined) {
          spec.templateId = templateRef;
        }
      }

      const instanceId = safeGet(spec, 'instanceId') !== undefined ? safeGet(spec, 'instanceId') : safeGet(spec, 'id');
      if (instanceId === undefined || instanceId === null || instanceId === '') throw new TypeError('bridge.mount: instanceId is required');
      if (instances.has(instanceId)) {
        if (safeGet(spec, 'remount') === true || safeGet(spec, 'allowReplace') === true) bridge.detach(instanceId);
        else {
          const existing = instances.get(instanceId);
          return { ...cloneSummaryNodeIds(safeGet(existing, 'lastMountSummary') || { ok: true, status: 0, kind: 'full' }), reused: true, instanceId };
        }
      }

      const templateInput = safeGet(spec, 'template') || safeGet(spec, 'templateDescriptor') || safeGet(spec, 'skeleton') || safeGet(spec, 'templateId') || 'anonymous';
      const templateContext = getTemplateContext(templateInput);
      const nodeCountRaw = safeGet(safeGet(templateContext, 'plan'), 'nodeCount');
      const nodeCount = Number.isInteger(nodeCountRaw) && nodeCountRaw >= 0 ? nodeCountRaw : 0;
      if (nodeCount === 0) throw new Error(`bridge.mount: template for '${safeLabel(instanceId)}' has zero layout nodes`);

      metrics.mountCalls += 1;
      const originObj = isObject(safeGet(spec, 'origin')) ? safe_get_origin(spec) : {};
      function safe_get_origin(s) {
        const o = safeGet(s, 'origin');
        return o && typeof o === 'object' ? o : {};
      }
      const originXRaw = safeGet(spec, 'originX') !== undefined ? safeGet(spec, 'originX') : (safeGet(originObj, 'x') ?? 0);
      const originYRaw = safeGet(spec, 'originY') !== undefined ? safeGet(spec, 'originY') : (safeGet(originObj, 'y') ?? 0);
      const originX = safeNumber(originXRaw);
      const originY = safeNumber(originYRaw);
      const vp = normalizeViewport(safeGet(spec, 'viewport') || safeGet(opts, 'viewport') || defaultViewport, defaultViewport);

      const specHandle = safeGet(spec, 'handle');
      const specInstance = safeGet(spec, 'instance');
      const handle = specHandle || (specInstance && safeGet(specInstance, 'store') ? specInstance : null);
      const slotValuesInput = safeGet(spec, 'slotValues') || safeGet(spec, 'initialSlotValues');
      const entry = {
        instanceId,
        templateId: safeGet(spec, 'templateId') !== undefined ? safeGet(spec, 'templateId') : (safeGet(safeGet(templateContext, 'plan'), 'templateId') ?? safeGet(safeGet(templateContext, 'templateRef'), 'templateId')),
        template: safeGet(spec, 'template') || safeGet(spec, 'templateDescriptor') || safeGet(templateContext, 'templateRef'),
        templateContext,
        handle: handle || null,
        instance: specInstance || null,
        slotValues: slotValuesInput ? safeSpread(slotValuesInput) : null,
        computed: safeGet(spec, 'computed') || null,
        fields: safeGet(spec, 'fields') || null,
        rootPx: normalizeRootPx(safeGet(spec, 'rootPx'), defaultRootPx),
        preferredTreeKey: typeof safeGet(spec, 'treeKey') === 'string' && safeGet(spec, 'treeKey').length > 0 ? safeGet(spec, 'treeKey') : undefined,
        treeKey: null,
        sessionOwnedSlot: false,
        freshKey: true,
        nodeBaseId: null,
        nodeIds: [],
        localToKernel: new Map(),
        kernelToLocal: new Map(),
        originX: Number.isFinite(originX) ? Math.fround(originX) : 0,
        originY: Number.isFinite(originY) ? Math.fround(originY) : 0,
        scrollX: safeFiniteNumber(safeGet(spec, 'scrollX') ?? safeGet(originObj, 'scrollX') ?? 0, 0),
        scrollY: safeFiniteNumber(safeGet(spec, 'scrollY') ?? safeGet(originObj, 'scrollY') ?? 0, 0),
        transforms: safeGet(spec, 'transforms') || null,
        soa: null,
        viewport: vp,
        cbW: safeGet(spec, 'cbW') !== undefined ? safeFiniteNumber(safeGet(spec, 'cbW'), vp.width) : vp.width,
        cbH: safeGet(spec, 'cbH') !== undefined ? safeFiniteNumber(safeGet(spec, 'cbH'), vp.height) : vp.height,
        fullExtras: safeGet(spec, 'fullExtras') || null,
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

      const summary = runLocalFull(entry, safeGet(spec, 'reason') || 'mount-initial-full', false, entry.viewport);
      entry.lastMountSummary = cloneSummaryNodeIds(summary);
      if (!summary.ok && strictErrors) {
        bridge.detach(instanceId);
        const err = safeGet(summary, 'error') || new Error(`bridge.mount: initial Full failed for ${safeLabel(instanceId)}`);
        try { err.summary = summary; } catch {}
        throw err;
      }

      if (bridge.scheduler && safeGet(spec, 'registerInScheduler') !== false) {
        ensureRegisteredInScheduler(entry, spec, bridge.scheduler, summary.ok);
      } else if (bridge.scheduler && safeGet(bridge.scheduler, 'records') && safeGet(bridge.scheduler, 'records').has(instanceId)) {
        entry.schedulerRecord = safeGet(bridge.scheduler, 'records').get(instanceId);
        if (!summary.ok && entry.schedulerRecord) {
          try { entry.schedulerRecord.hasLayoutBaseline = false; } catch {}
          try { entry.schedulerRecord.g0Valid = false; } catch {}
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
      const safeOptions = isPlainObject(options2) ? options2 : {};
      const store = isObject(instanceOrHandle) ? safeGet(instanceOrHandle, 'store') : undefined;
      const slotId = isObject(instanceOrHandle) ? safeGet(instanceOrHandle, 'slotId') : undefined;
      if (store && Number.isInteger(slotId)) {
        const id = safeGet(safeOptions, 'instanceId') !== undefined ? safeGet(safeOptions, 'instanceId') : slotId;
        return bridge.mount(id, templateRef, { ...safeSpread(safeOptions), handle: instanceOrHandle, instance: instanceOrHandle });
      }
      return bridge.mount(instanceOrHandle, templateRef, safeOptions);
    },

    buildDeltaOps(instanceId, changedSlots = null, options2 = {}) {
      const entry = requireInstance(instanceId);
      const current = snapshotCurrentForDelta(entry);
      if (!current) return { needsFull: true, ops: [], reason: 'no-baseline' };
      const safeOptions = isPlainObject(options2) ? options2 : {};
      const diff = entry.templateContext.diffForChanges(current, changedSlots, {
        instance: safeGet(entry, 'handle') || safeGet(entry, 'instance') || entry,
        rootPx: safeGet(entry, 'rootPx'),
        metricsRev: getMetricsRev(),
        ...safeSpread(safeOptions),
      });
      const unknownSlots = safeGet(diff, 'unknownSlots');
      if (diff && Array.isArray(unknownSlots) && unknownSlots.length > 0) {
        const err = new Error(`bridge.buildDeltaOps: unknown slot(s) for instance ${safeLabel(safeGet(entry, 'instanceId'))}: ${unknownSlots.map((s) => safeLabel(s)).join(', ')}`);
        err.code = 'UNKNOWN_SLOT';
        err.unknownSlots = unknownSlots.slice();
        throw err;
      }
      return diff;
    },

    applyDelta(instanceId, changedSlots = null, options2 = {}) {
      const entry = requireInstance(instanceId);
      const safeOptions = isPlainObject(options2) ? options2 : {};
      metrics.deltaRequests += 1;
      const schedulerViewport = bridge.scheduler ? safeGet(bridge.scheduler, 'viewport') : undefined;
      const viewport = normalizeViewport(safeGet(safeOptions, 'viewport') || schedulerViewport || safeGet(entry, 'viewport'), safeGet(entry, 'viewport'));
      const commitEnabled = safeGet(safeOptions, 'commitSlotValues') !== false;
      const commitSlotValues = commitEnabled ? changedSlots : null;
      const reason = typeof safeGet(safeOptions, 'reason') === 'string' && safeGet(safeOptions, 'reason') ? safeGet(safeOptions, 'reason') : 'bridge-delta';

      if (changedSlots === null && Array.isArray(safeGet(safeOptions, 'ops'))) {
        return bridge.sendRawDelta(instanceId, safeGet(safeOptions, 'ops'), { ...safeSpread(safeOptions), viewport });
      }

      const diff = bridge.buildDeltaOps(instanceId, changedSlots, safeOptions);
      if (!diff || typeof diff !== 'object') {
        metrics.fullFallbacks += 1;
        if (commitEnabled) commitSlotValuesFromChanges(entry, changedSlots);
        const res = runLocalFull(entry, 'bridge-needs-full', true, viewport);
        try { res.triggeredBy = 'bridge-needs-full'; } catch {}
        notifyFallback(entry, res, 'bridge-needs-full');
        return res;
      }
      if (safeGet(diff, 'needsFull')) {
        metrics.fullFallbacks += 1;
        if (safeGet(diff, 'next')) applyDiffNextToCurrentState(entry, safeGet(diff, 'next'), commitSlotValues);
        else commitSlotValuesFromChanges(entry, changedSlots);
        const diffReason = typeof safeGet(diff, 'reason') === 'string' && safeGet(diff, 'reason') ? safeGet(diff, 'reason') : 'bridge-needs-full';
        const res = runLocalFull(entry, diffReason, true, viewport);
        try { res.triggeredBy = diffReason; } catch {}
        notifyFallback(entry, res, diffReason);
        return res;
      }

      const diffOps = safeGet(diff, 'ops');
      if (!diffOps || !Array.isArray(diffOps) || diffOps.length === 0) {
        applyDiffNextToCurrentState(entry, safeGet(diff, 'next'), commitSlotValues);
        return {
          ok: true, status: 0, kind: 'noop', delta: false, skippedKernel: true, ops: [],
          kernelSteps: 0, instanceId: entry.instanceId, treeKey: entry.treeKey,
          rects: new Float32Array(entry.geometryTable.relativeRects),
          relativeRects: new Float32Array(entry.geometryTable.relativeRects),
          screenRects: new Float32Array(entry.geometryTable.screenRects),
        };
      }

      const rawResult = bridge.sendRawDelta(instanceId, diffOps, {
        viewport,
        reason,
        _fromApplyDelta: true,
        _suppressFallback: true,
      });

      if (safeGet(rawResult, 'ok') && !safeGet(rawResult, 'fallback')) {
        applyDiffNextToCurrentState(entry, safeGet(diff, 'next'), commitSlotValues);
        entry.committedState = cloneCurrentStateSnapshot(entry.currentState);
        return rawResult;
      }

      if (safeGet(diff, 'next')) applyDiffNextToCurrentState(entry, safeGet(diff, 'next'), commitSlotValues);
      metrics.fullFallbacks += 1;
      entry.fullFallbackCount = (entry.fullFallbackCount || 0) + 1;
      const rawCode = safeGet(rawResult, 'code');
      const rawStatus = safeGet(rawResult, 'status');
      const cause = `delta-${reason}-failed:${typeof rawCode === 'string' && rawCode ? rawCode : (rawStatus !== undefined && rawStatus !== null ? safeLabel(rawStatus) : 'error')}`;
      const fullRes = runLocalFull(entry, cause, true, viewport);
      try { fullRes.triggeredBy = reason; } catch {}
      try { fullRes.failedDeltaOps = diffOps; } catch {}
      try { fullRes.failedDeltaError = safeGet(rawResult, 'error') || (safeGet(rawResult, 'failedDeltaError') || null); } catch {}
      try { fullRes.failedDeltaResponse = safeGet(rawResult, 'response') || safeGet(rawResult, 'failedDeltaResponse') || null; } catch {}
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
        return safeGet(bridge.sendRawDelta(maybePayload, payload), 'response') || { status: 0 };
      }
      if (isObject(payload) && safeGet(payload, 'instanceId') !== undefined && Array.isArray(safeGet(payload, 'ops')) && !safeGet(payload, 'treeKey')) {
        const res = bridge.applyDelta(safeGet(payload, 'instanceId'), null, { ops: safeGet(payload, 'ops') });
        return safeGet(res, 'response') || { status: safeGet(res, 'status') };
      }
      return lk2Session.sendDelta(payload);
    },

    sendRawDelta(instanceId, ops, options2 = {}) {
      const entry = requireInstance(instanceId);
      const safeOptions = isPlainObject(options2) ? options2 : {};
      if (!Array.isArray(ops)) throw new TypeError('bridge.sendRawDelta: ops must be an array');
      const viewport = normalizeViewport(safeGet(safeOptions, 'viewport') || safeGet(entry, 'viewport'), safeGet(entry, 'viewport'));
      const reason = typeof safeGet(safeOptions, 'reason') === 'string' && safeGet(safeOptions, 'reason') ? safeGet(safeOptions, 'reason') : 'bridge-delta';
      const sent = sendDeltaToSession(entry, ops, viewport, safeGet(safeOptions, 'allowEncodeThrow') === true);

      if (safeGet(safeOptions, '_suppressFallback')) {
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
        const errCode = safeGet(sent.error, 'code');
        const fullAfterEncode = runLocalFull(entry, `encode-error:${typeof errCode === 'string' && errCode ? errCode : 'Lk2EncodeError'}`, true, viewport);
        try { fullAfterEncode.encodeError = sent.error; } catch {}
        try { fullAfterEncode.failedDeltaOps = ops; } catch {}
        try { fullAfterEncode.triggeredBy = reason; } catch {}
        return fullAfterEncode;
      }

      if (sent.needsFull || sent.status !== 0 || sent.error) {
        metrics.fullFallbacks += 1;
        entry.fullFallbackCount = (entry.fullFallbackCount || 0) + 1;
        entry.lastDeltaError = sent.error || { status: sent.status };
        entry.lastDeltaResponse = sent.response || null;
        const errCode = safeGet(sent.error, 'code');
        const opsReason = typeof safeGet(safeOptions, 'reason') === 'string' && safeGet(safeOptions, 'reason') ? safeGet(safeOptions, 'reason') : 'ops';
        const cause = `delta-${opsReason}-failed:${typeof errCode === 'string' && errCode ? errCode : safeLabel(sent.status)}`;
        const fullResult = runLocalFull(entry, cause, true, viewport);
        try { fullResult.triggeredBy = reason; } catch {}
        try { fullResult.failedDeltaOps = ops; } catch {}
        try { fullResult.failedDeltaError = sent.error || null; } catch {}
        try { fullResult.failedDeltaResponse = sent.response || null; } catch {}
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
      const instanceId = safeGet(record, 'instanceId');
      const entry = instances.get(instanceId);
      if (!entry) {
        const infoOps = safeGet(info, 'ops');
        return Array.isArray(infoOps) ? infoOps : [];
      }
      try { entry.schedulerRecord = record; } catch {}
      const dirtyMeta = dirtyMetadata.get(instanceId);
      dirtyMetadata.delete(instanceId);
      const infoOpsRaw = safeGet(info, 'ops');
      const consumedOps = Array.isArray(infoOpsRaw) ? infoOpsRaw : [];

      if (dirtyMeta && safeGet(dirtyMeta, 'changedSlots') !== undefined) {
        const diff = bridge.buildDeltaOps(instanceId, safeGet(dirtyMeta, 'changedSlots'), { instance: safeGet(entry, 'handle') || safeGet(entry, 'instance') || entry });
        const commitSv = safeGet(dirtyMeta, 'commitSlotValues') !== false;
        if (!diff || typeof diff !== 'object') return { needsFull: true };
        if (safeGet(diff, 'needsFull')) {
          if (safeGet(diff, 'next')) applyDiffNextToCurrentState(entry, safeGet(diff, 'next'), commitSv ? safeGet(dirtyMeta, 'changedSlots') : null);
          else commitSlotValuesFromChanges(entry, safeGet(dirtyMeta, 'changedSlots'));
          return { needsFull: true };
        }
        const diffOps = safeGet(diff, 'ops');
        if (!diffOps || !Array.isArray(diffOps) || diffOps.length === 0) {
          applyDiffNextToCurrentState(entry, safeGet(diff, 'next'), commitSv ? safeGet(dirtyMeta, 'changedSlots') : null);
          return null;
        }
        try {
          record._bridgePendingDirtyMeta = { pendingNext: safeGet(diff, 'next'), pendingSlotChanges: commitSv ? safeGet(dirtyMeta, 'changedSlots') : null, changedSlots: safeGet(dirtyMeta, 'changedSlots') };
        } catch {}
        return diffOps;
      }

      if (consumedOps.length > 0) return consumedOps;

      const handle = safeGet(entry, 'handle');
      const handleStore = handle ? safeGet(handle, 'store') : undefined;
      if (handle && handleStore) {
        const slotDefsRaw = safeGet(safeGet(entry, 'templateContext'), 'slotDefs');
        const slotDefs = Array.isArray(slotDefsRaw) ? slotDefsRaw : [];
        const layoutSlots = slotDefs
          .filter((s) => {
            const type = safeGet(s, 'type');
            return (type === 'style' || type === 'field' || type === 'text')
              && (safeGet(s, 'prop') || safeGet(s, 'fieldName') || safeGet(s, 'byteOffset') !== undefined || safeGet(s, 'fieldByteOffset') !== undefined || isLayoutStyleProp(safeGet(s, 'name')));
          })
          .map((s) => ({ name: safeGet(s, 'name'), hasExplicitValue: false }));
        if (layoutSlots.length > 0) {
          const diff = bridge.buildDeltaOps(instanceId, layoutSlots, { instance: handle });
          if (!diff || typeof diff !== 'object') return { needsFull: true };
          if (safeGet(diff, 'needsFull')) {
            if (safeGet(diff, 'next')) applyDiffNextToCurrentState(entry, safeGet(diff, 'next'), null);
            return { needsFull: true };
          }
          const diffOps = safeGet(diff, 'ops');
          if (Array.isArray(diffOps) && diffOps.length > 0) {
            try { record._bridgePendingHandleNext = safeGet(diff, 'next') || null; } catch {}
            const clearDirty = safeGet(handleStore, 'clearDirty');
            if (typeof clearDirty === 'function') clearDirty.call(handleStore, handle);
            return diffOps;
          }
          applyDiffNextToCurrentState(entry, safeGet(diff, 'next'), null);
          const clearDirty2 = safeGet(handleStore, 'clearDirty');
          if (typeof clearDirty2 === 'function') clearDirty2.call(handleStore, handle);
          return null;
        }
      }

      if (consumedOps.length === 0 && safeGet(info, 'invalidation')) {
        const firstNodeId = Array.isArray(safeGet(entry, 'nodeIds')) ? safeGet(entry, 'nodeIds')[0] : undefined;
        return [{ op: 'Invalidate', kind: 0, nodeId: firstNodeId }];
      }
      return [];
    },

    schedulerBuildFullFn(record) {
      const instanceId = safeGet(record, 'instanceId');
      const entry = instances.get(instanceId);
      if (!entry) {
        const descriptor = safeGet(record, 'treeDescriptor');
        return descriptor && typeof descriptor === 'object' ? descriptor : {};
      }
      return {};
    },

    createScheduler(deps = {}) {
      const safeDeps = isPlainObject(deps) ? deps : {};
      const s = createLayoutScheduler({
        ...safeSpread(safeDeps),
        session: safeGet(safeDeps, 'session') || bridge,
        sessionAdapter: safeGet(safeDeps, 'sessionAdapter') || makeBridgeSessionAdapter(),
        geometryStore: safeGet(safeDeps, 'geometryStore') || bridge.geometryStore,
        buildDeltaFn: safeGet(safeDeps, 'buildDeltaFn') || ((rec, info) => bridge.schedulerBuildDeltaFn(rec, info)),
        buildFullFn: safeGet(safeDeps, 'buildFullFn') || ((rec, info) => bridge.schedulerBuildFullFn(rec, info)),
      });
      bridge.scheduler = s;
      return s;
    },

    registerInScheduler(instanceId, schedulerOrOptions = {}, maybeOptions = {}) {
      let scheduler = bridge.scheduler;
      let opts2 = isPlainObject(maybeOptions) ? safeSpread(maybeOptions) : {};
      const registerFn = schedulerOrOptions ? safeGet(schedulerOrOptions, 'registerInstance') : undefined;
      if (typeof registerFn === 'function') {
        scheduler = schedulerOrOptions;
      } else if (isPlainObject(schedulerOrOptions)) {
        opts2 = safeSpread(schedulerOrOptions);
      }
      if (!scheduler) {
        scheduler = bridge.createScheduler(safeGet(opts, 'schedulerDeps') || {});
      }
      bridge.scheduler = scheduler;

      if (!safeGet(opts2, 'keepExternalSessionAdapter') && safeGet(scheduler, 'sessionAdapter') !== undefined) {
        const existingAdapter = safeGet(scheduler, 'sessionAdapter');
        if (!existingAdapter || safeGet(existingAdapter, '__isLk2LayoutBridgeAdapter') !== true) {
          const wrapped = safeGet(opts2, 'wrapExistingSessionAdapter') !== false
            ? makeBridgeSessionAdapter(existingAdapter)
            : makeBridgeSessionAdapter();
          try { scheduler.sessionAdapter = wrapped; } catch {}
          try { scheduler.session = safeGet(wrapped, 'session') || bridge; } catch {}
          try { scheduler.sessionMode = safeGet(wrapped, 'mode'); } catch {}
        }
      }
      const entry = requireInstance(instanceId);
      return ensureRegisteredInScheduler(entry, opts2, scheduler);
    },

    markStyleChange(instanceId, change = {}) {
      const entry = requireInstance(instanceId);
      const key = safeGet(entry, 'instanceId');
      const safeChange = isPlainObject(change) ? change : {};
      const kind = safeGet(safeChange, 'kind') || 'layout';
      if (kind !== 'layout' && kind !== 'field' && kind !== 'geom' && kind !== 'offset') {
        throw new TypeError(`bridge.markStyleChange: unsupported kind ${safeLabel(kind)}`);
      }
      const incomingSlots = safeGet(safeChange, 'changedSlots') || safeGet(safeChange, 'slots') || safeGet(safeChange, 'fields');
      if (kind === 'layout' && incomingSlots !== undefined && incomingSlots !== null) {
        const prev = dirtyMetadata.get(key);
        const prevList = prev && safeGet(prev, 'changedSlots') !== undefined ? safeGet(prev, 'changedSlots') : null;
        dirtyMetadata.set(key, {
          changedSlots: prevList !== null ? mergeChangedSlotsList(prevList, incomingSlots) : incomingSlots,
          commitSlotValues: safeGet(safeChange, 'commitSlotValues'),
        });
      }
      const scheduler = bridge.scheduler;
      const schedulerRecords = scheduler ? safeGet(scheduler, 'records') : undefined;
      if (scheduler && schedulerRecords && typeof schedulerRecords.has === 'function' && schedulerRecords.has(key)) {
        return scheduler.markStyleChange(key, safeChange);
      }
      if (kind === 'field') return 'field';
      if (kind === 'geom') return 'geom';
      if (incomingSlots) return safeGet(bridge.applyDelta(key, incomingSlots), 'status') || 0;
      const ops = safeGet(safeChange, 'ops') || [];
      return safeGet(bridge.sendRawDelta(key, ops), 'status') || 0;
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
      const key = safeGet(entry, 'instanceId');
      const safeOptions = isPlainObject(options2) ? options2 : {};
      const nextXRaw = safeNumber(x);
      const nextYRaw = safeNumber(y);
      if (!Number.isFinite(nextXRaw) || !Number.isFinite(nextYRaw)) throw new TypeError('bridge.setOrigin: x, y must be finite');
      const nextX = Math.fround(nextXRaw === 0 ? 0 : nextXRaw);
      const nextY = Math.fround(nextYRaw === 0 ? 0 : nextYRaw);
      if (!Number.isFinite(nextX) || !Number.isFinite(nextY)) throw new TypeError('bridge.setOrigin: x, y must be finite');
      entry.originX = nextX;
      entry.originY = nextY;
      if (safeGet(safeOptions, 'scrollX') !== undefined) entry.scrollX = safeFiniteNumber(safeGet(safeOptions, 'scrollX'), safeGet(entry, 'scrollX'));
      if (safeGet(safeOptions, 'scrollY') !== undefined) entry.scrollY = safeFiniteNumber(safeGet(safeOptions, 'scrollY'), safeGet(entry, 'scrollY'));
      metrics.g0Translations += 1;
      const scheduler = bridge.scheduler;
      const schedulerRecords = scheduler ? safeGet(scheduler, 'records') : undefined;
      if (scheduler && schedulerRecords && typeof schedulerRecords.has === 'function' && schedulerRecords.has(key) && !safeGet(safeOptions, 'skipScheduler')) {
        scheduler.setOrigin(key, nextX, nextY);
        if (safeGet(safeOptions, 'flush') !== false) scheduler.flush('origin-change');
        if (safeGet(entry, 'schedulerRecord')) {
          try { entry.schedulerRecord.originX = nextX; } catch {}
          try { entry.schedulerRecord.originY = nextY; } catch {}
          try { entry.schedulerRecord.originDirty = false; } catch {}
        }
      }
      bridge.syncGeometryStore(entry);
      if (bridge.geometryStore && typeof safeGet(bridge.geometryStore, 'updateOrigin') === 'function') {
        bridge.geometryStore.updateOrigin(key, nextX, nextY, entry.scrollX, entry.scrollY);
      }
      if (safeGet(entry, 'schedulerRecord')) writeSchedulerAbsolute(entry);
      return bridge.getRect(key, 0);
    },

    setOrigin2(instanceId, x, y, scrollX, scrollY) {
      return bridge.setOrigin(instanceId, x, y, { scrollX, scrollY });
    },

    setScrollOffset(instanceId, scrollX, scrollY) {
      const entry = requireInstance(instanceId);
      const key = safeGet(entry, 'instanceId');
      const nextScrollX = safeNumber(scrollX);
      const nextScrollY = safeNumber(scrollY);
      entry.scrollX = Number.isFinite(nextScrollX) ? Math.fround(nextScrollX === 0 ? 0 : nextScrollX) : 0;
      entry.scrollY = Number.isFinite(nextScrollY) ? Math.fround(nextScrollY === 0 ? 0 : nextScrollY) : 0;
      bridge.syncGeometryStore(entry);
      if (bridge.geometryStore && typeof safeGet(bridge.geometryStore, 'updateOrigin') === 'function') {
        bridge.geometryStore.updateOrigin(key, entry.originX, entry.originY, entry.scrollX, entry.scrollY);
      }
      if (safeGet(entry, 'schedulerRecord')) writeSchedulerAbsolute(entry);
      return bridge.getRect(key, 0);
    },

    getRelativeRect(instanceId, localIndex = 0) {
      const entry = requireInstance(instanceId);
      bridge.syncGeometryStore(entry);
      const rel = safeGet(entry, 'geometryTable')?.relativeRects;
      const count = rel && typeof rel.length === 'number' ? rel.length >>> 2 : 0;
      assertLocalIndex(localIndex, count, 'getRelativeRect');
      const b = localIndex * 4;
      return makeRect(rel[b], rel[b + 1], rel[b + 2], rel[b + 3]);
    },

    getRect(instanceId, localIndex = 0) {
      const entry = requireInstance(instanceId);
      const key = safeGet(entry, 'instanceId');
      const rel = safeGet(entry, 'geometryTable')?.relativeRects;
      const count = rel && typeof rel.length === 'number' ? rel.length >>> 2 : 0;
      assertLocalIndex(localIndex, count, 'getRect');
      const scheduler = bridge.scheduler;
      const schedulerRecords = scheduler ? safeGet(scheduler, 'records') : undefined;
      if (scheduler && schedulerRecords && typeof schedulerRecords.has === 'function' && schedulerRecords.has(key)) {
        if (safeGet(entry, 'schedulerRecord') && (safeGet(entry, 'scrollX') !== 0 || safeGet(entry, 'scrollY') !== 0)) {
          bridge.syncGeometryStore(entry);
          writeSchedulerAbsolute(entry);
        }
        return scheduler.getRect(key, localIndex);
      }
      bridge.syncGeometryStore(entry);
      return bridge.geometryStore.getAbsoluteRect(key, localIndex);
    },

    getAbsoluteRect(instanceId, localIndex = 0) {
      return bridge.getRect(instanceId, localIndex);
    },

    clientRect(instanceId, localIndex) {
      return bridge.getRect(instanceId, localIndex === undefined ? 0 : localIndex);
    },

    getClientRects(instanceId) {
      const entry = requireInstance(instanceId);
      bridge.syncGeometryStore(entry);
      const rel = safeGet(entry, 'geometryTable')?.relativeRects;
      const count = rel && typeof rel.length === 'number' ? rel.length >>> 2 : 0;
      const out = [];
      for (let i = 0; i < count; i += 1) out.push(bridge.getRect(instanceId, i));
      return out;
    },

    getKernelNodeId(instanceId, localNodeIndex) {
      const entry = requireInstance(instanceId);
      const nodeIds = safeGet(entry, 'nodeIds');
      assertLocalIndex(localNodeIndex, Array.isArray(nodeIds) ? nodeIds.length : 0, 'getKernelNodeId');
      return safeGet(entry, 'localToKernel')?.get(localNodeIndex);
    },

    getLocalNodeIndex(instanceId, kernelNodeId) {
      const entry = requireInstance(instanceId);
      const kernelToLocal = safeGet(entry, 'kernelToLocal');
      return kernelToLocal && typeof kernelToLocal.get === 'function' ? kernelToLocal.get(kernelNodeId) : undefined;
    },

    getInstanceState(instanceId) {
      const key = unwrapInstanceKey(instanceId);
      return instances.get(key) || null;
    },

    hasInstance(instanceId) {
      const key = unwrapInstanceKey(instanceId);
      return instances.has(key);
    },

    detach(instanceId) {
      const key = unwrapInstanceKey(instanceId);
      const entry = instances.get(key);
      if (!entry) return false;
      const geometryTable = safeGet(entry, 'geometryTable');
      try { entry.detached = true; } catch {}
      const oldNodeIds = Array.isArray(safeGet(entry, 'nodeIds')) ? safeGet(entry, 'nodeIds').slice() : [];
      const oldLocalToKernel = safeGet(entry, 'localToKernel');
      const oldKernelToLocal = safeGet(entry, 'kernelToLocal');
      try { entry.nodeIds = []; } catch {}
      try { oldLocalToKernel?.clear?.(); } catch {}
      try { oldKernelToLocal?.clear?.(); } catch {}
      try { entry.baseline = null; } catch {}
      if (geometryTable) {
        try { geometryTable.nodeIds = []; } catch {}
        try { safeGet(geometryTable, 'localIndicesByKernelId')?.clear?.(); } catch {}
        try { safeGet(geometryTable, 'localRects')?.fill?.(0); } catch {}
        try { safeGet(geometryTable, 'relativeRects')?.fill?.(0); } catch {}
        try { safeGet(geometryTable, 'screenRects')?.fill?.(0); } catch {}
      }
      try { entry.soa = null; } catch {}
      releaseTreeKeyFor(entry, true);
      const scheduler = bridge.scheduler;
      const schedulerRecords = scheduler ? safeGet(scheduler, 'records') : undefined;
      if (scheduler && schedulerRecords && typeof schedulerRecords.has === 'function' && schedulerRecords.has(key)) {
        try { scheduler.unregisterInstance(key); } catch {}
      }
      if (bridge.geometryStore) {
        try { bridge.geometryStore.delete(key); } catch {}
      }
      instances.delete(key);
      dirtyMetadata.delete(key);
      metrics.detachCalls += 1;
      void oldNodeIds;
      return true;
    },

    detachAll() {
      for (const id of Array.from(instances.keys())) bridge.detach(id);
    },

    loadAir1Templates(buffer, options2) {
      const list = decodeAir1Templates(buffer, options2);
      if (!Array.isArray(list)) return [];
      for (const tpl of list) {
        const templateId = safeGet(tpl, 'templateId');
        if (templateId !== undefined && templateId !== null) air1TemplateCache.set(templateId, tpl);
      }
      return list;
    },

    getAir1Template(templateId) {
      return air1TemplateCache.get(templateId) || null;
    },

    buildPatchedLk2TemplateFrame(templateBytes, nodeBaseId, slots, frameId, viewport) {
      let bytes;
      if (templateBytes instanceof ArrayBuffer) {
        bytes = new Uint8Array(templateBytes.slice(0));
      } else if (ArrayBuffer.isView(templateBytes)) {
        bytes = new Uint8Array(templateBytes.buffer.slice(templateBytes.byteOffset, templateBytes.byteOffset + templateBytes.byteLength));
      } else if (templateBytes && typeof templateBytes === 'object') {
        const byteLength = safeGet(templateBytes, 'length');
        if (!Number.isInteger(byteLength) || byteLength < 0) {
          throw new TypeError('bridge.buildPatchedLk2TemplateFrame: templateBytes must be an ArrayBuffer, TypedArray, or byte array');
        }
        bytes = new Uint8Array(byteLength);
        for (let i = 0; i < byteLength; i += 1) {
          const value = safeGet(templateBytes, i);
          if (!Number.isInteger(value) || value < 0 || value > 255) {
            throw new TypeError(`bridge.buildPatchedLk2TemplateFrame: templateBytes[${i}] must be a byte in [0, 255], got ${safeLabel(value)}`);
          }
          bytes[i] = value;
        }
      } else {
        throw new TypeError('bridge.buildPatchedLk2TemplateFrame: templateBytes must be an ArrayBuffer, TypedArray, or byte array');
      }
      const safeViewport = viewport ? normalizeViewport(viewport, { width: 0, height: 0, dpr: 1 }) : null;
      if (frameId !== undefined && frameId !== null && safeViewport) {
        patchFrameAndViewport(bytes, frameId, safeViewport.width, safeViewport.height, safeViewport.dpr);
      }
      const slotLength = slots && typeof safeGet(slots, 'length') === 'number' ? safeGet(slots, 'length') : 0;
      if (slotLength > 0 || isPlainObject(slots)) patchNodeIds(bytes, nodeBaseId, slots);
      return bytes;
    },

    /**
     * Execute a prebaked LK2 template frame (SEC_LK2_TEMPLATES style: 5-byte varint node_id/parent_id slots)
     * by copying into a fresh Uint8Array, patching node_id / parent_id via patchNodeIds and
     * frame_id / viewport via patchFrameAndViewport, then submitting via Lk2Session.rawStep.
     */
    runPatchedLk2Frame(templateFrame, spec = {}) {
      const rawStepFn = safeGet(lk2Session, 'rawStep');
      if (typeof rawStepFn !== 'function') {
        throw new Error('bridge.runPatchedLk2Frame: lk2Session.rawStep is required to execute raw LK2 bytes');
      }
      const safeSpec = isPlainObject(spec) ? spec : {};
      const nodeBaseId = safeGet(safeSpec, 'nodeBaseId') !== undefined ? safeGet(safeSpec, 'nodeBaseId') : 1;
      const nodeBaseIdNumber = safeNumber(nodeBaseId);
      if (!Number.isInteger(nodeBaseIdNumber) || nodeBaseIdNumber < 1) {
        throw new RangeError(`bridge.runPatchedLk2Frame: nodeBaseId must be a positive integer, got ${safeLabel(nodeBaseId)}`);
      }
      const frameId = safeGet(safeSpec, 'frameId') !== undefined ? safeGet(safeSpec, 'frameId') : ((bridge._rawFrameSeq = (safeNumber(safeGet(bridge, '_rawFrameSeq')) || 1000) + 1));
      const vp = normalizeViewport(safeGet(safeSpec, 'viewport') || defaultViewport, defaultViewport);
      const frameBytes = safeGet(templateFrame, 'bytes') || templateFrame;
      const frameSlots = safeGet(templateFrame, 'slots') || safeGet(safeSpec, 'slots') || [];
      const bytes = bridge.buildPatchedLk2TemplateFrame(frameBytes, nodeBaseIdNumber, frameSlots, frameId, vp);
      const providedSoa = safeGet(safeSpec, 'soa');
      const targetSoa = providedSoa || createResultSoA({ capacity: Math.max(64, nodeBaseIdNumber + 64) });
      const result = rawStepFn.call(lk2Session, bytes, { soa: targetSoa });
      if (!result || typeof result !== 'object') {
        const err = new Error('bridge.runPatchedLk2Frame: lk2Session.rawStep returned an invalid result (expected an object with header and result)');
        err.name = 'Lk2SessionError';
        err.code = 'RESULT_DECODE_ERROR';
        err.status = 2;
        err.response = result;
        throw err;
      }
      const resultField = safeGet(result, 'result');
      const summary = resultField !== undefined ? resultField : safeGet(result, 'summary');
      const summaryStatus = safeGet(summary, 'status');
      if (!isPlainObject(summary) || typeof summaryStatus !== 'number' || !Number.isFinite(summaryStatus)) {
        const err = new Error('bridge.runPatchedLk2Frame: lk2Session.rawStep returned an invalid LK2 summary (expected a plain object with a finite numeric status)');
        err.name = 'Lk2SessionError';
        err.code = 'RESULT_DECODE_ERROR';
        err.status = 2;
        err.response = result;
        throw err;
      }
      return { bytes, header: safeGet(result, 'header'), summary, soa: targetSoa };
    },

    /**
     * Mount a component whose initial tree comes from a prebaked LK2 full/delta-insert template frame,
     * then attach a bridge instance on that tree_key for subsequent L2 deltas and local Full fallback.
     */
    mountPatchedTemplate(instanceId, templateFrame, spec = {}) {
      const safeSpec = isPlainObject(spec) ? spec : {};
      const tempInstanceId = unwrapInstanceKey(instanceId);
      if (tempInstanceId === undefined || tempInstanceId === null || tempInstanceId === '') {
        throw new TypeError('bridge.mountPatchedTemplate: instanceId is required');
      }
      const specTemplate = safeGet(safeSpec, 'template');
      const specNodes = safeGet(safeSpec, 'nodes');
      const baseTemplate = specTemplate || (specNodes ? { templateId: `${safeLabel(tempInstanceId)}:patched`, nodes: specNodes, slots: safeGet(safeSpec, 'slots') } : null);
      if (!baseTemplate) throw new TypeError('mountPatchedTemplate: spec.template or spec.nodes (skeleton for Full fallback) is required');
      const rawStepFn = safeGet(lk2Session, 'rawStep');
      if (typeof rawStepFn !== 'function') {
        throw new Error('bridge.mountPatchedTemplate: lk2Session.rawStep is required to execute raw LK2 bytes');
      }
      const mountRes = bridge.mount(tempInstanceId, baseTemplate, { ...safeSpread(safeSpec), treeKey: safeGet(safeSpec, 'treeKey') });
      if (!mountRes || !mountRes.ok) {
        // The initial Full never committed a kernel baseline; the patched raw frame would
        // run against a key with no live tree. Detach the half-mounted entry (releasing its
        // tree key) and report the mount failure instead of leaking a zombie instance.
        bridge.detach(tempInstanceId);
        return { ok: false, status: mountRes?.status ?? 1, mount: mountRes, instanceId: tempInstanceId };
      }
      const entry = requireInstance(tempInstanceId);
      const entryNodeIds = Array.isArray(safeGet(entry, 'nodeIds')) ? safeGet(entry, 'nodeIds') : [];
      const nodeBaseIdRaw = safeGet(safeSpec, 'nodeBaseId') !== undefined ? safeGet(safeSpec, 'nodeBaseId') : entryNodeIds[0];
      const nodeBaseId = safeNumber(nodeBaseIdRaw);
      if (!Number.isInteger(nodeBaseId) || nodeBaseId < 1) {
        bridge.detach(tempInstanceId);
        throw new RangeError(`bridge.mountPatchedTemplate: nodeBaseId must be a positive integer, got ${safeLabel(nodeBaseIdRaw)}`);
      }
      const frameId = (bridge._rawFrameSeq = (safeNumber(safeGet(bridge, '_rawFrameSeq')) || 2000) + 1);
      const vp = normalizeViewport(safeGet(safeSpec, 'viewport') || safeGet(entry, 'viewport'), safeGet(entry, 'viewport'));
      const targetSoa = createSoaForMapping(entryNodeIds);
      const frameBytes = safeGet(templateFrame, 'bytes') || templateFrame;
      const frameSlotsRaw = safeGet(templateFrame, 'slots');
      const frameSlots = (Array.isArray(frameSlotsRaw) || isPlainObject(frameSlotsRaw)) ? frameSlotsRaw : [];
      let bytes;
      try {
        bytes = bridge.buildPatchedLk2TemplateFrame(frameBytes, nodeBaseId, frameSlots, frameId, vp);
      } catch (err) {
        bridge.detach(tempInstanceId);
        throw err;
      }
      let raw;
      try {
        raw = rawStepFn.call(lk2Session, bytes, { soa: targetSoa });
      } catch (err) {
        bridge.detach(tempInstanceId);
        throw err;
      }
      const rawResultObj = safeGet(raw, 'result');
      const rawSummaryObj = safeGet(raw, 'summary');
      const rawStatusValue = safeGet(rawResultObj, 'status');
      const rawSummaryStatusValue = safeGet(rawSummaryObj, 'status');
      const rawStatus = typeof rawStatusValue === 'number' ? rawStatusValue : NaN;
      const rawSummaryStatus = typeof rawSummaryStatusValue === 'number' ? rawSummaryStatusValue : NaN;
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
      const rawResult = rawResultObj && typeof rawResultObj === 'object' ? rawResultObj : rawSummaryObj;
      entry.soa = targetSoa;
      const slotsArr = Array.isArray(frameSlots) ? frameSlots : [];
      const mappedIds = slotsArr.length > 0
        ? slotsArr.map((s, i) => {
          const localIndexRaw = safeGet(s, 'localIndex');
          const localIndex = localIndexRaw !== undefined ? safeNumber(localIndexRaw) : i;
          const safeLocalIndex = Number.isInteger(localIndex) && localIndex >= 0 ? localIndex : i;
          return nodeBaseId + safeLocalIndex;
        })
        : entryNodeIds.slice();
      entry.nodeIds = mappedIds;
      entry.localToKernel = new Map(mappedIds.map((kid, idx) => [idx, kid]));
      entry.kernelToLocal = new Map(mappedIds.map((kid, idx) => [kid, idx]));
      entry.geometryTable.nodeIds = mappedIds.slice();
      entry.geometryTable.localIndicesByKernelId = new Map(mappedIds.map((kid, idx) => [kid, idx]));
      syncGeometryTableFromSoA(entry.geometryTable, targetSoa, { kind: safeGet(rawResult, 'fullSnapshot') ? 'full' : 'delta', fullSnapshot: true });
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
      const t = entry && safeGet(entry, 'geometryTable');
      if (!t) return;
      const schedulerRecord = safeGet(entry, 'schedulerRecord');
      if (schedulerRecord) {
        try { entry.originX = safeGet(schedulerRecord, 'originX'); } catch {}
        try { entry.originY = safeGet(schedulerRecord, 'originY'); } catch {}
      }
      try { t.originX = entry.originX; } catch {}
      try { t.originY = entry.originY; } catch {}
      try { t.scrollX = entry.scrollX; } catch {}
      try { t.scrollY = entry.scrollY; } catch {}
      const originX = safeNumber(safeGet(entry, 'originX'));
      const originY = safeNumber(safeGet(entry, 'originY'));
      const scrollX = safeNumber(safeGet(entry, 'scrollX'));
      const scrollY = safeNumber(safeGet(entry, 'scrollY'));
      const ox = Number.isFinite(originX) && Number.isFinite(scrollX) ? Math.fround(originX - scrollX) : 0;
      const oy = Number.isFinite(originY) && Number.isFinite(scrollY) ? Math.fround(originY - scrollY) : 0;
      const relativeRects = safeGet(t, 'relativeRects');
      const screenRects = safeGet(t, 'screenRects');
      if (relativeRects && screenRects && typeof relativeRects.length === 'number' && typeof screenRects.length === 'number') {
        const limit = Math.min(relativeRects.length, screenRects.length);
        for (let i = 0; i < limit; i += 4) {
          screenRects[i] = Math.fround((safeNumber(relativeRects[i]) || 0) + ox);
          screenRects[i + 1] = Math.fround((safeNumber(relativeRects[i + 1]) || 0) + oy);
          screenRects[i + 2] = safeNumber(relativeRects[i + 2]) || 0;
          screenRects[i + 3] = safeNumber(relativeRects[i + 3]) || 0;
        }
      }
      if (schedulerRecord) writeSchedulerAbsolute(entry);
    },

    writeInstanceHandleRect(instanceId, localIndex = 0) {
      const entry = requireInstance(instanceId);
      const handle = safeGet(entry, 'handle');
      const store = handle ? safeGet(handle, 'store') : undefined;
      if (!handle || !store) throw new Error(`bridge: instance ${safeLabel(safeGet(entry, 'instanceId'))} has no runtime handle`);
      const rec = resolveHandleRecord(handle);
      const template = safeGet(rec, 'template');
      const fm = template ? safeGet(template, 'fieldMap') : undefined;
      const getField = (key) => {
        if (!fm || typeof safeGet(fm, 'get') !== 'function') return undefined;
        try { return fm.get(key); } catch { return undefined; }
      };
      const fx0 = getField('rect.x0');
      const fy0 = getField('rect.y0');
      const fx1 = getField('rect.x1');
      const fy1 = getField('rect.y1');
      if (!fx0 || !fy0 || !fx1 || !fy1) return null;
      const rel = safeGet(safeGet(entry, 'geometryTable'), 'relativeRects');
      const count = rel && typeof rel.length === 'number' ? rel.length >>> 2 : 0;
      assertLocalIndex(localIndex, count, 'writeInstanceHandleRect');
      const b = localIndex * 4;
      const views = safeGet(rec, 'views');
      const f32 = views ? safeGet(views, 'f32') : undefined;
      if (!f32) return null;
      f32[safeGet(fx0, 'index')] = rel[b];
      f32[safeGet(fy0, 'index')] = rel[b + 1];
      f32[safeGet(fx1, 'index')] = Math.fround(rel[b] + rel[b + 2]);
      f32[safeGet(fy1, 'index')] = Math.fround(rel[b + 1] + rel[b + 3]);
      const gxRaw = safeNumber(safeGet(entry, 'originX')) - safeNumber(safeGet(entry, 'scrollX'));
      const gyRaw = safeNumber(safeGet(entry, 'originY')) - safeNumber(safeGet(entry, 'scrollY'));
      const gx = Number.isFinite(gxRaw) ? Math.fround(gxRaw) : 0;
      const gy = Number.isFinite(gyRaw) ? Math.fround(gyRaw) : 0;
      setRuntimeOffset(handle, gx, gy);
      return { relative: bridge.getRelativeRect(instanceId, localIndex) };
    },
  };

  bridge.geometryStore = safeGet(opts, 'geometryStore') || buildGeometryStore({
    originFor: (instanceId) => {
      const key = unwrapInstanceKey(instanceId);
      const entry = instances.get(key);
      return entry ? { x: entry.originX, y: entry.originY, scrollX: entry.scrollX, scrollY: entry.scrollY } : undefined;
    },
  });

  function ensureRegisteredInScheduler(entry, spec = {}, schedulerArg, baselineCommitted = entry.baseline !== null) {
    const safeSpec = isPlainObject(spec) ? spec : {};
    const scheduler = schedulerArg || bridge.scheduler;
    if (!scheduler) return null;
    const schedulerRecords = safeGet(scheduler, 'records');
    const instanceId = safeGet(entry, 'instanceId');
    if (schedulerRecords && typeof schedulerRecords.has === 'function' && schedulerRecords.has(instanceId)) {
      entry.schedulerRecord = schedulerRecords.get(instanceId);
      if (entry.schedulerRecord) {
        try { entry.schedulerRecord.nodeIds = Array.isArray(safeGet(entry, 'nodeIds')) ? safeGet(entry, 'nodeIds').slice() : []; } catch {}
        if (!baselineCommitted) {
          try { entry.schedulerRecord.hasLayoutBaseline = false; } catch {}
          try { entry.schedulerRecord.g0Valid = false; } catch {}
        }
      }
      writeSchedulerAbsolute(entry);
      if (bridge.geometryStore && typeof safeGet(bridge.geometryStore, 'register') === 'function') {
        bridge.geometryStore.register(instanceId, {
          nodeIds: safeGet(entry, 'nodeIds'),
          table: safeGet(entry, 'geometryTable'),
          transforms: safeGet(entry, 'transforms'),
          record: entry.schedulerRecord,
        });
      }
      return entry.schedulerRecord;
    }
    const cbW = safeGet(safeSpec, 'cbW') !== undefined ? safeFiniteNumber(safeGet(safeSpec, 'cbW'), safeGet(entry, 'cbW')) : safeGet(entry, 'cbW');
    const cbH = safeGet(safeSpec, 'cbH') !== undefined ? safeFiniteNumber(safeGet(safeSpec, 'cbH'), safeGet(entry, 'cbH')) : safeGet(entry, 'cbH');
    const schedulerSpec = safeSpread(safeGet(safeSpec, 'schedulerSpec'));
    const record = scheduler.registerInstance({
      instanceId,
      templateId: safeGet(entry, 'templateId'),
      relativeRects: new Float32Array(safeGet(safeGet(entry, 'geometryTable'), 'relativeRects') || []),
      nodeIds: Array.isArray(safeGet(entry, 'nodeIds')) ? safeGet(entry, 'nodeIds').slice() : [],
      originX: safeGet(entry, 'originX'),
      originY: safeGet(entry, 'originY'),
      cbW,
      cbH,
      metricsRev: getMetricsRev(),
      rootPx: safeGet(entry, 'rootPx'),
      treeKey: safeGet(entry, 'treeKey'),
      boxCoordSpace: 'component-relative',
      hasLayoutBaseline: baselineCommitted,
      g0Valid: baselineCommitted,
      dependsOnViewport: safeGet(safeSpec, 'dependsOnViewport') !== undefined ? Boolean(safeGet(safeSpec, 'dependsOnViewport')) : false,
      dependsOnRootPx: safeGet(safeSpec, 'dependsOnRootPx') !== undefined ? Boolean(safeGet(safeSpec, 'dependsOnRootPx')) : false,
      dependsOnAdvances: false,
      dependsOnMetricsRev: false,
      buildDeltaFn: (rec, info) => bridge.schedulerBuildDeltaFn(rec, info),
      buildFullFn: (rec, info) => bridge.schedulerBuildFullFn(rec, info),
      ...schedulerSpec,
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

  function readInstanceSlotField(entry, name) {
    const candidates = [];
    const handle = safeGet(entry, 'handle');
    const instance = safeGet(entry, 'instance');
    if (handle) candidates.push(handle);
    if (instance && instance !== handle) candidates.push(instance);
    candidates.push(entry);
    for (const candidate of candidates) {
      if (!candidate) continue;
      const fields = safeGet(candidate, 'fields');
      if (fields && typeof fields === 'object') {
        try {
          if (Object.prototype.hasOwnProperty.call(fields, name)) return fields[name];
        } catch {}
      }
      const computed = safeGet(candidate, 'computed');
      if (computed && typeof computed === 'object') {
        try {
          if (Object.prototype.hasOwnProperty.call(computed, name)) return computed[name];
        } catch {}
      }
      const style = safeGet(candidate, 'style');
      if (style && typeof style === 'object') {
        try {
          if (Object.prototype.hasOwnProperty.call(style, name)) return style[name];
        } catch {}
      }
    }
    return undefined;
  }

  function commitSlotValuesFromChanges(entry, changedSlots) {
    const arr = Array.isArray(changedSlots) ? changedSlots : (changedSlots == null ? [] : [changedSlots]);
    if (!isObject(safeGet(entry, 'slotValues'))) {
      try { entry.slotValues = {}; } catch {}
    }
    if (!isObject(safeGet(entry, 'currentState'))) {
      try { entry.currentState = { nodeStyles: [], nodeTextBundles: [], slotValues: entry.slotValues }; } catch {}
    }
    let sv = safeGet(safeGet(entry, 'currentState'), 'slotValues');
    if (!sv || typeof sv !== 'object') {
      sv = {};
      try { entry.currentState.slotValues = sv; } catch {}
    }
    const targetSlotValues = safeGet(entry, 'slotValues') || (entry.slotValues = {});
    for (const item of arr) {
      if (item == null) continue;
      if (typeof item === 'string') {
        if (typeof item !== 'string' || item.length === 0) continue;
        const v = readInstanceSlotField(entry, item);
        setOwnValue(targetSlotValues, item, v);
        setOwnValue(sv, item, v);
        continue;
      }
      if (!isObject(item)) continue;
      const name = safeGet(item, 'name') || safeGet(item, 'slotName');
      if (name !== undefined && name !== null && name !== '') {
        const key = typeof name === 'string' ? name : safeLabel(name);
        let hasValue = false;
        let value;
        try { hasValue = 'value' in item && safeGet(item, 'value') !== undefined; } catch { hasValue = false; }
        if (hasValue) {
          value = safeGet(item, 'value');
          setOwnValue(targetSlotValues, key, value);
          setOwnValue(sv, key, value);
        } else {
          let hasNewValue = false;
          try { hasNewValue = 'newValue' in item; } catch { hasNewValue = false; }
          if (hasNewValue) {
            value = safeGet(item, 'newValue');
            setOwnValue(targetSlotValues, key, value);
            setOwnValue(sv, key, value);
          }
        }
      }
    }
    for (const key of Object.keys(sv)) {
      try { setOwnValue(targetSlotValues, key, sv[key]); } catch {}
    }
  }

  function buildComponentRelativeSoaSnapshot(entry, fullSnapshot) {
    const t = safeGet(entry, 'geometryTable') || {};
    const relativeRects = safeGet(t, 'relativeRects');
    const nodeIds = Array.isArray(safeGet(entry, 'nodeIds')) ? safeGet(entry, 'nodeIds') : [];
    const rectCount = relativeRects && typeof relativeRects.length === 'number' ? relativeRects.length >>> 2 : 0;
    const n = Math.max(rectCount, nodeIds.length);
    const boxIds = new Uint32Array(n);
    const boxFlags = new Uint8Array(n);
    const boxRect = new Float32Array(n * 4);
    const boxDirtyStamp = new Uint32Array(n);
    const frameStampRaw = safeNumber(safeGet(t, 'frameStamp'));
    const stamp = Number.isFinite(frameStampRaw) && frameStampRaw > 0 ? frameStampRaw : 1;
    for (let i = 0; i < n; i += 1) {
      const nodeId = safeNumber(nodeIds[i]);
      boxIds[i] = Number.isInteger(nodeId) && nodeId >= 0 ? nodeId : 0;
      boxFlags[i] = 3;
      const base = i * 4;
      boxRect[base] = relativeRects ? (safeNumber(relativeRects[base]) || 0) : 0;
      boxRect[base + 1] = relativeRects ? (safeNumber(relativeRects[base + 1]) || 0) : 0;
      boxRect[base + 2] = relativeRects ? (safeNumber(relativeRects[base + 2]) || 0) : 0;
      boxRect[base + 3] = relativeRects ? (safeNumber(relativeRects[base + 3]) || 0) : 0;
      boxDirtyStamp[i] = stamp;
    }
    return { boxIds, boxFlags, boxRect, boxDirtyStamp, frameStamp: stamp, fullSnapshot: Boolean(fullSnapshot), flags: fullSnapshot ? 1 : 0, status: 0, boxCount: nodeIds.length };
  }

  function makeBridgeSessionAdapter(previousAdapter = null) {
    const adapter = {
      __isLk2LayoutBridgeAdapter: true,
      mode: 'bridge-l2',
      session: bridge,
      boxCoordSpace: 'component-relative',
      resolveTreeKey: (record) => {
        const instanceId = safeGet(record, 'instanceId');
        return instanceId === undefined ? undefined : safeGet(instances.get(instanceId), 'treeKey');
      },
      viewportFor: (record, s) => {
        const vp = safeGet(s, 'viewport');
        if (!vp || !safeGet(vp, 'initialized')) return undefined;
        return { width: safeGet(vp, 'width'), height: safeGet(vp, 'height'), dpr: safeGet(vp, 'dpr') };
      },
      sendDelta: (ops, context) => {
        const record = safeGet(context, 'record');
        const instanceId = safeGet(record, 'instanceId');
        const entry = instanceId !== undefined ? instances.get(instanceId) : undefined;
        if (!entry) {
          return previousAdapter ? previousAdapter.sendDelta(ops, context) : { status: 1, needsFull: true };
        }
        let meta = null;
        let handleMeta = null;
        if (record) {
          meta = safeGet(record, '_bridgePendingDirtyMeta') || null;
          try { record._bridgePendingDirtyMeta = null; } catch {}
          handleMeta = safeGet(record, '_bridgePendingHandleNext') || null;
          try { record._bridgePendingHandleNext = null; } catch {}
        }

        const opsInner = isPlainObject(ops) ? safeGet(ops, 'ops') : undefined;
        const list = Array.isArray(ops) ? ops : (Array.isArray(opsInner) ? opsInner : []);
        const vp = normalizeViewport(safeGet(context, 'viewport') || safeGet(entry, 'viewport'), safeGet(entry, 'viewport'));
        const sent = sendDeltaToSession(entry, list, vp, false);

        if (!sent.error && !sent.needsFull && sent.status === 0 && sent.response) {
          if (meta && safeGet(meta, 'pendingNext')) {
            applyDiffNextToCurrentState(entry, safeGet(meta, 'pendingNext'), safeGet(meta, 'pendingSlotChanges'));
          } else if (handleMeta) {
            applyDiffNextToCurrentState(entry, handleMeta, null);
          }
          entry.committedState = cloneCurrentStateSnapshot(entry.currentState);
          syncFromSoa(entry, entry.soa, 'delta');
          writeSchedulerAbsolute(entry);
          return { ...safeSpread(sent.response), status: 0, boxesSoA: buildComponentRelativeSoaSnapshot(entry, false), soa: entry.soa };
        }

        const preStageSnapshot = cloneCurrentStateSnapshot(entry.currentState);
        const preStageSlotValues = safeSpread(entry.slotValues);
        if (meta && safeGet(meta, 'pendingNext')) {
          applyDiffNextToCurrentState(entry, safeGet(meta, 'pendingNext'), safeGet(meta, 'pendingSlotChanges'));
        } else if (meta && safeGet(meta, 'changedSlots') !== undefined) {
          const fbDiff = entry.templateContext.diffForChanges(snapshotCurrentForDelta(entry), safeGet(meta, 'changedSlots'), {
            instance: safeGet(entry, 'handle') || safeGet(entry, 'instance') || entry,
            rootPx: safeGet(entry, 'rootPx'),
            metricsRev: getMetricsRev(),
          });
          const fbUnknown = safeGet(fbDiff, 'unknownSlots');
          if (fbDiff && typeof fbDiff === 'object' && (!Array.isArray(fbUnknown) || fbUnknown.length === 0) && safeGet(fbDiff, 'next')) {
            applyDiffNextToCurrentState(entry, safeGet(fbDiff, 'next'), safeGet(meta, 'changedSlots'));
          }
        } else if (handleMeta) {
          applyDiffNextToCurrentState(entry, handleMeta, null);
        }

        metrics.fullFallbacks += 1;
        entry.lastDeltaError = sent.error || null;
        entry.fullFallbackCount = (entry.fullFallbackCount || 0) + 1;
        const sentErrorName = safeGet(sent.error, 'name');
        const sentErrorCode = safeGet(sent.error, 'code');
        if (sent.error && (sentErrorName === 'Lk2EncodeError' || ENCODE_CODES.has(sentErrorCode))) {
          metrics.encodeErrors += 1;
        }
        const cause = sent.error ? `scheduler-delta-throw-${typeof sentErrorCode === 'string' && sentErrorCode ? sentErrorCode : 'err'}` : `scheduler-delta-status-${safeLabel(sent.status)}`;
        const fr = runLocalFull(entry, cause, true, vp);
        if (onFallback) {
          try { onFallback(entry.instanceId, cause, fr, entry); } catch {}
        }
        if (safeGet(fr, 'ok')) {
          writeSchedulerAbsolute(entry);
          const sentAttempts = Array.isArray(safeGet(sent.response, 'attempts')) ? safeGet(sent.response, 'attempts') : [];
          const frAttempts = Array.isArray(safeGet(safeGet(fr, 'response'), 'attempts')) ? safeGet(safeGet(fr, 'response'), 'attempts') : [];
          const attempts = sentAttempts.concat(frAttempts);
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

        const restoreSrc = safeGet(entry, 'committedState') || preStageSnapshot;
        if (restoreSrc) entry.currentState = cloneCurrentStateSnapshot(restoreSrc);
        entry.slotValues = safeSpread((restoreSrc && safeGet(restoreSrc, 'slotValues')) || preStageSlotValues);
        const frStatus = safeNumber(safeGet(fr, 'status'));
        return { status: Number.isFinite(frStatus) && frStatus !== 0 ? frStatus : 2, needsFull: true, bridgeFallbackFailed: true };
      },
      sendFull: (descriptor, context) => {
        const record = safeGet(context, 'record');
        const instanceId = safeGet(record, 'instanceId');
        const entry = instanceId !== undefined ? instances.get(instanceId) : undefined;
        if (!entry) {
          if (previousAdapter) return previousAdapter.sendFull(descriptor, context);
          return { status: 2 };
        }
        const descriptorViewport = isObject(descriptor) ? safeGet(descriptor, 'viewport') : undefined;
        const vp = normalizeViewport(descriptorViewport || safeGet(context, 'viewport') || safeGet(entry, 'viewport'), safeGet(entry, 'viewport'));
        if (safeGet(entry, 'currentState')) {
          const causeRaw = safeGet(context, 'cause') || safeGet(context, 'reason') || 'scheduler';
          const fr = runLocalFull(entry, `scheduler-full:${safeLabel(causeRaw)}`, true, vp);
          if (!safeGet(fr, 'ok')) {
            const frStatus = safeNumber(safeGet(fr, 'status'));
            return { status: Number.isFinite(frStatus) && frStatus !== 0 ? frStatus : 2, needsFull: true };
          }
          writeSchedulerAbsolute(entry);
          const frAttempts = safeGet(safeGet(fr, 'response'), 'attempts');
          const attempts = Array.isArray(frAttempts) ? frAttempts : [{ kind: 'full', status: 0 }];
          return { status: 0, fullSnapshot: true, kind: 'full', attempts, boxesSoA: buildComponentRelativeSoaSnapshot(entry, true), soa: entry.soa };
        }
        if (previousAdapter) return previousAdapter.sendFull(descriptor, context);
        return { status: 2 };
      },
      countSteps: (response) => {
        const kernelSteps = safeGet(response, 'kernelSteps');
        if (typeof kernelSteps === 'number') return kernelSteps;
        const attempts = safeGet(response, 'attempts');
        if (Array.isArray(attempts)) return attempts.length;
        return response ? 1 : 0;
      },
      releaseTreeKeyFor: (record) => {
        const instanceId = safeGet(record, 'instanceId');
        const entry = instanceId !== undefined ? instances.get(instanceId) : undefined;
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
    const sessionSlots = getSessionSlots();
    const treeKey = safeGet(entry, 'treeKey');
    const rawResultStatus = safeGet(safeGet(raw, 'result'), 'status');
    if (sessionSlots && treeKey && rawResultStatus === 0) {
      const slot = sessionSlots.get(treeKey);
      if (slot) {
        try { slot.wasmState = 'awaiting_full'; } catch {}
      }
    }
  }

  return bridge;
}

export default createLk2LayoutBridge;
