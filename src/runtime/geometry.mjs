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

function toPlusZero(value) {
  return value === 0 ? 0 : value;
}

// Describe a rejected value without ever throwing: String() itself throws on
// null-prototype objects, and a hostile toString/[Symbol.toPrimitive] can throw
// anything. The caller's contract error must win, never the host error.
function describeValue(value) {
  try {
    return String(value);
  } catch {
    return `<${typeof value}>`;
  }
}

function assertFiniteNumber(value, label) {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new TypeError(`${label}: expected finite number, got ${describeValue(value)}`);
  }
  return toPlusZero(value);
}

// fround a finite double for f32 storage. A finite double above the f32 range
// rounds to +/-Infinity; the stored-offset contract (pinned by
// test/runtime/recheck-m204.test.mjs) rejects it with the same
// `${label}: expected finite number` TypeError the pre-check produces, never
// a stored Infinity. -0 canonicalizes to +0 so stored offsets and guard
// epochs compare/serialize identically.
function storeF32(value, label) {
  const rounded = Math.fround(value);
  if (!Number.isFinite(rounded)) {
    throw new TypeError(`${label}: expected finite number, got ${describeValue(rounded)}`);
  }
  return toPlusZero(rounded);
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
  const nextX = storeF32(assertFiniteNumber(x, 'setOffset.x'), 'setOffset.x');
  const nextY = storeF32(assertFiniteNumber(y, 'setOffset.y'), 'setOffset.y');
  const record = resolveHandleRecord(handle);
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

// Snapshot the two guard numbers exactly once each. A throwing getter, a
// throwing Proxy trap, or a revoked Proxy must surface as the contract
// TypeError below, not the host's raw error; a flip-flop getter must not
// remap a value between the finite check and the store.
function readGuardNumbers(guard, fnName) {
  let rawMetricsRev;
  let rawRootPx;
  try {
    rawMetricsRev = guard.metricsRev;
    rawRootPx = guard.rootPx;
  } catch {
    throw new TypeError(`${fnName}: guard must be an object with metricsRev and rootPx`);
  }
  const metricsRev = assertFiniteNumber(rawMetricsRev, `${fnName}.metricsRev`);
  const rootPx = assertFiniteNumber(rawRootPx, `${fnName}.rootPx`);
  return { metricsRev, rootPx };
}

export function setG0Guard(handle, guard) {
  if (!guard || typeof guard !== 'object') {
    throw new TypeError('setG0Guard: guard must be an object with metricsRev and rootPx');
  }
  const { metricsRev, rootPx } = readGuardNumbers(guard, 'setG0Guard');
  const record = resolveHandleRecord(handle);
  record.g0.metricsRev = metricsRev;
  record.g0.rootPx = rootPx;
  record.g0.valid = true;
  return { metricsRev: record.g0.metricsRev, rootPx: record.g0.rootPx, valid: true };
}

export function invalidateG0(handle) {
  const record = resolveHandleRecord(handle);
  record.g0.valid = false;
  // Return a snapshot, not the live g0 record: mutating the result must not
  // resurrect or reconfigure the stored baseline behind the caller's back.
  const g0 = record.g0;
  return {
    offsetX: g0.offsetX,
    offsetY: g0.offsetY,
    metricsRev: g0.metricsRev,
    rootPx: g0.rootPx,
    valid: g0.valid,
  };
}

// Read a guard/state field once. Any host failure (throwing getter, throwing
// Proxy trap, revoked Proxy) becomes { ok: false } so the total predicates
// below fail closed instead of leaking the host error.
function tryReadField(object, key) {
  try {
    return { ok: true, value: object[key] };
  } catch {
    return { ok: false, value: undefined };
  }
}

function isGuardObject(value) {
  return value !== null && typeof value === 'object';
}

function isFiniteGuardNumber(value) {
  return typeof value === 'number' && Number.isFinite(value);
}

// Snapshot every guard field exactly once. Returns null when the guard is not
// an object or any read throws; flag/numeric validity is judged by the
// caller on the snapshot. -0 canonicalizes to +0.
function snapshotGuard(guard) {
  if (!isGuardObject(guard)) return null;
  const widthChanged = tryReadField(guard, 'widthChanged');
  const advancesChanged = tryReadField(guard, 'advancesChanged');
  const metricsRev = tryReadField(guard, 'metricsRev');
  const rootPx = tryReadField(guard, 'rootPx');
  if (!widthChanged.ok || !advancesChanged.ok || !metricsRev.ok || !rootPx.ok) return null;
  return {
    widthChanged: widthChanged.value,
    advancesChanged: advancesChanged.value,
    metricsRev: toPlusZero(metricsRev.value),
    rootPx: toPlusZero(rootPx.value),
  };
}

// True when the guard is well-formed and reports no width/advance change.
function guardWellFormed(snapshot) {
  return snapshot !== null
    && isFiniteGuardNumber(snapshot.metricsRev)
    && isFiniteGuardNumber(snapshot.rootPx)
    && snapshot.widthChanged === false
    && snapshot.advancesChanged === false;
}

// Resolve the G0 baseline for `target` without ever throwing: a handle goes
// through resolveHandleRecord (invalid/stale handles and hostile `store`
// accessors fail closed to null); a plain state object is accepted on its
// metricsRev/rootPx/valid shape as before. Fields are read once each.
function g0StateSnapshot(target) {
  if (!isGuardObject(target)) return null;
  const store = tryReadField(target, 'store');
  if (!store.ok) return null;
  if (store.value) {
    let g0;
    try {
      g0 = resolveHandleRecord(target).g0;
    } catch {
      return null;
    }
    return snapshotState(g0);
  }
  const metricsRev = tryReadField(target, 'metricsRev');
  const rootPx = tryReadField(target, 'rootPx');
  const valid = tryReadField(target, 'valid');
  if (!metricsRev.ok && !rootPx.ok && !valid.ok) return null;
  if (!metricsRev.ok || !rootPx.ok || !valid.ok) return null;
  return {
    metricsRev: toPlusZero(metricsRev.value),
    rootPx: toPlusZero(rootPx.value),
    valid: valid.value,
  };
}

function snapshotState(state) {
  if (!isGuardObject(state)) return null;
  const metricsRev = tryReadField(state, 'metricsRev');
  const rootPx = tryReadField(state, 'rootPx');
  const valid = tryReadField(state, 'valid');
  if (!metricsRev.ok || !rootPx.ok || !valid.ok) return null;
  return {
    metricsRev: toPlusZero(metricsRev.value),
    rootPx: toPlusZero(rootPx.value),
    valid: valid.value,
  };
}

export function canUseG0(target, guard) {
  const guardSnapshot = snapshotGuard(guard);
  if (!guardWellFormed(guardSnapshot)) return false;
  const state = g0StateSnapshot(target);
  if (!state) return false;
  if (state.valid === false) return false;
  if (state.metricsRev !== guardSnapshot.metricsRev) return false;
  if (state.rootPx !== guardSnapshot.rootPx) return false;
  return true;
}

export function g0MissReason(handle, guard) {
  // A usable guard must agree with the handle baseline. Check that first so a
  // matching handle reports no miss (null) exactly as canUseG0 does; the
  // guard-invalid / width-changed / epoch reasons below only classify actual
  // misses, preserving their established precedence.
  if (canUseG0(handle, guard)) return null;
  const guardSnapshot = snapshotGuard(guard);
  if (!guardSnapshot || !isFiniteGuardNumber(guardSnapshot.metricsRev) || !isFiniteGuardNumber(guardSnapshot.rootPx)
    || guardSnapshot.widthChanged === undefined || guardSnapshot.advancesChanged === undefined) {
    return 'g0-guard-invalid';
  }
  if (guardSnapshot.widthChanged !== false || guardSnapshot.advancesChanged !== false) {
    return 'g0-width-or-advance-changed';
  }
  // From here the guard is well-formed. The miss reason is only defined for
  // real instance handles (plain state objects match above or fail as
  // invalid handles rather than a global-epoch change they cannot prove).
  const state = g0StateSnapshot(handle);
  if (!state) return 'g0-invalid-handle';
  if (state.valid === false) return 'g0-invalid';
  if (state.metricsRev !== guardSnapshot.metricsRev || state.rootPx !== guardSnapshot.rootPx) {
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
  const pointX = assertFiniteNumber(x, 'hitTest.x');
  const pointY = assertFiniteNumber(y, 'hitTest.y');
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
    if (pointX >= rect.x0 && pointX <= rect.x1 && pointY >= rect.y0 && pointY <= rect.y1) {
      return handle;
    }
  }
  return null;
}
