import {
  FALLBACK_REASON_CODES,
  L3_PIN_THRESHOLD,
  L3_WINDOW_MS,
  defaultClock,
} from '../../runtime/fallback.mjs';
import {
  FALLBACK_REASON_COUNT,
  FALLBACK_REASON_KEYS,
  createMetrics,
} from '../../runtime/metrics.mjs';
import {
  ComponentProbeTracker,
  DirtyProbeLayout,
  DEFAULT_RING_SIZE,
  createComponentProbeTracker,
  createDirtyProbeLayout,
} from './delta-probe.mjs';

export { FALLBACK_REASON_CODES, L3_WINDOW_MS, L3_PIN_THRESHOLD };

export const CIRCUIT_DECISION = Object.freeze({
  ALLOW_DELTA: 'allow-delta',
  L1: 'L1',
  L2: 'L2',
  L3: 'L3',
  PIN_L3: 'pin-l3',
  OFFSCREEN: 'offscreen',
});

const BRIDGE_MARKER = Symbol('UnifiedCircuitCoordinatorBridge');

function isObject(value) {
  return value !== null && typeof value === 'object';
}

function isSlotHandle(value) {
  return slotIdOfHandle(value) !== null;
}

function isM20HandleObject(value) {
  return isSlotHandle(value);
}

function isPositiveInt(value) {
  return Number.isInteger(value) && value > 0;
}

function isExplicitTcHandleRef(value) {
  return isSlotHandle(value) || isPositiveInt(value);
}

function isValidReasonCodeNumber(value) {
  return Number.isInteger(value) && value >= 0 && value < FALLBACK_REASON_COUNT;
}

function normalizeReasonCode(value) {
  if (isValidReasonCodeNumber(value)) return value;
  if (typeof value === 'string') {
    const key = value.trim();
    if (Object.prototype.hasOwnProperty.call(FALLBACK_REASON_CODES, key)) {
      return FALLBACK_REASON_CODES[key];
    }
    const upper = key.toUpperCase();
    if (Object.prototype.hasOwnProperty.call(FALLBACK_REASON_CODES, upper)) {
      return FALLBACK_REASON_CODES[upper];
    }
    if (/^\d+$/.test(key)) {
      const num = Number(key);
      if (isValidReasonCodeNumber(num)) return num;
    }
  }
  return FALLBACK_REASON_CODES.OTHER;
}

function toNonCircuitReasonCode(code) {
  return code === FALLBACK_REASON_CODES.CIRCUIT_OPEN || code === FALLBACK_REASON_CODES.OK
    ? FALLBACK_REASON_CODES.OTHER
    : code;
}

function safeSchedulerGetInstance(scheduler, instanceId) {
  if (!scheduler || instanceId === undefined || instanceId === null || typeof instanceId === 'object') {
    return null;
  }
  try {
    return scheduler.getInstance(instanceId);
  } catch (err) {
    if (err instanceof Error && err.message && /unknown instanceId/i.test(err.message)) return null;
    throw err;
  }
}

function schedulerInstanceFromOpts(options) {
  if (options && options.instanceId !== undefined && options.instanceId !== null) return options.instanceId;
  return undefined;
}

function tcRawOrNull(optTc, coordinator) {
  if (optTc) return coordinator._unwrapTierController(optTc);
  if (coordinator.tierController) return coordinator._unwrapTierController(coordinator.tierController);
  return null;
}

function safeDescribeValue(value) {
  try {
    if (typeof value === 'string') return "'" + value + "'";
    return String(value);
  } catch {
    return '[unprintable]';
  }
}

function safeReadField(obj, key, label) {
  try {
    return obj[key];
  } catch (err) {
    const detail = err && typeof err.message === 'string' ? err.message : 'unknown error';
    throw new TypeError(`UnifiedCircuitCoordinator: ${label} could not be read: ${detail}`);
  }
}

function isThenableValue(value) {
  if (!value || (typeof value !== 'object' && typeof value !== 'function')) return false;
  try {
    return typeof value.then === 'function';
  } catch {
    return false;
  }
}

function safeErrorReasonCode(err) {
  try {
    if (!err || (typeof err !== 'object' && typeof err !== 'function')) return FALLBACK_REASON_CODES.OTHER;
    return normalizeReasonCode(err.reasonCode);
  } catch {
    return FALLBACK_REASON_CODES.OTHER;
  }
}

function safeErrorMessage(err) {
  try {
    if (err && typeof err.message === 'string') return err.message;
    return String(err);
  } catch {
    return 'unknown error';
  }
}

function slotIdOfHandle(value) {
  if (!value || typeof value !== 'object') return null;
  try {
    const slotId = value.slotId;
    return Number.isInteger(slotId) && slotId > 0 ? slotId : null;
  } catch {
    return null;
  }
}

function readMetricsSnapshot(metrics) {
  try {
    if (!metrics || typeof metrics.snapshot !== 'function') return null;
    return metrics.snapshot() || null;
  } catch {
    return null;
  }
}

function validateCoordinatorMetrics(metrics) {
  if (!metrics || (typeof metrics !== 'object' && typeof metrics !== 'function')) {
    throw new TypeError('UnifiedCircuitCoordinator: metrics from createMetrics() is required');
  }
  let recordFallback;
  try {
    recordFallback = metrics.recordFallback;
  } catch (err) {
    throw new TypeError(`UnifiedCircuitCoordinator: metrics.recordFallback could not be read: ${safeErrorMessage(err)}`);
  }
  if (typeof recordFallback !== 'function') {
    throw new TypeError('UnifiedCircuitCoordinator: metrics from createMetrics() is required');
  }
  let tierCounts;
  try {
    tierCounts = metrics.tierCounts;
  } catch (err) {
    throw new TypeError(`UnifiedCircuitCoordinator: metrics.tierCounts could not be read: ${safeErrorMessage(err)}`);
  }
  if (!tierCounts || typeof tierCounts !== 'object') {
    throw new TypeError('UnifiedCircuitCoordinator: metrics from createMetrics() is required');
  }
  for (const key of ['l1', 'l2', 'l3', 'pinnedComponents', 'circuitOpened']) {
    let value;
    try {
      value = tierCounts[key];
    } catch (err) {
      throw new TypeError(`UnifiedCircuitCoordinator: metrics.tierCounts.${key} could not be read: ${safeErrorMessage(err)}`);
    }
    if (!Number.isInteger(value) || value < 0) {
      throw new TypeError(
        `UnifiedCircuitCoordinator: metrics.tierCounts.${key} must be a non-negative integer, got ${safeDescribeValue(value)}`,
      );
    }
    let descriptor;
    try {
      descriptor = Object.getOwnPropertyDescriptor(tierCounts, key);
    } catch (err) {
      throw new TypeError(`UnifiedCircuitCoordinator: metrics.tierCounts.${key} could not be inspected: ${safeErrorMessage(err)}`);
    }
    if (!descriptor || descriptor.writable !== true) {
      throw new TypeError(`UnifiedCircuitCoordinator: metrics.tierCounts.${key} must be writable`);
    }
  }
}

export class UnifiedCircuitCoordinator {
  constructor(options = {}) {
    if (!isObject(options)) {
      throw new TypeError('createUnifiedCircuitCoordinator: options must be an object');
    }
    const clockRaw = safeReadField(options, 'clock', 'options.clock');
    const clock = clockRaw === undefined ? defaultClock : clockRaw;
    if (typeof clock !== 'function') {
      throw new TypeError('UnifiedCircuitCoordinator: clock must be a function');
    }
    this.clock = clock;

    const windowMsRaw = safeReadField(options, 'windowMs', 'options.windowMs');
    const windowMs = windowMsRaw === undefined ? L3_WINDOW_MS : windowMsRaw;
    if (typeof windowMs !== 'number' || !Number.isFinite(windowMs) || windowMs <= 0) {
      throw new RangeError(`UnifiedCircuitCoordinator: windowMs must be a positive finite number, got ${safeDescribeValue(windowMs)}`);
    }
    this.windowMs = windowMs;

    const maxL3Raw = safeReadField(options, 'maxL3PerWindow', 'options.maxL3PerWindow');
    let maxL3PerWindow;
    if (maxL3Raw !== undefined) {
      maxL3PerWindow = maxL3Raw;
    } else {
      const thresholdRaw = safeReadField(options, 'threshold', 'options.threshold');
      maxL3PerWindow = thresholdRaw === undefined ? L3_PIN_THRESHOLD : thresholdRaw;
    }
    if (!Number.isInteger(maxL3PerWindow) || maxL3PerWindow < 0 || maxL3PerWindow >= DEFAULT_RING_SIZE) {
      throw new RangeError(`UnifiedCircuitCoordinator: maxL3PerWindow must be an integer in [0, ${DEFAULT_RING_SIZE - 1}]`);
    }
    this.maxL3PerWindow = maxL3PerWindow;

    const ringSizeRaw = safeReadField(options, 'ringSize', 'options.ringSize');
    this.ringSize = ringSizeRaw === undefined ? DEFAULT_RING_SIZE : ringSizeRaw;
    if (!Number.isInteger(this.ringSize) || this.ringSize < 6 || this.maxL3PerWindow >= this.ringSize) {
      throw new RangeError('UnifiedCircuitCoordinator: ringSize must be >= 6 and > maxL3PerWindow');
    }

    const metricsRaw = safeReadField(options, 'metrics', 'options.metrics');
    this.metrics = metricsRaw || createMetrics();
    validateCoordinatorMetrics(this.metrics);
    this.fallbackEventsByReason = Object.create(null);
    for (const key of FALLBACK_REASON_KEYS) this.fallbackEventsByReason[key] = 0;

    this._bridges = new WeakSet();
    this._bridgeToRaw = new WeakMap();
    this._rawToBridge = new WeakMap();
    const tierControllerRaw = safeReadField(options, 'tierController', 'options.tierController');
    this.tierController = tierControllerRaw ? this._unwrapTierController(tierControllerRaw) : null;
    this.scheduler = safeReadField(options, 'scheduler', 'options.scheduler') || null;
    const policyRaw = safeReadField(options, 'policy', 'options.policy');
    const fallbackPolicyRaw = safeReadField(options, 'fallbackPolicy', 'options.fallbackPolicy');
    this.policy = policyRaw || fallbackPolicyRaw || null;
    const onL3Raw = safeReadField(options, 'onL3', 'options.onL3');
    const l3HandlerRaw = safeReadField(options, 'l3Handler', 'options.l3Handler');
    this.l3Handler = typeof onL3Raw === 'function'
      ? onL3Raw
      : (typeof l3HandlerRaw === 'function' ? l3HandlerRaw : null);
    const onTransitionRaw = safeReadField(options, 'onTransition', 'options.onTransition');
    if (onTransitionRaw !== undefined && onTransitionRaw !== null && typeof onTransitionRaw !== 'function') {
      throw new TypeError('UnifiedCircuitCoordinator: onTransition must be a function');
    }
    this.onTransition = typeof onTransitionRaw === 'function' ? onTransitionRaw : null;
    this.forwardToTierController = safeReadField(options, 'forwardToTierController', 'options.forwardToTierController') !== false;
    this.autoRecordSchedulerL3 = safeReadField(options, 'autoRecordSchedulerL3', 'options.autoRecordSchedulerL3') !== false;
    this.reconcileDetachedTierControllers = safeReadField(options, 'reconcileDetachedTierControllers', 'options.reconcileDetachedTierControllers') !== false;
    this.hookSchedulerMethods = safeReadField(options, 'hookSchedulerMethods', 'options.hookSchedulerMethods') !== false;
    this.hookErrors = [];


    this._components = new Map();
    this._aliasToKey = new Map();
    this._aliases = this._aliasToKey;
    this._keySeq = 0;
    this._schedulerHooks = new WeakMap();
    this._hookStates = new WeakMap();
    this._schedulerRecordSeen = new WeakMap();

    if (this.scheduler) this.attachToScheduler(this.scheduler);
  }

  getLastHookErrors() {
    return this.hookErrors.slice();
  }

  _recordHookError(err, context) {
    const message = safeErrorMessage(err);
    this.hookErrors.push({ error: err, message, context });
    if (this.onTransition) {
      try {
        this.onTransition({ type: 'hook-error', context, message });
      } catch {}
    }
  }

  _emitTransition(event) {
    if (!this.onTransition) return;
    try {
      this.onTransition(event);
    } catch (err) {
      this._recordHookError(err, 'onTransition');
    }
  }

  _unwrapTierController(tc) {
    let current = tc;
    let hops = 0;
    while (current && isObject(current)) {
      let mapped;
      try {
        mapped = this._bridgeToRaw.has(current) ? this._bridgeToRaw.get(current) : undefined;
      } catch {
        mapped = undefined;
      }
      if (mapped !== undefined) {
        current = mapped;
        hops += 1;
        if (hops > 16) break;
        continue;
      }
      let marked = false;
      let raw;
      try {
        marked = current[BRIDGE_MARKER] === true;
        raw = marked ? current.raw : undefined;
      } catch {
        marked = false;
        raw = undefined;
      }
      if (marked && raw) {
        current = raw;
        hops += 1;
        if (hops > 16) break;
        continue;
      }
      break;
    }
    return current;
  }

  _unwrapAllTierControllers(list) {
    const out = [];
    for (const tc of list) {
      const raw = this._unwrapTierController(tc);
      if (raw && !out.includes(raw)) out.push(raw);
    }
    return out;
  }

  _now(explicitNow) {
    if (explicitNow !== undefined && explicitNow !== null) {
      if (typeof explicitNow !== 'number' || !Number.isFinite(explicitNow)) {
        throw new TypeError(`UnifiedCircuitCoordinator: timestamp must be a finite number, got ${safeDescribeValue(explicitNow)}`);
      }
      return explicitNow;
    }
    let now;
    try {
      now = this.clock();
    } catch {
      throw new TypeError('UnifiedCircuitCoordinator: clock must return a finite number, got a throwing clock');
    }
    if (typeof now !== 'number' || !Number.isFinite(now)) {
      throw new TypeError(`UnifiedCircuitCoordinator: clock must return a finite number, got ${safeDescribeValue(now)}`);
    }
    return now;
  }

  _tryNow(fallback = 0) {
    try {
      return this._now(undefined);
    } catch {
      return fallback;
    }
  }

  _countInWindowSafe(state, nowMs) {
    const now = typeof nowMs === 'number' && Number.isFinite(nowMs) ? nowMs : this._tryNow(0);
    try {
      return state.tracker.countInWindow(now);
    } catch {
      return 0;
    }
  }

  _resolveKey(idOrHandle) {
    const state = this._resolveState(idOrHandle);
    if (state) return state.key;
    if (idOrHandle === undefined || idOrHandle === null) return '__none__';
    if (isObject(idOrHandle)) return idOrHandle;
    return 'cid:' + typeof idOrHandle + ':' + String(idOrHandle);
  }

  _resolveState(idOrHandle) {
    if (idOrHandle === undefined || idOrHandle === null) return null;
    // 1) Direct alias map lookup (object handle ref or string/number logical ID):
    if (this._components.has(idOrHandle) && isObject(idOrHandle) === false && typeof idOrHandle === 'string' && idOrHandle.startsWith('ck:')) {
      const directSt = this._components.get(idOrHandle);
      if (directSt) return directSt.mergedInto || directSt;
    }
    let key = this._aliasToKey.get(idOrHandle);
    if (key !== undefined && this._components.has(key)) {
      const st = this._components.get(key);
      if (st.mergedInto) return st.mergedInto;
      return st;
    }
    // 2) Handle objects: look up namespaced M20 slot key (never bare numeric business IDs):
    if (isObject(idOrHandle)) {
      let mergedInto;
      try { mergedInto = idOrHandle.mergedInto; } catch { mergedInto = undefined; }
      if (mergedInto && mergedInto.aliases) return mergedInto;
      const slotId = slotIdOfHandle(idOrHandle);
      if (slotId !== null) {
        const slotKey = this._aliasToKey.get('m20slot:' + slotId);
        if (slotKey !== undefined && this._components.has(slotKey)) {
          const st = this._components.get(slotKey);
          if (!st.mergedInto) return st;
          return st.mergedInto;
        }
        for (const candidate of this._components.values()) {
          if (candidate.handles.has(idOrHandle)) return candidate;
        }
      }
      let nestedComponentId;
      let nestedInstanceId;
      try { nestedComponentId = idOrHandle.componentId; } catch { nestedComponentId = undefined; }
      try { nestedInstanceId = idOrHandle.instanceId; } catch { nestedInstanceId = undefined; }
      if (nestedComponentId !== undefined && nestedComponentId !== null && nestedComponentId !== idOrHandle) {
        const viaComp = this._resolveState(nestedComponentId);
        if (viaComp) return viaComp;
      }
      if (nestedInstanceId !== undefined && nestedInstanceId !== null && nestedInstanceId !== idOrHandle) {
        const viaInst = this._resolveState(nestedInstanceId);
        if (viaInst) return viaInst;
      }
      return null;
    }
    return null;
  }

  _bindAlias(alias, key) {
    // Legacy-compatible helper: binds alias to canonical state key (resolves state by key or alias).
    if (alias === undefined || alias === null) return;
    let targetKey = typeof key === 'string' && this._components.has(key) ? key : undefined;
    if (!targetKey) {
      const st = this._resolveState(key);
      if (st) targetKey = st.key;
    }
    if (!targetKey) targetKey = typeof key === 'string' ? key : this._newCanonicalKey();
    this._aliasToKey.set(alias, targetKey);
    if (isSlotHandle(alias)) this._aliasToKey.set('m20slot:' + alias.slotId, targetKey);
    const st = this._components.get(targetKey);
    if (st) st.aliases.add(alias);
  }

  _newCanonicalKey() {
    this._keySeq += 1;
    return 'ck:' + this._keySeq;
  }

  _bindStateAlias(state, alias) {
    if (alias === undefined || alias === null) return;
    this._aliasToKey.set(alias, state.key);
    state.aliases.add(alias);
    if (isSlotHandle(alias)) {
      this._aliasToKey.set('m20slot:' + alias.slotId, state.key);
    }
  }

  _addExplicitM20Handle(state, handle) {
    if (handle === undefined || handle === null) return;
    if (isSlotHandle(handle)) {
      state.handles.add(handle);
      this._bindStateAlias(state, handle);
      this._aliasToKey.set('m20slot:' + handle.slotId, state.key);
      state.tcSlotIds.add(handle.slotId);
    } else if (isPositiveInt(handle)) {
      // Explicit numeric M20 slotId passed via bridge or opts.slotId (never business componentId).
      state.tcSlotIds.add(handle);
      this._aliasToKey.set('m20slot:' + handle, state.key);
      state.aliases.add('m20slot:' + handle);
    }
    try { this._rememberHandleKey(state, handle); } catch {}
  }

  _bindLogicalId(state, id, bindSchedulerInstance) {
    if (id === undefined || id === null || typeof id === 'object') return;
    state.explicitLogicalIds.add(id);
    const cur = state.canonicalLabel;
    const curIsAutoSlot = typeof cur === 'string' && cur.startsWith('slot:');
    if (cur === undefined || cur === null || isSlotHandle(cur) || curIsAutoSlot || (typeof cur === 'number' && state.handles.has(id) === false && state.explicitLogicalIds.size === 1)) {
      state.canonicalLabel = id;
      state.componentId = id;
    }
    this._bindStateAlias(state, id);
    if (bindSchedulerInstance !== undefined && bindSchedulerInstance !== null) {
      state.schedulerIds.set(bindSchedulerInstance.scheduler, bindSchedulerInstance.instanceId);
    }
  }

  _newComponentState(key, displayId, tracker, options) {
    return {
      key,
      componentId: displayId,
      canonicalLabel: displayId,
      aliases: new Set(),
      explicitLogicalIds: new Set(),
      explicitSlotIds: new Set(),
      tcSlotIds: new Set(),
      tracker,
      pinned: tracker.pinnedToL3,
      pinnedAt: null,
      visible: options.visible !== false,
      lastTier: 1,
      l3FallbackCount: 0,
      handles: new Set(),
      schedulerIds: new Map(),
      tierControllers: new Set(),
      schedulers: new Set(),
      policies: new Set(),
      lastReasonCode: FALLBACK_REASON_CODES.OTHER,
      lastReason: 'init',
      l3EventsTotal: 0,
      bypassedL3Count: 0,
      irAttemptCount: 0,
      deniedDeltaCount: 0,
      unpins: 0,
      trips: 0,
      syncInProgress: false,
      tcSeenHandles: new Map(),
      l3EventLog: [],
      autoBindSingleMount: options.autoBindSingleMount === true,
      lastKnownTcHandleKeys: new Map(),
      _metricsDedup: new Map(),
      mergedInto: null,
    };
  }

  _createFreshState(options = {}, initialLabel) {
    const key = this._newCanonicalKey();
    let tracker = options.probeTracker || options.tracker || null;
    if (!tracker) {
      let layout = options.layout || null;
      if (!layout && (options.descriptor || options.template || options.slots)) {
        layout = createDirtyProbeLayout(options.template && !options.slots && !options.descriptor
          ? { template: options.template }
          : (options.descriptor || options));
      }
      tracker = createComponentProbeTracker({
        layout,
        ringSize: options.ringSize || this.ringSize,
        windowMs: this.windowMs,
        maxL3PerWindow: this.maxL3PerWindow,
      });
    }
    const label = initialLabel !== undefined ? initialLabel : (options.componentId !== undefined ? options.componentId : null);
    const state = this._newComponentState(key, label !== null ? label : key, tracker, options);
    state.canonicalLabel = label !== null && typeof label !== 'object' ? label : undefined;
    this._components.set(key, state);
    this._aliasToKey.set(key, key);
    state.aliases.add(key);
    return state;
  }

  _mergeStates(targetState, sourceState) {
    if (!targetState || !sourceState || targetState === sourceState) return targetState || sourceState;
    if (sourceState.mergedInto && sourceState.mergedInto !== targetState) {
      return this._mergeStates(targetState, sourceState.mergedInto);
    }

    const now = this.clock();
    const winMs = targetState.tracker.windowMs || this.windowMs;
    if (sourceState.pinned && sourceState.handles.size === 0 && sourceState.tcSlotIds.size === 0) targetState._pinnedWithoutHandle = true;
    if (sourceState.pinned && sourceState.handles.size > 0) targetState._pinnedWithHandle = true;
    const mergedLog = [];
    for (const log of [targetState.l3EventLog || [], sourceState.l3EventLog || []]) {
      for (const e of log) {
        const delta = now - e.t;
        if (Number.isFinite(delta) && delta >= 0 && delta < winMs) mergedLog.push(e);
      }
    }
    targetState.l3EventLog = mergedLog;
    this._syncStateRingFromLog(targetState);
    targetState.tracker.l3FallbackCount = Math.max(targetState.tracker.l3FallbackCount, sourceState.tracker.l3FallbackCount);

    const inWindow = targetState.tracker.countInWindow(now);
    const shouldPin = Boolean(targetState.pinned || sourceState.pinned || targetState.tracker.pinnedToL3 || sourceState.tracker.pinnedToL3 || inWindow > targetState.tracker.maxL3PerWindow);
    targetState.pinned = shouldPin;
    targetState.tracker.pinnedToL3 = shouldPin;

    // Visibility: merge keeps visible if either is visible and was actively attached.
    if (sourceState.visible && !targetState.visible) {
      targetState.visible = true;
      targetState.tracker.setVisible(true);
    }

    // Merge handles and explicit slotIds:
    for (const h of sourceState.handles) this._addExplicitM20Handle(targetState, h);
    for (const sid of sourceState.tcSlotIds) {
      targetState.tcSlotIds.add(sid);
      this._aliasToKey.set('m20slot:' + sid, targetState.key);
    }

    // Merge logical IDs & choose best canonical label (prefer non-handle primitive ID):
    for (const lid of sourceState.explicitLogicalIds) {
      targetState.explicitLogicalIds.add(lid);
      targetState.aliases.add(lid);
      this._aliasToKey.set(lid, targetState.key);
    }
    const srcLabel = sourceState.canonicalLabel !== undefined ? sourceState.canonicalLabel : sourceState.componentId;
    const isAutoLabel = (v) => (typeof v === 'string' && (v.startsWith('slot:') || v.startsWith('ck:'))) || v === undefined || v === null || isSlotHandle(v);
    if (isAutoLabel(targetState.canonicalLabel) && (typeof srcLabel === 'string' || typeof srcLabel === 'number')) {
      targetState.canonicalLabel = srcLabel;
      targetState.componentId = srcLabel;
    }
    // Prefer explicit business logical IDs from either side over auto labels or pure slot numbers:
    for (const lid of targetState.explicitLogicalIds) {
      if (typeof lid === 'string' && !lid.startsWith('ck:') && !lid.startsWith('m20slot:')) {
        targetState.canonicalLabel = lid;
        targetState.componentId = lid;
        break;
      }
    }
    if (typeof targetState.canonicalLabel !== 'string') {
      for (const lid of targetState.explicitLogicalIds) {
        if (typeof lid === 'number') { targetState.canonicalLabel = lid; targetState.componentId = lid; break; }
      }
    }

    if (targetState.canonicalLabel !== undefined && targetState.canonicalLabel !== null && typeof targetState.canonicalLabel !== 'object') {
      this._aliasToKey.set(targetState.canonicalLabel, targetState.key);
      targetState.explicitLogicalIds.add(targetState.canonicalLabel);
    }
    if (typeof targetState.canonicalLabel === 'string' || typeof targetState.canonicalLabel === 'number') {
      this._aliasToKey.set(targetState.canonicalLabel, targetState.key);
    }
    for (const a of sourceState.aliases) {
      this._bindStateAlias(targetState, a);
    }
    if (sourceState.key !== undefined) {
      this._aliasToKey.set(sourceState.key, targetState.key);
      targetState.aliases.add(sourceState.key);
    }

    // Merge scheduler bindings (fill missing mappings, don't overwrite explicit target mappings unless target null):
    for (const [sched, instId] of sourceState.schedulerIds.entries()) {
      targetState.schedulers.add(sched);
      const cur = targetState.schedulerIds.get(sched);
      if ((cur === null || cur === undefined) && instId !== null && instId !== undefined) {
        targetState.schedulerIds.set(sched, instId);
        this._bindStateAlias(targetState, instId);
      } else if (instId !== null && instId !== undefined) {
        // Bind source instanceId alias to merged state as well.
        this._bindStateAlias(targetState, instId);
      }
    }

    for (const tc of sourceState.tierControllers) targetState.tierControllers.add(tc);
    for (const pol of sourceState.policies) targetState.policies.add(pol);

    targetState.l3EventsTotal += sourceState.l3EventsTotal;
    targetState.bypassedL3Count += sourceState.bypassedL3Count;
    targetState.irAttemptCount += sourceState.irAttemptCount;
    targetState.deniedDeltaCount += sourceState.deniedDeltaCount;
    targetState.unpins += sourceState.unpins;
    targetState.trips += sourceState.trips;
    targetState.l3FallbackCount = targetState.tracker.l3FallbackCount;
    if (sourceState.lastUpdateAt !== undefined) targetState.lastReasonCode = sourceState.lastReasonCode || targetState.lastReasonCode;

    for (const tc of this._resolveTargetTCs(targetState)) {
      for (const h of targetState.handles) {
        this._rememberHandleKey(targetState, h);
      }
      void tc;
    }

    // Remove orphan entry from _components so canonical _components has strictly 1 entry per physical state.
    sourceState.mergedInto = targetState;
    this._components.delete(sourceState.key);

    if (targetState.pinned && targetState.visible) {
      this._syncStateTargets(targetState, { allowTcCatchUp: true });
    }
    return targetState;
  }

  registerComponent(componentId, options = {}) {
    if (componentId === undefined || componentId === null) {
      throw new TypeError('registerComponent: componentId must not be null or undefined');
    }
    if (!isObject(options)) throw new TypeError('registerComponent: options must be an object');
    const explicitHandle = options.handle || (isSlotHandle(componentId) ? componentId : null);
    const explicitSlotId = options.slotId !== undefined ? options.slotId : null;

    const foundStates = [];
    const addFound = (st) => { if (st && !foundStates.includes(st)) foundStates.push(st); };
    addFound(this._resolveState(explicitHandle));
    addFound(this._resolveState(componentId));
    addFound(this._resolveState(options.componentId));
    addFound(this._resolveState(options.instanceId));
    addFound(this._resolveState(options.id));
    if (explicitSlotId !== null) addFound(this._resolveState('m20slot:' + explicitSlotId));

    // Implicit scheduler instance binding on existing states:
    const scheduler = options.scheduler || this.scheduler;
    const instIdForLookup = options.instanceId !== undefined
      ? options.instanceId
      : (!explicitHandle && componentId !== null && componentId !== undefined && typeof componentId !== 'object' ? componentId : null);
    if (scheduler && instIdForLookup !== null) {
      for (const cand of Array.from(this._components.values())) {
        if (cand.mergedInto) continue;
        if (cand.schedulerIds.get(scheduler) === instIdForLookup) addFound(cand);
      }
    }

    const explicitLogicalList = [];
    if (componentId !== undefined && componentId !== null && !isObject(componentId)) explicitLogicalList.push(componentId);
    for (const k of ['componentId', 'instanceId']) {
      const v = options[k];
      if (v !== undefined && v !== null && !isObject(v)) explicitLogicalList.push(v);
    }
    let regMovedLog = [];
    let explicitHandleWasPinnedFlag = false;
    const primaryLogical = options.componentId !== undefined && options.componentId !== null
      ? options.componentId
      : (options.instanceId !== undefined && options.instanceId !== null ? options.instanceId : (typeof componentId !== 'object' ? componentId : undefined));

    // Explicit (logicalId, handle) binding must SPLIT handle out of a state belonging to conflicting explicit logical IDs.
    if (explicitHandle && primaryLogical !== undefined && primaryLogical !== null) {
      const handleOwner = this._resolveState(explicitHandle);
      if (handleOwner && handleOwner.handles.has(explicitHandle)) {
        const conflictIds = Array.from(handleOwner.explicitLogicalIds).filter((lid) => !explicitLogicalList.includes(lid) && lid !== schedulerInstanceFromOpts(options));
        if (handleOwner.explicitLogicalIds.size > 0 && conflictIds.length > 0) {
          const detInfo = this._detachHandleEx(handleOwner, explicitHandle);
          regMovedLog = detInfo.movedLog;
          if (detInfo.wasPinned) explicitHandleWasPinnedFlag = true;
        }
      }
      // Re-collect candidates cleanly from logical IDs (handle now points to its rightful owner or is detached):
      foundStates.length = 0;
      addFound(this._resolveState(primaryLogical));
      addFound(this._resolveState(componentId));
      addFound(this._resolveState(options.instanceId));
      addFound(this._resolveState(explicitHandle)); // after detach above this is undefined unless it belonged to a matching state
      if (explicitSlotId !== null) addFound(this._resolveState('m20slot:' + explicitSlotId));
      if (scheduler && instIdForLookup !== null) {
        for (const cand of Array.from(this._components.values())) {
          if (cand.mergedInto) continue;
          if (cand.schedulerIds.get(scheduler) === instIdForLookup && !foundStates.includes(cand)) foundStates.push(cand);
        }
      }
    }

    let state = null;
    for (const cand of foundStates) {
      if (!state) state = cand;
      else {
        // Never merge two states that hold different non-empty explicit business logical IDs unless they are explicitly identical:
        if (state !== cand && this._statesHaveConflictingLogicalIds(state, cand, explicitLogicalList)) {
          continue;
        }
        state = this._mergeStates(state, cand);
      }
    }


    const becomingVisible = options.preserveInvisible !== true && options.visible !== false;
    if (!state) {
      const initialLabel = (typeof componentId === 'string' || typeof componentId === 'number') && !(isSlotHandle(componentId))
        ? componentId
        : (options.componentId !== undefined && options.componentId !== null && typeof options.componentId !== 'object' ? options.componentId : (options.instanceId !== undefined && typeof options.instanceId !== 'object' ? options.instanceId : undefined));
      state = this._createFreshState(Object.assign({}, options, { autoBindSingleMount: options.autoBindSingleMount === true || options.expectSingleMount === true }), initialLabel);
    } else {
      if (options.visible === true || (options.visible === undefined && becomingVisible)) {
        if (!state.visible) {
          state.visible = true;
          state.tracker.setVisible(true);
          state.tracker.clearPin();
          state.pinned = false;
          state.l3FallbackCount = 0;
        } else {
          state.visible = true;
          state.tracker.setVisible(true);
        }
      } else if (options.visible === false && state.visible) {
        this._applyOffscreenState(state);
      }
    }

    // Bind all identifiers to this single canonical state:
    if (componentId !== undefined && componentId !== null) {
      if (!isObject(componentId)) this._bindLogicalId(state, componentId, null);
      else this._bindStateAlias(state, componentId);
    }
    for (const key of ['componentId', 'instanceId', 'id']) {
      const val = options[key];
      if (val !== undefined && val !== null && typeof val !== 'object') this._bindLogicalId(state, val, null);
      else if (val !== undefined && val !== null) this._bindStateAlias(state, val);
    }
    if (explicitHandle) this._addExplicitM20Handle(state, explicitHandle);
    if (explicitSlotId !== null && explicitSlotId !== undefined) this._addExplicitM20Handle(state, explicitSlotId);
    if (regMovedLog.length > 0) this._attachMovedL3Log(state, regMovedLog);
    // Preserve the component's own window timestamps on handle binding (lid: and slot: belong to this component's history).

    const tcRaw = options.tierController ? this._unwrapTierController(options.tierController) : (this.tierController || null);
    if (tcRaw) state.tierControllers.add(tcRaw);

    if (scheduler) {
      this.attachToScheduler(scheduler);
      const sid = options.instanceId !== undefined
        ? options.instanceId
        : (instIdForLookup !== null ? instIdForLookup : (state.schedulerIds.get(scheduler) !== undefined ? state.schedulerIds.get(scheduler) : null));
      this._bindSchedulerInstance(state, scheduler, sid);
    }

    const policy = options.policy || options.fallbackPolicy || this.policy;
    if (policy) state.policies.add(policy);

    if (state.visible && (state.pinned || explicitHandleWasPinnedFlag || this._anyBoundTcHandlePinned(state))) {
      state.pinned = true;
      state.tracker.pinnedToL3 = true;
    }
    if (state.pinned && state.visible) {
      this._syncStateTargets(state, { syncVisibleTcPin: true });
    }

    this._emitTransition({ type: 'register', componentId: state.componentId, pinned: state.pinned, visible: state.visible });
    return this.getComponentState(state.key);
  }

  _statesHaveConflictingLogicalIds(a, b, allowedIds = []) {
    const idsA = Array.from(a.explicitLogicalIds);
    const idsB = Array.from(b.explicitLogicalIds);
    if (idsA.length === 0 || idsB.length === 0) return false;
    const shared = idsA.some((id) => idsB.includes(id) || allowedIds.includes(id)) ||
      idsB.some((id) => allowedIds.includes(id));
    return !shared;
  }

  _ownerTagForHandle(handle) {
    if (isSlotHandle(handle)) return 'slot:' + handle.slotId;
    if (isPositiveInt(handle)) return 'slot:' + handle;
    return 'logical';
  }

  _syncStateRingFromLog(state) {
    if (!state.l3EventLog) state.l3EventLog = [];
    state.l3EventLog.sort((a, b) => a.t - b.t);
    const ringSize = state.tracker.ringSize || 6;
    const keep = state.l3EventLog.length > ringSize ? state.l3EventLog.slice(state.l3EventLog.length - ringSize) : state.l3EventLog.slice();
    state.l3EventLog = keep;
    const ts = state.tracker.timestamps;
    ts.fill(NaN);
    for (let i = 0; i < keep.length; i += 1) ts[i] = keep[i].t;
    state.tracker.ringPtr = keep.length % ringSize;
    state.l3FallbackCount = state.tracker.l3FallbackCount;
    return keep;
  }

  _recordOwnedL3Event(state, t, ownerTag) {
    if (!state.l3EventLog) state.l3EventLog = [];
    const now = this.clock();
    const winMs = state.tracker.windowMs || this.windowMs;
    // Prune expired events from log relative to event time and now:
    state.l3EventLog = state.l3EventLog.filter((e) => {
      const d = now - e.t;
      return Number.isFinite(d) && d >= 0 && d < winMs;
    });
    const maxKeep = state.tracker.ringSize || 6;
    if (state.l3EventLog.length >= maxKeep) {
      state.l3EventLog.sort((a, b) => a.t - b.t);
      state.l3EventLog.splice(0, state.l3EventLog.length - (maxKeep - 1));
    }
    state.l3EventLog.push({ t, owner: ownerTag || 'logical' });
    const prevPin = state.tracker.pinnedToL3;
    this._syncStateRingFromLog(state);
    state.tracker.l3FallbackCount += 1;
    const count = state.tracker.countInWindow(t);
    const circuitOpened = !prevPin && count > state.tracker.maxL3PerWindow;
    if (circuitOpened) {
      state.tracker.pinnedToL3 = true;
    }
    return {
      pinnedToL3: state.tracker.pinnedToL3,
      pinned: state.tracker.pinnedToL3,
      circuitOpened,
      l3EventsInWindow: count,
      l3FallbackCount: state.tracker.l3FallbackCount,
    };
  }

  _clearOwnedL3Log(state) {
    state._pinnedWithoutHandle = false;
    state._pinnedWithHandle = false;
    state.pinnedAt = null;
    state.l3EventLog = [];
    state.tracker.l3FallbackCount = 0;
    state.tracker.timestamps.fill(NaN);
    state.tracker.ringPtr = 0;
  }

  _pinRawTcHandle(rawTc, handle, nowMs) {
    // Non-synthetic authoritative pin placement on raw TierController:
    // Uses public rawTc.attach(handle) to obtain TierController's own per-handle state object and sets
    // state.pinned / pinnedAt / currentTier directly — NEVER calls recordTier, NEVER touches timestamps
    // or l3FallbackCount / l3ReasonCounts / tierCounts.l3.
    if (!rawTc || typeof rawTc.attach !== 'function' || handle === undefined || handle === null) return false;
    const wasPinned = Boolean(rawTc.isPinned(handle));
    const st = rawTc.attach(handle);
    const now = typeof nowMs === 'number' && Number.isFinite(nowMs) ? nowMs : this.clock();
    if (!st.pinned) {
      st.pinned = true;
      st.pinnedAt = now;
      st.currentTier = 3;
      const m = rawTc.metrics;
      if (m && m.tierCounts) {
        if (m.tierCounts.pinnedComponents !== undefined) m.tierCounts.pinnedComponents += 1;
        if (m.tierCounts.circuitOpened !== undefined) m.tierCounts.circuitOpened += 1;
      }
    }
    void wasPinned;
    return Boolean(st.pinned);
  }

  _anyBoundTcHandlePinned(state) {
    const tcs = this._resolveTargetTCs(state);
    const handles = this._resolveM20Handles(state, null);
    for (const tc of tcs) {
      for (const h of handles) {
        if (tc.isPinned(h)) return true;
      }
    }
    return false;
  }

  _isStatePinnedPure(state) {
    // Side-effect-free pin read consistent with isPinned:
    if (!state || !state.visible) return false;
    if (state.pinned) return true;
    if (this._anyBoundTcHandlePinned(state)) return true;
    return false;
  }

  _detachHandleEx(sourceState, handle) {
    if (!sourceState || handle === undefined || handle === null) return { movedLog: [], wasPinned: false };
    const wasHandlePinned = this._isHandlePinnedAnyTc(sourceState, handle);
    sourceState.handles.delete(handle);
    const tag = this._ownerTagForHandle(handle);

    // Remove only timestamps belonging to the detached handle's owner bucket ('slot:<slotId>');
    // 'lid:' records produced by the source logical component's own L3s stay in sourceState (per supervisor rule 4).
    const movedLog = [];
    if (Array.isArray(sourceState.l3EventLog)) {
      const keepLog = [];
      for (const entry of sourceState.l3EventLog) {
        if (entry.owner === tag && tag !== 'logical') movedLog.push(entry);
        else keepLog.push(entry);
      }
      sourceState.l3EventLog = keepLog;
      this._syncStateRingFromLog(sourceState);
    }

    const remainingSlotIds = new Set();
    for (const h of sourceState.handles) if (isSlotHandle(h)) remainingSlotIds.add(h.slotId);
    const removedSlotId = isSlotHandle(handle) ? handle.slotId : (isPositiveInt(handle) ? handle : null);
    if (removedSlotId !== null && !remainingSlotIds.has(removedSlotId)) {
      sourceState.tcSlotIds.delete(removedSlotId);
      if (this._aliasToKey.get('m20slot:' + removedSlotId) === sourceState.key) {
        this._aliasToKey.delete('m20slot:' + removedSlotId);
      }
    }
    if (this._aliasToKey.get(handle) === sourceState.key) {
      this._aliasToKey.delete(handle);
    }
    for (const [k, v] of Array.from(this._aliasToKey.entries())) {
      if (v === sourceState.key && k === handle) this._aliasToKey.delete(k);
    }
    sourceState.aliases.delete(handle);
    sourceState.tcSeenHandles.delete(handle);

    // Reconcile source state's pin with remaining handles / window:
    const anyRemainTcPin = this._anyBoundTcHandlePinned(sourceState);
    const now = this.clock();
    const remainWin = sourceState.tracker.countInWindow(now);
    const remainLogicalL3OwnedInWindow = (sourceState.l3EventLog || []).some((e) => {
      const d = now - e.t;
      return Number.isFinite(d) && d >= 0 && d < (sourceState.tracker.windowMs || this.windowMs);
    });
    void remainLogicalL3OwnedInWindow;
    if (sourceState.pinned) {
      if (anyRemainTcPin || remainWin > sourceState.tracker.maxL3PerWindow) {
        sourceState.pinned = true;
        sourceState.tracker.pinnedToL3 = true;
      } else if (sourceState.handles.size > 0) {
        // Source still has other attached handles which are all unpinned in TC -> source handle pin left with detached handle.
        sourceState.pinned = false;
        sourceState.tracker.pinnedToL3 = false;
      } else if (sourceState._pinnedWithHandle && !sourceState._pinnedWithoutHandle) {
        // Source only became pinned via the detached handle -> source is no longer pinned once handle leaves.
        sourceState.pinned = false;
        sourceState.tracker.pinnedToL3 = false;
      }
      // Else: source was handleless-pinned on its own before handle attached -> retain pin-until-offscreen.
    }

    // Sync source M28 records to match sourceState.pinned (fix P1-2c: never leave M28 pinnedL3=true while coord=false):
    for (const scheduler of this._resolveTargetSchedulers(sourceState)) {
      for (const instanceId of this._resolveM28InstanceIds(sourceState, scheduler, sourceState.schedulerIds.get(scheduler))) {
        const rec = safeSchedulerGetInstance(scheduler, instanceId);
        if (!rec) continue;
        if (sourceState.pinned) {
          this._applyPinToSchedulerRecord(sourceState, scheduler, instanceId, rec);
        } else if (rec.pinnedL3) {
          const origMap = this._schedulerHooks.get(scheduler);
          if (origMap && origMap.unpinInstance) origMap.unpinInstance.call(scheduler, instanceId);
          else scheduler.unpinInstance(instanceId);
          rec.l3FallbackPending = false;
          if (Array.isArray(rec.l3Timestamps)) rec.l3Timestamps.length = 0;
        }
      }
    }
    return { movedLog, wasPinned: wasHandlePinned };
  }

  _isHandlePinnedAnyTc(state, handle) {
    const tcs = this._resolveTargetTCs(state);
    for (const tc of tcs) if (tc.isPinned(handle)) return true;
    return false;
  }

  _detachHandleFromState(sourceState, handle) {
    return this._detachHandleEx(sourceState, handle).movedLog;
  }

  _attachMovedL3Log(targetState, movedEntries) {
    if (!movedEntries || movedEntries.length === 0) return;
    if (!targetState.l3EventLog) targetState.l3EventLog = [];
    for (const e of movedEntries) targetState.l3EventLog.push(e);
    this._syncStateRingFromLog(targetState);
    const now = this.clock();
    const winCount = targetState.tracker.countInWindow(now);
    if (winCount > targetState.tracker.maxL3PerWindow && targetState.handles.size === 0) {
      targetState.pinned = true;
      targetState.tracker.pinnedToL3 = true;
    }
  }

  _adoptSingleMountIfOptedIn(handle, tcRaw) {
    // STRICT OPT-IN ONLY (autoBindSingleMount / expectSingleMount default false):
    // Binds handle to an explicitly opted-in handleless placeholder ONLY while that placeholder still has
    // zero bound handles/slotIds. Never guesses by L3 activity or wall-clock windows.
    if (!isSlotHandle(handle)) return null;
    const candidates = [];
    for (const cand of Array.from(this._components.values())) {
      if (cand.mergedInto || cand.autoBindSingleMount !== true) continue;
      if (!cand.visible || cand.handles.size > 0 || cand.tcSlotIds.size > 0) continue;
      const candTcs = Array.from(cand.tierControllers).map((t) => this._unwrapTierController(t));
      if (tcRaw && candTcs.length > 0 && !candTcs.includes(tcRaw)) continue;
      candidates.push(cand);
    }
    if (candidates.length === 1) return candidates[0];
    return null;
  }

  _rememberHandleKey(state, handle) {
    // Uses plain Map (never WeakMap) so both handle objects and primitive slotIds are safe; bookkeeping never throws.
    if (handle === undefined || handle === null) return;
    if (!isSlotHandle(handle) && !isPositiveInt(handle)) return;
    const k = isSlotHandle(handle) ? `h:${handle.slotId}` : `id:${handle}`;
    if (!(state.tcSeenHandles instanceof Map)) state.tcSeenHandles = new Map();
    state.tcSeenHandles.set(handle, k);
    state.lastKnownTcHandleKeys.set(k, handle);
  }

  _ensureState(idOrHandle, options = {}) {
    if (typeof idOrHandle === 'string' && idOrHandle.startsWith('ck:') && this._components.has(idOrHandle)) {
      const direct = this._components.get(idOrHandle);
      if (direct) return direct.mergedInto || direct;
    }
    if (idOrHandle === undefined || idOrHandle === null) {
      throw new TypeError('UnifiedCircuitCoordinator: componentId must not be null or undefined');
    }
    let state = this._resolveState(idOrHandle);
    const explicitHandleOpt = options.handle || (options.explicitSlotId !== undefined && options.explicitSlotId !== null ? options.explicitSlotId : null);
    const handleObj = isSlotHandle(idOrHandle) ? idOrHandle : (isSlotHandle(options.handle) ? options.handle : null);
    const explicitSlotNum = isPositiveInt(options.explicitSlotId) ? options.explicitSlotId : null;

    if (!state) {
      this.registerComponent(idOrHandle, {
        handle: handleObj || options.handle,
        slotId: explicitSlotNum !== null ? explicitSlotNum : (options.slotId !== undefined ? options.slotId : undefined),
        instanceId: options.instanceId,
        componentId: options.componentId,
        id: options.id,
        tierController: options.tierController,
        scheduler: options.scheduler,
        layout: options.layout,
        template: options.template,
        slots: options.slots,
        visible: options.visible !== undefined ? options.visible : true,
        preserveInvisible: options.preserveInvisible,
        autoAdoptHandleless: options.autoAdoptHandleless,
        autoBindSingleMount: options.autoBindSingleMount === true || options.expectSingleMount === true,
      });
      state = this._resolveState(idOrHandle) || this._resolveState(handleObj) || (explicitSlotNum !== null ? this._resolveState('m20slot:' + explicitSlotNum) : null);
      if (!state && options.instanceId !== undefined) state = this._resolveState(options.instanceId);
      if (!state && options.componentId !== undefined) state = this._resolveState(options.componentId);
    } else {
      if (options.visible !== undefined) {
        if (options.visible === true && !state.visible) this._markStateVisible(state);
        else if (options.visible === false && state.visible) this._applyOffscreenState(state);
      }
      if (handleObj) this._addExplicitM20Handle(state, handleObj);
      if (explicitSlotNum !== null) this._addExplicitM20Handle(state, explicitSlotNum);
      if (isPositiveInt(explicitHandleOpt) && !isSlotHandle(explicitHandleOpt)) {
        // Explicit numeric handle passed via bridge path:
        this._addExplicitM20Handle(state, explicitHandleOpt);
      }
      // Only bind primitive alias when options allow (avoid binding business numeric componentId to a numeric TC slotId namespace):
      if (isObject(idOrHandle) || options.bindPrimitiveAlias !== false) {
        this._bindStateAlias(state, idOrHandle);
      }
      if (options.tierController) state.tierControllers.add(this._unwrapTierController(options.tierController));
      if (options.scheduler) {
        this.attachToScheduler(options.scheduler);
        this._bindSchedulerInstance(state, options.scheduler, options.instanceId);
      }
      if (options.instanceId !== undefined && options.instanceId !== null && typeof options.instanceId !== 'object') {
        this._bindLogicalId(state, options.instanceId, null);
      }
    }
    return state;
  }

  _markStateVisible(state) {
    state.visible = true;
    state.tracker.setVisible(true);
    if (state.tracker.l3FallbackCount === 0) {
      state.pinned = false;
    }
  }

  _bindSchedulerInstance(state, scheduler, instanceId) {
    state.schedulers.add(scheduler);
    if (instanceId !== undefined && instanceId !== null && typeof instanceId !== 'object') {
      state.schedulerIds.set(scheduler, instanceId);
      this._bindStateAlias(state, instanceId);
      if (!state.explicitLogicalIds.has(instanceId)) state.explicitLogicalIds.add(instanceId);
      // Prefer a primitive logical label over auto-generated key/slotId labels:
      if (state.canonicalLabel === undefined || state.canonicalLabel === null || isSlotHandle(state.canonicalLabel)) {
        state.canonicalLabel = instanceId;
        state.componentId = instanceId;
      }
    } else if (!state.schedulerIds.has(scheduler)) {
      state.schedulerIds.set(scheduler, null);
    }
    const instId = state.schedulerIds.get(scheduler);
    if (instId !== null && instId !== undefined) {
      const rec = safeSchedulerGetInstance(scheduler, instId);
      if (rec) {
        // Auto-bind M20 handle or slotId if scheduler record exposes it (future-proof / custom descriptors):
        const recHandle = rec.handle || rec.m20Handle || (isSlotHandle(rec.instance) ? rec.instance : null);
        if (recHandle) this._addExplicitM20Handle(state, recHandle);
        else if (isPositiveInt(rec.slotId) && rec.m20SlotId === true) this._addExplicitM20Handle(state, rec.slotId);

        if (state.pinned && state.visible) {
          this._applyPinToSchedulerRecord(state, scheduler, instId, rec);
        }
      }
    }
  }

  attachToScheduler(scheduler) {
    if (!scheduler || typeof scheduler.getInstance !== 'function') {
      throw new TypeError('attachToScheduler: a LayoutScheduler instance is required');
    }
    if (this._schedulerHooks.has(scheduler)) {
      this.scheduler = this.scheduler || scheduler;
      return scheduler;
    }
    this.scheduler = this.scheduler || scheduler;

    const coordinator = this;
    const original = {
      onL3Fallback: scheduler.onL3Fallback,
      registerInstance: typeof scheduler.registerInstance === 'function' ? scheduler.registerInstance : null,
      registerInstances: typeof scheduler.registerInstances === 'function' ? scheduler.registerInstances : null,
      unregisterInstance: typeof scheduler.unregisterInstance === 'function' ? scheduler.unregisterInstance : null,
      markLayout: typeof scheduler.markLayout === 'function' ? scheduler.markLayout : null,
      markStyleChange: typeof scheduler.markStyleChange === 'function' ? scheduler.markStyleChange : null,
      markDirty: typeof scheduler.markDirty === 'function' ? scheduler.markDirty : null,
      flush: typeof scheduler.flush === 'function' ? scheduler.flush : null,
      unpinInstance: typeof scheduler.unpinInstance === 'function' ? scheduler.unpinInstance : null,
      tripCircuit: typeof scheduler.tripCircuit === 'function' ? scheduler.tripCircuit : null,
    };

    const hookState = { scheduler, coordinator, inHook: false, original, disposed: false };

    if (original.registerInstance) {
      scheduler.registerInstance = function unifiedRegisterInstance(spec) {
        const rec = original.registerInstance.call(this, spec);
        if (!hookState.inHook) {
          hookState.inHook = true;
          try { coordinator._onSchedulerInstanceRegistered(this, rec, spec); } catch (err) { coordinator._recordHookError(err, 'registerInstance'); } finally { hookState.inHook = false; }
        }
        return rec;
      };
    }

    if (original.registerInstances) {
      scheduler.registerInstances = function unifiedRegisterInstances(list) {
        let out;
        if (original.registerInstance) {
          out = list.map((spec) => this.registerInstance(spec));
        } else {
          out = original.registerInstances.call(this, list);
        }
        return out;
      };
    }

    if (original.unregisterInstance) {
      scheduler.unregisterInstance = function unifiedUnregisterInstance(instanceId) {
        const result = original.unregisterInstance.call(this, instanceId);
        if (!hookState.inHook) {
          hookState.inHook = true;
          try { coordinator._onSchedulerInstanceUnregistered(this, instanceId); } catch (err) { coordinator._recordHookError(err, 'unregisterInstance'); } finally { hookState.inHook = false; }
        }
        return result;
      };
    }

    const guardMark = (methodName, origFn) => function unifiedGuardedMark(instanceId, ...rest) {
      if (!hookState.inHook && typeof instanceId !== 'object') {
        const state = coordinator._findSchedulerState(this, instanceId);
        if (state && (coordinator.isPinned(state.key) || !state.visible)) {
          state.deniedDeltaCount += 1;
          if (state.pinned) {
            coordinator._enforcePinOnScheduler(state, this, instanceId);
          }
          return false;
        }
      }
      return origFn.apply(this, [instanceId, ...rest]);
    };
    if (original.markLayout) scheduler.markLayout = guardMark('markLayout', original.markLayout);
    if (original.markStyleChange) scheduler.markStyleChange = guardMark('markStyleChange', original.markStyleChange);
    if (original.markDirty) scheduler.markDirty = guardMark('markDirty', original.markDirty);

    if (original.flush) {
      scheduler.flush = function unifiedGuardedFlush(reason, internalOptions) {
        if (!hookState.inHook) {
          hookState.inHook = true;
          try { coordinator._reconcileSchedulerPinsBeforeFlush(this); } catch (err) { coordinator._recordHookError(err, 'flush-reconcile'); } finally { hookState.inHook = false; }
        }
        const summary = internalOptions !== undefined ? original.flush.call(this, reason, internalOptions) : original.flush.call(this, reason);
        if (!hookState.inHook) {
          hookState.inHook = true;
          try { coordinator._postFlushReconcile(this); } catch (err) { coordinator._recordHookError(err, 'post-flush-reconcile'); } finally { hookState.inHook = false; }
        }
        return summary;
      };
    }

    if (original.unpinInstance) {
      scheduler.unpinInstance = function unifiedUnpinGuard(instanceId) {
        const state = !hookState.inHook ? coordinator._findSchedulerState(this, instanceId) : null;
        if (state && state.pinned && state.visible) {
          coordinator._enforcePinOnScheduler(state, this, instanceId);
          return false;
        }
        return original.unpinInstance.call(this, instanceId);
      };
    }

    scheduler.onL3Fallback = function unifiedOnL3Fallback(record, cause, reason) {
      if (original.onL3Fallback) {
        try { original.onL3Fallback.call(this, record, cause, reason); } catch (err) { coordinator._recordHookError(err, 'user-onL3Fallback'); }
      }
      if (hookState.inHook || hookState.disposed || cause === 'pinned-l3' || !coordinator.autoRecordSchedulerL3) return;
      if (!record || typeof record !== 'object') return;
      const state = coordinator._findSchedulerStateForRecord(this, record);
      if (!state) return;
      try {
        if (state.pinned && state.visible) {
          coordinator._enforcePinOnScheduler(state, this, record.instanceId);
          return;
        }
        if (!state.visible) return;
        coordinator._recordL3FallbackInternal(state.key, {
          reasonCode: coordinator._mapSchedulerCauseToReasonCode(cause),
          reason: cause || 'scheduler-l3',
        }, undefined, {
          forwardToTc: true,
          tierControllers: coordinator._resolveTargetTCs(state),
          schedulers: [this],
        });
        if (record.pinnedL3 && state.visible && !state.pinned) {
          state.pinned = true;
          if (state.pinnedAt === null || state.pinnedAt === undefined) state.pinnedAt = this.clock();
          state.tracker.pinnedToL3 = true;
          coordinator._syncStateTargets(state, {
            tierControllers: coordinator._resolveTargetTCs(state),
            schedulers: [this],
          });
        }
      } catch (err) {
        coordinator._recordHookError(err, 'onL3Fallback');
      }
    };

    this._schedulerHooks.set(scheduler, original);
    this._hookStates.set(scheduler, hookState);
    return scheduler;
  }

  detachFromScheduler(scheduler) {
    const orig = this._schedulerHooks.get(scheduler);
    const hookState = this._hookStates.get(scheduler);
    if (!orig) return false;
    if (hookState) hookState.disposed = true;
    scheduler.onL3Fallback = orig.onL3Fallback;
    if (orig.registerInstance) scheduler.registerInstance = orig.registerInstance;
    if (orig.registerInstances) scheduler.registerInstances = orig.registerInstances;
    if (orig.unregisterInstance) scheduler.unregisterInstance = orig.unregisterInstance;
    if (orig.markLayout) scheduler.markLayout = orig.markLayout;
    if (orig.markStyleChange) scheduler.markStyleChange = orig.markStyleChange;
    if (orig.markDirty) scheduler.markDirty = orig.markDirty;
    if (orig.flush) scheduler.flush = orig.flush;
    if (orig.unpinInstance) scheduler.unpinInstance = orig.unpinInstance;
    this._schedulerHooks.delete(scheduler);
    this._hookStates.delete(scheduler);
    return true;
  }

  disposeSchedulerHooks() {
    const schedulers = [];
    // Iterate known components' schedulers and default scheduler.
    const seen = new Set();
    if (this.scheduler) seen.add(this.scheduler);
    for (const state of this._components.values()) {
      for (const s of state.schedulers) seen.add(s);
    }
    for (const s of seen) {
      if (this.detachFromScheduler(s)) schedulers.push(s);
    }
    return schedulers.length;
  }

  _findSchedulerState(scheduler, instanceId) {
    if (!scheduler || instanceId === undefined || instanceId === null) return null;
    for (const candidate of this._components.values()) {
      if (candidate.mergedInto || !candidate.schedulers.has(scheduler)) continue;
      if (candidate.schedulerIds.get(scheduler) === instanceId) return candidate;
    }
    const byAlias = this._resolveState(instanceId);
    if (byAlias && byAlias.schedulers.has(scheduler)) {
      const mapped = byAlias.schedulerIds.get(scheduler);
      if (mapped === undefined || mapped === null || mapped === instanceId) return byAlias;
    }
    return null;
  }

  _findSchedulerStateForRecord(scheduler, record) {
    if (!record) return null;
    const instId = record.instanceId;
    const state = this._findSchedulerState(scheduler, instId);
    if (state) {
      const recNow = safeSchedulerGetInstance(scheduler, instId);
      if (recNow !== record && recNow !== null) return null;
      return state;
    }
    // Bind lazily when scheduler was attached to coordinator directly and caller drives it with raw ids.
    return this._ensureState(instId, { scheduler, instanceId: instId });
  }

  _onSchedulerInstanceRegistered(scheduler, rec, spec) {
    if (!rec) return;
    const instanceId = rec.instanceId;
    let state = this._findSchedulerState(scheduler, instanceId) || this._resolveState(instanceId);

    if (!state) {
      if (scheduler !== this.scheduler) return;
      state = this._ensureState(instanceId, { scheduler, instanceId });
    }
    state.schedulers.add(scheduler);
    state.schedulerIds.set(scheduler, instanceId);
    this._bindStateAlias(state, instanceId);
    state.explicitLogicalIds.add(instanceId);
    if (state.canonicalLabel === undefined || isSlotHandle(state.canonicalLabel)) {
      state.canonicalLabel = instanceId;
      state.componentId = instanceId;
    }

    const recHandle = rec.handle || rec.m20Handle || null;
    if (recHandle) this._addExplicitM20Handle(state, recHandle);

    if (state.visible && state.pinned) {
      this._applyPinToSchedulerRecord(state, scheduler, instanceId, rec);
    } else if (!state.visible) {
      state.visible = true;
      state.tracker.setVisible(true);
      state.pinned = false;
      state.tracker.clearPin();
    }
    void spec;
  }

  _onSchedulerInstanceUnregistered(scheduler, instanceId) {
    const state = this._findSchedulerState(scheduler, instanceId);
    if (state && state.schedulerIds.get(scheduler) === instanceId) {
      state.schedulerIds.set(scheduler, null);
    }
    // Do not mark state invisible automatically on scheduler unregister alone — reviewer sequence does
    // coord.onVisibilityChange(false) + unregisterInstance, or allowReplace (which never calls unregister).
    // Keeping state binding lets a subsequent scheduler.registerInstance(sameId) restore cleanly.
  }

  _applyPinToSchedulerRecord(state, scheduler, instanceId, record) {
    const rec = record || safeSchedulerGetInstance(scheduler, instanceId);
    if (!rec) return false;
    if (!rec.pinnedL3) {
      if (typeof scheduler.tripCircuit === 'function') {
        scheduler.tripCircuit(instanceId, 'unified-circuit');
      } else {
        rec.pinnedL3 = true;
      }
    }
    rec.pinnedL3 = true;
    rec.tier = 'L3';
    // Clear pending deltas on both canonical array and any queued references so flush never emits them.
    if (Array.isArray(rec.pendingDeltaOps)) rec.pendingDeltaOps.length = 0;
    rec.pendingInvalidation = null;
    rec.needsLayoutRetry = false;
    rec.l3FallbackPending = true;
    if (scheduler.layoutQueue && typeof scheduler.layoutQueue.set === 'function') {
      // Let scheduler's own pinned path process & clean layout flags in _processPinnedL3Record, which sends 0 deltas.
      scheduler.layoutQueue.set(instanceId, true);
    }
    if (Array.isArray(rec.l3Timestamps)) rec.l3Timestamps.length = 0;
    return true;
  }

  _enforcePinOnScheduler(state, scheduler, instanceId) {
    return this._applyPinToSchedulerRecord(state, scheduler, instanceId);
  }

  _reconcileSchedulerPinsBeforeFlush(scheduler) {
    for (const state of Array.from(this._components.values())) {
      if (state.mergedInto || !state.schedulers.has(scheduler)) continue;
      this.isPinned(state.key);
      const instId = state.schedulerIds.get(scheduler);
      if (instId === null || instId === undefined) continue;
      const rec = safeSchedulerGetInstance(scheduler, instId);
      if (!rec) continue;
      if (state.pinned && state.visible) {
        if (!rec.pinnedL3) this._applyPinToSchedulerRecord(state, scheduler, instId, rec);
        else if (Array.isArray(rec.pendingDeltaOps) && rec.pendingDeltaOps.length > 0) rec.pendingDeltaOps.length = 0;
      }
    }
  }

  _postFlushReconcile(scheduler) {
    for (const state of this._components.values()) {
      if (!state.schedulers.has(scheduler)) continue;
      const instId = state.schedulerIds.get(scheduler);
      if (instId === null || instId === undefined) continue;
      const rec = safeSchedulerGetInstance(scheduler, instId);
      if (!rec) continue;
      if (state.pinned && state.visible && !rec.pinnedL3) {
        this._applyPinToSchedulerRecord(state, scheduler, instId, rec);
      }
    }
  }

  adoptSchedulerRecord(instanceIdOrHandle, schedulerArg) {
    const scheduler = schedulerArg || this.scheduler;
    if (!scheduler) throw new TypeError('adoptSchedulerRecord: scheduler is required');
    this.attachToScheduler(scheduler);
    const state = this._ensureState(instanceIdOrHandle, { scheduler });
    const instId = resolveSchedulerInstanceId(scheduler, null, instanceIdOrHandle, state.componentId, state);
    if (instId !== null && instId !== undefined) {
      state.schedulerIds.set(scheduler, instId);
      this._bindStateAlias(state, instId);
      if (state.pinned && state.visible) this._enforcePinOnScheduler(state, scheduler, instId);
      else if (state.visible) this._clearSchedulerWindowForInstance(scheduler, instId);
    }
    return this.getComponentState(instanceIdOrHandle);
  }

  _mapSchedulerCauseToReasonCode(cause) {
    if (typeof cause !== 'string') return FALLBACK_REASON_CODES.OTHER;
    if (cause.includes('tolerance') || cause.includes('geometry')) return FALLBACK_REASON_CODES.BOX_TOLERANCE_EXCEEDED;
    if (cause.includes('self-heal') || cause.includes('full-throw') || cause.includes('full-status')) return FALLBACK_REASON_CODES.SELF_HEAL_FULL_FAILED;
    if (cause.includes('bridge')) return FALLBACK_REASON_CODES.BRIDGE_REJECT;
    if (cause.includes('unsupported')) return FALLBACK_REASON_CODES.UNSUPPORTED_CSS_OR_TREE;
    if (cause.includes('key') || cause.includes('extra')) return FALLBACK_REASON_CODES.EXTRA_KEY_CHANGE;
    if (cause === 'pinned-l3' || cause.includes('circuit')) return FALLBACK_REASON_CODES.CIRCUIT_OPEN;
    return FALLBACK_REASON_CODES.OTHER;
  }

  _resolveM20Handles(state, explicitTcHandle) {
    // Namespace isolation + slot identity dedup:
    // Only explicit handle objects, explicit bridge TC slotIds (state.tcSlotIds), or bridge-explicit handle arg are returned.
    // Two representations of the same slotId (e.g. handle {slotId:1} and numeric slotId 1) map to ONE entry.
    const bySlot = new Map();
    const pushRef = (ref) => {
      if (isSlotHandle(ref)) {
        if (!bySlot.has(ref.slotId)) bySlot.set(ref.slotId, ref);
      } else if (isPositiveInt(ref)) {
        if (!bySlot.has(ref)) bySlot.set(ref, ref);
      }
    };
    // Prefer handle objects first so TC calls receive canonical handle objects when known:
    for (const h of state.handles) if (isSlotHandle(h)) pushRef(h);
    for (const sid of state.tcSlotIds) pushRef(sid);
    if (isSlotHandle(explicitTcHandle) || isPositiveInt(explicitTcHandle)) {
      const k = isSlotHandle(explicitTcHandle) ? explicitTcHandle.slotId : explicitTcHandle;
      if (!bySlot.has(k)) pushRef(explicitTcHandle);
    }
    return Array.from(bySlot.values());
  }

  _resolveTargetTCs(state) {
    const list = [];
    for (const tc of state.tierControllers) {
      const raw = this._unwrapTierController(tc);
      if (raw && !list.includes(raw)) list.push(raw);
    }
    if (this.tierController) {
      const raw = this._unwrapTierController(this.tierController);
      if (raw && !list.includes(raw)) list.push(raw);
    }
    return list;
  }

  _resolveTargetSchedulers(state) {
    const list = [];
    for (const s of state.schedulers) if (!list.includes(s)) list.push(s);
    if (this.scheduler && !list.includes(this.scheduler)) list.push(this.scheduler);
    return list;
  }

  _resolveM28InstanceIds(state, scheduler, explicitId) {
    const ids = [];
    if (explicitId !== undefined && explicitId !== null && !isSlotHandle(explicitId) && typeof explicitId !== 'object') ids.push(explicitId);
    const mapped = state.schedulerIds.get(scheduler);
    if (mapped !== undefined && mapped !== null) ids.push(mapped);
    if (ids.length === 0 && (typeof state.componentId === 'string' || typeof state.componentId === 'number')) {
      ids.push(state.componentId);
    }
    const out = [];
    for (const id of ids) {
      if (out.includes(id)) continue;
      if (safeSchedulerGetInstance(scheduler, id)) out.push(id);
    }
    return out;
  }

  _clearSchedulerWindowForInstance(scheduler, instanceId) {
    const rec = safeSchedulerGetInstance(scheduler, instanceId);
    if (!rec) return;
    if (Array.isArray(rec.l3Timestamps)) rec.l3Timestamps.length = 0;
  }

  _detachRawTcSafe(rawTc, handle, errors) {
    if (!rawTc || typeof rawTc.detach !== 'function') return;
    if (handle === undefined || handle === null) return;
    // Real detach on raw TierController FIRST, then verify by reading state back.
    rawTc.detach(handle);
    const after = typeof rawTc.getState === 'function' ? rawTc.getState(handle) : null;
    if (after !== null && rawTc.isPinned(handle)) {
      errors.push(new Error(`raw TierController still pinned after detach(handle) for slotId ${handle.slotId || handle}`));
    }
  }

  _reconcileDetachedTcForHandle(state, rawTc, handle) {
    if (!this.reconcileDetachedTierControllers) return false;
    if (!state.pinned || !state.visible) return false;
    if (!rawTc || typeof rawTc.getState !== 'function' || typeof rawTc.isPinned !== 'function') return false;
    if (!isSlotHandle(handle) && !isPositiveInt(handle)) return false;

    let tcState;
    try { tcState = rawTc.getState(handle); } catch { tcState = null; }
    if (tcState !== null && !rawTc.isPinned(handle) && tcState.l3FallbackCount > 0) {
      // If rawTc state exists with recorded fallbacks, it is still attached; don't prematurely unpin while attached.
      return false;
    }
    if (tcState === null || !rawTc.isPinned(handle)) {
      // Only self-heal to offscreen/unpin if this handle was previously known to be attached in base TC
      // or we have evidence it was explicitly detached (state.getState === null after having state, or explicit external detach).
      const prevKey = isSlotHandle(handle) ? `h:${handle.slotId}` : `id:${handle}`;
      const wasKnownAttached = state.lastKnownTcHandleKeys.has(prevKey);
      if (tcState === null && wasKnownAttached) {
        // Detached behind coordinator's back (e.g. post-hoc runtime.tierController assignment so runtime.unmountInstance called rawTc.detach).
        this._reconcileOffscreenFromExternalDetach(state, handle, rawTc);
        return true;
      }
    }
    return false;
  }

  _reconcileOffscreenFromExternalDetach(state, handle, rawTc) {
    state.pinned = false;
    state.pinnedAt = null;
    state.tracker.clearPin();
    this._clearOwnedL3Log(state);
    state.tracker.setVisible(false);
    state.visible = false;
    state.l3FallbackCount = 0;
    state.unpins += 1;
    // Also unpin schedulers bound to the same state so nothing stays split while M20 unmounted it.
    for (const scheduler of this._resolveTargetSchedulers(state)) {
      for (const instanceId of this._resolveM28InstanceIds(state, scheduler, null)) {
        const rec = safeSchedulerGetInstance(scheduler, instanceId);
        if (rec && rec.pinnedL3 && typeof scheduler.unpinInstance === 'function') {
          scheduler.unpinInstance(instanceId);
        }
        if (rec) {
          rec.l3FallbackPending = false;
          if (Array.isArray(rec.l3Timestamps)) rec.l3Timestamps.length = 0;
        }
      }
    }
    void rawTc;
    void handle;
  }

  _syncStateTargets(state, opts = {}) {
    if (state.syncInProgress) {
      return { componentId: state.componentId, pinned: state.pinned && state.visible, reentered: true };
    }
    state.syncInProgress = true;
    const errors = [];
    try {
      const pinned = Boolean(state.pinned && state.visible);
      const tcs = opts.tierControllers
        ? this._unwrapAllTierControllers(opts.tierControllers)
        : (opts.tierController
          ? [this._unwrapTierController(opts.tierController)]
          : this._resolveTargetTCs(state));
      const schedulers = opts.schedulers || (opts.scheduler ? [opts.scheduler] : this._resolveTargetSchedulers(state));

      const handles = this._resolveM20Handles(state, opts.handle || (opts.explicitSlotId !== undefined ? opts.explicitSlotId : null));
      const summary = { componentId: state.componentId, pinned, tierControllerPinned: null, schedulerPinned: null, errors };
      const isOffscreen = !state.visible;
      const allowExplicitReset = opts.explicitReset === true;

      for (const tc of tcs) {
        if (!tc) continue;
        let firstPinned = null;
        for (const handle of handles) {
          if (!(isSlotHandle(handle) || isPositiveInt(handle))) continue;
          if (opts.skipTc) continue;
          try {
            if (isOffscreen || allowExplicitReset) {
              // Detach ONLY on offscreen or explicit reset — never on visible sync!
              if (typeof tc.detach === 'function') this._detachRawTcSafe(tc, handle, errors);
            } else if (pinned) {
              // Non-synthetic pin migration: direct pin placement on raw TC state (no recordTier, no timestamp writes).
              this._pinRawTcHandle(tc, handle, state.pinnedAt || this.clock());
            }
            try { this._rememberHandleKey(state, handle); } catch {}
            if (firstPinned === null) firstPinned = Boolean(tc.isPinned(handle));
          } catch (err) {
            errors.push(err);
          }
        }
        if (firstPinned !== null) summary.tierControllerPinned = firstPinned;
      }

      for (const scheduler of schedulers) {
        if (!scheduler) continue;
        this.attachToScheduler(scheduler);
        const instIds = this._resolveM28InstanceIds(
          state,
          scheduler,
          opts.instanceId !== undefined && opts.instanceId !== null
            ? opts.instanceId
            : (opts.handleOrInstanceId !== undefined && !isSlotHandle(opts.handleOrInstanceId) ? opts.handleOrInstanceId : undefined),
        );
        let firstPinned = null;
        for (const instanceId of instIds) {
          try {
            const rec = safeSchedulerGetInstance(scheduler, instanceId);
            if (!rec) continue;
            if (pinned) {
              this._applyPinToSchedulerRecord(state, scheduler, instanceId, rec);
            } else if (rec.pinnedL3) {
              const origMap = this._schedulerHooks.get(scheduler);
              if (origMap && origMap.unpinInstance) origMap.unpinInstance.call(scheduler, instanceId);
              else scheduler.unpinInstance(instanceId);
              rec.l3FallbackPending = false;
            }
            // NEVER clear rec.l3Timestamps on ordinary sync — preserve M28's own real window records!
            if ((isOffscreen || allowExplicitReset) && Array.isArray(rec.l3Timestamps)) {
              rec.l3Timestamps.length = 0;
            }
            if (firstPinned === null) firstPinned = Boolean(safeSchedulerGetInstance(scheduler, instanceId)?.pinnedL3);
          } catch (err) {
            errors.push(err);
          }
        }
        if (firstPinned !== null) summary.schedulerPinned = firstPinned;
      }

      if (errors.length > 0 && !opts.swallowErrors) {
        const critical = errors.find((e) => e && (e.name === 'RangeError' || e instanceof TypeError));
        if (critical) throw critical;
      }
      summary.errors = errors;
      return summary;
    } finally {
      state.syncInProgress = false;
    }
  }

  synchronizeTarget(targetOrOptions, schedulerArg, handleOrInstanceIdArg) {
    let opts;
    if (isObject(targetOrOptions) && (
      targetOrOptions.tierController
      || targetOrOptions.scheduler
      || targetOrOptions.policy
      || targetOrOptions.fallbackPolicy
      || targetOrOptions.handleOrInstanceId !== undefined
      || targetOrOptions.handle !== undefined
      || targetOrOptions.instanceId !== undefined
      || targetOrOptions.componentId !== undefined
    )) {
      opts = targetOrOptions;
    } else {
      opts = {
        tierController: targetOrOptions,
        scheduler: schedulerArg,
        handleOrInstanceId: handleOrInstanceIdArg,
      };
    }

    const tcGiven = opts.tierController !== undefined;
    const rawTc = tcGiven ? this._unwrapTierController(opts.tierController) : (this.tierController || null);
    const scheduler = opts.scheduler || this.scheduler || null;

    // Extract explicit identifiers (business logical IDs vs M20 handles kept distinct):
    const m20Handle = opts.handle || (isSlotHandle(opts.handleOrInstanceId) ? opts.handleOrInstanceId : null);
    const explicitSlotId = isPositiveInt(opts.slotId) ? opts.slotId : null;

    // Logical id resolution per mission contract:
    let logicalId = opts.componentId !== undefined && opts.componentId !== null ? opts.componentId : undefined;
    if (logicalId === undefined && opts.instanceId !== undefined && opts.instanceId !== null) logicalId = opts.instanceId;
    if (logicalId === undefined && opts.handleOrInstanceId !== undefined && opts.handleOrInstanceId !== null && !isObject(opts.handleOrInstanceId)) {
      logicalId = opts.handleOrInstanceId; // handleOrInstanceId as string/number IS a logical instanceId/componentId!
    }
    if (logicalId !== undefined && isObject(logicalId)) logicalId = undefined;


    const explicitLogicalIdGiven = logicalId !== undefined && logicalId !== null;
    const allowedLogicalIds = [];
    if (logicalId !== undefined && logicalId !== null) allowedLogicalIds.push(logicalId);
    if (opts.instanceId !== undefined && opts.instanceId !== null && !isObject(opts.instanceId)) allowedLogicalIds.push(opts.instanceId);
    if (opts.handleOrInstanceId !== undefined && opts.handleOrInstanceId !== null && !isObject(opts.handleOrInstanceId)) allowedLogicalIds.push(opts.handleOrInstanceId);

    // Scheduler instance id:
    let schedulerInstanceId = opts.instanceId !== undefined && opts.instanceId !== null
      ? opts.instanceId
      : (opts.componentId !== undefined && opts.componentId !== null ? opts.componentId : undefined);
    if (schedulerInstanceId !== undefined && typeof schedulerInstanceId === 'object') schedulerInstanceId = undefined;
    if (schedulerInstanceId === undefined && opts.handleOrInstanceId !== undefined && !isObject(opts.handleOrInstanceId) && opts.handleOrInstanceId !== null) {
      schedulerInstanceId = opts.handleOrInstanceId;
    }
    if (!m20Handle && schedulerInstanceId !== undefined && scheduler) {
      const recForId = safeSchedulerGetInstance(scheduler, schedulerInstanceId);
      if (recForId && isSlotHandle(recForId.handle)) {
        // Explicit record.handle link present on scheduler record -> treat as explicit m20Handle binding:
        opts.handle = recForId.handle;
        return this.synchronizeTarget(opts);
      }
    }
    if (schedulerInstanceId === undefined && scheduler && m20Handle && !explicitLogicalIdGiven) {
      // 1) Direct record.handle / explicit M20 slotId annotation on scheduler record if present:
      if (scheduler.records && typeof scheduler.records.forEach === 'function') {
        scheduler.records.forEach((rec, id) => {
          if (schedulerInstanceId === undefined && rec && (rec.handle === m20Handle || (isPositiveInt(rec.slotId) && rec.slotId === m20Handle.slotId && rec.slotIdFromM20 === true))) {
            schedulerInstanceId = id;
          }
        });
      }
      // Explicit opt-in autoBindSingleMount is the ONLY non-explicit link from handle to M28 instance (and only via attach).
    }

    // Collect all candidate states already known for any of these identifiers:
    const candidates = [];
    const pushCand = (st) => {
      if (st && st.mergedInto) st = st.mergedInto;
      if (st && !candidates.includes(st)) candidates.push(st);
    };
    if (m20Handle) pushCand(this._resolveState(m20Handle));
    if (explicitLogicalIdGiven || schedulerInstanceId !== undefined) {
      if (logicalId !== undefined) pushCand(this._resolveState(logicalId));
      if (schedulerInstanceId !== undefined) pushCand(this._resolveState(schedulerInstanceId));
      if (explicitSlotId !== null) pushCand(this._resolveState('m20slot:' + explicitSlotId));
    }
    if (scheduler && schedulerInstanceId !== undefined && (explicitLogicalIdGiven || m20Handle && schedulerInstanceId !== undefined)) {
      for (const cand of Array.from(this._components.values())) {
        if (cand.mergedInto || !cand.schedulers.has(scheduler)) continue;
        if (cand.schedulerIds.get(scheduler) === schedulerInstanceId) pushCand(cand);
      }
    }

    // Handle-only synchronizeTarget (no componentId/instanceId) NEVER merges into scheduler handleless candidates.

    // Note: literal synchronizeTarget('id') without handle does NOT passively grab mounted handles from other states.
    // M20 handle binding happens via explicit handle / handleOrInstanceId handle, or activity-correlated pairing on real L3 events.

    // Explicit handle + logicalId binding takes priority over prior passive association:
    // Detach m20Handle from any state that carries conflicting explicit business logical IDs.
    let movedLogEntries = [];
    let handlePinFromSplit = false;
    if (m20Handle && explicitLogicalIdGiven) {
      const handleOwner = this._resolveState(m20Handle);
      if (handleOwner && handleOwner.handles.has(m20Handle)) {
        const conflictIds = Array.from(handleOwner.explicitLogicalIds).filter((lid) => !allowedLogicalIds.includes(lid));
        if (handleOwner.explicitLogicalIds.size > 0 && conflictIds.length > 0) {
          const detRes = this._detachHandleEx(handleOwner, m20Handle);
          movedLogEntries = detRes.movedLog;
          handlePinFromSplit = detRes.wasPinned;
          // Remove stale scheduler binding from handleOwner ONLY if it pointed to the allowed schedulerInstanceId? No:
          // handleOwner's schedulerIds belong to its own logical component ('compB'), keep them on handleOwner.
          // Rebuild candidates from logicalId side (and fresh handle-only state if none):
          candidates.length = 0;
          pushCand(this._resolveState(logicalId));
          if (opts.instanceId !== undefined) pushCand(this._resolveState(opts.instanceId));
          if (scheduler && schedulerInstanceId !== undefined) {
            for (const cand of Array.from(this._components.values())) {
              if (cand.mergedInto || !cand.schedulers.has(scheduler)) continue;
              if (cand.schedulerIds.get(scheduler) === schedulerInstanceId) pushCand(cand);
            }
          }
        }
      }
    }

    let state = null;
    for (const cand of candidates) {
      if (!state) state = cand;
      else {
        if (m20Handle && explicitLogicalIdGiven && this._statesHaveConflictingLogicalIds(state, cand, allowedLogicalIds)) {
          continue; // never merge two states that belong to different explicit business logical IDs
        }
        state = this._mergeStates(state, cand);
      }
    }



    if (!state) {
      const label = logicalId !== undefined ? logicalId : (schedulerInstanceId !== undefined ? schedulerInstanceId : (m20Handle ? m20Handle.slotId : (explicitSlotId || this._newCanonicalKey())));
      state = this._createFreshState({
        layout: opts.layout,
        template: opts.template,
        slots: opts.slots,
        autoBindSingleMount: opts.autoBindSingleMount === true || opts.expectSingleMount === true,
      }, typeof label !== 'object' ? label : undefined);
    }

    // Bind all explicit identifiers onto the single canonical state:
    if (logicalId !== undefined) {
      this._bindLogicalId(state, logicalId, null);
      state.canonicalLabel = logicalId;
      state.componentId = logicalId;
    }
    if (opts.instanceId !== undefined && opts.instanceId !== null && typeof opts.instanceId !== 'object') {
      this._bindLogicalId(state, opts.instanceId, null);
      if (opts.componentId === undefined || opts.componentId === null) {
        // keep logicalId as canonical label when provided, else instanceId
      }
    }
    if (schedulerInstanceId !== undefined && typeof schedulerInstanceId !== 'object') {
      state.explicitLogicalIds.add(schedulerInstanceId);
      this._bindStateAlias(state, schedulerInstanceId);
      const curL = state.canonicalLabel;
      if (curL === undefined || curL === null || isSlotHandle(curL) || (typeof curL === 'string' && (curL.startsWith('slot:') || curL.startsWith('ck:')))) {
        state.canonicalLabel = schedulerInstanceId;
        state.componentId = schedulerInstanceId;
      }
    }
    if (m20Handle) this._addExplicitM20Handle(state, m20Handle);
    if (explicitSlotId !== null) this._addExplicitM20Handle(state, explicitSlotId);
    if (movedLogEntries.length > 0) this._attachMovedL3Log(state, movedLogEntries);

    // Preserve the component's own window records on handle binding (never filter lid: entries).

    if (opts.visible !== undefined && opts.visible !== state.visible) {
      if (opts.visible === true) this._markStateVisible(state);
      else this._applyOffscreenState(state);
    } else if (!state.visible && (m20Handle || opts.reactivate !== false)) {
      // Explicit synchronizeTarget is an attach action for the component unless caller opted out:
      if (opts.preserveInvisible !== true) this._markStateVisible(state);
    }

    if (rawTc) state.tierControllers.add(rawTc);
    if (scheduler) {
      this.attachToScheduler(scheduler);
      state.schedulers.add(scheduler);
      let resolvedInstId = schedulerInstanceId;
      if (resolvedInstId === undefined && explicitLogicalIdGiven) resolvedInstId = logicalId;
      if (resolvedInstId === undefined && state.schedulerIds.get(scheduler) !== undefined && state.schedulerIds.get(scheduler) !== null) {
        resolvedInstId = state.schedulerIds.get(scheduler);
      }
      if (resolvedInstId === undefined && logicalId !== undefined) resolvedInstId = logicalId;
      this._bindSchedulerInstance(state, scheduler, resolvedInstId !== undefined ? resolvedInstId : null);
    }

    const policy = opts.policy || opts.fallbackPolicy;
    if (policy) state.policies.add(policy);

    if (rawTc && (m20Handle || state.handles.size > 0 || state.tcSlotIds.size > 0) && !state.pinned && opts.adoptTargetPin === true && m20Handle && rawTc.isPinned(m20Handle)) {
      state.pinned = true;
      state.tracker.pinnedToL3 = true;
    }

    if (opts.autoBindSingleMount === true || opts.expectSingleMount === true) {
      state.autoBindSingleMount = true;
    }
    // Pin follows handle and state (non-synthetic): if state is already pinned OR bound handle is pinned in TC
    // (including handle just split from a pinned state while remaining visible), set state.pinned and push
    // pin flag directly to raw TC via _pinRawTcHandle inside _syncStateTargets (zero recordTier calls!).
    if (handlePinFromSplit) state.pinned = true;
    if (!state.pinned && state.visible && this._anyBoundTcHandlePinned(state)) {
      state.pinned = true;
      if (state.pinnedAt === null || state.pinnedAt === undefined) state.pinnedAt = this.clock();
    }
    state.tracker.pinnedToL3 = state.pinned;

    const syncSummary = this._syncStateTargets(state, {
      tierControllers: rawTc ? [rawTc] : this._resolveTargetTCs(state),
      schedulers: scheduler ? [scheduler] : this._resolveTargetSchedulers(state),
      handleOrInstanceId: opts.handleOrInstanceId,
      handle: m20Handle,
      explicitSlotId,
      instanceId: scheduler ? state.schedulerIds.get(scheduler) : undefined,
      skipTc: opts.skipTc === true,
    });
    syncSummary.componentId = state.canonicalLabel !== undefined && state.canonicalLabel !== null ? state.canonicalLabel : state.componentId;
    syncSummary.trackedComponents = this._components.size;
    return syncSummary;
  }

  _findHandleOnlyCandidates(rawTc, excludeState, scheduler, explicitIdHint) {
    const out = [];
    for (const cand of Array.from(this._components.values())) {
      if (cand.mergedInto || cand === excludeState) continue;
      if (cand.handles.size === 0 && cand.tcSlotIds.size === 0) continue;
      // Skip states that already have a logical business ID (those belong to named components, not anonymous handles):
      if (cand.explicitLogicalIds.size > 0) {
        if (explicitIdHint !== undefined && cand.explicitLogicalIds.has(explicitIdHint)) out.push(cand);
        continue;
      }
      if (cand.schedulerIds.size > 0) {
        let nonNullSched = false;
        for (const v of cand.schedulerIds.values()) if (v !== null && v !== undefined) nonNullSched = true;
        if (nonNullSched && !(explicitIdHint !== undefined && Array.from(cand.schedulerIds.values()).includes(explicitIdHint))) continue;
      }
      if (rawTc) {
        const candTcs = Array.from(cand.tierControllers).map((t) => this._unwrapTierController(t));
        if (candTcs.length > 0 && !candTcs.includes(rawTc)) continue;
      }
      out.push(cand);
    }
    return out;
  }

  isPinned(componentId) {
    const state = this._resolveState(componentId);
    if (!state) return false;

    // Offscreen unpin semantics take priority: offscreen components are never reported pinned.
    if (!state.visible) return false;

    const tcs = this._resolveTargetTCs(state);
    const handles = this._resolveM20Handles(state, null);

    // Bottom-up alignment: if ANY explicitly bound M20 handle is pinned in its underlying TC, promote pin on coordinator + M28.
    if (tcs.length > 0 && handles.length > 0) {
      let anyTcPinned = false;
      for (const tc of tcs) {
        for (const h of handles) {
          if (tc.isPinned(h)) {
            anyTcPinned = true;
            break;
          }
        }
        if (anyTcPinned) break;
      }
      if (anyTcPinned) {
        if (!state.pinned) {
          state.pinned = true;
          state.pinnedAt = state.pinnedAt || this.clock();
          state.tracker.pinnedToL3 = true;
        }
        // Sync M28 scheduler records pinned via public tripCircuit (never touch TC counts):
        for (const scheduler of this._resolveTargetSchedulers(state)) {
          for (const instanceId of this._resolveM28InstanceIds(state, scheduler, state.schedulerIds.get(scheduler))) {
            const rec = safeSchedulerGetInstance(scheduler, instanceId);
            if (rec) this._applyPinToSchedulerRecord(state, scheduler, instanceId, rec);
          }
        }
        return true;
      }
    }

    if (state.pinned) {
      // External detach reconciliation: only allowed when all bound handles are genuinely detached in all TCs
      // (getState === null AND isPinned === false) and coordinator did not explicitly push pin to TC.
      if (tcs.length > 0 && handles.length > 0) {
        const allDetached = handles.every((h) => tcs.every((tc) => typeof tc.getState === 'function' && tc.getState(h) === null && !tc.isPinned(h)));
        if (allDetached) {
          this._reconcileOffscreenFromExternalDetach(state, handles[0], tcs[0]);
          return false;
        }
      }
      return true;
    }
    // Handle-bound state whose handles are still attached (not detached) in underlying TC:
    // tc.isPinned is authoritative both ways (false here) -> clear any stale coordinator-only pin flag so coord never disagrees with TC.
    if (tcs.length > 0 && handles.length > 0) {
      const anyHandleStillAttached = handles.some((h) => tcs.some((tc) => typeof tc.getState === 'function' && tc.getState(h) !== null));
      if (anyHandleStillAttached) {
        state.pinned = false;
        state.tracker.pinnedToL3 = false;
        return false;
      }
    }
    return false;
  }

  isPinnedToL3(componentId) {
    return this.isPinned(componentId);
  }

  get l3PinnedComponentsCount() {
    // Pure side-effect-free pin read (consistent with isPinned without mutating state or M28 records).
    let count = 0;
    for (const state of this._components.values()) {
      if (state.mergedInto) continue;
      if (this._isStatePinnedPure(state)) count += 1;
    }
    return count;
  }

  get pinnedComponentsCount() {
    return this.l3PinnedComponentsCount;
  }

  shouldAllowDelta(componentId) {
    const state = this._resolveState(componentId);
    if (!state) return true;
    if (!state.visible) return false;
    if (this.isPinned(componentId)) return false;
    return !(state.pinned || state.tracker.pinnedToL3);
  }

  _parseReasonAndTimestamp(reasonOrEvent, nowMs) {
    let reasonCode = FALLBACK_REASON_CODES.OTHER;
    let reason = null;
    let explicitTimestamp = nowMs !== undefined;
    let timestamp = undefined;

    if (nowMs !== undefined && nowMs !== null) {
      timestamp = this._now(nowMs);
    }

    if (isObject(reasonOrEvent)) {
      let rawReasonCode;
      let rawReason;
      let rawNowMs;
      let rawTimestamp;
      let rawT;
      try { rawReasonCode = reasonOrEvent.reasonCode; } catch { rawReasonCode = undefined; }
      try { rawReason = reasonOrEvent.reason; } catch { rawReason = undefined; }
      try { rawNowMs = reasonOrEvent.nowMs; } catch { rawNowMs = undefined; }
      try { rawTimestamp = reasonOrEvent.timestamp; } catch { rawTimestamp = undefined; }
      try { rawT = reasonOrEvent.t; } catch { rawT = undefined; }
      if (rawReasonCode !== undefined) reasonCode = normalizeReasonCode(rawReasonCode);
      else if (rawReason !== undefined) reasonCode = normalizeReasonCode(rawReason);
      if (typeof rawReason === 'string') reason = rawReason;
      if (!explicitTimestamp) {
        const t = rawNowMs !== undefined ? rawNowMs : (rawTimestamp !== undefined ? rawTimestamp : rawT);
        if (t !== undefined && t !== null) {
          timestamp = this._now(t);
          explicitTimestamp = true;
        }
      }
    } else if (typeof reasonOrEvent === 'string') {
      reasonCode = normalizeReasonCode(reasonOrEvent);
      reason = reasonOrEvent;
    } else if (typeof reasonOrEvent === 'number' && reasonOrEvent !== undefined) {
      if (nowMs !== undefined) {
        // 3-arg form (componentId, reasonCode, nowMs): arg2 is ALWAYS reasonCode when numeric.
        reasonCode = normalizeReasonCode(reasonOrEvent);
      } else if (isValidReasonCodeNumber(reasonOrEvent)) {
        // 2-arg form with valid reasonCode integer in [0, 11]: treat as reasonCode (unambiguous enum).
        reasonCode = reasonOrEvent;
      } else {
        // 2-arg numeric outside reason enum range: treat as timestamp.
        timestamp = this._now(reasonOrEvent);
        explicitTimestamp = true;
      }
    }

    const finalNow = explicitTimestamp && timestamp !== undefined ? timestamp : this._now(undefined);
    return { reasonCode, reason, eventNow: finalNow };
  }

  recordL3Fallback(componentId, reasonOrEvent, nowMs) {
    return this._recordL3FallbackInternal(componentId, reasonOrEvent, nowMs, {
      forwardToTc: this.forwardToTierController,
    });
  }

  _recordL3FallbackInternal(componentId, reasonOrEvent, nowMs, opts = {}) {
    const state = this._ensureState(componentId, {
      tierController: opts.tierController,
      scheduler: opts.scheduler || this.scheduler,
      preserveInvisible: true,
    });
    const { reasonCode, reason, eventNow } = this._parseReasonAndTimestamp(reasonOrEvent, nowMs);

    if (!state.visible) {
      return {
        componentId: state.componentId,
        pinnedToL3: false,
        pinnedL3: false,
        pinned: false,
        circuitOpened: false,
        l3EventsInWindow: 0,
        ignoredOffscreen: true,
        action: 'offscreen',
      };
    }

    if (state.pinned || state.tracker.pinnedToL3) {
      state.bypassedL3Count += 1;
      state.deniedDeltaCount += 1;
      this.fallbackEventsByReason.CIRCUIT_OPEN += 1;
      if (opts.recordBlockedOnTc !== false) {
        const tcs = opts.tierControllers || this._resolveTargetTCs(state);
        const handles = this._resolveM20Handles(state, opts.explicitTcHandle !== undefined ? opts.explicitTcHandle : (isSlotHandle(componentId) ? componentId : null));
        let tcRecorded = false;
        for (const tc of tcs) {
          for (const handle of handles) {
            if (tc.isPinned(handle) && typeof tc.recordBlocked === 'function') {
              tc.recordBlocked(handle);
              tcRecorded = true;
            }
          }
        }
        // Mirror M20 recordBlocked into coordinator's own metrics (tierCounts.l3 + CIRCUIT_OPEN) if TC metrics did not already update it.
        if (!tcRecorded || !this._sharesTcMetrics(state, this.metrics)) {
          if (this.metrics && this.metrics.tierCounts && this.metrics.tierCounts.l3 !== undefined) {
            this.metrics.tierCounts.l3 += 1;
          }
          if (this.metrics && typeof this.metrics.recordFallback === 'function') {
            this.metrics.recordFallback(FALLBACK_REASON_CODES.CIRCUIT_OPEN);
          }
        }
      } else {
        this._recordOwnL3Metrics(state, FALLBACK_REASON_CODES.CIRCUIT_OPEN, 3, false, false, true);
      }
      this._syncStateTargets(state, { allowTcCatchUp: false });
      return {
        componentId: state.componentId,
        tier: 3,
        reason: 'circuit-open',
        reasonCode: FALLBACK_REASON_CODES.CIRCUIT_OPEN,
        pinnedToL3: true,
        pinnedL3: true,
        pinned: true,
        circuitOpened: false,
        blocked: true,
        l3EventsInWindow: state.tracker.countInWindow(eventNow),
        l3FallbackCount: state.l3FallbackCount,
      };
    }

    state.irAttemptCount += 1;
    state.l3EventsTotal += 1;
    state.l3FallbackCount += 1;
    state.lastReasonCode = (reasonCode === FALLBACK_REASON_CODES.CIRCUIT_OPEN || reasonCode === FALLBACK_REASON_CODES.OK) ? FALLBACK_REASON_CODES.OTHER : reasonCode;
    state.lastReason = reason || String(state.lastReasonCode);
    const prevTier = state.lastTier || 1;
    state.lastTier = 3;

    const reasonKey = FALLBACK_REASON_KEYS[state.lastReasonCode] || 'OTHER';
    this.fallbackEventsByReason[reasonKey] = (this.fallbackEventsByReason[reasonKey] || 0) + 1;

    const trackerResult = this._recordOwnedL3Event(state, eventNow, 'lid:' + state.key);
    if (trackerResult.pinnedToL3) state.tracker.pinnedToL3 = true;

    const tcs = opts.tierControllers ? this._unwrapAllTierControllers(opts.tierControllers) : this._resolveTargetTCs(state);
    const handles = this._resolveM20Handles(state, opts.explicitTcHandle !== undefined ? opts.explicitTcHandle : (isSlotHandle(componentId) ? componentId : null));
    let tcDidWrite = false;

    // Single-direction forwarding: if this event did NOT already come from bridge (where bridge writes base once),
    // forward it exactly ONCE to underlying tc per bound M20 handle. NEVER loop to write deficits.
    if (opts.forwardToTc !== false && handles.length > 0) {
      const reasonForTc = toNonCircuitReasonCode(state.lastReasonCode);
      for (const tc of tcs) {
        for (const handle of handles) {
          if (!tc.isPinned(handle) && typeof tc.recordTier === 'function') {
            tc.recordTier(handle, 3, reasonForTc);
            tcDidWrite = true;
            try { this._rememberHandleKey(state, handle); } catch {}
          }
        }
      }
      // If underlying TC pinned on this event (it is the ground-truth handle ledger for handle-bound components), adopt pin.
      for (const tc of tcs) {
        for (const handle of handles) {
          if (tc.isPinned(handle)) {
            if (!state.pinned) {
              state.pinned = true;
              state.pinnedAt = eventNow;
              state.tracker.pinnedToL3 = true;
            }
          }
        }
      }
    }

    // Pin decision:
    // - Handle-bound state: pinned iff underlying TC pins a bound handle OR logical (lid:) L3 window exceeds maxL3PerWindow
    //   (lid: count excludes 'slot:' handle events because those are already counted in tc's own window — never double-add).
    // - Handleless state: pinned iff logical (lid:) L3 window exceeds maxL3PerWindow.
    const nowCheck = this.clock();
    let lidWinCount = 0;
    for (const e of state.l3EventLog || []) {
      if (typeof e.owner === 'string' && e.owner.startsWith('lid:')) {
        const d = nowCheck - e.t;
        if (Number.isFinite(d) && d >= 0 && d < this.windowMs) lidWinCount += 1;
      }
    }
    const tcAnyPinned = (handles.length > 0) && tcs.some((tc) => handles.some((h) => tc.isPinned(h)));
    if (tcAnyPinned) {
      if (!state.pinned) {
        state.pinned = true;
        state.pinnedAt = eventNow;
        state.trips += 1;
      }
      state.tracker.pinnedToL3 = true;
    } else if (!state.pinned) {
      if (lidWinCount > state.tracker.maxL3PerWindow) {
        state.pinned = true;
        state.pinnedAt = eventNow;
        state.tracker.pinnedToL3 = true;
      } else {
        state.pinned = false;
        state.tracker.pinnedToL3 = false;
      }
    }

    let circuitOpened = trackerResult.circuitOpened || (state.pinned && state.trips === 0);
    if (state.pinned && circuitOpened) state.trips += 1;

    // Update coordinator's own metrics once per logical L3 event if not shared with TC metrics that just recorded it.
    const tcTouched = opts.forwardToTc !== false && tcDidWrite;
    this._recordOwnL3Metrics(state, state.lastReasonCode, prevTier, circuitOpened, tcTouched, false);

    // Sync targets with authoritative pin state: non-synthetic pin flag placement on TC handles (no recordTier),
    // and M28 pin via public tripCircuit. Never writes synthetic L3 events to TC.
    this._syncStateTargets(state, {
      tierControllers: state.pinned ? tcs : [],
      schedulers: opts.schedulers,
    });

    if (this.l3Handler) {
      try { this.l3Handler(state.canonicalLabel !== undefined && state.canonicalLabel !== null ? state.canonicalLabel : state.componentId, reason || 'l3-fallback', state.pinned); } catch (err) { this._recordHookError(err, 'l3Handler'); }
    }
    this._emitTransition({
      type: state.pinned && circuitOpened ? 'circuit-open' : (state.pinned ? 'l3-pinned' : 'l3-fallback'),
      componentId: state.componentId,
      tier: 3,
      pinned: state.pinned,
      pinnedToL3: state.pinned,
      reasonCode: state.lastReasonCode,
      l3EventsInWindow: this._countInWindowSafe(state, eventNow),
      timestamp: eventNow,
    });

    return {
      componentId: state.componentId,
      tier: 3,
      reason: reason || 'l3-fallback',
      reasonCode: state.lastReasonCode,
      pinnedToL3: state.pinned,
      pinnedL3: state.pinned,
      pinned: state.pinned,
      circuitOpened: Boolean(circuitOpened),
      l3EventsInWindow: state.tracker.countInWindow(eventNow),
      l3FallbackCount: state.tracker.l3FallbackCount,
      action: state.pinned ? 'pin-l3' : 'l3',
    };
  }

  _sharesTcMetrics(state, metricsObj) {
    if (!metricsObj) return false;
    for (const tc of this._resolveTargetTCs(state)) {
      if (tc && tc.metrics === metricsObj) return true;
    }
    return false;
  }

  _recordOwnL3Metrics(state, reasonCode, prevTier, circuitOpened, tcAlreadyRecorded, bypassed) {
    const own = this.metrics;
    if (!own) return;
    if (tcAlreadyRecorded && this._sharesTcMetrics(state, own)) return;
    const code = bypassed
      ? FALLBACK_REASON_CODES.CIRCUIT_OPEN
      : (reasonCode === FALLBACK_REASON_CODES.OK ? FALLBACK_REASON_CODES.OTHER : reasonCode);
    let tierCounts;
    try {
      tierCounts = own.tierCounts;
    } catch (err) {
      this._recordHookError(err, 'metrics');
      return;
    }
    if (tierCounts) {
      try {
        if (bypassed) {
          if (tierCounts.l3 !== undefined) tierCounts.l3 += 1;
        } else {
          if (tierCounts.l3 !== undefined) tierCounts.l3 += 1;
          if (prevTier !== 3) {
            const key = `l${prevTier}ToL3`;
            if (tierCounts[key] !== undefined) tierCounts[key] += 1;
          }
        }
        if (!bypassed && circuitOpened && tierCounts.circuitOpened !== undefined) {
          tierCounts.circuitOpened += 1;
          if (tierCounts.pinnedComponents !== undefined) tierCounts.pinnedComponents += 1;
        }
      } catch (err) {
        this._recordHookError(err, 'metrics');
        return;
      }
    }
    try {
      if (typeof own.recordFallback === 'function') own.recordFallback(code);
    } catch (err) {
      this._recordHookError(err, 'metrics');
    }
  }

  recordFallback(componentId, reasonCode, nowMs) {
    if (isObject(reasonCode)) return this.recordL3Fallback(componentId, reasonCode, nowMs);
    if (reasonCode === undefined) return this.recordL3Fallback(componentId, { reasonCode: FALLBACK_REASON_CODES.OTHER, nowMs }, undefined);
    if (nowMs === undefined) return this.recordL3Fallback(componentId, { reasonCode, nowMs: undefined }, undefined);
    return this.recordL3Fallback(componentId, reasonCode, nowMs);
  }

  recordChange(componentId, event) {
    let rawTier;
    let rawL3Flag;
    let rawReasonCode;
    if (isObject(event)) {
      try { rawTier = event.tier; } catch { rawTier = undefined; }
      try { rawL3Flag = event.l3; } catch { rawL3Flag = undefined; }
      try { rawReasonCode = event.reasonCode; } catch { rawReasonCode = undefined; }
    }
    if (isObject(event) && rawTier !== undefined && Number(rawTier) !== 3 && rawTier !== 'L3' && rawTier !== 'l3' && rawL3Flag !== true) {
      const state = this._ensureState(componentId, { tierController: this.tierController });
      state.irAttemptCount += 1;
      const tierNum = Number(rawTier) === 2 || rawTier === 'L2' || rawTier === 'l2' ? 2 : 1;
      state.lastTier = tierNum;
      const tcs = this._resolveTargetTCs(state);
      const handles = this._resolveM20Handles(state, null);
      for (const tc of tcs) {
        for (const handle of handles) {
          if (!tc.isPinned(handle)) {
            tc.recordTier(handle, tierNum, isValidReasonCodeNumber(rawReasonCode) ? rawReasonCode : 0);
            try { this._rememberHandleKey(state, handle); } catch {}
          }
        }
      }
      return { tier: tierNum, pinnedToL3: state.pinned, pinned: state.pinned, circuitOpened: false };
    }
    return this.recordL3Fallback(componentId, event);
  }

  getComponentState(componentId) {
    const state = this._resolveState(componentId);
    if (!state) return null;
    const now = this._tryNow(0);
    const pinned = this._isStatePinnedPure(state);
    for (const lid of state.explicitLogicalIds) {
      if (typeof lid === 'string' && !lid.startsWith('ck:') && !lid.startsWith('slot:') && !lid.startsWith('m20slot:')) {
        state.canonicalLabel = lid;
        break;
      }
    }
    const label = (typeof state.canonicalLabel === 'string' || typeof state.canonicalLabel === 'number')
      ? state.canonicalLabel
      : (typeof state.componentId !== 'object' && state.componentId !== null && state.componentId !== undefined ? state.componentId : state.key);
    return {
      componentId: label,
      key: state.key,
      visible: state.visible,
      pinned,
      pinnedToL3: pinned,
      pinnedL3: pinned,
      currentTier: pinned ? 3 : state.lastTier,
      l3EventsInWindow: this._countInWindowSafe(state, now),
      l3FallbackCount: state.tracker.l3FallbackCount,
      l3EventsTotal: state.l3EventsTotal,
      bypassedL3Count: state.bypassedL3Count,
      irAttemptCount: state.irAttemptCount,
      deniedDeltaCount: state.deniedDeltaCount,
      unpins: state.unpins,
      trips: state.trips,
      lastReasonCode: state.lastReasonCode,
      lastReason: state.lastReason,
    };
  }

  getState(componentId) {
    return this.getComponentState(componentId);
  }

  snapshot() {
    const instances = [];
    let pinnedCount = 0;
    for (const state of this._components.values()) {
      if (state.mergedInto) continue;
      const snap = this.getComponentState(state.key);
      if (!snap) continue;
      instances.push(snap);
      if (this._isStatePinnedPure(state)) pinnedCount += 1;
    }
    let fallbackCounts;
    try {
      const rawCounts = this.metrics ? this.metrics.fallbackCounts : undefined;
      fallbackCounts = (Array.isArray(rawCounts) || ArrayBuffer.isView(rawCounts))
        ? Array.from(rawCounts)
        : new Array(FALLBACK_REASON_COUNT).fill(0).map((_, i) => this.fallbackEventsByReason[FALLBACK_REASON_KEYS[i]] || 0);
    } catch {
      fallbackCounts = new Array(FALLBACK_REASON_COUNT).fill(0).map((_, i) => this.fallbackEventsByReason[FALLBACK_REASON_KEYS[i]] || 0);
    }
    return {
      windowMs: this.windowMs,
      maxL3PerWindow: this.maxL3PerWindow,
      l3PinnedComponentsCount: this.l3PinnedComponentsCount,
      pinnedComponentsCount: this.l3PinnedComponentsCount,
      pinnedCount: this.l3PinnedComponentsCount,
      trackedComponents: instances.length,
      pinnedInstances: Array.from(new Set(instances.filter((i) => i.pinned).map((i) => i.componentId))),
      instances,
      fallbackEventsByReason: Object.assign({}, this.fallbackEventsByReason),
      fallbackCounts,
      metrics: readMetricsSnapshot(this.metrics),
    };
  }

  _clearAllTcSeenForState(state) {
    state.tcSeenHandles = new Map();
    state.lastKnownTcHandleKeys = new Map();
  }

  _applyOffscreenState(state) {
    const wasPinned = state.pinned || state.tracker.pinnedToL3;
    state.tracker.setVisible(false);
    state.visible = false;
    state.pinned = false;
    state.tracker.clearPin();
    state.lastTier = 3;
    state.l3FallbackCount = 0;
    if (wasPinned) state.unpins += 1;
    this._clearAllTcSeenForState(state);
    this._clearOwnedL3Log(state);

    const errors = [];
    for (const policy of (state.policies.size > 0 ? state.policies : (this.policy ? [this.policy] : []))) {
      try { policy.detach(state.componentId); } catch (err) { errors.push(err); }
    }

    for (const tc of this._resolveTargetTCs(state)) {
      for (const handle of this._resolveM20Handles(state, null)) {
        try {
          this._detachRawTcSafe(tc, handle, errors);
        } catch (err) {
          errors.push(err);
        }
      }
    }

    for (const scheduler of this._resolveTargetSchedulers(state)) {
      this.attachToScheduler(scheduler);
      for (const instanceId of this._resolveM28InstanceIds(state, scheduler, state.schedulerIds.get(scheduler))) {
        try {
          const rec = safeSchedulerGetInstance(scheduler, instanceId);
          if (!rec) continue;
          const orig = this._schedulerHooks.get(scheduler);
          if (rec.pinnedL3) {
            if (orig && orig.unpinInstance) orig.unpinInstance.call(scheduler, instanceId);
            else if (typeof scheduler.unpinInstance === 'function') scheduler.unpinInstance(instanceId);
          }
          rec.l3FallbackPending = false;
          if (Array.isArray(rec.l3Timestamps)) rec.l3Timestamps.length = 0;
        } catch (err) {
          errors.push(err);
        }
      }
    }

    const critical = errors.find((e) => e && (e instanceof TypeError || (e.name === 'RangeError' && /call stack/i.test(String(e.message)))));
    if (critical) throw critical;

    return {
      componentId: state.componentId,
      visible: false,
      pinnedToL3: false,
      pinned: false,
      unpinned: wasPinned,
      l3EventsInWindow: 0,
      errors,
    };
  }

  onVisibilityChange(componentId, visibleOrEvent, nowMs) {
    let visible;
    let eventNowMs;
    if (isObject(visibleOrEvent)) {
      let rawVisible;
      let rawIsVisible;
      try { rawVisible = visibleOrEvent.visible; } catch { rawVisible = undefined; }
      try { rawIsVisible = visibleOrEvent.isVisible; } catch { rawIsVisible = undefined; }
      try { eventNowMs = visibleOrEvent.nowMs; } catch { eventNowMs = undefined; }
      visible = Boolean(rawVisible !== undefined ? rawVisible : rawIsVisible);
    } else {
      visible = Boolean(visibleOrEvent);
    }
    const state = this._ensureState(componentId, {
      tierController: this.tierController,
      scheduler: this.scheduler,
      preserveInvisible: true,
      visible: true,
    });
    const now = this._now(eventNowMs !== undefined ? eventNowMs : nowMs);
    if (!visible) {
      const result = this._applyOffscreenState(state);
      this._emitTransition({
        type: result.unpinned ? 'circuit-reset-offscreen' : 'offscreen',
        componentId: state.canonicalLabel !== undefined && state.canonicalLabel !== null ? state.canonicalLabel : state.componentId,
        pinned: false,
        pinnedToL3: false,
        unpinned: result.unpinned,
        timestamp: now,
      });
      return result;
    }

    if (!state.visible) this._markStateVisible(state);
    else {
      state.visible = true;
      state.tracker.setVisible(true);
    }
    if (state.pinned) state.tracker.pinnedToL3 = true;
    this._syncStateTargets(state, { allowTcCatchUp: state.pinned, unpinTierController: !state.pinned });
    this._emitTransition({
      type: 'visible',
      componentId: state.componentId,
      pinned: state.pinned,
      pinnedToL3: state.pinned,
      timestamp: now,
    });
    return {
      componentId: state.componentId,
      visible: true,
      pinnedToL3: state.pinned,
      pinned: state.pinned,
      l3EventsInWindow: this._countInWindowSafe(state, now),
    };
  }

  setVisible(componentId, visible, nowMs) {
    return this.onVisibilityChange(componentId, visible, nowMs);
  }

  mount(componentId, nowMs) {
    const state = this._resolveState(componentId);
    if (state && state.visible) return this.getComponentState(componentId);
    return this.onVisibilityChange(componentId, true, nowMs);
  }

  unmount(componentId, options = {}) {
    const state = this._resolveState(componentId);
    const res = this.onVisibilityChange(componentId, false);
    if (state && options.unregisterFromScheduler === true) {
      for (const scheduler of this._resolveTargetSchedulers(state)) {
        for (const instanceId of this._resolveM28InstanceIds(state, scheduler, state.schedulerIds.get(scheduler))) {
          const orig = this._schedulerHooks.get(scheduler);
          try {
            if (orig && orig.unregisterInstance) orig.unregisterInstance.call(scheduler, instanceId);
            else scheduler.unregisterInstance(instanceId);
          } catch {}
        }
      }
    }
    if (state && options.forget === true) this._forgetState(state);
    return Object.assign({}, res, { unmounted: true });
  }

  disposeComponent(componentId) {
    return this.unmount(componentId, { forget: true });
  }

  _forgetState(state) {
    for (const alias of Array.from(this._aliasToKey.keys())) {
      if (this._aliasToKey.get(alias) === state.key) this._aliasToKey.delete(alias);
    }
    this._components.delete(state.key);
    state.aliases.clear();
  }

  resetInstance(componentId) {
    const state = this._resolveState(componentId);
    if (!state) return false;
    state.pinned = false;
    state.tracker.clearPin();
    state.l3FallbackCount = 0;
    state.lastTier = 1;
    state.tracker.pinnedToL3 = false;
    this._clearOwnedL3Log(state);
    this._clearAllTcSeenForState(state);
    for (const p of state.policies) {
      try { p.resetInstance(state.componentId); } catch {}
    }
    for (const tc of this._resolveTargetTCs(state)) {
      for (const handle of this._resolveM20Handles(state, null)) {
        try {
          if (tc.isPinned(handle) || (typeof tc.getState === 'function' && tc.getState(handle) !== null)) tc.detach(handle);
        } catch {}
      }
    }
    for (const scheduler of this._resolveTargetSchedulers(state)) {
      for (const instanceId of this._resolveM28InstanceIds(state, scheduler, state.schedulerIds.get(scheduler))) {
        try {
          const orig = this._schedulerHooks.get(scheduler);
          const rec = safeSchedulerGetInstance(scheduler, instanceId);
          if (rec && rec.pinnedL3) {
            if (orig && orig.unpinInstance) orig.unpinInstance.call(scheduler, instanceId);
            else scheduler.unpinInstance(instanceId);
          }
          if (rec && Array.isArray(rec.l3Timestamps)) rec.l3Timestamps.length = 0;
        } catch {}
      }
    }
    return true;
  }

  routeUpdate(componentId, attemptFn, l3Fn, options = {}) {
    if (typeof attemptFn !== 'function' || typeof l3Fn !== 'function') {
      throw new TypeError('routeUpdate: attemptFn and l3Fn must be functions');
    }
    const state = this._ensureState(componentId, {
      tierController: this.tierController,
      scheduler: this.scheduler,
      preserveInvisible: true,
    });

    const runL3Callback = (mode) => {
      const ctx = {
        componentId: state.componentId,
        action: mode,
        pinned: mode === 'bypass-l3',
        pinnedL3: true,
        tier: 3,
        reasonCode: mode === 'bypass-l3' ? FALLBACK_REASON_CODES.CIRCUIT_OPEN : FALLBACK_REASON_CODES.OTHER,
        reason: mode === 'bypass-l3' ? 'circuit-open' : 'attempt-error',
      };
      const decorate = (value) => {
        let base;
        try {
          base = isObject(value) ? Object.assign({}, value) : { value };
        } catch {
          base = { value };
        }
        const next = Object.assign({}, base);
        next.tier = 3;
        next.pinnedL3 = Boolean(state.pinned || mode === 'bypass-l3');
        next.pinned = Boolean(state.pinned || mode === 'bypass-l3');
        next.action = mode === 'bypass-l3' ? 'bypass-l3' : (next.action || 'fallback-l3');
        if (mode === 'bypass-l3') next.reason = next.reason || 'circuit-open';
        return next;
      };
      const out = l3Fn(ctx);
      if (isThenableValue(out)) return out.then(decorate);
      return decorate(out);
    };

    if (!state.visible || this.isPinned(componentId) || (options.checkShouldAllowDelta !== false && !this.shouldAllowDelta(componentId))) {
      state.bypassedL3Count += 1;
      state.deniedDeltaCount += 1;
      let tcBlocked = false;
      for (const tc of this._resolveTargetTCs(state)) {
        for (const handle of this._resolveM20Handles(state, null)) {
          if (tc.isPinned(handle) && typeof tc.recordBlocked === 'function') {
            tc.recordBlocked(handle);
            tcBlocked = true;
          }
        }
      }
      if (state.visible && state.pinned) {
        this.fallbackEventsByReason.CIRCUIT_OPEN += 1;
        this._recordOwnL3Metrics(state, FALLBACK_REASON_CODES.CIRCUIT_OPEN, 3, false, tcBlocked, true);
      }
      return runL3Callback(state.visible ? 'bypass-l3' : 'offscreen');
    }

    const recoverAttemptFailure = (err) => {
      const code = safeErrorReasonCode(err);
      this._recordL3FallbackInternal(state.key, { reasonCode: code, reason: 'attempt-error' });
      return runL3Callback('fallback-l3');
    };

    let out;
    try {
      out = attemptFn({ componentId: state.componentId, pinned: false, action: 'attempt', halfOpen: false });
    } catch (err) {
      return recoverAttemptFailure(err);
    }

    const settle = (value) => {
      if (isObject(value)) {
        let rawTier;
        let rawL3Flag;
        let rawReasonCode;
        let rawReason;
        try { rawTier = value.tier; } catch { rawTier = undefined; }
        try { rawL3Flag = value.l3; } catch { rawL3Flag = undefined; }
        try { rawReasonCode = value.reasonCode; } catch { rawReasonCode = undefined; }
        try { rawReason = value.reason; } catch { rawReason = undefined; }
        const isL3 = Number(rawTier) === 3 || rawTier === 'L3' || rawTier === 'l3' || rawL3Flag === true;
        const isL2 = Number(rawTier) === 2 || rawTier === 'L2' || rawTier === 'l2';
        const isL1 = Number(rawTier) === 1 || rawTier === 'L1' || rawTier === 'l1';
        if (isL3) {
          const r = this._recordL3FallbackInternal(state.key, {
            reasonCode: rawReasonCode !== undefined ? rawReasonCode : FALLBACK_REASON_CODES.OTHER,
            reason: typeof rawReason === 'string' ? rawReason : undefined,
          });
          if (r.blocked) {
            let blockedBase = { tier: 3, reasonCode: r.reasonCode };
            try { blockedBase = Object.assign({}, value); } catch { /* hostile value keeps the fallback base */ }
            return Object.assign({}, blockedBase, { action: 'bypass-l3', pinned: true, pinnedL3: true });
          }
          let merged = { tier: 3, reasonCode: r.reasonCode };
          try { merged = Object.assign({}, value); } catch { /* hostile value keeps the fallback base */ }
          return Object.assign({}, merged, { tier: 3, reasonCode: r.reasonCode, pinned: state.pinned, pinnedL3: state.pinned });
        }
        if (isL1 || isL2) {
          this.recordChange(state.key, { tier: isL1 ? 1 : 2, reasonCode: isValidReasonCodeNumber(rawReasonCode) ? rawReasonCode : 0 });
        }
      }
      return value;
    };

    if (isThenableValue(out)) {
      try {
        return out.then(settle, (err) => recoverAttemptFailure(err));
      } catch (err) {
        return Promise.resolve().then(() => recoverAttemptFailure(err));
      }
    }
    try {
      return settle(out);
    } catch (err) {
      return recoverAttemptFailure(err);
    }
  }

  routeSlotChange(componentId, change = {}, handlers = {}) {
    const state = this._ensureState(componentId);
    if (this.isPinned(componentId) || !this.shouldAllowDelta(componentId)) {
      state.deniedDeltaCount += 1;
      const info = {
        componentId: state.componentId,
        tier: 3,
        pinnedL3: this.isPinned(componentId),
        pinned: this.isPinned(componentId),
        action: this.isPinned(componentId) ? 'bypass-l3' : 'offscreen-l3',
        deltaSent: false,
        reason: change,
      };
      if (typeof handlers.onL3 === 'function') return handlers.onL3(info);
      if (this.l3Handler) return this.l3Handler(state.canonicalLabel !== undefined && state.canonicalLabel !== null ? state.canonicalLabel : state.componentId, info.action, info.pinned);
      return info;
    }
    const kind = change.kind || change.type || 'layout';
    if (kind === 'field' || kind === 'field-only') {
      state.lastTier = 1;
      if (typeof handlers.onL1 === 'function') return handlers.onL1(change);
      return { tier: 1, pinnedL3: false, routed: 'L1', deltaSent: false };
    }
    if (typeof handlers.onL2 === 'function') return handlers.onL2(change);
    const sched = handlers.scheduler || this.scheduler || (state.schedulers.values().next().value || null);
    if (sched && typeof sched.markLayout === 'function') {
      const instanceId = resolveSchedulerInstanceId(sched, handlers.instanceId, componentId, state.componentId, state) || componentId;
      sched.markLayout(instanceId, change.ops || null, change.extra || {});
      if (typeof sched.flush === 'function') sched.flush(change.reason || 'route-slot-change');
      return { tier: 2, pinnedL3: false, routed: 'L2', deltaSent: true };
    }
    return { tier: 2, pinnedL3: false, routed: 'L2', deltaSent: false };
  }

  markLayout(componentId, ops = null, extra = {}, schedulerArg) {
    const scheduler = schedulerArg || this.scheduler;
    const state = this._ensureState(componentId, { scheduler });
    if (!this.shouldAllowDelta(componentId)) {
      state.deniedDeltaCount += 1;
      if (extra && typeof extra.onL3 === 'function') {
        extra.onL3({ componentId: state.componentId, ops, pinned: state.pinned, action: 'bypass-l3' });
      } else if (this.l3Handler) {
        this.l3Handler(state.canonicalLabel !== undefined && state.canonicalLabel !== null ? state.canonicalLabel : state.componentId, 'pinned-l3', state.pinned);
      }
      if (scheduler) {
        const instanceId = resolveSchedulerInstanceId(scheduler, extra && extra.instanceId, componentId, state.componentId, state);
        if (state.pinned && instanceId !== null && instanceId !== undefined) {
          this._enforcePinOnScheduler(state, scheduler, instanceId);
        }
      }
      return false;
    }
    if (!scheduler || typeof scheduler.markLayout !== 'function') {
      throw new TypeError('markLayout: a LayoutScheduler instance is required');
    }
    this.attachToScheduler(scheduler);
    const instanceId = resolveSchedulerInstanceId(scheduler, extra && extra.instanceId, componentId, state.componentId, state) || componentId;
    return scheduler.markLayout(instanceId, ops, extra);
  }

  markStyleChange(componentId, change = {}, schedulerArg) {
    const scheduler = schedulerArg || this.scheduler;
    const state = this._ensureState(componentId, { scheduler });
    if (!this.shouldAllowDelta(componentId)) {
      state.deniedDeltaCount += 1;
      if (change && typeof change.onL3 === 'function') {
        change.onL3({ componentId: state.componentId, pinned: state.pinned, action: 'bypass-l3' });
      } else if (this.l3Handler) {
        this.l3Handler(state.canonicalLabel !== undefined && state.canonicalLabel !== null ? state.canonicalLabel : state.componentId, 'pinned-l3', state.pinned);
      }
      if (scheduler) {
        const instanceId = resolveSchedulerInstanceId(scheduler, change && change.instanceId, componentId, state.componentId, state);
        if (state.pinned && instanceId !== null && instanceId !== undefined) {
          this._enforcePinOnScheduler(state, scheduler, instanceId);
        }
      }
      return false;
    }
    if (!scheduler || typeof scheduler.markStyleChange !== 'function') {
      throw new TypeError('markStyleChange: a LayoutScheduler instance is required');
    }
    this.attachToScheduler(scheduler);
    const instanceId = resolveSchedulerInstanceId(scheduler, change && change.instanceId, componentId, state.componentId, state) || componentId;
    return scheduler.markStyleChange(instanceId, change);
  }

  createSchedulerBridge(schedulerArg) {
    this.attachToScheduler(schedulerArg || this.scheduler);
    return this.wrapScheduler(schedulerArg);
  }

  wrapScheduler(schedulerArg) {
    const coordinator = this;
    const baseScheduler = schedulerArg || this.scheduler;
    if (!baseScheduler) throw new TypeError('createSchedulerBridge: scheduler is required');
    this.attachToScheduler(baseScheduler);
    return new Proxy(baseScheduler, {
      get(target, prop, receiver) {
        if (prop === 'markLayout') {
          return (instanceId, ops = null, extra = {}) => coordinator.markLayout(instanceId, ops, extra || {}, target);
        }
        if (prop === 'markStyleChange') {
          return (instanceId, change = {}) => coordinator.markStyleChange(instanceId, change || {}, target);
        }
        if (prop === 'markDirty') {
          return (instanceId, level, ops = null) => {
            if (!coordinator.shouldAllowDelta(instanceId)) {
              coordinator.markLayout(instanceId, ops, { instanceId }, target);
              return 0;
            }
            return target.markDirty(instanceId, level, ops);
          };
        }
        if (prop === 'isPinned') {
          return (instanceId) => coordinator.isPinned(instanceId);
        }
        if (prop === 'registerInstance') {
          return (spec) => target.registerInstance(spec);
        }
        const value = Reflect.get(target, prop, receiver);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
  }

  attachPolicy(policyArg) {
    const policy = policyArg || this.policy;
    if (!policy || typeof policy.isPinned !== 'function') {
      throw new TypeError('attachPolicy: a FallbackPolicy instance with isPinned is required');
    }
    const coordinator = this;
    if (!policy.__unifiedCircuitDecorated) {
      const raw = {
        isPinned: policy.isPinned.bind(policy),
        beforeUpdate: typeof policy.beforeUpdate === 'function' ? policy.beforeUpdate.bind(policy) : null,
        classifyResult: typeof policy.classifyResult === 'function' ? policy.classifyResult.bind(policy) : null,
        routeUpdate: typeof policy.routeUpdate === 'function' ? policy.routeUpdate.bind(policy) : null,
      };
      policy.isPinned = (instanceId) => {
        if (coordinator.isPinned(instanceId)) return true;
        const st = coordinator._resolveState(instanceId);
        if (st && !st.visible) return false;
        return raw.isPinned(instanceId);
      };
      policy.beforeUpdate = (instanceId) => {
        if (coordinator.isPinned(instanceId)) {
          return {
            instanceId,
            action: 'bypass-l3',
            pinned: true,
            pinnedL3: true,
            reason: 'unified-circuit-pinned',
            reasonCode: FALLBACK_REASON_CODES.CIRCUIT_OPEN,
            state: 'open',
            phase: 'open',
            halfOpen: false,
            untilOffscreen: true,
          };
        }
        return raw.beforeUpdate ? raw.beforeUpdate(instanceId) : { instanceId, action: 'allow', pinned: false, pinnedL3: false };
      };
      policy.decide = policy.beforeUpdate;
      if (raw.classifyResult) {
        policy.classifyResult = (instanceId, result) => {
          if (coordinator.isPinned(instanceId)) {
            return Object.assign({}, result, {
              tier: 3,
              action: 'bypass-l3',
              pinned: true,
              pinnedL3: true,
              state: 'open',
              phase: 'open',
              reasonCode: FALLBACK_REASON_CODES.CIRCUIT_OPEN,
              circuitOpened: false,
              circuitClosed: false,
            });
          }
          if (result && (Number(result.tier) === 3 || result.tier === 'L3' || result.l3 === true)) {
            const r = coordinator._recordL3FallbackInternal(instanceId, {
              reasonCode: result.reasonCode,
              reason: result.reason,
              timestamp: typeof policy.clock === 'function' ? policy.clock() : undefined,
            });
            return Object.assign({}, raw.classifyResult(instanceId, result), {
              tier: 3,
              pinned: r.pinned,
              pinnedL3: r.pinned,
              action: r.pinned ? 'bypass-l3' : 'allow',
              state: r.pinned ? 'open' : 'closed',
              phase: r.pinned ? 'open' : 'closed',
            });
          }
          return raw.classifyResult(instanceId, result);
        };
      }
      if (raw.routeUpdate) {
        policy.routeUpdate = (instanceId, attemptFn, l3Fn) => coordinator.routeUpdate(instanceId, attemptFn, l3Fn);
      }
      try {
        Object.defineProperty(policy, '__unifiedCircuitDecorated', { value: true, enumerable: false, configurable: true });
      } catch {}
    }
    this.policy = policy;
    for (const state of this._components.values()) state.policies.add(policy);
    return policy;
  }

  createPolicyBridge(policyArg) {
    const coordinator = this;
    const policy = this.attachPolicy(policyArg || this.policy);
    return {
      get raw() { return policy; },
      isPinned(instanceId) { return policy.isPinned(instanceId); },
      beforeUpdate(instanceId) { return policy.beforeUpdate(instanceId); },
      decide(instanceId) { return policy.beforeUpdate(instanceId); },
      classifyResult(instanceId, result) { return policy.classifyResult(instanceId, result); },
      routeUpdate(instanceId, attemptFn, l3Fn) { return policy.routeUpdate(instanceId, attemptFn, l3Fn); },
      getState(instanceId) {
        const s = policy.getState(instanceId);
        const pinned = coordinator.isPinned(instanceId);
        if (!s) {
          return pinned ? {
            instanceId,
            state: 'open',
            phase: 'open',
            pinned: true,
            pinnedL3: true,
            halfOpen: false,
            l3EventsInWindow: 0,
            retryAfterMs: 0,
            untilOffscreen: true,
          } : null;
        }
        return Object.assign({}, s, pinned ? {
          state: 'open',
          phase: 'open',
          pinned: true,
          pinnedL3: true,
          halfOpen: false,
          nextProbeAt: null,
          retryAfterMs: 0,
          untilOffscreen: true,
        } : {});
      },
      snapshot() {
        return policy.snapshot();
      },
      resetInstance(instanceId) {
        coordinator.resetInstance(instanceId);
        return policy.resetInstance(instanceId);
      },
      unpinInstance(instanceId) {
        return this.resetInstance(instanceId);
      },
      detach(instanceId) {
        coordinator.onVisibilityChange(instanceId, false);
        return policy.detach(instanceId);
      },
    };
  }

  createTierControllerBridge(tierControllerArg, options = {}) {
    const base = this._unwrapTierController(tierControllerArg || this.tierController);
    if (!base) throw new TypeError('createTierControllerBridge: a TierController instance is required');
    const key = options.key || base;
    const existing = this._rawToBridge.get(base);
    if (existing && !options.forceNew) return existing;

    const coordinator = this;

    const bridge = {
      get isBridge() { return true; },
      [BRIDGE_MARKER]: true,
      get raw() { return base; },
      get metrics() { return base.metrics || coordinator.metrics; },
      get clock() { return base.clock || coordinator.clock; },
      attach(handle, attachOpts = undefined) {
        let targetSt = coordinator._resolveState(handle) || (isPositiveInt(handle) ? coordinator._resolveState('m20slot:' + handle) : null);
        const explicitComp = attachOpts && (attachOpts.componentId !== undefined ? attachOpts.componentId : attachOpts.instanceId);
        if (!targetSt && !explicitComp) {
          // Only explicit opt-in autoBindSingleMount / expectSingleMount placeholders may auto-pair a mounted handle (default false).
          const optedIn = coordinator._adoptSingleMountIfOptedIn(handle, base);
          if (optedIn) targetSt = optedIn;
        }

        let st = targetSt || coordinator._createFreshState({ visible: true }, explicitComp !== undefined && typeof explicitComp !== 'object' ? explicitComp : undefined);
        if (!targetSt) {
          if (typeof explicitComp === 'string' || typeof explicitComp === 'number') {
            st.canonicalLabel = explicitComp;
            st.componentId = explicitComp;
            coordinator._bindLogicalId(st, explicitComp, null);
          } else if (isPositiveInt(handle) && !isSlotHandle(handle)) {
            st.canonicalLabel = 'slot:' + handle;
            st.componentId = st.canonicalLabel;
          } else if (isSlotHandle(handle)) {
            st.canonicalLabel = 'slot:' + handle.slotId;
            st.componentId = st.canonicalLabel;
          }
        }
        if (isSlotHandle(handle)) {
          coordinator._addExplicitM20Handle(st, handle);
          coordinator._bindStateAlias(st, handle);
          coordinator._aliasToKey.set('m20slot:' + handle.slotId, st.key);
        } else if (isPositiveInt(handle)) {
          coordinator._addExplicitM20Handle(st, handle);
        } else {
          coordinator._bindStateAlias(st, handle);
          if (!st.handles.has(handle) && isObject(handle)) st.handles.add(handle);
        }
        st.tierControllers.add(base);
        try { coordinator._rememberHandleKey(st, handle); } catch {}
        if (!st.visible) coordinator._markStateVisible(st);
        st.visible = true;
        st.tracker.setVisible(true);
        // Reset window on fresh attach after previous offscreen/detach:
        if (!st.pinned) {
          st.tracker.pinnedToL3 = false;
          coordinator._clearOwnedL3Log(st);
          st.l3FallbackCount = 0;
          st.lastTier = 1;
        }
        const res = base.attach(handle);
        if (st.pinned && st.visible) coordinator._syncStateTargets(st, { tierControllers: [base], schedulers: coordinator._resolveTargetSchedulers(st) });
        try { coordinator._rememberHandleKey(st, handle); } catch {}
        return res;
      },
      isPinned(handle) {
        const state = (isPositiveInt(handle) ? coordinator._resolveState('m20slot:' + handle) : coordinator._resolveState(handle));
        if (state && !state.visible) return false;
        let basePinned = false;
        try {
          basePinned = Boolean(base.isPinned(handle));
        } catch {
          return false;
        }
        if (basePinned) return true;
        if (state && state.pinned && state.visible) {
          try {
            if (typeof base.getState === 'function' && base.getState(handle) === null) return false;
          } catch {
            return false;
          }
          return true;
        }
        return basePinned;
      },
      recordTier(handle, tier, reasonCode = 0) {
        let st0 = coordinator._resolveState(handle) || (isPositiveInt(handle) ? coordinator._resolveState('m20slot:' + handle) : null);
        let state = st0 || coordinator._createFreshState({ visible: true }, undefined);
        if (!st0) {
          state.canonicalLabel = isSlotHandle(handle) ? 'slot:' + handle.slotId : (isPositiveInt(handle) ? 'slot:' + handle : state.key);
          state.componentId = state.canonicalLabel;
        }
        if (!state.visible) coordinator._markStateVisible(state);
        if (isSlotHandle(handle)) {
          coordinator._addExplicitM20Handle(state, handle);
          coordinator._bindStateAlias(state, handle);
          coordinator._aliasToKey.set('m20slot:' + handle.slotId, state.key);
        } else if (isPositiveInt(handle)) {
          coordinator._addExplicitM20Handle(state, handle);
        } else if (isObject(handle)) {
          coordinator._bindStateAlias(state, handle);
          if (!state.handles.has(handle)) state.handles.add(handle);
        }
        state.tierControllers.add(base);
        try { coordinator._rememberHandleKey(state, handle); } catch {}

        if (tier === 3) {
          if (state.pinned || base.isPinned(handle)) {
            state.bypassedL3Count += 1;
            state.deniedDeltaCount += 1;
            state.pinned = true;
            coordinator.fallbackEventsByReason.CIRCUIT_OPEN += 1;
            const b = base.recordBlocked(handle);
            if (coordinator.metrics !== base.metrics) {
              coordinator._recordOwnL3Metrics(state, FALLBACK_REASON_CODES.CIRCUIT_OPEN, 3, false, false, true);
            }
            coordinator._syncStateTargets(state, { tierControllers: [], schedulers: coordinator._resolveTargetSchedulers(state), allowTcCatchUp: false });
            return Object.assign({}, b, { tier: 3, pinnedL3: true, circuitOpened: false, blocked: true });
          }

          const effectiveReason = reasonCode || FALLBACK_REASON_CODES.OTHER;
          const prevTier = state.lastTier || 1;
          const now = typeof base.clock === 'function' ? base.clock() : coordinator.clock();

          state.irAttemptCount += 1;
          state.l3EventsTotal += 1;
          state.lastReasonCode = toNonCircuitReasonCode(effectiveReason);
          state.lastReason = 'l3-fallback';
          const reasonKey = FALLBACK_REASON_KEYS[state.lastReasonCode] || 'OTHER';
          coordinator.fallbackEventsByReason[reasonKey] = (coordinator.fallbackEventsByReason[reasonKey] || 0) + 1;

          // Exactly ONE write to base TC per real L3 event, and one owned log entry on coordinator:
          const baseResult = base.recordTier(handle, 3, effectiveReason);
          const trackerResult = coordinator._recordOwnedL3Event(state, now, coordinator._ownerTagForHandle(handle));
          state.l3FallbackCount = state.tracker.l3FallbackCount;
          state.lastTier = 3;

          const nextPinned = Boolean(baseResult.pinnedL3 || base.isPinned(handle));
          if (nextPinned && !state.pinned) state.trips += 1;
          state.pinned = nextPinned;
          state.tracker.pinnedToL3 = nextPinned;
          if (nextPinned && state.pinnedAt === null) state.pinnedAt = now;

          // Sync scheduler pin only (never write extra L3 events to TC):
          coordinator._syncStateTargets(state, {
            tierControllers: [],
            schedulers: coordinator._resolveTargetSchedulers(state),
            allowTcCatchUp: false,
          });

          if (coordinator.metrics !== base.metrics) {
            coordinator._recordOwnL3Metrics(state, state.lastReasonCode, prevTier, trackerResult.circuitOpened || nextPinned, true, false);
          }

          return {
            tier: 3,
            reasonCode: effectiveReason,
            pinnedL3: nextPinned,
            circuitOpened: Boolean(baseResult.circuitOpened || trackerResult.circuitOpened),
            l3EventsInWindow: state.tracker.countInWindow(now),
          };
        }

        if (state.pinned || base.isPinned(handle)) {
          state.bypassedL3Count += 1;
          state.deniedDeltaCount += 1;
          return base.recordBlocked(handle);
        }
        state.lastTier = tier;
        state.irAttemptCount += 1;
        if (coordinator.metrics !== base.metrics && coordinator.metrics && coordinator.metrics.tierCounts) {
          const ownTc = coordinator.metrics.tierCounts;
          if (tier === 1 && ownTc.l1 !== undefined) ownTc.l1 += 1;
          else if (tier === 2 && ownTc.l2 !== undefined) ownTc.l2 += 1;
          if (tier === 2 && reasonCode > 0) {
            if (typeof coordinator.metrics.recordFallback === 'function') coordinator.metrics.recordFallback(reasonCode);
            const key = FALLBACK_REASON_KEYS[reasonCode];
            if (key) coordinator.fallbackEventsByReason[key] = (coordinator.fallbackEventsByReason[key] || 0) + 1;
          }
        }
        return base.recordTier(handle, tier, reasonCode);
      },
      recordBlocked(handle) {
        let state = isSlotHandle(handle) ? coordinator._resolveState(handle) : (isPositiveInt(handle) ? coordinator._resolveState('m20slot:' + handle) : coordinator._resolveState(handle));
        if (!state) {
          state = coordinator._createFreshState({ visible: true }, undefined);
          state.canonicalLabel = isSlotHandle(handle) ? 'slot:' + handle.slotId : (isPositiveInt(handle) ? 'slot:' + handle : state.key);
          state.componentId = state.canonicalLabel;
        }
        if (isSlotHandle(handle)) coordinator._addExplicitM20Handle(state, handle);
        else if (isPositiveInt(handle)) coordinator._addExplicitM20Handle(state, handle);
        else coordinator._bindStateAlias(state, handle);
        state.tierControllers.add(base);
        if (!state.visible) coordinator._markStateVisible(state);
        state.bypassedL3Count += 1;
        state.deniedDeltaCount += 1;
        if (state.pinned) coordinator.fallbackEventsByReason.CIRCUIT_OPEN += 1;
        const res = base.recordBlocked(handle);
        if (coordinator.metrics !== base.metrics) {
          if (coordinator.metrics && coordinator.metrics.tierCounts && coordinator.metrics.tierCounts.l3 !== undefined) {
            coordinator.metrics.tierCounts.l3 += 1;
          }
          if (coordinator.metrics && typeof coordinator.metrics.recordFallback === 'function') {
            coordinator.metrics.recordFallback(FALLBACK_REASON_CODES.CIRCUIT_OPEN);
          }
        }
        return res;
      },
      detach(handle) {
        coordinator.onVisibilityChange(handle, false);
        return true;
      },
      getState(handle) {
        let s = null;
        try {
          s = base.getState(handle);
        } catch {
          s = null;
        }
        const pinned = bridge.isPinned(handle);
        if (!s && !pinned) return null;
        return {
          currentTier: pinned ? 3 : (s ? s.currentTier : 1),
          pinned,
          pinnedL3: pinned,
          pinnedAt: s ? s.pinnedAt : 0,
          l3FallbackCount: s ? s.l3FallbackCount : 0,
          l3ReasonCounts: s ? s.l3ReasonCounts : new Array(FALLBACK_REASON_COUNT).fill(0),
          l3EventsInWindow: s ? s.l3EventsInWindow : 0,
          blockedAttempts: s ? s.blockedAttempts : 0,
        };
      },
      get pinnedCount() {
        return coordinator.l3PinnedComponentsCount;
      },
    };

    this._bridges.add(bridge);
    this._bridgeToRaw.set(bridge, base);
    this._rawToBridge.set(base, bridge);
    void key;
    return bridge;
  }

  _isHandleLikelyMounted(state, handle, base) {
    // Check if handle belongs to an InstanceStore where the slotIndex record is still alive with matching slotId.
    if (isSlotHandle(handle) && handle.store && Array.isArray(handle.store._records)) {
      const rec = handle.store._records[handle.slotIndex];
      return Boolean(rec && rec.alive && rec.slotId === handle.slotId);
    }
    // Non-store handle or numeric handle: check TC state presence; if null and it was previously pinned with recorded events, treat detach as real.
    void base;
    void state;
    return false;
  }

  bind(options = {}) {
    if (options.policy || options.fallbackPolicy) {
      this.attachPolicy(options.policy || options.fallbackPolicy);
    }
    if (options.tierController) this.tierController = this._unwrapTierController(options.tierController);
    if (options.scheduler) this.attachToScheduler(options.scheduler);
    if (options.handle || options.instanceId || options.componentId || options.handleOrInstanceId !== undefined) {
      this.synchronizeTarget(Object.assign({}, options, {
        tierController: options.tierController || this.tierController,
        scheduler: options.scheduler || this.scheduler,
      }));
    }
    return this;
  }

  wrapTierController(tierControllerArg, options = {}) {
    return this.createTierControllerBridge(tierControllerArg, options);
  }
}

function resolveSchedulerInstanceId(scheduler, explicitId, handleOrInstanceId, componentId, state) {
  const candidates = [];
  if (explicitId !== undefined && explicitId !== null) candidates.push(explicitId);
  if (state && scheduler && state.schedulerIds instanceof Map && state.schedulerIds.get(scheduler) != null) {
    candidates.push(state.schedulerIds.get(scheduler));
  }
  if (handleOrInstanceId !== undefined && handleOrInstanceId !== null && !isSlotHandle(handleOrInstanceId) && typeof handleOrInstanceId !== 'object') {
    candidates.push(handleOrInstanceId);
  }
  if (componentId !== undefined && componentId !== null && typeof componentId !== 'object') candidates.push(componentId);

  for (const candidate of candidates) {
    if (typeof candidate !== 'string' && typeof candidate !== 'number') continue;
    if (!scheduler) return candidate;
    if (safeSchedulerGetInstance(scheduler, candidate)) return candidate;
  }
  return null;
}

export function createUnifiedCircuitCoordinator(options = {}) {
  return new UnifiedCircuitCoordinator(options);
}

export { ComponentProbeTracker, DirtyProbeLayout, createComponentProbeTracker, createDirtyProbeLayout };

export default createUnifiedCircuitCoordinator;
