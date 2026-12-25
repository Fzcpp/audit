import { DIRTY_GEOM } from './dirty.mjs';
import { resolveHandleRecord } from './instances.mjs';

// G0 relative-box service.
// Precision contract: every coordinate transform here is performed with f32
// rounding (Math.fround) at each add/subtract step. Because the G0 JS path
// composes base + offset in a different order than a single-step kernel solve,
// this module does NOT promise cross-path f32 bit-for-bit equality. The box
// acceptance contract is the <=0.5px box gate (see 04-LAYOUT-AND-TEXT-PIPELINE
// section 3.5); callers must compare with that gate rather than to_bits().

function f32(value) {
  return Math.fround(value);
}

function assertFiniteNumber(value, label) {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new TypeError(`${label}: expected finite number, got ${String(value)}`);
  }
}

function readRectFields(record) {
  const f32View = record.views.f32;
  const fieldMap = record.template.fieldMap;
  return {
    x0: f32View[fieldMap.get('rect.x0').index],
    y0: f32View[fieldMap.get('rect.y0').index],
    x1: f32View[fieldMap.get('rect.x1').index],
    y1: f32View[fieldMap.get('rect.y1').index],
  };
}

export function relativeRect(handle) {
  const record = resolveHandleRecord(handle);
  const base = readRectFields(record);
  const x0 = f32(base.x0);
  const y0 = f32(base.y0);
  const x1 = f32(base.x1);
  const y1 = f32(base.y1);
  return {
    x0,
    y0,
    x1,
    y1,
    width: f32(x1 - x0),
    height: f32(y1 - y0),
  };
}

export function absoluteRect(handle) {
  const record = resolveHandleRecord(handle);
  const base = readRectFields(record);
  const g0 = record.g0;
  const offsetX = f32(g0.offsetX);
  const offsetY = f32(g0.offsetY);
  const x0 = f32(base.x0 + offsetX);
  const y0 = f32(base.y0 + offsetY);
  const x1 = f32(base.x1 + offsetX);
  const y1 = f32(base.y1 + offsetY);
  return {
    x0,
    y0,
    x1,
    y1,
    width: f32(x1 - x0),
    height: f32(y1 - y0),
  };
}

export function setOffset(handle, x, y) {
  assertFiniteNumber(x, 'setOffset.x');
  assertFiniteNumber(y, 'setOffset.y');
  const record = resolveHandleRecord(handle);
  const nextX = f32(x);
  const nextY = f32(y);
  assertFiniteNumber(nextX, 'setOffset.x');
  assertFiniteNumber(nextY, 'setOffset.y');
  const changed = record.g0.offsetX !== nextX || record.g0.offsetY !== nextY;
  record.g0.offsetX = nextX;
  record.g0.offsetY = nextY;
  if (changed) record.dirty.mark(DIRTY_GEOM);
  return { x: nextX, y: nextY, changed };
}

export function getOffset(handle) {
  const record = resolveHandleRecord(handle);
  return { x: record.g0.offsetX, y: record.g0.offsetY };
}

export function setG0Guard(handle, guard) {
  if (!guard || typeof guard !== 'object') {
    throw new TypeError('setG0Guard: guard must be an object with metricsRev and rootPx');
  }
  assertFiniteNumber(guard.metricsRev, 'setG0Guard.metricsRev');
  assertFiniteNumber(guard.rootPx, 'setG0Guard.rootPx');
  const record = resolveHandleRecord(handle);
  record.g0.metricsRev = guard.metricsRev;
  record.g0.rootPx = guard.rootPx;
  record.g0.valid = true;
  return { metricsRev: record.g0.metricsRev, rootPx: record.g0.rootPx, valid: true };
}

export function invalidateG0(handle) {
  const record = resolveHandleRecord(handle);
  record.g0.valid = false;
  return record.g0;
}

function g0StateOf(target) {
  if (!target || typeof target !== 'object') return null;
  if (target.store) {
    try {
      return resolveHandleRecord(target).g0;
    } catch {
      return null;
    }
  }
  if ('metricsRev' in target || 'rootPx' in target || 'valid' in target) return target;
  return null;
}

export function canUseG0(target, guard) {
  if (!guard || typeof guard !== 'object') return false;
  if (guard.widthChanged !== false || guard.advancesChanged !== false) return false;
  if (typeof guard.metricsRev !== 'number' || !Number.isFinite(guard.metricsRev)) return false;
  if (typeof guard.rootPx !== 'number' || !Number.isFinite(guard.rootPx)) return false;
  const state = g0StateOf(target);
  if (!state) return false;
  if (state.valid === false) return false;
  if (state.metricsRev !== guard.metricsRev) return false;
  if (state.rootPx !== guard.rootPx) return false;
  return true;
}

export function g0MissReason(handle, guard) {
  if (canUseG0(handle, guard)) return null;
  if (!guard || typeof guard !== 'object'
    || guard.widthChanged === undefined || guard.advancesChanged === undefined
    || typeof guard.metricsRev !== 'number' || !Number.isFinite(guard.metricsRev)
    || typeof guard.rootPx !== 'number' || !Number.isFinite(guard.rootPx)) {
    return 'g0-guard-invalid';
  }
  if (guard.widthChanged !== false || guard.advancesChanged !== false) {
    return 'g0-width-or-advance-changed';
  }
  let state = null;
  try {
    state = resolveHandleRecord(handle).g0;
  } catch {
    return 'g0-invalid-handle';
  }
  if (state.valid === false) return 'g0-invalid';
  if (state.metricsRev !== guard.metricsRev || state.rootPx !== guard.rootPx) {
    return 'g0-global-epoch-changed';
  }
  return 'g0-guard-miss';
}

export function resolveG0Route(handle, guard) {
  if (canUseG0(handle, guard)) {
    return { tier: 1, useL2: false, reason: null };
  }
  return { tier: 2, useL2: true, reason: g0MissReason(handle, guard) };
}

export function hitTest(instances, x, y) {
  assertFiniteNumber(x, 'hitTest.x');
  assertFiniteNumber(y, 'hitTest.y');
  if (instances == null || typeof instances === 'string' || typeof instances[Symbol.iterator] !== 'function') {
    throw new TypeError('hitTest: instances must be an iterable of instance handles');
  }
  let list;
  if (Array.isArray(instances)) {
    list = instances;
  } else {
    list = Array.from(instances);
  }
  // The list is treated as the paint order list (back-to-front): the last
  // entry is topmost. Extending to explicit z/order buckets can replace this
  // reverse scan without changing the containment/visibility contract.
  for (let i = list.length - 1; i >= 0; i -= 1) {
    const handle = list[i];
    let record;
    try {
      record = resolveHandleRecord(handle);
    } catch {
      continue;
    }
    const visibleField = record.template.visibleFlagField;
    if (visibleField && record.views.u16[visibleField.index] === 0) continue;
    const rect = absoluteRect(handle);
    if (x >= rect.x0 && x <= rect.x1 && y >= rect.y0 && y <= rect.y1) {
      return handle;
    }
  }
  return null;
}
