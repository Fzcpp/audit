export const DIRTY_CLEAN = 0;
export const DIRTY_FIELD = 1;
export const DIRTY_GEOM = 2;
export const DIRTY_LAYOUT = 3;

export const DIRTY_LEVEL = Object.freeze({
  CLEAN: DIRTY_CLEAN,
  FIELD: DIRTY_FIELD,
  GEOM: DIRTY_GEOM,
  LAYOUT: DIRTY_LAYOUT,
});

const MASK_FIELD = 1;
const MASK_GEOM = 2;
const MASK_LAYOUT = 4;

export const BOX_COORD_COMPONENT_RELATIVE = 'component-relative';
export const BOX_COORD_SCREEN_ABSOLUTE = 'screen-absolute';

export const DEFAULT_MAX_FLUSH_ITERATIONS = 8;
export const DEFAULT_L3_WINDOW_MS = 1000;
export const DEFAULT_L3_MAX_FALLBACKS = 5;

const ENCODE_PARAM_ERROR_CODES = new Set([
  'OUT_OF_RANGE',
  'INVALID_TYPE',
  'INVALID_OP',
  'MISSING_FIELD',
  'UPSERT_IMMUTABLE',
  'INVALID_NODE',
  'DUPLICATE_ID',
  'INSERT_ORDER',
  'INVALID_ENUM',
  'INVALID_FLAGS',
  'INVALID_ID',
  'INVALID_KIND',
  'INVALID_NUMBER',
  'INVALID_STATE',
  'INVALID_STYLE_KEY',
  'INVALID_STYLE_VALUE',
  'UNKNOWN_NODE',
  'UNKNOWN_PARENT',
  'UNKNOWN_STYLE',
  'UNKNOWN_TEXT',
  'UNSUPPORTED_FLAGS',
  'UNSUPPORTED_OP',
]);

const OP_SET_VIEWPORT = 0x01;
const OP_INVALIDATE = 0x08;
const OUT_FLAG_FULL_SNAPSHOT = 0x01;

const PAINT_ONLY_PROPS = new Set([
  'opacity', 'visibility', 'zindex', 'z-index',
  'color', 'background', 'backgroundcolor', 'background-color',
  'bordercolor', 'border-color', 'box-shadow', 'boxshadow',
  'transform', 'translate', 'rotate', 'scale', 'filter',
]);

const LAYOUT_ERROR_CODES = new Set([
  'PROTOCOL_ERROR',
  'AWAITING_FULL',
  'STATE_INVALID',
  'RESYNC_RETRY_FAILED',
  'NO_BASELINE',
  'RESULT_DECODE_ERROR',
  'INVALID_NODE',
  'NODE_ID_HIGH_WATER',
]);

function isObject(value) {
  return value !== null && typeof value === 'object';
}

function isPlainObject(value) {
  return isObject(value) && !Array.isArray(value) && !ArrayBuffer.isView(value) && !(value instanceof ArrayBuffer);
}

function hasOwn(obj, key) {
  return obj != null && Object.prototype.hasOwnProperty.call(obj, key);
}

function pick(obj, keys, fallback = undefined) {
  if (!isObject(obj)) return fallback;
  for (const key of keys) {
    if (hasOwn(obj, key) && obj[key] !== undefined) return obj[key];
  }
  return fallback;
}

function assertFiniteNumber(value, label) {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new TypeError(`${label}: expected finite number, got ${String(value)}`);
  }
  return value;
}

function froundFinite(value, label) {
  const rounded = Math.fround(value);
  if (!Number.isFinite(rounded)) {
    throw new TypeError(`${label}: expected finite number representable as float32, got ${String(value)}`);
  }
  return rounded;
}

function sameValue(a, b) {
  return Object.is(a, b) || a === b;
}

function assertFiniteRectComponents(flat, label = 'rects') {
  for (let i = 0; i < flat.length; i += 1) {
    if (!Number.isFinite(flat[i])) {
      throw new TypeError(`${label}[${i}]: expected finite number, got ${String(flat[i])}`);
    }
  }
  return flat;
}

function toF32Array(value, label = 'rects') {
  if (value == null) return new Float32Array(0);
  if (Array.isArray(value) || ArrayBuffer.isView(value)) {
    for (let i = 0; i < value.length; i += 1) assertFiniteNumber(value[i], `${label}[${i}]`);
    const out = Float32Array.from(value);
    return assertFiniteRectComponents(out, `${label} (float32 overflow)`);
  }
  if (isObject(value) && Array.isArray(value.rect)) {
    const out = new Float32Array(value.rect.length * 4);
    value.rect.forEach((r, i) => {
      out[i * 4] = r[0] !== undefined ? r[0] : r.x;
      out[i * 4 + 1] = r[1] !== undefined ? r[1] : r.y;
      out[i * 4 + 2] = r[2] !== undefined ? r[2] : (r.w !== undefined ? r.w : r.width);
      out[i * 4 + 3] = r[3] !== undefined ? r[3] : (r.h !== undefined ? r.h : r.height);
    });
    return assertFiniteRectComponents(out, label);
  }
  throw new TypeError(`${label}: expected array or TypedArray of x,y,w,h values`);
}

function makeRect(x, y, w, h) {
  const rect = { x, y, w, h };
  Object.defineProperties(rect, {
    left: { get() { return this.x; }, enumerable: false },
    top: { get() { return this.y; }, enumerable: false },
    width: { get() { return this.w; }, enumerable: false },
    height: { get() { return this.h; }, enumerable: false },
    right: { get() { return this.x + this.w; }, enumerable: false },
    bottom: { get() { return this.y + this.h; }, enumerable: false },
  });
  return rect;
}

function normalizeKind(kind) {
  if (typeof kind !== 'string') throw new TypeError(`markStyleChange: unsupported kind ${String(kind)}`);
  const k = kind.trim().toLowerCase();
  if (k === 'field' || k === 'paint' || k === 'paint-only') return 'field';
  if (k === 'geom' || k === 'geometry') return 'geom';
  if (k === 'layout') return 'layout';
  if (k === 'offset' || k === 'translate' || k === 'g0') return 'offset';
  throw new TypeError(`markStyleChange: unsupported kind ${kind}`);
}

function allPaintOnlyProps(ops) {
  if (!Array.isArray(ops) || ops.length === 0) return false;
  for (const op of ops) {
    if (!isObject(op)) return false;
    const prop = pick(op, ['prop', 'property', 'key', 'name', 'styleKey']);
    if (typeof prop !== 'string' || !PAINT_ONLY_PROPS.has(prop.toLowerCase())) return false;
  }
  return true;
}

function compareByDepthThenInsertion(a, b) {
  if (a.depth !== b.depth) return a.depth - b.depth;
  return a.insertionOrder - b.insertionOrder;
}

function levelFromMask(mask) {
  if ((mask & MASK_LAYOUT) !== 0) return DIRTY_LAYOUT;
  if ((mask & MASK_GEOM) !== 0) return DIRTY_GEOM;
  if ((mask & MASK_FIELD) !== 0) return DIRTY_FIELD;
  return DIRTY_CLEAN;
}

function maskFromLevel(level) {
  if (level >= DIRTY_LAYOUT) return MASK_LAYOUT;
  if (level >= DIRTY_GEOM) return MASK_GEOM;
  if (level >= DIRTY_FIELD) return MASK_FIELD;
  return 0;
}

function createRecordStore() {
  const map = new Map();
  return {
    map,
    get: (id) => map.get(id),
    set: (id, value) => { map.set(id, value); return value; },
    delete: (id) => map.delete(id),
    has: (id) => map.has(id),
    clear: () => map.clear(),
    keys: () => map.keys(),
    values: () => map.values(),
    entries: () => map.entries(),
    [Symbol.iterator]: () => map[Symbol.iterator](),
  };
}

export function compareRects(prevRects, nextRects) {
  if (prevRects == null || nextRects == null
    || typeof prevRects.length !== 'number' || typeof nextRects.length !== 'number') {
    throw new TypeError('compareRects: prevRects and nextRects must be array-like');
  }
  if (prevRects.length !== nextRects.length || prevRects.length % 4 !== 0) {
    throw new RangeError(`compareRects: expected equal lengths in multiples of 4, got ${prevRects.length} and ${nextRects.length}`);
  }

  const changedBoxIndices = [];
  let changedF32Count = 0;
  let maxAbsDiff = 0;
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;

  for (let i = 0; i < prevRects.length; i += 4) {
    let boxChanged = false;
    for (let k = 0; k < 4; k += 1) {
      const a = Math.fround(prevRects[i + k]);
      const b = Math.fround(nextRects[i + k]);
      if (!(a === b)) {
        changedF32Count += 1;
        boxChanged = true;
        const diff = Math.abs(b - a);
        if (diff > maxAbsDiff && Number.isFinite(diff)) maxAbsDiff = diff;
      }
    }
    if (boxChanged) {
      changedBoxIndices.push(i >>> 2);
      const px0 = prevRects[i];
      const py0 = prevRects[i + 1];
      const px1 = px0 + prevRects[i + 2];
      const py1 = py0 + prevRects[i + 3];
      const nx0 = nextRects[i];
      const ny0 = nextRects[i + 1];
      const nx1 = nx0 + nextRects[i + 2];
      const ny1 = ny0 + nextRects[i + 3];
      if (px0 < minX) minX = px0;
      if (nx0 < minX) minX = nx0;
      if (py0 < minY) minY = py0;
      if (ny0 < minY) minY = ny0;
      if (px1 > maxX) maxX = px1;
      if (nx1 > maxX) maxX = nx1;
      if (py1 > maxY) maxY = py1;
      if (ny1 > maxY) maxY = ny1;
    }
  }

  const changedBoxCount = changedBoxIndices.length;
  const unionRect = changedBoxCount === 0
    ? null
    : makeRect(minX, minY, maxX - minX, maxY - minY);

  return {
    changed: changedBoxCount > 0,
    changedBoxCount,
    changedCount: changedBoxCount,
    changedF32Count,
    f32DiffCount: changedF32Count,
    diffCount: changedF32Count,
    maxAbsDiff,
    changedBoxIndices,
    unionRect,
  };
}

export function canUseG0(instance, context = {}, viewport = null) {
  if (!instance || instance.hasLayoutBaseline !== true || instance.g0Valid === false) return false;
  if (!instance.relativeRects || instance.relativeRects.length < 4) return false;
  if (instance.supportsLocalLayout === false || instance.pinnedL3 === true) return false;

  if (context.geometryChanged === true || context.sizeChanged === true || context.boxGeometryChanged === true
    || context.widthChanged === true || context.cbWChanged === true || context.cbHChanged === true
    || context.advancesChanged === true || context.metricsRevChanged === true
    || context.rootPxChanged === true || context.viewportChanged === true) {
    return false;
  }
  if (instance.geometryVersion !== instance.committedGeometryVersion) return false;

  const cbW = context.cbW !== undefined ? Number(context.cbW) : instance.cbW;
  const cbH = context.cbH !== undefined ? Number(context.cbH) : instance.cbH;
  const advancesKey = context.textAdvancesKey !== undefined
    ? context.textAdvancesKey
    : (context.advancesKey !== undefined ? context.advancesKey : instance.textAdvancesKey);
  const metricsRev = context.metricsRev !== undefined ? context.metricsRev : instance.metricsRev;
  const rootPx = context.rootPx !== undefined ? Number(context.rootPx) : instance.rootPx;
  const currentVpKey = viewport && viewport.initialized
    ? (context.viewportKey !== undefined ? context.viewportKey : viewport.key)
    : (context.viewportKey !== undefined ? context.viewportKey : instance.viewportKey);

  if (instance.committedCbW !== undefined && !sameValue(Number(cbW), Number(instance.committedCbW))) return false;
  if (instance.committedCbH !== undefined && !sameValue(Number(cbH), Number(instance.committedCbH))) return false;
  if (instance.committedTextAdvancesKey !== undefined && !sameValue(advancesKey, instance.committedTextAdvancesKey)) return false;
  if (instance.committedMetricsRev !== undefined && !sameValue(metricsRev, instance.committedMetricsRev)) return false;
  if (instance.committedRootPx !== undefined && !sameValue(rootPx, Number(instance.committedRootPx))) return false;

  if (instance.dependsOnViewport !== false && viewport && viewport.initialized) {
    if (!sameValue(currentVpKey, instance.committedViewportKey)) return false;
  } else if (context.viewportKey !== undefined && instance.committedViewportKey !== undefined
    && !sameValue(context.viewportKey, instance.committedViewportKey)) {
    return false;
  }

  return true;
}

function normalizeKernelStatus(result) {
  if (!isObject(result)) return { status: 0, needsFull: false };
  const status = result.status === undefined ? 0 : result.status;
  const needsFull = result.needsFull === true || result.needFull === true || result.needs_full === true;
  return { status, needsFull };
}

export function isEncodeOrParamError(err) {
  if (!isObject(err)) return false;
  if (err.name === 'Lk2EncodeError') return true;
  if (typeof err.code === 'string' && ENCODE_PARAM_ERROR_CODES.has(err.code)) return true;
  return false;
}

export function isLayoutRecoverableError(err) {
  if (!isObject(err)) return false;
  if (err.layoutRecoverable === true) return true;
  if (err.status === 2 || err.status === 1) return true;
  if (typeof err.code === 'string' && (LAYOUT_ERROR_CODES.has(err.code) || err.code === 'RESYNC' || err.code === 'NONZERO_STATUS')) {
    return true;
  }
  return false;
}

export function isM22LikeSession(session) {
  if (!session || typeof session.sendFull !== 'function' || typeof session.sendDelta !== 'function') return false;
  if (session.__isM22SessionAdapter === true) return false;
  const soa = session.soa;
  return Boolean(
    soa && isObject(soa) && soa.boxRect && soa.boxIds
    && (Array.isArray(session.poolKeys) || typeof session.activeTreeKey === 'string'),
  );
}

function collectSoaEntries(soa, options = {}) {
  if (!soa || !soa.boxRect || typeof soa.boxRect.length !== 'number') return null;
  const onlyDirty = options.onlyDirty === true && soa.boxDirtyStamp && soa.frameStamp;
  const entries = [];
  const capacity = Math.min(
    soa.boxIds ? soa.boxIds.length : (soa.boxRect.length >>> 2),
    soa.boxRect.length >>> 2,
  );
  for (let slot = 0; slot < capacity; slot += 1) {
    const id = soa.boxIds ? soa.boxIds[slot] : 0;
    if (!id || id === 0xffffffff) continue;
    if (onlyDirty && soa.boxDirtyStamp[slot] !== soa.frameStamp) continue;
    const base = slot * 4;
    entries.push({
      id,
      slot,
      x: soa.boxRect[base],
      y: soa.boxRect[base + 1],
      w: soa.boxRect[base + 2],
      h: soa.boxRect[base + 3],
      flags: soa.boxFlags ? soa.boxFlags[slot] : 3,
    });
  }
  return entries;
}

function extractResponseEntries(response, options = {}) {
  if (!isObject(response)) return null;
  let source = response;
  if (response.boxesSoA !== undefined) source = response.boxesSoA;
  else if (response.relativeRects !== undefined) {
    const flat = toF32Array(response.relativeRects);
    return { entries: flatToEntries(flat, response.boxIds || response.nodeIds || null), fullSnapshot: options.forceFullSnapshot === true, hasBoxes: flat.length >= 4, totalFrameBoxes: flat.length >>> 2 };
  } else if (response.rects !== undefined) {
    const flat = toF32Array(response.rects);
    return { entries: flatToEntries(flat, response.boxIds || response.nodeIds || null), fullSnapshot: options.forceFullSnapshot === true, hasBoxes: flat.length >= 4, totalFrameBoxes: flat.length >>> 2 };
  } else if (response.boxes === undefined && !response.boxRect) {
    return null;
  }

  if (isObject(source) && source.boxRect && source.boxIds) {
    const fullSnapshot = source.fullSnapshot === true || response.fullSnapshot === true || ((source.flags || response.flags || 0) & OUT_FLAG_FULL_SNAPSHOT) !== 0;
    const entries = collectSoaEntries(source, { onlyDirty: !fullSnapshot });
    const list = entries || [];
    return { entries: list.map((e) => ({ id: e.id, rect: [e.x, e.y, e.w, e.h] })), fullSnapshot, hasBoxes: list.length > 0, totalFrameBoxes: list.length };
  }

  if (isObject(source) && source.rects !== undefined) {
    const flat = toF32Array(source.rects);
    return { entries: flatToEntries(flat, source.boxIds || source.nodeIds || null), fullSnapshot: options.forceFullSnapshot === true, hasBoxes: flat.length >= 4, totalFrameBoxes: flat.length >>> 2 };
  }

  if (isObject(source) && Array.isArray(source.boxes)) {
    const boxes = source.boxes;
    const entries = [];
    for (let i = 0; i < boxes.length; i += 1) {
      const b = boxes[i];
      const r = b.rect || b;
      entries.push({
        id: b.id !== undefined ? b.id : (b.nodeId !== undefined ? b.nodeId : undefined),
        rect: [
          r[0] !== undefined ? r[0] : r.x,
          r[1] !== undefined ? r[1] : r.y,
          r[2] !== undefined ? r[2] : (r.w !== undefined ? r.w : r.width),
          r[3] !== undefined ? r[3] : (r.h !== undefined ? r.h : r.height),
        ],
      });
    }
    const fullSnapshot = source.fullSnapshot === true || response.fullSnapshot === true;
    return { entries, fullSnapshot, hasBoxes: entries.length > 0, totalFrameBoxes: entries.length };
  }

  if (Array.isArray(source) || ArrayBuffer.isView(source)) {
    if (source.length < 4) {
      return { entries: [], fullSnapshot: options.forceFullSnapshot === true, hasBoxes: false, totalFrameBoxes: 0 };
    }
    const flat = toF32Array(source);
    const ids = response.boxIds || source.boxIds || options.nodeIds || null;
    return { entries: flatToEntries(flat, ids), fullSnapshot: options.forceFullSnapshot === true, hasBoxes: flat.length >= 4, totalFrameBoxes: flat.length >>> 2 };
  }
  return null;
}

function validateResponseRects(entriesResult) {
  if (!entriesResult || !Array.isArray(entriesResult.entries)) return entriesResult;
  for (let i = 0; i < entriesResult.entries.length; i += 1) {
    const rect = entriesResult.entries[i] && entriesResult.entries[i].rect;
    if (!Array.isArray(rect) || rect.length !== 4) {
      throw new TypeError(`kernel response boxes[${i}]: expected rect with 4 components`);
    }
    for (let k = 0; k < 4; k += 1) {
      assertFiniteNumber(rect[k], `kernel response boxes[${i}] rect[${k}]`);
      if (!Number.isFinite(Math.fround(rect[k]))) {
        throw new TypeError(`kernel response boxes[${i}] rect[${k}] (float32 overflow): expected finite number representable as float32, got ${String(rect[k])}`);
      }
    }
  }
  return entriesResult;
}

function flatToEntries(flat, ids) {
  const count = flat.length >>> 2;
  const entries = [];
  for (let i = 0; i < count; i += 1) {
    const id = ids && ids.length > i ? ids[i] : undefined;
    entries.push({
      id,
      rect: [flat[i * 4], flat[i * 4 + 1], flat[i * 4 + 2], flat[i * 4 + 3]],
    });
  }
  return entries;
}

function defaultViewportFromScheduler(scheduler, record) {
  const w = scheduler.viewport.initialized && scheduler.viewport.width > 0
    ? scheduler.viewport.width
    : (record && record.cbW > 0 ? record.cbW : 390);
  const h = scheduler.viewport.initialized && scheduler.viewport.height > 0
    ? scheduler.viewport.height
    : (record && record.cbH > 0 ? record.cbH : 844);
  const dpr = scheduler.viewport.dpr > 0 ? scheduler.viewport.dpr : 1;
  return { width: w, height: h, dpr };
}

export function createM22SessionAdapter(lk2Session, options = {}) {
  if (!lk2Session || typeof lk2Session.sendFull !== 'function' || typeof lk2Session.sendDelta !== 'function') {
    throw new TypeError('createM22SessionAdapter: lk2Session must provide sendFull and sendDelta');
  }
  const opts = Object.assign({
    boxCoordSpace: BOX_COORD_COMPONENT_RELATIVE,
    preferSharedTreeKey: false,
  }, options);
  const assignedKeys = new Map();
  const autoAssignedIds = new Set();
  const claimedTreeKeys = new Set();

  function resolveTreeKeyFor(record) {
    if (!record) {
      return opts.treeKey || lk2Session.activeTreeKey;
    }
    const explicit = (typeof record.treeKey === 'string' && record.treeKey) ? record.treeKey : undefined;
    if (explicit) {
      if (typeof lk2Session.acquireTreeKey === 'function' && lk2Session._slots instanceof Map) {
        const slot = lk2Session._slots.get(explicit);
        if (slot && !slot.inUse) {
          try { lk2Session.acquireTreeKey(explicit); } catch {}
        }
      }
      assignedKeys.set(record.instanceId, explicit);
      claimedTreeKeys.add(explicit);
      return explicit;
    }

    if (assignedKeys.has(record.instanceId)) {
      return assignedKeys.get(record.instanceId);
    }

    if (opts.treeKey || opts.preferSharedTreeKey) {
      const shared = opts.treeKey || lk2Session.activeTreeKey;
      assignedKeys.set(record.instanceId, shared);
      claimedTreeKeys.add(shared);
      return shared;
    }

    const poolKeys = Array.isArray(lk2Session.poolKeys) ? lk2Session.poolKeys : [];
    const active = lk2Session.activeTreeKey;

    if (poolKeys.length <= 1 && active && !claimedTreeKeys.has(active)) {
      assignedKeys.set(record.instanceId, active);
      claimedTreeKeys.add(active);
      return active;
    }

    if (typeof lk2Session.acquireTreeKey === 'function') {
      try {
        const key = lk2Session.acquireTreeKey();
        if (key) {
          assignedKeys.set(record.instanceId, key);
          autoAssignedIds.add(record.instanceId);
          claimedTreeKeys.add(key);
          return key;
        }
      } catch {}
    }

    for (const key of poolKeys) {
      if (!claimedTreeKeys.has(key)) {
        if (typeof lk2Session.acquireTreeKey === 'function' && lk2Session._slots instanceof Map) {
          const slot = lk2Session._slots.get(key);
          if (slot && !slot.inUse) {
            try {
              lk2Session.acquireTreeKey(key);
              assignedKeys.set(record.instanceId, key);
              autoAssignedIds.add(record.instanceId);
              claimedTreeKeys.add(key);
              return key;
            } catch {}
          }
        }
        assignedKeys.set(record.instanceId, key);
        claimedTreeKeys.add(key);
        return key;
      }
    }

    const fallback = active || poolKeys[0];
    assignedKeys.set(record.instanceId, fallback);
    claimedTreeKeys.add(fallback);
    return fallback;
  }

  function buildFullPayloadFor(record, baseDescriptor, viewport, treeKey) {
    const base = isObject(baseDescriptor) ? baseDescriptor : {};
    const merged = Object.assign({}, base);
    merged.treeKey = treeKey || merged.treeKey;
    merged.viewport = merged.viewport && merged.viewport.dpr > 0 ? merged.viewport : viewport;
    if (!merged.viewport || merged.viewport.dpr === undefined) {
      merged.viewport = Object.assign({}, viewport, merged.viewport || {}, { dpr: (merged.viewport && merged.viewport.dpr) || viewport.dpr });
    }
    if (merged.width !== undefined && merged.height !== undefined) {
      if (merged.width > 0 && merged.viewport.width === 0) merged.viewport.width = merged.width;
      if (merged.height > 0 && merged.viewport.height === 0) merged.viewport.height = merged.height;
    }
    delete merged.scope;
    delete merged.kind;
    delete merged.reason;
    delete merged.cause;
    delete merged.instanceId;
    delete merged.templateId;
    delete merged.rootPx;
    delete merged.metricsRev;
    return merged;
  }

  const adapter = {
    __isM22SessionAdapter: true,
    mode: 'm22',
    session: lk2Session,
    get soa() { return opts.soa || lk2Session.soa; },
    boxCoordSpace: opts.boxCoordSpace || BOX_COORD_COMPONENT_RELATIVE,
    resolveTreeKey: resolveTreeKeyFor,
    viewportFor(record, scheduler) {
      return defaultViewportFromScheduler(scheduler, record);
    },
    sendDelta(ops, context) {
      const record = context.record;
      const treeKey = resolveTreeKeyFor(record);
      const viewport = opts.viewport
        ? (typeof opts.viewport === 'function' ? opts.viewport(record) : opts.viewport)
        : (context.viewport || defaultViewportFromScheduler(context.scheduler, record));
      const payload = { ops };
      if (treeKey !== undefined && treeKey !== null) payload.treeKey = treeKey;
      if (viewport) payload.viewport = { width: viewport.width, height: viewport.height, dpr: viewport.dpr > 0 ? viewport.dpr : 1 };
      if (isPlainObject(ops) && Array.isArray(ops.ops)) {
        Object.assign(payload, ops);
        payload.ops = ops.ops;
      }
      return lk2Session.sendDelta(payload);
    },
    sendFull(descriptor, context) {
      const record = context.record;
      const treeKey = resolveTreeKeyFor(record);
      const viewport = opts.viewport
        ? (typeof opts.viewport === 'function' ? opts.viewport(record) : opts.viewport)
        : defaultViewportFromScheduler(context.scheduler, record);
      const payload = buildFullPayloadFor(record, descriptor, viewport, treeKey);
      if (opts.buildFullPayload) {
        const custom = opts.buildFullPayload(record, payload, context);
        if (custom) return lk2Session.sendFull(custom);
      }
      return lk2Session.sendFull(payload);
    },
    countSteps(response, error) {
      if (error) {
        if (Array.isArray(error.attempts)) return error.attempts.length;
        return 0;
      }
      if (response && Array.isArray(response.attempts)) return response.attempts.length;
      if (response && typeof response.kernelSteps === 'number') return response.kernelSteps;
      return response ? 1 : 0;
    },
    releaseTreeKeyFor(record) {
      if (!record || record.instanceId === undefined) return;
      const id = record.instanceId;
      const key = assignedKeys.get(id);
      assignedKeys.delete(id);
      if (autoAssignedIds.has(id)) {
        autoAssignedIds.delete(id);
        if (key && typeof lk2Session.releaseTreeKey === 'function') {
          try { lk2Session.releaseTreeKey(key); } catch {}
        }
      }
      if (key && !Array.from(assignedKeys.values()).includes(key)) {
        claimedTreeKeys.delete(key);
      }
    },
  };
  return adapter;
}

export function createSessionAdapter(sessionOrAdapter, options = {}) {
  if (sessionOrAdapter && sessionOrAdapter.__isM22SessionAdapter === true) return sessionOrAdapter;
  if (sessionOrAdapter && sessionOrAdapter.mode === 'm22' && typeof sessionOrAdapter.sendDelta === 'function' && typeof sessionOrAdapter.sendFull === 'function') {
    return sessionOrAdapter;
  }
  if (isM22LikeSession(sessionOrAdapter) || options.mode === 'm22') {
    return createM22SessionAdapter(sessionOrAdapter, options);
  }
  return {
    __isM22SessionAdapter: false,
    mode: 'simple',
    session: sessionOrAdapter,
    get soa() { return sessionOrAdapter ? sessionOrAdapter.soa : undefined; },
    boxCoordSpace: options.boxCoordSpace || null,
    resolveTreeKey(record) { return record ? record.treeKey : undefined; },
    viewportFor() { return undefined; },
    sendDelta(ops) { return sessionOrAdapter.sendDelta(ops); },
    sendFull(descriptor) { return sessionOrAdapter.sendFull(descriptor); },
    countSteps(response) {
      if (response && typeof response.kernelSteps === 'number') return response.kernelSteps;
      if (response && typeof response.kernelCalls === 'number') return response.kernelCalls;
      return 1;
    },
  };
}

export class LayoutScheduler {
  constructor(deps = {}) {
    if (!isObject(deps)) throw new TypeError('LayoutScheduler: deps object is required');
    const rawSession = deps.session || deps.lk2Session;
    if (!isObject(rawSession)) throw new TypeError('LayoutScheduler: deps.session is required');
    if (typeof rawSession.sendFull !== 'function' || typeof rawSession.sendDelta !== 'function') {
      throw new TypeError('LayoutScheduler: session must provide sendFull(treeDescriptor) and sendDelta(ops)');
    }

    const adapterOpts = Object.assign({}, deps.adapterOptions || {});
    if (deps.sessionMode) adapterOpts.mode = deps.sessionMode;
    if (deps.boxCoordSpace) adapterOpts.boxCoordSpace = deps.boxCoordSpace;

    this.sessionAdapter = deps.sessionAdapter || createSessionAdapter(rawSession, adapterOpts);
    this.session = this.sessionAdapter.session || rawSession;
    this.sessionMode = this.sessionAdapter.mode || 'simple';
    this.defaultBoxCoordSpace = deps.boxCoordSpace || this.sessionAdapter.boxCoordSpace || BOX_COORD_COMPONENT_RELATIVE;

    this.geometryStore = deps.geometryStore || createRecordStore();
    this.clock = typeof deps.clock === 'function' ? deps.clock : () => Date.now();
    this.buildDeltaFn = typeof deps.buildDeltaFn === 'function' ? deps.buildDeltaFn : null;
    this.buildFullFn = typeof deps.buildFullFn === 'function' ? deps.buildFullFn : null;
    this.canUseG0Fn = typeof deps.canUseG0 === 'function' ? deps.canUseG0 : canUseG0;
    this.onBoxesCommitted = typeof deps.onBoxesCommitted === 'function' ? deps.onBoxesCommitted : null;
    this.l3Handler = typeof deps.l3Handler === 'function' ? deps.l3Handler : null;
    this.onL3Fallback = typeof deps.onL3Fallback === 'function' ? deps.onL3Fallback : null;

    if (deps.maxFlushIterations !== undefined
      && !(Number.isInteger(deps.maxFlushIterations) && deps.maxFlushIterations > 0)) {
      throw new TypeError(`LayoutScheduler: maxFlushIterations must be a positive integer, got ${String(deps.maxFlushIterations)}`);
    }
    this.maxFlushIterations = deps.maxFlushIterations !== undefined ? deps.maxFlushIterations : DEFAULT_MAX_FLUSH_ITERATIONS;
    this.l3WindowMs = deps.l3WindowMs !== undefined ? assertFiniteNumber(deps.l3WindowMs, 'l3WindowMs') : DEFAULT_L3_WINDOW_MS;
    if (this.l3WindowMs < 0) {
      throw new TypeError(`LayoutScheduler: l3WindowMs must be non-negative, got ${this.l3WindowMs}`);
    }
    if (deps.l3MaxFallbacks !== undefined
      && !(Number.isInteger(deps.l3MaxFallbacks) && deps.l3MaxFallbacks >= 1)) {
      throw new TypeError(`LayoutScheduler: l3MaxFallbacks must be a positive integer, got ${String(deps.l3MaxFallbacks)}`);
    }
    this.l3MaxFallbacks = deps.l3MaxFallbacks !== undefined ? deps.l3MaxFallbacks : DEFAULT_L3_MAX_FALLBACKS;

    this.viewport = {
      width: 0,
      height: 0,
      dpr: 1,
      rootPx: 16,
      key: '0x0@1',
      generation: 0,
      initialized: false,
    };
    this.globalMetricsRev = undefined;
    this.generation = 0;
    this.lastCommitGeneration = 0;

    this.records = new Map();
    this.layoutQueue = new Map();
    this.originQueue = new Set();
    this.fieldQueue = new Set();
    this.geomQueue = new Set();

    this.batchDepth = 0;
    this.flushing = false;
    this.lastCommitObserverError = null;
    this.flushCount = 0;
    this.flushCalls = 0;
    this._nextInsertionOrder = 0;
    this._lastSessionKernelStepCount = typeof this.session.kernelStepCount === 'number' ? this.session.kernelStepCount : undefined;

    this.metrics = this._createInitialMetrics();

    this.tierCounts = {
      l1: 0,
      l2: 0,
      l3: 0,
      l1ToL2: 0,
      l2ToL3: 0,
      l3Entries: 0,
      kernelSteps: 0,
      fullTreeScans: 0,
    };

    this.circuits = new Map();
  }

  _createInitialMetrics() {
    return {
      kernelSteps: 0,
      kernelDeltaCalls: 0,
      kernelFullCalls: 0,
      deltaBatches: 0,
      fullFallbacks: 0,
      fullCalls: 0,
      fieldOnlySkips: 0,
      geomOnlySkips: 0,
      originOnlyFlushes: 0,
      g0Hits: 0,
      g0Misses: 0,
      localLayouts: 0,
      instancesFlushed: 0,
      flushCount: 0,
      flushCalls: 0,
      syncFlushCount: 0,
      syncFlushReason: 0,
      lastSyncFlushReason: null,
      lastSyncFlushApi: null,
      syncFlushReasonCounts: Object.create(null),
      syncFlushReasonByCaller: Object.create(null),
      dedupedMarks: 0,
      reentrantFlushSkips: 0,
      marksDuringFlush: 0,
      flushLoopLimitHits: 0,
      loopLimitHits: 0,
      queueBatches: 0,
      batchCount: 0,
      needsFullFallbacks: 0,
      fullFailures: 0,
      l3Escalations: 0,
      circuitOpened: 0,
      buildDeltaCalls: 0,
      buildDeltaSkippedKernel: 0,
      kernelSkipNoOps: 0,
      coalescedWrites: 0,
      uncommittedOriginReads: 0,
      ancestorDirtyReads: 0,
      unresolvedLayoutResults: 0,
      localFullWithoutOps: 0,
      layoutExceptionsRecovered: 0,
      unrecoverableErrorsRequeued: 0,
      l3HandlerCalls: 0,
      l3SkipsPinned: 0,
      commitObserverErrors: 0,
    };
  }

  get kernelStepCount() {
    if (typeof this.session.kernelStepCount === 'number' && Number.isFinite(this.session.kernelStepCount)) {
      return this.session.kernelStepCount;
    }
    return this.metrics.kernelSteps;
  }

  registerInstance(spec) {
    if (!isObject(spec)) throw new TypeError('registerInstance: expected instance descriptor object');
    const instanceId = pick(spec, ['instanceId', 'id']);
    if (instanceId === undefined || instanceId === null) {
      throw new TypeError('registerInstance: instanceId is required');
    }
    if (this.records.has(instanceId) && spec.allowReplace !== true) {
      throw new Error(`registerInstance: duplicate instanceId ${String(instanceId)}`);
    }

    const templateId = pick(spec, ['templateId'], undefined);
    let relativeRects = spec.relativeRects !== undefined
      ? toF32Array(spec.relativeRects, 'relativeRects')
      : (spec.rects !== undefined ? toF32Array(spec.rects, 'rects') : new Float32Array(4));
    if (relativeRects.length === 0) relativeRects = new Float32Array(4);
    if (relativeRects.length % 4 !== 0) {
      throw new RangeError(`registerInstance: relativeRects length must be a multiple of 4, got ${relativeRects.length}`);
    }
    if (spec.cbW !== undefined || spec.cbWidth !== undefined) {
      assertFiniteNumber(spec.cbW !== undefined ? spec.cbW : spec.cbWidth, 'cbW');
    }
    if (spec.cbH !== undefined || spec.cbHeight !== undefined) {
      assertFiniteNumber(spec.cbH !== undefined ? spec.cbH : spec.cbHeight, 'cbH');
    }

    const originX = froundFinite(assertFiniteNumber(pick(spec, ['originX'], 0), 'originX'), 'originX');
    const originY = froundFinite(assertFiniteNumber(pick(spec, ['originY'], 0), 'originY'), 'originY');
    const width = spec.width !== undefined ? assertFiniteNumber(spec.width, 'width') : relativeRects[2];
    const height = spec.height !== undefined ? assertFiniteNumber(spec.height, 'height') : relativeRects[3];

    const parentInstanceId = pick(spec, ['parentInstanceId', 'parentId'], null);
    const cbW = spec.cbW !== undefined ? Number(spec.cbW) : (spec.cbWidth !== undefined ? Number(spec.cbWidth) : (this.viewport.initialized ? this.viewport.width : width));
    const cbH = spec.cbH !== undefined ? Number(spec.cbH) : (spec.cbHeight !== undefined ? Number(spec.cbHeight) : (this.viewport.initialized ? this.viewport.height : height));
    const textAdvancesKey = pick(spec, ['textAdvancesKey', 'advancesKey'], '');
    const metricsRev = spec.metricsRev !== undefined ? spec.metricsRev : (this.globalMetricsRev !== undefined ? this.globalMetricsRev : 0);
    const rootPx = spec.rootPx !== undefined ? assertFiniteNumber(Number(spec.rootPx), 'rootPx') : this.viewport.rootPx;
    const viewportKey = spec.viewportKey !== undefined ? spec.viewportKey : this.viewport.key;

    let nodeIds = spec.nodeIds ? Array.from(spec.nodeIds) : null;
    if (nodeIds) {
      const seenNodeIds = new Set();
      for (const nodeId of nodeIds) {
        if (nodeId === undefined || nodeId === null) {
          throw new TypeError('registerInstance: nodeIds must not contain null/undefined entries');
        }
        if (seenNodeIds.has(nodeId)) {
          throw new TypeError(`registerInstance: duplicate nodeId ${String(nodeId)}`);
        }
        seenNodeIds.add(nodeId);
      }
    }

    let supportsLocalLayout = spec.supportsLocalLayout;
    if (supportsLocalLayout === undefined) supportsLocalLayout = spec.canLocalLayout;
    if (supportsLocalLayout === undefined) supportsLocalLayout = spec.localLayout;
    if (supportsLocalLayout === undefined) supportsLocalLayout = true;
    supportsLocalLayout = Boolean(supportsLocalLayout);

    const hasLayoutBaseline = spec.hasLayoutBaseline !== undefined
      ? Boolean(spec.hasLayoutBaseline)
      : spec.initialized !== false;

    let initialBoxCoordSpace = spec.boxCoordSpace || this.defaultBoxCoordSpace;
    if (spec.boxesAreAbsolute === true) initialBoxCoordSpace = BOX_COORD_SCREEN_ABSOLUTE;

    const record = {
      instanceId,
      templateId,
      relativeRects,
      originX,
      originY,
      committedOriginX: originX,
      committedOriginY: originY,
      originDirty: false,
      width,
      height,
      cbW,
      cbH,
      textAdvancesKey,
      advancesKey: textAdvancesKey,
      metricsRev,
      rootPx,
      viewportKey,
      committedCbW: cbW,
      committedCbH: cbH,
      committedTextAdvancesKey: textAdvancesKey,
      committedMetricsRev: metricsRev,
      committedRootPx: rootPx,
      committedViewportKey: viewportKey,
      dirtyMask: 0,
      dirtyLevel: DIRTY_CLEAN,
      dirtyEpoch: 0,
      layoutEpoch: 0,
      pendingDeltaOps: [],
      _retainedFailedOps: [],
      pendingInvalidation: null,
      needsLayoutRetry: false,
      faulted: false,
      faultError: null,
      _opsContaminatedByFailure: false,
      generation: 1,
      geometryVersion: 0,
      committedGeometryVersion: 0,
      hasLayoutBaseline,
      g0Valid: spec.g0Valid !== undefined ? Boolean(spec.g0Valid) : hasLayoutBaseline,
      supportsLocalLayout,
      canLocalLayout: supportsLocalLayout,
      localLayout: supportsLocalLayout,
      parentInstanceId: parentInstanceId === undefined ? null : parentInstanceId,
      parentId: parentInstanceId === undefined ? null : parentInstanceId,
      depth: 0,
      insertionOrder: this._nextInsertionOrder++,
      dependsOn: new Set(Array.isArray(spec.dependsOn) ? spec.dependsOn : []),
      viewportDependencies: spec.viewportDependencies ? new Set(spec.viewportDependencies) : null,
      dependsOnViewport: spec.dependsOnViewport !== undefined ? Boolean(spec.dependsOnViewport) : true,
      dependsOnRootPx: spec.dependsOnRootPx !== undefined ? Boolean(spec.dependsOnRootPx) : true,
      dependsOnAdvances: spec.dependsOnAdvances !== undefined ? Boolean(spec.dependsOnAdvances) : true,
      dependsOnMetricsRev: spec.dependsOnMetricsRev !== undefined ? Boolean(spec.dependsOnMetricsRev) : true,
      cbFollowsViewport: spec.cbFollowsViewport === true || spec.cbMode === 'viewport',
      buildDeltaFn: typeof spec.buildDeltaFn === 'function' ? spec.buildDeltaFn : null,
      buildFullFn: typeof spec.buildFullFn === 'function' ? spec.buildFullFn : null,
      treeDescriptor: spec.treeDescriptor !== undefined ? spec.treeDescriptor : (spec.fullPayload !== undefined ? spec.fullPayload : null),
      treeKey: spec.treeKey !== undefined ? spec.treeKey : undefined,
      fullDescriptor: spec.fullDescriptor !== undefined ? spec.fullDescriptor : (spec.fullPayload !== undefined ? spec.fullPayload : undefined),
      nodeIds,
      localRectIndex: Number.isInteger(spec.localRectIndex) ? spec.localRectIndex : 0,
      boxCoordSpace: initialBoxCoordSpace,
      absoluteRects: new Float32Array(relativeRects.length),
      lastCommittedAbsRects: new Float32Array(relativeRects.length),
      lastCompare: null,
      lastResult: null,
      lastFlushReason: null,
      tier: 'L1',
      pinnedL3: false,
      l3FallbackPending: false,
      l3Reasons: [],
      l3Timestamps: [],
      lastL3Reason: null,
      fallbackCount: 0,
      l3Handler: typeof spec.l3Handler === 'function' ? spec.l3Handler : null,
      _extraG0Context: null,
    };

    const prevRecord = this.records.has(instanceId) ? this.records.get(instanceId) : null;
    const prevSnapshot = prevRecord ? {
      inLayoutQueue: this.layoutQueue.has(instanceId),
      inOriginQueue: this.originQueue.has(instanceId),
      inFieldQueue: this.fieldQueue.has(instanceId),
      inGeomQueue: this.geomQueue.has(instanceId),
      circuit: this.circuits.has(instanceId) ? this.circuits.get(instanceId) : undefined,
      hasCircuit: this.circuits.has(instanceId),
      geometry: this.geometryStore && typeof this.geometryStore.get === 'function'
        ? this.geometryStore.get(instanceId)
        : undefined,
      hasGeometry: this.geometryStore && typeof this.geometryStore.has === 'function'
        ? this.geometryStore.has(instanceId)
        : this.geometryStore && typeof this.geometryStore.get === 'function'
          ? this.geometryStore.get(instanceId) !== undefined
          : false,
    } : null;
    if (prevRecord) {
      if (this.sessionAdapter && typeof this.sessionAdapter.releaseTreeKeyFor === 'function') {
        try { this.sessionAdapter.releaseTreeKeyFor({ instanceId }); } catch {}
      }
      this.layoutQueue.delete(instanceId);
      this.originQueue.delete(instanceId);
      this.fieldQueue.delete(instanceId);
      this.geomQueue.delete(instanceId);
      this.circuits.delete(instanceId);
    }
    this.records.set(instanceId, record);
    try {
      this._recomputeDepths();
      if (this.sessionMode === 'm22' && this.sessionAdapter && typeof this.sessionAdapter.resolveTreeKey === 'function') {
        try {
          const resolvedKey = this.sessionAdapter.resolveTreeKey(record);
          if (resolvedKey && !record.treeKey) record.treeKey = resolvedKey;
        } catch {}
      }
      this.geometryStore.set(instanceId, record);
    } catch (err) {
      if (prevRecord) {
        this.records.set(instanceId, prevRecord);
        if (prevSnapshot.inLayoutQueue) this.layoutQueue.set(instanceId, true); else this.layoutQueue.delete(instanceId);
        if (prevSnapshot.inOriginQueue) this.originQueue.add(instanceId); else this.originQueue.delete(instanceId);
        if (prevSnapshot.inFieldQueue) this.fieldQueue.add(instanceId); else this.fieldQueue.delete(instanceId);
        if (prevSnapshot.inGeomQueue) this.geomQueue.add(instanceId); else this.geomQueue.delete(instanceId);
        if (prevSnapshot.hasCircuit) this.circuits.set(instanceId, prevSnapshot.circuit); else this.circuits.delete(instanceId);
        if (this.geometryStore && typeof this.geometryStore.set === 'function') {
          if (prevSnapshot.hasGeometry) {
            try { this.geometryStore.set(instanceId, prevSnapshot.geometry); } catch {}
          } else if (typeof this.geometryStore.delete === 'function') {
            try { this.geometryStore.delete(instanceId); } catch {}
          }
        }
      } else {
        this.records.delete(instanceId);
        this.circuits.delete(instanceId);
        if (this.geometryStore && typeof this.geometryStore.delete === 'function') {
          try { this.geometryStore.delete(instanceId); } catch {}
        }
      }
      try { this._recomputeDepths(); } catch { /* keep original error; restored graph was acyclic before */ }
      throw err;
    }
    try {
      this._writeAbsoluteInto(record);
    } catch (err) {
      if (prevRecord) {
        this.records.set(instanceId, prevRecord);
        if (prevSnapshot.inLayoutQueue) this.layoutQueue.set(instanceId, true); else this.layoutQueue.delete(instanceId);
        if (prevSnapshot.inOriginQueue) this.originQueue.add(instanceId); else this.originQueue.delete(instanceId);
        if (prevSnapshot.inFieldQueue) this.fieldQueue.add(instanceId); else this.fieldQueue.delete(instanceId);
        if (prevSnapshot.inGeomQueue) this.geomQueue.add(instanceId); else this.geomQueue.delete(instanceId);
        if (prevSnapshot.hasCircuit) this.circuits.set(instanceId, prevSnapshot.circuit); else this.circuits.delete(instanceId);
        if (this.geometryStore && typeof this.geometryStore.set === 'function') {
          if (prevSnapshot.hasGeometry) {
            try { this.geometryStore.set(instanceId, prevSnapshot.geometry); } catch {}
          } else if (typeof this.geometryStore.delete === 'function') {
            try { this.geometryStore.delete(instanceId); } catch {}
          }
        }
      } else {
        this.records.delete(instanceId);
        this.circuits.delete(instanceId);
        if (this.geometryStore && typeof this.geometryStore.delete === 'function') {
          try { this.geometryStore.delete(instanceId); } catch {}
        }
      }
      try { this._recomputeDepths(); } catch { /* keep original error; restored graph was acyclic before */ }
      throw err;
    }
    record.lastCommittedAbsRects.set(record.absoluteRects);
    this._invalidateDescendantOrigins(record);
    return record;
  }

  registerInstances(list) {
    return list.map((spec) => this.registerInstance(spec));
  }

  unregisterInstance(instanceId) {
    this._requireInstance(instanceId);
    if (this.sessionAdapter && typeof this.sessionAdapter.releaseTreeKeyFor === 'function') {
      try { this.sessionAdapter.releaseTreeKeyFor({ instanceId }); } catch {}
    }
    this.records.delete(instanceId);
    this.layoutQueue.delete(instanceId);
    this.originQueue.delete(instanceId);
    this.fieldQueue.delete(instanceId);
    this.geomQueue.delete(instanceId);
    this.circuits.delete(instanceId);
    if (this.geometryStore && typeof this.geometryStore.delete === 'function') {
      this.geometryStore.delete(instanceId);
    }
    this._recomputeDepths();
    this._invalidateDescendantOrigins(null, instanceId);
  }

  _invalidateDescendantOrigins(ancestor, removedInstanceId = undefined) {
    for (const item of this.records.values()) {
      if (ancestor) {
        if (item === ancestor || !this._isDescendantOf(item, ancestor)) continue;
      } else if (item.parentInstanceId !== removedInstanceId && !this._hasMissingAncestor(item, removedInstanceId)) {
        continue;
      }
      item.originDirty = true;
      item.dirtyEpoch += 1;
      this.originQueue.add(item.instanceId);
      if (item.dirtyLevel < DIRTY_LAYOUT) this._syncDirtyLevel(item);
      if (this.flushing) this.metrics.marksDuringFlush += 1;
    }
  }

  _hasMissingAncestor(candidate, missingInstanceId) {
    let current = candidate;
    const seen = new Set();
    while (current) {
      if (seen.has(current.instanceId)) return false;
      seen.add(current.instanceId);
      const parentId = current.parentInstanceId;
      if (parentId === missingInstanceId) return true;
      if (parentId == null || !this.records.has(parentId)) return false;
      current = this.records.get(parentId);
    }
    return false;
  }

  setParent(instanceId, parentInstanceId) {
    const record = this._requireInstance(instanceId);
    const nextParent = parentInstanceId === undefined ? null : parentInstanceId;
    const prevParent = record.parentInstanceId;
    const prevParentId = record.parentId;
    record.parentInstanceId = nextParent;
    record.parentId = nextParent;
    try {
      this._recomputeDepths();
    } catch (err) {
      record.parentInstanceId = prevParent;
      record.parentId = prevParentId;
      this._recomputeDepths();
      throw err;
    }
    for (const item of this.records.values()) {
      if (item === record || this._isDescendantOf(item, record)) {
        item.originDirty = true;
        item.dirtyEpoch += 1;
        this.originQueue.add(item.instanceId);
        if (item.dirtyLevel < DIRTY_LAYOUT) this._syncDirtyLevel(item);
        if (this.flushing) this.metrics.marksDuringFlush += 1;
      }
    }
    return record;
  }

  _isDescendantOf(candidate, ancestor) {
    let current = candidate.parentInstanceId != null ? this.records.get(candidate.parentInstanceId) : null;
    const seen = new Set();
    while (current) {
      if (current === ancestor || seen.has(current.instanceId)) return current === ancestor;
      seen.add(current.instanceId);
      current = current.parentInstanceId != null ? this.records.get(current.parentInstanceId) : null;
    }
    return false;
  }

  getInstance(instanceId) {
    return this._requireInstance(instanceId);
  }

  getInstanceRecord(instanceId) {
    return this._requireInstance(instanceId);
  }

  _requireInstance(instanceId) {
    const record = this.records.get(instanceId);
    if (!record) throw new Error(`LayoutScheduler: unknown instanceId ${String(instanceId)}`);
    return record;
  }

  _recomputeDepths() {
    for (const record of this.records.values()) {
      let depth = 0;
      let current = record;
      const seen = new Set([record.instanceId]);
      while (current && current.parentInstanceId != null && this.records.has(current.parentInstanceId)) {
        depth += 1;
        if (seen.has(current.parentInstanceId) || depth > 10000) {
          throw new Error(`LayoutScheduler: parent cycle detected at instance ${String(record.instanceId)}`);
        }
        seen.add(current.parentInstanceId);
        current = this.records.get(current.parentInstanceId);
      }
      record.depth = depth;
      record.treeDepth = depth;
    }
  }

  _computeEffectiveOrigin(record) {
    let ox = record.originX;
    let oy = record.originY;
    let current = record;
    const seen = new Set([record.instanceId]);
    while (current.parentInstanceId != null && this.records.has(current.parentInstanceId)) {
      if (seen.has(current.parentInstanceId)) break;
      seen.add(current.parentInstanceId);
      const parent = this.records.get(current.parentInstanceId);
      ox = Math.fround(ox + parent.originX);
      oy = Math.fround(oy + parent.originY);
      current = parent;
    }
    return { x: ox, y: oy };
  }

  _hasUncommittedOriginChain(record, includeSelf = true) {
    let current = includeSelf ? record : (record.parentInstanceId != null ? this.records.get(record.parentInstanceId) : null);
    const seen = new Set();
    while (current) {
      if (seen.has(current.instanceId)) return false;
      seen.add(current.instanceId);
      if (current.originDirty) return true;
      current = current.parentInstanceId != null ? this.records.get(current.parentInstanceId) : null;
    }
    return false;
  }

  _hasDirtyChainAtLeast(record, minLevel, includeSelf = true) {
    let current = includeSelf ? record : (record.parentInstanceId != null ? this.records.get(record.parentInstanceId) : null);
    const seen = new Set();
    while (current) {
      if (seen.has(current.instanceId)) return false;
      seen.add(current.instanceId);
      if (current.dirtyLevel >= minLevel) return true;
      current = current.parentInstanceId != null ? this.records.get(current.parentInstanceId) : null;
    }
    return false;
  }

  _syncDirtyLevel(record) {
    record.dirtyLevel = levelFromMask(record.dirtyMask);
    return record.dirtyLevel;
  }

  _validateContextPatch(patch) {
    if (!isObject(patch)) return;
    if (hasOwn(patch, 'cbW') || hasOwn(patch, 'cbWidth')) assertFiniteNumber(Number(pick(patch, ['cbW', 'cbWidth'])), 'cbW');
    if (hasOwn(patch, 'cbH') || hasOwn(patch, 'cbHeight')) assertFiniteNumber(Number(pick(patch, ['cbH', 'cbHeight'])), 'cbH');
    if (hasOwn(patch, 'rootPx')) assertFiniteNumber(Number(patch.rootPx), 'rootPx');
  }

  markStyleChange(instanceId, change = {}) {
    if (!isObject(change)) throw new TypeError('markStyleChange: change must be an object');
    const record = this._requireInstance(instanceId);
    let kind = normalizeKind(change.kind === undefined ? 'layout' : change.kind);
    const ops = change.ops === undefined ? null : change.ops;

    if (kind === 'layout' && change.forceLayout !== true && allPaintOnlyProps(ops)) {
      kind = 'field';
    }

    this._validateContextPatch(change);
    if (isPlainObject(change.context)) this._validateContextPatch(change.context);
    if (isPlainObject(change.patch)) this._validateContextPatch(change.patch);
    this._applyContextFields(record, change);
    if (isPlainObject(change.context)) {
      this._applyContextFields(record, change.context);
      if (change.context.geometryUnchanged === true || change.context.geometryChanged === false) change = Object.assign({}, change, { geometryUnchanged: true });
    }
    if (isPlainObject(change.patch)) this._applyContextFields(record, change.patch);
    if (isPlainObject(change.g0Context)) {
      record._extraG0Context = Object.assign({}, record._extraG0Context || {}, change.g0Context);
    }
    const geometryUnchangedExplicit = kind === 'offset'
      || change.geometryUnchanged === true
      || (change.g0Context && change.g0Context.geometryUnchanged === true);
    const wasKernelLayoutQueued = (record.dirtyMask & MASK_LAYOUT) !== 0 && record._layoutRequiresKernel === true;

    if (kind === 'field') {
      const wasAlreadyField = (record.dirtyMask & MASK_FIELD) !== 0 && this.fieldQueue.has(record.instanceId);
      record.dirtyMask |= MASK_FIELD;
      this.fieldQueue.add(record.instanceId);
      if (wasAlreadyField) this.metrics.dedupedMarks += 1;
      record.dirtyEpoch += 1;
      if (this.flushing) this.metrics.marksDuringFlush += 1;
      this._syncDirtyLevel(record);
      return record.dirtyLevel;
    }

    if (kind === 'geom') {
      const alreadyGeom = (record.dirtyMask & MASK_GEOM) !== 0 && this.geomQueue.has(record.instanceId);
      record.dirtyMask |= MASK_GEOM;
      this.geomQueue.add(record.instanceId);
      if (alreadyGeom) this.metrics.dedupedMarks += 1;
      record.dirtyEpoch += 1;
      if (this.flushing) this.metrics.marksDuringFlush += 1;
      this._syncDirtyLevel(record);
      return record.dirtyLevel;
    }

    if (record.l3FallbackPending) {
      record.l3FallbackPending = false;
      record.needsLayoutRetry = false;
    }
    record.faulted = false;
    record.faultError = null;
    record._retainedFailedOps = [];
    record._opsContaminatedByFailure = false;

    const alreadyLayout = (record.dirtyMask & MASK_LAYOUT) !== 0 && this.layoutQueue.has(record.instanceId);
    record.dirtyMask |= MASK_LAYOUT;
    record.dirtyLevel = DIRTY_LAYOUT;
    if (alreadyLayout) {
      this.metrics.dedupedMarks += 1;
      this.metrics.coalescedWrites += 1;
    }
    this.layoutQueue.set(record.instanceId, true);
    record.needsLayoutRetry = false;
    if (this.flushing) this.metrics.marksDuringFlush += 1;
    record.dirtyEpoch += 1;
    record.layoutEpoch += 1;

    if (geometryUnchangedExplicit && !wasKernelLayoutQueued) {
      record._explicitG0Pending = true;
      record._layoutRequiresKernel = false;
    } else {
      record._explicitG0Pending = false;
      record._layoutRequiresKernel = true;
    }

    if (ops != null) {
      const incoming = Array.isArray(ops)
        ? ops.slice()
        : (isObject(ops) && Array.isArray(ops.ops) ? ops.ops.slice() : [ops]);
      if (record._opsContaminatedByFailure) {
        record.pendingDeltaOps = incoming;
        record._opsContaminatedByFailure = false;
      } else {
        record.pendingDeltaOps.push(...incoming);
      }
    }
    return record.dirtyLevel;
  }

  markLayout(instanceId, ops = null, extra = {}) {
    const record = this._requireInstance(instanceId);
    record._retainedFailedOps = [];
    if (ops == null && !hasOwn(extra, 'ops')) {
      if (record.faulted) {
        record.pendingDeltaOps = [];
        record.pendingInvalidation = null;
      }
    }
    record._opsContaminatedByFailure = false;
    return this.markStyleChange(instanceId, Object.assign({}, extra, { kind: 'layout', ops }));
  }

  markOffsetChange(instanceId, context = {}) {
    return this.markStyleChange(instanceId, Object.assign({}, context, { kind: 'offset', geometryUnchanged: true }));
  }

  markField(instanceId) {
    return this.markStyleChange(instanceId, { kind: 'field' });
  }

  markGeomChange(instanceId) {
    return this.markStyleChange(instanceId, { kind: 'geom' });
  }

  setDependencies(instanceId, context = {}) {
    const record = this._requireInstance(instanceId);
    this._validateContextPatch(context);
    this._applyContextFields(record, context);
    return record;
  }

  updateInstanceContext(instanceId, context = {}) {
    return this.setDependencies(instanceId, context);
  }

  _applyContextFields(record, patch) {
    if (hasOwn(patch, 'cbW') || hasOwn(patch, 'cbWidth')) {
      const val = Number(pick(patch, ['cbW', 'cbWidth']));
      if (!sameValue(record.cbW, val)) {
        record.cbW = val;
        record.generation += 1;
      }
    }
    if (hasOwn(patch, 'cbH') || hasOwn(patch, 'cbHeight')) {
      const val = Number(pick(patch, ['cbH', 'cbHeight']));
      if (!sameValue(record.cbH, val)) {
        record.cbH = val;
        record.generation += 1;
      }
    }
    if (hasOwn(patch, 'textAdvancesKey') || hasOwn(patch, 'advancesKey')) {
      const val = pick(patch, ['textAdvancesKey', 'advancesKey']);
      if (!sameValue(record.textAdvancesKey, val)) {
        record.textAdvancesKey = val;
        record.advancesKey = val;
        record.generation += 1;
      }
    }
    if (hasOwn(patch, 'metricsRev')) {
      if (!sameValue(record.metricsRev, patch.metricsRev)) {
        record.metricsRev = patch.metricsRev;
        record.generation += 1;
      }
    }
    if (hasOwn(patch, 'rootPx')) {
      const val = Number(patch.rootPx);
      if (!sameValue(record.rootPx, val)) {
        record.rootPx = val;
        record.generation += 1;
      }
    }
    if (hasOwn(patch, 'supportsLocalLayout')) {
      record.supportsLocalLayout = Boolean(patch.supportsLocalLayout);
      record.canLocalLayout = record.supportsLocalLayout;
      record.localLayout = record.supportsLocalLayout;
    }
    if (hasOwn(patch, 'dependsOnViewport')) record.dependsOnViewport = Boolean(patch.dependsOnViewport);
    if (hasOwn(patch, 'cbFollowsViewport')) record.cbFollowsViewport = Boolean(patch.cbFollowsViewport);
  }

  invalidateG0(instanceId) {
    const record = this._requireInstance(instanceId);
    record.g0Valid = false;
    record.geometryVersion += 1;
    return record;
  }

  markDirty(instanceId, level = DIRTY_LAYOUT, ops = null) {
    if (level === 'field' || level === DIRTY_FIELD) return this.markStyleChange(instanceId, { kind: 'field' });
    if (level === 'geom' || level === DIRTY_GEOM) return this.markStyleChange(instanceId, { kind: 'geom' });
    if (level === 'layout' || level === DIRTY_LAYOUT) return this.markStyleChange(instanceId, { kind: 'layout', ops });
    if (level === 'paint' || level === 'paint-only') return this.markStyleChange(instanceId, { kind: 'field' });
    // Legacy cross-module trap (see contracts/dirty.mjs): raw DIRTY_MASK.FIELD (4)
    // is not a DIRTY_LEVEL; preserve its historical escalation to LAYOUT.
    if (level === 4) return this.markStyleChange(instanceId, { kind: 'layout', ops });
    throw new TypeError(`markDirty: unsupported dirty level ${String(level)}`);
  }

  setOrigin(instanceId, x, y) {
    const record = this._requireInstance(instanceId);
    assertFiniteNumber(x, 'setOrigin.x');
    assertFiniteNumber(y, 'setOrigin.y');
    const nextX = froundFinite(x, 'setOrigin.x');
    const nextY = froundFinite(y, 'setOrigin.y');
    if ((record.originX === nextX) && (record.originY === nextY)) return false;
    record.originX = nextX;
    record.originY = nextY;
    record.originDirty = true;
    record.dirtyEpoch += 1;
    if (this.flushing) this.metrics.marksDuringFlush += 1;
    this.originQueue.add(record.instanceId);
    return true;
  }

  setViewport(viewportW, viewportH, rootPx = this.viewport.rootPx, options = {}) {
    if (isObject(viewportW)) {
      const obj = viewportW;
      options = isPlainObject(viewportH) ? viewportH : (isPlainObject(rootPx) ? rootPx : {});
      viewportW = pick(obj, ['width', 'w', 'viewportW']);
      viewportH = pick(obj, ['height', 'h', 'viewportH']);
      rootPx = options.rootPx !== undefined ? options.rootPx : (obj.rootPx !== undefined ? obj.rootPx : this.viewport.rootPx);
      options = Object.assign({}, obj, options);
    }
    assertFiniteNumber(viewportW, 'setViewport.viewportW');
    assertFiniteNumber(viewportH, 'setViewport.viewportH');
    if (viewportW < 0 || viewportH < 0) {
      throw new RangeError(`setViewport: viewport size must be non-negative, got ${viewportW}x${viewportH}`);
    }
    assertFiniteNumber(rootPx, 'setViewport.rootPx');

    const dpr = options.dpr !== undefined ? assertFiniteNumber(options.dpr, 'setViewport.dpr') : this.viewport.dpr;
    const nextKey = options.viewportKey !== undefined ? options.viewportKey : `${viewportW}x${viewportH}@${dpr}`;
    const metricsRevChanged = options.metricsRev !== undefined && !sameValue(options.metricsRev, this.globalMetricsRev);
    if (options.metricsRev !== undefined) this.globalMetricsRev = options.metricsRev;

    const changed = !this.viewport.initialized
      || this.viewport.width !== viewportW
      || this.viewport.height !== viewportH
      || this.viewport.dpr !== dpr
      || this.viewport.rootPx !== rootPx
      || !sameValue(this.viewport.key, nextKey)
      || metricsRevChanged;

    if (!changed) {
      return { changed: false, generation: this.viewport.generation, viewportKey: this.viewport.key, invalidated: 0 };
    }

    const prevRootPx = this.viewport.rootPx;
    this.viewport.width = viewportW;
    this.viewport.height = viewportH;
    this.viewport.dpr = dpr;
    this.viewport.rootPx = rootPx;
    this.viewport.key = nextKey;
    this.viewport.generation += 1;
    this.viewport.initialized = true;
    this.generation += 1;

    const queueInvalidations = options.deferInvalidation !== true;
    let invalidated = 0;

    for (const record of this.records.values()) {
      record.viewportKey = nextKey;
      record.generation += 1;
      if (record.dependsOnRootPx) record.rootPx = rootPx;
      if (record.cbFollowsViewport) {
        record.cbW = viewportW;
        record.cbH = viewportH;
      }
      if (metricsRevChanged && record.dependsOnMetricsRev) record.metricsRev = options.metricsRev;

      const vpDeps = record.viewportDependencies;
      const dependsOnVp = record.dependsOnViewport && (!vpDeps || vpDeps.has('viewport'));
      const dependsOnRoot = record.dependsOnRootPx && !sameValue(rootPx, prevRootPx) && (!vpDeps || vpDeps.has('rem') || vpDeps.has('rootPx'));
      const dependsOnCb = record.cbFollowsViewport || (vpDeps && (vpDeps.has('cbW') || vpDeps.has('cbH')));
      const mustInvalidate = !record.pinnedL3 && (options.invalidateAll === true || dependsOnVp || dependsOnRoot || dependsOnCb || (metricsRevChanged && record.dependsOnMetricsRev));

      if (mustInvalidate) {
        record.dirtyMask |= MASK_LAYOUT;
        record.dirtyLevel = DIRTY_LAYOUT;
        record.needsLayoutRetry = false;
        record.dirtyEpoch += 1;
        record.layoutEpoch += 1;
        this.layoutQueue.set(record.instanceId, true);
        record.pendingInvalidation = record.pendingInvalidation || 'viewport';
        if (queueInvalidations) invalidated += 1;
      } else if (!record.originDirty && record.dirtyLevel === DIRTY_CLEAN) {
        this._writeAbsoluteInto(record);
        record.committedViewportKey = record.dependsOnViewport ? record.committedViewportKey : nextKey;
      }
    }

    return {
      changed: true,
      generation: this.viewport.generation,
      globalGeneration: this.generation,
      viewportKey: nextKey,
      invalidated,
    };
  }

  setRootPx(rootPx) {
    return this.setViewport(this.viewport.width, this.viewport.height, rootPx);
  }

  setMetricsRev(metricsRev) {
    if (sameValue(metricsRev, this.globalMetricsRev)) return false;
    this.globalMetricsRev = metricsRev;
    this.generation += 1;
    for (const record of this.records.values()) {
      if (!record.dependsOnMetricsRev || record.pinnedL3) continue;
      record.metricsRev = metricsRev;
      record.generation += 1;
      record.dirtyMask |= MASK_LAYOUT;
      record.dirtyLevel = DIRTY_LAYOUT;
      record.dirtyEpoch += 1;
      record.layoutEpoch += 1;
      this.layoutQueue.set(record.instanceId, true);
      record.pendingInvalidation = record.pendingInvalidation || 'metricsRev';
    }
    return true;
  }

  canUseG0(instanceOrId, context = {}) {
    const record = isObject(instanceOrId) && instanceOrId.relativeRects
      ? instanceOrId
      : this._requireInstance(instanceOrId);
    if (!record) return false;
    if (record.pinnedL3 || !record.supportsLocalLayout) return false;
    if (!record.hasLayoutBaseline || record.g0Valid === false) return false;
    if (this._hasDirtyChainAtLeast(record, DIRTY_LAYOUT, false)) return false;
    if (this._hasUncommittedOriginChain(record, false) && context.allowAncestorOriginOffset !== true) return false;
    const extra = Object.assign({}, record._extraG0Context || {}, context);
    return this.canUseG0Fn(record, extra, this.viewport);
  }

  beginBatch() {
    this.batchDepth += 1;
    return this.flushInhibitTokenAfterBegin();
  }

  flushInhibitTokenAfterBegin() {
    let active = true;
    return {
      end: (options = {}) => {
        if (!active) return this.batchDepth;
        active = false;
        return this.endBatch(options);
      },
      release: (options = {}) => {
        if (!active) return this.batchDepth;
        active = false;
        return this.endBatch(options);
      },
      dispose: () => {
        if (!active) return this.batchDepth;
        active = false;
        return this.endBatch({ flush: true });
      },
      get active() { return active; },
    };
  }

  endBatch(options = {}) {
    if (this.batchDepth <= 0) throw new Error('LayoutScheduler.endBatch: no matching beginBatch');
    this.batchDepth -= 1;
    if (this.batchDepth === 0) {
      this.metrics.queueBatches += 1;
      this.metrics.batchCount = this.metrics.queueBatches;
      if (options.flush !== false) this.flush(options.reason || 'batch-end');
    }
    return this.batchDepth;
  }

  batch(fn, options = {}) {
    if (typeof fn !== 'function') throw new TypeError('LayoutScheduler.batch: fn must be a function');
    this.beginBatch();
    let result;
    let failed = false;
    let error;
    try {
      result = fn();
    } catch (err) {
      failed = true;
      error = err;
    }
    if (failed) {
      this.endBatch({ flush: false });
      throw error;
    }
    this.endBatch({ flush: options.flush !== false, reason: options.reason || 'batch-end' });
    return result;
  }

  flushInhibitToken() {
    return this.beginBatch();
  }

  queueTransaction(tokenOrOptions = {}, maybeOptions = {}) {
    if (typeof tokenOrOptions === 'function') return this.batch(tokenOrOptions, maybeOptions);
    if (isObject(tokenOrOptions) && typeof tokenOrOptions.end === 'function') {
      tokenOrOptions.end(maybeOptions);
      return undefined;
    }
    return this.flushInhibitToken();
  }

  beginTransaction() {
    return this.flushInhibitToken();
  }

  endTransaction(options = {}) {
    return this.endBatch(options);
  }

  _peekOrderedBatchItems(includeFaulted = false) {
    const layoutItems = [];
    for (const id of this.layoutQueue.keys()) {
      const record = this.records.get(id);
      if (record && (record.dirtyMask & MASK_LAYOUT) !== 0 && !record.needsLayoutRetry
        && (!record.faulted || includeFaulted)) {
        layoutItems.push(record);
      }
    }
    layoutItems.sort(compareByDepthThenInsertion);

    const inLayout = new Set(layoutItems.map((r) => r.instanceId));
    const originItems = [];
    for (const id of this.originQueue) {
      const record = this.records.get(id);
      if (!record || inLayout.has(id)) continue;
      if (!record.faulted && !record.needsLayoutRetry && (record.dirtyMask & MASK_LAYOUT) !== 0) continue;
      if (record.originDirty) originItems.push(record);
    }
    originItems.sort(compareByDepthThenInsertion);

    const inOrigin = new Set(originItems.map((r) => r.instanceId));
    const geomItems = [];
    for (const id of this.geomQueue) {
      const record = this.records.get(id);
      if (!record || inLayout.has(id) || inOrigin.has(id)) continue;
      if (record.faulted && !includeFaulted) continue;
      if ((record.dirtyMask & MASK_GEOM) !== 0) geomItems.push(record);
    }
    geomItems.sort(compareByDepthThenInsertion);

    const inGeom = new Set(geomItems.map((r) => r.instanceId));
    const fieldItems = [];
    for (const id of this.fieldQueue) {
      const record = this.records.get(id);
      if (!record || inLayout.has(id) || inOrigin.has(id) || inGeom.has(id)) continue;
      if (record.faulted && !includeFaulted) continue;
      if ((record.dirtyMask & MASK_FIELD) !== 0) fieldItems.push(record);
    }
    fieldItems.sort(compareByDepthThenInsertion);

    return { layoutItems, originItems, fieldItems, geomItems };
  }

  flush(reason = 'explicit', internalOptions = {}) {
    if (typeof reason !== 'string') reason = String(reason);
    if (this.flushing) {
      this.metrics.reentrantFlushSkips += 1;
      return this._flushSummary(reason, 0, 0, true, false, 0, 0);
    }

    const tolerateOtherErrors = internalOptions.tolerateOtherErrorsForId !== undefined;
    const targetId = internalOptions.tolerateOtherErrorsForId;
    const includeFaulted = internalOptions.includeFaulted === true;
    const failedInstanceIds = [];
    let firstError = null;
    const deferErrorsToEnd = internalOptions.deferErrorsToEnd !== false;

    this.flushing = true;
    this.flushCalls += 1;
    this.metrics.flushCalls = this.flushCalls;
    let iterations = 0;
    let processed = 0;
    let loopLimitReached = false;
    const deltaBefore = this.metrics.kernelDeltaCalls;
    const fullBefore = this.metrics.fullCalls;

    try {
      while (true) {
        this._pruneStaleQueues();
        const batch = this._peekOrderedBatchItems(includeFaulted);
        const hasAny = batch.layoutItems.length > 0 || batch.originItems.length > 0
          || batch.fieldItems.length > 0 || batch.geomItems.length > 0;
        if (!hasAny) break;

        if (iterations >= this.maxFlushIterations) {
          loopLimitReached = true;
          this.metrics.flushLoopLimitHits += 1;
          this.metrics.loopLimitHits = this.metrics.flushLoopLimitHits;
          break;
        }
        iterations += 1;

        const runItem = (queueSet, record, fn) => {
          if (!queueSet.has(record.instanceId)) return;
          queueSet.delete(record.instanceId);
          try {
            fn();
            processed += 1;
          } catch (err) {
            if (!firstError) firstError = err;
            failedInstanceIds.push(record.instanceId);
            this.metrics.unrecoverableErrorsRequeued += 1;
            record.faulted = true;
            record.faultError = err;
            if (err && err.layoutFaultedDiscardOps === true) {
              record._opsContaminatedByFailure = false;
              record.pendingDeltaOps = record.pendingDeltaOps.slice();
            }
            this._restoreSingleRecordToQueues(record);
            if (!deferErrorsToEnd) throw err;
          }
        };

        for (const record of batch.fieldItems) {
          runItem(this.fieldQueue, record, () => this._processFieldOnly(record, reason));
        }
        for (const record of batch.geomItems) {
          runItem(this.geomQueue, record, () => this._processGeomOnly(record, reason));
        }
        for (const record of batch.originItems) {
          runItem(this.originQueue, record, () => this._processOriginOnly(record, reason));
        }
        for (const record of batch.layoutItems) {
          runItem(this.layoutQueue, record, () => this._processLayoutRecord(record, reason));
        }
        this._refreshCleanAbsoluteRects();

        if (!deferErrorsToEnd && firstError) break;
      }

      if (iterations > 0) {
        this.lastCommitGeneration = ++this.generation;
        this.flushCount += 1;
        this.metrics.flushCount = this.flushCount;
      }

      if (firstError) {
        if (tolerateOtherErrors) {
          const targetFailed = failedInstanceIds.includes(targetId);
          if (targetFailed) throw firstError;
          this.lastFlushError = firstError;
        } else {
          throw firstError;
        }
      }
    } finally {
      this.flushing = false;
    }

    const summary = this._flushSummary(
      reason,
      iterations,
      processed,
      false,
      loopLimitReached,
      this.metrics.kernelDeltaCalls - deltaBefore,
      this.metrics.fullCalls - fullBefore,
    );
    summary.failedInstanceIds = failedInstanceIds;
    return summary;
  }

  _restoreSingleRecordToQueues(record) {
    if (!this.records.has(record.instanceId)) return;
    if (record.originDirty) this.originQueue.add(record.instanceId);
    if ((record.dirtyMask & MASK_LAYOUT) !== 0 && !record.needsLayoutRetry) {
      this.layoutQueue.set(record.instanceId, true);
    } else if ((record.dirtyMask & MASK_FIELD) !== 0) {
      this.fieldQueue.add(record.instanceId);
    }
    if ((record.dirtyMask & MASK_GEOM) !== 0) {
      this.geomQueue.add(record.instanceId);
    }
    this._syncDirtyLevel(record);
  }

  retryFaulted(instanceId, options = {}) {
    const record = this._requireInstance(instanceId);
    record.faulted = false;
    record.faultError = null;
    record.needsLayoutRetry = false;
    if (options.resetOps === false) {
      if (record._retainedFailedOps && record._retainedFailedOps.length > 0) {
        record.pendingDeltaOps = record._retainedFailedOps.concat(record.pendingDeltaOps);
      }
    } else {
      record.pendingDeltaOps = [];
      record.pendingInvalidation = null;
    }
    record._retainedFailedOps = [];
    record._opsContaminatedByFailure = false;
    if (options.flush === true || options.markDirty === true) {
      record.dirtyMask |= MASK_LAYOUT;
      record.dirtyLevel = DIRTY_LAYOUT;
      this.layoutQueue.set(record.instanceId, true);
      this._syncDirtyLevel(record);
      if (options.flush === true) this.flush('retry-faulted');
    }
    return record;
  }

  _pruneStaleQueues() {
    for (const id of this.layoutQueue.keys()) {
      const record = this.records.get(id);
      if (!record || (record.dirtyMask & MASK_LAYOUT) === 0 || record.needsLayoutRetry) this.layoutQueue.delete(id);
    }
    for (const id of this.fieldQueue) {
      const record = this.records.get(id);
      if (!record || (record.dirtyMask & MASK_FIELD) === 0) this.fieldQueue.delete(id);
    }
    for (const id of this.geomQueue) {
      const record = this.records.get(id);
      if (!record || (record.dirtyMask & MASK_GEOM) === 0) this.geomQueue.delete(id);
    }
    for (const id of this.originQueue) {
      const record = this.records.get(id);
      if (!record || !record.originDirty) this.originQueue.delete(id);
    }
  }

  _restoreUnprocessedBatch(items) {
    for (const record of items) {
      if (record.dirtyMask === 0 && !record.originDirty) continue;
      if ((record.dirtyMask & MASK_LAYOUT) !== 0 && !record.needsLayoutRetry) {
        this.layoutQueue.set(record.instanceId, true);
      }
      if ((record.dirtyMask & MASK_FIELD) !== 0) this.fieldQueue.add(record.instanceId);
      if ((record.dirtyMask & MASK_GEOM) !== 0) this.geomQueue.add(record.instanceId);
      if (record.originDirty) this.originQueue.add(record.instanceId);
      this._syncDirtyLevel(record);
    }
  }

  _flushSummary(reason, iterations, processed, reentrant, loopLimitReached, deltaCalls = 0, fullCalls = 0) {
    return {
      reason,
      reentrant,
      iterations,
      processed,
      loopLimitReached,
      kernelCalls: deltaCalls + fullCalls,
      kernelDeltaCalls: this.metrics.kernelDeltaCalls,
      kernelSteps: this.metrics.kernelSteps,
      deltaBatches: this.metrics.deltaBatches,
      fullFallbacks: this.metrics.fullFallbacks,
      syncFlushCount: this.metrics.syncFlushCount,
      metrics: this.getMetricsSnapshot(),
    };
  }

  _refreshCleanAbsoluteRects() {
    for (const record of this.records.values()) {
      if (record.dirtyMask === 0 && !record.originDirty && !this.layoutQueue.has(record.instanceId)) {
        this._writeAbsoluteInto(record);
        record.committedOriginX = record.originX;
        record.committedOriginY = record.originY;
        record.lastCommittedAbsRects.set(record.absoluteRects);
      }
    }
  }

  _processFieldOnly(record, reason) {
    const startFieldEpoch = record.dirtyEpoch;
    this._writeAbsoluteInto(record);
    this.metrics.fieldOnlySkips += 1;
    this.tierCounts.l1 += 1;
    record.lastFlushReason = reason;
    this._emitCommit(record, { kind: 'field', tier: 'L1', reason, kernelSteps: 0 });
    if (record.dirtyEpoch === startFieldEpoch) record.dirtyMask &= ~MASK_FIELD;
    this._finishNonLayoutItem(record, startFieldEpoch, false);
    this._syncDirtyLevel(record);
  }

  _processGeomOnly(record, reason) {
    const startGeomEpoch = record.dirtyEpoch;
    this._writeAbsoluteInto(record);
    this.metrics.geomOnlySkips += 1;
    this.tierCounts.l1 += 1;
    record.lastCommittedAbsRects.set(record.absoluteRects);
    record.lastFlushReason = reason;
    this._emitCommit(record, { kind: 'geom', tier: 'GEOM', reason, kernelSteps: 0 });
    if (record.dirtyEpoch === startGeomEpoch) record.dirtyMask &= ~MASK_GEOM;
    this._finishNonLayoutItem(record, startGeomEpoch, false);
    this._syncDirtyLevel(record);
  }

  _processOriginOnly(record, reason) {
    const prevAbs = new Float32Array(record.absoluteRects);
    const retryPending = record.needsLayoutRetry === true && (record.dirtyMask & MASK_LAYOUT) !== 0;
    this._writeAbsoluteInto(record);
    record.originDirty = false;
    record.committedOriginX = record.originX;
    record.committedOriginY = record.originY;

    if (!retryPending) record.dirtyMask &= ~MASK_GEOM;
    this.metrics.originOnlyFlushes += 1;
    this.tierCounts.l1 += 1;
    const diff = compareRects(prevAbs, record.absoluteRects);
    record.lastCompare = diff;
    record.lastCommittedAbsRects.set(record.absoluteRects);
    record.lastFlushReason = reason;

    this._emitCommit(record, { kind: 'origin', tier: 'G0', reason, kernelSteps: 0, diff });
    this._syncDirtyLevel(record);
    if (!retryPending && (record.dirtyMask & MASK_GEOM) !== 0) this.geomQueue.add(record.instanceId);
  }

  _finishNonLayoutItem(record, startEpoch, clearOrigin) {
    if (record.dirtyEpoch === startEpoch) {
      this._syncDirtyLevel(record);
      if (clearOrigin) {
        record.originDirty = false;
        this.originQueue.delete(record.instanceId);
      }
      return;
    }
    this._syncDirtyLevel(record);
    if ((record.dirtyMask & MASK_FIELD) !== 0) this.fieldQueue.add(record.instanceId);
    if ((record.dirtyMask & MASK_GEOM) !== 0) this.geomQueue.add(record.instanceId);
    if (record.originDirty) this.originQueue.add(record.instanceId);
  }

  _noteCommitObserverError(record, err) {
    this.metrics.commitObserverErrors += 1;
    // Sticky-first: only the first observer error since init/reset is retained
    // on the scheduler; the per-record field below always tracks the latest.
    if (this.lastCommitObserverError == null) this.lastCommitObserverError = err;
    record._lastCommitObserverError = err;
  }

  _writeAbsoluteInto(record) {
    const eff = this._computeEffectiveOrigin(record);
    const n = record.relativeRects.length;
    const next = new Float32Array(n);
    for (let i = 0; i < n; i += 4) {
      next[i] = froundFinite(record.relativeRects[i] + eff.x, `absoluteRects[${i}] (float32 overflow)`);
      next[i + 1] = froundFinite(record.relativeRects[i + 1] + eff.y, `absoluteRects[${i + 1}] (float32 overflow)`);
      next[i + 2] = record.relativeRects[i + 2];
      next[i + 3] = record.relativeRects[i + 3];
    }
    record.absoluteRects = next;
  }

  _processLayoutRecord(record, reason) {
    if (record.pinnedL3) {
      this._processPinnedL3Record(record, reason);
      return;
    }

    const startLayoutEpoch = record.layoutEpoch;
    const startDirtyEpoch = record.dirtyEpoch;
    const consumedOps = record.pendingDeltaOps;
    record.pendingDeltaOps = [];
    const consumedInvalidation = record.pendingInvalidation;
    record.pendingInvalidation = null;
    const explicitG0 = record._explicitG0Pending === true;
    record._explicitG0Pending = false;

    const context = Object.assign({}, record._extraG0Context || {}, {
      cbW: record.cbW,
      cbH: record.cbH,
      textAdvancesKey: record.textAdvancesKey,
      advancesKey: record.textAdvancesKey,
      metricsRev: record.metricsRev,
      rootPx: record.rootPx,
      viewportKey: this.viewport.key,
      geometryUnchanged: explicitG0,
    });
    record._extraG0Context = null;

    try {
      if (!record.supportsLocalLayout) {
        this._runLocalFull(record, reason, 'local-layout-unsupported', false, layoutCommitContext(record, startLayoutEpoch, startDirtyEpoch));
        return;
      }

      if (explicitG0 && context.geometryUnchanged === true
        && (consumedInvalidation === null || context.allowInvalidationG0 === true)
        && this.canUseG0(record, context)) {
        this.metrics.g0Hits += 1;
        this._commitG0(record, reason, layoutCommitContext(record, startLayoutEpoch, startDirtyEpoch));
        return;
      }
      if (explicitG0) this.metrics.g0Misses += 1;

      const deltaFn = record.buildDeltaFn || this.buildDeltaFn;
      let shouldSendDelta = false;
      let deltaPayload = consumedOps.slice();

      if (deltaFn) {
        this.metrics.buildDeltaCalls += 1;
        const built = deltaFn(record, {
          ops: consumedOps.slice(),
          reason,
          context,
          viewport: Object.assign({}, this.viewport),
          invalidation: consumedInvalidation,
          scheduler: this,
        });
        if (built === null) {
          this.metrics.buildDeltaSkippedKernel += 1;
          this.metrics.kernelSkipNoOps += 1;
          this._commitNoKernelLayout(record, reason, context, startLayoutEpoch, startDirtyEpoch);
          return;
        }
        if (isPlainObject(built) && built.needsFull === true) {
          this.metrics.needsFullFallbacks += 1;
          this._runLocalFull(record, reason, 'build-delta-needs-full', true, layoutCommitContext(record, startLayoutEpoch, startDirtyEpoch));
          return;
        }
        if (built !== undefined) {
          deltaPayload = Array.isArray(built) ? built : (isPlainObject(built) && Array.isArray(built.ops) ? built.ops : built);
          shouldSendDelta = true;
        } else {
          shouldSendDelta = consumedOps.length > 0 || consumedInvalidation !== null;
        }
      } else if (consumedOps.length > 0 || consumedInvalidation !== null) {
        shouldSendDelta = true;
      }

      if (!shouldSendDelta) {
        this.metrics.localFullWithoutOps += 1;
        this._runLocalFull(record, reason, 'layout-without-ops', false, layoutCommitContext(record, startLayoutEpoch, startDirtyEpoch));
        return;
      }

      if (deltaPayload.length === 0 && consumedInvalidation !== null) {
        deltaPayload = this._defaultInvalidationOps(record, consumedInvalidation);
      }

      let response;
      this.metrics.deltaBatches += 1;
      this.metrics.kernelDeltaCalls += 1;
      try {
        response = this.sessionAdapter.sendDelta(deltaPayload, {
          record,
          context,
          reason,
          scheduler: this,
          viewport: defaultViewportFromScheduler(this, record),
        });
      } catch (err) {
        this._accountKernelSteps(null, err);
        if (isEncodeOrParamError(err)) {
          err.layoutFaultedDiscardOps = true;
          throw err;
        }
        if (isLayoutRecoverableError(err)) {
          this.metrics.layoutExceptionsRecovered += 1;
          this._runLocalFull(record, reason, `delta-throw-${err.code || err.status}`, true, layoutCommitContext(record, startLayoutEpoch, startDirtyEpoch));
          return;
        }
        if (record.dirtyEpoch === startDirtyEpoch && !record.faulted) {
          record._retainedFailedOps = consumedOps.slice();
        } else {
          record._retainedFailedOps = [];
        }
        if (consumedInvalidation && !record.pendingInvalidation && record.dirtyEpoch === startDirtyEpoch) {
          record.pendingInvalidation = consumedInvalidation;
        }
        record._explicitG0Pending = explicitG0;
        throw err;
      }

      this._accountKernelSteps(response, null);
      record.lastResult = response;

      const statusInfo = normalizeKernelStatus(response);
      if (statusInfo.needsFull || (statusInfo.status !== 0 && response.healed !== true)) {
        if (statusInfo.needsFull) this.metrics.needsFullFallbacks += 1;
        this._runLocalFull(record, reason, statusInfo.needsFull ? 'delta-needs-full' : `delta-status-${statusInfo.status}`, true, layoutCommitContext(record, startLayoutEpoch, startDirtyEpoch));
        return;
      }

      const committed = this._applyKernelBoxes(record, response, { kind: 'delta' });
      record.lastCommittedAbsRects.set(record.absoluteRects);
      record.lastFlushReason = reason;

      if (committed) {
        record.hasLayoutBaseline = true;
        record.g0Valid = true;
        this._commitBaselineKeys(record, context);
        record.tier = 'L2';
        this.tierCounts.l2 += 1;
        this.metrics.localLayouts += 1;
        this.metrics.instancesFlushed += 1;
      } else {
        this.metrics.unresolvedLayoutResults += 1;
      }

      this._completeLayoutRecord(record, layoutCommitContext(record, startLayoutEpoch, startDirtyEpoch), committed);
      this._emitCommit(record, {
        kind: 'delta',
        tier: committed ? 'L2' : 'L3-unresolved',
        reason,
        kernelSteps: 1,
        appliedBoxes: committed,
      });
    } catch (err) {
      if (!isLayoutRecoverableError(err) && record.dirtyMask !== 0 && this.records.has(record.instanceId)) {
        const exc = err;
        if (exc && exc.layoutFaultedDiscardOps === true) {
          record.pendingDeltaOps = [];
        }
        this.layoutQueue.set(record.instanceId, true);
      }
      throw err;
    }
  }

  _processPinnedL3Record(record, reason) {
    const startLayoutEpoch = record.layoutEpoch;
    record.pendingDeltaOps = [];
    record.pendingInvalidation = null;
    record.dirtyMask &= ~MASK_LAYOUT;
    record.originDirty = false;
    record.committedOriginX = record.originX;
    record.committedOriginY = record.originY;
    record.tier = 'L3';
    record.lastFlushReason = reason;
    record.lastL3Reason = 'pinned-l3';
    this.metrics.l3SkipsPinned += 1;
    this.tierCounts.l3 += 1;
    this._writeAbsoluteInto(record);
    this._completeLayoutRecord(record, layoutCommitContext(record, startLayoutEpoch, record.dirtyEpoch), true);
    this._notifyL3(record, 'pinned-l3', reason, true);
  }

  _commitNoKernelLayout(record, reason, context, startLayoutEpoch, startDirtyEpoch) {
    this._writeAbsoluteInto(record);
    record.g0Valid = true;
    this._commitBaselineKeys(record, context);
    record.lastCommittedAbsRects.set(record.absoluteRects);
    record.lastFlushReason = reason;
    record.tier = 'L2';
    this.tierCounts.l2 += 1;
    this.metrics.localLayouts += 1;
    this.metrics.instancesFlushed += 1;
    this._completeLayoutRecord(record, layoutCommitContext(record, startLayoutEpoch, startDirtyEpoch), true);
    this._emitCommit(record, { kind: 'layout-noop', tier: 'L2', reason, kernelSteps: 0 });
  }

  _commitG0(record, reason, commitCtx) {
    const prevAbs = new Float32Array(record.absoluteRects);
    this._writeAbsoluteInto(record);
    record.lastCompare = compareRects(prevAbs, record.absoluteRects);
    record.lastCommittedAbsRects.set(record.absoluteRects);
    record.lastFlushReason = reason;
    this.tierCounts.l1 += 1;
    this.metrics.instancesFlushed += 1;

    this._completeLayoutRecord(record, commitCtx, true);
    this._emitCommit(record, {
      kind: 'g0',
      tier: 'G0',
      reason,
      kernelSteps: 0,
      diff: record.lastCompare,
    });
  }

  _completeLayoutRecord(record, commitCtx, cleanLayout) {
    const { startLayoutEpoch, startDirtyEpoch } = commitCtx;
    const hadNewNonLayoutWrites = record.dirtyEpoch !== startDirtyEpoch;
    if (record.layoutEpoch === startLayoutEpoch) {
      if (cleanLayout) {
        record.dirtyMask &= ~MASK_LAYOUT;
        record.needsLayoutRetry = false;
        if (!hadNewNonLayoutWrites) {
          record.dirtyMask = 0;
          this.fieldQueue.delete(record.instanceId);
          this.geomQueue.delete(record.instanceId);
        }
      } else {
        record.needsLayoutRetry = true;
        this.layoutQueue.delete(record.instanceId);
      }
      record.originDirty = false;
      record.committedOriginX = record.originX;
      record.committedOriginY = record.originY;
      this.originQueue.delete(record.instanceId);
    } else {
      record.needsLayoutRetry = false;
      this.layoutQueue.set(record.instanceId, true);
    }

    if (cleanLayout) record.l3FallbackPending = false;
    if ((record.dirtyMask & MASK_FIELD) !== 0 && record.dirtyLevel === DIRTY_FIELD) {
      this.fieldQueue.add(record.instanceId);
    }
    if ((record.dirtyMask & MASK_GEOM) !== 0) {
      this.geomQueue.add(record.instanceId);
    }
    if (record.originDirty) this.originQueue.add(record.instanceId);
    this._syncDirtyLevel(record);
  }

  _defaultInvalidationOps(record, invalidation) {
    const rootId = record.nodeIds && record.nodeIds.length > 0 ? record.nodeIds[0] : undefined;
    const ops = [];
    if (invalidation === 'viewport') {
      ops.push({ op: OP_SET_VIEWPORT, viewport: { width: this.viewport.width, height: this.viewport.height, dpr: this.viewport.dpr } });
    }
    ops.push(rootId !== undefined && Number.isInteger(rootId) && rootId > 0
      ? { op: OP_INVALIDATE, kind: 0, nodeId: rootId }
      : { op: OP_INVALIDATE, kind: 0 });
    return ops;
  }

  _commitBaselineKeys(record, context) {
    record.committedCbW = context.cbW;
    record.committedCbH = context.cbH;
    record.committedTextAdvancesKey = context.textAdvancesKey;
    record.committedMetricsRev = context.metricsRev;
    record.committedRootPx = context.rootPx;
    record.committedViewportKey = context.viewportKey !== undefined ? context.viewportKey : this.viewport.key;
    record.geometryVersion += 1;
    record.committedGeometryVersion = record.geometryVersion;
  }

  _runLocalFull(record, reason, cause, isFallback = true, commitCtx = null) {
    if (record.pinnedL3) {
      record.tier = 'L3';
      record.l3FallbackPending = true;
      this._notifyL3(record, 'pinned-l3', reason, true);
      this._completeLayoutRecord(record, commitCtx || layoutCommitContext(record, record.layoutEpoch, record.dirtyEpoch), true);
      return { ok: true, l3: true };
    }

    if (isFallback) this.metrics.fullFallbacks += 1;
    this.metrics.kernelFullCalls += 1;
    this.metrics.fullCalls += 1;

    let descriptor;
    let response = null;
    let thrown = null;
    try {
      descriptor = this._buildFullDescriptor(record, reason, cause);
      response = this.sessionAdapter.sendFull(descriptor, {
        record,
        reason,
        cause,
        scheduler: this,
        viewport: defaultViewportFromScheduler(this, record),
      });
    } catch (err) {
      thrown = err;
      this._accountKernelSteps(null, err);
    }

    if (response && !thrown) this._accountKernelSteps(response, null);
    record.lastResult = response || record.lastResult;

    const statusInfo = thrown ? { status: thrown.status || 2, needsFull: false } : normalizeKernelStatus(response);
    if (thrown || statusInfo.status !== 0 || statusInfo.needsFull) {
      this.metrics.fullFailures += 1;
      record.g0Valid = false;
      const failCause = thrown ? `full-throw-${thrown.code || thrown.status || 'error'}` : `full-status-${statusInfo.status}`;
      const ctx = commitCtx || layoutCommitContext(record, record.layoutEpoch, record.dirtyEpoch);
      this._enterL3(record, failCause, reason);
      const reenteredLayout = record.layoutEpoch !== ctx.startLayoutEpoch;
      if (!reenteredLayout) {
        record.dirtyMask &= ~MASK_LAYOUT;
        record.needsLayoutRetry = false;
      }
      record.pendingDeltaOps = [];
      record.pendingInvalidation = null;
      if (!reenteredLayout) {
        record.originDirty = false;
        record.committedOriginX = record.originX;
        record.committedOriginY = record.originY;
        this.originQueue.delete(record.instanceId);
      }
      this.layoutQueue.delete(record.instanceId);
      if (reenteredLayout) this.layoutQueue.set(record.instanceId, true);
      this._writeAbsoluteInto(record);
      record.lastCommittedAbsRects.set(record.absoluteRects);
      if ((record.dirtyMask & MASK_FIELD) !== 0) this.fieldQueue.add(record.instanceId);
      if ((record.dirtyMask & MASK_GEOM) !== 0) this.geomQueue.add(record.instanceId);
      this._syncDirtyLevel(record);
      return { ok: false, status: statusInfo.status };
    }

    const context = {
      cbW: record.cbW,
      cbH: record.cbH,
      textAdvancesKey: record.textAdvancesKey,
      advancesKey: record.textAdvancesKey,
      metricsRev: record.metricsRev,
      rootPx: record.rootPx,
      viewportKey: record.viewportKey !== undefined ? record.viewportKey : this.viewport.key,
    };
    const committed = this._applyKernelBoxes(record, response, { kind: 'full' });
    record.lastCommittedAbsRects.set(record.absoluteRects);
    record.lastFlushReason = reason;

    if (committed) {
      record.hasLayoutBaseline = true;
      record.g0Valid = true;
      this._commitBaselineKeys(record, context);
      this.metrics.localLayouts += 1;
      this.metrics.instancesFlushed += 1;
      record.tier = 'L2';
      this.tierCounts.l2 += 1;
      record.l3FallbackPending = false;
    } else {
      this.metrics.unresolvedLayoutResults += 1;
    }

    this._completeLayoutRecord(record, commitCtx || layoutCommitContext(record, record.layoutEpoch, record.dirtyEpoch), committed);
    this._emitCommit(record, {
      kind: 'full',
      tier: record.tier,
      reason,
      cause,
      kernelSteps: 1,
      appliedBoxes: committed,
    });
    return { ok: committed, status: statusInfo.status, committed };
  }

  _enterL3(record, cause, reason) {
    record.lastL3Reason = cause;
    record.l3FallbackPending = true;
    record.tier = 'L3';
    record.fallbackCount += 1;
    this.metrics.l3Escalations += 1;
    this.tierCounts.l2ToL3 += 1;

    if (!record.pinnedL3) {
      const now = Number(this.clock());
      record.l3Timestamps.push(now);
      const cutoff = now - this.l3WindowMs;
      while (record.l3Timestamps.length > 0 && record.l3Timestamps[0] < cutoff) {
        record.l3Timestamps.shift();
      }
      if (record.l3Timestamps.length > this.l3MaxFallbacks) {
        this.tripCircuit(record.instanceId, cause);
      }
    }

    this._notifyL3(record, cause, reason, record.pinnedL3);
  }

  _notifyL3(record, cause, reason, forceNotify = false) {
    if (!forceNotify && record._l3NotifiedForReason === `${cause}|${record.fallbackCount}`) return;
    record._l3NotifiedForReason = `${cause}|${record.fallbackCount}`;
    const handler = record.l3Handler || this.l3Handler;
    this.metrics.l3HandlerCalls += 1;
    record.l3Reasons.push(cause);
    if (handler) {
      try {
        handler(record, reason, cause);
      } catch {}
    }
    if (this.onL3Fallback) {
      try {
        this.onL3Fallback(record, cause, reason);
      } catch {}
    }
  }

  tripCircuit(instanceId, cause = 'manual') {
    const record = this._requireInstance(instanceId);
    if (!record.pinnedL3) {
      record.pinnedL3 = true;
      record.tier = 'L3';
      record.l3FallbackPending = true;
      this.metrics.circuitOpened += 1;
      this.tierCounts.l3Entries += 1;
      this.circuits.set(instanceId, { openedAt: Number(this.clock()), cause });
    }
    return record.pinnedL3;
  }

  unpinInstance(instanceId) {
    const record = this._requireInstance(instanceId);
    if (!record.pinnedL3) return false;
    record.pinnedL3 = false;
    record.l3Timestamps = [];
    record.tier = 'L1';
    record.g0Valid = false;
    record.dirtyMask = MASK_LAYOUT;
    record.dirtyLevel = DIRTY_LAYOUT;
    record.l3FallbackPending = false;
    this.layoutQueue.set(record.instanceId, true);
    this.circuits.delete(instanceId);
    return true;
  }

  _buildFullDescriptor(record, reason, cause) {
    const base = record.fullDescriptor !== undefined
      ? record.fullDescriptor
      : (record.fullPayload !== undefined ? record.fullPayload : record.treeDescriptor);

    if (typeof base === 'function') return base(record, { reason, cause, viewport: this.viewport, scheduler: this });

    const buildFn = record.buildFullFn || this.buildFullFn;
    if (buildFn) return buildFn(record, { reason, cause, viewport: this.viewport, scheduler: this, base });

    if (base !== undefined && base !== null) {
      if (!isPlainObject(base)) return base;
      if (this.sessionMode === 'm22') {
        const out = Object.assign({}, base);
        if (record.treeKey && !out.treeKey) out.treeKey = record.treeKey;
        if (!out.viewport || !out.viewport.dpr) {
          const vp = defaultViewportFromScheduler(this, record);
          out.viewport = out.viewport ? Object.assign({}, out.viewport, { dpr: out.viewport.dpr || vp.dpr }) : vp;
        }
        return out;
      }
      return Object.assign({}, base, {
        instanceId: record.instanceId,
        templateId: record.templateId,
        scope: 'component',
        reason,
        cause,
      });
    }

    const vp = defaultViewportFromScheduler(this, record);
    return {
      instanceId: record.instanceId,
      templateId: record.templateId,
      treeKey: record.treeKey !== undefined ? record.treeKey : (this.sessionMode === 'm22' ? undefined : `audit-ir:${String(record.instanceId)}`),
      scope: 'component',
      kind: 'full',
      reason,
      cause,
      viewport: vp,
      rootPx: record.rootPx,
      metricsRev: record.metricsRev,
    };
  }

  _applyKernelBoxes(record, response, info = {}) {
    const prevAbs = new Float32Array(record.absoluteRects);
    const prevRelativeRects = record.relativeRects;
    const prevNodeIds = record.nodeIds;
    const kind = info.kind || 'delta';

    if (!isObject(response)) return false;
    const soa = (response && response.boxesSoA) || (response && response.soa) || (this.sessionAdapter.soa || (this.session && this.session.soa));
    let entriesResult = null;

    const responseHasDirectBoxes = Boolean(
      response && (response.boxesSoA !== undefined || response.relativeRects !== undefined || response.rects !== undefined || response.boxes !== undefined),
    );

    if (responseHasDirectBoxes) {
      entriesResult = extractResponseEntries(response);
    } else if (soa && soa.boxRect) {
      const fullSnapshot = kind === 'full'
        || response.fullSnapshot === true
        || response.healed === true
        || (soa.fullSnapshot === true && kind === 'full')
        || ((response.flags || 0) & OUT_FLAG_FULL_SNAPSHOT) !== 0;
      const soaEntries = collectSoaEntries(soa, { onlyDirty: !fullSnapshot }) || [];
      entriesResult = {
        entries: soaEntries.map((e) => ({ id: e.id, rect: [e.x, e.y, e.w, e.h] })),
        fullSnapshot,
        hasBoxes: soaEntries.length > 0,
        totalFrameBoxes: soaEntries.length,
      };
    }

    validateResponseRects(entriesResult);
    if (!entriesResult) {
      return false;
    }

    const boxCoordSpace = (response && response.boxCoordSpace)
      || (response && response.absolute === true ? BOX_COORD_SCREEN_ABSOLUTE : null)
      || (response && response.boxesSoA && response.boxesSoA.boxCoordSpace)
      || record.boxCoordSpace
      || this.defaultBoxCoordSpace;
    const isScreenAbsolute = boxCoordSpace === BOX_COORD_SCREEN_ABSOLUTE || boxCoordSpace === 'screen-absolute' || boxCoordSpace === 'absolute';
    const eff = this._computeEffectiveOrigin(record);

    const normalizeRectToRelative = (r) => {
      if (!isScreenAbsolute) return [r[0], r[1], r[2], r[3]];
      return [
        froundFinite(r[0] - eff.x, 'kernel response normalized x (float32 overflow)'),
        froundFinite(r[1] - eff.y, 'kernel response normalized y (float32 overflow)'),
        r[2], r[3],
      ];
    };

    const isFullSnapshot = entriesResult.fullSnapshot === true || kind === 'full';
    const hasFrameEvidence = Boolean(
      (response && response.status === 0 && (
        response.boxCount !== undefined
        || response.flags !== undefined
        || response.fullSnapshot !== undefined
        || response.frameStamp !== undefined
        || response.attempts !== undefined
        || response.kind !== undefined
        || isObject(response.boxesSoA)
      ))
      || (response && response.status === 0 && response.boxesSoA !== undefined)
      || (this.sessionMode === 'm22' && response && response.status === 0),
    );

    if (entriesResult.entries.length === 0) {
      if (hasFrameEvidence) {
        this._writeAbsoluteInto(record);
        record.lastCompare = compareAbsRectLists(prevAbs, record.absoluteRects);
        return true;
      }
      return false;
    }
    // Entries are about to overwrite record.relativeRects; any later overflow
    // (normalization or absolute write) must leave the previous boxes intact.
    const rollbackKernelBoxes = () => {
      record.relativeRects = prevRelativeRects;
      record.absoluteRects = prevAbs;
      record.nodeIds = prevNodeIds;
    };

    let pendingNodeIds = null;
    let appliedEntries = false;
    try {
    const byId = new Map();
    let hasIds = true;
    for (let i = 0; i < entriesResult.entries.length; i += 1) {
      const e = entriesResult.entries[i];
      if (e.id === undefined || e.id === null) hasIds = false;
      else byId.set(e.id, e);
    }

    if (isFullSnapshot || record.relativeRects.length === 0) {
      if (record.nodeIds && record.nodeIds.length > 0 && hasIds) {
        const ordered = [];
        for (const id of record.nodeIds) {
          const e = byId.get(id);
          if (e) ordered.push(normalizeRectToRelative(e.rect));
        }
        if (ordered.length === 0) return false;
        while (ordered.length < record.relativeRects.length >>> 2) ordered.push([0, 0, 0, 0]);
        record.relativeRects = new Float32Array(ordered.flat());
      } else {
        const flat = new Float32Array(entriesResult.entries.length * 4);
        for (let i = 0; i < entriesResult.entries.length; i += 1) {
          const r = normalizeRectToRelative(entriesResult.entries[i].rect);
          flat[i * 4] = r[0];
          flat[i * 4 + 1] = r[1];
          flat[i * 4 + 2] = r[2];
          flat[i * 4 + 3] = r[3];
        }
        record.relativeRects = flat;
        if (!record.nodeIds && hasIds) {
          pendingNodeIds = entriesResult.entries.map((e) => e.id);
        }
      }
    } else {
      const next = new Float32Array(record.relativeRects);
      let applied = 0;

      if (record.nodeIds && record.nodeIds.length > 0 && hasIds) {
        for (let localIdx = 0; localIdx < record.nodeIds.length; localIdx += 1) {
          const e = byId.get(record.nodeIds[localIdx]);
          if (!e) continue;
          if (localIdx * 4 + 3 >= next.length) continue;
          const r = normalizeRectToRelative(e.rect);
          next[localIdx * 4] = r[0];
          next[localIdx * 4 + 1] = r[1];
          next[localIdx * 4 + 2] = r[2];
          next[localIdx * 4 + 3] = r[3];
          applied += 1;
        }
        if (applied === 0) {
          for (let i = 0; i < entriesResult.entries.length && i * 4 + 3 < next.length; i += 1) {
            const r = normalizeRectToRelative(entriesResult.entries[i].rect);
            next[i * 4] = r[0];
            next[i * 4 + 1] = r[1];
            next[i * 4 + 2] = r[2];
            next[i * 4 + 3] = r[3];
            applied += 1;
          }
        }
      } else if (entriesResult.entries.length === (next.length >>> 2)) {
        for (let i = 0; i < entriesResult.entries.length; i += 1) {
          const r = normalizeRectToRelative(entriesResult.entries[i].rect);
          next[i * 4] = r[0];
          next[i * 4 + 1] = r[1];
          next[i * 4 + 2] = r[2];
          next[i * 4 + 3] = r[3];
          applied += 1;
        }
      } else {
        for (let i = 0; i < entriesResult.entries.length && i * 4 + 3 < next.length; i += 1) {
          const r = normalizeRectToRelative(entriesResult.entries[i].rect);
          next[i * 4] = r[0];
          next[i * 4 + 1] = r[1];
          next[i * 4 + 2] = r[2];
          next[i * 4 + 3] = r[3];
          applied += 1;
        }
      }

      if (applied === 0) return false;
      record.relativeRects = next;
    }
    appliedEntries = true;

    this._writeAbsoluteInto(record);
    } catch (err) {
      if (appliedEntries || record.relativeRects !== prevRelativeRects) rollbackKernelBoxes();
      throw err;
    }
    if (pendingNodeIds) record.nodeIds = pendingNodeIds;
    record.lastCompare = compareAbsRectLists(prevAbs, record.absoluteRects);
    return true;
  }


  _accountKernelSteps(response, error) {
    let steps = this.sessionAdapter.countSteps(response, error);

    if (this.sessionMode !== 'm22' && (!this.sessionAdapter || this.sessionAdapter.mode === 'simple')) {
      const sessionCount = this.session.kernelStepCount;
      if (typeof sessionCount === 'number' && Number.isFinite(sessionCount)) {
        if (this._lastSessionKernelStepCount !== undefined) {
          const diff = sessionCount - this._lastSessionKernelStepCount;
          if (diff >= 0) steps = diff;
        } else {
          steps = 1;
        }
        this._lastSessionKernelStepCount = sessionCount;
      } else if (error) {
        steps = 0;
      }
    }

    this.metrics.kernelSteps += steps;
    this.tierCounts.kernelSteps = this.metrics.kernelSteps;
  }

  _emitCommit(record, info) {
    const event = Object.assign({
      instanceId: record.instanceId,
      templateId: record.templateId,
      rects: new Float32Array(record.absoluteRects),
      relativeRects: new Float32Array(record.relativeRects),
      changedBoxIndices: record.lastCompare ? record.lastCompare.changedBoxIndices : [],
      unionRect: record.lastCompare ? record.lastCompare.unionRect : null,
      boxesChanged: record.lastCompare ? record.lastCompare.changed : false,
    }, info);
    if (this.onBoxesCommitted) {
      try {
        this.onBoxesCommitted(event, record);
      } catch (observerError) {
        this._noteCommitObserverError(record, observerError);
      }
    }
    if (this.geometryStore && typeof this.geometryStore.onCommit === 'function') {
      try {
        this.geometryStore.onCommit(event, record);
      } catch (observerError) {
        this._noteCommitObserverError(record, observerError);
      }
    }
    if ((record.dirtyMask & MASK_FIELD) !== 0) this.fieldQueue.add(record.instanceId);
    if ((record.dirtyMask & MASK_GEOM) !== 0) this.geomQueue.add(record.instanceId);
    this._syncDirtyLevel(record);
  }

  _notifyL3Safe(record, cause, reason) {
    this._notifyL3(record, cause, reason, true);
  }

  _geometryFlushCheck(record) {
    if (record.faulted) {
      if (record.originDirty || this._hasUncommittedOriginChain(record, false)) return 'uncommitted-origin';
      return null;
    }
    if (record.dirtyLevel >= DIRTY_GEOM && !record.l3FallbackPending) return 'dirty-geom-or-layout';
    if (record.originDirty) return 'uncommitted-origin';
    if (this._hasUncommittedOriginChain(record, false)) return 'uncommitted-ancestor-origin';
    if (this._hasDirtyChainAtLeast(record, DIRTY_GEOM, false)) {
      let p = record.parentInstanceId != null ? this.records.get(record.parentInstanceId) : null;
      while (p) {
        if (p.dirtyLevel >= DIRTY_GEOM && !p.l3FallbackPending && (!p.faulted || p.originDirty)) return 'ancestor-dirty';
        p = p.parentInstanceId != null ? this.records.get(p.parentInstanceId) : null;
      }
    }
    return null;
  }

  _commitOriginLocallyForRead(record) {
    this._writeAbsoluteInto(record);
    record.originDirty = false;
    record.committedOriginX = record.originX;
    record.committedOriginY = record.originY;
    this.originQueue.delete(record.instanceId);
    if (!record.faulted && record.dirtyLevel < DIRTY_GEOM) record.dirtyMask &= ~MASK_GEOM;
    record.lastCommittedAbsRects.set(record.absoluteRects);
  }

  _ensureGeometryReady(instanceId, callerName) {
    let record = this._requireInstance(instanceId);

    if (record.faulted || record.l3FallbackPending) {
      if (record.originDirty) {
        this._commitOriginLocallyForRead(record);
      }
      if (record.faulted || record.l3FallbackPending) {
        let p = record.parentInstanceId != null ? this.records.get(record.parentInstanceId) : null;
        while (p) {
          if (p.originDirty) this._commitOriginLocallyForRead(p);
          p = p.parentInstanceId != null ? this.records.get(p.parentInstanceId) : null;
        }
      }
    }

    const reasonKey = this._geometryFlushCheck(record);
    if (!reasonKey) return record;

    if (this.flushing) {
      throw new Error(`LayoutScheduler.${callerName}: synchronous geometry read during active flush (instance ${String(instanceId)})`);
    }

    this.metrics.syncFlushCount += 1;
    this.metrics.syncFlushReason += 1;
    this.metrics.lastSyncFlushReason = 'geometry-read';
    this.metrics.lastSyncFlushApi = callerName;
    this.metrics.syncFlushReasonCounts['geometry-read'] = (this.metrics.syncFlushReasonCounts['geometry-read'] || 0) + 1;
    this.metrics.syncFlushReasonCounts[reasonKey] = (this.metrics.syncFlushReasonCounts[reasonKey] || 0) + 1;
    this.metrics.syncFlushReasonByCaller[callerName] = (this.metrics.syncFlushReasonByCaller[callerName] || 0) + 1;

    if (reasonKey.indexOf('origin') !== -1) this.metrics.uncommittedOriginReads += 1;
    if (reasonKey === 'ancestor-dirty') this.metrics.ancestorDirtyReads += 1;

    if (record.needsLayoutRetry && (record.dirtyMask & MASK_LAYOUT) !== 0) {
      record.needsLayoutRetry = false;
      record.faulted = false;
      this.layoutQueue.set(record.instanceId, true);
    }

    this.flush('geometry-read', {
      deferErrorsToEnd: true,
      tolerateOtherErrorsForId: record.instanceId,
      includeFaulted: record.needsLayoutRetry || (record.dirtyMask & MASK_LAYOUT) !== 0,
    });

    record = this._requireInstance(instanceId);
    if (record.needsLayoutRetry && !record.l3FallbackPending && record.dirtyLevel >= DIRTY_LAYOUT) {
      record.dirtyMask &= ~MASK_LAYOUT;
      record.needsLayoutRetry = false;
      this.layoutQueue.delete(record.instanceId);
      this._enterL3(record, 'unresolved-box-result', 'geometry-read');
      this._writeAbsoluteInto(record);
      record.lastCommittedAbsRects.set(record.absoluteRects);
      this._syncDirtyLevel(record);
    }
    return record;
  }

  getRect(instanceId, localRectIndex = 0) {
    if (isObject(instanceId) && instanceId.instanceId !== undefined) {
      const arg = instanceId;
      instanceId = arg.instanceId;
      if (arg.localRectIndex !== undefined && localRectIndex === 0) localRectIndex = arg.localRectIndex;
    }
    const index = localRectIndex === undefined ? 0 : localRectIndex;
    if (!Number.isInteger(index) || index < 0) {
      throw new RangeError(`getRect: localRectIndex must be a non-negative integer, got ${String(localRectIndex)}`);
    }
    const current = this._requireInstance(instanceId);
    if (index * 4 + 3 >= current.absoluteRects.length) {
      throw new RangeError(`getRect: localRectIndex ${index} out of range for instance ${String(instanceId)} (${current.absoluteRects.length >>> 2} rects)`);
    }
    const record = this._ensureGeometryReady(instanceId, 'getRect');
    const offset = index * 4;
    return makeRect(
      record.absoluteRects[offset],
      record.absoluteRects[offset + 1],
      record.absoluteRects[offset + 2],
      record.absoluteRects[offset + 3],
    );
  }

  clientRect(instanceId, localRectIndex = undefined) {
    if (isObject(instanceId) && instanceId.instanceId !== undefined) {
      const arg = instanceId;
      instanceId = arg.instanceId;
      if (arg.localRectIndex !== undefined && localRectIndex === undefined) localRectIndex = arg.localRectIndex;
    }
    const current = this._requireInstance(instanceId);
    if (localRectIndex !== undefined) {
      if (!Number.isInteger(localRectIndex) || localRectIndex < 0 || localRectIndex * 4 + 3 >= current.absoluteRects.length) {
        throw new RangeError(`clientRect: localRectIndex ${localRectIndex} out of range`);
      }
    }
    const record = this._ensureGeometryReady(instanceId, 'clientRect');
    if (localRectIndex !== undefined) {
      const o = localRectIndex * 4;
      return makeRect(record.absoluteRects[o], record.absoluteRects[o + 1], record.absoluteRects[o + 2], record.absoluteRects[o + 3]);
    }
    const offset = (record.localRectIndex || 0) * 4;
    const rect = makeRect(
      record.absoluteRects[offset],
      record.absoluteRects[offset + 1],
      record.absoluteRects[offset + 2],
      record.absoluteRects[offset + 3],
    );
    const list = [];
    for (let i = 0; i < record.absoluteRects.length; i += 4) {
      list.push(makeRect(record.absoluteRects[i], record.absoluteRects[i + 1], record.absoluteRects[i + 2], record.absoluteRects[i + 3]));
    }
    Object.defineProperties(rect, {
      rects: { value: list, enumerable: false },
      items: { value: list, enumerable: false },
      length: { value: list.length, enumerable: false },
    });
    for (let i = 0; i < list.length; i += 1) {
      Object.defineProperty(rect, i, { get() { return this.rects[i]; }, enumerable: false });
    }
    return rect;
  }

  getClientRects(instanceId) {
    const record = this._ensureGeometryReady(instanceId, 'getClientRects');
    const out = [];
    for (let i = 0; i < record.absoluteRects.length; i += 4) {
      out.push(makeRect(
        record.absoluteRects[i],
        record.absoluteRects[i + 1],
        record.absoluteRects[i + 2],
        record.absoluteRects[i + 3],
      ));
    }
    return out;
  }

  getAbsoluteRects(instanceId) {
    const record = this._ensureGeometryReady(instanceId, 'getAbsoluteRects');
    return new Float32Array(record.absoluteRects);
  }

  getRelativeRect(instanceId, localRectIndex = 0) {
    const record = this._requireInstance(instanceId);
    if (!Number.isInteger(localRectIndex) || localRectIndex < 0 || localRectIndex * 4 + 3 >= record.relativeRects.length) {
      throw new RangeError(`getRelativeRect: localRectIndex ${localRectIndex} out of range`);
    }
    const ready = this._ensureGeometryReady(instanceId, 'getRelativeRect');
    const offset = localRectIndex * 4;
    return makeRect(
      ready.relativeRects[offset],
      ready.relativeRects[offset + 1],
      ready.relativeRects[offset + 2],
      ready.relativeRects[offset + 3],
    );
  }

  absoluteRect(instanceId, localRectIndex = 0) {
    return this.getRect(instanceId, localRectIndex);
  }

  getMetricsSnapshot() {
    const pinnedInstanceIds = [];
    for (const record of this.records.values()) {
      if (record.pinnedL3) pinnedInstanceIds.push(record.instanceId);
    }
    return Object.assign({}, this.metrics, {
      kernelStepCount: this.kernelStepCount,
      kernelStepsTotal: this.metrics.kernelSteps,
      syncFlushReasonCounts: Object.assign({}, this.metrics.syncFlushReasonCounts),
      syncFlushReasonByCaller: Object.assign({}, this.metrics.syncFlushReasonByCaller),
      pinnedComponents: pinnedInstanceIds.length,
      pinnedInstanceIds,
      circuitOpened: this.metrics.circuitOpened,
      tierCounts: Object.assign({}, this.tierCounts, { kernelSteps: this.metrics.kernelSteps }),
      g0: { hits: this.metrics.g0Hits, misses: this.metrics.g0Misses, boxFallback: 0 },
      pendingCounts: {
        layout: this.layoutQueue.size,
        origin: this.originQueue.size,
        field: this.fieldQueue.size,
        geom: this.geomQueue.size,
      },
    });
  }

  resetMetrics() {
    this.metrics = this._createInitialMetrics();
    this.lastCommitObserverError = null;
    for (const record of this.records.values()) record._lastCommitObserverError = null;
    this.flushCount = 0;
    this.flushCalls = 0;
    for (const key of Object.keys(this.tierCounts)) this.tierCounts[key] = 0;
    this._lastSessionKernelStepCount = typeof this.session.kernelStepCount === 'number' ? this.session.kernelStepCount : undefined;
  }
}

function compareAbsRectLists(prevAbs, nextAbs) {
  if (prevAbs.length === nextAbs.length) return compareRects(prevAbs, nextAbs);
  const len = Math.max(prevAbs.length, nextAbs.length);
  const a = new Float32Array(len);
  const b = new Float32Array(len);
  a.set(prevAbs.subarray(0, Math.min(prevAbs.length, len)));
  b.set(nextAbs.subarray(0, Math.min(nextAbs.length, len)));
  return compareRects(a, b);
}

function layoutCommitContext(record, startLayoutEpoch, startDirtyEpoch) {
  return { startLayoutEpoch, startDirtyEpoch };
}

export function createLayoutScheduler(deps) {
  return new LayoutScheduler(deps);
}

export default LayoutScheduler;
