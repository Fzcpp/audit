import { absoluteRect as runtimeAbsoluteRect, relativeRect as runtimeRelativeRect } from '../runtime/geometry.mjs';

export const BOX_COORD_COMPONENT_RELATIVE = 'component-relative';
export const BOX_COORD_SCREEN_ABSOLUTE = 'screen-absolute';
export const TRANSFORM_NONE = 'none';
export const TRANSFORM_AXIS_ALIGNED = 'axis-aligned';
export const TRANSFORM_NON_AXIS_ALIGNED = 'non-axis-aligned-needs-kernel';

const IDENTITY = [1, 0, 0, 1, 0, 0];

function f32(v) {
  return Math.fround(Number(v) || 0);
}

function isObject(v) {
  return v !== null && typeof v === 'object';
}

function isArrayLike(v) {
  return (Array.isArray(v) || (ArrayBuffer.isView(v) && !(v instanceof DataView))) && typeof v.length === 'number';
}

function isRuntimeHandle(v) {
  return isObject(v) && v.store && typeof v.store._requireRecord === 'function' && Number.isInteger(v.slotIndex);
}

export function makeRect(x, y, w, h) {
  const rect = { x: f32(x), y: f32(y), w: f32(w), h: f32(h) };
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

export function normalizeMatrix(input) {
  if (!input) return IDENTITY.slice();
  if (isArrayLike(input)) {
    if (input.length === 6) return Array.from(input, (v) => Number(v) || 0);
    if (input.length >= 16) return [Number(input[0]) || 0, Number(input[1]) || 0, Number(input[4]) || 0, Number(input[5]) || 0, Number(input[12]) || 0, Number(input[13]) || 0];
    return IDENTITY.slice();
  }
  if (isObject(input)) {
    if ('a' in input) return [input.a ?? 1, input.b ?? 0, input.c ?? 0, input.d ?? 1, input.e ?? input.tx ?? 0, input.f ?? input.ty ?? 0].map((v) => Number(v) || 0);
    if ('m11' in input) return [input.m11 ?? 1, input.m12 ?? 0, input.m21 ?? 0, input.m22 ?? 1, input.m41 ?? 0, input.m42 ?? 0].map((v) => Number(v) || 0);
    if ('tx' in input || 'ty' in input) return [1, 0, 0, 1, Number(input.tx) || 0, Number(input.ty) || 0];
  }
  if (typeof input === 'string') {
    const s = input.trim();
    if (!s || s === 'none') return null;
    const m3d = /^matrix3d\((.*)\)$/.exec(s);
    if (m3d) {
      const p = m3d[1].split(',').map((v) => Number(v.trim()));
      if (p.length === 16 && p.every(Number.isFinite)) return [p[0], p[1], p[4], p[5], p[12], p[13]];
    }
    const m2d = /^matrix\((.*)\)$/.exec(s);
    if (m2d) {
      const p = m2d[1].split(',').map((v) => Number(v.trim()));
      if (p.length === 6 && p.every(Number.isFinite)) return p;
    }
    if (/\b(rotate|skew|perspective)/i.test(s)) return { nonAxisAligned: true, raw: s };
    const tx = /translateX\(\s*(-?[\d.]+)(?:px)?/.exec(s) || /translate\(\s*(-?[\d.]+)(?:px)?/.exec(s);
    const ty = /translateY\(\s*(-?[\d.]+)(?:px)?/.exec(s);
    const commaTy = /translate\(\s*-?[\d.]+(?:px)?\s*,\s*(-?[\d.]+)(?:px)?/.exec(s);
    const sx = /scaleX\(\s*(-?[\d.]+)/.exec(s) || /scale\(\s*(-?[\d.]+)\s*\)/.exec(s);
    const sy = /scaleY\(\s*(-?[\d.]+)/.exec(s) || /scale\(\s*[^,]+,\s*(-?[\d.]+)\s*\)/.exec(s);
    return [sx ? Number(sx[1]) : 1, 0, 0, sy ? Number(sy[1]) : 1, tx ? Number(tx[1]) : 0, ty ? Number(ty[1]) : (commaTy ? Number(commaTy[1]) : 0)];
  }
  return null;
}

export function isAxisAlignedMatrix(matrix) {
  const m = normalizeMatrix(matrix) || IDENTITY;
  return (m[1] === 0 && m[2] === 0) || (m[0] === 0 && m[3] === 0);
}

function transformRectAabb(rect, m) {
  const [x, y, w, h] = rect;
  const [a, b, c, d, e, f] = m;
  const xs = [a * x + c * y + e, a * (x + w) + c * y + e, a * x + c * (y + h) + e, a * (x + w) + c * (y + h) + e];
  const ys = [b * x + d * y + f, b * (x + w) + d * y + f, b * x + d * (y + h) + f, b * (x + w) + d * (y + h) + f];
  const minX = Math.min(...xs);
  const maxX = Math.max(...xs);
  const minY = Math.min(...ys);
  const maxY = Math.max(...ys);
  return [minX, minY, maxX - minX, maxY - minY];
}

function applyLocalTransform(rect, transform) {
  if (!transform) return { rect, mode: TRANSFORM_NONE };
  if (isObject(transform) && transform.nonAxisAligned) {
    return { rect: transformRectAabb(rect, normalizeMatrix(transform.matrix || [0, 1, -1, 0, 0, 0])), mode: TRANSFORM_NON_AXIS_ALIGNED };
  }
  const m = normalizeMatrix(transform);
  if (!m) return { rect, mode: TRANSFORM_NONE };
  if (isAxisAlignedMatrix(m)) {
    const nx = m[0] * rect[0] + m[4];
    const ny = m[3] * rect[1] + m[5];
    const nw = m[0] * rect[2];
    const nh = m[3] * rect[3];
    const x = nw >= 0 ? nx : nx + nw;
    const y = nh >= 0 ? ny : ny + nh;
    return { rect: [x, y, Math.abs(nw), Math.abs(nh)], mode: TRANSFORM_AXIS_ALIGNED };
  }
  return { rect: transformRectAabb(rect, m), mode: TRANSFORM_NON_AXIS_ALIGNED };
}

function lookupTransform(transforms, key) {
  if (!transforms) return null;
  if (typeof transforms.get === 'function') return transforms.get(key) || null;
  if (isArrayLike(transforms) || isObject(transforms)) return transforms[key] || null;
  return null;
}

function isSoaShape(value) {
  return isObject(value) && value.boxRect != null && isArrayLike(value.boxRect);
}

/**
 * Extracts entries from LK2 result formats:
 * - Lk2Session.soa (preallocated SoA with boxIds, boxRect, boxFlags, boxDirtyStamp, frameStamp, fullSnapshot, removedIds)
 * - { boxesSoA } / { relativeRects } / { rects } / { boxes } / Float32Array [x,y,w,h,...]
 */
export function extractSoaEntries(source, options = {}) {
  if (!source) return { entries: [], removedIds: [], fullSnapshot: false, status: 0, frameStamp: 0 };

  if (isObject(source) && source.boxesSoA !== undefined) {
    const inner = extractSoaEntries(source.boxesSoA, options);
    return {
      ...inner,
      status: source.status !== undefined ? source.status : inner.status,
      fullSnapshot: Boolean(inner.fullSnapshot || source.fullSnapshot || ((source.flags || 0) & 1)),
    };
  }

  if (isSoaShape(source)) {
    const soa = source;
    const status = soa.status !== undefined ? soa.status : (options.status !== undefined ? options.status : 0);
    const fullSnapshot = soa.fullSnapshot === true || ((soa.flags || 0) & 1) !== 0 || options.fullSnapshot === true;
    const useDirtyFilter = !fullSnapshot && options.onlyDirty !== false && Boolean(soa.boxDirtyStamp) && Boolean(soa.frameStamp);
    const capacity = Math.min(
      soa.boxIds && soa.boxIds.length ? soa.boxIds.length : Infinity,
      Math.floor(soa.boxRect.length / 4),
    );
    const entries = [];
    for (let slot = 0; slot < capacity; slot += 1) {
      const id = soa.boxIds ? soa.boxIds[slot] : slot + 1;
      if (!id || id === 0xffffffff) continue;
      if (useDirtyFilter && soa.boxDirtyStamp[slot] !== soa.frameStamp) continue;
      const base = slot * 4;
      entries.push({
        id,
        slot,
        flags: soa.boxFlags ? soa.boxFlags[slot] : 3,
        rect: [soa.boxRect[base], soa.boxRect[base + 1], soa.boxRect[base + 2], soa.boxRect[base + 3]],
      });
    }
    const removedIds = [];
    if (!fullSnapshot && soa.removedIds && soa.removedCount > 0) {
      for (let i = 0; i < Math.min(soa.removedCount, soa.removedIds.length); i += 1) removedIds.push(soa.removedIds[i]);
    }
    return { entries, removedIds, fullSnapshot, status, frameStamp: soa.frameStamp || 0 };
  }

  if (isObject(source) && (source.rects !== undefined || source.relativeRects !== undefined)) {
    const flat = source.rects !== undefined ? source.rects : source.relativeRects;
    const ids = source.boxIds || source.nodeIds || source.ids || options.nodeIds || null;
    const entries = [];
    for (let i = 0; i + 3 < flat.length; i += 4) {
      const k = i >>> 2;
      entries.push({ id: ids && ids.length > k ? ids[k] : k + 1, rect: [flat[i], flat[i + 1], flat[i + 2], flat[i + 3]] });
    }
    const fullSnapshot = source.fullSnapshot !== undefined ? Boolean(source.fullSnapshot) : (options.kind !== 'delta');
    return { entries, removedIds: [], fullSnapshot, status: source.status || 0, frameStamp: source.frameStamp || 0 };
  }

  if (isObject(source) && Array.isArray(source.boxes)) {
    const entries = source.boxes.map((b, i) => {
      const r = b.rect || b;
      return {
        id: b.id !== undefined ? b.id : (b.nodeId !== undefined ? b.nodeId : i + 1),
        rect: [
          r[0] !== undefined ? r[0] : r.x,
          r[1] !== undefined ? r[1] : r.y,
          r[2] !== undefined ? r[2] : (r.w !== undefined ? r.w : r.width),
          r[3] !== undefined ? r[3] : (r.h !== undefined ? r.h : r.height),
        ],
      };
    });
    return { entries, removedIds: [], fullSnapshot: Boolean(source.fullSnapshot), status: source.status || 0, frameStamp: source.frameStamp || 0 };
  }

  if (isArrayLike(source)) {
    const ids = options.nodeIds || null;
    const count = ids ? Math.min(ids.length, Math.floor(source.length / 4)) : Math.floor(source.length / 4);
    const entries = [];
    for (let i = 0; i < count; i += 1) {
      entries.push({ id: ids ? ids[i] : i + 1, rect: [source[i * 4], source[i * 4 + 1], source[i * 4 + 2], source[i * 4 + 3]] });
    }
    return { entries, removedIds: [], fullSnapshot: options.fullSnapshot !== undefined ? Boolean(options.fullSnapshot) : options.kind !== 'delta', status: 0, frameStamp: 0 };
  }

  return { entries: [], removedIds: [], fullSnapshot: Boolean(options.fullSnapshot), status: 0, frameStamp: 0 };
}

export function createGeometryTable(options = {}) {
  const nodeIds = options.nodeIds ? Array.from(options.nodeIds) : [];
  const initial = options.relativeRects || options.initialRects;
  const count = Math.max(nodeIds.length, initial ? initial.length >>> 2 : 0, 1);
  const table = {
    nodeIds,
    localIndicesByKernelId: new Map(nodeIds.map((id, idx) => [id, idx])),
    localRects: new Float32Array(count * 4),
    relativeRects: new Float32Array(count * 4),
    screenRects: new Float32Array(count * 4),
    originX: f32(options.originX || 0),
    originY: f32(options.originY || 0),
    scrollX: f32(options.scrollX || 0),
    scrollY: f32(options.scrollY || 0),
    transformMode: TRANSFORM_NONE,
    nonAxisAlignedNodes: [],
    frameStamp: 0,
  };
  if (initial) {
    table.localRects.set(initial.subarray(0, Math.min(initial.length, table.localRects.length)));
    table.relativeRects.set(table.localRects);
    table.screenRects.set(table.localRects);
  }
  refreshTableScreenRects(table);
  return table;
}

export function refreshTableScreenRects(table) {
  const ox = f32(table.originX - table.scrollX);
  const oy = f32(table.originY - table.scrollY);
  for (let i = 0; i < table.relativeRects.length; i += 4) {
    table.relativeRects[i] = table.localRects[i];
    table.relativeRects[i + 1] = table.localRects[i + 1];
    table.relativeRects[i + 2] = table.localRects[i + 2];
    table.relativeRects[i + 3] = table.localRects[i + 3];
    table.screenRects[i] = f32(table.localRects[i] + ox);
    table.screenRects[i + 1] = f32(table.localRects[i + 1] + oy);
    table.screenRects[i + 2] = table.localRects[i + 2];
    table.screenRects[i + 3] = table.localRects[i + 3];
  }
}

export function setTableOrigin(table, x, y, scrollX, scrollY) {
  if (Number.isFinite(x)) table.originX = f32(x);
  if (Number.isFinite(y)) table.originY = f32(y);
  if (Number.isFinite(scrollX)) table.scrollX = f32(scrollX);
  if (Number.isFinite(scrollY)) table.scrollY = f32(scrollY);
  refreshTableScreenRects(table);
  return table;
}

/**
 * Sync kernel boxes into component-relative localRects (relative to component root box origin)
 * and screenRects (origin + localRects - scroll).
 * LK2 layout boxes from layout_kernel.wasm do NOT include CSS visual transforms or scrollTop offsets,
 * so pure G0 scroll/position panning must be applied here via origin/scroll offsets, never re-run kernel.
 */
export function syncGeometryTableFromSoA(table, soaOrResponse, options = {}) {
  const extracted = extractSoaEntries(soaOrResponse, options);
  if (options.nodeIds && table.nodeIds.length === 0) {
    table.nodeIds = Array.from(options.nodeIds);
    table.localIndicesByKernelId = new Map(table.nodeIds.map((id, idx) => [id, idx]));
  }

  const needed = Math.max(table.nodeIds.length * 4, table.localRects.length);
  if (table.localRects.length !== needed) {
    const l = new Float32Array(needed); l.set(table.localRects); table.localRects = l;
    const r = new Float32Array(needed); r.set(table.relativeRects); table.relativeRects = r;
    const s = new Float32Array(needed); s.set(table.screenRects); table.screenRects = s;
  }

  const isFull = extracted.fullSnapshot || options.kind === 'full' || options.forceFull === true;
  if (isFull) {
    table.localRects.fill(0);
  }

  for (const rid of extracted.removedIds || []) {
    const idx = table.localIndicesByKernelId.get(rid);
    if (idx === undefined) continue;
    const b = idx * 4;
    table.localRects[b] = 0; table.localRects[b + 1] = 0; table.localRects[b + 2] = 0; table.localRects[b + 3] = 0;
  }

  const nonAxis = new Set(options.resetNonAxis ? [] : table.nonAxisAlignedNodes || []);
  const rootId = table.nodeIds.length > 0 ? table.nodeIds[0] : null;
  let rootRect = null;
  for (const e of extracted.entries) {
    if (rootId !== null && e.id === rootId) { rootRect = e.rect; break; }
  }
  const baseX = rootRect ? rootRect[0] : (table.localRects.length >= 4 ? (isFull ? 0 : 0) : 0);
  const baseY = rootRect ? rootRect[1] : 0;

  // For delta-only updates we still want positions relative to root kernel origin.
  // Track kernel-space root position separately so partial deltas never rebase against stale root offsets.
  if (rootRect) {
    table._kernelRootX = rootRect[0];
    table._kernelRootY = rootRect[1];
  } else if (table._kernelRootX === undefined) {
    table._kernelRootX = 0;
    table._kernelRootY = 0;
  }
  const krx = table._kernelRootX || 0;
  const kry = table._kernelRootY || 0;
  void baseX; void baseY;

  let hasTransform = false;
  for (const entry of extracted.entries) {
    let idx = table.localIndicesByKernelId.get(entry.id);
    if (idx === undefined && options.byLocalIndex === true && entry.id >= 0 && entry.id < (table.localRects.length >>> 2)) {
      idx = entry.id;
    }
    if (idx === undefined || idx < 0) continue;
    const tKey = options.localIndices ? options.localIndices[idx] : idx;
    const transform = lookupTransform(options.transforms, tKey) || lookupTransform(options.transforms, entry.id);
    const tr = applyLocalTransform(entry.rect, transform);
    const b = idx * 4;
    table.localRects[b] = f32(tr.rect[0] - krx);
    table.localRects[b + 1] = f32(tr.rect[1] - kry);
    table.localRects[b + 2] = f32(tr.rect[2]);
    table.localRects[b + 3] = f32(tr.rect[3]);
    if (tr.mode === TRANSFORM_NON_AXIS_ALIGNED) {
      nonAxis.add(idx);
      hasTransform = true;
    } else if (options.transforms || tr.mode === TRANSFORM_AXIS_ALIGNED) {
      nonAxis.delete(idx);
      if (tr.mode === TRANSFORM_AXIS_ALIGNED) hasTransform = true;
    }
  }

  table.nonAxisAlignedNodes = Array.from(nonAxis).sort((a, b) => a - b);
  if (hasTransform || table.nonAxisAlignedNodes.length > 0) {
    table.transformMode = table.nonAxisAlignedNodes.length > 0 ? TRANSFORM_NON_AXIS_ALIGNED : TRANSFORM_AXIS_ALIGNED;
  }
  table.frameStamp = extracted.frameStamp || (table.frameStamp + 1);
  if (options.originX !== undefined) table.originX = f32(options.originX);
  if (options.originY !== undefined) table.originY = f32(options.originY);
  if (options.scrollX !== undefined) table.scrollX = f32(options.scrollX);
  if (options.scrollY !== undefined) table.scrollY = f32(options.scrollY);
  refreshTableScreenRects(table);
  table.lastSync = { appliedCount: extracted.entries.length, fullSnapshot: isFull, removedCount: (extracted.removedIds || []).length, frameStamp: table.frameStamp };
  return table;
}

/**
 * Build a geometryStore compatible with LayoutScheduler (`get`/`set`/`delete`/`onCommit`)
 * and L2 geometry readers. Also understands `src/runtime/geometry.mjs` handles.
 */
export function buildGeometryStore(options = {}) {
  const records = new Map();
  const bindings = new Map();
  const listeners = new Set();
  let originFor = typeof options.originFor === 'function' ? options.originFor : null;

  const store = {
    records,
    bindings,
    get(key) {
      return records.get(key);
    },
    set(key, rec) {
      records.set(key, rec);
      return rec;
    },
    has(key) {
      return records.has(key) || bindings.has(key);
    },
    delete(key) {
      bindings.delete(key);
      return records.delete(key);
    },
    clear() {
      records.clear();
      bindings.clear();
    },
    keys() { return records.keys(); },
    values() { return records.values(); },
    entries() { return records.entries(); },
    [Symbol.iterator]() { return records[Symbol.iterator](); },

    setOriginResolver(fn) { originFor = fn; return store; },

    register(key, binding = {}) {
      const nodeIds = binding.nodeIds ? Array.from(binding.nodeIds) : [];
      const table = binding.table || createGeometryTable({
        nodeIds,
        relativeRects: binding.relativeRects,
        originX: binding.originX || 0,
        originY: binding.originY || 0,
        scrollX: binding.scrollX || 0,
        scrollY: binding.scrollY || 0,
      });
      const wrapped = { ...binding, nodeIds: table.nodeIds, table };
      bindings.set(key, wrapped);
      return wrapped;
    },
    bind(key, binding) {
      return store.register(key, binding);
    },
    getBinding(key) {
      return bindings.get(key) || null;
    },

    onCommit(event, record) {
      const key = event && event.instanceId !== undefined ? event.instanceId : (record && record.instanceId);
      const bound = bindings.get(key);
      if (bound && record && record.relativeRects) {
        const len = Math.min(record.relativeRects.length, bound.table.localRects.length);
        for (let i = 0; i < len; i += 1) bound.table.localRects[i] = record.relativeRects[i];
        refreshTableScreenRects(bound.table);
      }
      for (const fn of listeners) {
        try { fn(event, record); } catch {}
      }
    },

    subscribe(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },

    syncFromSoA(key, soaOrResponse, opts2 = {}) {
      const bound = bindings.get(key);
      if (!bound) return null;
      const origin = originFor ? originFor(key, bound) : undefined;
      syncGeometryTableFromSoA(bound.table, soaOrResponse, Object.assign({
        nodeIds: bound.nodeIds,
        originX: origin && origin.x !== undefined ? origin.x : undefined,
        originY: origin && origin.y !== undefined ? origin.y : undefined,
        scrollX: origin && origin.scrollX !== undefined ? origin.scrollX : undefined,
        scrollY: origin && origin.scrollY !== undefined ? origin.scrollY : undefined,
        transforms: bound.transforms,
      }, opts2));
      return bound.table;
    },

    updateOrigin(key, x, y, scrollX, scrollY) {
      const bound = bindings.get(key);
      if (bound) setTableOrigin(bound.table, x, y, scrollX, scrollY);
      const rec = records.get(key);
      if (rec && Number.isFinite(x) && Number.isFinite(y)) {
        rec.originX = f32(x);
        rec.originY = f32(y);
      }
      return Boolean(bound || rec);
    },

    getRelativeRect(key, localIndex = 0) {
      if (isRuntimeHandle(key)) return runtimeRelativeRect(key);
      if (isObject(key) && key.store) return runtimeRelativeRect(key);
      if (!Number.isInteger(localIndex) || localIndex < 0) {
        throw new RangeError(`getRelativeRect: localIndex must be a non-negative integer, got ${String(localIndex)}`);
      }
      const bound = bindings.get(key);
      const rel = bound ? bound.table.relativeRects : records.get(key)?.relativeRects;
      if (!rel) return null;
      const b = localIndex * 4;
      if (b + 3 >= rel.length) return null;
      return makeRect(rel[b], rel[b + 1], rel[b + 2], rel[b + 3]);
    },

    relativeRect(key, localIndex = 0) {
      return store.getRelativeRect(key, localIndex);
    },

    getAbsoluteRect(key, localIndex = 0) {
      if (isRuntimeHandle(key) || (isObject(key) && key.store && key.slotIndex !== undefined)) {
        return runtimeAbsoluteRect(key);
      }
      if (!Number.isInteger(localIndex) || localIndex < 0) {
        throw new RangeError(`getAbsoluteRect: localIndex must be a non-negative integer, got ${String(localIndex)}`);
      }
      const rec = records.get(key);
      const bound = bindings.get(key);
      const abs = rec && rec.absoluteRects;
      if (abs) {
        const b = localIndex * 4;
        if (b + 3 < abs.length) return makeRect(abs[b], abs[b + 1], abs[b + 2], abs[b + 3]);
      }
      if (bound) {
        const t = bound.table;
        const b = localIndex * 4;
        const ox = f32(t.originX - t.scrollX);
        const oy = f32(t.originY - t.scrollY);
        return makeRect(t.relativeRects[b] + ox, t.relativeRects[b + 1] + oy, t.relativeRects[b + 2], t.relativeRects[b + 3]);
      }
      return store.getRelativeRect(key, localIndex);
    },

    absoluteRect(key, localIndex = 0) {
      return store.getAbsoluteRect(key, localIndex);
    },

    clientRect(key, localIndex) {
      return store.getAbsoluteRect(key, localIndex || 0);
    },

    getBoundingClientRect(key, localIndex) {
      return store.getAbsoluteRect(key, localIndex || 0);
    },

    getClientRects(key) {
      if (isRuntimeHandle(key) || (isObject(key) && key.store && key.slotIndex !== undefined)) {
        return [runtimeAbsoluteRect(key)];
      }
      const rec = records.get(key);
      const bound = bindings.get(key);
      const count = rec && rec.absoluteRects ? (rec.absoluteRects.length >>> 2) : (bound ? (bound.table.relativeRects.length >>> 2) : 0);
      const out = [];
      for (let i = 0; i < count; i += 1) out.push(store.getAbsoluteRect(key, i));
      return out;
    },

    transformMode(key) {
      const bound = bindings.get(key);
      return bound ? bound.table.transformMode : TRANSFORM_NONE;
    },

    nonAxisAlignedNodes(key) {
      const bound = bindings.get(key);
      return bound ? bound.table.nonAxisAlignedNodes.slice() : [];
    },
  };

  return store;
}
