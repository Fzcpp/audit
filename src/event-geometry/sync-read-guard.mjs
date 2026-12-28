import { DIRTY_GEOM } from '../layout-scheduler/scheduler.mjs';

export const SYNC_FLUSH_REASON = 'geometry-read';
export const DIRTY_GEOM_LEVEL = DIRTY_GEOM;

export const GEOMETRY_METHOD_NAMES = Object.freeze(['getBoundingClientRect', 'getClientRects']);
export const GEOMETRY_PROP_NAMES = Object.freeze([
  'offsetWidth', 'offsetHeight', 'offsetLeft', 'offsetTop',
  'clientWidth', 'clientHeight', 'clientLeft', 'clientTop',
  'scrollTop', 'scrollLeft', 'scrollWidth', 'scrollHeight',
]);
export const GUARDED_GEOMETRY_NAMES = Object.freeze([...GEOMETRY_METHOD_NAMES, ...GEOMETRY_PROP_NAMES]);

const SCROLL_NAMES = new Set(['scrollTop', 'scrollLeft', 'scrollWidth', 'scrollHeight']);
const MASK_GEOM_OR_LAYOUT = 0x06;
const MASK_LAYOUT = 0x04;
const MAX_CHAIN_DEPTH = 1024;
const HISTORY_LIMIT = 256;

function isObject(value) {
  return value !== null && (typeof value === 'object' || typeof value === 'function');
}

function finiteOr(value, fallback) {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

function defaultClock() {
  const perf = globalThis.performance;
  if (perf && typeof perf.now === 'function') return perf.now();
  return Date.now();
}

function makeDomRect(x, y, w, h) {
  const nx = finiteOr(Number(x), 0);
  const ny = finiteOr(Number(y), 0);
  const nw = finiteOr(Number(w), 0);
  const nh = finiteOr(Number(h), 0);
  const rect = {
    x: nx,
    y: ny,
    width: nw,
    height: nh,
    top: ny,
    left: nx,
    right: nx + nw,
    bottom: ny + nh,
  };
  Object.defineProperties(rect, {
    w: { get() { return this.width; }, enumerable: false },
    h: { get() { return this.height; }, enumerable: false },
    toJSON: {
      value() {
        return { x: this.x, y: this.y, width: this.width, height: this.height, top: this.top, left: this.left, right: this.right, bottom: this.bottom };
      },
      enumerable: false,
    },
  });
  return rect;
}

function toDomRect(raw) {
  if (raw == null) return null;
  if (Array.isArray(raw) || ArrayBuffer.isView(raw)) {
    return makeDomRect(raw[0], raw[1], raw[2], raw[3]);
  }
  if (typeof raw !== 'object') return null;
  const left = raw.left !== undefined ? raw.left : (raw.x !== undefined ? raw.x : 0);
  const top = raw.top !== undefined ? raw.top : (raw.y !== undefined ? raw.y : 0);
  let width = raw.width !== undefined ? raw.width : raw.w;
  let height = raw.height !== undefined ? raw.height : raw.h;
  if (width === undefined && raw.right !== undefined) width = Number(raw.right) - Number(left);
  if (height === undefined && raw.bottom !== undefined) height = Number(raw.bottom) - Number(top);
  const out = makeDomRect(raw.x !== undefined ? raw.x : left, raw.y !== undefined ? raw.y : top, width || 0, height || 0);
  if (raw.right !== undefined && Number.isFinite(Number(raw.right)) && width === undefined) out.right = Number(raw.right);
  if (raw.bottom !== undefined && Number.isFinite(Number(raw.bottom)) && height === undefined) out.bottom = Number(raw.bottom);
  return out;
}

function makeRectList(rects) {
  const list = rects.slice();
  Object.defineProperty(list, 'item', {
    value(index) {
      return index >= 0 && index < list.length ? list[index] : null;
    },
    enumerable: false,
  });
  return list;
}

export function createSyncReadGuard(options = {}) {
  if (!isObject(options)) throw new TypeError('createSyncReadGuard: options object is required');
  const {
    scheduler,
    readNativeRect,
    readNativeOffset,
    getScrollInfo,
    clock: clockOpt,
    metrics: metricsSink,
  } = options;
  if (!scheduler || typeof scheduler.flush !== 'function') {
    throw new TypeError('createSyncReadGuard: scheduler with flush(reason) is required');
  }

  const clock = typeof clockOpt === 'function' ? clockOpt : defaultClock;
  const resolveInstanceIdOpt = options.resolveInstanceId || options.getInstanceId || null;
  const hasPendingWritesOpt = options.hasPendingWrites || null;
  const flushGlobalQueueOnUnownedRead = options.flushGlobalQueueOnUnownedRead === true;

  const instancesByTarget = new WeakMap();
  const proxyTargets = new WeakMap();
  const installedOriginals = new WeakMap();
  const boundMethodCache = new WeakMap();

  const stats = {
    syncFlushCount: 0,
    cleanReadHits: 0,
    readCount: 0,
    flushCount: 0,
    flushMsTotal: 0,
    lastSyncFlushMs: 0,
    lastReason: null,
    reason: null,
    lastTrigger: null,
    lastApi: null,
    lastInstanceId: null,
    reasonCounts: Object.create(null),
    triggerCounts: Object.create(null),
    apiCounts: Object.create(null),
  };
  const flushHistory = [];
  let readDepth = 0;

  function unwrap(target) {
    let current = target;
    const seen = new Set();
    while (isObject(current) && proxyTargets.has(current) && !seen.has(current)) {
      seen.add(current);
      current = proxyTargets.get(current);
    }
    return current;
  }

  function getRecord(instanceId) {
    if (instanceId === undefined || instanceId === null) return null;
    if (scheduler.records && typeof scheduler.records.get === 'function') {
      const rec = scheduler.records.get(instanceId);
      if (rec) return rec;
    }
    if (typeof scheduler.getInstanceRecord === 'function') {
      try { return scheduler.getInstanceRecord(instanceId) || null; } catch { return null; }
    }
    if (typeof scheduler.getInstance === 'function') {
      try { return scheduler.getInstance(instanceId) || null; } catch { return null; }
    }
    return null;
  }

  function resolveTarget(rawTarget, explicitInstanceId = null) {
    const target = unwrap(rawTarget);
    let instanceId = explicitInstanceId !== undefined && explicitInstanceId !== null ? explicitInstanceId : null;
    if (isObject(instanceId)) instanceId = instanceId.instanceId ?? instanceId.id ?? null;
    if (instanceId == null && isObject(target) && instancesByTarget.has(target)) {
      instanceId = instancesByTarget.get(target);
    }
    if (instanceId == null && (typeof target === 'string' || typeof target === 'number')) {
      instanceId = target;
    }
    if (instanceId == null && isObject(target)) {
      if (typeof resolveInstanceIdOpt === 'function') {
        const resolved = resolveInstanceIdOpt(target);
        if (resolved !== undefined && resolved !== null) instanceId = resolved;
      }
      if (instanceId == null) {
        const candidate = target.instanceId
          ?? target.irInstanceId
          ?? target.__instanceId
          ?? target._instanceId
          ?? target.irInstance?.instanceId
          ?? target.dataset?.instanceId;
        if (candidate !== undefined && candidate !== null) instanceId = candidate;
      }
    }
    let record = instanceId !== null ? getRecord(instanceId) : null;
    if (!record && isObject(target) && typeof target.dirtyLevel === 'number' && target.relativeRects) {
      record = target;
      if (instanceId === null) instanceId = target.instanceId ?? null;
    }
    return { target, instanceId, record };
  }

  function getAncestors(record) {
    const out = [];
    const seen = new Set([record]);
    let current = record;
    for (let i = 0; i < MAX_CHAIN_DEPTH; i += 1) {
      const parentId = current.parentInstanceId ?? current.parentId;
      if (parentId === undefined || parentId === null) break;
      const parent = getRecord(parentId);
      if (!parent || seen.has(parent)) break;
      seen.add(parent);
      out.push(parent);
      current = parent;
    }
    return out;
  }

  function hasUncommittedOrigin(record) {
    return record.originDirty === true || (scheduler.originQueue && typeof scheduler.originQueue.has === 'function' && scheduler.originQueue.has(record.instanceId));
  }

  function dirtyLevelOf(record) {
    if (typeof record.dirtyLevel === 'number') return record.dirtyLevel;
    const mask = record.dirtyMask || 0;
    if ((mask & MASK_LAYOUT) !== 0) return 3;
    if ((mask & 0x02) !== 0) return DIRTY_GEOM;
    if ((mask & 0x01) !== 0) return 1;
    return 0;
  }

  function checkPendingWrites(target, instanceId) {
    if (typeof hasPendingWritesOpt === 'function') {
      if (hasPendingWritesOpt(target, instanceId)) return true;
    } else if (hasPendingWritesOpt === true) {
      return true;
    } else if (hasPendingWritesOpt && typeof hasPendingWritesOpt === 'object') {
      if (typeof hasPendingWritesOpt.size === 'number' && hasPendingWritesOpt.size > 0) return true;
    }
    if (isObject(target)) {
      if (target.__pendingGeometryWrite === true || target.pendingGeometryWrite === true) return true;
    }
    if (typeof options.getPendingWriteCount === 'function' && options.getPendingWriteCount() > 0) return true;
    return false;
  }

  function hasGlobalGeometryPending() {
    return ((scheduler.layoutQueue?.size || 0) + (scheduler.geomQueue?.size || 0)
      + (scheduler.originQueue?.size || 0)) > 0;
  }

  function evaluateNeed(resolved) {
    const { target, instanceId, record, checkGlobalPending } = resolved;
    if (record) {
      const ancestors = getAncestors(record);
      const originSelf = hasUncommittedOrigin(record);
      const originAncestor = ancestors.some((a) => hasUncommittedOrigin(a));
      if (record.faulted || record.l3FallbackPending) {
        if (originSelf) return { need: true, trigger: 'uncommitted-origin' };
        if (originAncestor) return { need: true, trigger: 'uncommitted-ancestor-origin' };
      } else {
        const level = dirtyLevelOf(record);
        if (level >= DIRTY_GEOM || (record.dirtyMask & MASK_GEOM_OR_LAYOUT) !== 0 || (record.needsLayoutRetry === true && (record.dirtyMask & MASK_LAYOUT) !== 0)) {
          return { need: true, trigger: level >= 3 || (record.dirtyMask & MASK_LAYOUT) !== 0 ? 'dirty-layout' : 'dirty-geom' };
        }
        if (originSelf) return { need: true, trigger: 'uncommitted-origin' };
        if (originAncestor) return { need: true, trigger: 'uncommitted-ancestor-origin' };
        const dirtyAncestor = ancestors.find((a) => !a.faulted && !a.l3FallbackPending
          && (dirtyLevelOf(a) >= DIRTY_GEOM || (a.dirtyMask & MASK_GEOM_OR_LAYOUT) !== 0));
        if (dirtyAncestor) return { need: true, trigger: 'ancestor-dirty' };
      }
    }

    if (checkPendingWrites(target, instanceId)) {
      const batchDepth = Number(scheduler.batchDepth || 0);
      return { need: true, trigger: batchDepth > 0 ? 'batch-pending' : 'pending-write' };
    }

    const batchDepth = Number(scheduler.batchDepth || 0);
    if (batchDepth > 0) {
      const geomPending = (scheduler.layoutQueue?.size || 0) + (scheduler.geomQueue?.size || 0)
        + (scheduler.originQueue?.size || 0);
      if (geomPending > 0) return { need: true, trigger: 'batch-pending' };
      if (flushGlobalQueueOnUnownedRead && !record && (scheduler.fieldQueue?.size || 0) > 0) {
        return { need: true, trigger: 'batch-pending' };
      }
    }

    if (checkGlobalPending && (hasGlobalGeometryPending() || checkPendingWrites(target, instanceId))) {
      return { need: true, trigger: 'batch-pending' };
    }

    return { need: false, trigger: null };
  }

  function mirrorMetricsToSink() {
    if (!metricsSink || typeof metricsSink !== 'object') return;
    try {
      metricsSink.syncFlushCount = stats.syncFlushCount;
      metricsSink.cleanReadHits = stats.cleanReadHits;
      metricsSink.reason = stats.reason;
      metricsSink.lastReason = stats.lastReason;
      metricsSink.lastSyncFlushReason = stats.lastReason;
      metricsSink.lastFlushTrigger = stats.lastTrigger;
      metricsSink.reasonCounts = Object.assign({}, stats.reasonCounts);
    } catch {
      // frozen or read-only sink: hook callbacks below still fire if present
    }
  }

  function performSyncFlush(resolved, apiName, trigger) {
    const { record, instanceId } = resolved;
    if (scheduler.flushing) {
      throw new Error(`SyncReadGuard.${apiName}: synchronous geometry read during active flush (instance ${String(instanceId)})`);
    }
    if (record && record.needsLayoutRetry && (record.dirtyMask & MASK_LAYOUT) !== 0) {
      record.needsLayoutRetry = false;
      record.faulted = false;
      if (scheduler.layoutQueue && typeof scheduler.layoutQueue.set === 'function') {
        scheduler.layoutQueue.set(record.instanceId, true);
      }
    }

    const schedMetrics = scheduler.metrics || null;
    const schedSyncBefore = schedMetrics && typeof schedMetrics.syncFlushCount === 'number' ? schedMetrics.syncFlushCount : 0;
    const start = Number(clock()) || 0;
    let summary;
    try {
      summary = scheduler.flush(SYNC_FLUSH_REASON);
    } catch (err) {
      // A failed flush must surface as an explicit sync-read error. The
      // caller never receives the stale committed rect as if it were fresh.
      const wrapped = new Error(
        `SyncReadGuard.${String(apiName)}: synchronous flush failed (${SYNC_FLUSH_REASON}): ${err && err.message ? err.message : String(err)}`,
      );
      wrapped.name = 'SyncReadFlushError';
      wrapped.cause = err;
      wrapped.reason = SYNC_FLUSH_REASON;
      wrapped.trigger = trigger;
      wrapped.api = apiName;
      wrapped.instanceId = instanceId ?? null;
      throw wrapped;
    }
    if (summary && typeof summary === 'object' && Array.isArray(summary.failedInstanceIds)
      && summary.failedInstanceIds.length > 0
      && (instanceId === null || instanceId === undefined || summary.failedInstanceIds.includes(instanceId))) {
      const wrapped = new Error(
        `SyncReadGuard.${String(apiName)}: synchronous flush reported failure for instance ${String(instanceId)} (${SYNC_FLUSH_REASON})`,
      );
      wrapped.name = 'SyncReadFlushError';
      wrapped.reason = SYNC_FLUSH_REASON;
      wrapped.trigger = trigger;
      wrapped.api = apiName;
      wrapped.instanceId = instanceId ?? null;
      wrapped.failedInstanceIds = summary.failedInstanceIds.slice();
      throw wrapped;
    }
    const end = Number(clock()) || 0;
    const durationMs = Math.max(0, end - start);

    if (schedMetrics && schedMetrics.syncFlushCount === schedSyncBefore) {
      schedMetrics.syncFlushCount = schedSyncBefore + 1;
      schedMetrics.syncFlushReason = (schedMetrics.syncFlushReason || 0) + 1;
      schedMetrics.lastSyncFlushReason = SYNC_FLUSH_REASON;
      schedMetrics.lastSyncFlushApi = apiName;
      if (schedMetrics.syncFlushReasonCounts && typeof schedMetrics.syncFlushReasonCounts === 'object') {
        const rc = schedMetrics.syncFlushReasonCounts;
        rc[SYNC_FLUSH_REASON] = (rc[SYNC_FLUSH_REASON] || 0) + 1;
        rc[trigger] = (rc[trigger] || 0) + 1;
      }
    }

    stats.syncFlushCount += 1;
    stats.flushCount += 1;
    stats.flushMsTotal += durationMs;
    stats.lastSyncFlushMs = durationMs;
    stats.lastReason = SYNC_FLUSH_REASON;
    stats.reason = SYNC_FLUSH_REASON;
    stats.lastTrigger = trigger;
    stats.lastApi = apiName;
    stats.lastInstanceId = instanceId ?? null;
    stats.reasonCounts[SYNC_FLUSH_REASON] = (stats.reasonCounts[SYNC_FLUSH_REASON] || 0) + 1;
    stats.reasonCounts[trigger] = (stats.reasonCounts[trigger] || 0) + 1;
    stats.triggerCounts[trigger] = (stats.triggerCounts[trigger] || 0) + 1;
    stats.apiCounts[apiName] = (stats.apiCounts[apiName] || 0) + 1;

    flushHistory.push({
      api: apiName,
      reason: SYNC_FLUSH_REASON,
      trigger,
      instanceId: instanceId ?? null,
      timestamp: end,
      durationMs,
      kernelCalls: summary && typeof summary.kernelCalls === 'number' ? summary.kernelCalls : 0,
      processed: summary && typeof summary.processed === 'number' ? summary.processed : 0,
    });
    if (flushHistory.length > HISTORY_LIMIT) flushHistory.splice(0, flushHistory.length - HISTORY_LIMIT);

    if (metricsSink && typeof metricsSink === 'object') {
      try {
        if (typeof metricsSink.recordSyncFlush === 'function') {
          metricsSink.recordSyncFlush({ reason: SYNC_FLUSH_REASON, trigger, api: apiName, instanceId, durationMs });
        }
      } catch {
        // metrics hooks must never break a read that already flushed fresh
      }
      try {
        if (typeof metricsSink.onSyncFlush === 'function') {
          metricsSink.onSyncFlush(SYNC_FLUSH_REASON, { trigger, api: apiName, instanceId });
        }
      } catch {
        // metrics hooks must never break a read that already flushed fresh
      }
    }
    mirrorMetricsToSink();
    return summary;
  }

  function prepare(rawTarget, apiName, explicitInstanceId = null, extraFlags = null) {
    const resolved = resolveTarget(rawTarget, explicitInstanceId);
    if (extraFlags && extraFlags.checkGlobalPending) resolved.checkGlobalPending = true;
    const decision = evaluateNeed(resolved);
    stats.readCount += 1;
    if (decision.need) {
      // Depth is tracked by runGuardedRead at the public entry point, so
      // it already reads >=1 here during the flush-critical section.
      performSyncFlush(resolved, apiName, decision.trigger);
      return { ...resolved, flushed: true, trigger: decision.trigger };
    }
    stats.cleanReadHits += 1;
    stats.lastApi = apiName;
    if (metricsSink && typeof metricsSink === 'object') {
      try {
        if (typeof metricsSink.recordCleanRead === 'function') {
          metricsSink.recordCleanRead({ api: apiName, instanceId: resolved.instanceId });
        }
      } catch {
        // metrics hooks must never break a clean read
      }
      try {
        if (typeof metricsSink.onCleanRead === 'function') {
          metricsSink.onCleanRead({ api: apiName, instanceId: resolved.instanceId });
        }
      } catch {
        // metrics hooks must never break a clean read
      }
    }
    mirrorMetricsToSink();
    return { ...resolved, flushed: false, trigger: null };
  }

  function readSchedulerRectRaw(prep, localRectIndex) {
    if (prep.instanceId === null || !prep.record || typeof scheduler.getRect !== 'function') return null;
    const record = prep.record;
    const idx = localRectIndex !== undefined ? localRectIndex : (record.localRectIndex || 0);
    const schedMetrics = scheduler.metrics || null;
    const syncBefore = schedMetrics && typeof schedMetrics.syncFlushCount === 'number' ? schedMetrics.syncFlushCount : 0;
    const rect = scheduler.getRect(prep.instanceId, idx);
    const syncAfter = schedMetrics && typeof schedMetrics.syncFlushCount === 'number' ? schedMetrics.syncFlushCount : 0;
    if (syncAfter > syncBefore && !prep.flushed) {
      stats.cleanReadHits = Math.max(0, stats.cleanReadHits - 1);
      stats.syncFlushCount += (syncAfter - syncBefore);
      stats.reason = SYNC_FLUSH_REASON;
      stats.lastReason = SYNC_FLUSH_REASON;
    }
    return rect;
  }

  function readNativeOriginal(target, prop) {
    if (!isObject(target)) return undefined;
    const installed = installedOriginals.get(target);
    if (installed && installed.has(prop)) {
      const desc = installed.get(prop);
      if (desc) {
        if (typeof desc.get === 'function') return desc.get.call(target);
        return desc.value;
      }
      return undefined;
    }
    if (Object.prototype.hasOwnProperty.call(target, '__syncReadGuardInstalled')) return undefined;
    try {
      return target[prop];
    } catch {
      return undefined;
    }
  }

  function readRawRectForOffset(prep, ctx) {
    if (typeof readNativeRect === 'function') {
      const raw = readNativeRect(prep.target, ctx);
      if (raw != null) {
        const rect = toDomRect(Array.isArray(raw) && raw.length > 0 && isObject(raw[0]) ? raw[0] : raw);
        if (rect) return rect;
      }
    }
    const fromScheduler = readSchedulerRectRaw(prep, undefined);
    if (fromScheduler) return toDomRect(fromScheduler);
    const origRect = readNativeOriginal(prep.target, 'getBoundingClientRect');
    if (typeof origRect === 'function') {
      const r = origRect.call(prep.target);
      if (r) return toDomRect(r);
    }
    return makeDomRect(0, 0, 0, 0);
  }

  function getBoundingClientRect(target, options = {}) {
    return runGuardedRead(() => getBoundingClientRectImpl(target, options));
  }

  function getBoundingClientRectImpl(target, options = {}) {
    const prep = prepare(target, 'getBoundingClientRect');
    const ctx = { api: 'getBoundingClientRect', instanceId: prep.instanceId, record: prep.record, scheduler, guard };
    if (typeof readNativeRect === 'function') {
      const raw = readNativeRect(prep.target, ctx);
      if (raw != null) {
        const rect = toDomRect(Array.isArray(raw) && raw.length > 0 && isObject(raw[0]) ? raw[0] : raw);
        if (rect) return rect;
      }
    }
    const fromScheduler = readSchedulerRectRaw(prep, options.localRectIndex);
    if (fromScheduler) return toDomRect(fromScheduler);
    const orig = readNativeOriginal(prep.target, 'getBoundingClientRect');
    if (typeof orig === 'function') {
      const r = orig.call(prep.target);
      const rect = toDomRect(r);
      if (rect) return rect;
    }
    return makeDomRect(0, 0, 0, 0);
  }

  function getClientRects(target) {
    return runGuardedRead(() => getClientRectsImpl(target));
  }

  function getClientRectsImpl(target) {
    const prep = prepare(target, 'getClientRects');
    const ctx = { api: 'getClientRects', instanceId: prep.instanceId, record: prep.record, scheduler, guard };
    const customReader = typeof options.readNativeClientRects === 'function' ? options.readNativeClientRects : null;
    if (customReader) {
      const customRaw = customReader(prep.target, ctx);
      if (customRaw != null) {
        const list = Array.isArray(customRaw) || ArrayBuffer.isView(customRaw)
          ? Array.from(customRaw)
          : (Array.isArray(customRaw.rects) ? customRaw.rects : [customRaw]);
        return makeRectList(list.map((r) => toDomRect(r)).filter(Boolean));
      }
    }
    if (typeof readNativeRect === 'function') {
      const raw = readNativeRect(prep.target, ctx);
      if (Array.isArray(raw) || ArrayBuffer.isView(raw)) {
        if (raw.length === 0) return makeRectList([]);
        const first = raw[0];
        if (isObject(first)) {
          return makeRectList(Array.from(raw).map((r) => toDomRect(r)).filter(Boolean));
        }
      } else if (raw && Array.isArray(raw.rects)) {
        return makeRectList(raw.rects.map((r) => toDomRect(r)).filter(Boolean));
      } else if (raw != null) {
        const one = toDomRect(raw);
        if (one) return makeRectList([one]);
      }
    }
    if (prep.record && typeof scheduler.getClientRects === 'function') {
      const schedMetrics = scheduler.metrics || null;
      const syncBefore = schedMetrics && typeof schedMetrics.syncFlushCount === 'number' ? schedMetrics.syncFlushCount : 0;
      const rawList = scheduler.getClientRects(prep.instanceId);
      const syncAfter = schedMetrics && typeof schedMetrics.syncFlushCount === 'number' ? schedMetrics.syncFlushCount : 0;
      if (syncAfter > syncBefore && !prep.flushed) {
        stats.cleanReadHits = Math.max(0, stats.cleanReadHits - 1);
        stats.syncFlushCount += (syncAfter - syncBefore);
        stats.reason = SYNC_FLUSH_REASON;
        stats.lastReason = SYNC_FLUSH_REASON;
      }
      return makeRectList((rawList || []).map((r) => toDomRect(r)).filter(Boolean));
    }
    const rect = readRawRectForOffset(prep, ctx);
    return makeRectList(rect ? [rect] : []);
  }

  function readNumericProp(target, prop) {
    return runGuardedRead(() => readNumericPropImpl(target, prop));
  }

  function readNumericPropImpl(target, prop) {
    const prep = prepare(target, prop);
    const ctx = { api: prop, prop, instanceId: prep.instanceId, record: prep.record, scheduler, guard };
    if (SCROLL_NAMES.has(prop)) {
      if (typeof getScrollInfo === 'function') {
        const info = getScrollInfo(prep.target, prop, ctx);
        if (typeof info === 'number') return info;
        if (info && typeof info === 'object') {
          const picked = prop === 'scrollTop' ? (info.scrollTop ?? info.top ?? info.y)
            : prop === 'scrollLeft' ? (info.scrollLeft ?? info.left ?? info.x)
              : prop === 'scrollWidth' ? (info.scrollWidth ?? info.width ?? info.w)
                : (info.scrollHeight ?? info.height ?? info.h);
          if (typeof picked === 'number' && Number.isFinite(picked)) return picked;
        }
      }
      if (typeof readNativeOffset === 'function') {
        const v = readNativeOffset(prep.target, prop, ctx);
        if (typeof v === 'number' && Number.isFinite(v)) return v;
      }
      if (prep.record && typeof prep.record[prop] === 'number') return prep.record[prop];
      const orig = readNativeOriginal(prep.target, prop);
      if (typeof orig === 'number') return orig;
      if (prop === 'scrollWidth' || prop === 'scrollHeight') {
        const rect = readRawRectForOffset(prep, ctx);
        return Math.round(prop === 'scrollWidth' ? rect.width : rect.height);
      }
      return 0;
    }

    if (typeof readNativeOffset === 'function') {
      const v = readNativeOffset(prep.target, prop, ctx);
      if (typeof v === 'number' && Number.isFinite(v)) return v;
    }
    if (prep.record && typeof prep.record[prop] === 'number') return prep.record[prop];
    const orig = readNativeOriginal(prep.target, prop);
    if (typeof orig === 'number') return orig;

    const rect = readRawRectForOffset(prep, ctx);
    switch (prop) {
      case 'offsetWidth':
      case 'clientWidth':
        return Math.round(rect.width);
      case 'offsetHeight':
      case 'clientHeight':
        return Math.round(rect.height);
      case 'offsetLeft':
        return Math.round(rect.left);
      case 'offsetTop':
        return Math.round(rect.top);
      case 'clientLeft':
        return finiteOr(prep.record?.borderLeft, 0);
      case 'clientTop':
        return finiteOr(prep.record?.borderTop, 0);
      default:
        return 0;
    }
  }

  function ensureFresh(target, info = {}) {
    return runGuardedRead(() => ensureFreshImpl(target, info));
  }

  function ensureFreshImpl(target, info = {}) {
    const apiName = (info && (info.api || info.apiName)) || 'ensureFresh';
    let explicitId = info && (info.instanceId !== undefined && info.instanceId !== null ? info.instanceId : null);
    if (explicitId === null && (target === undefined || target === null) && info && Array.isArray(info.instanceIds) && info.instanceIds.length === 1) {
      explicitId = info.instanceIds[0];
    }
    const flags = { checkGlobalPending: Boolean(info && (info.checkGlobalPending === true || info.hitTest === true)) };
    const prep = prepare(target, apiName, explicitId, flags);
    return {
      flushed: prep.flushed,
      clean: !prep.flushed,
      reason: prep.flushed ? SYNC_FLUSH_REASON : null,
      trigger: prep.trigger,
      instanceId: prep.instanceId,
    };
  }

  function makeMethodDescriptor(name) {
    return {
      configurable: true,
      writable: true,
      enumerable: true,
      value: function (...args) {
        return readGuarded(this, name, ...args);
      },
    };
  }

  function makePropDescriptor(name) {
    return {
      configurable: true,
      enumerable: true,
      get() {
        return readGuarded(this, name);
      },
    };
  }

  function getDescriptor(name) {
    if (GEOMETRY_METHOD_NAMES.includes(name)) return makeMethodDescriptor(name);
    if (GEOMETRY_PROP_NAMES.includes(name)) return makePropDescriptor(name);
    throw new RangeError(`SyncReadGuard: unsupported geometry read name '${String(name)}'`);
  }

  function descriptors() {
    const out = {};
    for (const name of GUARDED_GEOMETRY_NAMES) out[name] = getDescriptor(name);
    return out;
  }

  function runGuardedRead(fn) {
    readDepth += 1;
    try {
      return fn();
    } finally {
      // Clamp at 0: resetMetrics() may run mid-read from a flush-driven
      // callback, and its finally must never drive depth negative.
      readDepth = Math.max(0, readDepth - 1);
    }
  }

  function readGuarded(target, name, ...args) {
    switch (name) {
      case 'getBoundingClientRect': return guard.getBoundingClientRect(target, ...args);
      case 'getClientRects': return guard.getClientRects(target, ...args);
      default:
        if (GEOMETRY_PROP_NAMES.includes(name)) return readNumericProp(target, name);
        throw new RangeError(`SyncReadGuard: unsupported geometry read name '${String(name)}'`);
    }
  }

  function install(target, installOptions = {}) {
    if (!isObject(target)) throw new TypeError('SyncReadGuard.install: target must be an object');
    const names = Array.isArray(installOptions.names) ? installOptions.names : GUARDED_GEOMETRY_NAMES;
    const previous = installedOriginals.get(target);
    const originals = new Map();
    for (const name of names) {
      if (previous && previous.has(name)) {
        originals.set(name, previous.get(name));
        continue;
      }
      if (!originals.has(name)) {
        originals.set(name, Object.prototype.hasOwnProperty.call(target, name)
          ? Object.getOwnPropertyDescriptor(target, name)
          : null);
      }
    }
    const applied = [];
    try {
      for (const name of names) {
        const desc = Object.assign({}, getDescriptor(name), {
          enumerable: installOptions.enumerable !== undefined ? Boolean(installOptions.enumerable) : true,
        });
        Object.defineProperty(target, name, desc);
        applied.push(name);
      }
    } catch (err) {
      for (let i = applied.length - 1; i >= 0; i -= 1) {
        const name = applied[i];
        try {
          const orig = originals.get(name);
          if (orig) Object.defineProperty(target, name, orig);
          else delete target[name];
        } catch {
          // best-effort rollback of the names applied before the failure
        }
      }
      if (previous) installedOriginals.set(target, previous);
      else installedOriginals.delete(target);
      throw err;
    }
    const merged = previous ? new Map(previous) : new Map();
    for (const [name, desc] of originals) {
      if (!merged.has(name)) merged.set(name, desc);
    }
    installedOriginals.set(target, merged);
    try {
      Object.defineProperty(target, '__syncReadGuardInstalled', { value: true, configurable: true, enumerable: false });
    } catch {
      // non-extensible marker is optional
    }
    return target;
  }

  function uninstall(target) {
    if (!isObject(target) || !installedOriginals.has(target)) return false;
    const originals = installedOriginals.get(target);
    try {
      for (const [name, desc] of originals.entries()) {
        if (desc) Object.defineProperty(target, name, desc);
        else delete target[name];
      }
    } finally {
      try { delete target.__syncReadGuardInstalled; } catch { /* marker is optional */ }
      installedOriginals.delete(target);
    }
    return true;
  }

  function wrap(target, wrapOptions = {}) {
    if (!isObject(target)) throw new TypeError('SyncReadGuard.wrap: target must be an object');
    if (wrapOptions.instanceId !== undefined && wrapOptions.instanceId !== null) {
      instancesByTarget.set(target, wrapOptions.instanceId);
    }
    let cache = boundMethodCache.get(target);
    if (!cache) {
      cache = new Map();
      boundMethodCache.set(target, cache);
    }
    const proxy = new Proxy(target, {
      get(obj, prop) {
        if (prop === '__syncReadGuardProxy') return true;
        if (typeof prop === 'string' && GEOMETRY_METHOD_NAMES.includes(prop)) {
          if (!cache.has(prop)) {
            cache.set(prop, (...args) => readGuarded(target, prop, ...args));
          }
          return cache.get(prop);
        }
        if (typeof prop === 'string' && GEOMETRY_PROP_NAMES.includes(prop)) {
          return readGuarded(target, prop);
        }
        const value = Reflect.get(obj, prop, obj);
        return typeof value === 'function' ? value.bind(obj) : value;
      },
    });
    proxyTargets.set(proxy, target);
    if (wrapOptions.instanceId !== undefined && wrapOptions.instanceId !== null) {
      instancesByTarget.set(proxy, wrapOptions.instanceId);
    }
    return proxy;
  }

  const guard = {
    scheduler,
    get syncFlushCount() { return stats.syncFlushCount; },
    get cleanReadHits() { return stats.cleanReadHits; },
    get readCount() { return stats.readCount; },
    get flushCount() { return stats.flushCount; },
    get reason() { return stats.reason; },
    get lastReason() { return stats.lastReason; },
    get lastTrigger() { return stats.lastTrigger; },
    get lastApi() { return stats.lastApi; },
    get reasonCounts() { return Object.assign({}, stats.reasonCounts); },
    get triggerCounts() { return Object.assign({}, stats.triggerCounts); },
    get apiCounts() { return Object.assign({}, stats.apiCounts); },
    get metrics() {
      return {
        syncFlushCount: stats.syncFlushCount,
        cleanReadHits: stats.cleanReadHits,
        readCount: stats.readCount,
        flushCount: stats.flushCount,
        flushMsTotal: stats.flushMsTotal,
        lastSyncFlushMs: stats.lastSyncFlushMs,
        lastReason: stats.lastReason,
        reason: stats.reason,
        lastTrigger: stats.lastTrigger,
        lastApi: stats.lastApi,
        reasonCounts: Object.assign({}, stats.reasonCounts),
        triggerCounts: Object.assign({}, stats.triggerCounts),
        apiCounts: Object.assign({}, stats.apiCounts),
      };
    },
    get flushHistory() { return flushHistory.slice(); },
    get readDepth() { return readDepth; },
    getBoundingClientRect,
    getClientRects,
    offsetWidth: (target) => readNumericProp(target, 'offsetWidth'),
    offsetHeight: (target) => readNumericProp(target, 'offsetHeight'),
    offsetLeft: (target) => readNumericProp(target, 'offsetLeft'),
    offsetTop: (target) => readNumericProp(target, 'offsetTop'),
    clientWidth: (target) => readNumericProp(target, 'clientWidth'),
    clientHeight: (target) => readNumericProp(target, 'clientHeight'),
    clientLeft: (target) => readNumericProp(target, 'clientLeft'),
    clientTop: (target) => readNumericProp(target, 'clientTop'),
    scrollTop: (target) => readNumericProp(target, 'scrollTop'),
    scrollLeft: (target) => readNumericProp(target, 'scrollLeft'),
    scrollWidth: (target) => readNumericProp(target, 'scrollWidth'),
    scrollHeight: (target) => readNumericProp(target, 'scrollHeight'),
    read(target, name, ...args) {
      return readGuarded(target, name, ...args);
    },
    ensureFresh,
    ensureGeometryFresh: ensureFresh,
    flushIfDirty: ensureFresh,
    sync: ensureFresh,
    beforeHitTest: (info = {}) => ensureFresh(info.target ?? info.shell ?? null, Object.assign({}, info, { api: info.api || 'hitTest', checkGlobalPending: true })),
    associate(target, instanceId) {
      if (!isObject(target)) throw new TypeError('SyncReadGuard.associate: target must be an object');
      instancesByTarget.set(unwrap(target), instanceId);
      return guard;
    },
    bind: (target, instanceId) => guard.associate(target, instanceId),
    wrap,
    createProxy: wrap,
    wrapElement: wrap,
    install,
    attach: install,
    uninstall,
    getDescriptor,
    descriptors,
    resetMetrics() {
      // Zero depth only when idle: sections already on the stack hold
      // outstanding increments whose finally blocks will unwind them;
      // zeroing here would drive depth negative (clamped regardless).
      if (readDepth <= 0) readDepth = 0;
      stats.syncFlushCount = 0;
      stats.cleanReadHits = 0;
      stats.readCount = 0;
      stats.flushCount = 0;
      stats.flushMsTotal = 0;
      stats.lastSyncFlushMs = 0;
      stats.lastReason = null;
      stats.reason = null;
      stats.lastTrigger = null;
      stats.lastApi = null;
      stats.lastInstanceId = null;
      for (const key of Object.keys(stats.reasonCounts)) delete stats.reasonCounts[key];
      for (const key of Object.keys(stats.triggerCounts)) delete stats.triggerCounts[key];
      for (const key of Object.keys(stats.apiCounts)) delete stats.apiCounts[key];
      flushHistory.length = 0;
      mirrorMetricsToSink();
    },
  };

  return guard;
}

export default createSyncReadGuard;
