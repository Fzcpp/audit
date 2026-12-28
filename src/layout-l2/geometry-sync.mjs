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

function safeIsArray(v) {
  try {
    return Array.isArray(v);
  } catch {
    return false;
  }
}

function safeIsView(v) {
  try {
    return ArrayBuffer.isView(v);
  } catch {
    return false;
  }
}

function safeIsMap(v) {
  try {
    return v instanceof Map;
  } catch {
    return false;
  }
}

function isArrayLike(v) {
  try {
    return (safeIsArray(v) || safeIsView(v)) && !(v instanceof DataView) && typeof v.length === 'number';
  } catch {
    return false;
  }
}

function isRuntimeHandle(v) {
  if (!isObject(v)) return false;
  try {
    const store = v.store;
    return Boolean(store) && typeof store._requireRecord === 'function' && Number.isInteger(v.slotIndex);
  } catch {
    return false;
  }
}

// Read one property without letting a hostile getter / revoked proxy crash
// the geometry pipeline. Returns undefined when the read itself throws.
function safeGet(obj, key) {
  try {
    return obj != null ? obj[key] : undefined;
  } catch {
    return undefined;
  }
}

// Coerce any value to a finite float32 coordinate, never throwing: BigInt and
// plain numeric strings keep their numeric value (existing `Number(v) || 0`
// behaviour for valid inputs), NaN/Infinity/-Infinity/non-numeric values,
// hostile valueOf / Symbol.toPrimitive, and Symbols all collapse to 0.
// -0 normalizes to +0 so downstream `=== 0` and Object.is checks stay stable.
function safeCoord(v) {
  try {
    const n = Number(v);
    if (!Number.isFinite(n)) return 0;
    const r = Math.fround(n);
    return r === 0 ? 0 : r;
  } catch {
    return 0;
  }
}

// Like safeCoord but without float32 rounding, for normalizeMatrix which
// returns plain doubles (existing convention).
function safeNum(v) {
  try {
    const n = Number(v);
    return Number.isFinite(n) ? (n === 0 ? 0 : n) : 0;
  } catch {
    return 0;
  }
}

const MAX_COLLECTION_LENGTH = 1 << 24;

// Length reads must never trust a fabricated length: a proxy/array-like
// claiming 4e9 elements (or a huge typed-array view) would otherwise drive
// unbounded allocation/iteration. Real layout tables for one component are
// orders of magnitude smaller; anything past the cap is treated as empty
// (all-zero rects / no entries) rather than truncating valid payloads in
// normal use. The cap applies to the claimed *element* length.
function collectionLength(v) {
  try {
    const n = Math.floor(Number(v && v.length));
    return Number.isFinite(n) && n > 0 && n <= MAX_COLLECTION_LENGTH ? n : 0;
  } catch {
    return 0;
  }
}

function collectionGet(v, i) {
  try {
    return v != null ? v[i] : undefined;
  } catch {
    return undefined;
  }
}

// Bounded length of a plain array without invoking a hostile length getter:
// real arrays report their length directly; over-cap lengths read as empty.
function safeArrayLength(v) {
  try {
    const n = v.length;
    return Number.isInteger(n) && n >= 0 && n <= MAX_COLLECTION_LENGTH ? n : 0;
  } catch {
    return 0;
  }
}

// Read one property and write it back, both never-throw: a frozen/sealed
// table or a hostile setter must not crash the sync pipeline. A failed
// write leaves the previous value (callers read with safeGet).
function safeSet(obj, key, value) {
  try {
    obj[key] = value;
    return true;
  } catch {
    return false;
  }
}

function safeCall(fn, thisArg, ...args) {
  try {
    return fn.apply(thisArg, args);
  } catch {
    return undefined;
  }
}

function nodeIdsLength(table) {
  const ids = safeGet(table, 'nodeIds');
  if (safeIsArray(ids)) return safeArrayLength(ids);
  return collectionLength(ids);
}

function toNodeIdArray(value) {
  if (value == null) return [];
  if (safeIsArray(value) || safeIsView(value)) {
    const len = collectionLength(value);
    const out = new Array(len);
    for (let i = 0; i < len; i += 1) out[i] = collectionGet(value, i);
    return out;
  }
  try {
    const iterFn = safeGet(value, Symbol.iterator);
    if (typeof iterFn === 'function') {
      const out = [];
      for (const item of value) {
        out.push(item);
        if (out.length > MAX_COLLECTION_LENGTH) return [];
      }
      return out;
    }
  } catch {
    return [];
  }
  return [];
}

export function makeRect(x, y, w, h) {
  // makeRect historically accepted any Number()-coercible coordinate
  // (BigInt, numeric strings) and collapsed NaN to 0 via `Number(v) || 0`.
  // safeCoord preserves that for finite values, maps Infinity/NaN to 0, and
  // never leaks a hostile valueOf/Symbol.toPrimitive error to callers.
  const rect = { x: safeCoord(x), y: safeCoord(y), w: safeCoord(w), h: safeCoord(h) };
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
  // Hostile array-likes (throwing length/index traps) must not crash callers:
  // fall through to the identity/no-transform defaults below.
  let arrayLike = false;
  try {
    arrayLike = isArrayLike(input);
  } catch {
    arrayLike = false;
  }
  if (arrayLike) {
    const len = collectionLength(input);
    if (len === 6) return [0, 1, 2, 3, 4, 5].map((i) => safeNum(collectionGet(input, i)));
    if (len >= 16) return [0, 1, 4, 5, 12, 13].map((i) => safeNum(collectionGet(input, i)));
    if (len > 0) return IDENTITY.slice();
    // Empty array-like: fall through to object/string handling (identity).
  }
  if (isObject(input)) {
    if ('a' in input) return [safeGet(input, 'a') ?? 1, safeGet(input, 'b') ?? 0, safeGet(input, 'c') ?? 0, safeGet(input, 'd') ?? 1, safeGet(input, 'e') ?? safeGet(input, 'tx') ?? 0, safeGet(input, 'f') ?? safeGet(input, 'ty') ?? 0].map((v) => safeNum(v));
    if ('m11' in input) return [safeGet(input, 'm11') ?? 1, safeGet(input, 'm12') ?? 0, safeGet(input, 'm21') ?? 0, safeGet(input, 'm22') ?? 1, safeGet(input, 'm41') ?? 0, safeGet(input, 'm42') ?? 0].map((v) => safeNum(v));
    if ('tx' in input || 'ty' in input) return [1, 0, 0, 1, safeNum(safeGet(input, 'tx')), safeNum(safeGet(input, 'ty'))];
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
  let m = null;
  try {
    m = normalizeMatrix(matrix);
  } catch {
    m = null;
  }
  m = m || IDENTITY;
  // normalizeMatrix can return a {nonAxisAligned} marker object;
  // its numeric slots are undefined, which correctly reads as non-axis-aligned.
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
  if (isObject(transform) && safeGet(transform, 'nonAxisAligned')) {
    const m = normalizeMatrix(safeGet(transform, 'matrix') || [0, 1, -1, 0, 0, 0]) || IDENTITY;
    return { rect: transformRectAabb(rect, m), mode: TRANSFORM_NON_AXIS_ALIGNED };
  }
  let m = null;
  try {
    m = normalizeMatrix(transform);
  } catch {
    return { rect, mode: TRANSFORM_NONE };
  }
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
  try {
    const getFn = safeGet(transforms, 'get');
    if (typeof getFn === 'function') return safeCall(getFn, transforms, key) || null;
    // get present but not callable: fall through to own-property lookup.
  } catch {
    return null;
  }
  try {
    if (isArrayLike(transforms) || isObject(transforms)) {
      // Own-property lookup only: inherited keys such as '__proto__' or
      // 'constructor' must never resolve to a prototype-chain transform.
      if (key != null && Object.prototype.hasOwnProperty.call(transforms, key)) {
        return safeGet(transforms, key) || null;
      }
      return null;
    }
  } catch {
    return null;
  }
  return null;
}

function isSoaShape(value) {
  if (!isObject(value)) return false;
  // A read of boxRect on a hostile proxy throws; treat that as "not SoA".
  const boxRect = safeGet(value, 'boxRect');
  if (boxRect === undefined || boxRect === null) return false;
  return safeIsArray(boxRect) || safeIsView(boxRect);
}

function optsRecord(options) {
  return options !== null && typeof options === 'object' ? options : {};
}

/**
 * Extracts entries from LK2 result formats:
 * - Lk2Session.soa (preallocated SoA with boxIds, boxRect, boxFlags, boxDirtyStamp, frameStamp, fullSnapshot, removedIds)
 * - { boxesSoA } / { relativeRects } / { rects } / { boxes } / Float32Array [x,y,w,h,...]
 */
export function extractSoaEntries(source, options) {
  const opts = optsRecord(options);
  const empty = (fullSnapshot) => ({ entries: [], removedIds: [], fullSnapshot: Boolean(fullSnapshot), status: 0, frameStamp: 0 });
  if (!source || (typeof source !== 'object' && typeof source !== 'function')) {
    return empty(safeGet(opts, 'fullSnapshot'));
  }

  // Hostile sources (throwing getters / revoked proxies) extract as empty
  // instead of crashing the sync pipeline; sparse kernel payloads are
  // untrusted at this boundary by design.
  try {
    return extractSoaEntriesInner(source, opts);
  } catch {
    return empty(safeGet(opts, 'fullSnapshot'));
  }
}

function extractSoaEntriesInner(source, options) {
  const boxesSoA = safeGet(source, 'boxesSoA');
  if (boxesSoA !== undefined) {
    const inner = extractSoaEntries(boxesSoA, options);
    const status = safeGet(source, 'status');
    return {
      ...inner,
      status: status !== undefined ? status : inner.status,
      fullSnapshot: Boolean(inner.fullSnapshot || safeGet(source, 'fullSnapshot') || ((safeNum(safeGet(source, 'flags'))) & 1)),
    };
  }

  if (isSoaShape(source)) {
    const soa = source;
    const status = safeGet(soa, 'status') !== undefined ? safeGet(soa, 'status') : (safeGet(options, 'status') !== undefined ? safeGet(options, 'status') : 0);
    const flags = safeNum(safeGet(soa, 'flags'));
    const fullSnapshot = safeGet(soa, 'fullSnapshot') === true || (flags & 1) !== 0 || safeGet(options, 'fullSnapshot') === true;
    const dirtyStamp = safeGet(soa, 'boxDirtyStamp');
    const frameStampRaw = safeGet(soa, 'frameStamp');
    const frameStampNum = Number(frameStampRaw);
    const useDirtyFilter = !fullSnapshot && safeGet(options, 'onlyDirty') !== false && dirtyStamp != null && frameStampRaw;
    const boxRect = safeGet(soa, 'boxRect');
    const boxIds = safeGet(soa, 'boxIds');
    const idsLength = boxIds != null ? collectionLength(boxIds) : 0;
    const rectLength = collectionLength(boxRect);
    const capacity = Math.min(idsLength ? idsLength : Infinity, Math.floor(rectLength / 4));
    const entries = [];
    for (let slot = 0; slot < capacity; slot += 1) {
      const id = boxIds != null ? collectionGet(boxIds, slot) : slot + 1;
      if (!id || id === 0xffffffff) continue;
      if (useDirtyFilter && Number(collectionGet(dirtyStamp, slot)) !== frameStampNum) continue;
      const base = slot * 4;
      entries.push({
        id,
        slot,
        flags: safeGet(soa, 'boxFlags') != null ? collectionGet(safeGet(soa, 'boxFlags'), slot) : 3,
        rect: [safeCoord(collectionGet(boxRect, base)), safeCoord(collectionGet(boxRect, base + 1)), safeCoord(collectionGet(boxRect, base + 2)), safeCoord(collectionGet(boxRect, base + 3))],
      });
    }
    const removedIds = [];
    const removed = safeGet(soa, 'removedIds');
    if (!fullSnapshot && removed != null && safeNum(safeGet(soa, 'removedCount')) > 0) {
      const n = Math.min(Math.floor(safeNum(safeGet(soa, 'removedCount'))), collectionLength(removed));
      for (let i = 0; i < n; i += 1) removedIds.push(collectionGet(removed, i));
    }
    return { entries, removedIds, fullSnapshot, status, frameStamp: frameStampRaw || 0 };
  }

  const rectsValue = safeGet(source, 'rects');
  const relativeRectsValue = safeGet(source, 'relativeRects');
  if (rectsValue !== undefined || relativeRectsValue !== undefined) {
    const flat = rectsValue !== undefined ? rectsValue : relativeRectsValue;
    const ids = safeGet(source, 'boxIds') || safeGet(source, 'nodeIds') || safeGet(source, 'ids') || safeGet(options, 'nodeIds') || null;
    const entries = [];
    const flatLen = collectionLength(flat);
    for (let i = 0; i + 3 < flatLen; i += 4) {
      const k = i >>> 2;
      const id = ids != null && collectionLength(ids) > k ? collectionGet(ids, k) : k + 1;
      entries.push({ id, rect: [safeCoord(collectionGet(flat, i)), safeCoord(collectionGet(flat, i + 1)), safeCoord(collectionGet(flat, i + 2)), safeCoord(collectionGet(flat, i + 3))] });
    }
    const fullSnapshot = safeGet(source, 'fullSnapshot') !== undefined ? Boolean(safeGet(source, 'fullSnapshot')) : (safeGet(options, 'kind') !== 'delta');
    return { entries, removedIds: [], fullSnapshot, status: safeGet(source, 'status') || 0, frameStamp: safeGet(source, 'frameStamp') || 0 };
  }

  // Own-property boxes check avoids matching an inherited 'boxes' array on a
  // prototype chain and keeps hostile proxies on the empty path.
  if (safeIsArray(safeGet(source, 'boxes')) && Object.prototype.hasOwnProperty.call(source, 'boxes')) {
    const boxes = safeGet(source, 'boxes');
    const boxesLen = safeIsArray(boxes) ? collectionLength(boxes) : 0;
    const entries = [];
    for (let i = 0; i < boxesLen; i += 1) {
      const b = collectionGet(boxes, i);
      // Null / non-object box entries extract as an all-zero rect instead of
      // crashing the whole sync on one malformed element.
      const rRaw = isObject(b) ? (safeGet(b, 'rect') || b) : null;
      const r = rRaw != null && (typeof rRaw === 'object' || typeof rRaw === 'function') ? rRaw : {};
      const rawId = isObject(b) ? (safeGet(b, 'id') !== undefined ? safeGet(b, 'id') : (safeGet(b, 'nodeId') !== undefined ? safeGet(b, 'nodeId') : i + 1)) : i + 1;
      entries.push({
        id: rawId,
        rect: [
          safeCoord(safeGet(r, 0) !== undefined ? safeGet(r, 0) : safeGet(r, 'x')),
          safeCoord(safeGet(r, 1) !== undefined ? safeGet(r, 1) : safeGet(r, 'y')),
          safeCoord(safeGet(r, 2) !== undefined ? safeGet(r, 2) : (safeGet(r, 'w') !== undefined ? safeGet(r, 'w') : safeGet(r, 'width'))),
          safeCoord(safeGet(r, 3) !== undefined ? safeGet(r, 3) : (safeGet(r, 'h') !== undefined ? safeGet(r, 'h') : safeGet(r, 'height'))),
        ],
      });
    }
    return { entries, removedIds: [], fullSnapshot: Boolean(safeGet(source, 'fullSnapshot')), status: safeGet(source, 'status') || 0, frameStamp: safeGet(source, 'frameStamp') || 0 };
  }

  let isFlatArray = false;
  try {
    isFlatArray = isArrayLike(source);
  } catch {
    isFlatArray = false;
  }
  if (isFlatArray) {
    const ids = safeGet(options, 'nodeIds') || null;
    const srcLen = collectionLength(source);
    const count = ids != null ? Math.min(collectionLength(ids), Math.floor(srcLen / 4)) : Math.floor(srcLen / 4);
    const entries = [];
    for (let i = 0; i < count; i += 1) {
      entries.push({ id: ids != null ? collectionGet(ids, i) : i + 1, rect: [safeCoord(collectionGet(source, i * 4)), safeCoord(collectionGet(source, i * 4 + 1)), safeCoord(collectionGet(source, i * 4 + 2)), safeCoord(collectionGet(source, i * 4 + 3))] });
    }
    return { entries, removedIds: [], fullSnapshot: safeGet(options, 'fullSnapshot') !== undefined ? Boolean(safeGet(options, 'fullSnapshot')) : safeGet(options, 'kind') !== 'delta', status: 0, frameStamp: 0 };
  }

  return { entries: [], removedIds: [], fullSnapshot: Boolean(safeGet(options, 'fullSnapshot')), status: 0, frameStamp: 0 };
}

export function createGeometryTable(options) {
  const opts = optsRecord(options);
  const nodeIds = toNodeIdArray(safeGet(opts, 'nodeIds'));
  const initialRaw = safeGet(opts, 'relativeRects') || safeGet(opts, 'initialRects');
  // Accept plain number arrays as well as typed arrays: store.register
  // documents binding.relativeRects without restricting the container type,
  // and plain arrays previously crashed on `.subarray`.
  let initial = null;
  try {
    initial = initialRaw != null && collectionLength(initialRaw) > 0
      ? ((safeIsArray(initialRaw) || safeIsView(initialRaw)) && !(initialRaw instanceof DataView) ? initialRaw : null)
      : null;
  } catch {
    initial = null;
  }
  const initialLen = initial != null ? collectionLength(initial) : 0;
  const count = Math.max(nodeIds.length, initial ? Math.floor(initialLen / 4) : 0, 1);
  const table = {
    nodeIds,
    localIndicesByKernelId: new Map(nodeIds.map((id, idx) => [id, idx])),
    localRects: new Float32Array(count * 4),
    relativeRects: new Float32Array(count * 4),
    screenRects: new Float32Array(count * 4),
    originX: safeCoord(safeGet(opts, 'originX')),
    originY: safeCoord(safeGet(opts, 'originY')),
    scrollX: safeCoord(safeGet(opts, 'scrollX')),
    scrollY: safeCoord(safeGet(opts, 'scrollY')),
    transformMode: TRANSFORM_NONE,
    nonAxisAlignedNodes: [],
    frameStamp: 0,
  };
  if (initial) {
    const n = Math.min(initialLen, table.localRects.length);
    for (let i = 0; i < n; i += 1) table.localRects[i] = safeCoord(collectionGet(initial, i));
    table.relativeRects.set(table.localRects);
    table.screenRects.set(table.localRects);
  }
  refreshTableScreenRects(table);
  return table;
}

function isTableLike(table) {
  if (!isObject(table)) return false;
  const local = safeGet(table, 'localRects');
  const rel = safeGet(table, 'relativeRects');
  const scr = safeGet(table, 'screenRects');
  return safeIsView(local) && safeIsView(rel) && safeIsView(scr);
}

export function refreshTableScreenRects(table) {
  if (!isTableLike(table)) return table;
  const ox = safeCoord(safeNum(safeGet(table, 'originX')) - safeNum(safeGet(table, 'scrollX')));
  const oy = safeCoord(safeNum(safeGet(table, 'originY')) - safeNum(safeGet(table, 'scrollY')));
  const local = safeGet(table, 'localRects');
  const rel = safeGet(table, 'relativeRects');
  const scr = safeGet(table, 'screenRects');
  const n = Math.min(collectionLength(local), collectionLength(rel), collectionLength(scr));
  for (let i = 0; i + 3 < n; i += 4) {
    rel[i] = safeCoord(collectionGet(local, i));
    rel[i + 1] = safeCoord(collectionGet(local, i + 1));
    rel[i + 2] = safeCoord(collectionGet(local, i + 2));
    rel[i + 3] = safeCoord(collectionGet(local, i + 3));
    scr[i] = safeCoord(safeNum(collectionGet(local, i)) + ox);
    scr[i + 1] = safeCoord(safeNum(collectionGet(local, i + 1)) + oy);
    scr[i + 2] = safeCoord(collectionGet(local, i + 2));
    scr[i + 3] = safeCoord(collectionGet(local, i + 3));
  }
  return table;
}

export function setTableOrigin(table, x, y, scrollX, scrollY) {
  if (!isTableLike(table)) return table;
  // Writes go through safeSet: a frozen/sealed table ignores origin updates
  // instead of throwing TypeError into the caller (strict-mode assignment).
  if (Number.isFinite(x)) safeSet(table, 'originX', safeCoord(x));
  if (Number.isFinite(y)) safeSet(table, 'originY', safeCoord(y));
  if (Number.isFinite(scrollX)) safeSet(table, 'scrollX', safeCoord(scrollX));
  if (Number.isFinite(scrollY)) safeSet(table, 'scrollY', safeCoord(scrollY));
  refreshTableScreenRects(table);
  return table;
}

/**
 * Sync kernel boxes into component-relative localRects (relative to component root box origin)
 * and screenRects (origin + localRects - scroll).
 * LK2 layout boxes from layout_kernel.wasm do NOT include CSS visual transforms or scrollTop offsets,
 * so pure G0 scroll/position panning must be applied here via origin/scroll offsets, never re-run kernel.
 */
export function syncGeometryTableFromSoA(table, soaOrResponse, options) {
  if (!isTableLike(table)) return table;
  const opts = optsRecord(options);
  const extracted = extractSoaEntries(soaOrResponse, opts);
  const optNodeIds = safeGet(opts, 'nodeIds');
  if (optNodeIds && nodeIdsLength(table) === 0) {
    const ids = toNodeIdArray(optNodeIds);
    safeSet(table, 'nodeIds', ids);
    safeSet(table, 'localIndicesByKernelId', new Map(ids.map((id, idx) => [id, idx])));
  }

  const needed = Math.max(nodeIdsLength(table) * 4, collectionLength(safeGet(table, 'localRects')));
  const localNow = safeGet(table, 'localRects');
  if (collectionLength(localNow) !== needed) {
    const l = new Float32Array(needed); l.set(localNow); safeSet(table, 'localRects', l);
    const r = new Float32Array(needed); r.set(safeGet(table, 'relativeRects')); safeSet(table, 'relativeRects', r);
    const s = new Float32Array(needed); s.set(safeGet(table, 'screenRects')); safeSet(table, 'screenRects', s);
  }
  const localRects = safeGet(table, 'localRects');
  const localLen = collectionLength(localRects);

  const isFull = extracted.fullSnapshot || safeGet(opts, 'kind') === 'full' || safeGet(opts, 'forceFull') === true;
  if (isFull) {
    try { localRects.fill(0); } catch { /* read-only store: sync still refreshes derived rects */ }
  }

  const indexMapRaw = safeGet(table, 'localIndicesByKernelId');
  const indexMap = safeIsMap(indexMapRaw) ? indexMapRaw : new Map();
  const indexMapGet = safeGet(indexMap, 'get');
  for (const rid of extracted.removedIds || []) {
    let idx;
    if (typeof indexMapGet === 'function') idx = safeCall(indexMapGet, indexMap, rid);
    if (idx === undefined) continue;
    const b = Math.floor(Number(idx)) * 4;
    if (!Number.isFinite(b) || b < 0 || b + 3 >= localLen) continue;
    localRects[b] = 0; localRects[b + 1] = 0; localRects[b + 2] = 0; localRects[b + 3] = 0;
  }

  const prevNonAxis = safeGet(table, 'nonAxisAlignedNodes');
  const nonAxis = new Set(safeGet(opts, 'resetNonAxis') ? [] : (safeIsArray(prevNonAxis) ? prevNonAxis : []));
  const tableNodeIdsRaw = safeGet(table, 'nodeIds');
  const nodeIdsArr = safeIsArray(tableNodeIdsRaw) ? tableNodeIdsRaw : [];
  const rootId = safeArrayLength(nodeIdsArr) > 0 ? collectionGet(nodeIdsArr, 0) : null;
  let rootRect = null;
  for (const e of extracted.entries) {
    if (rootId !== null && e.id === rootId) { rootRect = e.rect; break; }
  }

  let krx;
  let kry;
  if (rootRect) {
    krx = safeNum(rootRect[0]);
    kry = safeNum(rootRect[1]);
    safeSet(table, '_kernelRootX', krx);
    safeSet(table, '_kernelRootY', kry);
  } else if (safeGet(table, '_kernelRootX') === undefined) {
    krx = 0;
    kry = 0;
    safeSet(table, '_kernelRootX', 0);
    safeSet(table, '_kernelRootY', 0);
  } else {
    krx = safeNum(safeGet(table, '_kernelRootX'));
    kry = safeNum(safeGet(table, '_kernelRootY'));
  }

  const hasTransformsOpt = safeGet(opts, 'transforms') != null;
  const localIndicesOpt = safeGet(opts, 'localIndices');
  let hasTransform = false;
  for (const entry of extracted.entries) {
    let idx;
    if (typeof indexMapGet === 'function') idx = safeCall(indexMapGet, indexMap, entry.id);
    if (idx === undefined && safeGet(opts, 'byLocalIndex') === true
      && Number.isInteger(entry.id) && entry.id >= 0 && entry.id < (localLen >>> 2)) {
      idx = entry.id;
    }
    if (idx === undefined || !(Number.isFinite(Number(idx))) || Number(idx) < 0) continue;
    idx = Math.floor(Number(idx));
    const tKey = localIndicesOpt != null ? collectionGet(localIndicesOpt, idx) : idx;
    const transform = lookupTransform(safeGet(opts, 'transforms'), tKey) || lookupTransform(safeGet(opts, 'transforms'), entry.id);
    const srcRect = [safeCoord(entry.rect[0]), safeCoord(entry.rect[1]), safeCoord(entry.rect[2]), safeCoord(entry.rect[3])];
    const tr = applyLocalTransform(srcRect, transform);
    const b = idx * 4;
    if (b + 3 >= localLen) continue;
    localRects[b] = safeCoord(safeNum(tr.rect[0]) - krx);
    localRects[b + 1] = safeCoord(safeNum(tr.rect[1]) - kry);
    localRects[b + 2] = safeCoord(tr.rect[2]);
    localRects[b + 3] = safeCoord(tr.rect[3]);
    if (tr.mode === TRANSFORM_NON_AXIS_ALIGNED) {
      nonAxis.add(idx);
      hasTransform = true;
    } else if (hasTransformsOpt || tr.mode === TRANSFORM_AXIS_ALIGNED) {
      nonAxis.delete(idx);
      if (tr.mode === TRANSFORM_AXIS_ALIGNED) hasTransform = true;
    }
  }

  const nonAxisArr = Array.from(nonAxis).sort((a, b) => a - b);
  safeSet(table, 'nonAxisAlignedNodes', nonAxisArr);
  if (hasTransform || nonAxisArr.length > 0) {
    safeSet(table, 'transformMode', nonAxisArr.length > 0 ? TRANSFORM_NON_AXIS_ALIGNED : TRANSFORM_AXIS_ALIGNED);
  }
  const extractedStamp = safeNum(extracted.frameStamp);
  const nextStamp = extractedStamp || (safeNum(safeGet(table, 'frameStamp')) + 1);
  safeSet(table, 'frameStamp', nextStamp);
  if (safeGet(opts, 'originX') !== undefined) safeSet(table, 'originX', safeCoord(safeGet(opts, 'originX')));
  if (safeGet(opts, 'originY') !== undefined) safeSet(table, 'originY', safeCoord(safeGet(opts, 'originY')));
  if (safeGet(opts, 'scrollX') !== undefined) safeSet(table, 'scrollX', safeCoord(safeGet(opts, 'scrollX')));
  if (safeGet(opts, 'scrollY') !== undefined) safeSet(table, 'scrollY', safeCoord(safeGet(opts, 'scrollY')));
  refreshTableScreenRects(table);
  safeSet(table, 'lastSync', { appliedCount: (extracted.entries || []).length, fullSnapshot: isFull, removedCount: (extracted.removedIds || []).length, frameStamp: safeNum(safeGet(table, 'frameStamp')) });
  return table;
}

/**
 * Build a geometryStore compatible with LayoutScheduler (`get`/`set`/`delete`/`onCommit`)
 * and L2 geometry readers. Also understands `src/runtime/geometry.mjs` handles.
 */
export function buildGeometryStore(options) {
  const opts = optsRecord(options);
  const records = new Map();
  const bindings = new Map();
  const listeners = new Set();
  let originFor = typeof safeGet(opts, 'originFor') === 'function' ? safeGet(opts, 'originFor') : null;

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

    setOriginResolver(fn) {
      // Non-function resolvers are ignored rather than stored: a later
      // syncFromSoA must not crash mid-sync on a bad resolver registration.
      if (typeof fn === 'function') originFor = fn;
      return store;
    },

    register(key, binding) {
      const bind = binding !== null && typeof binding === 'object' ? binding : {};
      const nodeIdsIn = safeGet(bind, 'nodeIds');
      const tableIn = safeGet(bind, 'table');
      const table = isTableLike(tableIn) ? tableIn : createGeometryTable({
        nodeIds: nodeIdsIn,
        relativeRects: safeGet(bind, 'relativeRects'),
        originX: safeGet(bind, 'originX'),
        originY: safeGet(bind, 'originY'),
        scrollX: safeGet(bind, 'scrollX'),
        scrollY: safeGet(bind, 'scrollY'),
      });
      const wrapped = { ...bind, nodeIds: safeIsArray(safeGet(table, 'nodeIds')) ? safeGet(table, 'nodeIds') : toNodeIdArray(nodeIdsIn), table };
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
      let key;
      try {
        key = event && safeGet(event, 'instanceId') !== undefined ? safeGet(event, 'instanceId') : (record && safeGet(record, 'instanceId'));
      } catch {
        key = undefined;
      }
      const bound = key !== undefined ? bindings.get(key) : undefined;
      if (bound && record && safeGet(record, 'relativeRects')) {
        const source = safeGet(record, 'relativeRects');
        const target = safeGet(bound.table, 'localRects');
        const len = Math.min(collectionLength(source), target ? collectionLength(target) : 0);
        for (let i = 0; i < len; i += 1) target[i] = safeCoord(collectionGet(source, i));
        refreshTableScreenRects(bound.table);
      }
      for (const fn of listeners) {
        try { fn(event, record); } catch {}
      }
    },

    subscribe(fn) {
      if (typeof fn === 'function') listeners.add(fn);
      return () => listeners.delete(fn);
    },

    syncFromSoA(key, soaOrResponse, opts2) {
      const bound = bindings.get(key);
      if (!bound) return null;
      let origin;
      if (originFor) {
        try {
          origin = originFor(key, bound);
        } catch {
          origin = undefined;
        }
      }
      const extra = opts2 !== null && typeof opts2 === 'object' ? opts2 : {};
      syncGeometryTableFromSoA(bound.table, soaOrResponse, Object.assign({
        nodeIds: bound.nodeIds,
        originX: origin && safeGet(origin, 'x') !== undefined ? safeGet(origin, 'x') : undefined,
        originY: origin && safeGet(origin, 'y') !== undefined ? safeGet(origin, 'y') : undefined,
        scrollX: origin && safeGet(origin, 'scrollX') !== undefined ? safeGet(origin, 'scrollX') : undefined,
        scrollY: origin && safeGet(origin, 'scrollY') !== undefined ? safeGet(origin, 'scrollY') : undefined,
        transforms: safeGet(bound, 'transforms'),
      }, extra));
      return bound.table;
    },

    updateOrigin(key, x, y, scrollX, scrollY) {
      const bound = bindings.get(key);
      if (bound) setTableOrigin(bound.table, x, y, scrollX, scrollY);
      const rec = records.get(key);
      if (rec && Number.isFinite(x) && Number.isFinite(y)) {
        safeSet(rec, 'originX', safeCoord(x));
        safeSet(rec, 'originY', safeCoord(y));
      }
      return Boolean(bound || rec);
    },

    getRelativeRect(key, localIndex = 0) {
      if (isRuntimeHandle(key)) return runtimeRelativeRect(key);
      if (isObject(key) && safeGet(key, 'store')) return runtimeRelativeRect(key);
      if (!Number.isInteger(localIndex) || localIndex < 0) {
        throw new RangeError(`getRelativeRect: localIndex must be a non-negative integer, got ${String(localIndex)}`);
      }
      const bound = bindings.get(key);
      const rec = records.get(key);
      const rel = bound ? safeGet(bound.table, 'relativeRects') : (rec ? safeGet(rec, 'relativeRects') : undefined);
      if (!rel) return null;
      const b = localIndex * 4;
      if (b + 3 >= collectionLength(rel)) return null;
      return makeRect(collectionGet(rel, b), collectionGet(rel, b + 1), collectionGet(rel, b + 2), collectionGet(rel, b + 3));
    },

    relativeRect(key, localIndex = 0) {
      return store.getRelativeRect(key, localIndex);
    },

    getAbsoluteRect(key, localIndex = 0) {
      if (isRuntimeHandle(key) || (isObject(key) && safeGet(key, 'store') && safeGet(key, 'slotIndex') !== undefined)) {
        return runtimeAbsoluteRect(key);
      }
      if (!Number.isInteger(localIndex) || localIndex < 0) {
        throw new RangeError(`getAbsoluteRect: localIndex must be a non-negative integer, got ${String(localIndex)}`);
      }
      const rec = records.get(key);
      const bound = bindings.get(key);
      const abs = rec ? safeGet(rec, 'absoluteRects') : undefined;
      if (abs) {
        const b = localIndex * 4;
        if (b + 3 < collectionLength(abs)) return makeRect(collectionGet(abs, b), collectionGet(abs, b + 1), collectionGet(abs, b + 2), collectionGet(abs, b + 3));
      }
      if (bound) {
        const t = bound.table;
        if (!isTableLike(t)) return store.getRelativeRect(key, localIndex);
        const rel = safeGet(t, 'relativeRects');
        const b = localIndex * 4;
        // Out-of-range local indexes return null (matching getRelativeRect),
        // never a fabricated all-zero rect at an unallocated slot.
        if (b + 3 >= collectionLength(rel)) return null;
        const ox = safeCoord(safeNum(safeGet(t, 'originX')) - safeNum(safeGet(t, 'scrollX')));
        const oy = safeCoord(safeNum(safeGet(t, 'originY')) - safeNum(safeGet(t, 'scrollY')));
        return makeRect(safeNum(collectionGet(rel, b)) + ox, safeNum(collectionGet(rel, b + 1)) + oy, collectionGet(rel, b + 2), collectionGet(rel, b + 3));
      }
      return store.getRelativeRect(key, localIndex);
    },

    absoluteRect(key, localIndex = 0) {
      return store.getAbsoluteRect(key, localIndex);
    },

    clientRect(key, localIndex) {
      // localIndex || 0 historically collapsed every falsy index to 0,
      // including '' and false; keep that for omitted/undefined/null/0 but
      // let invalid truthy indexes (negative, fractional, BigInt, hostile)
      // fail with the same RangeError as getAbsoluteRect instead of silently
      // indexing slot 0.
      const idx = localIndex === undefined || localIndex === null || localIndex === 0 ? 0 : localIndex;
      return store.getAbsoluteRect(key, idx);
    },

    getBoundingClientRect(key, localIndex) {
      const idx = localIndex === undefined || localIndex === null || localIndex === 0 ? 0 : localIndex;
      return store.getAbsoluteRect(key, idx);
    },

    getClientRects(key) {
      try {
        if (isRuntimeHandle(key) || (isObject(key) && safeGet(key, 'store') && safeGet(key, 'slotIndex') !== undefined)) {
          return [runtimeAbsoluteRect(key)];
        }
      } catch {
        return [];
      }
      const rec = records.get(key);
      const bound = bindings.get(key);
      const count = rec && safeGet(rec, 'absoluteRects') ? Math.floor(collectionLength(safeGet(rec, 'absoluteRects')) / 4) : (bound && isTableLike(safeGet(bound, 'table')) ? Math.floor(collectionLength(safeGet(safeGet(bound, 'table'), 'relativeRects')) / 4) : 0);
      const out = [];
      for (let i = 0; i < count; i += 1) out.push(store.getAbsoluteRect(key, i));
      return out;
    },

    transformMode(key) {
      const bound = bindings.get(key);
      return bound ? (safeGet(safeGet(bound, 'table'), 'transformMode') || TRANSFORM_NONE) : TRANSFORM_NONE;
    },

    nonAxisAlignedNodes(key) {
      const bound = bindings.get(key);
      const nodes = bound ? safeGet(safeGet(bound, 'table'), 'nonAxisAlignedNodes') : null;
      return safeIsArray(nodes) ? nodes.slice() : [];
    },
  };

  return store;
}
